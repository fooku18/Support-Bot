package llm_test

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
	"lumi/internal/spec"
)

const small = `[{"key":"m","route":"anthropic","model":"claude-opus-5-6","contextTokens":9000}]`

func result(run, id string, tokens int) []llm.Message {
	return []llm.Message{
		{Role: llm.Assistant, Run: run, Blocks: []llm.Block{{Kind: llm.Call, ID: id, Name: "lookup", Input: []byte(`{}`)}}},
		{Role: llm.User, Run: run, Blocks: []llm.Block{{Kind: llm.Result, ID: id, Name: "lookup", Text: "found-" + id + " " + strings.Repeat("abc", tokens)}}},
	}
}

func (b *bench) seen(r llm.Request) string {
	b.Helper()
	b.send("m", r)
	return b.last().AllText()
}

func TestLongConversationsAreShortened(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-14")
	b := newBench(t, small)
	messages := []llm.Message{said("1", "opening question")}
	messages = append(messages, result("1", "a", 1_500)...)
	messages = append(messages, llm.Message{Role: llm.Assistant, Run: "1", Blocks: []llm.Block{{Kind: llm.Text, Text: "first answer"}}}, said("2", "second question "+strings.Repeat("abc", 2_000)))
	messages = append(messages, result("2", "b", 1_500)...)
	messages = append(messages, llm.Message{Role: llm.Assistant, Run: "2", Blocks: []llm.Block{{Kind: llm.Text, Text: "second answer"}}}, said("3", "current question"))
	check := func(more int, want, gone []string) {
		t.Helper()
		all := slices.Concat(messages, result("3", "c", more), result("3", "d", 1_000), result("3", "e", 1_000))
		text := b.seen(llm.Request{System: []string{strings.Repeat("abc", 1_000)}, Messages: all, Tools: tools("lookup")})
		for _, w := range want {
			if !strings.Contains(text, w) {
				t.Errorf("with %d tokens more, %q is missing: %.1500s", more, w, text)
			}
		}
		for _, g := range gone {
			if strings.Contains(text, g) {
				t.Errorf("with %d tokens more, %q is still there", more, g)
			}
		}
	}
	runTwo := []string{"first answer", "second question", "second answer"}
	everyone := []string{"opening question", "current question", "found-e"}
	check(100, slices.Concat(everyone, runTwo, []string{"found-a", "found-b", "found-c", "found-d"}), []string{"left out"})
	check(1_500, slices.Concat(everyone, runTwo, []string{"[Tool result left out to fit the context budget (about 1504 tokens). Call the tool again if you need it.]", "found-c", "found-d"}), []string{"found-a", "found-b"})
	check(4_500, slices.Concat(everyone, []string{"[Context note: earlier messages of this conversation were left out here", "found-d"}), append(runTwo, "found-a", "found-b", "found-c"))
	big := slices.Clone(messages)
	big[0].Blocks = append(big[0].Blocks, llm.Block{Kind: llm.Document, MIME: "application/pdf", Data: []byte("opening file"), Tokens: 9_500})
	text := b.seen(llm.Request{Messages: big, Tools: tools("lookup")})
	if !strings.Contains(text, "[Context note: the start of this conversation is not shown.") || !strings.Contains(text, "current question") || strings.Contains(text, "opening question") {
		t.Errorf("a thread opened with a large file: %.500s", text)
	}
}

func TestResultWithoutItsCallIsLeftOut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-14")
	b := newBench(t, small)
	step := result("2", "a", 200)
	question := said("3", "current question")
	question.Blocks = append(step[1].Blocks, question.Blocks...)
	messages := func(earlier int) []llm.Message {
		return []llm.Message{said("1", "opening question"), said("2", "second question "+strings.Repeat("abc", earlier)), step[0], question}
	}
	if text := b.seen(llm.Request{Messages: messages(10), Tools: tools("lookup")}); !strings.Contains(text, "found-a") {
		t.Fatalf("the late result is missing: %s", text)
	}
	if text := b.seen(llm.Request{Messages: messages(9_000), Tools: tools("lookup")}); strings.Contains(text, "found-a") || !strings.Contains(text, "current question") {
		t.Fatalf("a result without its call: %.300s", text)
	}
}

func TestCurrentRequestStaysWhole(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-15")
	b := newBench(t, small)
	step := result("1", "a", 7_000)
	step[0].Blocks = append(step[0].Blocks, llm.Block{Kind: llm.Call, ID: "b", Name: "lookup", Input: []byte(`{}`)})
	step[1].Blocks = append(step[1].Blocks, llm.Block{Kind: llm.Result, ID: "b", Name: "lookup", Text: "found-b " + strings.Repeat("abc", 2_000)})
	question, correction := said("1", "the question "+strings.Repeat("abc", 3_000)), said("1", "no, the other one")
	text := b.seen(llm.Request{Messages: slices.Concat([]llm.Message{question}, step, []llm.Message{correction}), Tools: tools("lookup")})
	for _, want := range []string{question.Blocks[0].Text, "no, the other one", "found-b", "[Tool result left out: about 7004 tokens did not fit the context budget with the rest of this step. Read less at once"} {
		if !strings.Contains(text, want) {
			t.Errorf("lacks %.80q", want)
		}
	}
	if strings.Contains(text, "found-a") {
		t.Error("the largest result is still there")
	}
	_, err := b.models.Send(t.Context(), b.models.Model("m"), llm.Request{Messages: []llm.Message{said("1", strings.Repeat("abc", 9_001))}})
	if !errors.Is(err, llm.ErrTooLong) || len(b.fake.Requests()) != 1 {
		t.Fatalf("a request larger than the budget: %v", err)
	}
}

func TestShorteningKeepsTheCache(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-16", "MDL-6")
	b := newBench(t, small)
	b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		return fakemodel.Tool("lookup", map[string]int{"q": len(r.Messages)})
	})
	r := llm.Request{Tools: tools("lookup"), Messages: []llm.Message{said("0", "opening question")}}
	var before fakemodel.Request
	changes, thoughts := 0, 0
	for step := range 40 {
		run := fmt.Sprint(step / 20)
		if step == 20 {
			r.Messages = append(r.Messages, llm.Message{Role: llm.Assistant, Run: "0", Blocks: []llm.Block{{Kind: llm.Text, Text: "answer"}}}, said("1", "next question"))
		}
		b.keep(&r, run, b.send("m", r))
		last := &r.Messages[len(r.Messages)-1].Blocks[0]
		last.Text += strings.Repeat("abc", 500)
		now := b.last()
		if size := len(now.AllText()) / 3; size > 9_000 {
			t.Fatalf("step %d holds %d tokens", step, size)
		}
		for i := range before.Messages {
			if withoutThinking(now, i) != withoutThinking(before, i) {
				changes++
				break
			}
		}
		thoughts += count(string(now.Raw), "bound.")
		before = now
	}
	if changes < 2 || changes > 8 {
		t.Errorf("the beginning changed %d times in 40 steps", changes)
	}
	if thoughts < 80 {
		t.Errorf("only %d thinking blocks were kept over 40 steps", thoughts)
	}
}

func withoutThinking(r fakemodel.Request, i int) string {
	var out string
	for _, b := range r.Blocks(i) {
		if b.Type != "thinking" {
			out += b.Type + b.Text + string(b.Content) + b.ID
		}
	}
	return out
}

func TestConfigurationMistakesAreNamed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-1", "MDL-28", "MDL-30")
	fake := fakemodel.New(1)
	key := llm.Connection{Key: "k"}
	good := llm.Connections{Anthropic: key, OpenAI: key, Credentials: fake.Account(), Project: "example-project", Location: "europe-west1"}
	entry := func(fields string) string {
		return `[{"key":"m","route":"anthropic","model":"claude-opus-5-6"` + fields + `}]`
	}
	open := func(raw, fallback string, c llm.Connections) (*llm.Catalog, error) {
		return llm.Open(raw, fallback, c, http.DefaultClient, nil)
	}
	for _, c := range []struct{ raw, want string }{
		{`{}`, "MODEL_CATALOG: it must be a JSON array"},
		{`[]`, "MODEL_CATALOG has 0 entries; it needs 1 to 16"},
		{`[` + strings.Repeat(`{"key":"m"},`, 16) + `{"key":"m"}]`, "MODEL_CATALOG has 17 entries"},
		{entry(`,"context":5`), `unknown field "context"; an entry has key, route`},
		{`[{"key":"Opus 5","route":"anthropic","model":"x"}]`, `MODEL_CATALOG entry 1 ("Opus 5"): key needs`},
		{`[{"key":"default","route":"anthropic","model":"x"}]`, `is not "default"`},
		{`[{"key":"m","route":"anthropic","model":"a b"}]`, "model is not a valid model ID"},
		{`[{"key":"m","route":"anthropic","model":"a"},{"key":"m","route":"anthropic","model":"b"}]`, `two entries with the key "m"`},
		{`[{"key":"m","route":"bedrock","model":"a"}]`, `there is no route "bedrock"; use anthropic, openai, vertex-claude or vertex-gemini`},
		{`[{"key":"m","route":"vertex-gemini","model":"a/b"}]`, "plain model ID"},
		{`[{"key":"m","route":"vertex-gemini","model":"a","webSearch":true}]`, "webSearch is not possible on vertex-gemini"},
		{entry(`,"label":"<b>"`), "label takes up to 48"},
		{entry(`,"contextTokens":7999`), "contextTokens must be between 8000 and 1000000"},
		{entry(`,"contextTokens":1000001`), "contextTokens must be between 8000 and 1000000"},
		{entry(`,"maxOutputTokens":-1`), "maxOutputTokens must be positive"},
	} {
		if _, err := open(c.raw, "m", good); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want %q", c.raw, err, c.want)
		}
	}
	if _, err := open(entry(""), "other", good); err == nil || !strings.Contains(err.Error(), `MODEL_DEFAULT_KEY "other" names no entry of MODEL_CATALOG`) {
		t.Error(err)
	}
	vertex := func(url, project, location string) llm.Connections {
		return llm.Connections{Vertex: llm.Connection{URL: url, Key: "k"}, Project: project, Location: location}
	}
	for _, c := range []struct {
		route string
		with  llm.Connections
		want  string
	}{
		{"anthropic", llm.Connections{}, "NATIVE_ANTHROPIC_API_KEY is not set"},
		{"openai", llm.Connections{}, "NATIVE_OPENAI_API_KEY is not set"},
		{"anthropic", llm.Connections{Anthropic: llm.Connection{Key: "k", Auth: "basic"}}, `NATIVE_ANTHROPIC_AUTH_MODE is "basic"; use x-api-key or bearer`},
		{"anthropic", llm.Connections{Anthropic: llm.Connection{Key: "k", URL: "http://gateway.example.com"}}, "NATIVE_ANTHROPIC_BASE_URL must be an https:// address"},
		{"openai", llm.Connections{OpenAI: llm.Connection{Key: "k", URL: "https://gateway.example.com/?a=b"}}, "NATIVE_OPENAI_BASE_URL must be an https:// address"},
		{"vertex-claude", llm.Connections{Project: "example-project", Location: "global"}, "NATIVE_VERTEX_CREDENTIALS is not set"},
		{"vertex-claude", llm.Connections{Credentials: "{}", Project: "example-project", Location: "global"}, "NATIVE_VERTEX_CREDENTIALS must be the JSON key of a service account"},
		{"vertex-gemini", llm.Connections{Credentials: fake.Account(), Location: "global"}, "NATIVE_VERTEX_PROJECT is not set"},
		{"vertex-gemini", llm.Connections{Credentials: fake.Account(), Project: "example-project", Location: "over there"}, "NATIVE_VERTEX_LOCATION is not set or no valid location"},
		{"vertex-gemini", llm.Connections{Vertex: key, Project: "example-project", Location: "global"}, "needs NATIVE_VERTEX_BASE_URL"},
		{"vertex-gemini", llm.Connections{Vertex: llm.Connection{URL: "https://gateway.example.com"}, Credentials: "{}", Project: "example-project", Location: "global"}, "exclude each other"},
		{"vertex-gemini", vertex("https://gateway.example.com/v1/projects/example-project/locations/global/publishers", "other-project", ""), "names another project or location"},
		{"vertex-gemini", vertex("https://gateway.example.com/publishers", "example-project", "global"), "leave NATIVE_VERTEX_PROJECT and NATIVE_VERTEX_LOCATION unset"},
		{"vertex-gemini", vertex("https://gateway.example.com/v1/projects/example-project", "", ""), "only a part of a publisher path"},
	} {
		_, err := open(`[{"key":"m","route":"`+c.route+`","model":"x"}]`, "m", c.with)
		if err == nil || !strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), `entry "m" uses the route "`+c.route+`"`) {
			t.Errorf("%s: %v, want %q", c.route, err, c.want)
		}
	}
	models, err := open(`[{"key":"a","route":"anthropic","model":"x","label":"Claude Opus 5.6 (new)"},{"key":"b","route":"openai","model":"org/y","contextTokens":1000000,"maxOutputTokens":5,"webSearch":true}]`, "a", llm.Connections{Anthropic: key, OpenAI: key})
	if err != nil {
		t.Fatal(err)
	}
	a, b := models.Model("a"), models.Model("b")
	if a.ContextTokens != 64_000 || a.MaxOutput != 32_000 || a.Name() != "Claude Opus 5.6 (new)" || a.WebSearch || b.ContextTokens != 1_000_000 || b.MaxOutput != 5 || b.Name() != "b" || !b.WebSearch {
		t.Fatalf("%+v %+v", a, b)
	}
	if models.Model("").Key != "a" || models.Model("gone").Key != "a" {
		t.Fatal("a channel without a choice does not get the default")
	}
}

func TestReplyIsBounded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-30")
	for _, key := range fourKeys {
		b := newBench(t, strings.ReplaceAll(entry(key), `"route"`, `"maxOutputTokens":4321,"route"`))
		b.send(key, llm.Request{Messages: []llm.Message{said("1", "go")}})
		if raw := string(b.last().Raw); !strings.Contains(raw, `:4321`) {
			t.Errorf("%s: %s", key, raw)
		}
	}
}
