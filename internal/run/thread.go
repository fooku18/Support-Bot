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
	Muted        bool
	conversation string
	tx           pgx.Tx
}

func Lock(ctx context.Context, tx pgx.Tx, s access.Subject) (*Thread, error) {
	c, err := lockThread(ctx, tx, s)
	if errors.Is(err, db.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t := &Thread{tx: tx, conversation: c.ID, Muted: c.Muted}
	t.Runs, err = db.All[Run](ctx, tx, "select "+runColumns+` from runs where conversation_id = $1
		and (state <> 'done' or retry or id = (select id from runs where conversation_id = $1 order by created_at desc, id desc limit 1))
		order by created_at, id for update`, t.conversation)
	return t, err
}

func (r Run) asked() bool { return r.State == stateAsking || r.State == stateWaiting }

func (r Run) open() bool { return r.State != stateDone && r.Outcome != outcomeCanceled }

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

func (t *Thread) Busy() bool { return t.last(func(r Run) bool { return r.State != stateDone }) != nil }

func (r Run) Answered() bool { return r.Outcome == outcomeAnswer }

func (t *Thread) Held(ctx context.Context) (holds bool, err error) {
	r := t.Asked()
	if r == nil {
		return false, nil
	}
	err = t.tx.QueryRow(ctx, "select coalesce(bool_or((question->>'holds')::boolean), false) from questions where run_id = $1 and answer is null", r.ID).Scan(&holds)
	return holds, err
}

func (t *Thread) Stopped(user string) *Run {
	if own := t.last(func(r Run) bool { return r.UserID == user && r.Retry }); own != nil {
		return own
	}
	return t.last(func(r Run) bool { return r.Retry })
}

func (t *Thread) Concerns(user string) bool {
	return t.last(func(r Run) bool { return r.UserID == user && (r.open() || r.Retry) }) != nil
}

func (t *Thread) Repeatable(id string) *Run {
	return t.last(func(r Run) bool { return r.Retry && r.ID == id })
}

func (t *Thread) Others(user string) bool {
	return t.last(func(r Run) bool { return r.UserID != user && (r.open() || r.Retry) }) != nil
}

func (t *Thread) Correctable(user string) *Run {
	return t.last(func(r Run) bool {
		return r.UserID == user && r.kind().Correct && (r.State == stateQueued || r.State == stateWorking)
	})
}

func (r Run) NeedsMention() bool { return r.kind().Changes }

func (t *Thread) Unfinished(user string) *Run {
	if own := t.last(func(r Run) bool { return r.UserID == user && r.open() }); own != nil {
		return own
	}
	for i, r := range t.Runs {
		if r.open() {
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
			if r.Outcome == outcomeCanceled {
				return "I’m stopping. If I had begun a change, I finish it first."
			}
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

func (t *Thread) Cancel(ctx context.Context, r *Run, notice string) (public bool, err error) {
	public = r.State != stateAnswered
	for i := 0; t.Runs[i].ID != r.ID; i++ {
		public = public && t.Runs[i].State == stateDone
	}
	if !public {
		r.State = stateDone
		_, err = t.tx.Exec(ctx, "update runs set state = 'done', outcome = 'canceled', retry = false, ended_at = now() where id = $1", r.ID)
		return false, err
	}
	r.State, r.Outcome = stateAnswered, outcomeCanceled
	_, err = t.tx.Exec(ctx, "update runs set state = 'answered', outcome = 'canceled', answer = $2 where id = $1", r.ID, notice)
	return true, err
}

func (t *Thread) Stop(ctx context.Context, notice string) (stopped []Run, public bool, err error) {
	for i := range t.Runs {
		r := &t.Runs[i]
		if r.open() {
			told, err := t.Cancel(ctx, r, notice)
			if err != nil {
				return nil, false, err
			}
			public = public || told
			stopped = append(stopped, *r)
		} else if r.Retry {
			if err := t.Drop(ctx, r); err != nil {
				return nil, false, err
			}
		}
	}
	return stopped, public, nil
}

func (t *Thread) Drop(ctx context.Context, r *Run) error {
	_, err := t.tx.Exec(ctx, "update runs set retry = false, outcome = 'canceled' where id = $1", r.ID)
	return err
}

func (t *Thread) Again(ctx context.Context, r *Run) error {
	if _, err := t.tx.Exec(ctx, "update runs set retry = false where id = $1", r.ID); err != nil {
		return err
	}
	_, err := t.tx.Exec(ctx, `insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request)
		select 'retry:' || id, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, $2 from runs where id = $1`,
		r.ID, RetryPrefix+strings.TrimPrefix(r.Request, RetryPrefix))
	return err
}

func (t *Thread) Mute(ctx context.Context, on bool) error {
	_, err := t.tx.Exec(ctx, "update conversations set muted = $2 where id = $1", t.conversation, on)
	return err
}

func (t *Thread) Restart(ctx context.Context) (restarted bool, err error) {
	if t.last(func(r Run) bool { return r.State != stateDone }) != nil {
		return false, nil
	}
	_, err = t.tx.Exec(ctx, "update conversations set epoch = epoch + 1 where id = $1", t.conversation)
	return err == nil, err
}

func (t *Thread) Fork(ctx context.Context, at string, s Start) (conversation string, err error) {
	conversation, created, err := Accept(ctx, t.tx, s)
	if err != nil || !created {
		return conversation, err
	}
	_, err = t.tx.Exec(ctx, `update conversations c set forked_thread = old.thread_ts, forked_ts = $3, private = c.private or old.private
		from conversations old where c.id = $1 and old.id = $2`, conversation, t.conversation, at)
	return conversation, err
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
