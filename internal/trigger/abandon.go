package trigger

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

func Abandon(ctx context.Context, tx pgx.Tx, now time.Time) error {
	for _, sql := range []string{
		"update followups set due_at = due_at - $2::interval where due_at <= $1",
		"update triggers set next_run = next_run - $2::interval where next_run <= $1",
	} {
		if _, err := tx.Exec(ctx, sql, now, grace+time.Minute); err != nil {
			return err
		}
	}
	return nil
}
