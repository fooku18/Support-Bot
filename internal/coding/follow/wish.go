package follow

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/coding/publish"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/gitlabapi"
	"lumi/internal/run"
	"lumi/internal/settings"
)

const (
	stale      = 24 * time.Hour
	hopeless   = 48 * time.Hour
	mostTries  = 5
	mostWishes = 50
)

const (
	outOfScope  = "I only change merge requests I opened for a task. Ask in Slack to start a task for this change."
	noAccess    = "Only project members with the Developer role or higher can ask me for a change here."
	noWorkspace = "I couldn't confirm that you have the Developer role or higher on every repository this thread works in. Ask in the Slack thread of the request that opened this merge request."
	noAuthority = "I can't take this change on with the access of the request that opened this merge request. Ask in its Slack thread."
	unavailable = "I can't take this change on now. Ask in the Slack thread of the request that opened this merge request."
	noBudget    = "I can't take this change on: the monthly budget for this work is used up. An admin can raise it in the settings."
)

var (
	errOver  = errors.New("the comment asks for nothing any more")
	errLater = errors.New("the comment has to wait")
	noteLink = regexp.MustCompile(`#note_([1-9][0-9]{0,17})$`)
)

type wish struct {
	Host      string    `db:"host"`
	Note      int64     `db:"note_id"`
	ProjectID string    `db:"project_id"`
	Number    int64     `db:"iid"`
	Team      string    `db:"team_id"`
	Channel   string    `db:"channel_id"`
	Author    string    `db:"author"`
	Run       string    `db:"run_id"`
	Tries     int       `db:"tries"`
	Reply     string    `db:"reply"`
	CreatedAt time.Time `db:"created_at"`
}

const wishes = "select host, note_id, project_id, iid, team_id, channel_id, author, coalesce(run_id::text, '') as run_id, tries, reply, created_at from gitlab_comments where "

type refusal struct{ text string }

func (r *refusal) Error() string { return r.text }

func (w *wish) desk(ctx context.Context, f *Follower) (*publish.Desk, error) {
	d, err := f.GitLab.Desk(ctx, publish.Caller{Team: w.Team, Channel: w.Channel}, w.ProjectID)
	if !errors.Is(err, publish.ErrUnreadable) {
		return d, err
	}
	var by publish.Caller
	lost := f.DB.QueryRow(ctx, "select r.team_id, r.channel_id from publications p join runs r on r.id = p.run_id where p.project_id = $1 and p.iid = $2 order by p.pushed_at desc limit 1", w.ProjectID, w.Number).
		Scan(&by.Team, &by.Channel)
	switch {
	case errors.Is(lost, pgx.ErrNoRows):
		return nil, err
	case lost != nil:
		return nil, lost
	}
	return f.GitLab.Desk(ctx, by, w.ProjectID)
}

func (f *Follower) set(ctx context.Context, q db.Querier, w *wish, set string, values ...any) error {
	_, err := q.Exec(ctx, "update gitlab_comments set "+set+" where host = $1 and note_id = $2", append([]any{w.Host, w.Note}, values...)...)
	return err
}

func (f *Follower) asked(ctx context.Context, inbox bool, atLimit map[string]bool) error {
	if inbox {
		if err := f.collect(ctx, atLimit); err != nil {
			return err
		}
	}
	open, err := db.All[wish](ctx, f.DB, wishes+"ended_at is null order by note_id limit $1", mostWishes)
	if err != nil {
		return err
	}
	waits := map[string]bool{}
	for i := range open {
		w := &open[i]
		at := fmt.Sprintf("%s!%d", w.ProjectID, w.Number)
		if waits[at] || atLimit[w.Host] {
			continue
		}
		limited, cancel := context.WithTimeout(ctx, longestLook)
		err := crash.Guard(func() error { return f.grant(limited, w) })
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			continue
		}
		waits[at], atLimit[w.Host] = true, publish.Limited(err)
		if !errors.Is(err, errLater) {
			f.Log.Warn("a GitLab comment waits for the next look", "project", w.ProjectID, "merge_request", w.Number, "note", w.Note, "error", err)
		}
		if f.Now().Sub(w.CreatedAt) > hopeless {
			f.Log.Error("a GitLab comment gets no reply", "project", w.ProjectID, "merge_request", w.Number, "note", w.Note)
			err = f.end(ctx, w)
		} else {
			err = nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (f *Follower) collect(ctx context.Context, atLimit map[string]bool) error {
	places, err := db.All[struct {
		Team    string `db:"team_id"`
		Channel string `db:"channel_id"`
	}](ctx, f.DB, "select distinct r.team_id, r.channel_id from publications p join runs r on r.id = p.run_id where p.iid <> 0 and p.pushed_at > $1", f.Now().Add(-forgotten))
	if err != nil {
		return err
	}
	var read []*publish.Desk
	for _, p := range places {
		d, err := f.GitLab.Inbox(ctx, publish.Caller{Team: p.Team, Channel: p.Channel})
		if errors.Is(err, publish.ErrUnreadable) || err == nil && (atLimit[d.Host()] || slices.ContainsFunc(read, d.Same)) {
			continue
		}
		if err == nil {
			read = append(read, d)
			err = f.gather(ctx, d, p.Team, p.Channel)
			atLimit[d.Host()] = publish.Limited(err)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			f.Log.Warn("the to-dos of the GitLab user are not read; the next look follows", "team", p.Team, "channel", p.Channel, "error", err)
		}
	}
	return nil
}

func (f *Follower) gather(ctx context.Context, d *publish.Desk, team, channel string) error {
	todos, err := d.Todos(ctx)
	if err != nil {
		return err
	}
	var undone error
	for _, t := range todos {
		m := noteLink.FindStringSubmatch(t.URL)
		if m == nil || t.Project == nil || t.Target == nil {
			continue
		}
		note, err := strconv.ParseInt(m[1], 10, 64)
		if err != nil {
			continue
		}
		w := wish{Host: d.Host(), Note: note, ProjectID: fmt.Sprintf("%s:%d", d.Host(), t.Project.ID), Number: t.Target.IID, Team: team, Channel: channel}
		if known, err := f.note(ctx, w, t.CreatedAt); err != nil {
			return err
		} else if !known {
			continue
		}
		if undone = errors.Join(undone, d.Done(ctx, t.ID)); publish.Limited(undone) {
			break
		}
	}
	return undone
}

func (f *Follower) note(ctx context.Context, w wish, made string) (known bool, err error) {
	at, err := time.Parse(time.RFC3339, made)
	old := err != nil || f.Now().Sub(at) > stale
	err = f.DB.QueryRow(ctx, `with made as (insert into gitlab_comments (host, note_id, project_id, iid, team_id, channel_id, created_at)
			select $1, $2, $3, $4, $5, $6, $7 where not $8 or exists (select 1 from publications where project_id = $3 and iid = $4) on conflict do nothing returning 1)
		select exists (select 1 from made) or exists (select 1 from gitlab_comments where host = $1 and note_id = $2)`,
		w.Host, w.Note, w.ProjectID, w.Number, w.Team, w.Channel, f.Now(), old).Scan(&known)
	return known, err
}

func (f *Follower) end(ctx context.Context, w *wish) error {
	return f.DB.Tx(ctx, func(tx pgx.Tx) error {
		if err := f.set(ctx, tx, w, "ended_at = $3", f.Now()); err != nil {
			return err
		}
		return f.lookAgain(ctx, tx, w)
	})
}

func (f *Follower) lookAgain(ctx context.Context, q db.Querier, w *wish) error {
	_, err := q.Exec(ctx, "update followed f set look_at = $3 from publications p where p.conversation_id = f.conversation_id and p.project_id = f.project_id and p.project_id = $1 and p.iid = $2", w.ProjectID, w.Number, f.Now())
	return err
}

func (f *Follower) grant(ctx context.Context, w *wish) error {
	if w.Reply == "" && w.Run != "" {
		if err := f.conclude(ctx, w); err != nil {
			return err
		}
	}
	if w.Reply == "" {
		started, err := f.take(ctx, w)
		no, refused := errors.AsType[*refusal](err)
		switch {
		case started:
			return errLater
		case errors.Is(err, errOver):
			return f.end(ctx, w)
		case refused:
			w.Reply = no.text
		case err != nil && f.Now().Sub(w.CreatedAt) > stale:
			w.Reply = unavailable
		default:
			return err
		}
		if err := f.set(ctx, f.DB, w, "reply = $3", w.Reply); err != nil {
			return err
		}
	}
	if err := f.send(ctx, w); err != nil {
		return err
	}
	return f.end(ctx, w)
}

type matter struct {
	desk *publish.Desk
	r    *request
	m    *publish.MergeRequest
	in   gitlabapi.Discussion
	note gitlabapi.Comment
	self gitlabapi.User
}

func (f *Follower) take(ctx context.Context, w *wish) (started bool, err error) {
	var busy bool
	if err := f.DB.QueryRow(ctx, `select exists (select 1 from runs where state <> 'done' and conversation_id =
		(select conversation_id from publications where project_id = $1 and iid = $2 order by pushed_at desc limit 1))`, w.ProjectID, w.Number).Scan(&busy); err != nil {
		return false, err
	}
	if busy {
		return false, errLater
	}
	x, err := f.examine(ctx, w)
	if err != nil {
		return false, err
	}
	err = f.DB.Tx(ctx, func(tx pgx.Tx) error {
		t, err := run.Lock(ctx, tx, x.r.subject())
		if err != nil {
			return err
		}
		if t == nil || t.Busy() {
			return errLater
		}
		id, err := f.start(ctx, tx, x.r, run.Start{
			EventKey: fmt.Sprintf("comment:%s:%d:%d", w.Host, w.Note, w.Tries), Kind: run.Comment,
			Text: fmt.Sprintf("A comment on the merge request %s!%d asks for a change.", x.r.Project, x.r.Number),
		})
		if err != nil {
			return err
		}
		if err := f.set(ctx, tx, w, "run_id = $3, conversation_id = $4, author = $5", id, x.r.Conversation, x.note.By().Username); err != nil {
			return err
		}
		return f.lookAgain(ctx, tx, w)
	})
	if errors.Is(err, errMeanwhile) {
		return false, errLater
	}
	if _, used := errors.AsType[*settings.UsedUp](err); used {
		return false, &refusal{noBudget}
	}
	if err != nil {
		return false, err
	}
	f.Log.Info("a GitLab comment starts a request", "conversation", x.r.Conversation, "project", x.r.Project, "merge_request", x.r.Number, "note", w.Note)
	f.Wake(x.r.Conversation)
	return true, nil
}

func (f *Follower) examine(ctx context.Context, w *wish) (*matter, error) {
	d, err := w.desk(ctx, f)
	if err != nil {
		return nil, err
	}
	x := &matter{desk: d}
	if x.self, err = d.Self(ctx); err != nil {
		return nil, err
	}
	if err := f.locate(ctx, w, x); err != nil {
		return nil, err
	}
	if x.m, err = d.Read(ctx, w.Number); err != nil {
		return nil, err
	}
	if err := f.ours(ctx, w, x); err != nil {
		return nil, err
	}
	if err := f.mayAsk(ctx, x); err != nil {
		return nil, err
	}
	if x.r.subject().IsBot() {
		return nil, &refusal{noAuthority}
	}
	if _, err := f.Guard.DuringRun(ctx, x.r.subject()); access.IsDenied(err) {
		return nil, &refusal{noAuthority}
	} else if err != nil {
		return nil, err
	}
	if x.m.TargetBranch != x.r.Target {
		return nil, &refusal{unavailable}
	}
	return x, f.fit(ctx, x.r)
}

func (f *Follower) locate(ctx context.Context, w *wish, x *matter) error {
	all, err := x.desk.Discussions(ctx, w.Number)
	if publish.Missing(err) {
		return errOver
	}
	if err != nil {
		return err
	}
	for _, d := range all {
		for _, n := range d.Notes {
			if n.ID == w.Note && asks(n, x.self) {
				x.in, x.note = d, n
				return nil
			}
		}
	}
	return errOver
}

func asks(n gitlabapi.Comment, bot gitlabapi.User) bool {
	return !n.System && n.By().ID != bot.ID && asksIn(n.Body, bot.Username) >= 0
}

func (f *Follower) ours(ctx context.Context, w *wish, x *matter) error {
	r, err := db.One[request](ctx, f.DB, published+" and p.project_id = $1 and p.iid = $2 order by p.pushed_at desc limit 1", w.ProjectID, w.Number)
	if errors.Is(err, db.ErrNotFound) || err == nil && (x.m == nil || x.m.State != "opened") {
		return &refusal{outOfScope}
	}
	if err != nil {
		return err
	}
	at, err := f.GitLab.Inbox(ctx, publish.Caller{Team: r.Team, Channel: r.Channel})
	if errors.Is(err, publish.ErrUnreadable) {
		return &refusal{noAuthority}
	}
	if err != nil {
		return err
	}
	if !at.Same(x.desk) {
		if by, err := at.Self(ctx); err != nil {
			return err
		} else if by.ID != x.self.ID {
			return &refusal{outOfScope}
		}
	}
	x.r = &r
	return nil
}

func (f *Follower) mayAsk(ctx context.Context, x *matter) error {
	who := x.note.By().ID
	if level, err := x.desk.Level(ctx, who); err != nil {
		return err
	} else if level < gitlabapi.Developer {
		return &refusal{noAccess}
	}
	others, err := db.Strings(ctx, f.DB, `select project_id from checkouts where conversation_id = $1 and project_id <> $2
		union select project_id from git_dependencies where conversation_id = $1 and project_id <> $2`, x.r.Conversation, x.r.ProjectID)
	if err != nil {
		return err
	}
	for _, project := range others {
		d, err := f.GitLab.Desk(ctx, publish.Caller{Team: x.r.Team, Channel: x.r.Channel}, project)
		level := 0
		if err == nil {
			level, err = d.Level(ctx, who)
		} else if errors.Is(err, publish.ErrUnreadable) {
			err = nil
		}
		if err != nil {
			return err
		}
		if level < gitlabapi.Developer {
			return &refusal{noWorkspace}
		}
	}
	return nil
}

func (f *Follower) fit(ctx context.Context, r *request) error {
	var planned, unsaved, clean, provided bool
	err := f.DB.QueryRow(ctx, `select exists (select 1 from plans_in_force p join planned_projects w on w.plan_id = p.id where p.conversation_id = $1 and w.project_id = $2 and w.published and w.branch = $3),
		exists (select 1 from sandboxes where conversation_id = $1 and name <> '' and used_at > saved_at),
		exists (select 1 from checkouts c join publications p using (conversation_id, project_id) where c.conversation_id = $1 and c.project_id = $2 and c.tree = p.tree and not p.sending),
		exists (select 1 from provided_files where conversation_id = $1)`,
		r.Conversation, r.ProjectID, r.Target).Scan(&planned, &unsaved, &clean, &provided)
	switch {
	case err != nil:
		return err
	case provided:
		return &refusal{unavailable}
	case unsaved:
		return errLater
	case !planned || !clean:
		return &refusal{unavailable}
	}
	return nil
}
