package e2e

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestMentionIsAnsweredInItsThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-1", "RUN-2", "RUN-4", "RUN-6", "RUN-8")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	if err := rig.Choose(t.Context(), w.Settings, channel, func(c *settings.Choices) { c.Model, c.Effort = "opus", "high" }); err != nil {
		t.Fatal(err)
	}
	w.Start()
	root := w.Say(channel, user, "", "STUB_REPLY marker violet-1")
	first := w.Await(channel, root, 1)[0]
	if text := first.Plain(); !strings.Contains(text, "marker violet-1") || !strings.Contains(text, "✅ Done · *Claude Opus 5.5 High*") {
		t.Fatalf("answer: %s", text)
	}
	request := w.Model.Requests()[0]
	for _, want := range []string{"Slack channel: #alerts.", "Requester: <@" + user + ">.", "Current time: " + time.Now().UTC().Format("2006-01-02T"), "(Europe/Berlin: "} {
		if !strings.Contains(request.AllText(), want) {
			t.Fatalf("the request lacks %q: %s", want, request.AllText())
		}
	}
	w.Slack.Redeliver()
	w.Slack.RepeatMention(channel, root)
	w.Say(channel, user, root, `STUB_RECALL violet-\d`)
	if text := w.Await(channel, root, 2)[1].Plain(); !strings.Contains(text, "STUB_RECALL violet-1") {
		t.Fatalf("the thread was forgotten: %s", text)
	}
	other := w.Say(channel, user, "", `STUB_RECALL violet-\d`)
	if text := w.Await(channel, other, 1)[0].Plain(); !strings.Contains(text, "STUB_NONE") {
		t.Fatalf("another thread was seen: %s", text)
	}
	if n := len(w.Model.Requests()); n != 3 {
		t.Fatalf("%d model requests for 3 questions; a repeated event started a run", n)
	}
	var corrections int
	if err := w.DB.QueryRow(t.Context(), "select count(*) from corrections").Scan(&corrections); err != nil || corrections != 0 {
		t.Fatalf("a repeated event corrected a run: %d, %v", corrections, err)
	}
}

func TestWhatTheModelWroteIsSentBackUnchanged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-7")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	thinking := fakemodel.Block{Type: "thinking", Thinking: "", Signature: "c2lnbmF0dXJl+/="}
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		switch len(r.Messages) {
		case 1:
			return fakemodel.Tool("search_tools", map[string]string{"query": "slack_get_user"})
		case 3:
		default:
			return nil
		}
		tool := fakemodel.Tool("slack_get_user", map[string]string{"user": user})
		return &fakemodel.Reply{Content: []fakemodel.Block{thinking, {Type: "text", Text: "Checking <b>&"}, tool.Content[0]}, StopReason: tool.StopReason}
	})
	w.Start()
	root := w.Say(channel, user, "", "STUB_REPLY fine")
	w.Await(channel, root, 1)
	requests := w.Model.Requests()
	if len(requests) != 3 {
		t.Fatalf("%d requests", len(requests))
	}
	var sent []map[string]any
	if err := json.Unmarshal(requests[2].Messages[3].Content, &sent); err != nil {
		t.Fatal(err)
	}
	if sent[0]["type"] != "thinking" || sent[0]["signature"] != thinking.Signature || sent[0]["thinking"] != "" || sent[1]["text"] != "Checking <b>&" || sent[2]["name"] != "slack_get_user" {
		t.Fatalf("sent back: %s", requests[2].Messages[3].Content)
	}
	if string(requests[1].System) != string(requests[2].System) || string(requests[1].Messages[0].Content) != string(requests[2].Messages[0].Content) {
		t.Fatal("the beginning of the request changed between two steps")
	}
}

func TestRunSurvivesAKill(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-9")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	_, other := w.Channel("elsewhere")
	var steps atomic.Int32
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if steps.Add(1) == 1 {
			return fakemodel.Tool("slack_get_user", map[string]string{"user": other})
		}
		if steps.Load() == 2 {
			reply := fakemodel.Text("lost")
			reply.Hold = time.Minute
			return reply
		}
		return fakemodel.Text(fmt.Sprintf("finished with %d messages", len(r.Messages)))
	})
	p := w.Start()
	root := w.Say(channel, user, "", "go")
	p.Until("the second step", func() bool { return steps.Load() == 2 })
	p.Kill()
	w.Start()
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "finished with 3 messages") {
		t.Fatalf("answer: %s", text)
	}
	reads := slices.DeleteFunc(w.Slack.Calls("users.info"), func(c fakeslack.Call) bool { return c.Params.Get("user") != other })
	if n := len(reads); n != 1 {
		t.Fatalf("the tool asked users.info %d times, want 1: the finished call must not run again", n)
	}
}

func TestStoredEventIsHandledAfterACrash(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-3")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	ts := w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Text: "hello"})
	payload := fmt.Sprintf(`{"event_id":"Ev0E2E1","team_id":%q,"event":{"type":"app_mention","channel":%q,"user":%q,"ts":%q,"text":"STUB_REPLY after the crash"}}`, fakeslack.TeamID, channel, user, ts)
	if _, err := w.DB.Exec(t.Context(), "insert into slack_events (id, lane, payload) values ($1, 'x', $2)", strings.Join([]string{"mention", fakeslack.TeamID, channel, ts}, ":"), payload); err != nil {
		t.Fatal(err)
	}
	w.Start()
	if text := w.Await(channel, ts, 1)[0].Plain(); !strings.Contains(text, "after the crash") {
		t.Fatalf("answer: %s", text)
	}
	if _, err := w.DB.Exec(t.Context(), "alter table slack_events rename to slack_events_gone"); err != nil {
		t.Fatal(err)
	}
	root := w.Say(channel, user, "", "STUB_REPLY stored late")
	time.Sleep(500 * time.Millisecond)
	if w.Slack.Unacknowledged() == 0 {
		t.Fatal("an event that could not be stored was acknowledged")
	}
	if _, err := w.DB.Exec(t.Context(), "alter table slack_events_gone rename to slack_events"); err != nil {
		t.Fatal(err)
	}
	w.Slack.Redeliver()
	w.Await(channel, root, 1)
}

func TestSecondProcessWaits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-12", "OPS-6")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	first := w.Start()
	second := w.Launch()
	second.Until("the second process to wait", func() bool { return strings.Contains(second.Log(), "another process is working") })
	if status, got, err := second.Read("/readyz"); err != nil || status != 200 || strings.TrimSpace(got) != `{"database":true,"slack":false,"working":false}` {
		t.Errorf("/readyz of the one that waits: %d %s (%v)", status, got, err)
	}
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY one"), 1)
	if strings.Contains(second.Log(), `"msg":"working"`) {
		t.Fatal("two processes work at the same time")
	}
	first.Kill()
	second.Until("the second process to work", func() bool { return strings.Contains(second.Log(), `"msg":"working"`) })
	w.Await(channel, w.Say(channel, user, "", "STUB_REPLY two"), 1)
}

func TestFailedRunSaysSo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-13")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 400} })
	w.Start()
	text := w.Await(channel, w.Say(channel, user, "", "go"), 1)[0].Plain()
	if !strings.Contains(text, "Something went wrong and I couldn’t finish this.\n\nPress Try again") || strings.Contains(text, "synthetic") {
		t.Fatalf("answer: %s", text)
	}
}

func TestStopIsQuick(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-9")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	var asked atomic.Int32
	w.Model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Text("after the update")
		if asked.Add(1) == 1 {
			reply.Hold = time.Hour
		}
		return reply
	})
	p := w.Start()
	root := w.Say(channel, user, "", "go")
	p.Until("the model request", func() bool { return len(w.Model.Requests()) == 1 })
	p.Stop()
	if n := len(w.Answers(channel, root)); n != 0 {
		t.Fatal("a stopped process answered")
	}
	w.Start()
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, "after the update") {
		t.Fatalf("answer: %s", text)
	}
}

func TestNothingOpenWaitsForARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-19", "SLK-31")
	w := world.New(t)
	channel, user := w.Channel("alerts")
	p := w.Start()
	answered := w.Say(channel, user, "", "STUB_REPLY heard")
	left := w.Await(channel, answered, 1)[0]
	p.Until("the end of the run", func() bool {
		var ended bool
		w.DB.QueryRow(t.Context(), "select state = 'done' and not exists (select 1 from progress) from runs").Scan(&ended)
		return ended
	})
	if _, err := w.DB.Exec(t.Context(), "insert into progress (run_id, message_ts) select id, answer_ts from runs"); err != nil {
		t.Fatal(err)
	}
	unheard := w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Text: "hello"})
	payload := fmt.Sprintf(`{"team_id":%q,"event":{"type":"app_mention","channel":%q,"user":%q,"ts":%q,"text":"STUB_REPLY stored and forgotten"}}`, fakeslack.TeamID, channel, user, unheard)
	if _, err := w.DB.Exec(t.Context(), "insert into slack_events (id, lane, payload) values ($1, 'x', $2)", strings.Join([]string{"mention", fakeslack.TeamID, channel, unheard}, ":"), payload); err != nil {
		t.Fatal(err)
	}
	forgotten := w.Slack.Send(fakeslack.Draft{User: user, Channel: channel, Text: "hello again"})
	if err := w.DB.Tx(t.Context(), func(tx pgx.Tx) error {
		_, _, err := run.Accept(t.Context(), tx, run.Start{Subject: access.Subject{Team: fakeslack.TeamID, Channel: channel, Thread: forgotten, User: user, Source: forgotten}, EventKey: "forgotten", Text: "STUB_REPLY nobody was told"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	w.Await(channel, unheard, 1)
	w.Await(channel, forgotten, 1)
	p.Until("the removal of what was left", func() bool {
		m, _ := w.Slack.Message(channel, left.TS)
		return m.Deleted
	})
}
