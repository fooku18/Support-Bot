package follow

import (
	"context"

	"github.com/jackc/pgx/v5"
)

func Abandon(ctx context.Context, tx pgx.Tx) (int64, error) {
	if _, err := tx.Exec(ctx, "update gitlab_comments set ended_at = now() where ended_at is null"); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `insert into followed as f (conversation_id, project_id, commit, look_at, ended)
		select conversation_id, project_id, commit, now(), $1 from publications where iid <> 0 and commit <> ''
		on conflict (conversation_id, project_id) do update set ended = excluded.ended, comments = null where f.ended = ''`, restored)
	return tag.RowsAffected(), err
}
