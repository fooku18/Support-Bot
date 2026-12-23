package bot_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/decide"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/request"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
	"lumi/internal/usage"
)

type bench struct {
	*rig.Rig
	model  *fakemodel.Model
	tools  []tool.Tool
	ladder string
	add    func(*bot.Bot)
	stop   func()
}

var kinds = []settings.Kind{
	{Name: "gitlab", Title: "GitLab", Ask: "Why did this pipeline fail?"},
	{Name: "slack", Title: "Slack", Ask: "Has anyone reported this error before?"},
	{Name: "datadog", Title: "Datadog", Ask: "Which errors appeared in the last hour?"},
	{Name: settings.Remote, Title: "MCP server", Ask: "What is on the servers?", Fields: []settings.Field{{Name: "slug", Label: "Slug"}}},
}

type quiet struct{}

func (quiet) Working(context.Context, run.Run)            {}
func (quiet) Calling(context.Context, run.Run, llm.Block) {}
func (quiet) Ended(context.Context, run.Run)              {}

func newBench(t *testing.T, tools ...tool.Tool) *bench {
	b := &bench{Rig: rig.New(t), model: fakemodel.New(1), tools: tools, add: func(*bot.Bot) {}}
	b.start(run.Standard)
	return b
}

func (b *bench) start(limits run.Limits) {
	b.T.Helper()
	b.model.Watch(b.T)
	server := httptest.NewTLSServer(b.model.Handler())
	b.T.Cleanup(server.Close)
	models, err := llm.Open(`[{"key":"sonnet","route":"anthropic","model":"m","label":"Sonnet"},{"key":"opus","route":"anthropic","model":"o","label":"Opus"},{"key":"haiku","route":"anthropic","model":"h","label":"Haiku"}]`, "sonnet",
		llm.Connections{Anthropic: llm.Connection{URL: server.URL, Key: fakemodel.Key}}, server.Client(), func(llm.Model, int, *llm.Failure, time.Duration) {})
	b.Must(err)
	ladder, err := bot.ParseLadder(b.ladder, models)
	b.Must(err)
	free := &usage.Prices{HTTP: server.Client(), Gateway: func(string) (string, string) { return "", "" }}
	models.Record = (&usage.Store{DB: b.DB, Prices: free, Log: b.Log}).Record
	ctx, cancel := context.WithCancel(context.Background())
	effects := effect.New(b.DB)
	people := slackapi.NewPeople(b.Clock.Now)
	composer := &request.Composer{DB: b.DB, Guard: b.Guard, Settings: b.Settings, Models: models, People: people, Now: b.Clock.Now, Log: b.Log}
	engine := run.New(ctx, run.Config{
		DB: b.DB, Guard: b.Guard, Models: models, Effects: effects, Limits: limits, Log: b.Log, Now: b.Clock.Now, Sleep: b.Clock.Sleep, Compose: composer.Compose, Observer: quiet{}, Buttons: bot.VoteButtons,
		Offer: func(context.Context, run.Run, settings.Channel) (tool.Offered, error) {
			tools := slices.Clone(b.tools)
			for i := range tools {
				tools[i].Always = true
			}
			return tool.Offered{Tools: tools}, nil
		},
		Dispatcher: &tool.Dispatcher{Guard: b.Guard, Effects: effects, Latch: run.Latch(b.DB), Log: b.Log},
	})
	intake := bot.New(ctx, bot.Config{DB: b.DB, Engine: engine, Settings: b.Settings, Guard: b.Guard, Effects: effects, Models: models, Kinds: kinds,
		Decider: &decide.Decider{Models: models, Model: "opus"}, Ladder: ladder, People: people, PublicURL: "https://lumi.example.com", Log: b.Log, Now: b.Clock.Now})
	b.add(intake)
	b.Slack.DeliverTo(func(id, kind string, payload json.RawMessage) (any, error) {
		return intake.Receive(ctx, slackapi.Envelope{ID: id, Type: kind, Payload: payload})
	})
	_, err = engine.Recover(ctx)
	b.Must(err)
	_, err = intake.Recover(ctx)
	b.Must(err)
	b.stop = func() {
		cancel()
		intake.Wait()
		engine.Wait()
	}
	b.T.Cleanup(b.stop)
}

func (b *bench) say(user, thread, text string) string {
	return b.Slack.Send(fakeslack.Draft{User: user, Channel: rig.Channel, Thread: thread, Text: text})
}

func (b *bench) mention(user, thread, text string) string {
	return b.say(user, thread, "<@"+fakeslack.BotUser+"> "+text)
}

func (b *bench) posted(thread string, want ...string) fakeslack.Message {
	b.T.Helper()
	var found fakeslack.Message
	rig.Eventually(b.T, "a post with "+strings.Join(want, ", "), func() bool {
		for _, m := range b.Own(thread) {
			if all(m.Plain(), want) {
				found = m
				return true
			}
		}
		return false
	})
	return found
}

func (b *bench) told(user string, want ...string) fakeslack.Ephemeral {
	b.T.Helper()
	var found fakeslack.Ephemeral
	rig.Eventually(b.T, "a private note to "+user+" with "+strings.Join(want, ", "), func() bool {
		for _, e := range slices.Backward(b.Slack.Ephemerals(user)) {
			if all(e.Plain(), want) {
				found = e
				return true
			}
		}
		return false
	})
	return found
}

func (b *bench) requests(count int) []fakemodel.Request {
	b.T.Helper()
	rig.Eventually(b.T, "the model request", func() bool { return len(b.model.Requests()) >= count })
	return b.model.Requests()
}

func (b *bench) handled() {
	b.T.Helper()
	rig.Eventually(b.T, "the handling of all messages", func() bool {
		if b.Slack.Unacknowledged() > 0 {
			return false
		}
		var open int
		b.Must(b.DB.QueryRow(context.Background(), "select count(*) from slack_events where handled_at is null").Scan(&open))
		return open == 0
	})
}

func (b *bench) state(source string) string {
	b.T.Helper()
	var state string
	b.Must(b.DB.QueryRow(context.Background(), "select state from runs where source_ts = $1 order by created_at desc limit 1", source).Scan(&state))
	return state
}

func (b *bench) until(source, state string) {
	b.T.Helper()
	rig.Eventually(b.T, "the state "+state, func() bool {
		var n int
		b.Must(b.DB.QueryRow(context.Background(), "select count(*) from runs where source_ts = $1 and state = $2", source, state).Scan(&n))
		return n > 0
	})
}

func (b *bench) never(what string, happened func() bool) {
	b.T.Helper()
	b.handled()
	for end := time.Now().Add(300 * time.Millisecond); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if happened() {
			b.T.Fatal(what)
		}
	}
}

func all(text string, want []string) bool {
	for _, w := range want {
		if !strings.Contains(text, w) {
			return false
		}
	}
	return true
}
