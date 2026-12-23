package house

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/decide"
	"lumi/internal/effect"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/request"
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
	Aside    func(ctx context.Context, r run.Run) string
	Limits   run.Limits
	Stop     func()
	Stopping <-chan struct{}
	mu       sync.Mutex
	shown    []string
	logged   strings.Builder
}

func (h *House) Write(line []byte) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if testing.Verbose() {
		os.Stderr.Write(line)
	}
	return h.logged.Write(line)
}

func (h *House) Logged() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.logged.String()
}

func New(t testing.TB) *House {
	t.Helper()
	h := &House{Rig: rig.New(t), Model: fakemodel.New(1), Limits: run.Standard}
	h.Model.Watch(t)
	h.Log = slog.New(slog.NewTextHandler(h, nil))
	h.Aside = func(context.Context, run.Run) string { return "" }
	h.Tools = func(r run.Run) []tool.Tool {
		if r.Unattended() {
			return nil
		}
		return h.Timer.Tools()
	}
	h.Start()
	return h
}

func (h *House) Working(_ context.Context, r run.Run) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.shown = append(h.shown, r.Kind)
}

func (h *House) Calling(context.Context, run.Run, llm.Block) {}

func (h *House) Ended(context.Context, run.Run) {}

func (h *House) Shown() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.shown)
}

func (h *House) Start() {
	h.T.Helper()
	server := httptest.NewTLSServer(h.Model.Handler())
	h.T.Cleanup(server.Close)
	models, err := llm.Open(`[{"key":"sonnet","route":"anthropic","model":"m","label":"Sonnet","webSearch":true}]`, "sonnet",
		llm.Connections{Anthropic: llm.Connection{URL: server.URL, Key: fakemodel.Key}}, server.Client(), func(llm.Model, int, *llm.Failure, time.Duration) {})
	h.Must(err)
	ctx, cancel := context.WithCancel(context.Background())
	h.Stopping = ctx.Done()
	effects := effect.New(h.DB)
	h.People = slackapi.NewPeople(h.Clock.Now)
	h.Timer = trigger.New(trigger.Scheduler{DB: h.DB, Guard: h.Guard, Settings: h.Settings, Address: "https://lumi.example.com", Log: h.Log, Now: h.Clock.Now})
	h.Settings.Timed = h.Timer.Poke
	h.Searches = slacktool.NewActions(h.Clock.Now)
	composer := &request.Composer{DB: h.DB, Guard: h.Guard, Settings: h.Settings, Models: models, People: h.People, Now: h.Clock.Now, Log: h.Log}
	h.Engine = run.New(ctx, run.Config{
		DB: h.DB, Guard: h.Guard, Models: models, Effects: effects, Limits: h.Limits, Log: h.Log, Now: h.Clock.Now, Sleep: h.Clock.Sleep, Compose: composer.Compose, Observer: h, Buttons: bot.VoteButtons,
		Aside: func(ctx context.Context, r run.Run) string { return h.Aside(ctx, r) },
		Offer: func(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
			box := tool.Toolbox{Settings: h.Settings, Kinds: h.Kinds, Own: h.Tools(r), Log: h.Log}
			offered, err := box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, nil)
			for i := range offered.Tools {
				offered.Tools[i].Always = true
			}
			return offered, err
		},
		Dispatcher: &tool.Dispatcher{Guard: h.Guard, Effects: effects, Latch: run.Latch(h.DB), Log: h.Log},
	})
	h.Timer.Start = h.Engine.Wake
	intake := bot.New(ctx, bot.Config{DB: h.DB, Engine: h.Engine, Settings: h.Settings, Guard: h.Guard, Effects: effects, Models: models, Decider: &decide.Decider{Models: models}, People: h.People, Searches: h.Searches, Log: h.Log, Now: h.Clock.Now})
	h.Slack.DeliverTo(func(id, kind string, payload json.RawMessage) (any, error) {
		return intake.Receive(ctx, slackapi.Envelope{ID: id, Type: kind, Payload: payload})
	})
	_, err = h.Engine.Recover(ctx)
	h.Must(err)
	_, err = intake.Recover(ctx)
	h.Must(err)
	h.Stop = func() {
		cancel()
		intake.Wait()
		h.Engine.Wait()
	}
	h.T.Cleanup(func() { h.Stop() })
}

func (h *House) Say(user, thread, text string) string {
	return h.Slack.Send(fakeslack.Draft{User: user, Channel: rig.Channel, Thread: thread, Text: text})
}

func (h *House) Mention(user, thread, text string) string {
	return h.Say(user, thread, "<@"+fakeslack.BotUser+"> "+text)
}

func (h *House) Posted(thread string, want ...string) fakeslack.Message {
	h.T.Helper()
	return h.wait(func() []fakeslack.Message { return h.Own(thread) }, want)
}

func (h *House) InChannel(want ...string) fakeslack.Message {
	h.T.Helper()
	return h.wait(func() []fakeslack.Message {
		return slices.DeleteFunc(h.Slack.Channel(rig.Channel), func(m fakeslack.Message) bool { return !m.FromApp() || m.Deleted })
	}, want)
}

func (h *House) wait(all func() []fakeslack.Message, want []string) (found fakeslack.Message) {
	h.T.Helper()
	rig.Eventually(h.T, "a post with "+strings.Join(want, ", "), func() bool {
		i := slices.IndexFunc(all(), func(m fakeslack.Message) bool { return Has(m.Plain(), want...) })
		if i >= 0 {
			found = all()[i]
		}
		return i >= 0
	})
	return found
}

func (h *House) Told(user string, want ...string) fakeslack.Ephemeral {
	h.T.Helper()
	var found fakeslack.Ephemeral
	rig.Eventually(h.T, "a private note to "+user+" with "+strings.Join(want, ", "), func() bool {
		for _, e := range h.Slack.Ephemerals(user) {
			if Has(e.Plain(), want...) {
				found = e
				return true
			}
		}
		return false
	})
	return found
}

func Has(text string, want ...string) bool {
	return !slices.ContainsFunc(want, func(w string) bool { return !strings.Contains(text, w) })
}

func (h *House) Count(sql string, args ...any) int {
	h.T.Helper()
	var n int
	h.Must(h.DB.QueryRow(context.Background(), sql, args...).Scan(&n))
	return n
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
