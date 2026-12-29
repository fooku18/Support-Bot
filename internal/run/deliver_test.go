package run_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func answering(answer string) func(context.Context, int, llm.Request) (llm.Reply, error) {
	return func(context.Context, int, llm.Request) (llm.Reply, error) { return text(answer) }
}

func kinds(m fakeslack.Message) string {
	var blocks []struct{ Type string }
	json.Unmarshal(m.Blocks, &blocks)
	var out []string
	for _, b := range blocks {
		out = append(out, b.Type)
	}
	return strings.Join(out, " ")
}

func TestAnyRefusalGetsASimplerForm(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-22")
	b := newBench(t, answering(tableAnswer))
	rejecting(b, "chat.postMessage", "attachment_payload_limit_exceeded", 2)
	e, _ := b.engine()
	b.Clock.StopAt(time.Now())
	start := b.Clock.Now()
	s := b.ask(e, "go")
	b.ended(s)
	if own := b.Own(s.Thread); len(own) != 1 || kinds(own[0]) != "" || b.Clock.Now().Sub(start) > 4*time.Second {
		t.Fatalf("%d messages, blocks %q", len(own), kinds(own[0]))
	}
}

func TestADeliveryWaitsAsLongAsSlackAsks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-5")
	for least, fault := range map[time.Duration]*fakeslack.Fault{40 * time.Second: {RetryAfter: 40}, 5 * time.Second: {Error: "ratelimited"}} {
		b := newBench(t, answering(tableAnswer))
		var posts atomic.Int32
		b.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
			if m == "chat.postMessage" && posts.Add(1) == 1 {
				return fault
			}
			return nil
		})
		e, _ := b.engine()
		b.Clock.StopAt(time.Now())
		start := b.Clock.Now()
		s := b.ask(e, "go")
		b.ended(s)
		own, waited := b.Own(s.Thread), b.Clock.Now().Sub(start)
		if len(own) != 1 || kinds(own[0]) != "markdown table context" || waited < least || waited > least+10*time.Second {
			t.Fatalf("%d answers after %s, blocks %q", len(own), waited, kinds(own[0]))
		}
	}
}

func rejecting(b *bench, method, code string, times int32) *atomic.Int32 {
	var calls atomic.Int32
	b.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
		if m == method && calls.Add(1) <= times {
			return &fakeslack.Fault{Error: code}
		}
		return nil
	})
	return &calls
}

func TestHowAnAnswerLooks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-12", "SLK-19", "SLK-21")
	b := newBench(t, answering("**Yes**, see https://example.com/a"))
	e, _ := b.engine()
	s := b.ask(e, "go")
	b.ended(s)
	m := b.Own(s.Thread)[0]
	if want := `[{"text":"**Yes**, see https://example.com/a","type":"markdown"},{"elements":[{"text":"✅ Done · *sonnet*","type":"mrkdwn"}],"type":"context"}]`; string(m.Blocks) != want {
		t.Fatalf("blocks %s", m.Blocks)
	}
	if m.Text != "**Yes**, see https://example.com/a" {
		t.Fatalf("text %q", m.Text)
	}
	p := b.Slack.Calls("chat.postMessage")[0].Params
	if p.Get("unfurl_links") != "false" || p.Get("unfurl_media") != "false" {
		t.Fatalf("links get a preview: %v", p)
	}
	var id, ts string
	b.Must(b.DB.QueryRow(context.Background(), "select id, answer_ts from runs where source_ts = $1", s.Source).Scan(&id, &ts))
	if ts != m.TS || string(m.Metadata) != fmt.Sprintf(`{"event_type":"lumi_answer","event_payload":{"key":"answer:%s","run_id":%q}}`, id, id) {
		t.Fatalf("the run %s knows the message %q; the message %s has the metadata %s", id, ts, m.TS, m.Metadata)
	}
}

const tableAnswer = "Look:\n\n| Service | State |\n| --- | --- |\n| API | Ready |"

func TestARejectedFormGetsSimpler(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-20", "SLK-22")
	for rejections, want := range []struct{ blocks, text string }{
		{"markdown table context actions", "Look:\n\nService, State\n- API, Ready"},
		{"markdown context actions", "Look:\n\nService, State\n- API, Ready"},
		{"", "Look:\n\nService, State\n- API, Ready\n\n✅ Done · *sonnet*"},
	} {
		t.Run(fmt.Sprintf("rejections=%d", rejections), func(t *testing.T) {
			b := newBench(t, answering(tableAnswer))
			b.part.Buttons = func(_ context.Context, r run.Run, _ bool) []any {
				return []any{render.Buttons("votes", render.Button{Action: "vote", Text: "Helpful", Value: r.ID})}
			}
			rejecting(b, "chat.postMessage", "invalid_blocks", int32(rejections))
			e, _ := b.engine()
			s := b.ask(e, "go")
			if got := b.ended(s); got != "answer" {
				t.Fatalf("outcome %q", got)
			}
			own := b.Own(s.Thread)
			if len(own) != 1 || kinds(own[0]) != want.blocks || own[0].Text != want.text {
				t.Fatalf("%d messages, blocks %q, text %q", len(own), kinds(own[0]), own[0].Text)
			}
			if rejections < 2 && (len(own[0].Buttons()) != 1 || own[0].Buttons()[0].Value == "") {
				t.Fatalf("buttons %v", own[0].Buttons())
			}
		})
	}
}

func TestTheOptionsOfAQuestionNotifyNobody(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-33")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		return call("q", "ask_user", `{"question":"Which one, <!here>?","options":[{"label":"<!channel>"},{"label":"R&D"}]}`)
	})
	rejecting(b, "chat.postMessage", "invalid_blocks", 1)
	e, _ := b.engine()
	s := b.ask(e, "go")
	if got, want := b.answers(s, 1)[0], "Which one, @here?\n\n- &lt;!channel&gt;\n- R&amp;D"; got != want {
		t.Errorf("the question is %q, want %q", got, want)
	}
}

func longAnswer() string {
	var out strings.Builder
	for n := range 500 {
		fmt.Fprintf(&out, "Line %05d of the long answer.\n", n+1)
	}
	return strings.TrimSpace(out.String())
}

func (b *bench) longOne(s access.Subject, attached bool) {
	b.T.Helper()
	files, notes := 0, 0
	fileFirst := false
	for _, m := range b.Own(s.Thread) {
		for _, f := range m.Files {
			if f.Name != "answer.md" || string(f.Data) != longAnswer() {
				b.T.Fatalf("the file %q holds %d characters", f.Name, len(f.Data))
			}
			files++
			fileFirst = notes == 0
		}
		if len(m.Files) == 0 {
			notes++
			notice := "could not be attached. A preview follows. Ask in this thread for the rest."
			if attached {
				notice = "The full answer is attached above as `answer.md`. A preview follows."
			}
			contains(b.T.(*testing.T), m.Text, notice, "Line 00001 of the long answer.")
			if strings.Contains(m.Plain(), "Line 00400") {
				b.T.Fatal("the message holds more than the beginning")
			}
		}
	}
	if notes != 1 || (attached && (files != 1 || !fileFirst)) || (!attached && files != 0) {
		b.T.Fatalf("%d files and %d messages, file first: %v", files, notes, fileFirst)
	}
}

func TestALongAnswerIsAFileAndItsBeginning(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-16")
	b := newBench(t, answering(longAnswer()))
	e, _ := b.engine()
	s := b.ask(e, "go")
	b.ended(s)
	b.longOne(s, true)
	next := b.Ask(rig.Requester, s.Thread, "and then?")
	e.Wake(b.accept(next, "and then?"))
	b.ended(next)
	requests := b.model.seen()
	if known := requests[1].Messages[1].Blocks[0].Text; known != longAnswer() {
		t.Fatalf("the next request knows %d characters of the answer", len(known))
	}
}

func TestTheMessageStandsBelowALateFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-30")
	b := newBench(t, answering(longAnswer()))
	b.Slack.ShareLate(4)
	e, _ := b.engine()
	s := b.ask(e, "go")
	b.ended(s)
	b.longOne(s, true)

	b = newBench(t, answering(longAnswer()))
	b.Slack.ShareLate(1000)
	e, _ = b.engine()
	b.Clock.StopAt(time.Now())
	start := b.Clock.Now()
	s = b.ask(e, "go")
	b.ended(s)
	if n, waited := len(b.Own(s.Thread)), b.Clock.Now().Sub(start); n != 1 || waited < 9*time.Second || waited > 15*time.Second {
		t.Fatalf("%d messages after %s without a file in sight", n, waited)
	}
}

func TestALongAnswerArrivesOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-17")
	for _, method := range []string{"files.getUploadURLExternal", "files.completeUploadExternal", "chat.postMessage"} {
		for _, reached := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s reached=%v", method, reached), func(t *testing.T) {
				t.Run("the answer is lost", func(t *testing.T) {
					b := newBench(t, answering(longAnswer()))
					var calls atomic.Int32
					b.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
						if m == method && calls.Add(1) == 1 {
							return &fakeslack.Fault{AfterEffect: reached}
						}
						return nil
					})
					e, _ := b.engine()
					s := b.ask(e, "go")
					b.ended(s)
					b.longOne(s, true)
				})
				t.Run("the process ends", func(t *testing.T) {
					b := newBench(t, answering(longAnswer()))
					hold, arrived := make(chan struct{}), make(chan struct{}, 10)
					defer close(hold)
					var calls atomic.Int32
					b.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
						if m == method && calls.Add(1) == 1 {
							arrived <- struct{}{}
							return &fakeslack.Fault{Hold: hold, AfterEffect: reached}
						}
						return nil
					})
					e, stop := b.engine()
					s := b.ask(e, "go")
					<-arrived
					stop()
					e, _ = b.engine()
					if _, err := e.Recover(context.Background()); err != nil {
						t.Fatal(err)
					}
					b.ended(s)
					b.longOne(s, true)
				})
			})
		}
	}
}

func TestAnAnswerWithoutItsFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-23")
	t.Run("refused", func(t *testing.T) {
		b := newBench(t, answering(longAnswer()))
		calls := rejecting(b, "files.getUploadURLExternal", "missing_scope", 1000)
		e, _ := b.engine()
		s := b.ask(e, "go")
		b.ended(s)
		b.longOne(s, false)
		if n := calls.Load(); n != 1 {
			t.Fatalf("asked %d times after a refusal", n)
		}
	})
	t.Run("no answer", func(t *testing.T) {
		b := newBench(t, answering(longAnswer()))
		b.Slack.SetFault(func(m string, _ url.Values) *fakeslack.Fault {
			if m == "files.getUploadURLExternal" {
				return &fakeslack.Fault{Status: 503}
			}
			return nil
		})
		e, _ := b.engine()
		b.Clock.StopAt(time.Now())
		start := b.Clock.Now()
		s := b.ask(e, "go")
		b.ended(s)
		b.longOne(s, false)
		if took := b.Clock.Now().Sub(start); took < 150*time.Second || took > 4*time.Minute {
			t.Fatalf("gave up after %s", took)
		}
	})
}

func TestWhatTheDatabaseDoesNotStoreEndsTheRun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-20")
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return text("one\x00two")
		}
		return text("poison")
	})
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "one\uFFFDtwo")
	_, err := b.DB.Exec(t.Context(), "alter table messages add check (blocks::text not like '%poison%')")
	b.Must(err)
	s := b.ask(e, "go")
	contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.")
	if outcome := b.ended(s); outcome != "failed" {
		t.Fatalf("the run ended as %q", outcome)
	}
	if n := len(b.model.seen()); n != 2 {
		t.Fatalf("%d model requests: what the database refuses was tried again", n)
	}
}
