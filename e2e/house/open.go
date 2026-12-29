package house

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http/httptest"
	"sync"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/internal/assembly"
	"lumi/internal/decide"
	"lumi/internal/llm"
	"lumi/internal/slackapi"
)

func Models(r *rig.Rig, m *fakemodel.Model, catalog string) *llm.Catalog {
	r.T.Helper()
	server := httptest.NewTLSServer(m.Handler())
	r.T.Cleanup(server.Close)
	models, err := llm.Open(catalog, "sonnet", llm.Connections{Anthropic: llm.Connection{URL: server.URL, Key: fakemodel.Key}}, server.Client(), func(llm.Model, int, *llm.Failure, time.Duration) {})
	r.Must(err)
	return models
}

func Open(r *rig.Rig, build func(ctx context.Context) assembly.Config, ready func(all *assembly.Assembly)) (stop func()) {
	r.T.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	c := build(ctx)
	b := &c.Bot
	b.DB, b.Settings, b.Guard, b.Log, b.Now, c.Sleep = r.DB, r.Settings, r.Guard, r.Log, r.Clock.Now, r.Clock.Sleep
	b.People, b.Decider = cmp.Or(b.People, slackapi.NewPeople(r.Clock.Now)), cmp.Or(b.Decider, &decide.Decider{Models: b.Models})
	c.Parts = append(c.Parts, r.Watching())
	all := assembly.New(ctx, c)
	var beside sync.WaitGroup
	beside.Go(func() { all.Bot.RecordIgnored(ctx) })
	stop = sync.OnceFunc(func() {
		cancel()
		beside.Wait()
		all.Wait()
	})
	r.T.Cleanup(stop)
	ready(all)
	r.Slack.DeliverTo(func(id, kind string, payload json.RawMessage) (any, error) {
		return all.Bot.Receive(ctx, slackapi.Envelope{ID: id, Type: kind, Payload: payload})
	})
	_, _, err := all.Recover(ctx)
	r.Must(err)
	return stop
}
