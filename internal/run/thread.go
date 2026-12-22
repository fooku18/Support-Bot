package run

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/tool"
)

type Thread struct {
	Runs         []Run
	conversation string
	tx           pgx.Tx
}

func Lock(ctx context.Context, tx pgx.Tx, s access.Subject) (*Thread, error) {
	t := &Thread{tx: tx}
	err := tx.QueryRow(ctx, "select id from conversations where team_id = $1 and channel_id = $2 and thread_ts = $3 order by epoch desc limit 1 for update", s.Team, s.Channel, s.Thread).Scan(&t.conversation)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t.Runs, err = db.All[Run](ctx, tx, "select "+runColumns+` from runs where conversation_id = $1
		and (state <> 'done' or retry or id = (select id from runs where conversation_id = $1 order by created_at desc, id desc limit 1))
		order by created_at, id for update`, t.conversation)
	return t, err
}

func (r Run) unfinished() bool {
	return r.State == stateQueued || r.State == stateWorking || r.asked()
}

func (r Run) asked() bool { return r.State == stateAsking || r.State == stateWaiting }

func (t *Thread) last(match func(r Run) bool) *Run {
	for i := len(t.Runs) - 1; i >= 0; i-- {
		if match(t.Runs[i]) {
			return &t.Runs[i]
		}
	}
	return nil
}

func (t *Thread) Newest() *Run { return t.last(func(Run) bool { return true }) }

func (t *Thread) Asked() *Run { return t.last(Run.asked) }

func (t *Thread) Stopped() *Run { return t.last(func(r Run) bool { return r.Retry }) }

func (t *Thread) Repeatable(id string) *Run {
	return t.last(func(r Run) bool { return r.Retry && r.ID == id })
}

func (t *Thread) Others(user string) bool {
	return t.last(func(r Run) bool { return r.UserID != user && r.unfinished() }) != nil
}

func (t *Thread) Correctable(user string) *Run {
	return t.last(func(r Run) bool {
		return r.UserID == user && r.kind().Correct && (r.State == stateQueued || r.State == stateWorking)
	})
}

func (t *Thread) Unfinished(user string) *Run {
	if own := t.last(func(r Run) bool { return r.UserID == user && r.unfinished() }); own != nil {
		return own
	}
	for i, r := range t.Runs {
		if r.unfinished() {
			return &t.Runs[i]
		}
	}
	return nil
}

func (t *Thread) Status() string {
	for _, r := range t.Runs {
		switch r.State {
		case stateWorking:
			return fmt.Sprintf("I’m still working in this thread, at step %d.", r.Steps+1)
		case stateQueued:
			return "The request in this thread waits for its turn."
		case stateAsking, stateWaiting:
			return OpenQuestion
		case stateAnswered:
			return "My answer is ready. Slack has not taken it yet; I keep trying."
		}
	}
	if t.Newest().Retry {
		return "The last request in this thread stopped without an answer. " + retryHint
	}
	return "I’m not working in this thread right now."
}

func (t *Thread) Correct(ctx context.Context, r *Run, ts, text string) error {
	_, err := t.tx.Exec(ctx, "insert into corrections (run_id, source_ts, text) values ($1, $2, $3) on conflict do nothing", r.ID, ts, text)
	return err
}

func (t *Thread) Answer(ctx context.Context, r *Run, call string, a tool.Answer) (taken bool, err error) {
	tag, err := t.tx.Exec(ctx, "update questions set answer = $3, answered_at = now() where run_id = $1 and $2 in ('', call_id) and answer is null", r.ID, call, a)
	if err != nil || tag.RowsAffected() == 0 {
		return false, err
	}
	_, err = t.tx.Exec(ctx, "update runs set state = 'working' where id = $1", r.ID)
	return err == nil, err
}

func (t *Thread) Cancel(ctx context.Context, r *Run, notice string) error {
	_, err := t.tx.Exec(ctx, "update runs set state = 'answered', outcome = 'canceled', answer = $2 where id = $1", r.ID, notice)
	return err
}

func (t *Thread) Stop(ctx context.Context, notice string) (stopped []Run, err error) {
	for i := range t.Runs {
		r := &t.Runs[i]
		switch {
		case r.unfinished() && len(stopped) == 0:
			err = t.Cancel(ctx, r, notice)
		case r.unfinished():
			_, err = t.tx.Exec(ctx, "update runs set state = 'done', outcome = 'canceled', ended_at = now() where id = $1", r.ID)
		case r.Retry:
			err = t.Drop(ctx, r)
			continue
		default:
			continue
		}
		if err != nil {
			return nil, err
		}
		stopped = append(stopped, *r)
	}
	return stopped, err
}

func (t *Thread) Drop(ctx context.Context, r *Run) error {
	_, err := t.tx.Exec(ctx, "update runs set retry = false where id = $1", r.ID)
	return err
}

func (t *Thread) Again(ctx context.Context, r *Run) error {
	if err := t.Drop(ctx, r); err != nil {
		return err
	}
	_, err := t.tx.Exec(ctx, `insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request)
		select 'retry:' || id, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, $2 from runs where id = $1`,
		r.ID, retryPrefix+strings.TrimPrefix(r.Request, retryPrefix))
	return err
}

func Withdraw(ctx context.Context, tx pgx.Tx, s access.Subject) ([]Run, error) {
	if _, err := tx.Exec(ctx, "delete from corrections c using runs r where r.id = c.run_id and r.team_id = $1 and r.channel_id = $2 and c.source_ts = $3 and not c.read", s.Team, s.Channel, s.Source); err != nil {
		return nil, err
	}
	if _, err := Lock(ctx, tx, s); err != nil {
		return nil, err
	}
	return db.All[Run](ctx, tx, `update runs set retry = false, state = 'done', ended_at = coalesce(ended_at, now()),
		outcome = case when state = 'done' then outcome else 'canceled' end
		where team_id = $1 and channel_id = $2 and $3 in (source_ts, thread_ts) and (state <> 'done' or retry) returning `+runColumns, s.Team, s.Channel, s.Source)
}
