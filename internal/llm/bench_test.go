package llm_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
)

type hosts map[string]http.Handler

type pipeWriter struct {
	header http.Header
	body   *io.PipeWriter
	once   sync.Once
	ready  chan int
}

func (p *pipeWriter) Header() http.Header { return p.header }

func (p *pipeWriter) WriteHeader(status int) { p.once.Do(func() { p.ready <- status }) }

func (p *pipeWriter) Write(b []byte) (int, error) {
	p.WriteHeader(http.StatusOK)
	return p.body.Write(b)
}

func (h hosts) RoundTrip(r *http.Request) (*http.Response, error) {
	handler := h[r.URL.Host]
	if handler == nil {
		return nil, fmt.Errorf("no route to %s", r.URL.Host)
	}
	read, write := io.Pipe()
	w := &pipeWriter{header: http.Header{}, body: write, ready: make(chan int, 1)}
	go func() {
		handler.ServeHTTP(w, r)
		w.WriteHeader(http.StatusOK)
		write.Close()
	}()
	select {
	case status := <-w.ready:
		stop := make(chan struct{})
		go func() {
			select {
			case <-r.Context().Done():
				write.CloseWithError(r.Context().Err())
			case <-stop:
			}
		}()
		return &http.Response{StatusCode: status, Header: w.header, Body: &body{read, stop, sync.Once{}}, Request: r}, nil
	case <-r.Context().Done():
		read.Close()
		return nil, r.Context().Err()
	}
}

type body struct {
	*io.PipeReader
	stop chan struct{}
	once sync.Once
}

func (b *body) Close() error {
	b.once.Do(func() { close(b.stop) })
	return b.PipeReader.Close()
}

const fourRoutes = `[
	{"key":"claude","route":"anthropic","model":"claude-opus-5-6"},
	{"key":"gpt","route":"openai","model":"gpt-6.2-sol"},
	{"key":"vertex","route":"vertex-claude","model":"claude-sonnet-5-6"},
	{"key":"gemini","route":"vertex-gemini","model":"gemini-3.8-flash"}]`

var fourKeys = []string{"claude", "gpt", "vertex", "gemini"}

type bench struct {
	*testing.T
	fake     *fakemodel.Model
	models   *llm.Catalog
	reported []string
	attempts []llm.Attempt
}

func direct(fake *fakemodel.Model) llm.Connections {
	key := llm.Connection{Key: fakemodel.Key}
	return llm.Connections{Anthropic: key, OpenAI: key, Credentials: fake.Account(), Project: "example-project", Location: "global"}
}

func network(fake *fakemodel.Model) hosts {
	return hosts{"api.anthropic.com": fake.Handler(), "api.openai.com": fake.OpenAI(), "aiplatform.googleapis.com": fake.Vertex(), "oauth2.googleapis.com": fake.SignIn()}
}

func newBench(t *testing.T, catalog string) *bench {
	t.Helper()
	b := &bench{T: t, fake: fakemodel.New(1)}
	b.fake.Thinks = true
	b.open(catalog, direct(b.fake), network(b.fake))
	return b
}

func (b *bench) open(catalog string, c llm.Connections, net hosts) {
	b.Helper()
	var entries []struct{ Key string }
	if err := json.Unmarshal([]byte(catalog), &entries); err != nil {
		b.Fatal(err)
	}
	models, err := llm.Open(catalog, entries[0].Key, c, &http.Client{Transport: net}, func(m llm.Model, attempt int, f *llm.Failure, wait time.Duration) {
		b.reported = append(b.reported, fmt.Sprintf("%s %d %d %s %s", m.Key, attempt, f.Status, wait, f.Reason))
	})
	if err != nil {
		b.Fatal(err)
	}
	models.Record = func(_ context.Context, a llm.Attempt) { b.attempts = append(b.attempts, a) }
	b.models = models
}

func (b *bench) send(key string, r llm.Request) llm.Reply {
	b.Helper()
	reply, err := b.models.Send(b.Context(), b.models.Model(key), r)
	if err != nil {
		b.Fatalf("%s: %v (%v)", key, err, b.fake.Violations())
	}
	if broken := b.fake.Violations(); len(broken) > 0 {
		b.Fatalf("%s: the provider found the request invalid: %v", key, broken)
	}
	return reply
}

func (b *bench) last() fakemodel.Request {
	all := b.fake.Requests()
	return all[len(all)-1]
}

func stored(t *testing.T, m llm.Message) llm.Message {
	t.Helper()
	raw, err := json.Marshal(m.Blocks)
	if err != nil {
		t.Fatal(err)
	}
	out := llm.Message{Role: m.Role, Run: m.Run}
	if err := json.Unmarshal(raw, &out.Blocks); err != nil {
		t.Fatal(err)
	}
	return out
}

func said(run, text string) llm.Message {
	return llm.Message{Role: llm.User, Run: run, Blocks: []llm.Block{{Kind: llm.Text, Text: text}}}
}

func (b *bench) keep(r *llm.Request, run string, reply llm.Reply) {
	b.Helper()
	r.Messages = append(r.Messages, stored(b.T, llm.Message{Role: llm.Assistant, Run: run, Blocks: reply.Blocks}))
	results := llm.Message{Role: llm.User, Run: run}
	for _, c := range reply.Blocks {
		if c.Kind == llm.Call {
			results.Blocks = append(results.Blocks, llm.Block{Kind: llm.Result, ID: c.ID, Name: c.Name, Text: "result of " + c.Name + string(c.Input)})
		}
	}
	if len(results.Blocks) > 0 {
		r.Messages = append(r.Messages, results)
	}
}

func object(fields string) json.RawMessage {
	return json.RawMessage(`{"type":"object","properties":{` + fields + `}}`)
}

func tools(names ...string) []llm.ToolDef {
	var out []llm.ToolDef
	for _, n := range names {
		out = append(out, llm.ToolDef{Name: n, Description: "does " + n, Input: object(`"q":{"type":"string"}`)})
	}
	return out
}

func count(text, part string) int { return strings.Count(text, part) }
