package follow

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	pressTaken   = "Marking it as ready."
	pressGone    = "This merge request is no longer a draft."
	pressBusy    = "I’m still working in this thread. Press again when that is done."
	pressAgain   = "Already on it: you pressed before."
	pressEarlier = "Its pipeline has not passed yet. Press again once it has."
	pressRuns    = "Its pipeline still runs. Press again once it has passed."
)

const working = "exists (select 1 from runs o where o.conversation_id = p.conversation_id and o.state not in ('waiting', 'done'))"

type pressed struct {
	Draft   string `db:"draft"`
	Ended   string `db:"ended"`
	Busy    bool   `db:"busy"`
	ReadyBy string `db:"ready_by"`
	Seen    bool   `db:"seen"`
	Running bool   `db:"running"`
	Judged  string `db:"judged"`
}

func (f *Follower) Ready(ctx context.Context, tx pgx.Tx, who access.Subject, value string) (notice string, err error) {
	conversation, project, _ := strings.Cut(value, ":")
	t, err := run.Lock(ctx, tx, who)
	if err != nil {
		return "", err
	}
	if t == nil {
		return pressGone, nil
	}
	now, err := db.One[pressed](ctx, tx, `select p.draft, coalesce(f.ended, '') as ended, p.sending or `+working+` as busy, coalesce(f.ready_by, '') as ready_by,
		coalesce(f.commit = p.commit, false) as seen, coalesce(f.running, false) as running, coalesce(f.judged, '') as judged
		from publications p join conversations c on c.id = p.conversation_id left join followed f using (conversation_id, project_id)
		where c.id::text = $1 and p.project_id = $2 and c.team_id = $3 and c.channel_id = $4 and c.thread_ts = $5`, conversation, project, who.Team, who.Channel, who.Thread)
	if errors.Is(err, db.ErrNotFound) {
		return pressGone, nil
	}
	if err != nil {
		return "", err
	}
	if notice := now.refused(who.User); notice != "" {
		return notice, nil
	}
	_, err = tx.Exec(ctx, "update followed set ready_by = $3, look_at = $4 where conversation_id::text = $1 and project_id = $2", conversation, project, who.User, f.Now())
	f.Log.Info("ready for review pressed", "conversation", conversation, "project", project)
	return pressTaken, err
}

func (p pressed) refused(user string) string {
	switch {
	case p.Ended != stillOpen || p.Draft == "":
		return pressGone
	case p.Busy:
		return pressBusy
	case p.ReadyBy == user:
		return pressAgain
	case p.ReadyBy != "":
		return "Already on it: " + render.Person(p.ReadyBy) + " pressed before you."
	case p.Seen && passed(p.Judged):
		return ""
	case p.Seen && p.Running:
		return pressRuns
	case !p.Seen || p.Judged == "":
		return pressEarlier
	}
	return "Its pipeline " + did(p.Judged) + ". Press again once it has passed."
}

func passed(judged string) bool {
	return strings.HasSuffix(judged, ":success") || strings.HasSuffix(judged, ":none")
}

func did(judged string) string {
	for _, one := range []struct{ part, did string }{
		{"failed:", "failed"}, {"manual", "waits for a manual job"}, {"cancel", "was canceled"}, {"skipped", "was skipped"}, {"missing", "never started"}, {"late", "has no result after 24 hours"},
	} {
		if strings.Contains(judged, ":"+one.part) {
			return one.did
		}
	}
	return "does not count any more, because somebody else pushed to the branch"
}
