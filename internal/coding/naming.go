package coding

import (
	"context"
	"errors"
	"slices"
	"strings"

	"lumi/internal/coding/plan"
	"lumi/internal/db"
	"lumi/internal/slackapi"
	"lumi/internal/tool"
)

const pagesRead = 10

var (
	errCutThread = errors.New("the thread is longer than what is read")
	typedByHand  = []string{"", "file_share", "thread_broadcast", "me_message"}
)

func (one *session) unnamed(ctx context.Context, r tool.Request, p plan.Plan) (ids, projects []string, err error) {
	known, err := db.Strings(ctx, one.DB, "select project_id from publications where conversation_id = $1 union select project_id from allowed_projects where conversation_id = $1", r.Conversation)
	if err != nil {
		return nil, nil, err
	}
	var open []checkout
	for _, name := range p.Checkouts() {
		c, err := one.checkout(name)
		if err != nil {
			return nil, nil, err
		}
		if !slices.Contains(known, c.ProjectID) {
			open = append(open, c)
		}
	}
	if len(open) == 0 {
		return nil, nil, nil
	}
	said, err := one.typed(ctx, r)
	if err != nil {
		one.Log.Warn("which projects the thread names is not known", "run", r.Run, "error", err)
		said = nil
	}
	for _, c := range open {
		named, err := one.named(ctx, r, c, said)
		if err != nil {
			one.Log.Warn("whether a name means one project is not known", "run", r.Run, "project", c.Project, "error", err)
		}
		if !named {
			ids, projects = append(ids, c.ProjectID), append(projects, c.Project)
		}
	}
	return ids, projects, ctx.Err()
}

func (one *session) named(ctx context.Context, r tool.Request, c checkout, said []plan.Words) (bool, error) {
	host, _, _ := strings.Cut(c.ProjectID, ":")
	if slices.ContainsFunc(said, func(w plan.Words) bool { return w.Names(host, c.Project) }) {
		return true, nil
	}
	name, ok := plan.Alone(c.Project)
	if !ok || !slices.ContainsFunc(said, func(w plan.Words) bool { return w.Has(name) }) {
		return false, nil
	}
	return one.Publisher.Only(ctx, caller(r), name, c.ProjectID)
}

func (s *Service) typed(ctx context.Context, r tool.Request) (said []plan.Words, err error) {
	var from, until, asked string
	if err := s.DB.QueryRow(ctx, `select coalesce(c.forked_thread, ''), coalesce(c.forked_ts, ''), coalesce((select request from runs where conversation_id = c.id and event_key like 'fork:%' order by created_at limit 1), '')
		from conversations c where id = $1`, r.Conversation).Scan(&from, &until, &asked); err != nil {
		return nil, err
	}
	slack, err := s.Guard.Slack(ctx, r.Team)
	if err != nil {
		return nil, err
	}
	read := func(thread, latest string) error {
		all, complete, err := slack.Replies(ctx, r.Channel, thread, "", latest, pagesRead)
		if err == nil && !complete {
			err = errCutThread
		}
		for _, m := range all {
			if m.User != "" && m.BotID == "" && m.AppID == "" && slices.Contains(typedByHand, m.Subtype) && (latest == "" || m.TS < latest) {
				said = append(said, plan.Typed(slackapi.Unescape(m.Text)))
			}
		}
		return err
	}
	if err := read(r.Thread, ""); err != nil {
		return nil, err
	}
	if from != "" {
		said = append(said, plan.Typed(asked))
		if err := read(from, until); err != nil {
			return nil, err
		}
	}
	return said, nil
}
