package gitlabtool

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/gitlabapi"
)

type args map[string]any

func (in args) text(name string) string {
	switch v := in[name].(type) {
	case string:
		return v
	case float64:
		return strconv.FormatInt(int64(v), 10)
	case bool:
		return strconv.FormatBool(v)
	case []any:
		var all []string
		for _, e := range v {
			all = append(all, fmt.Sprint(e))
		}
		return strings.Join(all, ",")
	}
	return ""
}

func (in args) number(name string, otherwise int) int {
	if v, ok := in[name].(float64); ok {
		return int(v)
	}
	return otherwise
}

func (in args) query(names ...string) url.Values {
	q := url.Values{}
	for _, name := range names {
		if v := in.text(name); v != "" {
			q.Set(name, v)
		}
	}
	return q
}

type read func(ctx context.Context, g *gitlabapi.Client, in args) (answer, error)

func one[T gitlabapi.Thing](path string, shape func(*T)) read {
	return func(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
		at, err := in.fill(path)
		if err != nil {
			return answer{}, err
		}
		found, err := gitlabapi.One[T](ctx, g, nil, at...)
		if err != nil {
			return answer{}, err
		}
		if shape != nil {
			shape(&found)
		}
		return answer{Data: found}, nil
	}
}

func many[T gitlabapi.Thing](path string, passed []string, shape func(*T)) read {
	return func(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
		return list(ctx, g, in, path, in.query(passed...), shape)
	}
}

func list[T gitlabapi.Thing](ctx context.Context, g *gitlabapi.Client, in args, path string, query url.Values, shape func(*T)) (answer, error) {
	at, err := in.fill(path)
	if err != nil {
		return answer{}, err
	}
	if err := in.windows(); err != nil {
		return answer{}, err
	}
	page, perPage := in.number("page", 1), in.number("per_page", usualPage)
	query.Set("page", strconv.Itoa(page))
	query.Set("per_page", strconv.Itoa(perPage))
	all, next, err := gitlabapi.List[T](ctx, g, query, at...)
	if err != nil {
		return answer{}, err
	}
	return fit(all, next, page, perPage, shape)
}

var (
	number = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)
	plain  = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$`)
)

func (in args) fill(path string) ([]string, error) {
	parts := strings.Split(path, "/")
	for i, part := range parts {
		name, given := strings.CutPrefix(part, ":")
		if !given {
			continue
		}
		parts[i] = in.text(name)
		if err := in.named(name); err != nil {
			return nil, err
		}
	}
	return parts, nil
}

func (in args) named(name string) error {
	value := in.text(name)
	switch {
	case name != "project" && name != "group" || number.MatchString(value):
	case !plain.MatchString(value) && name == "project":
		return errors.New("project must be a plain group/name path or a numeric project ID (no URL, host, or encoded characters)")
	case !plain.MatchString(value):
		return errors.New("group must be a plain group/subgroup path or a numeric group ID (no URL, host, or encoded characters)")
	case name == "project" && !strings.Contains(value, "/"):
		return errors.New("project path must include its group (group/name)")
	}
	return nil
}

var windows = [][2]string{
	{"since", "until"}, {"created_after", "created_before"}, {"updated_after", "updated_before"}, {"merged_after", "merged_before"},
}

func (in args) windows() error {
	for _, w := range windows {
		var ends [2]time.Time
		for i, name := range w {
			if in[name] == nil {
				continue
			}
			at, err := time.Parse(time.RFC3339, in.text(name))
			if err != nil {
				return fmt.Errorf("%s must be an RFC 3339 timestamp such as 2026-09-01T00:00:00Z", name)
			}
			ends[i] = at
		}
		if !ends[0].IsZero() && !ends[1].IsZero() && ends[0].After(ends[1]) {
			return fmt.Errorf("%s must not be later than %s", w[0], w[1])
		}
	}
	return nil
}

var (
	narrowing = []string{"author_username", "assignee_username", "reviewer_username", "search", "labels", "milestone"}
	filters   = append(slices.Clone(narrowing), "state", "source_branch", "target_branch", "created_after", "created_before", "updated_after", "updated_before", "merged_after", "merged_before", "order_by", "sort")
)

func (in args) scope(kind string) (string, url.Values, error) {
	query := in.query(filters...)
	if query.Get("state") == "all" {
		query.Del("state")
	}
	switch {
	case in["project"] != nil && in["group"] != nil:
		return "", nil, errors.New("give either project or group, not both")
	case in["project"] != nil:
		return "projects/:project/" + kind, query, nil
	case in["group"] != nil:
		return "groups/:group/" + kind, query, nil
	case !slices.ContainsFunc(narrowing, func(name string) bool { return strings.TrimSpace(in.text(name)) != "" }):
		return "", nil, fmt.Errorf("without project or group the list covers the whole instance and needs at least one of %s", narrowedBy(kind))
	}
	query.Set("scope", "all")
	return kind, query, nil
}

func narrowedBy(kind string) string {
	names := slices.Clone(narrowing)
	if kind == "issues" {
		names = slices.DeleteFunc(names, func(name string) bool { return name == "reviewer_username" })
	}
	return strings.Join(names[:len(names)-1], ", ") + " or " + names[len(names)-1]
}

func (in args) otherwise(name string, value any) {
	if in[name] == nil {
		in[name] = value
	}
}

func issues(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	in.otherwise("state", "opened")
	in.otherwise("order_by", "created_at")
	in.otherwise("sort", "desc")
	path, query, err := in.scope("issues")
	if err != nil {
		return answer{}, err
	}
	return list(ctx, g, in, path, query, issueRow)
}

func mergeRequests(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	if in["merged_after"] != nil || in["merged_before"] != nil {
		in.otherwise("state", "merged")
		if state := in.text("state"); state != "merged" && state != "all" {
			return answer{}, errors.New("merged_after/merged_before need state merged or all (default merged)")
		}
	}
	in.otherwise("state", "opened")
	in.otherwise("order_by", "updated_at")
	in.otherwise("sort", "desc")
	path, query, err := in.scope("merge_requests")
	if err != nil {
		return answer{}, err
	}
	switch in["draft"] {
	case true:
		query.Set("wip", "yes")
	case false:
		query.Set("wip", "no")
	}
	return list(ctx, g, in, path, query, mergeRequestRow)
}

func projects(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	if in["search"] == nil {
		in.otherwise("per_page", 50.0)
	}
	return projectsWith(ctx, g, in, "membership", "true")
}

func projectsWith(ctx context.Context, g *gitlabapi.Client, in args, name, value string) (answer, error) {
	query := in.query("search")
	for k, v := range map[string]string{name: value, "simple": "true", "order_by": "last_activity_at", "sort": "desc", "search_namespaces": "true"} {
		query.Set(k, v)
	}
	return list(ctx, g, in, "projects", query, projectRow)
}

func tags(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	query := in.query("search")
	query.Set("order_by", "updated")
	query.Set("sort", "desc")
	return list(ctx, g, in, "projects/:project/repository/tags", query, func(t *gitlabapi.Tag) {
		t.Message = cut(t.Message, maxText)
		t.Commit = brief(t.Commit)
	})
}

func commits(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	query := in.query("path", "since", "until")
	if ref := in.text("ref"); ref != "" {
		query.Set("ref_name", ref)
	}
	return list(ctx, g, in, "projects/:project/repository/commits", query, func(c *gitlabapi.Commit) {
		c.Message, c.AuthorEmail, c.CreatedAt, c.ParentIDs = "", "", "", nil
	})
}

func deployments(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	query := in.query("environment", "updated_after", "updated_before")
	query.Set("order_by", "updated_at")
	query.Set("sort", "desc")
	return list[gitlabapi.Deployment](ctx, g, in, "projects/:project/deployments", query, nil)
}

func notes(of string) read {
	return func(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
		return list(ctx, g, in, of+"/notes", url.Values{"sort": {"asc"}, "order_by": {"created_at"}}, func(n *gitlabapi.Note) {
			n.Body = cut(n.Body, maxText)
		})
	}
}

func projectRow(p *gitlabapi.Project) { p.Description = cut(p.Description, maxExcerpt) }

func issueRow(i *gitlabapi.Issue) { i.Description = cut(i.Description, maxExcerpt) }

func mergeRequestRow(m *gitlabapi.MergeRequest) { describe(m, maxExcerpt) }

func describe(m *gitlabapi.MergeRequest, room int) {
	m.Description = cut(m.Description, room)
	if m.SourceProjectID == m.TargetProjectID {
		m.SourceProjectID, m.TargetProjectID = 0, 0
	}
}

func brief(c *gitlabapi.Commit) *gitlabapi.Commit {
	if c == nil {
		return nil
	}
	return &gitlabapi.Commit{ID: c.ID, ShortID: c.ShortID, Title: c.Title, CommittedDate: c.CommittedDate}
}
