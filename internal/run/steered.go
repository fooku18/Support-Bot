package run

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
)

func MakeSteerable(ctx context.Context, tx pgx.Tx, run string) error {
	var conversation string
	err := tx.QueryRow(ctx, "select c.id from conversations c join runs r on r.conversation_id = c.id where r.id = $1 for update of c", run).Scan(&conversation)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "update conversations set steered = true where id = $1 and not steered and exists (select 1 from runs where id = $2 and state = 'working' and kind = any($3))", conversation, run, steering)
	return err
}

func (t *Thread) Steer(ctx context.Context, on bool) error {
	t.Steered = on
	_, err := t.tx.Exec(ctx, "update conversations set steered = $2 where id = $1", t.conversation, on)
	return err
}

func (r Run) endsSteering() bool {
	return slices.Contains(endsPlan, r.Kind) && (r.Model != "" || r.Kind == Change)
}

func (t *Thread) Idle() bool {
	return t.last(func(r Run) bool { return r.open() && !r.Apart() }) == nil
}

func (t *Thread) Changing(user string) *Run {
	if !t.Steered || access.IsBot(user) {
		return nil
	}
	i := slices.IndexFunc(t.Runs, func(r Run) bool { return r.kind().Changes && r.kind().Correct && r.underWay() })
	if i < 0 {
		return nil
	}
	return &t.Runs[i]
}

func (t *Thread) Shown(ctx context.Context, before string) (yes bool, err error) {
	err = t.tx.QueryRow(ctx, "select exists (select 1 from questions where run_id = $1 and answer is null and message_ts <> '' and message_ts < $2)", t.Asked().ID, before).Scan(&yes)
	return yes, err
}

func (t *Thread) Settled(ctx context.Context, run, call string) (answered bool, err error) {
	err = t.tx.QueryRow(ctx, "select exists (select 1 from questions q join runs r on r.id = q.run_id where q.run_id = $1 and q.call_id = $2 and q.answer is not null and r.outcome <> $3)", run, call, outcomeCanceled).Scan(&answered)
	return answered, err
}
