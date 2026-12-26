package bot_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/rig"
	"lumi/internal/bot"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func TestACrashOfAHandlerIsAFailure(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-10")
	b := newBench(t)
	b.stop()
	var once, always atomic.Int32
	b.add = func(intake *bot.Bot) {
		intake.OnCommand(bot.Command{Name: "once", Do: func(context.Context, bot.Call) (bot.Work, error) {
			if once.Add(1) == 1 {
				panic("a bug that shows once")
			}
			return func(context.Context, pgx.Tx) (bot.Then, error) { return bot.Then{Tell: "worked"}, nil }, nil
		}})
		intake.OnCommand(bot.Command{Name: "always", Do: func(ctx context.Context, _ bot.Call) (bot.Work, error) {
			always.Add(1)
			_, err := b.DB.Exec(ctx, "update slack_events set attempts = greatest(attempts, 4) where handled_at is null")
			b.Must(err)
			panic("a bug that always shows")
		}})
	}
	b.start(run.Standard)
	b.Mention(rig.Requester, "", "!once")
	b.Told(rig.Requester, "worked")
	thread := b.Mention(rig.Requester, "", "!always")
	b.Told(rig.Requester, "I can’t")
	b.handled()
	if n := always.Load(); n != 2 {
		t.Errorf("the handler that always crashes ran %d times, want 2", n)
	}
	b.Mention(rig.Requester, thread, "STUB_REPLY still here")
	b.Posted(thread, "still here")
}

func TestHandledEventsAreForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-14")
	b := newBench(t)
	b.stop()
	_, err := b.DB.Exec(t.Context(), `insert into slack_events (id, lane, payload, received_at, handled_at) values
		('old', 'x', '{}', now() - interval '8 days', now() - interval '8 days'), ('recent', 'x', '{}', now() - interval '6 days', now() - interval '6 days'),
		('open', 'x', '{}', now() - interval '30 days', null)`)
	b.Must(err)
	b.Must(bot.Forget(t.Context(), b.DB, time.Now()))
	var left string
	b.Must(b.DB.QueryRow(t.Context(), "select string_agg(id, ',' order by id) from slack_events").Scan(&left))
	if left != "open,recent" {
		t.Errorf("left are %s", left)
	}
}
