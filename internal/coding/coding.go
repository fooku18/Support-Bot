package coding

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/coding/depot"
	"lumi/internal/coding/publish"
	"lumi/internal/coding/review"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
)

type (
	Caller     = publish.Caller
	Repository = publish.Repository
)

var ErrUnreadable = publish.ErrUnreadable

type Config struct {
	DB        *db.DB
	Runtime   box.Runtime
	Depot     *depot.Depot
	Find      func(ctx context.Context, for_ Caller, project string) (Repository, error)
	Reach     func(ctx context.Context, for_ Caller) (bool, error)
	ReadsOnly func(ctx context.Context, for_ Caller) bool
	Unfit     func(ctx context.Context, for_ Caller, project string) (reason string, err error)
	Models    *llm.Catalog
	Publisher *publish.Publisher
	Pin       func(ctx context.Context, run string, steps []progress.Step) error
	Meanwhile func(run, line string) (back func())
	Key       func(name string) string
	Most      int
	HTTP      *http.Client
	Log       *slog.Logger
	Now       func() time.Time
	Sleep     func(ctx context.Context, d time.Duration)
}

const (
	DefaultMost = 5
	idleAfter   = time.Hour
	saveEvery   = 5 * time.Minute
	giveUpAfter = 24 * time.Hour
	keepWork    = 30 * 24 * time.Hour
	keepCache   = 7 * 24 * time.Hour
	longestBoot = 5 * time.Minute
	slowBoot    = 10 * time.Second
	reconnect   = time.Minute
	sweepEvery  = 30 * time.Second

	longestPipeline = 24 * time.Hour
)

type Service struct {
	Config
	ctx     context.Context
	mu      sync.Mutex
	places  map[string]*place
	making  sync.Mutex
	pending sync.WaitGroup
	tools   []staged

	reviewer *review.Reviewer
}

func New(ctx context.Context, c Config) *Service {
	s := &Service{Config: c, ctx: ctx, places: map[string]*place{}, reviewer: &review.Reviewer{Send: c.Models.Send, Log: c.Log}}
	for _, t := range s.allTools() {
		in := whenAsked
		if t.Changes {
			in = whenChanging
		}
		s.tools = append(s.tools, staged{t, in})
	}
	s.tools = append(slices.Concat(s.tools, s.planTools(), s.publishTools()), s.offerTool())
	return s
}

func (s *Service) Part() run.Part {
	return run.Part{Offer: s.Offer, Calling: s.Calling, Ended: s.Ended, Buttons: s.Buttons, Aside: s.Aside}
}

func (s *Service) Ended(_ context.Context, r run.Run) {
	s.pending.Go(func() {
		err := crash.Guard(func() error { s.runEnded(s.ctx, r); return nil })
		if err != nil {
			s.Log.Error("storing the changes after a run crashed", "run", r.ID, "error", err)
		}
	})
}

func (s *Service) Wait() { s.pending.Wait() }

func (s *Service) Tend(ctx context.Context) {
	for ctx.Err() == nil {
		s.Sweep(ctx)
		s.Sleep(ctx, sweepEvery)
	}
}
