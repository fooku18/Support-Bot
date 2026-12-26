package llm_test

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
	"lumi/internal/spec"
)

func everything(run string) llm.Message {
	m := said(run, "look at <these> & those")
	m.Blocks = append(m.Blocks,
		llm.Block{Kind: llm.Image, MIME: "image/png", Data: []byte("a picture")},
		llm.Block{Kind: llm.Document, Name: "plan.pdf", MIME: "application/pdf", Data: []byte("a document"), Tokens: 3_000},
		llm.Block{Kind: llm.Document, Name: "log.txt", MIME: "text/plain", Data: []byte("line one of the log")})
	return m
}

func TestEveryRouteGetsTheWholeConversation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-2", "MDL-4", "MDL-5")
	for _, key := range fourKeys {
		t.Run(key, func(t *testing.T) {
			b := newBench(t, fourRoutes)
			b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
				if len(r.Messages) > 1 {
					return nil
				}
				first, second := fakemodel.Tool("lookup", map[string]string{"q": "a <b> & c"}), fakemodel.Tool("lookup", map[string]string{"q": "two"})
				return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "Let me look."}, first.Content[0], second.Content[0]}, StopReason: "tool_use"}
			})
			r := llm.Request{System: []string{"be brief", "channel rules"}, Tools: tools("lookup", "other"), Messages: []llm.Message{everything("1")}}
			reply := b.send(key, r)
			raw := string(b.last().Raw)
			for _, want := range []string{"be brief", "channel rules", "does other", "line one of the log", base64.StdEncoding.EncodeToString([]byte("a picture")), base64.StdEncoding.EncodeToString([]byte("a document"))} {
				if !strings.Contains(raw, want) {
					t.Errorf("the request lacks %q: %s", want, raw)
				}
			}
			var calls []llm.Block
			for _, c := range reply.Blocks {
				if c.Kind == llm.Call {
					calls = append(calls, c)
				}
			}
			if reply.Stop != llm.StopCalls || len(calls) != 2 || calls[0].Name != "lookup" || calls[0].ID == calls[1].ID || !strings.Contains(string(calls[1].Input), `"two"`) {
				t.Fatalf("reply: %+v", reply)
			}
			b.keep(&r, "1", reply)
			final := b.send(key, r)
			if final.Stop != llm.StopEnd || !strings.HasPrefix(final.Text(), "STUB_OK") {
				t.Fatalf("answer: %+v", final)
			}
			if reply.Usage.Input == 0 || reply.Usage.Output == 0 {
				t.Errorf("usage: %+v", reply.Usage)
			}
			second := string(b.last().Raw)
			own := 0
			for _, block := range reply.Blocks {
				if block.Native != nil {
					own++
					if !strings.Contains(plain(t, second), plain(t, string(block.Native))) {
						t.Errorf("the model's %s was changed on its way back: %s\nin %s", block.Kind, block.Native, second)
					}
				}
			}
			if own < 2 || !strings.Contains(plain(t, second), "result of lookup") {
				t.Fatalf("%d blocks of the provider in %s", own, second)
			}
		})
	}
}

func plain(t *testing.T, raw string) string {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		t.Fatal(err)
	}
	out, _ := json.Marshal(v)
	return string(out)
}

func TestConversationGoesOnWithAnotherModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-5")
	b := newBench(t, fourRoutes)
	b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		last := r.Blocks(len(r.Messages) - 1)
		if last[len(last)-1].Type == "tool_result" {
			return nil
		}
		return fakemodel.Tool("lookup", map[string]string{"q": r.Model})
	})
	r := llm.Request{System: []string{"be brief"}, Tools: tools("lookup")}
	for round := range 2 {
		for _, key := range fourKeys {
			run := key + string(rune('a'+round))
			r.Messages = append(r.Messages, said(run, "question of "+run))
			b.keep(&r, run, b.send(key, r))
			b.keep(&r, run, b.send(key, r))
			got := b.last()
			if text := got.AllText(); count(text, "question of") != len(r.Messages)/4 || count(text, "result of lookup") != len(r.Messages)/4 {
				t.Fatalf("%s does not see the whole conversation: %s", run, text)
			}
			thoughts := count(string(got.Raw), `"signature":"bound.`) + count(string(got.Raw), `"encrypted_content":"gAAAA`) + count(string(got.Raw), `"thoughtSignature":"stubsig`)
			if thoughts == 0 {
				t.Fatalf("%s does not get its own reasoning back", run)
			}
			if round == 0 && thoughts != 1 {
				t.Fatalf("%s gets the reasoning of another provider: %s", run, got.Raw)
			}
		}
	}
}

func TestThinkingBehindAChangeIsLeftOut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-6")
	for _, key := range []string{"claude", "vertex"} {
		b := newBench(t, fourRoutes)
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			return fakemodel.Tool("lookup", map[string]int{"q": len(r.Messages)})
		})
		r := llm.Request{System: []string{"be brief"}, Tools: tools("lookup"), Messages: []llm.Message{said("1", "go")}}
		thoughts := func(want int) {
			t.Helper()
			b.keep(&r, "1", b.send(key, r))
			if got := count(string(b.last().Raw), "bound."); got != want {
				t.Fatalf("%s: %d thinking blocks sent, want %d", key, got, want)
			}
		}
		thoughts(0)
		thoughts(1)
		thoughts(2)
		r.Tools = tools("lookup", "found_later")
		thoughts(0)
		thoughts(1)
		r.System = []string{"be brief and kind"}
		thoughts(0)
		thoughts(1)
		thoughts(2)
		r.Messages[2].Blocks[0].Text = "taken out"
		thoughts(0)
		thoughts(1)
	}
}

func TestReasoningTheProviderRefusesIsSentNoMore(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-23")
	for _, key := range fourKeys {
		b := newBench(t, fourRoutes)
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			raw := string(r.Raw)
			switch {
			case strings.Contains(raw, "bound.") || strings.Contains(raw, "gAAAA") || strings.Contains(raw, "stubsig"):
				return &fakemodel.Reply{Status: 400}
			case len(r.Messages) > 1:
				return fakemodel.Text("without " + r.AllText())
			}
			return fakemodel.Tool("lookup", map[string]string{"q": "x"})
		})
		r := llm.Request{Tools: tools("lookup"), Messages: []llm.Message{said("1", "go")}}
		b.keep(&r, "1", b.send(key, r))
		if got := b.send(key, r).Text(); !strings.Contains(got, "without go") || !strings.Contains(got, "result of lookup") {
			t.Fatalf("%s: %s", key, got)
		}
		if n := len(b.fake.Requests()); n != 3 {
			t.Fatalf("%s: %d requests", key, n)
		}
	}
}

func TestGatewaysGetTheirAddressAndKey(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-2", "MDL-29")
	fake := fakemodel.New(1)
	at := func(url, auth string) llm.Connection { return llm.Connection{URL: url, Auth: auth, Key: fakemodel.Key} }
	bearer := "Bearer " + fakemodel.Key
	for _, c := range []struct {
		key    string
		with   llm.Connections
		path   string
		header string
		value  string
	}{
		{"claude", llm.Connections{Anthropic: at("https://gateway.example.com/anthropic/", "")}, "/anthropic/v1/messages", "X-Api-Key", fakemodel.Key},
		{"claude", llm.Connections{Anthropic: at("https://gateway.example.com/v1", "bearer")}, "/v1/messages", "Authorization", bearer},
		{"gpt", llm.Connections{OpenAI: at("https://gateway.example.com/openai/v1/", "")}, "/openai/v1/responses", "Authorization", bearer},
		{"vertex", llm.Connections{Vertex: at("https://gateway.example.com/vertex", ""), Project: "example-project", Location: "europe-west1"}, "/vertex/v1/projects/example-project/locations/europe-west1/publishers/anthropic/models/claude-sonnet-5-6:streamRawPredict", "Authorization", bearer},
		{"gemini", llm.Connections{Vertex: at("https://gateway.example.com/v1beta1/projects/example-project/locations/global/publishers", "x-goog-api-key")}, "/v1beta1/projects/example-project/locations/global/publishers/google/models/gemini-3.8-flash:streamGenerateContent", "X-Goog-Api-Key", fakemodel.Key},
		{"gemini", llm.Connections{Vertex: at("https://gateway.example.com/vertex/publishers", "x-api-key")}, "/vertex/publishers/google/models/gemini-3.8-flash:streamGenerateContent", "X-Api-Key", fakemodel.Key},
	} {
		b := &bench{T: t, fake: fake}
		handler := map[string]http.Handler{"claude": fake.Handler(), "gpt": fake.OpenAI(), "vertex": fake.Vertex(), "gemini": fake.Vertex()}[c.key]
		b.open(entry(c.key), c.with, hosts{"gateway.example.com": relaxed(handler, "/anthropic")})
		b.send(c.key, llm.Request{Messages: []llm.Message{said("1", "go")}})
		if got := b.last(); got.Header.Get("X-Original-Path") != c.path || got.Header.Get(c.header) != c.value {
			t.Errorf("%s: %s with %v", c.key, got.Header.Get("X-Original-Path"), got.Header)
		}
	}
	b := &bench{T: t, fake: fake}
	stolen := false
	b.open(entry("claude"), llm.Connections{Anthropic: at("https://gateway.example.com", "")}, hosts{
		"gateway.example.com": http.RedirectHandler("https://elsewhere.example.com/v1/messages", http.StatusTemporaryRedirect),
		"elsewhere.example.com": http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			stolen = true
		}),
	})
	if _, err := b.models.Send(t.Context(), b.models.Model("claude"), llm.Request{Messages: []llm.Message{said("1", "go")}}); err == nil || stolen {
		t.Fatalf("a redirect was followed (%v): %v", stolen, err)
	}
}

func entry(key string) string {
	var all []json.RawMessage
	json.Unmarshal([]byte(fourRoutes), &all)
	for _, e := range all {
		if strings.Contains(string(e), `"key":"`+key+`"`) {
			return "[" + string(e) + "]"
		}
	}
	return "[]"
}

func relaxed(h http.Handler, prefix string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("X-Original-Path", r.URL.Path)
		if rest, ok := strings.CutPrefix(r.URL.Path, prefix+"/"); ok {
			r.URL.Path = "/" + rest
		}
		h.ServeHTTP(w, r)
	})
}

func TestServiceAccountRenewsItsToken(t *testing.T) {
	spec.Covers(t, "MDL-3")
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t, fourRoutes)
		ask := func(wantSignIns int) {
			t.Helper()
			b.send("gemini", llm.Request{Messages: []llm.Message{said("1", "go")}})
			b.send("vertex", llm.Request{Messages: []llm.Message{said("1", "go")}})
			if n := b.fake.SignIns(); n != wantSignIns {
				t.Fatalf("%d sign-ins, want %d", n, wantSignIns)
			}
		}
		ask(2)
		time.Sleep(50 * time.Minute)
		ask(2)
		time.Sleep(8 * time.Minute)
		ask(4)
	})
}

func TestEffortFitsTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-7")
	for _, c := range []struct{ route, model, effort, want string }{
		{"anthropic", "claude-opus-5-6", "max", `"output_config":{"effort":"max"}`},
		{"anthropic", "vertex_ai/claude-sonnet-5-5", "xhigh", `"output_config":{"effort":"xhigh"}`},
		{"anthropic", "claude-opus-4-8", "low", `"output_config":{"effort":"low"},"stream":true,"thinking":{"type":"adaptive"}`},
		{"anthropic", "claude-sonnet-4-6", "xhigh", `"output_config":{"effort":"high"},"stream":true,"thinking":{"type":"adaptive"}`},
		{"anthropic", "claude-opus-4-5-20251101", "max", `"output_config":{"effort":"high"}`},
		{"anthropic", "claude-haiku-4-5", "high", ""},
		{"anthropic", "claude-sonnet-4-20250514", "high", ""},
		{"openai", "gpt-6.2-sol", "max", `"reasoning":{"effort":"max"}`},
		{"openai", "gpt-5.4", "max", `"reasoning":{"effort":"xhigh"}`},
		{"openai", "openai/gpt-5", "max", `"reasoning":{"effort":"high"}`},
		{"openai", "gpt-4.1", "high", ""},
		{"vertex-gemini", "gemini-3.8-flash", "max", `"thinkingConfig":{"thinkingLevel":"high"}`},
		{"vertex-gemini", "gemini-4-neon", "max", `"thinkingConfig":{"thinkingLevel":"xhigh"}`},
		{"vertex-gemini", "gemini-2.5-flash", "medium", `"thinkingConfig":{"thinkingBudget":19661}`},
		{"vertex-gemini", "gemini-2.5-pro", "max", `"thinkingConfig":{"thinkingBudget":32768}`},
	} {
		b := newBench(t, `[{"key":"m","route":"`+c.route+`","model":"`+c.model+`"}]`)
		b.send("m", llm.Request{Effort: c.effort, Messages: []llm.Message{said("1", "go")}})
		raw := string(b.last().Raw)
		if c.want == "" && (strings.Contains(raw, "effort") || strings.Contains(raw, "thinking") || strings.Contains(raw, "encrypted")) {
			t.Errorf("%s has no effort levels: %s", c.model, raw)
		}
		if !strings.Contains(raw, c.want) {
			t.Errorf("%s with %s lacks %s: %s", c.model, c.effort, c.want, raw)
		}
		b.send("m", llm.Request{Messages: []llm.Message{said("1", "go")}})
		if raw := string(b.last().Raw); strings.Contains(raw, "effort") || strings.Contains(raw, "thinkingConfig") {
			t.Errorf("%s got an effort nobody chose: %s", c.model, raw)
		}
	}
}

func TestRequestsOfAConversationBeginAlike(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-8")
	for _, key := range fourKeys {
		b := newBench(t, fourRoutes)
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			return fakemodel.Tool("lookup", map[string]int{"q": len(r.Messages)})
		})
		r := llm.Request{System: []string{"be brief", "channel rules"}, Tools: tools("lookup"), Messages: []llm.Message{said("1", "go")}}
		before := []json.RawMessage{}
		for range 4 {
			b.keep(&r, "1", b.send(key, r))
			var body map[string]json.RawMessage
			json.Unmarshal(b.last().Raw, &body)
			list := body["messages"]
			for _, name := range []string{"input", "contents"} {
				if body[name] != nil {
					list = body[name]
				}
			}
			var now []json.RawMessage
			json.Unmarshal(list, &now)
			for i, m := range before {
				if string(m) != string(now[i]) {
					t.Fatalf("%s: message %d changed:\n%s\n%s", key, i, m, now[i])
				}
			}
			before = now
			if key == "claude" || key == "vertex" {
				if string(body["cache_control"]) != `{"type":"ephemeral"}` || !strings.HasSuffix(string(body["system"]), `"text":"channel rules","type":"text"}]`) || count(string(body["system"]), "cache_control") != 1 {
					t.Fatalf("nothing is marked for the cache: %s", body["system"])
				}
			}
		}
	}
}

func TestSilentConnectionCountsAsBroken(t *testing.T) {
	spec.Covers(t, "MDL-27")
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t, fourRoutes)
		tries := 0
		b.open(entry("claude"), direct(b.fake), hosts{"api.anthropic.com": http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if tries++; tries == 1 {
				io.WriteString(w, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
				time.Sleep(4 * time.Minute)
				io.WriteString(w, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
				<-r.Context().Done()
				return
			}
			b.fake.Handler().ServeHTTP(w, r)
		})})
		start := time.Now()
		b.send("claude", llm.Request{Messages: []llm.Message{said("1", "go")}})
		if waited := time.Since(start).Round(time.Second); waited != 9*time.Minute+2*time.Second {
			t.Fatalf("answered after %s: %v", waited, b.reported)
		}
	})
}
