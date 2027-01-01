package rig

import (
	"context"

	"lumi/internal/db"
)

func Publish(ctx context.Context, q *db.DB, channel string) error {
	_, err := q.Exec(ctx, `with r as (select id, conversation_id from runs where channel_id = $1 and state = 'working'),
		p as (insert into plans (conversation_id, run_id, call_id, plan, checked, request) select conversation_id, id, 'planned', '{}', '{}', '' from r returning id, conversation_id, run_id),
		w as (insert into planned_projects (plan_id, project_id, checkout, branch, published) select id, 'gitlab.example.com:7', 'app', 'main', true from p returning plan_id)
		insert into publications (conversation_id, project_id, project, plan_id, target, run_id, branch, base, commits, commit, iid, url, draft, sending)
		select conversation_id, 'gitlab.example.com:7', 'group/app', w.plan_id, 'main', run_id, 'support-agent/1', 'base', '{head}', 'head', 7, 'https://gitlab.example.com/group/app/-/merge_requests/7', 'begun', false from p, w
		on conflict (conversation_id, project_id) do update set plan_id = excluded.plan_id, run_id = excluded.run_id`, channel)
	return err
}

func (r *Rig) Publishes() {
	r.T.Helper()
	r.Must(Publish(context.Background(), r.DB, Channel))
}
