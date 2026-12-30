package run_test

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	proposed      = headed + "\n**Proposal: fix the cause.** The consumer is too small."
	lacksProposal = "It must end with exactly one of **Proposal: adjust the alert.**, **Proposal: fix the cause.** or **Proposal: accept it.**"
	cameSeven     = "\n\nCame 7 times in 30 days."
)

func (b *bench) recurring(e *run.Engine, times int, since any) access.Subject {
	b.T.Helper()
	return b.recurringOf(e, run.Alert, times, since)
}

func (b *bench) recurringOf(e *run.Engine, kind string, times int, since any) access.Subject {
	b.T.Helper()
	s := b.Ask(rig.Requester, "", "the queue is not read")
	_, err := b.DB.Exec(context.Background(), "insert into alerts (team_id, channel_id, source_ts, key, event_key, created_at, times, since) values ($1, $2, $3, 'key', $3, now(), $4, $5)", s.Team, s.Channel, s.Source, times, since)
	b.Must(err)
	e.Wake(b.start(run.Start{Subject: s, EventKey: s.Source, Kind: kind, Text: "the queue is not read"}))
	return s
}

func (b *bench) onlyPost(s access.Subject) string {
	b.T.Helper()
	b.ended(s)
	own := b.Own(s.Thread)
	if len(own) != 1 {
		b.T.Fatalf("%d posts", len(own))
	}
	return own[0].Text
}

func TestWhichAnswersToRecurringAlertsHold(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-46", "REP-63")
	const cause = "**Proposal: fix the cause.**"
	for name, c := range map[string]struct {
		answer string
		holds  bool
	}{
		"adjust":                        {headed + "\n**Proposal: adjust the alert.** It fires too early.", true},
		"fix":                           {proposed, true},
		"accept":                        {headed + "\n\n**Proposal: accept it.** It is rare.", true},
		"not bold":                      {headed + "\nProposal: accept it. It is rare.", true},
		"the full stop outside":         {headed + "\n__Proposal: accept it__. It is rare.", true},
		"the reason in the next line":   {headed + "\n" + cause + "\n\nThe consumer is too small.\n", true},
		"another language around it":    {"**No action needed.** Es ist vorbei.\n" + cause + " Der Verbraucher ist zu klein.", true},
		"250 words":                     {"**No action needed.** " + words(243) + "\n" + cause, true},
		"251 words":                     {"**No action needed.** " + words(244) + "\n" + cause, false},
		"no proposal":                   {headed, false},
		"within a line":                 {headed + " " + cause, false},
		"two lines after it":            {headed + "\n" + cause + "\nOne.\nTwo.", false},
		"two of them":                   {headed + "\n" + cause + "\n**Proposal: accept it.**", false},
		"one early and one at the end":  {headed + "\n" + cause + "\nMore.\n" + cause, false},
		"other words":                   {headed + "\n**Proposal: delete the alert.** It is useless.", false},
		"translated":                    {headed + "\n**Vorschlag: Ursache beheben.** Er ist zu klein.", false},
		"without a full stop":           {headed + "\n**Proposal: accept it** because it is rare", false},
		"a proposal in place of a head": {cause + " The consumer is too small.", false},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, inTurn(c.answer, proposed))
			e, _ := b.engine()
			s := b.recurring(e, 7, "2026-01-02 03:04Z")
			got := b.onlyPost(s)
			if n, notes := len(b.model.seen()), b.notes(); (n == 1) != c.holds || (notes == 0) != c.holds {
				t.Errorf("%d requests and %d notes", n, notes)
			}
			if !strings.HasSuffix(got, cameSeven) || strings.Count(got, "Came ") != 1 {
				t.Errorf("posted:\n%s", got)
			}
		})
	}
}

func TestOneNoteNamesAllThatIsMissing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-47", "REP-53", "REP-57", "REP-63")
	b := newBench(t, inTurn(words(251), headless))
	log := b.journal()
	e, _ := b.engine()
	s := b.recurring(e, 7, "2026-01-02 03:04Z")
	if got := b.onlyPost(s); got != headless+cameSeven {
		t.Errorf("posted:\n%s", got)
	}
	seen := b.model.seen()
	if len(seen) != 2 {
		t.Fatalf("%d requests", len(seen))
	}
	contains(t, said(seen[1]), lacksHead, "It has 251 words. Write at most 200.", lacksProposal)
	contains(t, strings.Join(seen[0].System, "\n"), "**Proposal: adjust the alert.**", "**Proposal: fix the cause.**", "**Proposal: accept it.**", "one sentence why", "Do not write how often it came")
	if lines := log.lines("the answer to an alert misses its form and is posted"); len(lines) != 1 || !strings.Contains(fmt.Sprint(lines), "proposal_missing") {
		t.Errorf("the log: %v", lines)
	}
}

func TestWhichAlertsHaveACount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-53", "REP-55", "REP-58")
	for name, c := range map[string]struct {
		times int
		since any
		line  string
	}{
		"twice":                       {2, "2026-01-02 03:04Z", ""},
		"three times":                 {3, "2026-01-02 03:04Z", "\n\nCame 3 times in 30 days."},
		"of a version without counts": {1, nil, ""},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, inTurn(proposed, proposed))
			e, _ := b.engine()
			if got := b.onlyPost(b.recurring(e, c.times, c.since)); got != proposed+c.line {
				t.Errorf("posted:\n%s", got)
			}
		})
	}
	for _, kind := range []string{run.Mention, run.BotMention, run.Reply, run.NewMessage, run.Again, run.AgainReads, run.AgainOther, run.AgainApp, run.FollowUp} {
		t.Run(kind, func(t *testing.T) {
			b := newBench(t, inTurn(headless))
			e, _ := b.engine()
			if got := b.onlyPost(b.recurringOf(e, kind, 7, "2026-01-02 03:04Z")); strings.Contains(got, "Came ") || b.notes() != 0 {
				t.Errorf("%d notes, posted:\n%s", b.notes(), got)
			}
		})
	}
}

func TestAFirstAnswerIsPostedWithItsCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-50", "REP-53", "REP-59")
	for _, restart := range []bool{false, true} {
		t.Run(fmt.Sprintf("restart=%v", restart), func(t *testing.T) {
			held := make(chan struct{})
			b := newBench(t, func(ctx context.Context, n int, _ llm.Request) (llm.Reply, error) {
				switch {
				case n == 1:
					return text(headless)
				case n == 2 && restart:
					close(held)
					<-ctx.Done()
					return llm.Reply{}, ctx.Err()
				case n == 2 || n == 3 && restart:
					return llm.Reply{}, &llm.Failure{Status: 500, Reason: "out of order"}
				}
				return text("fine")
			})
			e, stop := b.engine()
			s := b.recurring(e, 7, "2026-01-02 03:04Z")
			if restart {
				<-held
				stop()
				e = b.recovered()
			}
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
	}
}

func TestARestartAddsTheCountOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-53", "REP-55")
	t.Run("before the answer is stored", func(t *testing.T) {
		held, hold := make(chan struct{}), true
		b := newBench(t, inTurn(proposed))
		b.stage = func(ctx context.Context, r run.Run, _ settings.Channel) (run.Stage, error) {
			if hold && r.Steps == 1 {
				close(held)
				<-ctx.Done()
				return run.Stage{}, ctx.Err()
			}
			return run.Stage{Limits: run.Standard}, nil
		}
		e, stop := b.engine()
		s := b.recurring(e, 7, "2026-01-02 03:04Z")
		<-held
		stop()
		hold = false
		b.recovered()
		if got := b.onlyPost(s); got != proposed+cameSeven {
			t.Errorf("posted:\n%s", got)
		}
	})
	t.Run("between storing and posting", func(t *testing.T) {
		b := newBench(t, inTurn(proposed))
		e, stop := b.engine()
		b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
			if _, err := tx.Exec(t.Context(), "lock table effects in share mode"); err != nil {
				return err
			}
			b.recurring(e, 7, "2026-01-02 03:04Z")
			rig.Eventually(t, "the stored answer", func() bool { return b.Count("select count(*) from runs where state = 'answered'") == 1 })
			stop()
			return nil
		}))
		if n := b.Count("select count(*) from runs where state = 'answered' and answer like '%Came 7 times%'"); n != 1 {
			t.Fatal("the stored answer lacks the line")
		}
		b.recovered()
		rig.Eventually(t, "the end of the run", func() bool { return b.Count("select count(*) from runs where state = 'done'") == 1 })
		var thread string
		b.Must(b.DB.QueryRow(t.Context(), "select thread_ts from runs").Scan(&thread))
		if own := b.Own(thread); len(own) != 1 || own[0].Text != proposed+cameSeven {
			t.Errorf("%d posts, want one with one line: %+v", len(own), own)
		}
	})
}

func TestTheCountOfALongAnswerIsInItsFile(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-64")
	long := headed + strings.Repeat("\n\nA paragraph of the evidence.", 600)
	b := newBench(t, inTurn(long, long))
	e, _ := b.engine()
	s := b.recurring(e, 7, "2026-01-02 03:04Z")
	b.ended(s)
	files, previews := 0, 0
	for _, m := range b.Own(s.Thread) {
		for _, f := range m.Files {
			if files++; string(f.Data) != long+cameSeven {
				t.Errorf("the file ends with %q", f.Data[len(f.Data)-60:])
			}
		}
		if strings.Contains(m.Text, "A preview follows") {
			if previews++; strings.Contains(m.Text, "Came 7 times") {
				t.Error("the preview holds the line")
			}
		}
	}
	if files != 1 || previews != 1 {
		t.Errorf("%d files and %d previews", files, previews)
	}
}
