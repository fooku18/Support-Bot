package house

import (
	"context"
	"slices"
	"sync"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/internal/assembly"
	"lumi/internal/bot"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
	"lumi/internal/trigger"
)

type House struct {
	*rig.Rig
	Model    *fakemodel.Model
	Engine   *run.Engine
	Timer    *trigger.Scheduler
	People   *slackapi.People
	Searches *slacktool.Actions
	Tools    func(r run.Run) []tool.Tool
	Kinds    []tool.Integration
	Parts    []run.Part
	Limits   run.Limits
	Stop     func()
	Stopping <-chan struct{}
	mu       sync.Mutex
	shown    []string
}

func New(t testing.TB) *House {
	t.Helper()
	h := &House{Rig: rig.New(t), Model: fakemodel.New(1), Limits: run.Standard}
	h.Model.Watch(t)
	h.Tools = func(r run.Run) []tool.Tool {
		if r.Unattended() {
			return nil
		}
		return h.Timer.Tools()
	}
	h.Start()
	return h
}

func (h *House) working(_ context.Context, r run.Run) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.shown = append(h.shown, r.Kind)
}

func (h *House) offer(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
	box := tool.Toolbox{Settings: h.Settings, Kinds: h.Kinds, Own: h.Tools(r), Log: h.Log}
	offered, err := box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, nil)
	for i := range offered.Tools {
		offered.Tools[i].Always = true
	}
	return offered, err
}

func (h *House) Shown() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.shown)
}

func (h *House) Start() {
	h.T.Helper()
	h.People, h.Searches = slackapi.NewPeople(h.Clock.Now), slacktool.NewActions(h.Clock.Now)
	h.Timer = trigger.New(trigger.Scheduler{DB: h.DB, Guard: h.Guard, Settings: h.Settings, Address: "https://lumi.example.com", Log: h.Log, Now: h.Clock.Now})
	h.Settings.Timed = h.Timer.Poke
	models := Models(h.Rig, h.Model, `[{"key":"sonnet","route":"anthropic","model":"m","label":"Sonnet","webSearch":true}]`)
	h.Stop = Open(h.Rig, func(ctx context.Context) assembly.Config {
		h.Stopping = ctx.Done()
		return assembly.Config{Limits: h.Limits, Parts: slices.Concat([]run.Part{{Working: h.working, Offer: h.offer}}, h.Parts), Bot: bot.Config{Models: models, People: h.People, Searches: h.Searches}}
	}, func(all *assembly.Assembly) {
		h.Engine = all.Engine
		h.Timer.Start = h.Engine.Wake
	})
}

func (h *House) Idle() {
	h.T.Helper()
	rig.Eventually(h.T, "the end of all work", func() bool {
		return h.Slack.Unacknowledged() == 0 && h.Count("select (select count(*) from slack_events where handled_at is null) + (select count(*) from runs where state not in ('waiting', 'done'))") == 0
	})
}

func (h *House) Due() (later bool) {
	h.T.Helper()
	wait, err := h.Timer.Pass(context.Background())
	h.Must(err)
	return wait == trigger.LookAgain
}
