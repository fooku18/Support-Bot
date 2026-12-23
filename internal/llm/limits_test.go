package llm_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
	"lumi/internal/spec"
)

func within(t *testing.T, limit time.Duration, work func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		work()
	}()
	select {
	case <-done:
	case <-time.After(limit):
		t.Fatalf("no end after %s", limit)
	}
}

func TestLongRunLosesItsOldestSteps(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-14", "MDL-15", "MDL-16")
	for _, key := range fourKeys {
		t.Run(key, func(t *testing.T) {
			t.Parallel()
			b := newBench(t, strings.ReplaceAll(entry(key), `"route"`, `"contextTokens":9000,"route"`))
			b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
				return fakemodel.Tool("change", map[string]string{"q": fmt.Sprintf("written-%d ", len(r.Messages)) + strings.Repeat("abc", 300)})
			})
			r := llm.Request{Tools: tools("change"), Messages: []llm.Message{said("0", "opening question"), {Role: llm.Assistant, Run: "0", Blocks: []llm.Block{{Kind: llm.Text, Text: "first answer"}}}, said("1", "the question")}}
			changes, before := 0, fakemodel.Request{}
			for step := range 60 {
				b.keep(&r, "1", b.send(key, r))
				if step == 6 {
					r.Messages = append(r.Messages, said("1", "no, the other one"))
				}
				now := b.last()
				text := now.AllText()
				if tokens := len(text) / 3; tokens > 9_000 {
					t.Fatalf("%s: step %d holds %d tokens", key, step, tokens)
				}
				for _, want := range []string{"opening question", "the question"} {
					if !strings.Contains(text, want) {
						t.Fatalf("%s: step %d lost %q", key, step, want)
					}
				}
				if step > 6 && !strings.Contains(text, "no, the other one") {
					t.Fatalf("%s: step %d lost the correction", key, step)
				}
				for i := range before.Messages {
					if i >= len(now.Messages) || withoutThinking(now, i) != withoutThinking(before, i) {
						changes++
						break
					}
				}
				before = now
			}
			text := b.last().AllText()
			if !strings.Contains(text, "[Context note: earlier messages of this conversation were left out here") || strings.Contains(text, "first answer") {
				t.Errorf("%s: nothing says that steps are missing: %.300s", key, text)
			}
			if changes > 18 {
				t.Errorf("%s: the beginning changed %d times in 60 steps", key, changes)
			}
		})
	}
}

func TestLongReasoningDoesNotEndARun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-14")
	b := newBench(t, small)
	b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Tool("lookup", map[string]int{"q": len(r.Messages)})
		reply.Content = append([]fakemodel.Block{{Type: "thinking", Signature: strings.Repeat("c2ln", 2_000)}}, reply.Content...)
		return reply
	})
	r := llm.Request{Tools: tools("lookup"), Messages: []llm.Message{said("1", "the question")}}
	for range 12 {
		b.keep(&r, "1", b.send("m", r))
	}
	if text := b.last().AllText(); !strings.Contains(text, "the question") {
		t.Fatalf("the question is gone: %s", text)
	}
}

func TestShorteningAlwaysEnds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-15")
	b := newBench(t, small)
	step := result("1", "a", 9_500)
	step[0].Blocks[0].Name, step[1].Blocks[0].Name = strings.Repeat("n", 900), strings.Repeat("n", 900)
	within(t, 5*time.Second, func() {
		question := said("1", strings.Repeat("abc", 8_800))
		if _, err := b.models.Send(t.Context(), b.models.Model("m"), llm.Request{Messages: append([]llm.Message{question}, step...)}); !errors.Is(err, llm.ErrTooLong) {
			t.Errorf("a request larger than the budget: %v", err)
		}
	})
}

func picture(run, name string, bytes int) llm.Message {
	m := said(run, "look at "+name)
	m.Blocks = append(m.Blocks, llm.Block{Kind: llm.Image, Name: name, MIME: "image/png", Data: []byte(name + strings.Repeat("x", bytes))})
	return m
}

func TestOldFilesMakeRoom(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-31")
	pictures := func(count, bytes int) (r llm.Request) {
		for i := range count {
			run := fmt.Sprint(i)
			r.Messages = append(r.Messages, picture(run, fmt.Sprintf("file-%d.png", i), bytes), llm.Message{Role: llm.Assistant, Run: run, Blocks: []llm.Block{{Kind: llm.Text, Text: "seen"}}})
		}
		r.Messages = r.Messages[:len(r.Messages)-1]
		return r
	}
	leftOut := func(key, text string, gone int) {
		if count(text, "[Older file left out") != gone || !strings.Contains(text, fmt.Sprintf("left out to fit the request: file-%d.png.", gone-1)) || strings.Contains(text, fmt.Sprintf("the request: file-%d.png.", gone)) {
			t.Errorf("%s: %d files should be left out: %.900s", key, gone, text)
		}
	}
	for _, key := range fourKeys {
		b := newBench(t, entry(key))
		b.send(key, pictures(23, 10))
		files := 0
		for i := range b.last().Messages {
			for _, block := range b.last().Blocks(i) {
				if block.Source != nil {
					files++
				}
			}
		}
		if files != 20 {
			t.Errorf("%s: %d of 23 files are sent", key, files)
		}
		leftOut(key, b.last().AllText(), 3)
	}
	large, sent := newBench(t, entry("claude")), ""
	large.open(entry("claude"), direct(large.fake), everywhere(large, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sent = string(body)
		transcript(claudeCall("{}", "tool_use")...).ServeHTTP(w, r)
	})))
	large.send("claude", pictures(5, 6_000_000))
	if files := count(sent, `"type":"base64"`); files != 3 {
		t.Errorf("%d of 5 files of 6 MB are sent", files)
	}
	leftOut("claude", sent, 2)
	b := newBench(t, fourRoutes)
	steps := []llm.Message{picture("1", "asked.png", 10)}
	for i := range 21 {
		step := result("1", fmt.Sprint("call", i), 10)
		step[1].Blocks = append(step[1].Blocks, llm.Block{Kind: llm.Image, Name: fmt.Sprintf("shot-%d.png", i), MIME: "image/png", Data: []byte("x")})
		steps = append(steps, step...)
	}
	b.send("claude", llm.Request{Messages: steps})
	if text := b.last().AllText(); count(text, "[Older file left out") != 2 || !strings.Contains(text, "fit the request: shot-1.png.") || strings.Contains(text, "asked.png.") {
		t.Errorf("pictures of tools do not make room for each other: %.600s", text)
	}
	for _, bytes := range []int{10, 21_000_000} {
		question := said("1", "look")
		for i := range map[int]int{10: 21, 21_000_000: 1}[bytes] {
			question.Blocks = append(question.Blocks, picture("1", fmt.Sprint(i), bytes).Blocks[1])
		}
		if _, err := b.models.Send(t.Context(), b.models.Model("claude"), llm.Request{Messages: []llm.Message{question}}); !errors.Is(err, llm.ErrTooLong) {
			t.Errorf("too many files in one request: %v", err)
		}
	}
}

func searching(id, query string) string {
	return `{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"` + id + `","name":"web_search","input":{}}}
{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"` + query + `\"}"}}
{"type":"content_block_stop","index":0}`
}

func TestSearchThatNeverRanIsLeftOut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-13", "WEB-21")
	b := newBench(t, strings.ReplaceAll(entry("claude"), `"route"`, `"webSearch":true,"route"`))
	call := claudeCall(`{"q":"x"}`, "tool_use")
	mixed := slices.Concat(call[:1], strings.Split(searching("srvtoolu_1", "release 1"), "\n"), call[1:])
	paused := slices.Concat(call[:1], strings.Split(searching("srvtoolu_2", "release 2"), "\n"), []string{`{"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":7}}`, `{"type":"message_stop"}`})
	read := func(events []string) llm.Reply {
		b.Helper()
		b.open(strings.ReplaceAll(entry("claude"), `"route"`, `"webSearch":true,"route"`), direct(b.fake), everywhere(b, transcript(events...)))
		reply := b.send("claude", llm.Request{Searches: 3, Messages: []llm.Message{said("1", "go")}})
		b.open(strings.ReplaceAll(entry("claude"), `"route"`, `"webSearch":true,"route"`), direct(b.fake), network(b.fake))
		return reply
	}
	r := llm.Request{Searches: 3, Tools: tools("change"), Messages: []llm.Message{said("1", "go")}}
	b.keep(&r, "1", read(mixed))
	b.send("claude", r)
	if raw := string(b.last().Raw); !strings.Contains(raw, "srvtoolu_1") {
		t.Fatalf("the search that waits for the tool result is gone: %s", raw)
	}
	r.Messages = append(r.Messages, said("1", "one more thing"))
	b.send("claude", r)
	if raw := string(b.last().Raw); strings.Contains(raw, "srvtoolu_1") || !strings.Contains(raw, "result of change") {
		t.Fatalf("a search that can no longer run is sent: %s", raw)
	}
	r = llm.Request{Searches: 3, Messages: []llm.Message{said("1", "go"), stored(t, llm.Message{Role: llm.Assistant, Run: "1", Blocks: read(paused).Blocks})}}
	b.send("claude", r)
	if raw := string(b.last().Raw); !strings.Contains(raw, "srvtoolu_2") || strings.Contains(raw, "Continue") {
		t.Fatalf("a paused reply does not go back as it came: %s", raw)
	}
	r.Searches = 0
	r.Messages[1].Blocks = append([]llm.Block{{Kind: llm.Text, Text: "Looking."}}, r.Messages[1].Blocks...)
	b.send("claude", r)
	if last := b.last(); last.Messages[len(last.Messages)-1].Role != "user" || !strings.Contains(last.AllText(), "Looking.") || !strings.Contains(last.AllText(), "Web search is not available in this conversation.") {
		t.Fatalf("a paused reply does not say what became of its search: %s", last.Raw)
	}
}

func TestAFailedSearchIsLeftOutOnceThereIsOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-32")
	call := func(id, name string) llm.Block {
		return llm.Block{Kind: llm.Call, ID: id, Name: name, Input: json.RawMessage(`{"q":"x"}`)}
	}
	search, other := call("toolu_1", "web_search"), call("toolu_2", "lookup")
	failed := llm.Block{Kind: llm.Result, ID: search.ID, Name: search.Name, Text: "There is no search here.", Error: true}
	found := llm.Block{Kind: llm.Result, ID: other.ID, Name: other.Name, Text: "The port is 8123."}
	looking := llm.Block{Kind: llm.Text, Text: "Looking."}
	for _, key := range []string{"claude", "gpt", "vertex"} {
		b := newBench(t, strings.ReplaceAll(entry(key), `"route"`, `"webSearch":true,"route"`))
		for name, c := range map[string]struct{ said, results []llm.Block }{
			"alone":              {[]llm.Block{looking, search}, []llm.Block{failed}},
			"without a word":     {[]llm.Block{search}, []llm.Block{failed}},
			"beside another one": {[]llm.Block{looking, search, other}, []llm.Block{failed, found}},
		} {
			r := llm.Request{Tools: tools("lookup"), Messages: []llm.Message{said("1", "go"), {Role: llm.Assistant, Run: "1", Blocks: c.said}, {Role: llm.User, Run: "1", Blocks: c.results}}}
			b.send(key, r)
			if raw := string(b.last().Raw); !strings.Contains(raw, failed.Text) {
				t.Errorf("%s, %s: the model does not learn that there is no search: %s", key, name, raw)
			}
			r.Searches = 1
			b.send(key, r)
			raw := string(b.last().Raw)
			if strings.Contains(raw, failed.Text) || strings.Contains(raw, search.ID) || strings.Contains(raw, "result of this call is unknown") {
				t.Errorf("%s, %s: a request that can search holds the failed one: %s", key, name, raw)
			}
			if strings.Contains(raw, looking.Text) != (len(c.said) > 1) || strings.Contains(raw, found.Text) != (len(c.results) > 1) {
				t.Errorf("%s, %s: something else is gone: %s", key, name, raw)
			}
			if last := b.last(); key == "claude" && last.Messages[len(last.Messages)-1].Role != "user" {
				t.Errorf("%s: the request ends on the reply of the model: %s", name, raw)
			}
		}
	}
}

func TestReasoningNobodyCanReadIsNotKept(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-5")
	thinking := []string{`{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`, `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}`, `{"type":"content_block_stop","index":0}`}
	call := claudeCall(`{"q":"x"}`, "tool_use")
	b := newBench(t, fourRoutes)
	for key, events := range map[string][]string{
		"claude": slices.Concat(call[:1], thinking, call[1:]),
		"gpt":    append([]string{`{"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","summary":[]}}`}, openAICall(`{"q":"x"}`, `{"type":"response.completed","response":{}}`)...),
	} {
		b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(events...)))
		if reply := b.send(key, llm.Request{Messages: []llm.Message{said("1", "go")}}); len(reply.Blocks) != 1 || reply.Blocks[0].Kind != llm.Call {
			t.Errorf("%s: %+v", key, reply.Blocks)
		}
	}
}

func TestOnlySearchesAreCounted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-18")
	item := func(action string) string {
		return `{"type":"response.output_item.done","item":{"type":"web_search_call","id":"ws_1","status":"completed","action":` + action + `}}`
	}
	b := newBench(t, fourRoutes)
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(item(`{"type":"search","queries":["a","b"]}`), item(`{"type":"open_page","url":"https://example.com/a"}`), item(`{"type":"find_in_page","url":"https://example.com/a","pattern":"b"}`), `{"type":"response.completed","response":{}}`)))
	reply := b.send("gpt", llm.Request{Messages: []llm.Message{said("1", "go")}})
	if reply.Usage.Searches != 1 || reply.Blocks[0].Text != "a; b" || reply.Blocks[1].Text != "https://example.com/a" {
		t.Fatalf("%+v", reply)
	}
}

func TestVertexLocations(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-3")
	for location, host := range map[string]string{"global": "aiplatform.googleapis.com", "eu": "aiplatform.eu.rep.googleapis.com", "us": "aiplatform.us.rep.googleapis.com", "europe-west1": "europe-west1-aiplatform.googleapis.com"} {
		b := newBench(t, fourRoutes)
		c := direct(b.fake)
		c.Location = location
		if c.Regional() != (location != "global") {
			t.Errorf("%s has the wrong price", location)
		}
		b.open(entry("vertex"), c, hosts{host: b.fake.Vertex(), "oauth2.googleapis.com": b.fake.SignIn()})
		b.send("vertex", llm.Request{Messages: []llm.Message{said("1", "go")}})
		if path := b.last().Path; !strings.Contains(path, "/locations/"+location+"/publishers/anthropic/") {
			t.Errorf("%s: %s", location, path)
		}
	}
}

func TestSignInTrouble(t *testing.T) {
	spec.Covers(t, "MDL-3")
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t, fourRoutes)
		down := false
		net := network(b.fake)
		net["oauth2.googleapis.com"] = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if down {
				<-r.Context().Done()
				return
			}
			b.fake.SignIn().ServeHTTP(w, r)
		})
		b.open(entry("gemini"), direct(b.fake), net)
		r := llm.Request{Messages: []llm.Message{said("1", "go")}}
		b.send("gemini", r)
		time.Sleep(56 * time.Minute)
		down = true
		b.send("gemini", r)
		time.Sleep(10 * time.Minute)
		start := time.Now()
		_, err := b.models.Send(t.Context(), b.models.Model("gemini"), r)
		if took := time.Since(start); err == nil || took != 4*10*time.Second+4250*time.Millisecond {
			t.Fatalf("a sign-in that never answers: %v after %s", err, took)
		}
	})
}

func TestGatewayThatNamesItsCalls(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-2")
	b := newBench(t, fourRoutes)
	at := llm.Connection{URL: "https://gateway.example.com/v1beta1/projects/example-project/locations/global/publishers", Key: fakemodel.Key}
	b.open(entry("gemini"), llm.Connections{Vertex: at}, hosts{"gateway.example.com": b.fake.Vertex()})
	b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if len(r.Messages) > 1 {
			return nil
		}
		one, two := fakemodel.Tool("lookup", map[string]string{"q": "1"}), fakemodel.Tool("lookup", map[string]string{"q": "2"})
		return &fakemodel.Reply{Content: append(one.Content, two.Content...), StopReason: "tool_use"}
	})
	r := llm.Request{Tools: tools("lookup"), Messages: []llm.Message{said("1", "go")}}
	b.keep(&r, "1", b.send("gemini", r))
	b.send("gemini", r)
	if (llm.Connections{Vertex: at}).Regional() {
		t.Error("the global location in the address of a gateway has the price of a region")
	}
	if raw := string(b.last().Raw); count(raw, `"id":"fc-`) != 4 {
		t.Fatalf("the results do not name their calls: %s", raw)
	}
}

func TestLogSaysWhyThereIsNoConnection(t *testing.T) {
	spec.Covers(t, "MDL-22")
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t, fourRoutes)
		b.open(entry("claude"), direct(b.fake), hosts{})
		_, err := b.models.Send(t.Context(), b.models.Model("claude"), llm.Request{Messages: []llm.Message{said("1", "go")}})
		if f, ok := errors.AsType[*llm.Failure](err); !ok || f.Reason != "no connection: no route to api.anthropic.com" {
			t.Fatalf("%v", err)
		}
	})
}

func TestRequestThatFitsAloneIsSent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-15")
	for _, earlier := range []int{1, 10, 40, 90, 200} {
		b := newBench(t, small)
		text := b.seen(llm.Request{Messages: []llm.Message{said("1", "opening question"), said("2", strings.Repeat("abc", earlier)), said("3", "current question "+strings.Repeat("abc", 8_880))}})
		if !strings.Contains(text, "current question") || strings.Contains(text, "opening question") && len(text)/3 > 9_000 {
			t.Errorf("after %d tokens: %.200s", earlier, text)
		}
	}
}

func TestHugeResultDoesNotCostTheEarlierSteps(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-15")
	b := newBench(t, small)
	text := b.seen(llm.Request{Tools: tools("lookup"), Messages: slices.Concat([]llm.Message{said("1", "the question")}, result("1", "a", 300), result("1", "b", 300), result("1", "c", 9_500))})
	for _, want := range []string{"the question", "found-a", "found-b", "[Tool result left out: about 9504 tokens did not fit"} {
		if !strings.Contains(text, want) {
			t.Errorf("lacks %q: %.300s", want, text)
		}
	}
}
