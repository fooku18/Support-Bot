package run_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	headless  = "The queue is read again, so nobody has to act."
	headed    = "**No action needed.** The queue is read again."
	goesBack  = "This answer was not posted"
	lacksHead = "Its first line must begin with exactly one of **No action needed.**, **Keep an eye on it.** or **Action needed: <team or role>.**"
)

func (b *bench) alert(e *run.Engine) access.Subject { return b.of(e, run.Alert) }

func (b *bench) of(e *run.Engine, kind string) access.Subject {
	b.T.Helper()
	s := b.Ask(rig.Requester, "", "the queue is not read")
	start := run.Start{Subject: s, EventKey: s.Source, Kind: kind, Text: "the queue is not read"}
	if kind == run.Schedule || kind == run.Webhook {
		start.Thread, start.Source = "", ""
	}
	e.Wake(b.start(start))
	return s
}

func (b *bench) recovered() *run.Engine {
	b.T.Helper()
	e, _ := b.engine()
	_, err := e.Recover(context.Background())
	b.Must(err)
	return e
}

func (b *bench) notes() int {
	b.T.Helper()
	return b.Count("select count(*) from messages where role = 'user' and blocks::text like $1", "%"+goesBack+"%")
}

func words(n int) string { return strings.TrimSpace(strings.Repeat("word ", n)) }

func said(r llm.Request) string {
	var out []string
	for _, m := range r.Messages {
		out = append(out, string(m.Role)+": "+llm.JoinText(m.Blocks))
	}
	return strings.Join(out, "\n")
}

func inTurn(replies ...string) func(context.Context, int, llm.Request) (llm.Reply, error) {
	return func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n > len(replies) {
			return llm.Reply{}, &llm.Failure{Status: 418, Reason: fmt.Sprintf("request %d was not expected", n)}
		}
		return text(replies[n-1])
	}
}

func TestAnAlertIsToldHowItsAnswerBegins(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-45")
	b := newBench(t, answering(headed))
	e, _ := b.engine()
	b.answers(b.alert(e), 1)
	b.answers(b.ask(e, "go"), 1)
	seen := b.model.seen()
	alert, mention := strings.Join(seen[0].System, "\n"), strings.Join(seen[1].System, "\n")
	contains(t, alert, "**No action needed.**", "**Keep an eye on it.**", "**Action needed: <team or role>.**", "at most 200 words", "in English")
	if strings.Contains(mention, "No action needed") {
		t.Errorf("a mention is told too:\n%s", mention)
	}
}

func TestWhichAnswersToAlertsHold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-46", "REP-47")
	link := `[the board](https://example.com/a?b=c "a title of five words")`
	for name, c := range map[string]struct {
		answer string
		holds  bool
	}{
		"nothing to do":            {headed, true},
		"something to watch":       {"**Keep an eye on it.** Watch the error rate.", true},
		"something to do":          {"**Action needed: payments team.** Restart the consumer.", true},
		"not bold":                 {"Action needed: on-call engineer. Restart it.", true},
		"empty lines before it":    {"\n \n**No action needed.** It is over.\nMore.", true},
		"another language after":   {"**No action needed.** Die Warteschlange wird wieder gelesen.", true},
		"250 words":                {"**No action needed.** " + words(247), true},
		"a link is its label":      {"**No action needed.** " + words(245) + " " + link, true},
		"a link with parentheses":  {"**No action needed.** " + words(245) + ` [the board](https://example.com/a_(b) "a title of five words")`, true},
		"signs are no words":       {"**No action needed.** " + words(247) + " – | - ->", true},
		"251 words":                {"**No action needed.** " + words(248), false},
		"the label counts":         {"**No action needed.** " + words(246) + " " + link, false},
		"no head":                  {headless, false},
		"the head comes later":     {"The queue is read again.\n**No action needed.**", false},
		"the head within the line": {"In short: **No action needed.**", false},
		"the full stop outside":    {"**Keep an eye on it**. Watch the error rate.", true},
		"a name with a full stop":  {"**Action needed: team api.v2.** Restart it.", true},
		"nobody named":             {"**Action needed:** Restart it.", false},
		"an empty name":            {"**Action needed: .** Restart it.", false},
		"a translated head":        {"**Kein Handlungsbedarf.** Es ist vorbei.", false},
		"other words":              {"**No action needed** because it is over", false},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, inTurn(c.answer, headed))
			e, _ := b.engine()
			s := b.alert(e)
			if got := b.ended(s); got != "answer" {
				t.Fatalf("outcome %q", got)
			}
			if n, notes := len(b.model.seen()), b.notes(); (n == 1) != c.holds || (notes == 0) != c.holds {
				t.Errorf("%d requests and %d notes", n, notes)
			}
		})
	}
}

func TestAnAnswerThatMissesGoesBackOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-47", "REP-49")
	long := "**No action needed.** " + words(248)
	for name, c := range map[string]struct {
		first, second string
		told, not     string
		logged        int
	}{
		"without a head":  {headless, headed, lacksHead, "words.", 0},
		"too long":        {long, headed, "It has 251 words. Write at most 200.", "Its first line", 0},
		"misses again":    {headless, "SECRET " + words(300), lacksHead, "words.", 1},
		"the same again":  {headless, headless, lacksHead, "words.", 1},
		"both are wanted": {words(251), headed, lacksHead + ", in English also when the rest is in another language.\n- It has 251 words.", "none", 0},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, inTurn(c.first, c.second), lookup(more))
			b.part.Offer = searching(1)
			log := b.journal()
			e, _ := b.engine()
			s := b.alert(e)
			b.ended(s)
			got, seen := b.answers(s, 1), b.model.seen()
			if len(got) != 1 || len(seen) != 2 || !strings.HasPrefix(got[0], c.second[:20]) {
				t.Fatalf("%d requests, posts %q", len(seen), got)
			}
			if seen[0].NoTools || seen[0].Searches != 1 || !seen[1].NoTools || seen[1].Searches != 0 {
				t.Errorf("tools and searches: first %v %d, then %v %d", !seen[0].NoTools, seen[0].Searches, !seen[1].NoTools, seen[1].Searches)
			}
			note := llm.JoinText(seen[1].Messages[2].Blocks)
			contains(t, note, goesBack, c.told)
			if len(seen[1].Messages) != 3 || strings.Contains(note, c.not) || !strings.Contains(said(seen[1]), "assistant: "+c.first) {
				t.Errorf("the model reads:\n%s", said(seen[1]))
			}
			if n := len(log.lines("the answer to an alert misses its form and is posted")); n != c.logged || strings.Contains(log.String(), "SECRET") {
				t.Errorf("%d answers that miss in the log", n)
			}
		})
	}
}

func TestASecondTryWithoutAnAnswerPostsTheFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-49", "REP-50", "REP-51")
	stops := func(stop llm.Stop, blocks ...llm.Block) func() (llm.Reply, error) {
		return func() (llm.Reply, error) { return llm.Reply{Stop: stop, Blocks: blocks}, nil }
	}
	fails := func(err error) func() (llm.Reply, error) {
		return func() (llm.Reply, error) { return llm.Reply{}, err }
	}
	half := llm.Block{Kind: llm.Text, Text: "HALF"}
	for name, second := range map[string]func() (llm.Reply, error){
		"out of time":       fails(context.DeadlineExceeded),
		"too much to read":  fails(llm.ErrTooLong),
		"failed":            fails(&llm.Failure{Status: 500, Reason: "out of order"}),
		"refused":           stops(llm.StopRefuse, half),
		"output limit":      stops(llm.StopLength, half),
		"empty":             stops(llm.StopEnd),
		"nothing but space": stops(llm.StopEnd, llm.Block{Kind: llm.Text, Text: " \n"}),
		"answers and calls": stops(llm.StopEnd, half, llm.Block{Kind: llm.Call, ID: "c1", Name: "lookup", Input: json.RawMessage("{}")}),
		"calls a tool":      stops(llm.StopCalls, half, llm.Block{Kind: llm.Call, ID: "c1", Name: "lookup", Input: json.RawMessage("{}")}),
	} {
		for _, restart := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, restart=%v", name, restart), func(t *testing.T) {
				held, asked := make(chan struct{}), 2
				if restart {
					asked = 3
				}
				b := newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
					switch {
					case n == 1:
						return text(headless)
					case n < asked:
						close(held)
						<-ctx.Done()
						return llm.Reply{}, ctx.Err()
					case n == asked:
						return second()
					}
					return text("fine")
				}, lookup(func(context.Context) (tool.Result, error) {
					t.Error("a tool ran")
					return tool.Result{}, nil
				}))
				e, stop := b.engine()
				s := b.alert(e)
				if restart {
					<-held
					stop()
					e = b.recovered()
				}
				if got := b.ended(s); got != "answer" {
					t.Errorf("outcome %q", got)
				}
				got := b.answers(s, 1)
				if len(got) != 1 || !strings.HasPrefix(got[0], headless) || !strings.Contains(got[0], "✅ Done") || strings.Contains(got[0], "Try again") {
					t.Fatalf("posts %q", got)
				}
				if n := len(b.model.seen()); n != asked {
					t.Fatalf("%d requests, want %d", n, asked)
				}
				b.follow(e, s, "and now?")
				b.answers(s, 2)
				if later := said(b.model.seen()[asked]); later != "user: the queue is not read\nassistant: "+headless+"\nuser: and now?" {
					t.Errorf("a later request reads:\n%s", later)
				}
			})
		}
	}
}

func TestASecondTryThatPausesGoesOn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-49", "REP-50", "REP-51")
	for name, c := range map[string]struct{ then, posted string }{
		"to an answer": {headed, headed},
		"to nothing":   {"", headless},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
				switch n {
				case 1:
					return text(headless)
				case 2:
					return llm.Reply{Stop: llm.StopPause, Blocks: []llm.Block{{Kind: llm.Text, Text: "Looking"}}}, nil
				case 3:
					return text(c.then)
				}
				return text("fine")
			}, lookup(more))
			e, _ := b.engine()
			s := b.alert(e)
			b.ended(s)
			seen := b.model.seen()
			if got := b.answers(s, 1); len(got) != 1 || !strings.HasPrefix(got[0], c.posted) || len(seen) != 3 || !seen[2].NoTools || b.notes() != 1 {
				t.Fatalf("%d requests and %d notes, posts %q", len(seen), b.notes(), got)
			}
			b.follow(e, s, "and now?")
			b.answers(s, 2)
			if later := said(b.model.seen()[3]); strings.Contains(later, goesBack) || !strings.HasSuffix(later, "assistant: "+c.posted+"\nuser: and now?") {
				t.Errorf("a later request reads:\n%s", later)
			}
		})
	}
}

func TestTheFirstAnswerSurvivesARefusalOfSlack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-50")
	held := make(chan struct{})
	b := newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return text(headless)
		}
		close(held)
		<-ctx.Done()
		return llm.Reply{}, ctx.Err()
	})
	refuse := b.unsaid(fakeslack.Fault{Error: "missing_scope"})
	e, stop := b.engine()
	s := b.alert(e)
	<-held
	stop()
	b.Clock.Advance(2 * time.Minute)
	refuse(1000 * time.Hour)
	b.recovered()
	rig.Eventually(t, "the end of the work", func() bool {
		return b.Count("select count(*) from runs where state = 'answered'") == 1
	})
	b.Slack.SetFault(nil)
	contains(t, b.answers(s, 1)[0], headless)
}

func TestARestartSendsNoSecondNote(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-48")
	t.Run("after the note", func(t *testing.T) {
		held := make(chan struct{})
		b := newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
			if n == 2 {
				close(held)
				<-ctx.Done()
				return llm.Reply{}, ctx.Err()
			}
			return text(headless)
		}, lookup(more))
		e, stop := b.engine()
		s := b.alert(e)
		<-held
		stop()
		b.recovered()
		b.ended(s)
		seen := b.model.seen()
		if len(seen) != 3 || said(seen[1]) != said(seen[2]) || !seen[2].NoTools || b.notes() != 1 {
			t.Fatalf("%d requests and %d notes, the last request:\n%s", len(seen), b.notes(), said(seen[len(seen)-1]))
		}
	})
	t.Run("between the first answer and the note", func(t *testing.T) {
		held, hold := make(chan struct{}), true
		b := newBench(t, inTurn(headless, headed))
		b.stage = func(ctx context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
			if hold && r.Steps == 1 {
				close(held)
				<-ctx.Done()
				return run.Stage{}, ctx.Err()
			}
			return run.Stage{Limits: run.Standard}, nil
		}
		e, stop := b.engine()
		s := b.alert(e)
		<-held
		stop()
		if n := b.notes(); n != 0 {
			t.Fatalf("%d notes before the restart", n)
		}
		hold = false
		b.recovered()
		b.ended(s)
		if got := b.answers(s, 1); len(got) != 1 || !strings.HasPrefix(got[0], "**No action needed.**") || b.notes() != 1 {
			t.Fatalf("%d notes, posts %q", b.notes(), got)
		}
	})
	t.Run("after the second answer", func(t *testing.T) {
		held, hold := make(chan struct{}), true
		b := newBench(t, inTurn(headless, "still nothing"))
		b.stage = func(ctx context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
			if hold && r.Steps == 2 {
				close(held)
				<-ctx.Done()
				return run.Stage{}, ctx.Err()
			}
			return run.Stage{Limits: run.Standard}, nil
		}
		e, stop := b.engine()
		s := b.alert(e)
		<-held
		stop()
		hold = false
		b.recovered()
		b.ended(s)
		if got := b.answers(s, 1); len(got) != 1 || !strings.HasPrefix(got[0], "still nothing") || b.notes() != 1 {
			t.Fatalf("%d notes, posts %q", b.notes(), got)
		}
	})
}

func TestTheSecondTryNeedsAStepAndTime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-48")
	for name, c := range map[string]struct {
		steps int
		took  time.Duration
		again bool
	}{
		"the last step":      {1, 0, false},
		"a step is left":     {2, 0, true},
		"44 seconds left":    {25, 256 * time.Second, false},
		"46 seconds left":    {25, 254 * time.Second, true},
		"time but no step":   {1, 10 * time.Second, false},
		"neither of the two": {1, 290 * time.Second, false},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
				if n > 1 {
					return text(headed)
				}
				b.Clock.Advance(c.took)
				return text(headless)
			})
			b.limits.Steps = c.steps
			e, _ := b.engine()
			s := b.alert(e)
			b.ended(s)
			want, asked := headless, 1
			if c.again {
				want, asked = "**No action needed.", 2
			}
			if got := b.answers(s, 1); len(got) != 1 || !strings.HasPrefix(got[0], want) || len(b.model.seen()) != asked {
				t.Fatalf("%d requests, posts %q", len(b.model.seen()), got)
			}
		})
	}
}

func TestLaterRequestsReadThePostedAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-51")
	b := newBench(t, inTurn(headless, headed, "fine"))
	e, _ := b.engine()
	s := b.alert(e)
	b.ended(s)
	b.follow(e, s, "and now?")
	b.answers(s, 2)
	if later := said(b.model.seen()[2]); later != "user: the queue is not read\nassistant: "+headed+"\nuser: and now?" {
		t.Errorf("a later request reads:\n%s", later)
	}
}

func TestAMentionTakesThePlaceOfTheSecondTry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-51", "REP-15")
	for name, c := range map[string]struct {
		stored bool
		reads  string
	}{
		"while the model writes":         {false, headless},
		"when the second answer is here": {true, headed},
	} {
		t.Run(name, func(t *testing.T) {
			held := make(chan struct{})
			hold := func(ctx context.Context) error {
				close(held)
				<-ctx.Done()
				return ctx.Err()
			}
			b := newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
				switch {
				case n == 1:
					return text(headless)
				case n == 2 && c.stored:
					return text(headed)
				case n == 2:
					return llm.Reply{}, hold(ctx)
				}
				return text("fine")
			})
			b.stage = func(ctx context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
				if r.Steps == 2 {
					return run.Stage{}, hold(ctx)
				}
				return run.Stage{Limits: run.Standard}, nil
			}
			e, _ := b.engine()
			s := b.alert(e)
			<-held
			next := b.Ask(rig.Requester, s.Thread, "only the orders")
			var replaced []run.Run
			b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
				thread, err := run.Lock(t.Context(), tx, s)
				if err == nil {
					replaced, err = thread.GiveWay(t.Context())
				}
				return err
			}))
			b.accept(next, "only the orders")
			for _, r := range replaced {
				e.Interrupt(t.Context(), r)
			}
			if got := b.answers(s, 1); len(got) != 1 || !strings.HasPrefix(got[0], "fine") {
				t.Fatalf("posts %q", got)
			}
			want := "user: the queue is not read\nassistant: " + c.reads + "\nuser: only the orders"
			if got := said(b.model.seen()[2]); !strings.HasPrefix(got, want) || !strings.Contains(got, "nothing you wrote for it was posted") || strings.Contains(got, goesBack) {
				t.Errorf("the mention reads:\n%s", got)
			}
		})
	}
}

func TestOnlyTheAnswerToAnAlertGoesBack(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-52")
	for _, kind := range []string{run.Mention, run.BotMention, run.Reply, run.NewMessage, run.Again, run.AgainReads, run.AgainOther, run.AgainApp, run.Change, run.Repair, run.Comment, run.FollowUp, run.Schedule, run.Webhook, run.Ask} {
		t.Run(kind, func(t *testing.T) {
			b := newBench(t, inTurn(headless))
			e, _ := b.engine()
			b.of(e, kind)
			rig.Eventually(t, "the end of the run", func() bool { return b.Count("select count(*) from runs where state = 'done'") == 1 })
			if b.Count("select count(*) from runs where outcome = 'answer'") != 1 {
				t.Error("the run has no answer")
			}
			if n := len(b.model.seen()); n != 1 {
				t.Errorf("%d requests", n)
			}
		})
	}
	t.Run("an alert that stopped and is tried again", func(t *testing.T) {
		b := newBench(t, inTurn("", headless, headed))
		e, _ := b.engine()
		s := b.alert(e)
		contains(t, b.answers(s, 1)[0], "Press Try again")
		b.ended(s)
		var conversation string
		b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
			thread, err := run.Lock(t.Context(), tx, s)
			if err != nil {
				return err
			}
			i := slices.IndexFunc(thread.Runs, func(r run.Run) bool { return r.Retry })
			if i < 0 {
				return errors.New("nothing to try again")
			}
			conversation = thread.Runs[i].ConversationID
			return thread.Again(t.Context(), &thread.Runs[i])
		}))
		e.Wake(conversation)
		if got := b.answers(s, 2)[1]; !strings.HasPrefix(got, "**No action needed.**") || len(b.model.seen()) != 3 {
			t.Errorf("%d requests, posted %q", len(b.model.seen()), got)
		}
	})
}
