package progress_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/slacktransport"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type stage struct {
	*rig.Rig
	run   run.Run
	board *progress.Board
	stop  func()
}

func newStage(t *testing.T, user string) *stage {
	t.Helper()
	s := &stage{Rig: rig.New(t)}
	subject := s.Ask(user, "", "go")
	ctx := context.Background()
	s.Must(s.DB.Tx(ctx, func(tx pgx.Tx) error {
		_, _, err := run.Accept(ctx, tx, run.Start{Subject: subject, EventKey: "e", Text: "go"})
		return err
	}))
	s.run = run.Run{TeamID: subject.Team, ChannelID: subject.Channel, ThreadTS: subject.Thread, UserID: subject.User, SourceTS: subject.Source}
	s.Must(s.DB.QueryRow(ctx, "select id, conversation_id from runs").Scan(&s.run.ID, &s.run.ConversationID))
	s.start()
	t.Cleanup(func() { s.stop() })
	return s
}

func (s *stage) start() {
	ctx, cancel := context.WithCancel(context.Background())
	board := progress.New(ctx, s.DB, s.Guard, s.Log)
	s.board = board
	s.stop = func() {
		cancel()
		board.Wait()
	}
}

func (s *stage) restart() {
	s.stop()
	s.start()
}

func (s *stage) messages() []fakeslack.Message {
	var out []fakeslack.Message
	for _, m := range s.Slack.Thread(rig.Channel, s.run.ThreadTS) {
		if m.FromApp() {
			out = append(out, m)
		}
	}
	return out
}

func (s *stage) shows(text string) {
	s.T.Helper()
	rig.Eventually(s.T, "the status "+text, func() bool {
		all := s.messages()
		return len(all) == 1 && !all[0].Deleted && strings.Contains(all[0].Plain(), text)
	})
}

func (s *stage) marked() bool {
	m, _ := s.Slack.Message(rig.Channel, s.run.SourceTS)
	return len(m.Reactions["hourglass_flowing_sand"]) > 0
}

func (s *stage) isClear(posted int) {
	s.T.Helper()
	rig.Eventually(s.T, "the end of all signs", func() bool {
		var rows int
		s.Must(s.DB.QueryRow(context.Background(), "select count(*) from progress").Scan(&rows))
		return rows == 0
	})
	all := s.messages()
	for _, m := range all {
		if !m.Deleted {
			s.T.Fatalf("left behind: %s", m.Plain())
		}
	}
	if len(all) != posted || s.marked() {
		s.T.Fatalf("%d status messages were posted, want %d; marked: %v", len(all), posted, s.marked())
	}
}

func (s *stage) call(name, input string) {
	s.board.Calling(context.Background(), s.run, llm.Block{Kind: llm.Call, Name: name, Input: json.RawMessage(input)})
}

func (s *stage) steps(input string) tool.Result {
	s.T.Helper()
	d := &tool.Dispatcher{Guard: s.Guard, Latch: run.Latch(s.DB), Log: s.Log}
	result, err := d.Call(context.Background(), []tool.Tool{s.board.Tool()}, "update_steps", tool.Request{Subject: s.run.Subject(), Run: s.run.ID, Conversation: s.run.ConversationID, Call: "c", Input: json.RawMessage(input)})
	s.Must(err)
	return result
}

const twoSteps = `{"steps":[{"title":"Inspect logs","status":"in_progress"},{"title":"Check the release","status":"pending"}]}`

func TestSignsOfARun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-4", "SLK-6")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("_Thinking…_")
	if m := s.messages()[0]; !s.marked() || m.Text != "Thinking…" || m.MetadataType() != "support_agent_run_status" {
		t.Fatalf("marked %v, text %q, metadata %s", s.marked(), m.Text, m.Metadata)
	}
	s.call("web_search", "{}")
	s.shows("_Searching the web…_")
	s.steps(twoSteps)
	s.shows("0/2 done")
	s.board.Ended(t.Context(), s.run)
	s.isClear(1)
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "a new status after a question", func() bool { return len(s.messages()) == 2 && s.marked() })
	if text := s.messages()[1].Plain(); !strings.Contains(text, "_Thinking…_") || strings.Contains(text, "done") {
		t.Errorf("after a question the thread shows %s", text)
	}
	s.board.Ended(t.Context(), s.run)
	s.isClear(2)
}

func TestALineInBetween(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-39")
	s := newStage(t, rig.Requester)
	s.board.Meanwhile(s.run.ID, "Nobody sees this…")()
	s.board.Working(t.Context(), s.run)
	s.call("web_search", "{}")
	s.shows("Searching the web…")
	back := s.board.Meanwhile(s.run.ID, "Starting the sandbox…")
	s.shows("Starting the sandbox…")
	back()
	s.shows("Searching the web…")
	back = s.board.Meanwhile(s.run.ID, "Starting the sandbox…")
	s.call("web_fetch", "{}")
	back()
	s.shows("Reading a web page…")
}

func TestEditsAreRare(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-5")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	posted := s.Slack.Calls("chat.postMessage")[0].At
	for n := range 20 {
		s.call("get_merge_request", fmt.Sprintf(`{"merge_request_iid":%d}`, n+1))
	}
	s.shows("merge request !20…")
	s.call("web_fetch", "{}")
	s.shows("Reading a web page…")
	for i, edit := range s.Slack.Calls("chat.update") {
		if gap := edit.At.Sub(posted); gap < 3*time.Second {
			t.Fatalf("edit %d came after %s", i+1, gap)
		}
		posted = edit.At
	}
}

func TestSignsAfterARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-7")
	failing := func(method string, after bool) func(string, url.Values) *fakeslack.Fault {
		return func(m string, _ url.Values) *fakeslack.Fault {
			if m == method {
				return &fakeslack.Fault{AfterEffect: after}
			}
			return nil
		}
	}
	t.Run("the run goes on", func(t *testing.T) {
		s := newStage(t, rig.Requester)
		s.board.Working(t.Context(), s.run)
		s.shows("Thinking…")
		s.steps(twoSteps)
		s.shows("0/2 done")
		s.restart()
		s.board.Working(t.Context(), s.run)
		s.call("web_search", "{}")
		rig.Eventually(t, "the checklist with the new line", func() bool {
			text := s.messages()[0].Plain()
			return strings.Contains(text, "Inspect logs") && strings.Contains(text, "Searching the web…")
		})
		s.board.Ended(t.Context(), s.run)
		s.isClear(1)
	})
	t.Run("the run has ended", func(t *testing.T) {
		s := newStage(t, rig.Requester)
		s.board.Working(t.Context(), s.run)
		s.shows("Thinking…")
		s.Slack.SetFault(failing("chat.delete", false))
		s.board.Ended(t.Context(), s.run)
		rig.Eventually(t, "an attempt to remove it", func() bool { return len(s.Slack.Calls("chat.delete")) > 0 })
		_, err := s.DB.Exec(t.Context(), "update runs set state = 'done'")
		s.Must(err)
		s.restart()
		s.Slack.SetFault(nil)
		s.Must(s.board.Recover(t.Context()))
		s.isClear(1)
	})
	t.Run("nobody knows whether it was posted", func(t *testing.T) {
		s := newStage(t, rig.Requester)
		s.Slack.SetFault(failing("chat.postMessage", true))
		s.board.Working(t.Context(), s.run)
		rig.Eventually(t, "the post", func() bool { return len(s.messages()) == 1 })
		s.restart()
		s.Slack.SetFault(nil)
		s.board.Working(t.Context(), s.run)
		s.call("web_search", "{}")
		s.shows("Searching the web…")
		s.board.Ended(t.Context(), s.run)
		s.isClear(1)
	})
}

func TestSignsInARemovedWorkspace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-34")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	s.Must(s.Settings.RemoveWorkspace(t.Context(), rig.Actor, fakeslack.TeamID))
	s.board.Ended(t.Context(), s.run)
	rig.Eventually(t, "the end of the work on its signs", func() bool { return s.Count("select count(*) from progress") == 0 })
}

func TestALateStatusIsRemoved(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-7")
	s := newStage(t, rig.Requester)
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "chat.postMessage" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "the post", func() bool { return len(s.Slack.Calls("chat.postMessage")) == 1 })
	late := s.Slack.Calls("chat.postMessage")[0].Params
	s.board.Ended(t.Context(), s.run)
	rig.Eventually(t, "the search for it", func() bool { return len(s.Slack.Calls("reactions.remove")) == 1 })
	s.Slack.SetFault(nil)
	params := slacktransport.Params{}
	for name := range late {
		params[name] = late.Get(name)
	}
	s.Must(s.Transport.Call(t.Context(), fakeslack.BotToken, "chat.postMessage", params, nil))
	rig.Eventually(t, "its removal", func() bool { return len(s.messages()) == 1 && s.messages()[0].Deleted })
}

func TestARunGoesOnWhileItsSignsAreRemoved(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-4", "SLK-28")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	for range 6 {
		s.steps(twoSteps)
	}
	s.shows("0/2 done")
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "reactions.remove" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	s.board.Ended(t.Context(), s.run)
	rig.Eventually(t, "the attempt", func() bool {
		var steps int
		s.Must(s.DB.QueryRow(t.Context(), "select step_updates from progress").Scan(&steps))
		return steps == 0
	})
	s.Slack.SetFault(nil)
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "a new status without the old checklist", func() bool {
		all := s.messages()
		return len(all) == 2 && !all[1].Deleted && all[1].Text == "Thinking…" && s.marked()
	})
	s.board.Ended(t.Context(), s.run)
	s.isClear(2)
}

func TestNoStatusAfterTheEnd(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-29")
	s := newStage(t, rig.Requester)
	hold := make(chan struct{})
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "reactions.add" {
			return &fakeslack.Fault{Hold: hold}
		}
		return nil
	})
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "the reaction", func() bool { return len(s.Slack.Calls("reactions.add")) == 1 })
	s.board.Ended(t.Context(), s.run)
	close(hold)
	s.isClear(0)
}

func TestAStatusWaitsAsLongAsSlackAsks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-29")
	s := newStage(t, rig.Requester)
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "chat.postMessage" {
			return &fakeslack.Fault{RetryAfter: 1}
		}
		return nil
	})
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "the refused post", func() bool { return len(s.Slack.Calls("chat.postMessage")) == 1 })
	s.Slack.SetFault(nil)
	s.board.Ended(t.Context(), s.run)
	s.isClear(0)
}

func TestAStatusIsTriedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-5")
	s := newStage(t, rig.Requester)
	var posts atomic.Int32
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "chat.postMessage" && posts.Add(1) == 1 {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	s.board.Ended(t.Context(), s.run)
	rig.Eventually(t, "the end of the signs", func() bool { return s.messages()[0].Deleted && !s.marked() })
}

func TestChecklist(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-8")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	if r := s.steps(twoSteps); r.Error || r.Text != "Checklist updated." {
		t.Fatalf("%+v", r)
	}
	s.shows("*Working* · 0/2 done")
	if gap := s.Slack.Calls("chat.update")[0].At.Sub(s.Slack.Calls("chat.postMessage")[0].At); gap >= 3*time.Second {
		t.Fatalf("the first checklist came %s after the status message", gap)
	}
	s.shows("▸ *Inspect logs*\n○ Check the release")
	s.steps(`{"steps":[{"title":"Inspect logs","status":"done"},{"title":"Check the release","status":"failed"}]}`)
	s.shows("*Working* · 1/2 done")
	s.shows("✓ Inspect logs\n✕ Check the release")
	if m := s.messages()[0]; m.Text != "Working (1/2 steps)…" || !strings.Contains(m.Plain(), "_Thinking…_") {
		t.Fatalf("text %q: %s", m.Text, m.Plain())
	}
}

func TestChecklistLimits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-28")
	s := newStage(t, rig.Requester)
	list := func(n, length int) string {
		steps := make([]map[string]string, n)
		for i := range steps {
			steps[i] = map[string]string{"title": strings.Repeat("ü", length), "status": "pending"}
		}
		raw, _ := json.Marshal(map[string]any{"steps": steps})
		return string(raw)
	}
	for _, bad := range []string{list(1, 5), list(9, 5), list(2, 81), list(2, 0), `{"steps":[{"title":"*_~","status":"done"},{"title":"b","status":"done"}]}`} {
		if r := s.steps(bad); !r.Error || !strings.HasPrefix(r.Text, "Invalid steps: provide 2 to 8 non-empty step titles (each up to 80 characters") {
			t.Fatalf("%s: %+v", bad, r)
		}
	}
	s.board.Working(t.Context(), s.run)
	for range 6 {
		if r := s.steps(list(8, 80)); r.Text != "Checklist updated." {
			t.Fatalf("%+v", r)
		}
	}
	if r := s.steps(list(2, 5)); !strings.HasPrefix(r.Text, "Step update limit reached") {
		t.Fatalf("%+v", r)
	}
	s.shows("0/8 done")
	s.board.Ended(t.Context(), s.run)
	s.isClear(1)
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "a status without the old checklist", func() bool { return len(s.messages()) == 2 && s.messages()[1].Text == "Thinking…" })
	if r := s.steps(list(2, 5)); r.Text != "Checklist updated." {
		t.Fatalf("after a question: %+v", r)
	}
}

func TestNoSignsWithoutAccess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-11")
	s := newStage(t, rig.Outsider)
	s.board.Working(t.Context(), s.run)
	rig.Eventually(t, "the check", func() bool { return len(s.Slack.Calls("conversations.members")) >= 2 })
	s.board.Ended(t.Context(), s.run)
	s.isClear(0)
	if n := len(s.Slack.Calls("reactions.add")); n != 0 {
		t.Fatalf("%d reactions", n)
	}
	if _, err := s.Guard.Post(t.Context(), s.run.Subject(), access.Message{Text: "x"}); !access.IsDenied(err) {
		t.Fatalf("the outsider has access: %v", err)
	}
}

func TestWhatIsLeftIsLookedForWithoutHurry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-31")
	s := newStage(t, rig.Requester)
	s.board.Working(t.Context(), s.run)
	s.shows("Thinking…")
	s.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == "chat.delete" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	s.board.Ended(t.Context(), s.run)
	_, err := s.DB.Exec(t.Context(), "update runs set state = 'done'")
	s.Must(err)
	tried := func() int { return len(s.Slack.Calls("chat.delete")) }
	rig.Eventually(t, "the attempt", func() bool { return tried() == 1 })
	for range 5 {
		s.Must(s.board.Recover(t.Context()))
		time.Sleep(50 * time.Millisecond)
	}
	if n := tried(); n != 1 {
		t.Fatalf("%d attempts at once", n)
	}
}
