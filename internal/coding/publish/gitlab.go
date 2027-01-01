package publish

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/gitlabapi"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
)

type Caller struct {
	Team, Channel, Run string
}

type Repository struct {
	ID      string
	Project string
	URL     string
	Branch  string
	Login   func(ctx context.Context) (user, password string, err error)
	Lacks   func(ctx context.Context) (reason string)
}

const OwnBranches = "support-agent/"

const (
	gitUser   = "oauth2"
	shortLook = 5 * time.Second

	mostSearched = 5

	readsOnly = "the access token of this channel's GitLab connection lacks the scope api, without which it can only read"
	noClones  = "the access token of this channel's GitLab connection lacks the scope read_repository (or api), without which nothing can be cloned. An administrator has to enter a token that has it; tell the user"
)

var ErrUnreadable = errors.New("this channel's GitLab access does not reach the project")

type GitLab struct {
	Settings *settings.Store
	Web      *http.Client
	Address  func(host, path string) string
}

type access struct {
	host      string
	token     string
	api       *gitlabapi.Client
	reviewers []string
}

func (g *GitLab) connection(ctx context.Context, by Caller) (*settings.Connection, error) {
	usable, err := g.usable(ctx, by)
	i := slices.IndexFunc(usable, func(c settings.Connection) bool {
		return c.Kind == gitlabtool.Kind.Name && c.Enabled && c.Problem == "" && c.HasCredential()
	})
	if err != nil || i < 0 {
		return nil, err
	}
	return &usable[i], nil
}

func (g *GitLab) usable(ctx context.Context, by Caller) ([]settings.Connection, error) {
	if by.Run == "" {
		return g.Settings.Assigned(ctx, by.Team, by.Channel)
	}
	return g.Settings.UsableIn(ctx, by.Team, by.Channel, by.Run)
}

func (g *GitLab) Reach(ctx context.Context, by Caller) (bool, error) {
	c, err := g.connection(ctx, by)
	return c != nil, err
}

func (g *GitLab) open(ctx context.Context, by Caller) (access, error) {
	c, err := g.connection(ctx, by)
	if err != nil {
		return access{}, err
	}
	if c == nil {
		return access{}, ErrUnreadable
	}
	credential, err := g.Settings.Open(*c)
	if err != nil {
		return access{}, err
	}
	host, err := gitlabtool.Host(*c)
	if err != nil {
		return access{}, err
	}
	return access{host, credential["token"], gitlabapi.New(g.Web, host, credential["token"]), gitlabtool.Reviewers(*c)}, nil
}

func (a access) project(ctx context.Context, name string) (gitlabapi.Project, error) {
	if host, id, ok := strings.Cut(name, ":"); ok {
		if host != a.host {
			return gitlabapi.Project{}, ErrUnreadable
		}
		name = id
	}
	found, err := gitlabapi.One[gitlabapi.Project](ctx, a.api, nil, "projects", name)
	if no, ok := errors.AsType[*gitlabapi.Error](err); ok && no.Status == http.StatusNotFound {
		return found, ErrUnreadable
	}
	return found, err
}

func (a access) id(p gitlabapi.Project) string { return a.host + ":" + strconv.FormatInt(p.ID, 10) }

func (g *GitLab) address(host, path string) string {
	if g.Address != nil {
		return g.Address(host, path)
	}
	return "https://" + host + "/" + path + ".git"
}

func (g *GitLab) Find(ctx context.Context, by Caller, project string) (Repository, error) {
	a, err := g.open(ctx, by)
	if err != nil {
		return Repository{}, err
	}
	p, err := a.project(ctx, project)
	if err != nil {
		return Repository{}, err
	}
	return Repository{ID: a.id(p), Project: p.PathWithNamespace, URL: g.address(a.host, p.PathWithNamespace), Branch: p.DefaultBranch,
		Login: func(context.Context) (string, string, error) { return gitUser, a.token, nil },
		Lacks: func(ctx context.Context) string {
			if a.lacks(ctx, "read_repository", "write_repository", "api") {
				return noClones
			}
			return ""
		},
	}, nil
}

func (a access) scopes(ctx context.Context) ([]string, error) {
	token, err := gitlabapi.One[gitlabapi.Token](ctx, a.api, nil, "personal_access_tokens", "self")
	return token.Scopes, err
}

func (a access) lacks(ctx context.Context, enough ...string) bool {
	ctx, cancel := context.WithTimeout(ctx, shortLook)
	defer cancel()
	has, err := a.scopes(ctx)
	return err == nil && !slices.ContainsFunc(has, func(scope string) bool { return slices.Contains(enough, scope) })
}

func (g *GitLab) ReadsOnly(ctx context.Context, by Caller) bool {
	a, err := g.open(ctx, by)
	return err == nil && a.lacks(ctx, "api")
}

func (g *GitLab) Only(ctx context.Context, by Caller, name, project string) (bool, error) {
	a, err := g.open(ctx, by)
	if err != nil {
		return false, err
	}
	found := false
	for page := range mostSearched {
		all, next, err := gitlabapi.List[gitlabapi.Project](ctx, a.api, url.Values{"search": {name}, "simple": {"true"}, "per_page": {"100"}, "page": {strconv.Itoa(page + 1)}}, "projects")
		if err != nil || !next.Told {
			return false, err
		}
		for _, p := range all {
			if !strings.EqualFold(path.Base(p.PathWithNamespace), name) {
				continue
			}
			if a.id(p) != project {
				return false, nil
			}
			found = true
		}
		if next.Next == 0 {
			return found, nil
		}
	}
	return false, nil
}

var roles = []struct {
	level int
	name  string
}{{50, "Owner"}, {40, "Maintainer"}, {30, "Developer"}, {25, "Security Manager"}, {20, "Reporter"}, {15, "Planner"}, {10, "Guest"}, {0, "no role"}}

func role(level int) string {
	for _, r := range roles {
		if level >= r.level {
			return r.name
		}
	}
	return "no role"
}

func (g *GitLab) Unfit(ctx context.Context, by Caller, project string) (reason string, err error) {
	a, err := g.open(ctx, by)
	if err != nil {
		return "", err
	}
	p, err := a.project(ctx, project)
	if err != nil {
		return "", err
	}
	return a.unfit(ctx, p)
}

func archived(p gitlabapi.Project) string {
	return p.PathWithNamespace + " is archived, so nothing in it can be changed"
}

func (a access) unfit(ctx context.Context, p gitlabapi.Project) (reason string, err error) {
	if p.Archived {
		return archived(p), nil
	}
	scopes, err := a.scopes(ctx)
	if err != nil {
		return "", err
	}
	if !slices.Contains(scopes, "api") {
		return readsOnly, nil
	}
	user, err := a.user(ctx)
	if err != nil {
		return "", err
	}
	member, err := gitlabapi.One[gitlabapi.Member](ctx, a.api, nil, "projects", strconv.FormatInt(p.ID, 10), "members", "all", strconv.FormatInt(user.ID, 10))
	if no, ok := errors.AsType[*gitlabapi.Error](err); ok && no.Status == http.StatusNotFound && no.Reason != gitlabapi.NoProject && !user.IsAdmin {
		return fmt.Sprintf("the bot's GitLab user is no member of %s, and a merge request needs at least the role Developer", p.PathWithNamespace), nil
	}
	if err != nil || member.AccessLevel >= gitlabapi.Developer {
		return "", err
	}
	return fmt.Sprintf("the bot's GitLab user has the role %s in %s, and a merge request needs at least Developer", role(member.AccessLevel), p.PathWithNamespace), nil
}

type ref struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

func (r ref) Named() bool { return r.Name != "" }

func (a access) holds(ctx context.Context, in gitlabapi.Project, branch, commit string) (bool, error) {
	for page := 1; page > 0; {
		refs, next, err := gitlabapi.List[ref](ctx, a.api, url.Values{"type": {"branch"}, "per_page": {"100"}, "page": {strconv.Itoa(page)}}, "projects", strconv.FormatInt(in.ID, 10), "repository", "commits", commit, "refs")
		if no, ok := errors.AsType[*gitlabapi.Error](err); ok && no.Status == http.StatusNotFound && no.Reason != gitlabapi.NoProject {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if slices.Contains(refs, ref{"branch", branch}) {
			return true, nil
		}
		page = next.Next
	}
	return false, nil
}
