package follow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/coding/publish"
	"lumi/internal/crash"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/slackapi"
)

const (
	passEvery   = 30 * time.Second
	soon        = time.Minute
	later       = 5 * time.Minute
	seldom      = time.Hour
	quietAfter  = 7 * 24 * time.Hour
	forgotten   = 90 * 24 * time.Hour
	longestLook = time.Minute
	mostAtOnce  = 50
)

const (
	stillOpen = ""
	merged    = "merged"
	closed    = "closed"
	gone      = "deleted"
	restored  = "restored"
)

type Config struct {
	DB     *db.DB
	Guard  *access.Guard
	GitLab *publish.GitLab
	People *slackapi.People
	Say    func(ctx context.Context, tx pgx.Tx, to access.Subject, text string) (sent func(), err error)
	Wake   func(conversation string)
	Reshow func(ctx context.Context, run string, as access.Subject) error
	Adopt  func(ctx context.Context, conversation, project, base, head string) error
	Log    *slog.Logger
	Now    func() time.Time
	Sleep  func(ctx context.Context, d time.Duration)
}

type Follower struct{ Config }

func New(c Config) *Follower { return &Follower{c} }

func (f *Follower) Tend(ctx context.Context) {
	for inbox := true; ctx.Err() == nil; inbox = !inbox {
		if err := f.pass(ctx, inbox); err != nil && ctx.Err() == nil {
			f.Log.Error("merge requests not followed", "error", err)
		}
		f.Sleep(ctx, passEvery)
	}
}

type request struct {
	Conversation string    `db:"conversation_id"`
	ProjectID    string    `db:"project_id"`
	Project      string    `db:"project"`
	Number       int64     `db:"iid"`
	URL          string    `db:"url"`
	Commits      []string  `db:"commits"`
	Commit       string    `db:"commit"`
	Tree         string    `db:"tree"`
	Branch       string    `db:"branch"`
	Target       string    `db:"target"`
	Draft        string    `db:"draft"`
	Adopted      string    `db:"adopted"`
	Run          string    `db:"run_id"`
	PushedAt     time.Time `db:"pushed_at"`
	Kind         string    `db:"kind"`
	Team         string    `db:"team_id"`
	Channel      string    `db:"channel_id"`
	Thread       string    `db:"thread_ts"`
	User         string    `db:"user_id"`
	Source       string    `db:"source_ts"`
	Muted        bool      `db:"muted"`

	Seen     string `db:"seen"`
	Message  string `db:"message_ts"`
	Messages int    `db:"messages"`
	Shown    string `db:"shown"`
	Wanted   string `db:"wanted"`
	Place    string `db:"place"`
	ShownRun string `db:"shown_run"`
	SeenRun  string `db:"seen_run"`
	ReadyBy  string `db:"ready_by"`
	Judged   string `db:"judged"`
	Line     string `db:"line"`
	Repairs  int    `db:"repairs"`
	Repair   string `db:"repair"`
	Halted   bool   `db:"halted"`
	Reminded bool   `db:"reminded"`
	Reopened int    `db:"reopened"`

	Asking   string `db:"asking"`
	Answered bool   `db:"answered"`
}

const published = `select p.conversation_id::text, p.project_id, p.project, p.iid, p.url, p.commits, p.commit, p.tree, p.branch, p.target, p.draft, p.adopted, p.run_id::text, p.pushed_at,
	r.kind, r.team_id, r.channel_id, r.thread_ts, r.user_id, r.source_ts, c.muted, coalesce(g.author, '') as asking, coalesce(g.ended_at is not null, false) as answered,
	coalesce(f.commit, '') as seen, coalesce(f.message_ts, '') as message_ts, coalesce(f.messages, 0) as messages, coalesce(f.shown, '') as shown, coalesce(f.judged, '') as judged,
	coalesce(f.line, '') as line, coalesce(f.repairs, 0) as repairs, coalesce(f.repair::text, '') as repair, coalesce(f.stopped_at >= p.pushed_at, false) as halted, f.reminded_at is not null as reminded, coalesce(f.reopened, 0) as reopened,
	coalesce(f.wanted, '') as wanted, coalesce(` + place + `::text, '') as place, coalesce(f.shown_run::text, '') as shown_run, coalesce(f.seen_run::text, '') as seen_run, coalesce(f.ready_by, '') as ready_by
	from publications p join runs r on r.id = p.run_id join conversations c on c.id = p.conversation_id left join followed f on f.conversation_id = p.conversation_id and f.project_id = p.project_id
	left join lateral (select author, ended_at from gitlab_comments g where g.conversation_id = p.conversation_id and g.project_id = p.project_id and g.iid = p.iid
		and (g.ended_at is null or g.ended_at > p.pushed_at or r.kind = 'comment') order by g.ended_at is not null, g.note_id desc limit 1) g on true
	where p.iid <> 0 and p.commit <> ''`

const requests = published + " and coalesce(f.ended, '') = ''"

const busy = "exists (select 1 from runs o where o.conversation_id = p.conversation_id and o.kind <> 'comment' and o.state not in ('waiting', 'done'))"

func (r *request) subject() access.Subject {
	return access.Subject{Team: r.Team, Channel: r.Channel, Thread: r.Thread, User: r.User, Source: r.Source}
}

func (r *request) name() string { return link(fmt.Sprintf("%s!%d", r.Project, r.Number), r.URL) }

func (r *request) place(commit string) int { return slices.Index(r.Commits, commit) }

func (r *request) host() string {
	host, _, _ := strings.Cut(r.ProjectID, ":")
	return host
}

func (f *Follower) Pass(ctx context.Context) error { return f.pass(ctx, true) }

func (f *Follower) pass(ctx context.Context, inbox bool) error {
	limited := map[string]bool{}
	return errors.Join(f.asked(ctx, inbox, limited), f.follow(ctx, limited))
}

func (f *Follower) follow(ctx context.Context, atLimit map[string]bool) error {
	now := f.Now()
	due, err := db.All[request](ctx, f.DB, requests+` and not `+busy+` and (p.pushed_at > $1 or p.draft = 'ending' or f.ready_by <> '')
		and (f.look_at is null or f.look_at <= $2 or f.commit <> p.commit or f.seen_run is distinct from `+place+`)
		order by f.look_at nulls first limit $3`, now.Add(-forgotten), now, mostAtOnce)
	if err != nil {
		return err
	}
	for i := range due {
		r := &due[i]
		r.Line = strings.TrimSpace(strings.TrimSuffix(r.Line, leftDraft))
		if atLimit[r.host()] {
			continue
		}
		if err := f.begin(ctx, r); err != nil {
			return err
		}
		limited, cancel := context.WithTimeout(ctx, longestLook)
		waits, err := crash.Safely(func() (bool, error) { return f.look(limited, r) })
		cancel()
		next := r.next(f.Now(), waits)
		switch {
		case ctx.Err() != nil:
			return ctx.Err()
		case errors.Is(err, publish.ErrUnreadable) || access.IsDenied(err):
			f.Log.Info("merge request not followed: no access", "conversation", r.Conversation, "project", r.Project, "merge_request", r.Number, "reason", err)
			next = later
		case errors.Is(err, errMeanwhile):
			next = soon
		case err != nil:
			f.Log.Warn("merge request not read; the next look follows", "conversation", r.Conversation, "project", r.Project, "merge_request", r.Number, "error", err)
			next, atLimit[r.host()] = soon, publish.Limited(err)
		}
		if err := f.keep(ctx, f.DB, r, "look_at = case when ready_by = $5 then $3 else look_at end, running = $4", f.Now().Add(next), waits, r.ReadyBy); err != nil {
			return err
		}
	}
	return nil
}

func (f *Follower) keep(ctx context.Context, q db.Querier, r *request, set string, values ...any) error {
	_, err := q.Exec(ctx, "update followed set "+set+" where conversation_id = $1 and project_id = $2", append([]any{r.Conversation, r.ProjectID}, values...)...)
	return err
}

func (f *Follower) begin(ctx context.Context, r *request) error {
	if r.Seen == r.Commit {
		if r.SeenRun == r.Place {
			return nil
		}
		return f.keep(ctx, f.DB, r, "seen_run = nullif($3, '')::uuid", r.Place)
	}
	if r.Draft != publish.DraftEnding {
		r.ReadyBy = ""
	}
	repaired := r.Kind == run.Repair && r.Seen != ""
	err := f.DB.QueryRow(ctx, `insert into followed (conversation_id, project_id, commit, look_at, seen_run) values ($1, $2, $3, $4, nullif($6, '')::uuid)
		on conflict (conversation_id, project_id) do update set commit = excluded.commit, judged = '', line = '', repair = null, wanted = '', ready_by = $7, seen_run = excluded.seen_run,
		repairs = case when $5 then followed.repairs else 0 end returning repairs`, r.Conversation, r.ProjectID, r.Commit, f.Now(), repaired, r.Place, r.ReadyBy).
		Scan(&r.Repairs)
	r.Seen, r.Judged, r.Line, r.Repair, r.Wanted = r.Commit, "", "", "", ""
	return err
}

func (f *Follower) look(ctx context.Context, r *request) (waits bool, err error) {
	if _, err := f.Guard.DuringRun(ctx, r.subject()); err != nil {
		return false, err
	}
	desk, err := f.GitLab.Desk(ctx, publish.Caller{Team: r.Team, Channel: r.Channel}, r.ProjectID)
	if err != nil {
		return false, err
	}
	m, err := f.read(ctx, desk, r)
	if err != nil {
		return false, err
	}
	judged, shown := r.Judged, r.Message
	v, err := f.judge(ctx, desk, r, m)
	if err == nil {
		err = f.settle(ctx, desk, r, m, &v)
	}
	if err == nil {
		err = f.show(ctx, r, r.state(m, v))
	}
	if err == nil && v.ended != stillOpen {
		err = f.finished(ctx, r, v.ended)
	}
	if err == nil && r.Message == shown {
		err = f.remind(ctx, r, m, v, judged)
	}
	return v.waits, err
}

func (f *Follower) finished(ctx context.Context, r *request, how string) error {
	return f.DB.Tx(ctx, func(tx pgx.Tx) error {
		t, err := run.Lock(ctx, tx, r.subject())
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "update followed set ended = $3 where conversation_id = $1 and project_id = $2 and reopened = $4", r.Conversation, r.ProjectID, how, r.Reopened)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errMeanwhile
		}
		var others bool
		if err := tx.QueryRow(ctx, "select exists ("+requests+" and p.conversation_id = $1)", r.Conversation).Scan(&others); err != nil || others || t == nil || !t.Idle() {
			return err
		}
		return t.Steer(ctx, false)
	})
}

func (f *Follower) read(ctx context.Context, d *publish.Desk, r *request) (*publish.MergeRequest, error) {
	m, err := d.Read(ctx, r.Number)
	if err != nil || m == nil {
		return m, err
	}
	if r.Draft == publish.DraftBegun && !m.IsDraft() {
		if err := f.tell(ctx, r, "", func(tx pgx.Tx) error { return f.notDraft(ctx, tx, r) }); err != nil {
			return nil, err
		}
		r.Draft, r.ReadyBy = "", ""
	}
	return m, r.onlyCounted(ctx, d, m)
}

func (r *request) onlyCounted(ctx context.Context, d *publish.Desk, m *publish.MergeRequest) error {
	counts, err := r.counts(ctx, d, m)
	if !counts {
		m.Pipeline = nil
	}
	return err
}

func (r *request) next(now time.Time, waits bool) time.Duration {
	switch {
	case waits:
		return soon
	case now.Sub(r.PushedAt) > quietAfter:
		return seldom
	}
	return later
}
