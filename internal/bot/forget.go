package bot

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const keptEvents = 7 * 24 * time.Hour

func Forget(ctx context.Context, d *db.DB, now time.Time) error {
	_, err := d.Exec(ctx, "delete from slack_events where handled_at < $1", now.Add(-keptEvents))
	return err
}

func Abandon(ctx context.Context, tx pgx.Tx) (int64, error) {
	tag, err := tx.Exec(ctx, "update slack_events set handled_at = now(), payload = '{}' where handled_at is null")
	return tag.RowsAffected(), err
}
