package run

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
)

func CountCrash(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "update runs set crashes = crashes + 1, at_work = false where at_work and state <> 'done'")
	return err
}

func ForgiveCrashes(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "update runs set crashes = 0, at_work = false where (crashes > 0 or at_work) and state <> 'done'")
	return err
}

func Abandon(ctx context.Context, tx pgx.Tx) ([]access.Subject, error) {
	if _, err := tx.Exec(ctx, "update folds set due_at = null where due_at is not null"); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, "update conversations set steered = false where steered"); err != nil {
		return nil, err
	}
	return db.All[access.Subject](ctx, tx, `update runs set state = 'done', outcome = 'withheld', retry = false, reported = true, ended_at = now() where state <> 'done'
		returning team_id as team, channel_id as channel, thread_ts as thread, user_id as user, source_ts as source`)
}
