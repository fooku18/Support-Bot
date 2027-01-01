package run

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/db"
)

const (
	keptMemory = 90 * 24 * time.Hour
	keptAsk    = 24 * time.Hour
)

func Forget(ctx context.Context, d *db.DB, now time.Time) error {
	if _, err := d.Exec(ctx, "delete from conversations c using runs r where r.conversation_id = c.id and r.kind = $1 and r.created_at < $2", Ask, now.Add(-keptAsk)); err != nil {
		return err
	}
	old := now.Add(-keptMemory)
	if _, err := d.Exec(ctx, "delete from effects where started_at < $1", old); err != nil {
		return err
	}
	const unused = ` not exists (select 1 from runs r where r.conversation_id = c.id and (r.state not in ('waiting', 'done') or r.created_at >= $1))`
	if err := d.Tx(ctx, func(tx pgx.Tx) error {
		ids, err := db.Strings(ctx, tx, "select id::text from conversations c where created_at < $1 and channel_id like 'D%' and"+unused+" for update skip locked", old)
		if err != nil || len(ids) == 0 {
			return err
		}
		_, err = tx.Exec(ctx, "delete from conversations c where id = any($2::uuid[]) and"+unused, old, ids)
		return err
	}); err != nil {
		return err
	}
	return d.Tx(ctx, func(tx pgx.Tx) error {
		ids, err := db.Strings(ctx, tx, "select id::text from conversations c where created_at < $1 and (exists (select 1 from messages m where m.conversation_id = c.id) or exists (select 1 from attachments a where a.conversation_id = c.id)) and"+unused+" for update skip locked", old)
		if err != nil || len(ids) == 0 {
			return err
		}
		if ids, err = db.Strings(ctx, tx, "update conversations c set epoch = epoch + 1 where id = any($2::uuid[]) and"+unused+" returning id::text", old, ids); err != nil {
			return err
		}
		for _, sql := range []string{
			"delete from messages where conversation_id = any($1::uuid[])",
			"delete from conversation_links where conversation_id = any($1::uuid[])",
			"delete from attachments where conversation_id = any($1::uuid[])",
			"delete from tool_results t using runs r where r.id = t.run_id and r.conversation_id = any($1::uuid[])",
			"delete from change_reviews v using runs r where r.id = v.run_id and r.conversation_id = any($1::uuid[])",
			"update runs set state = 'done', outcome = 'unanswered', ended_at = now() where conversation_id = any($1::uuid[]) and state = 'waiting'",
		} {
			if _, err := tx.Exec(ctx, sql, ids); err != nil {
				return err
			}
		}
		return nil
	})
}
