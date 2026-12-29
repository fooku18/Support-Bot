package slacktool_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/run"
	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

func (b *bench) subject() access.Subject {
	ts := b.Slack.Channel(rig.Channel)[0].TS
	return access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: ts, User: rig.Requester, Source: ts}
}

type found struct {
	Messages []struct {
		Text, Permalink, ChannelID string
	}
	Page, NextPage int
	Truncated      bool
}

func (b *bench) search(input string) (out found) {
	b.T.Helper()
	b.Read(slacktool.Search, input, &out)
	return out
}

func TestASearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-7")
	b := newBench(t)
	b.searches.Keep(b.subject(), b.Slack.Action(rig.Requester))
	b.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0003", Name: "closed", Private: true, Members: []string{fakeslack.BotUser, rig.Requester}})
	b.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0004", Name: "open", Members: []string{rig.Outsider}})
	b.Slack.Send(fakeslack.Draft{Channel: "C0E2EC0003", User: rig.Colleague, Text: "checkout is secret"})
	person := b.Slack.Send(fakeslack.Draft{Channel: "C0E2EC0004", User: rig.Outsider, Text: "checkout &amp; login", Blocks: json.RawMessage(`[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"checkout & login, mirrored"}]}]}]`)})
	alarm := b.Slack.Send(fakeslack.Draft{Channel: "C0E2EC0004", Thread: person, BotID: "B0E2E00099", Blocks: json.RawMessage(`[{"type":"header","text":{"type":"plain_text","text":"Checkout down"}}]`)})
	empty := b.Slack.Send(fakeslack.Draft{Channel: "C0E2EC0004", BotID: "B0E2E00099", Blocks: json.RawMessage(`[{"type":"checkout"}]`)})
	own := b.post(b.subject().Thread, slackapi.AnswerEvent, "The checkout works.")
	link := func(channel, ts, thread string) string { return fakeslack.Permalink(channel, ts, thread) }
	want := fmt.Sprintf(`{"page":1,"truncated":false,"messages":[
		{"channel":"alerts","channelId":"%s","author":"Lumi","authorId":"%s","isAuthorBot":true,"fromThisAssistant":true,"date":"%s","text":"The checkout works.\na footer","permalink":"%s"},
		{"channel":"open","channelId":"C0E2EC0004","isAuthorBot":true,"contentUnavailable":true,"date":"%s","text":"","permalink":"%s"},
		{"channel":"open","channelId":"C0E2EC0004","isAuthorBot":true,"date":"%s","text":"Checkout down","permalink":"%s"},
		{"channel":"open","channelId":"C0E2EC0004","author":"outsider","authorId":"%s","isAuthorBot":false,"date":"%s","text":"checkout & login","permalink":"%s"}]}`,
		rig.Channel, fakeslack.BotUser, slackapi.Date(own), link(rig.Channel, own, b.subject().Thread), slackapi.Date(empty), link("C0E2EC0004", empty, ""),
		slackapi.Date(alarm), link("C0E2EC0004", alarm, person), rig.Outsider, slackapi.Date(person), link("C0E2EC0004", person, ""))
	today := time.Now().UTC().Format(time.DateOnly)
	for _, query := range []string{"checkout", " checkout\\n", "after:" + today + " before:" + today + " checkout", "on:" + today + " checkout"} {
		same(t, b.Call(slacktool.Search, `{"query":"`+query+`"}`).Text, want)
	}
	if got := b.search(`{"query":"checkout in:#closed"}`); len(got.Messages) != 0 {
		t.Errorf("from a private channel: %v", got)
	}
	for query, sent := range map[string]string{
		"AFTER:2025-03-01 x before:2025-12-31": "AFTER:2025-02-28 x before:2026-01-01",
		"before:2025-02-30 on:2025-01-01":      "before:2025-02-30 on:2025-01-01",
		"x-after:2025-01-01 after:yesterday":   "x-after:2025-01-01 after:yesterday",
	} {
		b.search(`{"query":"` + query + `"}`)
		all := b.Slack.Calls("assistant.search.context")
		if got := all[len(all)-1].Params.Get("query"); got != sent {
			t.Errorf("%s is sent as %s", query, got)
		}
	}
}

func TestPagesOfASearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-19")
	b := newBench(t)
	b.searches.Keep(b.subject(), b.Slack.Action(rig.Requester))
	for i := range 65 {
		b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: fmt.Sprintf("needle %02d", i)})
	}
	for page, want := range map[int][4]string{1: {"needle 64", "needle 45", "2"}, 2: {"needle 44", "needle 25", "3"}, 3: {"needle 24", "needle 05", "0"}} {
		got := b.search(fmt.Sprintf(`{"query":"needle","page":%d}`, page))
		if n := len(got.Messages); n != 20 || got.Page != page || got.Messages[0].Text != want[0] || got.Messages[19].Text != want[1] || fmt.Sprint(got.NextPage) != want[2] {
			t.Errorf("page %d has %d messages, next %d", page, n, got.NextPage)
		}
	}
	if got := b.search(`{"query":"needle 01","page":2}`); len(got.Messages) != 0 || got.NextPage != 0 {
		t.Errorf("a page that is not there: %v", got)
	}
	for range 20 {
		b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "tower " + strings.Repeat("世", 2_500)})
	}
	got := b.search(`{"query":"tower"}`)
	if n := len(got.Messages); !got.Truncated || n < 5 || n >= 20 || len([]rune(got.Messages[0].Text)) != 2_001 {
		t.Errorf("%d long messages, truncated %v", n, got.Truncated)
	}
	for _, input := range []string{`{"query":"needle","page":4}`, `{"query":"` + strings.Repeat("a", 513) + `"}`, `{"query":" "}`} {
		if result := b.Call(slacktool.Search, input); !result.Error {
			t.Errorf("%.40s: %s", input, result.Text)
		}
	}
}

func TestARefusedSearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-13", "SLT-14", "SLT-8")
	b := newBench(t)
	const ask = "Slack rejected the search permission of this request (it expired). Tell the user to mention the bot again in a new message to search Slack."
	by := b.subject()
	call := func(want string) {
		t.Helper()
		if result := b.Call(slacktool.Search, `{"query":"x"}`); !result.Error || !strings.HasPrefix(result.Text, want) {
			t.Errorf("not %q: %s", want, result.Text)
		}
	}
	call(ask)
	b.searches.Keep(by, b.Slack.Action(rig.Requester))
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "assistant.search.context" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	call("Slack rate limit reached; do not retry now.")
	if n := len(b.Slack.Calls("assistant.search.context")); n != 1 {
		t.Errorf("%d requests", n)
	}
	b.Slack.SetFault(nil)
	b.Slack.Lack("search:read.public")
	call("Slack refused the message search: the app needs the Agents & AI Apps feature and the search:read.public scope")
	b.Slack.Lack()
	b.hear()
	b.Clock.Advance(3 * time.Hour)
	b.Slack.ExpireSearches()
	if !b.searches.Allow(by) {
		t.Fatal("the token is gone before Slack refused it")
	}
	call(ask)
	if b.searches.Allow(by) {
		t.Error("the refused token is kept")
	}
	if log := b.Logged(); !strings.Contains(log, `outcome=token_refused token_age=3h0m`) || strings.Contains(log, "e2e-action") {
		t.Errorf("log: %s", log)
	}
}

func TestAnOlderMentionThatComesLate(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-8")
	b := newBench(t)
	older := b.subject()
	older.Source = "1700000000.000100"
	b.searches.Keep(b.subject(), b.Slack.Action(rig.Requester))
	b.searches.Keep(older, "refused")
	if result := b.Call(slacktool.Search, `{"query":"x"}`); result.Error {
		t.Errorf("the token of an older mention replaces the newest: %s", result.Text)
	}
}

func TestAForkCanSearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FRK-16")
	h := house.New(t)
	old := h.Mention(rig.Requester, "", "STUB_REPLY one")
	h.Posted(old, "one")
	h.Mention(rig.Colleague, old, "!fork go on with it")
	fork := h.InChannel("continued <", "go on with it").TS
	h.Idle()
	in := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: fork, User: rig.Colleague}
	if !h.Searches.Allow(in) {
		t.Error("the sender of !fork cannot search in the new thread")
	}
	if in.User = rig.Requester; h.Searches.Allow(in) {
		t.Error("the requester of the old thread is searched for in the new one")
	}
}

func TestATokenBelongsToOnePersonInOneThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-8")
	h := house.New(t)
	hold := make(chan struct{})
	h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.info" {
			return &fakeslack.Fault{Hold: hold}
		}
		return nil
	})
	root := h.Mention(rig.Requester, "", "hello")
	rig.Eventually(t, "the stored event", func() bool {
		return h.Count("select count(*) from slack_events where payload::text like '%hello%'") > 0
	})
	h.Slack.Click(rig.Requester, rig.Channel, root, fakeslack.Button{ActionID: run.RetryAction, Value: "none"})
	rig.Eventually(t, "the stored click", func() bool {
		return h.Count("select count(*) from slack_events where payload::text like '%resume_stopped_request%'") > 0
	})
	if n := h.Count("select count(*) from slack_events where payload::text like '%action_token%' or payload::text like '%e2e-action%'"); n != 0 {
		t.Error("the token is in the database")
	}
	close(hold)
	h.Posted(root)
	by := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: root, User: rig.Requester}
	reply := by
	reply.Source = h.Say(rig.Requester, root, "and now?")
	h.Idle()
	other, thread := by, by
	other.User, thread.Thread = rig.Colleague, "1700000000.123456"
	if !h.Searches.Allow(reply) || h.Searches.Allow(other) || h.Searches.Allow(thread) {
		t.Errorf("requester %v, colleague %v, another thread %v", h.Searches.Allow(reply), h.Searches.Allow(other), h.Searches.Allow(thread))
	}
	if strings.Contains(h.Logged(), "e2e-action") {
		t.Error("the token is in the log")
	}
	for _, r := range h.Model.Requests() {
		if strings.Contains(r.AllText(), "e2e-action") {
			t.Error("the model has the token")
		}
	}
	h.Clock.Advance(23 * time.Hour)
	h.Mention(rig.Requester, root, "once more")
	h.Idle()
	h.Clock.Advance(23 * time.Hour)
	if !h.Searches.Allow(by) {
		t.Error("the newest mention does not count")
	}
	if h.Clock.Advance(2 * time.Hour); h.Searches.Allow(by) {
		t.Error("the token is kept for more than a day")
	}
}
