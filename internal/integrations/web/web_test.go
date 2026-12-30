package web_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/integrations/web"
	"lumi/internal/netguard"
	"lumi/internal/pagereader"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	docs    = "https://docs.example.com/guide?a=1&b=2"
	refused = "web_fetch refused: it reads only a link a person sent in this conversation exactly as sent"
)

type home struct {
	*house.House
	mu   sync.Mutex
	read []string
	next []*fakemodel.Reply
}

func newHome(t *testing.T) *home {
	t.Helper()
	h := &home{House: house.New(t)}
	reader := fakehost.New(t, http.HandlerFunc(h.page))
	h.Kinds = []tool.Integration{
		web.Reading(web.Pages{Reader: &pagereader.Reader{HTTP: reader, Base: "https://reader.example.com/v1beta", Model: "gemini-flash", Key: "synthetic"}, DB: h.DB}),
		web.Searching(true),
	}
	h.Tools = func(run.Run) []tool.Tool {
		return []tool.Tool{run.AskUser(h.Clock.Now), tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			return tool.Result{Text: "a private number and " + docs}, nil
		})}
	}
	for _, k := range h.Kinds {
		c, err := rig.Connect(t.Context(), h.Settings, k.Kind, k.Title, nil, nil)
		h.Must(err)
		_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{k.Name: c.ID})
		h.Must(err)
	}
	h.Model.SetScript(h.script)
	return h
}

func (h *home) page(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Contents []struct{ Parts []struct{ Text string } }
	}
	raw, _ := io.ReadAll(r.Body)
	json.Unmarshal(raw, &in)
	address, _, _ := strings.Cut(strings.TrimPrefix(in.Contents[0].Parts[0].Text, "Page: "), "\n")
	h.mu.Lock()
	h.read = append(h.read, address)
	h.mu.Unlock()
	json.NewEncoder(w).Encode(map[string]any{"candidates": []any{map[string]any{
		"finishReason": "STOP", "content": map[string]any{"parts": []any{map[string]any{"text": "The port is 8123."}}},
		"urlContextMetadata": map[string]any{"urlMetadata": []any{map[string]any{"retrievedUrl": address, "urlRetrievalStatus": "URL_RETRIEVAL_STATUS_SUCCESS"}}},
	}}})
}

func (h *home) pages() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.read)
}

func (h *home) then(steps ...*fakemodel.Reply) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.next = steps
}

func (h *home) script(r fakemodel.Request) *fakemodel.Reply {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.next) > 0 {
		step := h.next[0]
		h.next = h.next[1:]
		return step
	}
	last := r.Blocks(len(r.Messages) - 1)
	var text string
	json.Unmarshal(last[len(last)-1].Content, &text)
	return fakemodel.Text(fmt.Sprintf("END %d %s", len(h.read), text))
}

func fetch(url string) *fakemodel.Reply {
	return fakemodel.Tool("web_fetch", map[string]string{"url": url, "question": "What is the port?"})
}

func searched(url string) *fakemodel.Reply {
	page := fakemodel.Page{URL: url, Title: "A page"}
	r := fetch(url)
	r.Content = append([]fakemodel.Block{{Type: "search", Text: "words", Pages: []fakemodel.Page{page}}}, r.Content...)
	return r
}

func (h *home) maySearch() []bool {
	var out []bool
	for _, r := range h.Model.Requests() {
		out = append(out, strings.Contains(string(r.Raw), `"max_uses":1`) && r.HasTool("web_search"))
	}
	return out
}

func (h *home) mention(thread, text string, steps ...*fakemodel.Reply) string {
	h.T.Helper()
	h.then(steps...)
	ts := h.Mention(rig.Requester, thread, text)
	h.Idle()
	return ts
}

func (h *home) last(root string) string {
	h.T.Helper()
	all := h.Own(root)
	return all[len(all)-1].Plain()
}

func TestOnlyALinkAPersonSentIsRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-1", "WEB-7", "WEB-8", "WEB-9")
	h := newHome(t)
	h.Slack.SetTopic(rig.Channel, "Runbook: https://runbook.example.com/topic")
	root := h.Say(rig.Colleague, "", "I read <https://docs.example.com/guide?a=1&amp;b=2#ports|the guide>.")
	h.Slack.Send(fakeslack.Draft{BotID: "B0E2EA0009", BotName: "status", Channel: rig.Channel, Thread: root, Text: "https://status.example.com/bot"})
	h.mention(root, "What is the port? See (https://www.example.org/request).", fetch(docs+"#other"))
	if text := h.last(root); !strings.Contains(text, "END 1 Retrieved: "+docs) || !strings.Contains(text, "The port is 8123.") {
		t.Fatalf("the link of the thread: %s", text)
	}
	h.mention(root, "and now?", fetch("https://www.example.org/request"))
	if text := h.last(root); !strings.Contains(text, "END 2 ") {
		t.Fatalf("the link of the request: %s", text)
	}
	for _, other := range []string{docs + "&secret=1", "https://docs.example.com/guide", "https://docs.example.com/guide?a=1", "http://docs.example.com/guide?a=1&b=2", "https://status.example.com/bot", "https://www.example.org/request)", "https://runbook.example.com/topic"} {
		h.mention(root, "again", fetch(other))
		if text := h.last(root); !strings.Contains(text, "END 2 "+refused) {
			t.Errorf("%s: %s", other, text)
		}
	}
	if got := h.pages(); !slices.Equal(got, []string{docs, "https://www.example.org/request"}) {
		t.Errorf("the reader got %q", got)
	}
	if log := h.Logged(); strings.Contains(log, "docs.example.com") || !strings.Contains(log, "web_fetch refused") {
		t.Errorf("the log: %s", log)
	}
}

func TestALinkWithLettersOutsideASCII(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-19")
	h := newHome(t)
	const address = "https://xn--bcher-kva.example/new"
	root := h.mention("", "What is on <https://bücher.example/new>?", fetch("https://bücher.example/new"))
	h.mention(root, "and now?", fetch(address))
	if text := h.last(root); !strings.Contains(text, "END 2 Retrieved: "+address) {
		t.Error(text)
	}
	if got := h.pages(); !slices.Equal(got, []string{address, address}) {
		t.Errorf("the reader got %q", got)
	}
}

func TestLinksOfCorrectionsAndAnswers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-7", "WEB-9")
	h := newHome(t)
	question := func(options ...string) *fakemodel.Reply {
		var list []map[string]string
		for _, o := range options {
			list = append(list, map[string]string{"label": o})
		}
		return fakemodel.Tool("ask_user", map[string]any{"question": "Which page?", "options": list})
	}
	h.then(question("https://example.com/pressed", "None"), fetch("https://example.com/pressed"))
	root := h.Mention(rig.Requester, "", "Which one?")
	asked := h.Posted(root, "Which page?")
	h.Slack.Click(rig.Requester, rig.Channel, asked.TS, asked.Buttons()[0])
	h.Posted(root, "END 0 "+refused)
	h.Idle()

	h.then(question("None"), fetch("https://example.com/typed"))
	root = h.Mention(rig.Requester, "", "Which one?")
	h.Posted(root, "Which page?")
	h.Say(rig.Requester, root, "https://example.com/typed")
	h.Posted(root, "END 1 Retrieved: https://example.com/typed")
	h.Idle()

	slow := fakemodel.Tool("lookup", struct{}{})
	slow.Hold = 500_000_000
	h.then(slow, fetch("https://example.com/correction"))
	before := len(h.Model.Requests())
	root = h.Mention(rig.Requester, "", "Look.")
	rig.Eventually(t, "the first step", func() bool { return len(h.Model.Requests()) > before })
	h.Mention(rig.Requester, root, "I mean https://example.com/correction")
	h.Posted(root, "END 2 Retrieved: https://example.com/correction")
}

func TestLinksOfATrustedBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-9")
	const app = "B0E2EALERT"
	h := newHome(t)
	_, err := h.Settings.SaveTrustedBots(t.Context(), rig.Actor, fakeslack.TeamID, []settings.TrustedBot{{BotID: app, Channels: []string{rig.Channel}}})
	h.Must(err)
	says := func(thread, text string) string {
		return h.Slack.Send(fakeslack.Draft{BotID: app, BotName: "Alerts", Channel: rig.Channel, Thread: thread, Text: text})
	}
	root := h.Say(rig.Colleague, "", "Something happens.")
	says(root, "https://example.com/earlier")
	h.then(fetch("https://example.com/earlier"))
	says(root, "<@"+fakeslack.BotUser+"> look")
	h.Posted(root, "END 0 "+refused)
	h.Idle()

	slow := fakemodel.Tool("lookup", struct{}{})
	slow.Hold = 500_000_000
	h.then(slow, fetch("https://example.com/correction"))
	before := len(h.Model.Requests())
	root = says("", "<@"+fakeslack.BotUser+"> look")
	rig.Eventually(t, "the first step", func() bool { return len(h.Model.Requests()) > before })
	says(root, "<@"+fakeslack.BotUser+"> I mean https://example.com/correction")
	h.Posted(root, "END 0 "+refused)
	h.Idle()

	h.Must(rig.Choose(t.Context(), h.Settings, rig.Channel, func(c *settings.Choices) { c.NewThreads = true }))
	h.then(fetch("https://example.com/runbook"), fakemodel.Text("**No action needed.** The runbook says so."))
	h.Posted(says("", "Checkout fails, see https://example.com/runbook"), "The runbook says so.")
	requests := h.Model.Requests()
	if text := requests[len(requests)-1].AllText(); !strings.Contains(text, "Retrieved: https://example.com/runbook") {
		t.Errorf("the model reads:\n%s", text)
	}
}

func TestPrivateDataEndsWebLookups(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-4", "WEB-5", "WEB-10", "WEB-11", "TOL-11")
	h := newHome(t)
	const found = "https://found.example.com/a"
	root := h.mention("", "Search.", searched(found), fakemodel.Tool("lookup", struct{}{}), fetch(found), fetch("https://example.com/made-up"))
	if got := h.maySearch(); !slices.Equal(got, []bool{true, true, false, false, false}) {
		t.Errorf("may search before and after the lookup: %v", got)
	}
	if got := h.pages(); !slices.Equal(got, []string{found}) {
		t.Errorf("pages read: %q", got)
	}
	if text := h.Model.Requests()[2].AllText(); !strings.Contains(text, `"url":"`+found) {
		t.Errorf("the model does not know of its search: %s", text)
	}
	if text := h.last(root); !strings.Contains(text, "END 1 "+refused) {
		t.Errorf("the answer: %s", text)
	}
	h.Mention(rig.Requester, root, "!restart")
	h.Posted(root, "Restarted")
	h.mention(root, "And "+docs+"?", fetch(docs))
	if got := h.maySearch(); got[len(got)-1] {
		t.Error("the model can search again after !restart")
	}
	if got := h.pages(); !slices.Equal(got, []string{found, docs}) {
		t.Errorf("a sent link is still read; got %q", got)
	}
	h.mention("", "Another thread.", fetch(found))
	if got := h.maySearch(); !got[len(got)-1] || len(h.pages()) != 2 {
		t.Errorf("another thread may search %t; pages %q: a search of another run counts", got[len(got)-1], h.pages())
	}
}

func TestASearchThatIsNotAvailable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-18")
	const told = "END 0 Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest."
	search := fakemodel.Tool("web_search", map[string]string{"query": "the port"})
	for name, steps := range map[string][]*fakemodel.Reply{
		"after private data":           {fakemodel.Tool("lookup", struct{}{}), search},
		"in a channel without the web": {search},
	} {
		h := newHome(t)
		if len(steps) == 1 {
			h.Kinds = nil
		}
		root := h.mention("", "What is the port?", steps...)
		if text := h.last(root); !strings.Contains(text, told) {
			t.Errorf("%s: %s", name, text)
		}
		if got := h.maySearch(); got[len(got)-1] {
			t.Errorf("%s: the model may search", name)
		}
		h.mention(root, "And now?")
		if text := h.last(root); !strings.Contains(text, "END 0 ") || strings.Contains(text, "not available") {
			t.Errorf("%s: the next answer: %s", name, text)
		}
	}
}

func TestASearchBesidePrivateDataIsNotAvailable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-21")
	const told = "Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest."
	search, lookup := fakemodel.Block{Type: "search_call", ID: "srvtoolu_1", Text: "the port"}, fakemodel.Tool("lookup", struct{}{}).Content[0]
	for name, step := range map[string][]fakemodel.Block{"before": {search, lookup}, "after": {lookup, search}} {
		h := newHome(t)
		root := h.mention("", "What is the port?", &fakemodel.Reply{StopReason: "tool_use", Content: step})
		if text := h.last(root); !strings.Contains(text, "END 0 ") {
			t.Fatalf("called %s: %s", name, text)
		}
		h.mention(root, "And now?")
		for i, r := range h.Model.Requests()[1:] {
			if text := r.AllText(); strings.Count(string(r.Raw), `"content":"`+told) != 1 || !strings.Contains(text, "a private number") || !strings.Contains(text, `{"query":"the port"}`) {
				t.Errorf("called %s, request %d does not tell of the search: %s", name, i+2, r.Raw)
			}
		}
	}
}

func TestAThreadWithForeignAnswersIsPrivate(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-12")
	h := newHome(t)
	says := func(thread, event, payload, text string) {
		t.Helper()
		_, err := h.Guard.Post(t.Context(), access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: thread, User: rig.Requester, Source: thread}, access.Message{Text: text, Metadata: &slackapi.Metadata{EventType: event, EventPayload: json.RawMessage(payload)}})
		h.Must(err)
	}
	private := h.mention("", "Look it up.", fakemodel.Tool("lookup", struct{}{}))
	own := h.mention("", "Hello.")
	id := func(root string) string {
		var out string
		h.Must(h.DB.QueryRow(t.Context(), "select id::text from runs where thread_ts = $1", root).Scan(&out))
		return `{"run_id":"` + out + `"}`
	}
	for name, c := range map[string]struct {
		event, payload, text string
		search               bool
	}{
		"nothing of the bot":            {search: true},
		"an answer of another version":  {event: "support_agent_run", payload: `{"run_id":"wrun_1"}`, text: "The number is 7."},
		"a cross-post of a private run": {event: "lumi_cross_post", payload: id(private), text: "The number is 7."},
		"a post of an open run":         {event: "lumi_cross_post", payload: id(own), text: "Hello.", search: true},
		"a reply to a command":          {event: "lumi_reply", payload: `{"key":"x"}`, text: "Muted.", search: true},
	} {
		root := h.Say(rig.Colleague, "", "Something happens.")
		if c.text != "" {
			says(root, c.event, c.payload, c.text)
		}
		h.mention(root, "What is this?")
		if got := h.maySearch(); got[len(got)-1] != c.search {
			t.Errorf("%s: the model may search: %t", name, got[len(got)-1])
		}
	}
	h.Slack.Join(rig.Channel, fakeslack.BotUser, rig.Requester)
	h.mention(h.InChannel("I'm on in this channel now").TS, "What is new?")
	if got := h.maySearch(); !got[len(got)-1] {
		t.Error("below the greeting the model cannot search")
	}
}

func TestInternalAddressesAreRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-13", "WEB-14", "WEB-16")
	r := rig.New(t)
	internal, err := netguard.ParseDestinations("*.corp.example.com")
	r.Must(err)
	d := r.Use(web.Reading(web.Pages{Reader: &pagereader.Reader{HTTP: fakehost.New(t, http.NotFoundHandler())}, DB: r.DB, Refused: internal}), nil, nil)
	for _, url := range []string{"https://user:pass@example.com/", "http://10.0.0.1/", "https://example.com:8443/", "https://wiki.internal/", "https://wiki.corp.example.com/x", "ftp://example.com/", "nothing"} {
		if got := d.Call("web_fetch", `{"url":"`+url+`","question":"What is it?"}`); !got.Error || got.Text != "web_fetch requires a public HTTP(S) URL without credentials" {
			t.Errorf("%s: %+v", url, got)
		}
	}
	for _, question := range []string{"ab", strings.Repeat("x", 501)} {
		if got := d.Call("web_fetch", `{"url":"https://example.com/","question":"`+question+`"}`); !got.Error || !strings.Contains(got.Text, "between 3 and 500 characters") {
			t.Errorf("a question of %d characters: %+v", len(question), got)
		}
	}
}

func TestTheConnectionsSayWhatIsMissing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-5")
	r := rig.New(t)
	for _, c := range []struct {
		kind tool.Integration
		want string
	}{
		{web.Reading(web.Pages{}), "PAGE_READER_MODEL and PAGE_READER_API_KEY"},
		{web.Searching(false), "No model of this deployment can search the web."},
		{web.Searching(true), ""},
	} {
		if got := r.Use(c.kind, nil, nil).Check(); !strings.Contains(got.Problem, c.want) || (got.Problem == "") != (c.want == "") {
			t.Errorf("%s: %q, want %q", c.kind.Title, got.Problem, c.want)
		}
	}
}
