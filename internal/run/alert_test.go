package run_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/db"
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

type hookLog struct {
	slog.Handler
	match string
	on    func()
}

func (h hookLog) Handle(ctx context.Context, r slog.Record) error {
	if r.Message == h.match {
		h.on()
	}
	return h.Handler.Handle(ctx, r)
}

func (h hookLog) WithAttrs(attrs []slog.Attr) slog.Handler {
	return hookLog{Handler: h.Handler.WithAttrs(attrs), match: h.match, on: h.on}
}

func (h hookLog) WithGroup(name string) slog.Handler {
	return hookLog{Handler: h.Handler.WithGroup(name), match: h.match, on: h.on}
}

func (b *bench) secondTryWithThreeDeaths(pause bool, recurring bool) (access.Subject, string) {
	b.T.Helper()
	held := make(chan struct{})
	holdAt := 2
	if pause {
		holdAt = 3
	}
	b.model.answer = func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
		switch {
		case n == 1:
			return text(headless)
		case pause && n == 2:
			return llm.Reply{Stop: llm.StopPause, Blocks: []llm.Block{{Kind: llm.Text, Text: "Looking"}}}, nil
		case n == holdAt:
			close(held)
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		case n <= holdAt+3:
			<-ctx.Done()
			return llm.Reply{}, ctx.Err()
		}
		return text("fine")
	}
	e, stop := b.engine()
	var s access.Subject
	if recurring {
		s = b.recurring(e, 7, "2026-01-02 03:04Z")
	} else {
		s = b.alert(e)
	}
	rig.Eventually(b.T, "the second try", func() bool {
		select {
		case <-held:
			return true
		default:
		}
		if b.Count("select count(*) from runs where source_ts = $1 and state = 'done'", s.Source) == 1 {
			b.T.Fatal("the run ended before the second try")
		}
		return false
	})
	stop()
	var conversation string
	b.Must(b.DB.QueryRow(context.Background(), "select conversation_id from runs where source_ts = $1", s.Source).Scan(&conversation))
	for range 3 {
		b.dies(conversation)
	}
	if n := b.deaths(s); n != 3 {
		b.T.Fatalf("%d deaths counted, want 3", n)
	}
	return s, conversation
}

func (b *bench) waitForRecovery(s access.Subject, reached <-chan struct{}, asked int) {
	b.T.Helper()
	rig.Eventually(b.T, "alert recovery", func() bool {
		select {
		case <-reached:
			return true
		default:
		}
		if b.Count("select count(*) from runs where source_ts = $1 and state = 'done'", s.Source) == 1 {
			b.T.Fatal("the run ended without entering alert recovery")
		}
		if len(b.model.seen()) > asked {
			b.T.Fatal("the model was called again instead of entering alert recovery")
		}
		return false
	})
}

func TestASecondTryGivenUpAfterCrashesPostsTheAnswerInHand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "REP-50", "REP-51", "OPS-12")
	for _, pause := range []bool{false, true} {
		t.Run(fmt.Sprintf("pause=%v", pause), func(t *testing.T) {
			b := newBench(t, nil)
			s, _ := b.secondTryWithThreeDeaths(pause, false)
			asked := len(b.model.seen())
			e := b.recovered()
			if got := b.ended(s); got != "answer" {
				t.Fatalf("outcome %q", got)
			}
			got := b.answers(s, 1)
			if len(got) != 1 || !strings.HasPrefix(got[0], headless) || !strings.Contains(got[0], "✅ Done") || strings.Contains(got[0], "Try again") {
				t.Fatalf("posts %q", got)
			}
			if n := len(b.model.seen()); n != asked {
				t.Fatalf("%d model requests after recovery, want 0", n-asked)
			}
			b.follow(e, s, "and now?")
			b.answers(s, 2)
			seen := b.model.seen()
			if later := said(seen[len(seen)-1]); later != "user: the queue is not read\nassistant: "+headless+"\nuser: and now?" {
				t.Errorf("a later request reads:\n%s", later)
			}
		})
	}
}

func TestARecurringAlertGivenUpInItsSecondTryKeepsItsCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "REP-53", "REP-59")
	t.Run("three deaths", func(t *testing.T) {
		b := newBench(t, nil)
		s, _ := b.secondTryWithThreeDeaths(false, true)
		e := b.recovered()
		if got := b.onlyPost(s); got != headless+cameSeven {
			t.Fatalf("posted:\n%s", got)
		}
		b.follow(e, s, "and now?")
		b.answers(s, 2)
		seen := b.model.seen()
		if later := said(seen[len(seen)-1]); later != "user: the queue is not read\nassistant: "+headless+"\nuser: and now?" {
			t.Errorf("a later request reads:\n%s", later)
		}
	})
	t.Run("panic", func(t *testing.T) {
		b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
			if n == 1 {
				return text(headless)
			}
			if n == 2 {
				panic("a bug in the second try")
			}
			return text("fine")
		})
		e, _ := b.engine()
		s := b.recurring(e, 7, "2026-01-02 03:04Z")
		if got := b.onlyPost(s); got != headless+cameSeven {
			t.Fatalf("posted:\n%s", got)
		}
	})
}

func TestASecondTryWithSecondAnswerStoredPostsTheSecond(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "REP-47", "REP-51", "OPS-9", "OPS-12")
	for name, panics := range map[string]bool{
		"panic":               true,
		"three interruptions": false,
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, inTurn(headless, headed, "fine"))
			log := b.journal()
			var hits atomic.Int32
			b.stage = func(_ context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
				if r.Steps == 2 {
					n := hits.Add(1)
					if panics {
						if n == 1 {
							panic("a bug before finish")
						}
						t.Errorf("stage retried %d times after a panic", n)
						return run.Stage{Limits: run.Standard}, nil
					}
					if n <= 4 {
						return run.Stage{}, errors.New("stage broke")
					}
					t.Errorf("stage retried %d times past crash limit", n)
				}
				return run.Stage{Limits: run.Standard}, nil
			}
			e, _ := b.engine()
			s := b.alert(e)
			if got := b.ended(s); got != "answer" {
				t.Fatalf("outcome %q", got)
			}
			got := b.answers(s, 1)
			if len(got) != 1 || !strings.HasPrefix(got[0], "**No action needed.**") || strings.Contains(got[0], "Try again") {
				t.Fatalf("posts %q", got)
			}
			if panics && len(log.lines("run crashed")) != 1 {
				t.Errorf("%d crashes logged, want 1", len(log.lines("run crashed")))
			}
			b.follow(e, s, "and now?")
			b.answers(s, 2)
			if later := said(b.model.seen()[2]); later != "user: the queue is not read\nassistant: "+headed+"\nuser: and now?" {
				t.Errorf("a later request reads:\n%s", later)
			}
		})
	}
}

func TestASecondTryThatPanicsPostsTheAnswerInHand(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "REP-50", "REP-51", "OPS-9")
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		switch n {
		case 1:
			return text(headless)
		case 2:
			panic("a bug in the second try")
		}
		return text("fine")
	})
	log := b.journal()
	e, _ := b.engine()
	s := b.alert(e)
	if got := b.ended(s); got != "answer" {
		t.Fatalf("outcome %q", got)
	}
	got := b.answers(s, 1)
	if len(got) != 1 || !strings.HasPrefix(got[0], headless) || !strings.Contains(got[0], "✅ Done") || strings.Contains(got[0], "Try again") {
		t.Fatalf("posts %q", got)
	}
	if n := len(log.lines("run crashed")); n != 1 {
		t.Errorf("%d crashes logged, want 1", n)
	}
	if n := len(log.lines("alert run given up during second try; posting the answer in hand")); n != 1 {
		t.Errorf("%d recovery warnings logged, want 1", n)
	}
	b.follow(e, s, "and now?")
	b.answers(s, 2)
	if later := said(b.model.seen()[2]); later != "user: the queue is not read\nassistant: "+headless+"\nuser: and now?" {
		t.Errorf("a later request reads:\n%s", later)
	}
}

func TestAlertRecoveryInCrashedNeverLoops(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-65", "OPS-9", "OPS-12")
	t.Run("process death during recovery", func(t *testing.T) {
		b := newBench(t, nil)
		s, conversation := b.secondTryWithThreeDeaths(false, false)
		asked := len(b.model.seen())
		log := b.journal()
		reached, release := make(chan struct{}), make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		var once atomic.Bool
		b.Log = slog.New(hookLog{
			Handler: b.Log.Handler(),
			match:   "alert run given up during second try; posting the answer in hand",
			on: func() {
				if once.CompareAndSwap(false, true) {
					close(reached)
					<-release
				}
			},
		})
		own, err := db.Open(t.Context(), b.DB.Config().ConnString())
		b.Must(err)
		t.Cleanup(own.Close)
		shared := b.DB
		b.DB = own
		e, stop := b.engine()
		b.DB = shared
		t.Cleanup(unblock)
		e.Wake(conversation)
		b.waitForRecovery(s, reached, asked)
		if n := b.Count("select count(*) from runs where source_ts = $1 and at_work", s.Source); n != 1 {
			t.Fatalf("at_work count %d, want 1", n)
		}
		own.Close()
		unblock()
		stop()
		b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error { return run.CountCrash(t.Context(), tx) }))
		if n := b.deaths(s); n != 4 {
			t.Fatalf("%d deaths counted after recovery died, want 4", n)
		}
		b.recovered()
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
		if n := len(log.lines("alert run given up during second try; posting the answer in hand")); n != 1 {
			t.Errorf("%d recovery attempts logged, want 1", n)
		}
	})
	t.Run("database outage during recovery", func(t *testing.T) {
		b := newBench(t, nil)
		s, conversation := b.secondTryWithThreeDeaths(false, false)
		asked := len(b.model.seen())
		log := b.journal()
		reached, release := make(chan struct{}), make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		var once atomic.Bool
		b.Log = slog.New(hookLog{
			Handler: b.Log.Handler(),
			match:   "alert run given up during second try; posting the answer in hand",
			on: func() {
				if once.CompareAndSwap(false, true) {
					close(reached)
					<-release
				}
			},
		})
		own, err := db.Open(t.Context(), b.DB.Config().ConnString())
		b.Must(err)
		t.Cleanup(own.Close)
		shared := b.DB
		b.DB = own
		e, stop := b.engine()
		b.DB = shared
		t.Cleanup(unblock)
		e.Wake(conversation)
		b.waitForRecovery(s, reached, asked)
		own.Close()
		unblock()
		rig.Eventually(t, "serve noticing the outage", func() bool {
			return len(log.lines("run interrupted; it continues from its last step")) >= 1
		})
		stop()
		if n := b.deaths(s); n != 3 {
			t.Fatalf("%d deaths after outage, want 3", n)
		}
		b.recovered()
		if got := b.ended(s); got != "answer" {
			t.Fatalf("outcome %q", got)
		}
		got := b.answers(s, 1)
		if len(got) != 1 || !strings.HasPrefix(got[0], headless) || strings.Contains(got[0], "Try again") {
			t.Fatalf("posts %q", got)
		}
	})
	t.Run("counted database error during recovery", func(t *testing.T) {
		b := newBench(t, nil)
		s, conversation := b.secondTryWithThreeDeaths(false, false)
		asked := len(b.model.seen())
		log := b.journal()
		own, err := db.Open(t.Context(), b.DB.Config().ConnString())
		b.Must(err)
		t.Cleanup(own.Close)
		shared := b.DB
		b.DB = own
		e, _ := b.engine()
		b.DB = shared
		b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
			if _, err := tx.Exec(t.Context(), "select 1 from conversations where id = $1 for update", conversation); err != nil {
				return err
			}
			e.Wake(conversation)
			var pid int
			var failed error
			rig.Eventually(t, "recovery waiting on the conversation lock", func() bool {
				if len(b.model.seen()) > asked {
					failed = errors.New("the model was called again instead of entering alert recovery")
					return true
				}
				if b.DB.QueryRow(t.Context(), "select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like '%from conversations%' limit 1").Scan(&pid) != nil {
					return false
				}
				if len(log.lines("alert run given up during second try; posting the answer in hand")) == 0 {
					failed = errors.New("the run wrote an outcome without entering alert recovery")
					return true
				}
				return true
			})
			if failed != nil {
				return failed
			}
			_, err := b.DB.Exec(t.Context(), "select pg_terminate_backend($1)", pid)
			return err
		}))
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		if n := b.deaths(s); n != 4 {
			t.Fatalf("%d deaths counted, want 4", n)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
	})
	t.Run("corrupt history during recovery", func(t *testing.T) {
		b := newBench(t, nil)
		s, conversation := b.secondTryWithThreeDeaths(false, false)
		log := b.journal()
		_, err := b.DB.Exec(t.Context(), "update messages set blocks = '{}' where conversation_id = $1", conversation)
		b.Must(err)
		b.recovered()
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		if n := b.deaths(s); n != 4 {
			t.Fatalf("%d deaths counted, want 4", n)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
		if n := len(log.lines("run interrupted; it continues from its last step")); n != 1 {
			t.Errorf("%d interruptions logged, want 1", n)
		}
	})
	t.Run("panic during recovery", func(t *testing.T) {
		b := newBench(t, nil)
		s, _ := b.secondTryWithThreeDeaths(false, false)
		log := b.journal()
		var tripped atomic.Bool
		b.Log = slog.New(hookLog{
			Handler: b.Log.Handler(),
			match:   "alert run given up during second try; posting the answer in hand",
			on: func() {
				if tripped.CompareAndSwap(false, true) {
					panic("a bug during alert recovery")
				}
			},
		})
		b.recovered()
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
		if n := len(log.lines("alert recovery crashed")); n != 1 {
			t.Errorf("%d recovery crash logs, want 1", n)
		}
		if n := b.deaths(s); n != 3 {
			t.Errorf("%d deaths counted, want 3", n)
		}
	})
	t.Run("delivery panic falls back to failed", func(t *testing.T) {
		b := newBench(t, inTurn(headless, headed))
		var panics atomic.Int32
		b.part.Buttons = func(_ context.Context, r run.Run, _ bool) []any {
			if r.Outcome == "answer" {
				if panics.Add(1) == 1 {
					panic("a bug in the buttons")
				}
				t.Error("delivery retried after a panic")
			}
			return nil
		}
		e, _ := b.engine()
		s := b.alert(e)
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
	})
	t.Run("repeated delivery panic withholds", func(t *testing.T) {
		b := newBench(t, inTurn(headless, headed))
		var panics atomic.Int32
		b.part.Buttons = func(_ context.Context, _ run.Run, _ bool) []any {
			if panics.Add(1) <= 2 {
				panic("a bug in the buttons")
			}
			t.Error("delivery retried after two panics")
			return nil
		}
		e, _ := b.engine()
		s := b.alert(e)
		if got := b.ended(s); got != "withheld" || len(b.Own(s.Thread)) != 0 {
			t.Fatalf("outcome %q with %d posts", got, len(b.Own(s.Thread)))
		}
	})
	t.Run("first try given up posts failure notice", func(t *testing.T) {
		var deadly atomic.Bool
		deadly.Store(true)
		b := newBench(t, func(ctx context.Context, _ int, _ llm.Request) (llm.Reply, error) {
			if deadly.Load() {
				<-ctx.Done()
				return llm.Reply{}, ctx.Err()
			}
			return text("fine")
		})
		s := b.Ask(rig.Requester, "", "the queue is not read")
		conversation := b.start(run.Start{Subject: s, EventKey: s.Source, Kind: run.Alert, Text: "the queue is not read"})
		for range 3 {
			b.dies(conversation)
		}
		deadly.Store(false)
		b.recovered()
		if got := b.ended(s); got != "failed" {
			t.Fatalf("outcome %q", got)
		}
		contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Try again")
	})
}
