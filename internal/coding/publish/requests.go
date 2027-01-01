package publish

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/db"
	"lumi/internal/gitlabapi"
	"lumi/internal/gitlabapi/write"
)

type mergeRequest struct {
	gitlabapi.MergeRequest
	Lock     *int64              `json:"lock_version"`
	ClosedBy *gitlabapi.Person   `json:"closed_by"`
	Pipeline *gitlabapi.Pipeline `json:"head_pipeline"`
	Refs     *struct {
		Base  string `json:"base_sha"`
		Start string `json:"start_sha"`
		Head  string `json:"head_sha"`
	} `json:"diff_refs"`
}

func (m *mergeRequest) name() string {
	return fmt.Sprintf("the merge request !%d (%s)", m.IID, m.WebURL)
}

func (m *mergeRequest) closedBy(user gitlabapi.User) bool {
	return m.ClosedBy != nil && m.ClosedBy.ID == user.ID
}

func (a access) user(ctx context.Context) (gitlabapi.User, error) {
	return gitlabapi.One[gitlabapi.User](ctx, a.api, nil, "user")
}

func (a access) find(ctx context.Context, in gitlabapi.Project, number int64, branch string) (*mergeRequest, error) {
	project := strconv.FormatInt(in.ID, 10)
	if number != 0 {
		found, err := gitlabapi.One[mergeRequest](ctx, a.api, nil, "projects", project, "merge_requests", strconv.FormatInt(number, 10))
		if no, ok := errors.AsType[*gitlabapi.Error](err); ok && no.Status == http.StatusNotFound {
			return nil, fmt.Errorf("the merge request !%d of this thread does not exist any more in %s. A person decides how to go on; a new thread opens a new one", number, in.PathWithNamespace)
		}
		return &found, err
	}
	all, _, err := gitlabapi.List[mergeRequest](ctx, a.api, url.Values{"state": {"all"}, "source_branch": {branch}, "per_page": {"100"}}, "projects", project, "merge_requests")
	if err != nil {
		return nil, fmt.Errorf("the merge requests of the branch %s could not be read: %w", branch, err)
	}
	all = slices.DeleteFunc(all, func(m mergeRequest) bool {
		return m.SourceBranch != branch || m.SourceProjectID != in.ID || m.TargetProjectID != in.ID
	})
	if len(all) == 0 {
		return nil, nil
	}
	return &all[max(0, slices.IndexFunc(all, func(m mergeRequest) bool { return m.State == "opened" }))], nil
}

type Kept struct {
	ProjectID string `db:"project_id"`
	Project   string `db:"project"`
	Checkout  string `db:"checkout"`
	Branch    string `db:"branch"`
	Commit    string `db:"commit"`
	Number    int64  `db:"iid"`
	URL       string `db:"url"`
	Sending   bool   `db:"sending"`
	Run       string `db:"run_id"`
}

func (k Kept) Named(project string) bool {
	_, number, _ := strings.Cut(k.ProjectID, ":")
	return project == k.Checkout || project == k.ProjectID || project == number || strings.EqualFold(project, k.Project)
}

func (p *Publisher) Of(ctx context.Context, conversation string) ([]Kept, error) {
	return db.All[Kept](ctx, p.DB, `select p.project_id, p.project, coalesce(c.name, '') as checkout, p.branch, p.commit, p.iid, p.url, p.sending, p.run_id::text
		from publications p left join checkouts c using (conversation_id, project_id) where p.conversation_id = $1 order by p.project`, conversation)
}

func (p *Publisher) Aside(ctx context.Context, conversation, run string) (string, error) {
	all, err := p.Of(ctx, conversation)
	var lines []string
	for _, k := range all {
		switch {
		case k.Run != run:
		case k.Sending && k.Number == 0:
			lines = append(lines, fmt.Sprintf("I was publishing the change of `%s` just then, and it is not known whether it reached GitLab. If it did, it is on the branch `%s`. Mention me here to finish it.", k.Project, k.Branch))
		case k.Sending:
			lines = append(lines, fmt.Sprintf("I was updating the merge request [%s!%d](%s) just then, and it is not known whether the last change reached it. Mention me here to finish it.", k.Project, k.Number, k.URL))
		case k.Number != 0:
			lines = append(lines, fmt.Sprintf("The change of `%s` is published: [%s!%d](%s).", k.Project, k.Project, k.Number, k.URL))
		case k.Commit != "":
			lines = append(lines, fmt.Sprintf("The change of `%s` is on the branch `%s`, without a merge request.", k.Project, k.Branch))
		}
	}
	return strings.Join(lines, "\n"), err
}

type Turn struct {
	Event  string
	from   string
	to     string
	did    string
	is     string
	after  string
	refuse string
}

var (
	Close = Turn{"close", "opened", "closed", "Closed", "closed",
		"publish refuses it until it is reopened", "Not closed"}
	Reopen = Turn{"reopen", "closed", "opened", "Reopened", "open",
		"publish updates it again", "Not reopened"}
)

func (p *Publisher) Turn(ctx context.Context, by Caller, permitted func(ctx context.Context) error, k Kept, t Turn) (told string, done bool) {
	what := fmt.Sprintf("merge request !%d of %s (%s)", k.Number, k.Project, k.URL)
	if k.Number == 0 {
		what = "merge request of " + k.Project
	}
	j := &job{Publisher: p, Order: Order{Caller: by, Permitted: permitted, ProjectID: k.ProjectID}}
	m, err := j.now(ctx, k)
	if err != nil {
		return fmt.Sprintf("The %s could not be read, and nothing was changed: %v.", what, err), false
	}
	if m == nil {
		return k.Project + " has no merge request of this thread yet.", false
	}
	what = fmt.Sprintf("merge request !%d of %s (%s)", m.IID, k.Project, m.WebURL)
	switch {
	case m.State == t.to:
		return fmt.Sprintf("The %s is already %s.", what, t.is), true
	case m.State == "merged":
		return fmt.Sprintf("The %s is merged; it stays as it is.", what), false
	case m.State != t.from:
		return fmt.Sprintf("The %s is %s; nothing was changed.", what, plain(m.State)), false
	}
	if t.Event == Reopen.Event {
		user, err := j.at.user(ctx)
		if err != nil {
			return fmt.Sprintf("Who closed the %s could not be read, and nothing was changed: %v.", what, err), false
		}
		if !m.closedBy(user) {
			return fmt.Sprintf("%s: a person closed the %s, so only a person can reopen it, on GitLab.", t.refuse, what), false
		}
	}
	got, err := j.writer().Update(context.WithoutCancel(ctx), j.to.ID, m.IID, write.Change{State: t.Event})
	if _, refused := errors.AsType[*write.Refused](err); refused {
		return fmt.Sprintf("%s: the %s stays as it is: %v.", t.refuse, what, err), false
	}
	if err != nil {
		if m, again := j.now(ctx, k); again == nil && m != nil {
			got, err = m.MergeRequest, nil
		}
	}
	if err != nil || got.State != t.to {
		return fmt.Sprintf("It is not known whether the %s was %s: GitLab did not confirm it. Say so, and look at it before you try again.", what, strings.ToLower(t.did)), false
	}
	p.Log.Info("merge request "+strings.ToLower(t.did), "run", by.Run, "project", k.Project, "merge_request", m.IID)
	return fmt.Sprintf("%s the %s: %s.", t.did, what, t.after), true
}

func (j *job) now(ctx context.Context, k Kept) (*mergeRequest, error) {
	if err := j.admit(ctx); err != nil {
		return nil, err
	}
	return j.at.find(ctx, j.to, k.Number, k.Branch)
}
