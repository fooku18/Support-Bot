package llm_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/internal/llm"
	"lumi/internal/spec"
)

func transcript(events ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, e := range events {
			fmt.Fprintf(w, "data: %s\n\n", e)
		}
	})
}

func claudeCall(input, stop string) []string {
	quoted, _ := json.Marshal(input)
	return []string{
		`{"type":"message_start","message":{"id":"msg_1","role":"assistant","usage":{"input_tokens":10,"cache_read_input_tokens":90,"cache_creation_input_tokens":5,"output_tokens":1}}}`,
		`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"change","input":{}}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":` + string(quoted) + `}}`,
		`{"type":"content_block_stop","index":0}`,
		`{"type":"message_delta","delta":{"stop_reason":"` + stop + `"},"usage":{"output_tokens":7}}`,
		`{"type":"message_stop"}`,
	}
}

func openAICall(arguments, last string) []string {
	quoted, _ := json.Marshal(arguments)
	return []string{
		`{"type":"response.created","response":{"id":"resp_1"}}`,
		`{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"change","arguments":` + string(quoted) + `,"status":"completed"}}`,
		last,
	}
}

func geminiCall(finish string) []string {
	return []string{
		`{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"change","args":{"q":"x"}},"thoughtSignature":"c2ln"}]}}]}`,
		`{"candidates":[{"content":{"role":"model","parts":[{"text":""}]},"finishReason":"` + finish + `"}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":90,"candidatesTokenCount":3,"thoughtsTokenCount":4}}`,
	}
}

const openAIUsage = `"usage":{"input_tokens":105,"input_tokens_details":{"cached_tokens":90,"cache_write_tokens":5},"output_tokens":7}`

func TestOnlyAFinishedReplyRunsItsCalls(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-9")
	for _, c := range []struct {
		key    string
		events []string
		stop   llm.Stop
		broken bool
	}{
		{"claude", claudeCall(`{"q":"x"}`, "tool_use"), llm.StopCalls, false},
		{"claude", claudeCall(`{"q":"x`, "tool_use"), llm.StopCalls, true},
		{"claude", claudeCall(`{"q":"x"}`, "refusal"), llm.StopRefuse, false},
		{"claude", claudeCall(`{"q":"x"}`, "max_tokens"), llm.StopLength, false},
		{"claude", claudeCall(`{"q":"x"}`, "model_context_window_exceeded"), llm.StopLength, false},
		{"claude", claudeCall(`{"q":"x"}`, "a_reason_of_next_year"), llm.StopLength, false},
		{"claude", claudeCall(`{"q":"x"}`, "pause_turn"), llm.StopPause, false},
		{"gpt", openAICall(`{"q":"x"}`, `{"type":"response.completed","response":{`+openAIUsage+`}}`), llm.StopCalls, false},
		{"gpt", openAICall(`{"q":"x`, `{"type":"response.completed","response":{}}`), llm.StopCalls, true},
		{"gpt", openAICall(`{"q":"x"}`, `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}`), llm.StopLength, false},
		{"gpt", openAICall(`{"q":"x"}`, `{"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}`), llm.StopRefuse, false},
		{"gemini", geminiCall("STOP"), llm.StopCalls, false},
		{"gemini", geminiCall("MAX_TOKENS"), llm.StopLength, false},
		{"gemini", geminiCall("SAFETY"), llm.StopRefuse, false},
	} {
		b := newBench(t, fourRoutes)
		b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(c.events...)))
		reply := b.send(c.key, llm.Request{Messages: []llm.Message{said("1", "go")}})
		if reply.Stop != c.stop || len(reply.Blocks) == 0 || reply.Blocks[0].Kind != llm.Call || reply.Blocks[0].Error != c.broken || !json.Valid(reply.Blocks[0].Input) {
			t.Errorf("%s ending with %s: %+v", c.key, c.events[len(c.events)-1], reply)
		}
		if c.stop == llm.StopCalls && !c.broken && (reply.Usage.CacheRead != 90 || reply.Usage.Output != 7 || reply.Usage.Input != 10) {
			t.Errorf("%s: usage %+v", c.key, reply.Usage)
		}
	}
	b := newBench(t, fourRoutes)
	refusal := `{"type":"response.output_item.done","item":{"type":"message","role":"assistant","content":[{"type":"refusal","refusal":"I can't help with that."}]}}`
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(refusal, `{"type":"response.completed","response":{}}`)))
	if reply := b.send("gpt", llm.Request{Messages: []llm.Message{said("1", "go")}}); reply.Stop != llm.StopRefuse {
		t.Errorf("a refusal of OpenAI: %+v", reply)
	}
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(`{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"},"usageMetadata":{"promptTokenCount":5}}`)))
	if reply := b.send("gemini", llm.Request{Messages: []llm.Message{said("1", "go")}}); reply.Stop != llm.StopRefuse {
		t.Errorf("a prompt that Gemini blocks: %+v", reply)
	}
}

func everywhere(b *bench, h http.Handler) hosts {
	net := network(b.fake)
	for name := range net {
		if name != "oauth2.googleapis.com" {
			net[name] = h
		}
	}
	return net
}

func TestInputThatNoProviderAcceptsIsCleaned(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-9")
	b := newBench(t, fourRoutes)
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(claudeCall(`{"q":"cut \ud83d here \u0000","n":12345678901234567890}`, "tool_use")...)))
	input := string(b.send("claude", llm.Request{Messages: []llm.Message{said("1", "go")}}).Blocks[0].Input)
	if strings.Contains(input, `\ud83d`) || !strings.Contains(input, "12345678901234567890") || !strings.Contains(input, "here") {
		t.Fatalf("input: %s", input)
	}
}

func TestSearchIsAskedForAndRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-12", "MDL-13")
	page := fakemodel.Page{URL: "https://www.example.com/release_(1)", Title: "Release 1"}
	for _, key := range []string{"claude", "gpt", "vertex"} {
		b := newBench(t, strings.ReplaceAll(entry(key), `"route"`, `"webSearch":true,"route"`))
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) > 1 {
				return nil
			}
			return &fakemodel.Reply{StopReason: "end_turn", Content: []fakemodel.Block{{Type: "text", Text: "I will search."}, {Type: "search", Text: "release 1 date", Pages: []fakemodel.Page{page}}, {Type: "text", Text: "It came out in May", Cites: []fakemodel.Page{page}}, {Type: "text", Text: "."}}}
		})
		r := llm.Request{Searches: 2, Tools: tools("lookup"), Messages: []llm.Message{said("1", "when was release 1?")}}
		reply := b.send(key, r)
		raw := string(b.last().Raw)
		if want := map[string]string{"claude": `"max_uses":2`, "vertex": `"type":"web_search_20250305"`, "gpt": `"max_tool_calls":2`}[key]; !strings.Contains(raw, want) || !b.last().HasTool("lookup") {
			t.Fatalf("%s lacks %s: %s", key, want, raw)
		}
		text := reply.Text()
		if !strings.Contains(text, "](https://www.example.com/release_%281%29)") || !strings.Contains(text, "It came out in May") || strings.Contains(text, "I will search") {
			t.Fatalf("%s answers %q", key, text)
		}
		query, pages := "", 0
		for _, block := range reply.Blocks {
			if block.Kind == llm.Search {
				query += block.Text
				pages += len(block.Sources)
			}
		}
		if query != "release 1 date" || pages != 1 || reply.Usage.Searches != 1 {
			t.Fatalf("%s: query %q, %d pages, usage %+v", key, query, pages, reply.Usage)
		}
		b.keep(&r, "1", reply)
		r.Messages = append(r.Messages, said("2", "thanks"))
		b.send(key, r)
		if raw := string(b.last().Raw); !strings.Contains(raw, "encrypted_content") {
			t.Fatalf("%s does not get its search back: %s", key, raw)
		}
		r.Searches = 0
		b.send(key, r)
		if raw := string(b.last().Raw); strings.Contains(raw, "web_search") || strings.Contains(raw, "bound.") || strings.Contains(raw, "gAAAA") || !strings.Contains(raw, "It came out in May") {
			t.Fatalf("%s without search still gets %s", key, raw)
		}
	}
	b := newBench(t, fourRoutes)
	b.send("claude", llm.Request{Searches: 2, Messages: []llm.Message{said("1", "go")}})
	if b.last().HasTool("web_search") {
		t.Fatal("a model without webSearch was offered the search")
	}
}

func TestASearchThatEndsInTheNextReply(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-33")
	page := fakemodel.Page{URL: "https://www.example.com/release", Title: "Release 1"}
	for stop, beside := range map[string][]fakemodel.Block{
		"pause_turn": nil,
		"tool_use":   {{Type: "tool_use", ID: "toolu_1", Name: "lookup", Input: json.RawMessage(`{"q":"x"}`)}},
	} {
		b := newBench(t, strings.ReplaceAll(entry("claude"), `"route"`, `"webSearch":true,"route"`))
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			switch len(b.fake.Requests()) {
			case 1:
				return &fakemodel.Reply{StopReason: stop, Content: append([]fakemodel.Block{{Type: "search_call", ID: "srvtoolu_1", Text: "release 1 date"}}, beside...)}
			case 2:
				return &fakemodel.Reply{StopReason: "end_turn", Content: []fakemodel.Block{{Type: "search_result", ToolUseID: "srvtoolu_1", Pages: []fakemodel.Page{page}}, {Type: "text", Text: "It came out in May.", Cites: []fakemodel.Page{page}}}}
			}
			return nil
		})
		r := llm.Request{Searches: 1, Tools: tools("lookup"), Messages: []llm.Message{said("1", "when was release 1?")}}
		b.keep(&r, "1", b.send("claude", r))
		reply := b.send("claude", r)
		if found := reply.Blocks[0]; found.Kind != llm.Search || found.ID != "srvtoolu_1" || len(found.Sources) != 1 || found.Sources[0].URL != page.URL || reply.Usage.Searches != 1 {
			t.Errorf("%s: the reply lacks the pages found: %+v", stop, reply)
		}
		b.keep(&r, "1", reply)
		r.Messages = append(r.Messages, said("2", "thanks"))
		b.send("claude", r)
		if raw := string(b.last().Raw); !strings.Contains(raw, `"tool_use_id":"srvtoolu_1"`) || !strings.Contains(raw, "encrypted_content") {
			t.Errorf("%s: Claude does not get its search back: %s", stop, raw)
		}
	}
}

func TestBlocksThatComeWholeWithTheStart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-33")
	b := newBench(t, fourRoutes)
	whole := []string{
		`{"signature":"c2ln","thinking":"hm","type":"thinking"}`,
		`{"citations":[{"type":"web_search_result_location","url":"https://www.example.com/release","encrypted_index":"x"}],"text":"It came out in May.","type":"text"}`,
		`{"id":"toolu_0","input":{"q":"first"},"name":"change","type":"tool_use"}`,
	}
	call := claudeCall(`{"q":"second"}`, "tool_use")
	call[0] = strings.Replace(call[0], `"role":"assistant"`, `"role":"assistant","content":[`+strings.Join(whole, ",")+`]`, 1)
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(call...)))
	reply := b.send("claude", llm.Request{Messages: []llm.Message{said("1", "go")}})
	var got []string
	for i, block := range reply.Blocks {
		got = append(got, fmt.Sprint(block.Kind, " ", block.Text, block.ID, string(block.Input)))
		if i < len(whole) && string(block.Native) != whole[i] {
			t.Errorf("%s is kept as %s", whole[i], block.Native)
		}
	}
	want := []string{"reasoning ", "text It came out in May. ([example.com](https://www.example.com/release))", `call toolu_0{"q":"first"}`, `call toolu_1{"q":"second"}`}
	if !slices.Equal(got, want) {
		t.Errorf("the reply has\n%q\nwant\n%q", got, want)
	}
}

func TestCommentaryIsNoAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-5")
	message := func(phase, text string) string {
		return `{"type":"response.output_item.done","item":{"type":"message","role":"assistant","phase":"` + phase + `","content":[{"type":"output_text","text":"` + text + `"}]}}`
	}
	done := `{"type":"response.completed","response":{}}`
	b := newBench(t, fourRoutes)
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(message("commentary", "Looking."), message("final_answer", "It is blue."), done)))
	if got := b.send("gpt", llm.Request{Messages: []llm.Message{said("1", "go")}}); got.Text() != "It is blue." || !strings.Contains(string(got.Blocks[0].Native), "commentary") {
		t.Fatalf("%+v", got)
	}
	b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(message("commentary", "Only this."), done)))
	if got := b.send("gpt", llm.Request{Messages: []llm.Message{said("1", "go")}}).Text(); got != "Only this." {
		t.Fatal(got)
	}
}

func TestShortAnswers(t *testing.T) {
	spec.Covers(t, "MDL-17")
	shape := json.RawMessage(`{"type":"object","properties":{"reply":{"type":"boolean"}},"required":["reply"],"additionalProperties":false}`)
	for _, key := range fourKeys {
		synctest.Test(t, func(t *testing.T) {
			b := newBench(t, fourRoutes)
			var mu sync.Mutex
			var replies []*fakemodel.Reply
			b.fake.SetScript(func(fakemodel.Request) *fakemodel.Reply {
				mu.Lock()
				defer mu.Unlock()
				next := replies[0]
				if len(replies) > 1 {
					replies = replies[1:]
				}
				return next
			})
			ask := func(want string, requests int, script ...*fakemodel.Reply) error {
				t.Helper()
				mu.Lock()
				replies = script
				mu.Unlock()
				before := len(b.fake.Requests())
				got, err := b.models.Ask(t.Context(), b.models.Model(key), llm.Request{System: []string{"decide"}, Schema: shape, Messages: []llm.Message{said("", "hello")}})
				if n := len(b.fake.Requests()) - before; string(got) != want || n != requests {
					t.Fatalf("%s: %q after %d requests, want %q after %d: %v", key, got, n, want, requests, err)
				}
				return err
			}
			good := fakemodel.Text(`{"reply":true}`)
			ask(`{"reply":true}`, 1, good)
			raw := string(b.last().Raw)
			if !strings.Contains(raw, `"reply":{"type":"boolean"}`) || !strings.Contains(raw, "2048") || !strings.Contains(raw, `"low"`) {
				t.Fatalf("%s: %s", key, raw)
			}
			slow := fakemodel.Text(`{"reply":true}`)
			slow.Hold = 6 * time.Second
			ask(`{"reply":true}`, 2, slow, good)
			ask(`{"reply":true}`, 2, &fakemodel.Reply{Status: 500}, good)
			ask(`{"reply":true}`, 2, fakemodel.Text(`{"reply":`), good)
			start := time.Now()
			if err := ask("", 2, slow); err == nil || time.Since(start) != 12*time.Second {
				t.Fatalf("%s: a slow model: %v after %s", key, err, time.Since(start))
			}
			if err := ask("", 2, fakemodel.Text("yes")); err == nil {
				t.Fatalf("%s: prose passed as an answer", key)
			}
			if err := ask("", 1, &fakemodel.Reply{Status: 401}); err == nil {
				t.Fatalf("%s: a refused key passed", key)
			}
		})
	}
}

func TestBusyAndBrokenProvidersAreAskedAgain(t *testing.T) {
	spec.Covers(t, "MDL-21")
	good := fakemodel.Text("fine")
	cut := fakemodel.Text("half of the ans")
	cut.Cut = true
	busy, late := &fakemodel.Reply{Status: 529}, &fakemodel.Reply{Status: 504, Hold: time.Minute}
	for _, key := range fourKeys {
		for _, c := range []struct {
			name   string
			script []*fakemodel.Reply
			took   time.Duration
			ok     bool
		}{
			{"busy", []*fakemodel.Reply{busy, {Status: 503}, {Status: 429}, good}, 22 * time.Second, true},
			{"always busy", []*fakemodel.Reply{busy, busy, busy, busy, good}, 22 * time.Second, false},
			{"asks for time", []*fakemodel.Reply{{Status: 429, RetryAfter: 20}, good}, 20 * time.Second, true},
			{"asks for too much time", []*fakemodel.Reply{{Status: 429, RetryAfter: 31}, good}, 0, false},
			{"fails", []*fakemodel.Reply{{Status: 500}, {Status: 504}, {Status: 500}, good}, 22 * time.Second, true},
			{"fails after a minute", []*fakemodel.Reply{late, late, good}, 122 * time.Second, false},
			{"broken off", []*fakemodel.Reply{cut, cut, cut, good}, 22 * time.Second, true},
			{"always broken off", []*fakemodel.Reply{cut, cut, cut, cut, good}, 22 * time.Second, false},
		} {
			synctest.Test(t, func(t *testing.T) {
				b := newBench(t, fourRoutes)
				script := c.script
				b.fake.SetScript(func(fakemodel.Request) *fakemodel.Reply {
					next := script[0]
					script = script[1:]
					return next
				})
				start := time.Now()
				reply, err := b.models.Send(t.Context(), b.models.Model(key), llm.Request{Messages: []llm.Message{said("1", "go")}})
				if took := time.Since(start); (err == nil) != c.ok || took != c.took || (c.ok && reply.Text() != "fine") {
					t.Errorf("%s, %s: %q after %s: %v %v", key, c.name, reply.Text(), took, err, b.reported)
				}
			})
		}
	}
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t, fourRoutes)
		tries := 0
		b.open(entry("claude"), direct(b.fake), hosts{"api.anthropic.com": http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch tries++; tries {
			case 1:
				w.WriteHeader(http.StatusNotFound)
				io.WriteString(w, "<html>no upstream</html>")
			case 2:
				transcript(`{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`).ServeHTTP(w, r)
			default:
				b.fake.Handler().ServeHTTP(w, r)
			}
		})})
		start := time.Now()
		b.send("claude", llm.Request{Messages: []llm.Message{said("1", "go")}})
		if took := time.Since(start); took != 7*time.Second {
			t.Fatalf("a gateway without upstream and an overload in the answer took %s: %v", took, b.reported)
		}
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		b.fake.SetScript(func(fakemodel.Request) *fakemodel.Reply { return busy })
		if _, err := b.models.Send(ctx, b.models.Model("claude"), llm.Request{Messages: []llm.Message{said("1", "go")}}); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("out of time while waiting: %v", err)
		}
	})
}

func TestFileRefusedWithinTheAnswerIsARefusal(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-18")
	for key, event := range map[string]string{
		"gpt":    `{"type":"response.failed","response":{"error":{"code":"image_parse_error","message":"The image could not be read."}}}`,
		"claude": `{"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}`,
		"gemini": `{"error":{"code":400,"message":"Unable to process input image","status":"INVALID_ARGUMENT"}}`,
	} {
		b := newBench(t, fourRoutes)
		b.open(fourRoutes, direct(b.fake), everywhere(b, transcript(event)))
		_, err := b.models.Send(t.Context(), b.models.Model(key), llm.Request{Messages: []llm.Message{picture("1", "a.png", 9)}})
		if f, ok := errors.AsType[*llm.Failure](err); !ok || f.Status != http.StatusBadRequest || len(b.reported) != 1 {
			t.Errorf("%s: %v after %d tries", key, err, len(b.reported))
		}
	}
}

func TestOtherRefusalsAreFinal(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-22")
	secret := "sk-" + strings.Repeat("abcd1234", 4)
	for _, c := range []struct {
		status int
		answer string
		want   string
	}{
		{400, `{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens is too large for ` + secret + ` ` + strings.Repeat("x", 900) + `"}}`, "invalid_request_error: max_tokens is too large"},
		{401, `{"error":{"message":"Incorrect API key provided: abc***xyz","type":"invalid_request_error","code":"invalid_api_key"}}`, "invalid_request_error invalid_api_key"},
		{403, `[{"error":{"code":403,"message":"account x lacks a permission","status":"PERMISSION_DENIED"}}]`, "PERMISSION_DENIED"},
		{404, `{"type":"error","error":{"type":"not_found_error","message":"model: claude-none"}}`, "not_found_error: model: claude-none"},
		{413, `oops`, "request entity too large"},
	} {
		b := newBench(t, fourRoutes)
		tries := 0
		b.open(fourRoutes, direct(b.fake), everywhere(b, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			tries++
			w.WriteHeader(c.status)
			io.WriteString(w, c.answer)
		})))
		_, err := b.models.Send(t.Context(), b.models.Model("claude"), llm.Request{Messages: []llm.Message{said("1", "go")}})
		f, ok := errors.AsType[*llm.Failure](err)
		if !ok || f.Status != c.status || tries != 1 {
			t.Fatalf("%d: %v after %d tries", c.status, err, tries)
		}
		if !strings.HasPrefix(f.Reason, c.want) || len(f.Reason) > 340 || strings.Contains(f.Reason, secret) || strings.Contains(f.Reason, "abc***") {
			t.Errorf("%d: reason %q", c.status, f.Reason)
		}
		if len(b.reported) != 1 || !strings.Contains(b.reported[0], f.Reason) {
			t.Errorf("reported: %v", b.reported)
		}
	}
}

func TestLostResultIsReported(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-26")
	for _, key := range fourKeys {
		b := newBench(t, fourRoutes)
		b.fake.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
			if len(r.Messages) > 1 {
				return nil
			}
			one, two := fakemodel.Tool("lookup", map[string]string{"q": "1"}), fakemodel.Tool("change", map[string]string{"q": "2"})
			return &fakemodel.Reply{Content: append(one.Content, two.Content...), StopReason: "tool_use"}
		})
		r := llm.Request{Tools: tools("lookup", "change"), Messages: []llm.Message{said("1", "go")}}
		b.keep(&r, "1", b.send(key, r))
		half := r
		half.Messages = slices.Clone(r.Messages)
		half.Messages[2].Blocks = half.Messages[2].Blocks[:1]
		half.Messages = append(half.Messages, said("2", "and now?"))
		b.send(key, half)
		if text := b.last().AllText(); count(text, "result of lookup") != 1 || count(text, "check whether it took effect") != 1 {
			t.Fatalf("%s: %s", key, text)
		}
		r.Messages = append(r.Messages[:2], said("2", "and now?"))
		b.send(key, r)
		if text := b.last().AllText(); count(text, "check whether it took effect") != 2 {
			t.Fatalf("%s: %s", key, text)
		}
	}
}
