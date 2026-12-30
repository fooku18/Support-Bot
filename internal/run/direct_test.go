package run_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestOldDirectMessagesAreDeleted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-30")
	resume := make(chan struct{})
	b := newBench(t, func(ctx context.Context, _ int, r llm.Request) (llm.Reply, error) {
		if asks(r, "one at work") {
			select {
			case <-resume:
			case <-ctx.Done():
				return llm.Reply{}, ctx.Err()
			}
		}
		if asks(r, "which") {
			return call("q", "ask_user", `{"question":"Which one?"}`)
		}
		return text("fine")
	})
	b.DirectOn()
	own := b.Chat("D0E2EP0001", rig.Requester)
	e, _ := b.engine()
	begin := func(thread, words, state string) (string, string) {
		t.Helper()
		s := own.Ask(thread, words)
		e.Wake(b.accept(s, words))
		rig.Eventually(t, "the state "+state, func() bool {
			return b.Count("select count(*) from runs where source_ts = $1 and state = $2", s.Source, state) == 1
		})
		return s.Thread, s.Source
	}
	aged := func(source string, days int) {
		t.Helper()
		_, err := b.DB.Exec(t.Context(), `with r as (update runs set created_at = now() - make_interval(days => $2) where source_ts = $1 returning conversation_id)
			update conversations set created_at = now() - make_interval(days => $2) where id = (select conversation_id from r)`, source, days)
		b.Must(err)
	}
	old, source := begin("", "an old one", "done")
	b.Must(pgx.BeginFunc(t.Context(), b.DB, func(tx pgx.Tx) error {
		var id string
		if err := tx.QueryRow(t.Context(), "select id::text from runs where source_ts = $1", source).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(t.Context(), `insert into model_requests (at, purpose, run_id, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, usd)
			values (now(), 'run', $1, 'T0E2E00001', 'direct', $2, $3, 'key', 'fake', 'm', '', 'completed', 200, 1, 1, 1, 0, 0, 0, 1)`, id, old, rig.Requester); err != nil {
			return err
		}
		return settings.SaveVote(t.Context(), tx, id, rig.Requester, "up", "")
	}))
	_, err := b.DB.Exec(t.Context(), "insert into corrections (run_id, source_ts, text, read) select id, '1700000000.000001', 'also this', true from runs where source_ts = $1", source)
	b.Must(err)
	aged(source, 91)
	asked, source := begin("", "which one", "waiting")
	aged(source, 91)
	recent, source := begin("", "a recent one", "done")
	aged(source, 89)
	revived, source := begin("", "a revived one", "done")
	aged(source, 200)
	begin(revived, "again", "done")
	working, source := begin("", "one at work", "working")
	aged(source, 91)
	empty := own.Say("", "refused")
	for thread, days := range map[string]int{empty: 91} {
		_, err := b.DB.Exec(t.Context(), "insert into conversations (team_id, channel_id, thread_ts, created_at) values ('T0E2E00001', $1, $2, now() - make_interval(days => $3))", own.ID, thread, days)
		b.Must(err)
	}
	channel := b.ask(e, "in a channel")
	b.ended(channel)
	aged(channel.Source, 91)

	b.Must(run.Forget(t.Context(), b.DB, time.Now()))
	for thread, want := range map[string]int{old: 0, asked: 0, empty: 0, recent: 1, revived: 2, working: 1, channel.Thread: 1} {
		conversations := b.Count("select count(*) from conversations where thread_ts = $1", thread)
		runs := b.Count("select count(*) from runs where thread_ts = $1 and request <> ''", thread)
		if runs != want || (conversations == 1) != (want > 0) {
			t.Errorf("of %s are left %d conversations and %d requests, want %d", thread, conversations, runs, want)
		}
	}
	if n := b.Count("select count(*) from votes") + b.Count("select count(*) from questions") + b.Count("select count(*) from corrections"); n != 0 {
		t.Errorf("%d votes, questions and corrections are left", n)
	}
	if n := b.Count("select count(*) from model_requests where user_id <> '' and usd = 1"); n != 1 {
		t.Errorf("%d usage records are left", n)
	}
	if n := b.Count("select count(*) from messages m join conversations c on c.id = m.conversation_id where c.thread_ts = $1", recent); n == 0 {
		t.Error("the memory of a recent conversation is gone")
	}
	close(resume)
	begin(old, "later", "done")
	if n := b.Count("select count(*) from conversations where thread_ts = $1", old); n != 1 {
		t.Errorf("a later message has %d conversations", n)
	}
}
