package slacktool_test

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/render"
	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

type listing struct {
	Threads []struct {
		Root       struct{ TS, Text, Link string }
		ReplyCount int
		Replies    []struct{ TS, Text, Link string }
	}
	Omitted int
	Next    string
}

func (l listing) roots() []string {
	var out []string
	for _, t := range l.Threads {
		out = append(out, t.Root.Text)
	}
	return out
}

func (b *bench) list(input string) (out listing) {
	b.T.Helper()
	b.Read(slacktool.Threads, input, &out)
	return out
}

func (b *bench) say(user, thread, text string) string {
	return b.Ask(user, thread, text).Source
}

func (b *bench) post(thread, event, text string) string {
	b.T.Helper()
	s := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: thread, User: rig.Requester, Source: thread}
	ts, err := b.Guard.Post(b.T.Context(), s, access.Message{Text: text, Blocks: []any{render.Section(render.Mrkdwn(text)), render.Context("a footer")}, Metadata: &slackapi.Metadata{EventType: event, EventPayload: json.RawMessage(`{}`)}})
	b.Must(err)
	return ts
}

func TestEarlierThreads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-5", "SLT-11")
	b := newBench(t)
	b.Slack.Send(fakeslack.Draft{Channel: elsewhere, User: rig.Colleague, Text: "somewhere else"})
	alert := b.Slack.Send(fakeslack.Draft{Channel: rig.Channel, BotID: "B0E2E00099", BotName: "alarm", Attachments: json.RawMessage(`[{"title":"Error rate"}]`)})
	b.say(rig.Requester, alert, "why?")
	b.post(alert, slackapi.AnswerEvent, "Because of the release.")
	answer := b.post(alert, slackapi.AnswerEvent, "Because of the *second* release.")
	b.post(alert, "support_agent_run_status", "Checking…")
	second := b.say(rig.Colleague, alert, "thanks <@"+rig.Requester+">")
	third := b.say(rig.Colleague, alert, "solved")
	b.Slack.Send(fakeslack.Draft{Channel: rig.Channel, Thread: alert, User: rig.Outsider, Text: strings.Repeat("long ", 100), Broadcast: true})
	fourth := b.Slack.Channel(rig.Channel)[8].TS
	alone := b.say(rig.Colleague, "", "lunch?")
	link := func(ts, thread string) string { return fakeslack.Permalink(rig.Channel, ts, thread) }
	_ = second
	same(t, b.Call(slacktool.Threads, `{}`).Text, fmt.Sprintf(`{"omitted":0,"names":{"%s":"colleague","%s":"outsider"},"threads":[
		{"root":{"ts":"%s","date":"%s","userId":"%s","botName":null,"text":"lunch?","link":"%s"},"replyCount":0,"replies":[]},
		{"root":{"ts":"%s","date":"%s","userId":null,"botName":"alarm","text":"Error rate","link":"%s"},"replyCount":7,"replies":[
			{"ts":"%s","date":"%s","userId":"%s","botName":"lumi","own":true,"text":"Because of the *second* release.","link":"%s"},
			{"ts":"%s","date":"%s","userId":"%s","botName":null,"text":"solved","link":"%s"},
			{"ts":"%s","date":"%s","userId":"%s","botName":null,"text":"%s…","link":"%s"}]}]}`,
		rig.Colleague, rig.Outsider, alone, slackapi.Date(alone), rig.Colleague, link(alone, ""), alert, slackapi.Date(alert), link(alert, ""),
		answer, slackapi.Date(answer), fakeslack.BotUser, link(answer, alert), third, slackapi.Date(third), rig.Colleague, link(third, alert),
		fourth, slackapi.Date(fourth), rig.Outsider, strings.Repeat("long ", 60), link(fourth, alert)))
	if result := b.Call(slacktool.Threads, `{"channel":"`+elsewhere+`"}`); !result.Error || strings.Contains(result.Text, "somewhere else") {
		t.Errorf("a list of another channel: %s", result.Text)
	}
}

func TestThreadsWithWords(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-6")
	b := newBench(t)
	inReply := b.say(rig.Requester, "", "first")
	for i := range 4 {
		b.say(rig.Requester, inReply, fmt.Sprintf("%s the CHECKOUT failed %d times%s", strings.Repeat("x", 400), i, strings.Repeat("y", 400)))
	}
	b.say(rig.Requester, inReply, "nothing")
	inRoot := b.say(rig.Requester, "", "failed checkout")
	b.say(rig.Colleague, inRoot, "one")
	b.say(rig.Colleague, inRoot, "two")
	b.say(rig.Colleague, inRoot, "three")
	b.say(rig.Requester, "", "failed, alone")
	split := b.say(rig.Requester, "", "failed")
	b.say(rig.Requester, split, "checkout")
	words := `"query":"checkout Failed"`
	got := b.list(`{` + words + `}`)
	if roots := strings.Join(got.roots(), "|"); roots != "failed checkout|first" {
		t.Fatalf("threads: %s", roots)
	}
	if r := got.Threads[0].Replies; len(r) != 2 || r[0].Text != "two" || r[1].Text != "three" {
		t.Errorf("replies when only the first message matches: %v", r)
	}
	if r := got.Threads[1].Replies; len(r) != 3 || !strings.HasPrefix(r[0].Text, "xxx") || !strings.Contains(r[0].Text, " …"+strings.Repeat("x", 35)+" the CHECKOUT failed 1 times") || len(r[0].Text) > 320 {
		t.Errorf("replies that match: %v", r)
	}
	b.Clock.Advance(200 * time.Hour)
	if got := b.list(`{` + words + `}`); len(got.Threads) != 0 {
		t.Errorf("200 hours later 48 hours have %v", got.roots())
	}
	if roots := strings.Join(b.list(`{"hours":168,`+words+`}`).roots(), "|"); roots != "" {
		t.Errorf("168 hours have %s", roots)
	}
	if roots := strings.Join(b.list(`{"hours":300,`+words+`}`).roots(), "|"); roots != "failed checkout" {
		t.Errorf("300 hours have %s", roots)
	}
}

func TestTheLimitsOfAList(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-17")
	b := newBench(t)
	for i := range 60 {
		b.say(rig.Colleague, "", fmt.Sprint("alone ", i))
	}
	got := b.list(`{}`)
	if len(got.Threads) != 50 || got.Omitted != 10 || got.Next != "" || got.Threads[0].Root.Text != "alone 59" {
		t.Errorf("%d threads, %d omitted, next %q", len(got.Threads), got.Omitted, got.Next)
	}
	long := strings.Repeat("ä", 400)
	for i := range 40 {
		root := b.say(rig.Colleague, "", fmt.Sprintf("busy %02d %s", i, long))
		b.say(rig.Colleague, root, long)
		b.say(rig.Colleague, root, long)
	}
	seen, pages := map[string]int{}, 0
	for before := ""; ; pages++ {
		result := b.Call(slacktool.Threads, `{"hours":60`+before+`}`)
		var got listing
		b.Must(json.Unmarshal([]byte(result.Text), &got))
		if len(result.Text) > 24_000 || len(got.Threads) > 50 {
			t.Fatalf("%d bytes, %d threads", len(result.Text), len(got.Threads))
		}
		busy := 0
		for _, one := range got.Threads {
			if one.ReplyCount > 0 {
				busy++
				seen[one.Root.Text]++
			}
		}
		if busy > 15 {
			t.Errorf("the replies of %d threads", busy)
		}
		if got.Next == "" {
			break
		}
		before = `,"before":"` + got.Next + `"`
		b.Clock.Advance(time.Minute)
	}
	for text, n := range seen {
		if n != 1 {
			t.Errorf("%d times: %s", n, text)
		}
	}
	if len(seen) != 40 || pages < 2 {
		t.Errorf("%d of 40 threads on %d pages", len(seen), pages+1)
	}
	b.Clock.Advance(49 * time.Hour)
	if got := b.list(`{}`); len(got.Threads) != 0 {
		t.Errorf("49 hours later: %v", got.roots())
	}
	old := slackapi.Timestamp(b.Clock.Now().Add(-50 * time.Hour))
	if result := b.Call(slacktool.Threads, `{"before":"`+old+`"}`); !result.Error || result.Text != "before lies outside the look-back: repeat the hours of the listing that returned it." {
		t.Errorf("with a point outside of the time: %s", result.Text)
	}
	if result := b.Call(slacktool.Threads, `{"hours":8761}`); !result.Error {
		t.Errorf("more than a year: %s", result.Text)
	}
}

func TestALongSearchOfFirstMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-6", "SLT-17")
	b := newBench(t)
	b.say(rig.Colleague, "", "needle old")
	for i := range 1_100 {
		b.say(rig.Colleague, "", fmt.Sprint("hay ", i))
	}
	b.say(rig.Colleague, "", "needle new")
	got := b.list(`{"hours":200,"query":"needle"}`)
	if roots := strings.Join(got.roots(), "|"); roots != "needle new" || got.Next == "" {
		t.Fatalf("%s, next %q", roots, got.Next)
	}
	if n := len(b.Slack.Calls("conversations.history")); n != 5 {
		t.Errorf("%d pages", n)
	}
	got = b.list(`{"hours":200,"query":"needle","before":"` + got.Next + `"}`)
	if roots := strings.Join(got.roots(), "|"); roots != "needle old" || got.Next != "" {
		t.Errorf("then %s, next %q", roots, got.Next)
	}
}

func TestListsLeaveSlackTimeForTheChecks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-18")
	b := newBench(t)
	for i := range 40 {
		b.say(rig.Colleague, b.say(rig.Colleague, "", fmt.Sprintf("%02d", i)), "reply")
	}
	first := b.list(`{}`)
	second := b.list(`{"before":"` + first.Next + `"}`)
	if len(first.Threads) != 15 || len(second.Threads) != 15 {
		t.Fatalf("%d and %d threads", len(first.Threads), len(second.Threads))
	}
	more := `{"before":"` + second.Next + `"}`
	if result := b.Call(slacktool.Threads, more); !result.Error || !strings.HasPrefix(result.Text, "Slack could not be read right now; do not retry in this turn.") {
		t.Errorf("the third list in a minute: %s", result.Text)
	}
	b.Clock.Advance(time.Minute)
	if third := b.list(more); len(third.Threads) != 10 || third.Next != "" {
		t.Errorf("a minute later: %d threads", len(third.Threads))
	}
}

func TestAThreadIsDeletedDuringTheList(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-14")
	b := newBench(t)
	gone := b.say(rig.Colleague, "", "gone")
	b.say(rig.Colleague, gone, "reply")
	b.say(rig.Colleague, b.say(rig.Colleague, "", "there"), "reply")
	b.fault(fakeslack.Fault{Error: "thread_not_found"}, "conversations.replies", "ts", gone)
	if roots := strings.Join(b.list(`{}`).roots(), "|"); roots != "there" {
		t.Errorf("threads: %s", roots)
	}
}

func (b *bench) withoutAThread() *bench {
	return &bench{b.By(access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, User: rig.Requester}), b.searches, b.folded}
}

func TestARunWithoutAThreadListsAll(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-5", "SLT-22")
	b := newBench(t)
	busy := b.say(rig.Colleague, "", "busy")
	reply := b.say(rig.Colleague, busy, "reply")
	alone := b.say(rig.Colleague, "", "alone")
	got := b.withoutAThread().list(`{}`)
	if roots := strings.Join(got.roots(), "|"); roots != "alone|busy|go" {
		t.Fatalf("threads: %s", roots)
	}
	for what, links := range map[string][2]string{
		"a message without replies": {got.Threads[0].Root.Link, fakeslack.Permalink(rig.Channel, alone, "")},
		"the first of a thread":     {got.Threads[1].Root.Link, fakeslack.Permalink(rig.Channel, busy, "")},
		"a reply":                   {got.Threads[1].Replies[0].Link, fakeslack.Permalink(rig.Channel, reply, busy)},
	} {
		if links[0] != links[1] {
			t.Errorf("the link of %s is %s, want %s", what, links[0], links[1])
		}
	}
}

func TestAMessageIsDeletedDuringAListWithoutAThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-14")
	b := newBench(t)
	there := b.say(rig.Colleague, "", "there")
	gone := b.say(rig.Colleague, "", "gone")
	alone := b.withoutAThread()
	b.fault(fakeslack.Fault{Error: "message_not_found"}, "chat.getPermalink", "message_ts", gone)
	got := alone.list(`{}`)
	if roots := strings.Join(got.roots(), "|"); roots != "there|go" || got.Omitted != 0 {
		t.Fatalf("threads: %s, %d omitted", roots, got.Omitted)
	}
	if link := got.Threads[0].Root.Link; link != fakeslack.Permalink(rig.Channel, there, "") {
		t.Errorf("link: %s", link)
	}
	b.fault(fakeslack.Fault{Error: "message_not_found"}, "chat.getPermalink", "channel", rig.Channel)
	if result := alone.Call(slacktool.Threads, `{}`); result.Error || result.Text != `{"threads":[],"omitted":0}` {
		t.Errorf("when all are deleted: %s", result.Text)
	}
	b.fault(fakeslack.Fault{Error: "internal_error"}, "chat.getPermalink", "message_ts", gone)
	if result := alone.Call(slacktool.Threads, `{}`); !result.Error || !strings.HasPrefix(result.Text, "Slack could not be read right now; do not retry in this turn.") {
		t.Errorf("when Slack gives no link: %s", result.Text)
	}
}

type elsewhereLinks struct{ http.RoundTripper }

func (e elsewhereLinks) RoundTrip(r *http.Request) (*http.Response, error) {
	if strings.HasSuffix(r.URL.Path, "/chat.getPermalink") {
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Request: r,
			Body: io.NopCloser(strings.NewReader(`{"ok":true,"permalink":"https://slack.example.com/archives/C0123456789/p1700000000123456"}`))}, nil
	}
	return e.RoundTripper.RoundTrip(r)
}

func TestALinkOfAnotherHostEndsTheList(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLT-14")
	b := newBench(t)
	b.say(rig.Colleague, "", "there")
	b.Transport.HTTP = &http.Client{Transport: elsewhereLinks{b.Transport.HTTP.Transport}}
	for what, one := range map[string]*bench{"in a thread": b, "without a thread": b.withoutAThread()} {
		if result := one.Call(slacktool.Threads, `{}`); !result.Error || strings.Contains(result.Text, "there") || !strings.HasPrefix(result.Text, "Slack could not be read right now; do not retry in this turn.") {
			t.Errorf("%s: %s", what, result.Text)
		}
	}
}
