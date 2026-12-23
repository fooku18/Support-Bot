package follow

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
)

var (
	watching = regexp.MustCompile(`(?i)^watch\s+!([1-9][0-9]{0,8})$`)
	stopping = regexp.MustCompile(`(?i)^stop\s+watching(?:\s+!([1-9][0-9]{0,8}))?$`)
)

func (f *Follower) Phrase(text string) func(ctx context.Context, tx pgx.Tx, in access.Subject) (answer string, err error) {
	do, m := f.watch, watching.FindStringSubmatch(text)
	if m == nil {
		do, m = f.unwatch, stopping.FindStringSubmatch(text)
	}
	if m == nil {
		return nil
	}
	return func(ctx context.Context, tx pgx.Tx, in access.Subject) (string, error) {
		found, err := db.All[request](ctx, tx, requests+" and c.team_id = $1 and c.channel_id = $2 and c.thread_ts = $3 and $4 in ('', p.iid::text) order by p.project", in.Team, in.Channel, in.Thread, m[1])
		if err != nil {
			return "", err
		}
		return do(ctx, tx, found, m[1])
	}
}

func listed(all []request) string {
	names := make([]string, len(all))
	for i, r := range all {
		names[i] = r.name()
	}
	return strings.Join(names, ", ")
}

func (f *Follower) watch(ctx context.Context, tx pgx.Tx, found []request, number string) (string, error) {
	switch len(found) {
	case 0:
		return fmt.Sprintf("This thread has no open merge request !%s.", number), nil
	case 1:
	default:
		return fmt.Sprintf("This thread has more than one merge request !%s: %s. I cannot tell which one you mean, so nothing changed.", number, listed(found)), nil
	}
	r, now := found[0], f.Now()
	w := watch{From: now}
	if len(r.Comments) > 0 {
		if err := json.Unmarshal(r.Comments, &w); err != nil {
			return "", err
		}
	}
	w.Since = now
	raw, err := json.Marshal(w)
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, `insert into followed (conversation_id, project_id, commit, look_at, comments) values ($1, $2, $3, $4, $5)
		on conflict (conversation_id, project_id) do update set comments = excluded.comments, look_at = excluded.look_at`, r.Conversation, r.ProjectID, r.Commit, now, raw)
	return fmt.Sprintf("New GitLab comments on the merge request %s come to this thread, in batches. Mention me with `stop watching !%d` to end that.", r.name(), r.Number), err
}

func (f *Follower) unwatch(ctx context.Context, tx pgx.Tx, found []request, _ string) (string, error) {
	var ended []request
	for _, r := range found {
		if len(r.Comments) == 0 {
			continue
		}
		if err := f.keep(ctx, tx, &r, "comments = null"); err != nil {
			return "", err
		}
		ended = append(ended, r)
	}
	if len(ended) == 0 {
		return "New GitLab comments do not come to this thread, so there is nothing to end.", nil
	}
	return fmt.Sprintf("New GitLab comments no longer come to this thread: %s.", listed(ended)), nil
}

const repairable = `select p.* from publications p join conversations c on c.id = p.conversation_id left join followed f using (conversation_id, project_id)
	where c.team_id = $1 and c.channel_id = $2 and c.thread_ts = $3 and coalesce(f.ended, '') = '' and (f.stopped_at is null or f.stopped_at < p.pushed_at)
	and (p.sending or p.iid <> 0 and p.commit <> '' and (f.commit is distinct from p.commit or f.judged !~ ':(success|none)$'))`

func (f *Follower) Halt(ctx context.Context, tx pgx.Tx, in access.Subject) (halted bool, err error) {
	tag, err := tx.Exec(ctx, `insert into followed (conversation_id, project_id, commit, look_at, stopped_at)
		select conversation_id, project_id, commit, $4, clock_timestamp() from (`+repairable+`) p
		on conflict (conversation_id, project_id) do update set stopped_at = excluded.stopped_at`, in.Team, in.Channel, in.Thread, f.Now())
	return err == nil && tag.RowsAffected() > 0, err
}

func (f *Follower) Repairs(ctx context.Context, tx pgx.Tx, in access.Subject) (yes bool, err error) {
	err = tx.QueryRow(ctx, "select exists ("+repairable+")", in.Team, in.Channel, in.Thread).Scan(&yes)
	return yes, err
}
