package publish

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"lumi/internal/coding/depot"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/gitlabapi"
	"lumi/internal/gitlabapi/write"
)

const (
	looks       = 4
	betweenThem = 3 * time.Second
	mostUpdates = 2
	unclear     = "it is not known whether %s: %s. Do not report it as done or as failed. Call publish again: it looks at GitLab first and goes on from what is there"
)

type Publisher struct {
	*GitLab
	DB      *db.DB
	Effects *effect.Store
	Log     *slog.Logger
	Sleep   func(ctx context.Context, d time.Duration)
}

type Order struct {
	Caller
	Conversation string
	Permitted    func(ctx context.Context) error
	Plan         string
	ProjectID    string
	Target       string
	Work         *depot.Work
	Title        string
	Report       Report
}

type Published struct {
	Project   string
	Branch    string
	Commit    string
	Number    int64
	URL       string
	Draft     bool
	Begun     bool
	Conflicts []string
	Left      []string
}

const (
	draftPrefix = "Draft: "
	DraftBegun  = "begun"
	DraftEnding = "ending"
)

type row struct {
	Base    string   `db:"base"`
	Commits []string `db:"commits"`
	Commit  string   `db:"commit"`
	Number  int64    `db:"iid"`
	Title   string   `db:"title"`
	Adopted string   `db:"adopted"`
	Draft   string   `db:"draft"`
	Run     string   `db:"run_id"`
	Plan    string   `db:"plan_id"`
	Target  string   `db:"target"`
	Sending bool     `db:"sending"`
}

func (r row) knows(commit string) bool {
	return slices.Contains(r.Commits, commit) || commit == r.Adopted
}

func (r row) open() (commit string) {
	if n := len(r.Commits); r.Sending && n > 0 && r.Commits[n-1] != r.Commit {
		return r.Commits[n-1]
	}
	return ""
}

type job struct {
	*Publisher
	Order
	row    row
	mark   mark
	branch string
	at     access
	to     gitlabapi.Project
	mr     *mergeRequest
}

func task(conversation string) string { return strings.ReplaceAll(conversation, "-", "") }

func (p *Publisher) Publish(ctx context.Context, o Order) (Published, error) {
	o.Title = title(o.Title)
	id := task(o.Conversation)
	j := &job{Publisher: p, Order: o, branch: "support-agent/" + id[:16], mark: mark{task: id, tree: o.Work.Tree}}
	own, into, who, err := j.ready(ctx)
	if err != nil {
		return Published{}, err
	}
	if err := j.push(ctx, own, who); err != nil {
		return Published{}, err
	}
	conflicts, err := o.Work.Conflicts(ctx, into, j.mark.commit)
	if err != nil {
		p.Log.Warn("whether a merge request has conflicts is not known", "run", o.Run, "error", err)
	}
	left, err := j.upload(ctx)
	if err == nil {
		err = j.request(ctx)
	}
	if err != nil {
		return Published{}, fmt.Errorf("the commit %s is on the branch %s of %s at GitLab, but the work on its merge request did not finish: %w", j.mark.commit[:12], j.branch, j.to.PathWithNamespace, err)
	}
	p.Log.Info("published", "run", o.Run, "project", j.to.PathWithNamespace, "merge_request", j.mr.IID, "commit", j.mark.commit)
	return Published{Project: j.to.PathWithNamespace, Branch: j.branch, Commit: j.mark.commit, Number: j.mr.IID, URL: j.mr.WebURL,
		Draft: j.mr.IsDraft(), Begun: j.row.Draft != "", Conflicts: conflicts, Left: left}, nil
}

const nothingWas = "nothing was published: "

func nothing(err error) error { return fmt.Errorf(nothingWas+"%w", err) }

func (p *Publisher) Claim(ctx context.Context, conversation, project string, err error) error {
	why, none := strings.CutPrefix(err.Error(), nothingWas)
	if !none {
		return err
	}
	r, unknown := p.stored(ctx, conversation, project)
	switch {
	case errors.Is(unknown, db.ErrNotFound), unknown == nil && !r.Sending:
		return err
	case unknown != nil:
		return errors.Join(err, unknown)
	}
	at := fmt.Sprintf("its commit %s is at GitLab, and whether its merge request shows that is not known", r.Commit[:min(len(r.Commit), 12)])
	if commit := r.open(); commit != "" {
		at = fmt.Sprintf("whether its commit %s reached GitLab is not known", commit[:12])
	}
	return fmt.Errorf("this call published nothing: %s. An earlier publish of this thread broke off: %s. Do not report that one as done or as failed; the next publish finishes it", why, at)
}

func (p *Publisher) stored(ctx context.Context, conversation, project string) (row, error) {
	return db.One[row](ctx, p.DB, "select base, commits, commit, iid, title, adopted, draft, run_id::text, plan_id::text, target, sending from publications where conversation_id = $1 and project_id = $2", conversation, project)
}

func (j *job) admit(ctx context.Context) error {
	if err := j.Permitted(ctx); err != nil {
		return err
	}
	at, err := j.open(ctx, j.Caller)
	if err != nil {
		return err
	}
	to, err := at.project(ctx, j.ProjectID)
	if err != nil {
		return err
	}
	if to.Archived {
		return errors.New(archived(to))
	}
	j.at, j.to = at, to
	return nil
}

func (j *job) ready(ctx context.Context) (own, into depot.Head, who depot.Person, err error) {
	for _, step := range []func(context.Context) error{j.admit, j.known} {
		if err = step(ctx); err != nil {
			return own, into, who, nothing(err)
		}
	}
	if who, err = j.author(ctx); err != nil {
		return own, into, who, nothing(err)
	}
	if j.mr, err = j.at.find(ctx, j.to, j.row.Number, j.branch); err == nil {
		err = j.standing(ctx)
	}
	if err != nil {
		return own, into, who, nothing(err)
	}
	if own, into, err = j.Work.Look(ctx, j.remote(), j.branch, j.Target); err != nil {
		return own, into, who, nothing(fmt.Errorf("the branches at GitLab could not be read: %w", err))
	}
	if own.Commit != "" && !j.row.knows(own.Commit) {
		return own, into, who, j.foreign(ctx, own, j.row.open())
	}
	if own.Commit != "" && own.Commit == j.row.open() {
		if err = j.store(ctx, "commit = $3", own.Commit); err != nil {
			return own, into, who, err
		}
		j.row.Commit = own.Commit
	}
	switch {
	case own.Commit == "" && j.row.Commit != "":
		err = fmt.Errorf("the branch %s, which this thread published before, was deleted at GitLab. A person decides how to go on; a new thread opens a new merge request", j.branch)
	case into.Commit == "":
		err = fmt.Errorf("the branch %s, into which the plan wants to merge, does not exist any more at GitLab. A person decides how to go on", j.Target)
	}
	if err != nil {
		err = nothing(err)
	}
	return own, into, who, err
}

func (j *job) known(ctx context.Context) error {
	if err := j.DB.QueryRow(ctx, "select count(*) from runs r join runs own on own.conversation_id = r.conversation_id and r.created_at <= own.created_at where own.id = $1", j.Run).Scan(&j.mark.run); err != nil {
		return err
	}
	found, err := j.stored(ctx, j.Conversation, j.ProjectID)
	if errors.Is(err, db.ErrNotFound) {
		j.row = row{Run: j.Run, Plan: j.Plan, Target: j.Target}
		return nil
	}
	if err == nil && found.Base != j.Work.Base {
		return fmt.Errorf("the sandbox has a new clone of %s, which lacks the changes this thread published before, so publishing it would take them back. A further change needs a new thread", j.to.PathWithNamespace)
	}
	j.row = found
	return err
}

func (j *job) author(ctx context.Context) (depot.Person, error) {
	reason, err := j.at.unfit(ctx, j.to)
	if err != nil {
		j.Log.Warn("whether a change can be published is not known", "run", j.Run, "project", j.to.PathWithNamespace, "error", err)
	}
	if reason != "" {
		return depot.Person{}, errors.New(reason)
	}
	user, err := j.at.user(ctx)
	return depot.Person{Name: cmp.Or(user.Name, user.Username), Email: cmp.Or(user.CommitEmail, user.PublicEmail, user.Email, user.Username+"@noreply."+j.at.host)}, err
}

func (j *job) remote() depot.Remote {
	token := j.at.token
	return depot.Remote{URL: j.address(j.at.host, j.to.PathWithNamespace), Login: func(context.Context) (string, string, error) { return gitUser, token, nil }}
}

func (j *job) foreign(ctx context.Context, own depot.Head, sent string) error {
	why := fmt.Errorf("somebody else pushed to the branch %s: its newest commit is %s (%q by %s). The bot never overwrites it. Tell the requester; a person decides how to go on", j.branch, own.Commit[:12], plain(own.Title), plain(own.Author))
	if sent == "" {
		return nothing(why)
	}
	there, err := j.at.holds(ctx, j.to, j.branch, sent)
	switch {
	case err != nil:
		return fmt.Errorf("it is not known whether the commit %s of this thread is on the branch, because GitLab did not say: %w. Also, %w", sent[:12], err, why)
	case !there:
		return j.unsent(ctx, nothing(why))
	}
	return errors.Join(fmt.Errorf("the commit %s of this thread is on its branch at GitLab, but its merge request was not touched, because %w", sent[:12], why), j.store(ctx, "commit = $3, sending = false", sent))
}

func (j *job) standing(ctx context.Context) error {
	switch m := j.mr; {
	case m == nil:
		return nil
	case m.State == "merged" || m.State == "locked":
		return fmt.Errorf("%s is merged. A further change needs a new thread, which opens a new merge request", m.name())
	case m.State != "opened":
		user, err := j.at.user(ctx)
		if err != nil {
			return fmt.Errorf("%s is closed, and who closed it could not be read: %w", m.name(), err)
		}
		if m.closedBy(user) {
			return fmt.Errorf("%s was closed from this thread. If the requester wants it back, call reopen_merge_request first", m.name())
		}
		return fmt.Errorf("a person closed %s. Only a person can reopen it, on GitLab; a new thread opens a new one", m.name())
	case m.TargetBranch != j.Target:
		return fmt.Errorf("%s merges into %s now, and the confirmed plan says %s. A person decides how to go on", m.name(), plain(m.TargetBranch), j.Target)
	}
	theirs, ok := replaced(j.mr.Description, "")
	if !ok {
		return fmt.Errorf("in the description of %s the marks around the bot's section (%s and %s) are broken or doubled, so the bot cannot tell its text from a person's. Ask a person to remove the marks and what the bot wrote between them", j.mr.name(), sectionStart, sectionEnd)
	}
	if line := command(theirs); line != "" {
		return fmt.Errorf("in the description of %s, outside of the bot's section, a line starts with %s. GitLab would carry out such a line with the bot's rights when the bot updates the text, also when it stands in a code block now. Ask a person to change or remove the line", j.mr.name(), line)
	}
	return nil
}

func (j *job) push(ctx context.Context, own depot.Head, who depot.Person) error {
	base, err := j.Work.BaseTree(ctx)
	if err != nil {
		return nothing(err)
	}
	switch {
	case own.Commit == "" && j.Work.Tree == base:
		return nothing(fmt.Errorf("the files of %s are as they were cloned", j.to.PathWithNamespace))
	case own.Tree == j.Work.Tree && !slices.Contains(j.row.Commits, own.Commit):
		return nothing(fmt.Errorf("the merge request holds these files of %s already, because a person pushed them", j.to.PathWithNamespace))
	case own.Tree == j.Work.Tree:
		j.mark.commit = own.Commit
		return j.arrived(ctx)
	}
	if j.mark.commit, err = j.Work.Make(ctx, cmp.Or(own.Commit, j.Work.Base), j.mark.message(j.Title), who); err != nil {
		return nothing(err)
	}
	if err := j.begin(ctx); err != nil {
		return nothing(err)
	}
	if err := j.admit(ctx); err != nil {
		return j.unsent(ctx, nothing(err))
	}
	err = j.Work.Push(context.WithoutCancel(ctx), j.remote(), j.branch, own.Commit, j.mark.commit)
	no, refused := errors.AsType[*depot.NotPushed](err)
	switch {
	case err == nil:
		return j.arrived(ctx)
	case refused && !no.Moved:
		return j.unsent(ctx, nothing(fmt.Errorf("GitLab refused the push to %s: %s", j.branch, plain(no.Reason))))
	}
	return j.lookForPush(ctx, own.Commit, err)
}

func (j *job) lookForPush(ctx context.Context, before string, cause error) error {
	for range looks {
		own, _, err := j.Work.Look(ctx, j.remote(), j.branch, j.Target)
		switch {
		case err != nil || own.Commit == before:
		case own.Tree == j.Work.Tree && slices.Contains(j.row.Commits, own.Commit):
			j.mark.commit = own.Commit
			return j.arrived(ctx)
		case own.Commit != "" && !j.row.knows(own.Commit):
			return j.foreign(ctx, own, j.mark.commit)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		j.Sleep(ctx, betweenThem)
	}
	return fmt.Errorf(unclear, "the commit reached "+j.branch, plain(cause.Error()))
}

func (j *job) begin(ctx context.Context) error {
	j.row.Commits = append(j.row.Commits, j.mark.commit)
	tag, err := j.DB.Exec(ctx, `insert into publications (conversation_id, project_id, project, plan_id, target, run_id, branch, base, commits)
		select $1, $2, $3, id, $5, $6, $7, $8, $9 from plans_in_force where conversation_id = $1 and id = $4
		on conflict (conversation_id, project_id) do update set project = excluded.project, plan_id = excluded.plan_id, target = excluded.target, run_id = excluded.run_id,
		commits = excluded.commits, sending = true, updated_at = clock_timestamp(), pushed_at = clock_timestamp()`,
		j.Conversation, j.ProjectID, j.to.PathWithNamespace, j.Plan, j.Target, j.Run, j.branch, j.Work.Base, j.row.Commits)
	if err == nil && tag.RowsAffected() == 0 {
		err = errors.New("the plan is not confirmed any more. Propose it again and wait for the confirmation")
	}
	return err
}

func (j *job) store(ctx context.Context, set string, args ...any) error {
	_, err := j.DB.Exec(context.WithoutCancel(ctx), "update publications set updated_at = clock_timestamp(), "+set+" where conversation_id = $1 and project_id = $2", append([]any{j.Conversation, j.ProjectID}, args...)...)
	return err
}

func (j *job) ended(ctx context.Context, why error) error {
	return errors.Join(why, j.store(ctx, "sending = false"))
}

func (j *job) unsent(ctx context.Context, why error) error {
	return errors.Join(why, j.store(ctx, "sending = false, run_id = $3, plan_id = $4, target = $5", j.row.Run, j.row.Plan, j.row.Target))
}

func (j *job) arrived(ctx context.Context) error {
	return j.store(ctx, "commit = $3, project = $4, run_id = $5, plan_id = $6, target = $7, tree = $8, sending = true", j.mark.commit, j.to.PathWithNamespace, j.Run, j.Plan, j.Target, j.Work.Tree)
}

func (j *job) upload(ctx context.Context) (left []string, err error) {
	for i, one := range j.Report.Media {
		if err := j.admit(ctx); err != nil {
			return left, j.ended(ctx, err)
		}
		done, err := j.Effects.Once(ctx, effect.Effect{Key: "gitlab-upload:" + j.Conversation + ":" + j.ProjectID + ":" + one.Name, Do: func(ctx context.Context) (any, error) {
			sent, err := j.writer().Upload(context.WithoutCancel(ctx), j.to.ID, one.Name, one.Data)
			if _, no := errors.AsType[*write.Refused](err); no {
				err = effect.NotDone(err)
			}
			return sent, err
		}})
		var sent write.Uploaded
		if err == nil && done.State == effect.Done {
			err = json.Unmarshal(done.Result, &sent)
		}
		switch {
		case err != nil:
			left = append(left, one.Name+": "+plain(err.Error()))
		case done.State != effect.Done:
			left = append(left, one.Name+": GitLab did not confirm the upload")
		case !strings.HasPrefix(sent.Path, fmt.Sprintf("/-/project/%d/uploads/", j.to.ID)) && !strings.HasPrefix(sent.Path, "/"+j.to.PathWithNamespace+"/uploads/"):
			left = append(left, one.Name+": GitLab stored it outside of the project")
		default:
			j.Report.Media[i].markdown = sent.Markdown
		}
	}
	return left, nil
}

func (j *job) writer() *write.Client { return write.New(j.Web, j.at.host, j.at.token) }

func (j *job) request(ctx context.Context) error {
	section := j.Report.section(j.mark)
	if j.mr == nil {
		if made, err := j.create(ctx, section); made || err != nil {
			return err
		}
	}
	var last error
	for try := 0; ; try++ {
		if err := j.admit(ctx); err != nil {
			return j.ended(ctx, err)
		}
		found, err := j.at.find(ctx, j.to, j.mr.IID, j.branch)
		if err != nil && last == nil {
			return j.ended(ctx, err)
		}
		if err != nil {
			return j.failed(ctx, "the update of "+j.mr.name()+" took effect", fmt.Errorf("%w; %w", last, err))
		}
		j.mr = found
		if err := j.standing(ctx); err != nil {
			return j.ended(ctx, err)
		}
		change, needed := j.change(section)
		if !needed {
			return j.done(ctx)
		}
		if try == mostUpdates {
			return j.failed(ctx, "the update of "+j.mr.name()+" took effect", last)
		}
		got, err := j.writer().Update(context.WithoutCancel(ctx), j.to.ID, j.mr.IID, change)
		if err == nil {
			j.mr.MergeRequest = got
			if change.Title != "" {
				j.row.Title = j.Title
			}
			return j.done(ctx)
		}
		if no, refused := errors.AsType[*write.Refused](err); refused && !no.Conflict() {
			return j.failed(ctx, "", err)
		}
		last = err
	}
}

func (j *job) failed(ctx context.Context, what string, err error) error {
	if _, refused := errors.AsType[*write.Refused](err); refused {
		return j.ended(ctx, err)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf(unclear, what, plain(err.Error()))
}

func (j *job) done(ctx context.Context) error {
	return j.store(ctx, "iid = $3, url = $4, title = $5, sending = false", j.mr.IID, j.mr.WebURL, cmp.Or(j.row.Title, j.Title))
}

func (j *job) change(section string) (c write.Change, needed bool) {
	c.Lock = j.mr.Lock
	if !strings.Contains(j.mr.Description, section) {
		c.Description, _ = replaced(j.mr.Description, section)
		needed = true
	}
	switch now := withoutDraft(j.mr.Title); now {
	case j.Title:
		j.row.Title = j.Title
	case j.row.Title:
		c.Title, needed = draftMark.FindString(j.mr.Title)+j.Title, true
	}
	return c, needed
}

func (j *job) drafted(ctx context.Context, state string) error {
	j.row.Draft = state
	return j.store(ctx, "draft = $3", state)
}

func (j *job) create(ctx context.Context, section string) (made bool, err error) {
	if err := j.admit(ctx); err != nil {
		return false, j.ended(ctx, err)
	}
	if err := j.drafted(ctx, DraftBegun); err != nil {
		return false, err
	}
	got, err := j.writer().Create(context.WithoutCancel(ctx), j.to.ID, write.Request{Source: j.branch, Target: j.Target, Title: draftPrefix + j.Title, Description: section})
	if err == nil {
		j.mr, j.row.Title = &mergeRequest{MergeRequest: got}, j.Title
		return true, j.done(ctx)
	}
	no, refused := errors.AsType[*write.Refused](err)
	if refused && !no.Conflict() {
		return false, j.failed(ctx, "", err)
	}
	if refused {
		if err := j.drafted(ctx, ""); err != nil {
			return false, err
		}
	}
	for range looks {
		found, again := j.at.find(ctx, j.to, 0, j.branch)
		if again == nil && found != nil {
			j.mr = found
			if err := j.standing(ctx); err != nil {
				return false, j.ended(ctx, err)
			}
			return false, nil
		}
		if refused || ctx.Err() != nil {
			break
		}
		j.Sleep(ctx, betweenThem)
	}
	return false, j.failed(ctx, "the merge request was opened", err)
}
