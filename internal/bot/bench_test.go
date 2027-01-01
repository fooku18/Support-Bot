package bot_test

import (
	"context"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/assembly"
	"lumi/internal/bot"
	"lumi/internal/decide"
	"lumi/internal/run"
	"lumi/internal/settings"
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
	engine *run.Engine
}

var kinds = []settings.Kind{
	{Name: "gitlab", Title: "GitLab", Ask: "Why did this pipeline fail?"},
	{Name: "slack", Title: "Slack", Ask: "Has anyone reported this error before?"},
	{Name: "datadog", Title: "Datadog", Ask: "Which errors appeared in the last hour?"},
	{Name: settings.Remote, Title: "MCP server", Ask: "What is on the servers?", Fields: []settings.Field{{Name: "slug", Label: "Slug"}}},
}

func newBench(t *testing.T, tools ...tool.Tool) *bench {
	b := &bench{Rig: rig.New(t), model: fakemodel.New(), tools: tools, add: func(*bot.Bot) {}}
	b.start(run.Standard)
	return b
}

func (b *bench) start(limits run.Limits) {
	b.T.Helper()
	b.model.Watch(b.T)
	models := house.Models(b.Rig, b.model, `[{"key":"sonnet","route":"anthropic","model":"m","label":"Sonnet"},{"key":"opus","route":"anthropic","model":"o","label":"Opus"},{"key":"haiku","route":"anthropic","model":"h","label":"Haiku"}]`)
	ladder, err := bot.ParseLadder(b.ladder, models)
	b.Must(err)
	models.Record = (&usage.Store{DB: b.DB, Prices: &usage.Prices{Gateway: func(string) (string, string) { return "", "" }}, Log: b.Log}).Record
	b.stop = house.Open(b.Rig, func(context.Context) assembly.Config {
		return assembly.Config{Limits: limits, Parts: []run.Part{rig.Offering(b.tools)}, Bot: bot.Config{
			Models: models, Kinds: kinds, Decider: &decide.Decider{Models: models, Model: "opus"}, Ladder: ladder, PublicURL: "https://lumi.example.com",
		}}
	}, func(all *assembly.Assembly) {
		b.engine = all.Engine
		b.add(all.Bot)
	})
}

func (b *bench) requests(count int) []fakemodel.Request {
	b.T.Helper()
	rig.Eventually(b.T, "the model request", func() bool { return len(b.model.Requests()) >= count })
	return b.model.Requests()
}

func (b *bench) handled() {
	b.T.Helper()
	rig.Eventually(b.T, "the handling of all messages", func() bool {
		return b.Slack.Unacknowledged() == 0 && b.Count("select count(*) from slack_events where handled_at is null") == 0
	})
}

func (b *bench) state(source string) (state string) {
	b.T.Helper()
	b.Must(b.DB.QueryRow(context.Background(), "select state from runs where source_ts = $1 order by created_at desc limit 1", source).Scan(&state))
	return state
}

func (b *bench) until(source, state string) {
	b.T.Helper()
	rig.Eventually(b.T, "the state "+state, func() bool {
		return b.Count("select count(*) from runs where source_ts = $1 and state = $2", source, state) > 0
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
