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

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestARunAsksSlackSoSeldomThatItsLimitsLeaveItAlone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ACC-9")
	var b *bench
	b = newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		b.Clock.Advance(7 * time.Second)
		if n == 16 {
			return text("finished")
		}
		return call(fmt.Sprint("c", n), "lookup", "{}")
	}, lookup(func(context.Context) (tool.Result, error) { return tool.Result{Text: "x"}, nil }))
	b.Slack.Limit(fakeslack.Limit{Calls: 3, Per: time.Minute, Least: 30 * time.Second, Now: b.Clock.Now})
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "finished")
	if asked := len(b.Slack.Calls("conversations.replies")); asked > 4 {
		t.Errorf("Slack was asked %d times for the request in less than two minutes", asked)
	}
}

func (b *bench) unsaid(fault fakeslack.Fault) (until func(d time.Duration)) {
	var end atomic.Pointer[time.Time]
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if at := end.Load(); method == "conversations.members" && at != nil && b.Clock.Now().Before(*at) {
			return &fault
		}
		return nil
	})
	return func(d time.Duration) {
		at := b.Clock.Now().Add(d)
		end.Store(&at)
	}
}

func TestARunWaitsUntilSlackSaysWhoMayUseTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-22", "ACC-7")
	for name, c := range map[string]struct {
		fault fakeslack.Fault
		wait  time.Duration
	}{
		"asked too often": {fakeslack.Fault{RetryAfter: 90}, 50 * time.Minute},
		"out of order":    {fakeslack.Fault{Status: 503}, time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			var calls atomic.Int32
			var second, back time.Time
			silent := func(time.Duration) {}
			b = newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
				if n > 1 {
					return text(fmt.Sprintf("finished with %d messages", len(r.Messages)))
				}
				return llm.Reply{Stop: llm.StopCalls, Blocks: []llm.Block{
					{Kind: llm.Call, ID: "a", Name: "lookup", Input: json.RawMessage("{}")},
					{Kind: llm.Call, ID: "b", Name: "lookup", Input: json.RawMessage("{}")},
				}}, nil
			}, lookup(func(context.Context) (tool.Result, error) {
				if calls.Add(1) == 1 {
					b.Clock.Advance(61 * time.Second)
					silent(c.wait)
					back = b.Clock.Now().Add(c.wait)
				} else {
					second = b.Clock.Now()
				}
				return tool.Result{Text: "x"}, nil
			}))
			silent = b.unsaid(c.fault)
			log := b.journal()
			e, _ := b.engine()
			contains(t, b.answers(b.ask(e, "go"), 1)[0], "finished with 3 messages")
			if n := calls.Load(); n != 2 || second.Before(back) {
				t.Errorf("%d calls, the second %s before Slack said who may use the bot", n, back.Sub(second))
			}
			if n := len(b.model.seen()); n != 2 {
				t.Errorf("%d requests to the model", n)
			}
			if c.fault.RetryAfter > 0 {
				if n, most := len(log.lines("run waits: slack does not say who may use the bot")), int(c.wait.Seconds())/c.fault.RetryAfter+1; n == 0 || n > most {
					t.Errorf("Slack was asked again %d times, want at most %d", n, most)
				}
			}
		})
	}
}

func TestARunWaitsForSlackOnlyForSoLong(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-22")
	for name, c := range map[string]struct {
		fault       fakeslack.Fault
		least, most time.Duration
	}{
		"it does not say":      {fakeslack.Fault{RetryAfter: 1200}, 5 * time.Hour, 6*time.Hour + time.Minute},
		"it refuses to answer": {fakeslack.Fault{Error: "missing_scope"}, 0, time.Minute},
	} {
		t.Run(name, func(t *testing.T) {
			b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("too late") })
			b.unsaid(c.fault)(1000 * time.Hour)
			e, _ := b.engine()
			begun := b.Clock.Now()
			s := b.ask(e, "go")
			rig.Eventually(t, "the end of the work", func() bool {
				return b.Count("select count(*) from runs where state = 'answered' and outcome = 'failed'") == 1
			})
			b.Slack.SetFault(nil)
			if took := b.Clock.Now().Sub(begun); took < c.least || took > c.most+time.Hour {
				t.Errorf("the run ended after %s", took)
			}
			contains(t, b.answers(s, 1)[0], "Something went wrong and I couldn’t finish this.", "Press Try again")
		})
	}
}

func TestARunThatWaitsForSlackCanBeStopped(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-22")
	b := newBench(t, func(context.Context, int, llm.Request) (llm.Reply, error) { return text("too late") })
	b.unsaid(fakeslack.Fault{RetryAfter: 30})(1000 * time.Hour)
	e, _ := b.engine()
	s := b.ask(e, "go")
	rig.Eventually(t, "the wait", func() bool { return len(b.Slack.Calls("conversations.members")) > 1 })
	var gone []run.Run
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
		gone, err = run.Withdraw(t.Context(), tx, s)
		return err
	}))
	for _, r := range gone {
		e.Interrupt(t.Context(), r)
	}
	if got := b.ended(s); got != "canceled" {
		t.Errorf("outcome %q", got)
	}
}

func (b *bench) fill(tables ...string) (space func()) {
	b.T.Helper()
	exec := func(sql string) {
		b.T.Helper()
		_, err := b.DB.Exec(context.Background(), sql)
		b.Must(err)
	}
	exec(`create or replace function no_space() returns trigger language plpgsql as $$ begin raise exception 'could not extend file' using errcode = '53100'; end $$`)
	for _, table := range tables {
		exec("create or replace trigger no_space before insert or update on " + table + " for each row execute function no_space()")
	}
	return func() {
		for _, table := range tables {
			exec("drop trigger no_space on " + table)
		}
	}
}

func TestNothingIsPaidWhileTheDatabaseCannotStore(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-23")
	for name, c := range map[string]struct {
		file           bool
		atModel        int
		models, lookup int32
		tables         []string
	}{
		"a step":              {atModel: 1, models: 2, lookup: 1, tables: []string{"messages"}},
		"a result":            {atModel: 1, models: 2, lookup: 1, tables: []string{"tool_results"}},
		"the last step":       {atModel: 2, models: 2, lookup: 1, tables: []string{"messages", "tool_results", "model_requests"}},
		"a file taken out":    {file: true, atModel: 2, models: 3, lookup: 1, tables: []string{"messages"}},
		"an end without text": {atModel: 3, models: 3, lookup: 2, tables: []string{"runs"}},
	} {
		t.Run(name, func(t *testing.T) {
			var b *bench
			var lookups atomic.Int32
			var space func()
			b = newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
				if n == c.atModel {
					space = b.fill(c.tables...)
				}
				switch {
				case holds(r, "bad:file"):
					return llm.Reply{}, &llm.Failure{Status: 400, Reason: "invalid_request_error"}
				case n < int(c.models):
					return call(fmt.Sprint("c", n), "lookup", "{}")
				case strings.Contains(name, "without"):
					return llm.Reply{Stop: llm.StopEnd}, nil
				}
				return text("finished")
			}, lookup(func(context.Context) (tool.Result, error) {
				lookups.Add(1)
				return tool.Result{Text: "x"}, nil
			}))
			if c.file {
				b.compose = withFile("bad:")
			}
			log := b.journal()
			e, _ := b.engine()
			s := b.ask(e, "file")
			rig.Eventually(t, "some tries", func() bool {
				return len(log.lines("the database answers but does not store; the run waits")) > 3 || len(b.model.seen()) > int(c.models)
			})
			if b.DB.Stores() {
				t.Error("nobody can see that the database does not store")
			}
			if n := len(b.model.seen()); n != c.atModel {
				t.Errorf("%d requests to the model before a step could be stored, want %d", n, c.atModel)
			}
			space()
			b.ended(s)
			if n, calls := len(b.model.seen()), lookups.Load(); n != int(c.models) || calls != c.lookup {
				t.Errorf("%d requests to the model and %d calls, want %d and %d", n, calls, c.models, c.lookup)
			}
			if own := b.Own(s.Thread); len(own) != 1 || !b.DB.Stores() {
				t.Errorf("%d answers; the database stores: %v", len(own), b.DB.Stores())
			}
		})
	}
}
