package coding

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/coding/depot"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

type Stage int

const (
	Nothing Stage = iota
	Reading
	Changing
)

type Caller struct {
	Team, Channel, Run string
}

type Repository struct {
	ID      string
	Project string
	URL     string
	Branch  string
	Login   func(ctx context.Context) (user, password string, err error)
}

var ErrUnreadable = errors.New("this channel's GitLab access does not reach the project")

type Config struct {
	DB      *db.DB
	Runtime box.Runtime
	Depot   *depot.Depot
	Find    func(ctx context.Context, for_ Caller, project string) (Repository, error)
	Stage   func(ctx context.Context, r run.Run, channel settings.Channel) (Stage, error)
	Key     func(name string) string
	Most    int
	HTTP    *http.Client
	Log     *slog.Logger
	Now     func() time.Time
	Sleep   func(ctx context.Context, d time.Duration)
}

var Limits = run.Limits{Steps: 150, Work: time.Hour}

const (
	DefaultMost = 5
	idleAfter   = time.Hour
	saveEvery   = 5 * time.Minute
	giveUpAfter = 24 * time.Hour
	keepWork    = 30 * 24 * time.Hour
	keepCache   = 7 * 24 * time.Hour
	longestBoot = 5 * time.Minute
	reconnect   = time.Minute
	sweepEvery  = 30 * time.Second
)

type Service struct {
	Config
	ctx     context.Context
	mu      sync.Mutex
	places  map[string]*place
	making  sync.Mutex
	pending sync.WaitGroup
	tools   []tool.Tool
}

func New(ctx context.Context, c Config) *Service {
	s := &Service{Config: c, ctx: ctx, places: map[string]*place{}}
	s.tools = s.allTools()
	return s
}

func (s *Service) Offer(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
	stage, err := s.Stage(ctx, r, channel)
	if err != nil || stage == Nothing {
		return tool.Offered{}, err
	}
	out := tool.Offered{System: []string{prompt(stage)}}
	for _, t := range s.tools {
		if stage == Changing || !t.Changes {
			out.Tools = append(out.Tools, t)
		}
	}
	return out, nil
}

func (s *Service) Budget(standard run.Limits) run.Budget {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (run.Limits, error) {
		stage, err := s.Stage(ctx, r, channel)
		if err != nil || stage == Nothing {
			return standard, err
		}
		return run.Limits{Steps: Limits.Steps, Work: Limits.Work, Parallel: standard.Parallel}, nil
	}
}

func (s *Service) Working(context.Context, run.Run) {}

func (s *Service) Calling(context.Context, run.Run, llm.Block) {}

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
