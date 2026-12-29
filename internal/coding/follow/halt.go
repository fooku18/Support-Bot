package follow

import (
	"context"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
)

func (f *Follower) Halt(ctx context.Context, tx pgx.Tx, in access.Subject) (halted bool, err error) {
	tag, err := tx.Exec(ctx, `insert into followed (conversation_id, project_id, commit, look_at, stopped_at)
		select p.conversation_id, p.project_id, p.commit, $4, clock_timestamp()
		from publications p join conversations c on c.id = p.conversation_id left join followed f using (conversation_id, project_id)
		where c.team_id = $1 and c.channel_id = $2 and c.thread_ts = $3 and coalesce(f.ended, '') = '' and (f.stopped_at is null or f.stopped_at < p.pushed_at)
		and (p.sending or p.iid <> 0 and p.commit <> '' and (f.commit is distinct from p.commit or f.judged !~ ':(success|none)$'))
		on conflict (conversation_id, project_id) do update set stopped_at = excluded.stopped_at`, in.Team, in.Channel, in.Thread, f.Now())
	return err == nil && tag.RowsAffected() > 0, err
}
