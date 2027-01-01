package run_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/render"
	"lumi/internal/run"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func newFolding(t *testing.T, answers ...string) *bench {
	t.Helper()
	var b *bench
	b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		b.Publishes()
		return text(answers[min(n, len(answers))-1])
	})
	return b
}

func (b *bench) message(ts string) fakeslack.Message {
	b.T.Helper()
	m, found := b.Slack.Message(rig.Channel, ts)
	if !found {
		b.T.Fatalf("no message %s", ts)
	}
	return m
}

func (b *bench) twoResults(e *run.Engine) (first, second access.Subject) {
	b.T.Helper()
	first = b.ask(e, "go")
	b.ended(first)
	second = b.follow(e, first, "more")
	b.ended(second)
	return first, second
}

func (b *bench) pending() (tries int, wait time.Duration, due bool) {
	b.T.Helper()
	var at *time.Time
	b.Must(b.DB.QueryRow(context.Background(), "select tries, due_at from folds").Scan(&tries, &at))
	if at == nil {
		return tries, 0, false
	}
	return tries, at.Sub(b.Clock.Now()).Round(time.Second), true
}

func (b *bench) edits(fault func() *fakeslack.Fault) {
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.update" {
			return fault()
		}
		return nil
	})
}

func TestTheLinesOfFoldedMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-5", "FLD-6", "SLK-18")
	const by = rig.Colleague
	long := strings.Repeat("word ", 60)
	asked := func(text, answer string) func(b *bench) {
		return func(b *bench) { b.answered(tool.Question{Text: text}, answer, "", false) }
	}
	planned := func(goal string, confirmed bool) func(b *bench) {
		return func(b *bench) { b.answered(tool.Question{Text: "A plan", Plan: true}, "Confirm plan", goal, confirmed) }
	}
	for name, c := range map[string]struct {
		question func(b *bench)
		want     string
	}{
		"a question":          {asked("Which one?\nA or B", "B"), "Which one? ✓ <@" + by + ">: B"},
		"marks":               {asked("## **Which** one", "**B**\nreally"), "Which one ✓ <@" + by + ">: B really"},
		"mentions":            {asked("Tell <!channel> & <@U0E2EP0002>?", "<!here>"), "Tell @channel & <@U0E2EP0002>? ✓ <@" + by + ">: @here"},
		"a long question":     {asked(long, "B"), ""},
		"a long answer":       {asked("Which one?", long), ""},
		"both are long":       {asked(long, long), ""},
		"a confirmed plan":    {planned("Show **cents**.", true), "✓ Plan confirmed by <@" + by + ">: Show cents."},
		"a changed plan":      {planned("Show cents.", false), "Plan changed: Show cents."},
		"a long goal":         {planned(long, true), ""},
		"a plan without goal": {planned("", true), "A plan ✓ <@" + by + ">: Confirm plan"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var b *bench
			b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
				b.Publishes()
				c.question(b)
				return text("fine")
			})
			e, _ := b.engine()
			b.ended(b.ask(e, "go"))
			var line string
			b.Must(b.DB.QueryRow(t.Context(), "select line from folds").Scan(&line))
			visible := strings.NewReplacer("&lt;", "<", "&gt;", ">", "&amp;", "&").Replace(line)
			if c.want != "" && visible != c.want {
				t.Errorf("the line %q, want %q", visible, c.want)
			}
			if strings.Contains(line, "<!") || strings.Count(line, "<@") > 1 {
				t.Errorf("the line notifies somebody: %q", line)
			}
			if n := utf8.RuneCountInString(visible); n > 150 || c.want == "" && (n < 145 || !strings.Contains(line, "…") || !strings.Contains(line, "<@"+by+">: ")) {
				t.Errorf("the line has %d characters: %q", n, visible)
			}
			if _, answer, _ := strings.Cut(line, "<@"+by+">: "); name == "both are long" && utf8.RuneCountInString(answer) < 39 {
				t.Errorf("only %q is left of the answer", answer)
			}
		})
	}
}

func (b *bench) answered(q tool.Question, answer, goal string, confirmed bool) {
	question, _ := json.Marshal(q)
	given, _ := json.Marshal(tool.Answer{Text: answer, By: rig.Colleague})
	_, err := b.DB.Exec(context.Background(), `insert into questions (run_id, call_id, question, message_ts, answer, answered_at) select id, 'asked', $1, '1700000000.000001', $2, now() from runs where state = 'working'`, string(question), string(given))
	b.Must(err)
	if q.Plan {
		plan, _ := json.Marshal(map[string]string{"goal": goal})
		_, err = b.DB.Exec(context.Background(), `insert into plans (conversation_id, run_id, call_id, plan, checked, request, confirmed_at) select conversation_id, id, 'asked', $1, '{}', '', case when $2 then now() end from runs where state = 'working'`, string(plan), confirmed)
		b.Must(err)
	}
}

func TestTheLineOfAResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-5", "FLD-6", "FLD-7")
	b := newFolding(t, "---\n\n# **Prices** show <!channel> cents "+strings.Repeat("everywhere ", 30)+"\nmore", "newer")
	e, _ := b.engine()
	first, _ := b.twoResults(e)
	_, ts := b.delivered(first)
	b.Must(e.Fold(t.Context()))
	m := b.message(ts)
	if !strings.HasPrefix(m.Text, "Replaced: Prices show ") || !strings.HasSuffix(m.Text, "…") || strings.Contains(m.Text, "<!") || strings.Contains(m.Text, "more") || rig.Labels(m.Buttons()) != "Details" {
		t.Errorf("the line %q with %s", m.Text, rig.Labels(m.Buttons()))
	}
	var blocks []map[string]any
	b.Must(json.Unmarshal(m.Blocks, &blocks))
	if len(blocks) != 1 || blocks[0]["type"] != "section" || blocks[0]["accessory"] == nil {
		t.Errorf("the blocks %s", m.Blocks)
	}
}

func TestNothingFoldsWithoutACodeChange(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-4")
	var b *bench
	b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		b.answered(tool.Question{Text: "Which one?"}, "B", "", false)
		return text(fmt.Sprint("answer ", n))
	})
	e, _ := b.engine()
	b.twoResults(e)
	if n := b.Count("select count(*) from folds"); n != 0 {
		t.Errorf("%d messages fold", n)
	}
}

func TestARunWithoutAnAnswerFoldsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-4")
	var b *bench
	b = newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) {
		b.Publishes()
		b.answered(tool.Question{Text: "Which one?"}, "B", "", false)
		return text("")
	})
	e, _ := b.engine()
	s := b.ask(e, "go")
	if got := b.ended(s); got == "answer" || len(b.answers(s, 1)) != 1 {
		t.Fatalf("outcome %s", got)
	}
	if n := b.Count("select count(*) from folds"); n != 0 {
		t.Errorf("%d messages fold", n)
	}
}

func TestNoMessageFoldsBeforeItsReplacementIsVisible(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-8", "RUN-8")
	var b *bench
	b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		b.Publishes()
		if n == 1 {
			return text("**one**")
		}
		b.answered(tool.Question{Text: "Which one?"}, "B", "", false)
		return text("**two**")
	})
	e, stop := b.engine()
	first := b.ask(e, "go")
	_, ts := b.delivered(first)
	old := b.message(ts)
	untouched := func(when string) {
		t.Helper()
		b.Must(e.Fold(t.Context()))
		if now := b.message(ts); string(now.Blocks) != string(old.Blocks) {
			t.Errorf("%s the old result shows %s", when, now.Blocks)
		}
		if n := b.Count("select count(*) from folds"); n != 0 {
			t.Errorf("%s %d messages are to fold", when, n)
		}
	}
	held, reached := make(chan struct{}), make(chan struct{}, 100)
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && strings.Contains(p.Get("text")+p.Get("blocks"), "two") {
			reached <- struct{}{}
			return &fakeslack.Fault{Hold: held}
		}
		return nil
	})
	second := b.follow(e, first, "more")
	<-reached
	untouched("while the new one is on its way")
	stop()
	close(held)
	b.Slack.SetFault(nil)
	untouched("after a crash before the new one")
	e = b.recovered()
	b.ended(second)
	if text := b.message(ts).Text; text != old.Text {
		t.Errorf("the edit did not wait for the pass: %q", text)
	}
	e.Wait()
	e, _ = b.engine()
	b.Must(e.Fold(t.Context()))
	if text := b.message(ts).Text; text != "Replaced: one" {
		t.Errorf("after a crash between the new answer and the fold the old one shows %q", text)
	}
	if n := len(b.Own(first.Thread)); n != 2 {
		t.Errorf("%d messages", n)
	}
}

func TestTheRequesterOfTheNewAnswerFolds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-9")
	b := newFolding(t, "**one**", "**two**")
	e, _ := b.engine()
	first := b.ask(e, "go")
	_, ts := b.delivered(first)
	b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
	b.Clock.Advance(time.Hour)
	next := b.Ask(rig.Colleague, first.Thread, "more")
	e.Wake(b.accept(next, "more"))
	if got := b.ended(next); got != "answer" {
		t.Fatalf("outcome %s", got)
	}
	b.Must(e.Fold(t.Context()))
	if text := b.message(ts).Text; text != "Replaced: one" {
		t.Errorf("the result of somebody who left shows %q", text)
	}
}

func TestAnEditThatSlackDoesNotTakeIsTriedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-8", "FLD-15")
	b := newFolding(t, "**one**", "**two**", "**three**")
	e, _ := b.engine()
	first, second := b.twoResults(e)
	_, ts := b.delivered(first)
	old := b.message(ts).Text
	b.edits(func() *fakeslack.Fault { return &fakeslack.Fault{Status: 503} })
	var minutes []int
	begun := b.Clock.Now()
	for {
		b.Must(e.Fold(t.Context()))
		tries, wait, due := b.pending()
		if tries != len(minutes)+1 {
			t.Fatalf("%d tries after the pauses %v", tries, minutes)
		}
		if !due {
			break
		}
		minutes = append(minutes, int(wait/time.Minute))
		b.Clock.Advance(wait - time.Second)
		b.Must(e.Fold(t.Context()))
		if now, _, _ := b.pending(); now != tries {
			t.Fatalf("a try before %v were over", wait)
		}
		b.Clock.Advance(time.Second)
	}
	if got := fmt.Sprint(minutes[:8]); got != "[1 2 4 8 16 32 60 60]" {
		t.Errorf("the pauses in minutes are %s", got)
	}
	if over := b.Clock.Now().Sub(begun); over < 22*time.Hour || over > 24*time.Hour {
		t.Errorf("it gave up after %v", over)
	}
	if now := b.message(ts).Text; now != old {
		t.Errorf("the old result shows %q", now)
	}
	b.ended(b.follow(e, second, "and more"))
	b.Slack.SetFault(nil)
	b.Must(e.Fold(t.Context()))
	if b.message(ts).Text != old || b.Count("select count(*) from folds where folded_at is not null") != 1 {
		t.Error("what was given up is folded, or what came later is not")
	}
}

func TestALostAnswerToAnEditIsMadeUpFor(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-15")
	b := newFolding(t, "**one**", "**two**")
	e, _ := b.engine()
	first, _ := b.twoResults(e)
	_, ts := b.delivered(first)
	once := true
	b.edits(func() *fakeslack.Fault {
		if once {
			once = false
			return &fakeslack.Fault{AfterEffect: true, Status: 500}
		}
		return nil
	})
	b.Must(e.Fold(t.Context()))
	if tries, _, due := b.pending(); tries != 1 || !due || b.message(ts).Text != "Replaced: one" {
		t.Fatalf("after a lost answer: %d tries, due %v", tries, due)
	}
	folded, err := run.Folded(t.Context(), b.DB, first.Team, first.Channel, first.Thread)
	b.Must(err)
	if folded[ts] != "**one**" {
		t.Errorf("the model reads %q where the answer of Slack was lost", folded[ts])
	}
	b.Clock.Advance(time.Minute)
	b.Must(e.Fold(t.Context()))
	if _, _, due := b.pending(); due || b.Count("select count(*) from folds where folded_at is not null") != 1 {
		t.Error("the second try does not end it")
	}
}

func TestSlackSaysHowLongToWait(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-15")
	b := newFolding(t, "**one**", "**two**")
	e, _ := b.engine()
	b.twoResults(e)
	b.edits(func() *fakeslack.Fault { return &fakeslack.Fault{Status: 429, RetryAfter: 300} })
	b.Must(e.Fold(t.Context()))
	if tries, wait, due := b.pending(); tries != 1 || !due || wait != 5*time.Minute {
		t.Errorf("%d tries, the next in %v, due %v", tries, wait, due)
	}
}

func TestARefusedFoldEndsAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-15")
	for name, c := range map[string]func(b *bench, ts string){
		"refused": func(b *bench, _ string) {
			b.edits(func() *fakeslack.Fault { return &fakeslack.Fault{Error: "cant_update_message"} })
		},
		"gone": func(b *bench, ts string) { b.Slack.Delete(rig.Channel, ts) },
		"left": func(b *bench, _ string) {
			b.Slack.SetMembers(rig.Channel, fakeslack.BotUser)
			b.Clock.Advance(time.Hour)
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newFolding(t, "**one**", "**two**")
			e, _ := b.engine()
			first, _ := b.twoResults(e)
			_, ts := b.delivered(first)
			c(b, ts)
			b.Must(e.Fold(t.Context()))
			if tries, _, due := b.pending(); due || tries != 1 {
				t.Errorf("%d tries, due %v", tries, due)
			}
			if m, found := b.Slack.Message(rig.Channel, ts); found && !m.Deleted && strings.HasPrefix(m.Text, "Replaced") {
				t.Errorf("it shows %q", m.Text)
			}
		})
	}
}

func waitsForTheOther(done <-chan error) bool {
	if len(done) > 0 {
		return true
	}
	all := make([]byte, 16<<20)
	return strings.Contains(string(all[:runtime.Stack(all, true)]), "(*edits).hold")
}

func TestAStateChangeAndAFoldAtTheSameTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-14")
	for _, foldFirst := range []bool{true, false} {
		t.Run(fmt.Sprintf("foldFirst=%v", foldFirst), func(t *testing.T) {
			b := newFolding(t, "**one**", "**two**")
			b.part.State = func(context.Context, run.Run) ([]any, string, error) {
				return []any{render.Context("the state")}, "the state", nil
			}
			e, _ := b.engine()
			first, _ := b.twoResults(e)
			id, ts := b.delivered(first)
			fold := func() error { return e.Fold(t.Context()) }
			show := func() error { return e.Reshow(t.Context(), id, first) }
			one, other := fold, show
			if !foldFirst {
				one, other = show, fold
			}
			held, reached, calls := make(chan struct{}), make(chan struct{}), 0
			b.edits(func() *fakeslack.Fault {
				if calls++; calls > 1 {
					return nil
				}
				close(reached)
				return &fakeslack.Fault{Hold: held}
			})
			done, after := make(chan error, 1), make(chan error, 1)
			go func() { done <- one() }()
			<-reached
			go func() { after <- other() }()
			rig.Eventually(t, "the other one", func() bool { return waitsForTheOther(after) })
			close(held)
			b.Must(<-done)
			b.Must(<-after)
			b.Must(show())
			if m := b.message(ts); m.Text != "Replaced: one" || rig.Labels(m.Buttons()) != "Details" {
				t.Errorf("the folded message shows %q", m.Text)
			}
		})
	}
}
