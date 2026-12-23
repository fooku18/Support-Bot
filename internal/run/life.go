package run

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
)

func CountCrash(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `update runs r set crashes = crashes + 1 where state in ('queued', 'working')
		and not exists (select 1 from runs e where e.conversation_id = r.conversation_id and e.state <> 'done' and (e.created_at, e.id) < (r.created_at, r.id))`)
	return err
}

func ForgiveCrashes(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, "update runs set crashes = 0 where crashes > 0 and state <> 'done'")
	return err
}

func Abandon(ctx context.Context, tx pgx.Tx) ([]access.Subject, error) {
	return db.All[access.Subject](ctx, tx, `update runs set state = 'done', outcome = 'withheld', retry = false, reported = true, ended_at = now() where state <> 'done'
		returning team_id as team, channel_id as channel, thread_ts as thread, user_id as user, source_ts as source`)
}
