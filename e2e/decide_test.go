package e2e

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/world"
	"lumi/internal/spec"
)

const threeCases = `"cases": {
	"thread": [{"name": "short order", "bot": "UBOT", "earlier": [{"by": "U1", "text": "<@UBOT> how many?"}, {"own": true, "text": "42"}], "newest": {"by": "U1", "text": "and in May?"}, "expected": "reply"}],
	"message": [{"name": "an FYI", "channel": "support", "instructions": "Answer questions.", "text": "FYI: we deploy", "expected": "silent"}],
	"alert": [{"name": "disk full", "channel": "alerts", "text": "Triggered: disk full", "expected": "reply"}]
}`

func deciding(t *testing.T, verdict func(r fakemodel.Request, before int) *fakemodel.Reply) *world.World {
	t.Helper()
	w := world.New(t)
	for _, name := range []string{"DATABASE_URL", "ENCRYPTION_KEY", "SLACK_APP_TOKEN"} {
		delete(w.Env, name)
	}
	w.Env["THREAD_REPLY_MODEL"] = "opus"
	var mu sync.Mutex
	asked := map[string]int{}
	w.Model.Judge(func(r fakemodel.Request) *fakemodel.Reply {
		mu.Lock()
		defer mu.Unlock()
		asked[r.AllText()]++
		if special := verdict(r, asked[r.AllText()]-1); special != nil {
			return special
		}
		return fakemodel.Verdict(!strings.Contains(r.AllText(), "FYI"))
	})
	return w
}

func TestTheRealModelIsAskedAboutKnownCases(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67", "REP-69")
	w := deciding(t, func(fakemodel.Request, int) *fakemodel.Reply { return nil })
	got := w.Run("{"+threeCases+"}", "decide")
	const want = "Model: claude-opus-5-5 (opus, route anthropic), 3 calls for each case\nReplaced prompts: none\n\n" +
		"thread: 1 case, 3 calls: 3 right, 0 wrong, 0 failed\nmessage: 1 case, 3 calls: 3 right, 0 wrong, 0 failed\nalert: 1 case, 3 calls: 3 right, 0 wrong, 0 failed\n"
	if got.Code != 0 || got.Out != want || got.Err != "" {
		t.Errorf("a right run: %+v", got)
	}
	texts := map[string]int{}
	for _, r := range w.Model.Decisions() {
		texts[r.Model+": "+r.AllText()]++
	}
	for _, text := range []string{
		"Thread, oldest first (the last 2 messages before the newest):\n[Writer] @Assistant how many?\n[Assistant] 42\n\nNewest message, from Writer:\nand in May?",
		"Channel: #support\n\n<channel_instructions>\nAnswer questions.\n</channel_instructions>\n\n<message>\nFYI: we deploy\n</message>",
		"Channel: #alerts\n\nThe channel has no instructions.\n\n<message>\nTriggered: disk full\n</message>",
	} {
		if texts["claude-opus-5-5: "+text] != 3 {
			t.Errorf("the model did not read three times\n%s\nbut %v", text, texts)
		}
	}
	if got := w.Run(`{"cases": {"alert": [{"name": "a", "channel": "alerts", "text": "x", "expected": "reply"}]}}`, "decide", "-n", "1"); got.Code != 0 || !strings.HasSuffix(got.Out, "\n\nalert: 1 case, 1 call: 1 right, 0 wrong, 0 failed\n") {
		t.Errorf("one prompt, asked once: %+v", got)
	}
}

func TestASingleWrongVerdictOrFailedCallFails(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67")
	w := deciding(t, func(r fakemodel.Request, before int) *fakemodel.Reply {
		switch text := r.AllText(); {
		case before == 1 && strings.Contains(text, "in May"):
			return fakemodel.Verdict(false)
		case before == 2 && strings.Contains(text, "disk full"):
			return &fakemodel.Reply{Status: 400}
		}
		return nil
	})
	got := w.Run("{"+threeCases+"}", "decide")
	for _, line := range []string{
		`thread "short order": expected reply; 2 right, 1 wrong, 0 failed`,
		`alert "disk full": expected reply; 2 right, 0 wrong, 1 failed: the model answered HTTP 400: overloaded_error: synthetic failure`,
		"thread: 1 case, 3 calls: 2 right, 1 wrong, 0 failed", "message: 1 case, 3 calls: 3 right, 0 wrong, 0 failed", "alert: 1 case, 3 calls: 2 right, 0 wrong, 1 failed",
	} {
		if !strings.Contains(got.Out, "\n"+line+"\n") {
			t.Errorf("no line %q", line)
		}
	}
	if got.Code != 1 || strings.Contains(got.Out, "an FYI") || !strings.Contains(got.Err, "2 of 3 cases missed their verdict") {
		t.Errorf("got %+v", got)
	}
}

func TestARunThatMeetsTheLimitSaysWhatItLeftOut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-71")
	w := deciding(t, func(r fakemodel.Request, before int) *fakemodel.Reply {
		switch text := r.AllText(); {
		case strings.Contains(text, "always refused"), before == 0 && strings.Contains(text, "refused once"):
			return &fakemodel.Reply{Status: http.StatusTooManyRequests}
		case strings.Contains(text, "broken"):
			return &fakemodel.Reply{Status: http.StatusBadRequest}
		}
		return nil
	})
	const (
		right   = "message: 1 case, 1 call: 1 right, 0 wrong, 0 failed\n"
		failed  = "message: 1 case, 1 call: 0 right, 0 wrong, 1 failed\n"
		notMade = "alert: 1 case, 1 call: 0 right, 0 wrong, 0 failed, 1 not made\n"
		limit   = "lumi: the provider's limit of requests was reached (HTTP 429)"
		again   = "; repeat the run in a few minutes\n"
	)
	for _, c := range []struct{ message, alert, out, err string }{
		{"always refused 1", "disk full 1", failed + notMade, limit + ", 1 of 2 calls not made" + again},
		{"refused once 2", "disk full 2", right + notMade, limit + ", 1 of 2 calls not made" + again},
		{"disk full 3", "always refused 3", right + strings.Replace(failed, "message", "alert", 1), limit + again},
		{"broken 4", "refused once 4", failed + strings.Replace(right, "message", "alert", 1), "lumi: 1 of 2 cases missed their verdict\n"},
		{"disk full 5", "refused once 5", right + strings.Replace(right, "message", "alert", 1), ""},
	} {
		got := w.Run(fmt.Sprintf(`{"cases": {"message": [{"name": "one", "channel": "support", "text": %q, "expected": "reply"}],
			"alert": [{"name": "two", "channel": "alerts", "text": %q, "expected": "reply"}]}}`, c.message, c.alert), "decide", "-n", "1")
		if (got.Code == 0) != (c.err == "") || !strings.HasSuffix(got.Out, "\n\n"+c.out) || got.Err != c.err {
			t.Errorf("%s, then %s: %+v", c.message, c.alert, got)
		}
	}
}

func TestAReplacedPromptIsSentForItsCasesOnly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-68")
	w := deciding(t, func(fakemodel.Request, int) *fakemodel.Reply { return nil })
	texts := map[string]string{"thread": "and in May?", "message": "FYI: we deploy", "alert": "Triggered: disk full"}
	for prompt, text := range texts {
		before := len(w.Model.Decisions())
		got := w.Run(fmt.Sprintf(`{"prompts": {%q: "Judge like a night watch."}, %s}`, prompt, threeCases), "decide", "-n", "1")
		if got.Code != 0 || !strings.Contains(got.Out, "\nReplaced prompts: "+prompt+"\n") {
			t.Errorf("%s: got %+v", prompt, got)
		}
		seen := w.Model.Decisions()[before:]
		if len(seen) != len(texts) {
			t.Fatalf("%s: %d calls, want %d", prompt, len(seen), len(texts))
		}
		for _, r := range seen {
			own := strings.HasPrefix(r.SystemText(), "You decide whether an AI assistant should answer")
			replaced := strings.Contains(r.SystemText(), "Judge like a night watch.")
			if about := strings.Contains(r.AllText(), text); replaced != about || own == about {
				t.Errorf("with another text for %s the instructions for\n%s\nare\n%s", prompt, r.AllText(), r.SystemText())
			}
		}
	}
}

func TestWhatLumiDecideRefuses(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-67", "REP-68")
	w := deciding(t, func(fakemodel.Request, int) *fakemodel.Reply { return nil })
	one := func(prompt, fields string) string {
		return fmt.Sprintf(`{"cases": {%q: [{"name": "the odd one", %s}]}}`, prompt, fields)
	}
	for _, c := range []struct{ input, want string }{
		{"no JSON", "the standard input is no valid document: "},
		{"{" + threeCases + "} {}", "more follows after the document"},
		{"{}", "there is no case"},
		{`{"case": {}}`, `unknown field "case"`},
		{`{"cases": {"alerts": []}}`, `there is no prompt "alerts"; use thread, message, alert`},
		{one("alert", `"channel": "a", "text": "x", "expected": "reply", "app": false`), `alert case 1 "the odd one": unknown field "app"`},
		{one("message", `"channel": "a", "text": "x", "expected": "reply", "app": true`), `message case 1 "the odd one": unknown field "app"`},
		{one("thread", `"newest": {"by": "U1", "text": "x", "app": true}, "expected": "reply"`), `thread case 1 "the odd one": unknown field "app"`},
		{one("alert", `"channel": "a", "text": "x", "expected": "yes"`), `alert case 1 "the odd one": "expected" must be reply or silent`},
		{one("alert", `"channel": "a", "text": " ", "expected": "reply"`), `alert case 1 "the odd one": it needs "text"`},
		{one("message", `"text": "x", "expected": "reply"`), `message case 1 "the odd one": it needs "channel"`},
		{one("thread", `"newest": {"text": "x"}, "expected": "reply"`), `thread case 1 "the odd one": "newest" needs "by" and "text"`},
		{one("thread", `"earlier": [{"text": "x"}], "newest": {"by": "U1", "text": "x"}, "expected": "reply"`), `thread case 1 "the odd one": message 1 of "earlier" needs either "by" or "own"`},
		{`{"cases": {"alert": [{"channel": "a", "text": "x", "expected": "reply"}]}}`, `alert case 1 "": it needs "name"`},
		{`{"cases": {"alert": [{"name": "a", "channel": "a", "text": "x", "expected": "reply"}, {"name": "a", "channel": "a", "text": "y", "expected": "reply"}]}}`, `alert case 2 "a": another one has this name`},
		{`{"prompts": {"alert": " "}, ` + threeCases + "}", "the text for the prompt alert is empty"},
		{`{"prompts": {"other": "x"}, ` + threeCases + "}", `there is no prompt "other"`},
		{`{"prompts": {"thread": "x"}, "cases": {"alert": [{"name": "a", "channel": "a", "text": "x", "expected": "reply"}]}}`, "the prompt thread is replaced, but has no case"},
	} {
		if got := w.Run(c.input, "decide"); got.Code != 1 || got.Out != "" || !strings.Contains(got.Err, c.want) {
			t.Errorf("%s\ngives %+v, want %q", c.input, got, c.want)
		}
	}
	for _, args := range [][]string{{"-n", "0"}, {"-n", "21"}, {"-m", "x"}, {"more"}} {
		if got := w.Run("{"+threeCases+"}", append([]string{"decide"}, args...)...); got.Code != 1 || !strings.Contains(got.Err, "lumi decide [-n 3] < cases.json") {
			t.Errorf("%v gives %+v", args, got)
		}
	}
	if n := len(w.Model.Decisions()); n != 0 {
		t.Errorf("%d calls for input that is refused", n)
	}
}

func TestLumiDecideNeedsOnlyTheModelsAndShowsNoSecret(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-69")
	w := deciding(t, func(fakemodel.Request, int) *fakemodel.Reply { return nil })
	const secret = "synthetic-provider-key"
	w.Env["NATIVE_ANTHROPIC_API_KEY"] = secret
	w.Proxy.Handle("api.anthropic.com", http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		text, _ := json.Marshal("no access for " + r.Header.Get("X-Api-Key"))
		rw.WriteHeader(http.StatusBadRequest)
		io.WriteString(rw, `{"error": {"type": "refused", "message": `+string(text)+`}}`)
	}))
	if got := w.Run("{"+threeCases+"}", "decide", "-n", "1"); got.Code != 1 || !strings.Contains(got.Out, "no access for [redacted]") || strings.Contains(got.Out+got.Err, secret) {
		t.Errorf("a provider that repeats the key: %+v", got)
	}
	w.Env["HTTPS_PROXY"] = "http://lumi:" + secret + "@"
	delete(w.Env, "MODEL_DEFAULT_KEY")
	got := w.Run("{"+threeCases+"}", "decide")
	if got.Code != 1 || !strings.Contains(got.Err, "MODEL_DEFAULT_KEY is not set") || !strings.Contains(got.Err, "HTTPS_PROXY must be an address") {
		t.Errorf("two wrong settings: %+v", got)
	}
	for _, name := range []string{secret, "DATABASE_URL", "ENCRYPTION_KEY"} {
		if strings.Contains(got.Out+got.Err, name) {
			t.Errorf("%s is named: %+v", name, got)
		}
	}
}

func TestLumiDecideLeavesNothingBesideTheServer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-69")
	w := world.New(t)
	for _, name := range []string{"DATABASE_URL", "ENCRYPTION_KEY", "SLACK_APP_TOKEN"} {
		if w.Env[name] == "" {
			t.Fatalf("%s is not set", name)
		}
	}
	w.Env["LISTEN"] = "nowhere"
	if got := w.Run("", "check"); got.Code != 1 || !strings.Contains(got.Err, "LISTEN must be an address") {
		t.Fatalf("the setting is not wrong for the server: %+v", got)
	}
	got := w.Run(`{"cases": {"alert": [{"name": "disk full", "channel": "alerts", "text": "Triggered: disk full", "expected": "reply"}]}}`, "decide")
	if got.Code != 0 || len(w.Model.Decisions()) != 3 {
		t.Errorf("%d calls, got %+v", len(w.Model.Decisions()), got)
	}
	var requests, runs int
	if err := w.DB.QueryRow(t.Context(), "select (select count(*) from model_requests), (select count(*) from runs)").Scan(&requests, &runs); err != nil {
		t.Fatal(err)
	}
	if calls := w.Slack.Calls(""); requests != 0 || runs != 0 || len(calls) != 0 {
		t.Errorf("%d usage records, %d runs, calls to Slack: %v", requests, runs, calls)
	}
}
