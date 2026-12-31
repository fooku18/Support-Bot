package coding

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"

	"lumi/internal/coding/depot"
	"lumi/internal/coding/plan"
	"lumi/internal/coding/publish"
	"lumi/internal/db"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

type cloneInput struct {
	Project string `json:"project"`
	Ref     string `json:"ref"`
}

const (
	otherBase    = "%s is already cloned in this thread from %s, and this thread cannot change its base, so it was not cloned from %s. Continue on %s (omit ref), or tell the user that a change against another branch needs a new thread"
	ownBranch    = "%s holds the change of another thread of this bot, and no change is based on it. Clone the branch its merge request goes into, or tell the user that the change belongs into that thread"
	cloned       = "%s %s (project %s) into %s/ from %s at %s (default branch %s). Read its files under %s/."
	mostCheckout = 10
)

var unfit = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func (s *Service) find(ctx context.Context, r tool.Request, project string) (Repository, error) {
	found, err := s.Publisher.Find(ctx, caller(r), strings.TrimSpace(project))
	if errors.Is(err, ErrUnreadable) {
		return found, fmt.Errorf("the project %s is not readable with this channel's GitLab access", project)
	}
	if err == nil && found.Branch == "" {
		err = fmt.Errorf("the project %s is empty: it has no default branch", found.Project)
	}
	return found, err
}

func (s *Service) clone(ctx context.Context, r tool.Request, in cloneInput) (string, error) {
	found, err := s.find(ctx, r, in.Project)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(in.Ref, publish.OwnBranches) {
		return "", fmt.Errorf(ownBranch, in.Ref)
	}
	one, err := s.open(ctx, r, found.ID)
	if err != nil {
		return "", err
	}
	verb := "already cloned"
	c, err := one.checkout(found.ID)
	if err == nil && in.Ref != "" && in.Ref != c.Branch {
		return "", fmt.Errorf(otherBase, c.Project, c.Branch, in.Ref, c.Branch)
	}
	if err != nil {
		if len(one.checkouts) >= mostCheckout {
			return "", fmt.Errorf("this thread has %d checkouts already, which is the most", mostCheckout)
		}
		if err := one.lock(ctx); err != nil {
			return "", err
		}
		c, err = one.add(ctx, r, found, cmp.Or(in.Ref, found.Branch))
		one.unlock()
		if err != nil {
			return "", err
		}
		verb = "cloned"
	}
	rules, err := one.rules(ctx, r, c.Name)
	return fmt.Sprintf(cloned, verb, c.Project, c.ProjectID, c.Name, c.Branch, c.Base[:12], found.Branch, c.Name) + rules, err
}

func (one *session) add(ctx context.Context, r tool.Request, found Repository, branch string) (checkout, error) {
	base, err := one.Depot.Clone(ctx, depot.Remote{URL: found.URL, Login: found.Login, Lacks: found.Lacks}, branch)
	if err != nil {
		return checkout{}, err
	}
	c := checkout{Name: one.nameFor(found.Project), Project: found.Project, ProjectID: found.ID, URL: found.URL, Branch: branch, Base: base.Commit}
	if _, err := one.DB.Exec(ctx, "insert into checkouts (conversation_id, name, project, project_id, url, branch, base) values ($1, $2, $3, $4, $5, $6, $7)",
		one.row.Conversation, c.Name, c.Project, c.ProjectID, c.URL, c.Branch, c.Base); err != nil {
		return checkout{}, err
	}
	err = one.put(ctx, r, c)
	if one.refusedBy(ctx, err) {
		_, undo := one.DB.Exec(ctx, "delete from checkouts where conversation_id = $1 and name = $2", one.row.Conversation, c.Name)
		err = errors.Join(err, undo)
	}
	return c, err
}

func (one *session) refusedBy(ctx context.Context, err error) bool {
	_, gone := errors.AsType[*sandbox.Lost](err)
	return err != nil && !gone && ctx.Err() == nil
}

func (one *session) nameFor(project string) string {
	taken := func(name string) bool {
		for _, c := range one.checkouts {
			if strings.EqualFold(c.Name, name) {
				return true
			}
		}
		return false
	}
	clean := func(text string) string {
		text = strings.Trim(unfit.ReplaceAllString(text, "-"), ".-_")
		return cmp.Or(text[:min(len(text), 80)], "project")
	}
	name := clean(path.Base(project))
	if taken(name) {
		name = clean(strings.ReplaceAll(project, "/", "-"))
	}
	for i, first := 2, name; taken(name); i++ {
		name = fmt.Sprintf("%s-%d", first, i)
	}
	return name
}

type dependency struct {
	ProjectID string `db:"project_id"`
	Project   string `db:"project"`
	URL       string `db:"url"`
	Branch    string `db:"branch"`
}

type projectInput struct {
	Project string `json:"project"`
}

func (s *Service) provide(ctx context.Context, r tool.Request, one *session, in projectInput) (string, error) {
	found, err := s.find(ctx, r, in.Project)
	if err != nil {
		return "", err
	}
	d := dependency{found.ID, found.Project, found.URL, found.Branch}
	if _, err := one.DB.Exec(ctx, `insert into git_dependencies (conversation_id, project_id, project, url, branch) values ($1, $2, $3, $4, $5)
		on conflict (conversation_id, project_id) do update set project = excluded.project, url = excluded.url, branch = excluded.branch`,
		r.Conversation, d.ProjectID, d.Project, d.URL, d.Branch); err != nil {
		return "", err
	}
	provided, err := one.putDependency(ctx, r, d)
	if err != nil {
		return "", errors.Join(err, one.forget(ctx, d, err))
	}
	return fmt.Sprintf("Provided %s (branch %s). These URLs now resolve to it: %s. Every other repository is cloned over the network as before.", d.Project, d.Branch, strings.Join(provided.URLs, ", ")), nil
}

func (one *session) bringDependencies(ctx context.Context, r tool.Request) error {
	missing, err := db.All[dependency](ctx, one.DB, "select project_id, project, url, branch from git_dependencies where conversation_id = $1 and placed <> $2 order by project", r.Conversation, one.row.Name)
	if err != nil {
		return err
	}
	for _, d := range missing {
		_, err := one.putDependency(ctx, r, d)
		if err != nil && !one.refusedBy(ctx, err) {
			return fmt.Errorf("the git dependency %s could not be provided again: %w", d.Project, err)
		}
		if err != nil {
			if err := errors.Join(one.forget(ctx, d, err), one.tell(ctx, r.Conversation, fmt.Sprintf(notProvided, d.Project, short(err.Error())))); err != nil {
				return err
			}
		}
	}
	return nil
}

const notProvided = "The git dependency %s could not be provided again: %s. If the work needs it, call provide_git_dependency."

func (one *session) forget(ctx context.Context, d dependency, cause error) error {
	if !one.refusedBy(ctx, cause) {
		return nil
	}
	_, err := one.DB.Exec(ctx, "delete from git_dependencies where conversation_id = $1 and project_id = $2 and placed <> $3", one.row.Conversation, d.ProjectID, one.row.Name)
	return err
}

func (one *session) putDependency(ctx context.Context, r tool.Request, d dependency) (sandbox.Provided, error) {
	open, drop, err := one.Depot.Whole(ctx, one.remote(caller(r), d.ProjectID, d.URL), d.Branch)
	if err != nil {
		return sandbox.Provided{}, err
	}
	defer drop()
	at, err := url.Parse(d.URL)
	if err != nil {
		return sandbox.Provided{}, err
	}
	provided, err := sandbox.Upload[sandbox.Provided](ctx, one.client, "dependency", sandbox.Dependency{Host: at.Hostname(), Project: d.Project}, open)
	if err != nil {
		return provided, one.lost(err)
	}
	if err := one.mark(ctx, d.ProjectID); err != nil {
		return provided, err
	}
	_, err = one.DB.Exec(ctx, "update git_dependencies set placed = $3 where conversation_id = $1 and project_id = $2", r.Conversation, d.ProjectID, one.row.Name)
	return provided, err
}

type searchInput struct {
	Search string `json:"search"`
}

func (one *session) references(ctx context.Context, text string) (sandbox.Referring, error) {
	found, err := sandbox.Call[sandbox.Referring](ctx, one.client, "references", sandbox.References{Text: text})
	return found, one.lost(err)
}

func (s *Service) findReferences(ctx context.Context, _ tool.Request, one *session, in searchInput) (string, error) {
	text := plan.Needle(in.Search)
	if marker.MatchString(in.Search) || text == "" || strings.ContainsAny(in.Search, "\r\n") {
		return "", errors.New("search for one line of text as it stands in the files")
	}
	found, err := one.references(ctx, text)
	if err != nil {
		return "", err
	}
	if found.Count == 0 {
		return fmt.Sprintf("No file of the cloned checkouts contains %s.", text), nil
	}
	first := ""
	if found.Count > len(found.Files) {
		first = fmt.Sprintf(" (the first %d)", len(found.Files))
	}
	return fmt.Sprintf("%d files contain %s%s:\n%s", found.Count, text, first, strings.Join(found.Files, "\n")), nil
}
