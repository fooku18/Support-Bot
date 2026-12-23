package publish

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/effect"
	"lumi/internal/gitlabapi"
	"lumi/internal/gitlabapi/write"
	"lumi/internal/redact"
)

const (
	mostPages      = 10
	LongestComment = 15 * time.Second
)

type MergeRequest = mergeRequest

func (m *mergeRequest) IsDraft() bool { return draftMark.MatchString(m.Title) }

func (m *mergeRequest) Reviews(username string) bool {
	return slices.ContainsFunc(m.Reviewers, func(p gitlabapi.Person) bool { return strings.EqualFold(p.Username, username) })
}

type Desk struct {
	access
	Project gitlabapi.Project
	web     *http.Client
}

func (g *GitLab) Desk(ctx context.Context, by Caller, project string) (*Desk, error) {
	at, err := g.open(ctx, by)
	if err != nil {
		return nil, err
	}
	in, err := at.project(ctx, project)
	if err != nil {
		return nil, err
	}
	return &Desk{at, in, g.Web}, nil
}

func (g *GitLab) Inbox(ctx context.Context, by Caller) (*Desk, error) {
	at, err := g.open(ctx, by)
	if err != nil {
		return nil, err
	}
	return &Desk{access: at, web: g.Web}, nil
}

func (d *Desk) Same(other *Desk) bool { return d.host == other.host && d.token == other.token }

func (d *Desk) number() string { return strconv.FormatInt(d.Project.ID, 10) }

func (d *Desk) Host() string { return d.host }

func (d *Desk) ID() string { return d.id(d.Project) }

func (d *Desk) writer() *write.Client { return write.New(d.web, d.host, d.token) }

func (d *Desk) Self(ctx context.Context) (gitlabapi.User, error) { return d.user(ctx) }

func (d *Desk) Read(ctx context.Context, number int64) (*MergeRequest, error) {
	found, err := gitlabapi.One[mergeRequest](ctx, d.api, nil, "projects", d.number(), "merge_requests", strconv.FormatInt(number, 10))
	if Missing(err) {
		return nil, nil
	}
	return &found, err
}

func Missing(err error) bool {
	no, ok := errors.AsType[*gitlabapi.Error](err)
	return ok && no.Status == http.StatusNotFound
}

func (d *Desk) FailedJobs(ctx context.Context, pipeline int64) ([]gitlabapi.Job, error) {
	at := strconv.FormatInt(pipeline, 10)
	all, _, err := gitlabapi.List[gitlabapi.Job](ctx, d.api, url.Values{"scope[]": {"failed"}, "per_page": {"100"}}, "projects", d.number(), "pipelines", at, "jobs")
	return slices.DeleteFunc(all, func(j gitlabapi.Job) bool { return j.AllowFailure }), err
}

func (d *Desk) Job(ctx context.Context, id int64) (gitlabapi.Job, error) {
	return gitlabapi.One[gitlabapi.Job](ctx, d.api, nil, "projects", d.number(), "jobs", strconv.FormatInt(id, 10))
}

func (d *Desk) LogEnd(ctx context.Context, job int64, size int) (string, error) {
	log, err := d.api.LogEnd(ctx, d.number(), job, size)
	if Missing(err) {
		return "", nil
	}
	return strings.TrimSpace(redact.Text(gitlabapi.Readable(log.Text))), err
}

func (d *Desk) Newest(ctx context.Context, query url.Values) (*gitlabapi.Pipeline, error) {
	asked := url.Values{"order_by": {"id"}, "sort": {"desc"}, "per_page": {"1"}}
	for name, value := range query {
		asked[name] = value
	}
	all, _, err := gitlabapi.List[gitlabapi.Pipeline](ctx, d.api, asked, "projects", d.number(), "pipelines")
	if err != nil || len(all) == 0 {
		return nil, err
	}
	return &all[0], nil
}

func (d *Desk) Reviewers() []string { return d.reviewers }

func (d *Desk) MarkReady(ctx context.Context, m *MergeRequest) (gitlabapi.MergeRequest, error) {
	change := write.Change{Title: withoutDraft(m.Title), Lock: m.Lock}
	for _, name := range d.reviewers {
		found, _, err := gitlabapi.List[gitlabapi.Account](ctx, d.api, url.Values{"username": {name}}, "users")
		if err != nil {
			return gitlabapi.MergeRequest{}, err
		}
		i := slices.IndexFunc(found, func(a gitlabapi.Account) bool { return strings.EqualFold(a.Username, name) && a.Active() })
		if i >= 0 && !m.Reviews(name) {
			change.Reviewers = append(change.Reviewers, found[i].ID)
		}
	}
	if len(change.Reviewers) > 0 {
		for _, r := range m.Reviewers {
			change.Reviewers = append(change.Reviewers, r.ID)
		}
	}
	return d.writer().Update(context.WithoutCancel(ctx), d.Project.ID, m.IID, change)
}

func Refused(err error) bool {
	no, ok := errors.AsType[*write.Refused](err)
	return ok && !no.Conflict()
}

func Limited(err error) bool {
	read, reading := errors.AsType[*gitlabapi.Error](err)
	written, writing := errors.AsType[*write.Refused](err)
	return reading && read.Status == http.StatusTooManyRequests || writing && written.Status == http.StatusTooManyRequests
}

func (d *Desk) Commit(ctx context.Context, id string) (gitlabapi.Commit, error) {
	return gitlabapi.One[gitlabapi.Commit](ctx, d.api, nil, "projects", d.number(), "repository", "commits", id)
}

func (d *Desk) Discussions(ctx context.Context, number int64) (all []gitlabapi.Discussion, err error) {
	for page := 1; page <= mostPages; page++ {
		some, at, err := gitlabapi.List[gitlabapi.Discussion](ctx, d.api, url.Values{"per_page": {"100"}, "page": {strconv.Itoa(page)}}, "projects", d.number(), "merge_requests", strconv.FormatInt(number, 10), "discussions")
		if err != nil {
			return nil, err
		}
		if all = append(all, some...); at.Next == 0 {
			break
		}
	}
	return all, nil
}

func (d *Desk) Level(ctx context.Context, user int64) (int, error) {
	member, err := gitlabapi.One[gitlabapi.Member](ctx, d.api, nil, "projects", d.number(), "members", "all", strconv.FormatInt(user, 10))
	if no, ok := errors.AsType[*gitlabapi.Error](err); ok && (no.Status == http.StatusNotFound || no.Status == http.StatusForbidden) {
		return 0, nil
	}
	if err != nil || member.ID != user {
		return 0, err
	}
	return member.Level(), nil
}

func (d *Desk) Reply(ctx context.Context, number int64, discussion, body string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), LongestComment)
	defer cancel()
	_, err := d.writer().Reply(ctx, d.Project.ID, number, discussion, body)
	return proven(err)
}

func (d *Desk) MayWrite(ctx context.Context) (bool, error) {
	token, err := gitlabapi.One[gitlabapi.Token](ctx, d.api, nil, "personal_access_tokens", "self")
	return slices.Contains(token.Scopes, "api"), err
}

func (d *Desk) Diffs(ctx context.Context, number int64, page int) (files []gitlabapi.Diff, next int, err error) {
	files, at, err := gitlabapi.List[gitlabapi.Diff](ctx, d.api, url.Values{"per_page": {"50"}, "page": {strconv.Itoa(page)}}, "projects", d.number(), "merge_requests", strconv.FormatInt(number, 10), "diffs")
	return files, at.Next, err
}

func (d *Desk) Comment(ctx context.Context, number int64, body string, at *gitlabapi.Position) (note int64, err error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), LongestComment)
	defer cancel()
	if at == nil {
		made, err := d.writer().Comment(ctx, d.Project.ID, number, body)
		return made.ID, proven(err)
	}
	made, err := d.writer().Discuss(ctx, d.Project.ID, number, body, at)
	if err == nil && len(made.Notes) == 0 {
		err = errors.New("GitLab gave an answer without the comment")
	}
	if err != nil {
		return 0, proven(err)
	}
	return made.Notes[0].ID, nil
}

func proven(err error) error {
	if _, no := errors.AsType[*write.Refused](err); no {
		return effect.NotDone(err)
	}
	return err
}

func (d *Desk) Todos(ctx context.Context) ([]gitlabapi.Todo, error) {
	var all []gitlabapi.Todo
	for _, action := range []string{"mentioned", "directly_addressed"} {
		some, _, err := gitlabapi.List[gitlabapi.Todo](ctx, d.api, url.Values{"action": {action}, "type": {"MergeRequest"}, "state": {"pending"}, "per_page": {"50"}}, "todos")
		if err != nil {
			return nil, err
		}
		all = append(all, some...)
	}
	return all, nil
}

func (d *Desk) Done(ctx context.Context, todo int64) error { return d.writer().Done(ctx, todo) }
