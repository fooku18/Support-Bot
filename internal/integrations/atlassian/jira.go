package atlassian

import (
	"cmp"
	"context"
	"net/url"
	"slices"
	"strconv"

	"lumi/internal/rest"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	hits        = 10
	mostHits    = 20
	entries     = 20
	mostEntries = 50
	cutMark     = " […truncated]"
)

type titled struct{ Name string }

type person struct{ DisplayName string }

func (p *person) name() *string {
	if p == nil || p.DisplayName == "" {
		return nil
	}
	return &p.DisplayName
}

type issue struct {
	Key    string
	Fields struct {
		Summary     string
		IssueType   titled
		Status      titled
		Project     struct{ Key string }
		Assignee    *person
		Labels      []string
		Updated     string
		Description *node
	}
}

type issueHit struct {
	Key      string  `json:"key"`
	Summary  string  `json:"summary"`
	Status   string  `json:"status"`
	Type     string  `json:"type"`
	Assignee *string `json:"assignee"`
	Updated  string  `json:"updated"`
	URL      string  `json:"url"`
}

type issueRead struct {
	issueHit
	Project     string   `json:"project"`
	Labels      []string `json:"labels"`
	Description string   `json:"description"`
}

type listed[T any] struct {
	StartAt       int  `json:"startAt"`
	ReturnedCount int  `json:"returnedCount"`
	Total         *int `json:"total"`
	NextStartAt   *int `json:"nextStartAt"`
	Items         []T  `json:"items"`
}

func (j *jira) hit(i issue) issueHit {
	f := i.Fields
	return issueHit{i.Key, f.Summary, f.Status.Name, f.IssueType.Name, f.Assignee.name(), f.Updated, j.site + "/browse/" + url.PathEscape(i.Key)}
}

func optional(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

func searchWords() schema.Field {
	return schema.Need("query", schema.String("Search words (plain text; query-language syntax is ignored)").Between(1, 200))
}

func token(name string) schema.Field {
	return schema.May(name, schema.String(name+" from a previous result, unchanged").Like(`^[!-~]+$`).Between(1, 4096))
}

func most(usual, highest int) schema.Field {
	return schema.May("maxResults", schema.Int("Results to return (default "+strconv.Itoa(usual)+", max "+strconv.Itoa(highest)+")").Between(1, float64(highest)))
}

func offset() schema.Field {
	return schema.May("startAt", schema.Int("Offset from a previous result (nextStartAt)").Between(0, 1_000_000))
}

func issueKey() schema.Field {
	return schema.Need("issueKey", schema.String("Jira issue key, e.g. ABC-123").Like(`^[A-Z][A-Z0-9_]*-[1-9][0-9]*$`).Between(1, 64))
}

func (j *jira) find(ctx context.Context, jql string, most int, token string) (tool.Result, error) {
	query := url.Values{"jql": {jql}, "maxResults": {strconv.Itoa(cmp.Or(most, hits))}, "fields": {"summary,issuetype,status,assignee,updated"}}
	if token != "" {
		query.Set("nextPageToken", token)
	}
	var answer struct {
		Issues        []issue
		NextPageToken string
		IsLast        bool
	}
	if err := j.Get(ctx, "/rest/api/3/search/jql", query, &answer); err != nil {
		return tool.Result{}, err
	}
	if answer.IsLast {
		answer.NextPageToken = ""
	}
	if answer.Issues == nil {
		return tool.Result{}, j.Lacks("issues")
	}
	items := make([]issueHit, len(answer.Issues))
	for i, one := range answer.Issues {
		items[i] = j.hit(one)
	}
	return tool.JSON(struct {
		ReturnedCount int        `json:"returnedCount"`
		NextPageToken *string    `json:"nextPageToken"`
		Items         []issueHit `json:"items"`
	}{len(items), optional(answer.NextPageToken), items})
}

func (j *jira) search() tool.Tool {
	type input struct {
		Query, ProjectKey, NextPageToken string
		MaxResults                       int
	}
	return tool.New(tool.Spec{
		Name:        "searchJiraIssues",
		Description: "Full-text search over Jira issues (summary, description, comments) on the pinned site. Use this when the user gives search terms instead of an issue key; optionally narrow to one projectKey." + howToSearch + " Pass nextPageToken back unchanged for more results." + untrusted,
		Input: schema.Object(searchWords(),
			schema.May("projectKey", schema.String("Optional project key filter, e.g. INFRA").Like(`^[A-Z][A-Z0-9_]{0,49}$`)),
			most(hits, mostHits), token("nextPageToken")),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		words, err := words(in.Query)
		if err != nil {
			return tool.Result{}, err
		}
		jql := `text ~ "` + words + `"`
		if in.ProjectKey != "" {
			jql += ` AND project = "` + in.ProjectKey + `"`
		}
		return j.find(ctx, jql, in.MaxResults, in.NextPageToken)
	})
}

func (j *jira) query() tool.Tool {
	type input struct {
		JQL, NextPageToken string
		MaxResults         int
	}
	return tool.New(tool.Spec{
		Name:        "searchJiraIssuesUsingJql",
		Description: "Search Jira issues with a JQL query you write, for structured filters (project, status, assignee, dates). Prefer searchJiraIssues for free-text questions. Pass nextPageToken back unchanged for more results. Cite issue keys." + untrusted,
		Input:       schema.Object(schema.Need("jql", schema.String("JQL query with at least one condition").Between(1, 2048)), most(hits, mostHits), token("nextPageToken")),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		return j.find(ctx, in.JQL, in.MaxResults, in.NextPageToken)
	})
}

func (j *jira) issue() tool.Tool {
	return tool.New(tool.Spec{
		Name:        "getJiraIssue",
		Description: "Read one Jira issue by its key (e.g. ABC-123), including description, status and assignee. Cite the issue key in the answer." + untrusted,
		Input:       schema.Object(issueKey()),
	}, func(ctx context.Context, _ tool.Request, in struct{ IssueKey string }) (tool.Result, error) {
		var i issue
		query := url.Values{"fields": {"summary,issuetype,status,assignee,description,labels,project,updated"}}
		if err := j.Get(ctx, rest.Path("/rest/api/3/issue/%s", in.IssueKey), query, &i); err != nil {
			return tool.Result{}, err
		}
		if i.Key == "" {
			return tool.Result{}, j.Lacks("an issue")
		}
		read := issueRead{issueHit: j.hit(i), Project: i.Fields.Project.Key, Labels: i.Fields.Labels}
		text := []rune(documentText(i.Fields.Description))
		return tool.Fit(0, len(text), func(n int) any {
			read.Description = shortened(text, n)
			return read
		})
	})
}

func shortened(text []rune, n int) string {
	if n >= len(text) {
		return string(text)
	}
	return string(text[:n]) + cutMark
}

func (j *jira) comments() tool.Tool {
	type input struct {
		IssueKey            string
		MaxResults, StartAt int
	}
	type comment struct {
		ID      string  `json:"id"`
		Author  *string `json:"author"`
		Created string  `json:"created"`
		Body    string  `json:"body"`
	}
	return tool.New(tool.Spec{
		Name:        "listJiraIssueComments",
		Description: "List the comments of one Jira issue, oldest first. Use startAt from the result for the next window." + untrusted,
		Input:       schema.Object(issueKey(), most(entries, mostEntries), offset()),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		var answer struct {
			Total    *int
			Comments []struct {
				ID, Created string
				Author      *person
				Body        *node
			}
		}
		query := window(in.MaxResults, in.StartAt)
		query.Set("orderBy", "created")
		if err := j.Get(ctx, rest.Path("/rest/api/3/issue/%s/comment", in.IssueKey), query, &answer); err != nil {
			return tool.Result{}, err
		}
		if answer.Comments == nil {
			return tool.Result{}, j.Lacks("comments")
		}
		items := make([]comment, len(answer.Comments))
		for i, c := range answer.Comments {
			items[i] = comment{c.ID, c.Author.name(), c.Created, documentText(c.Body)}
		}
		if len(items) == 0 {
			return tool.JSON(listing(items, in.StartAt, answer.Total, false))
		}
		first := []rune(items[0].Body)
		return tool.Fit(0, len(first)+len(items)-1, func(n int) any {
			shown := slices.Clone(items[:1+max(n-len(first), 0)])
			shown[0].Body = shortened(first, n)
			return listing(shown, in.StartAt, answer.Total, false)
		})
	})
}

func (j *jira) projects() tool.Tool {
	type input struct{ MaxResults, StartAt int }
	type project struct {
		Key  string `json:"key"`
		Name string `json:"name"`
	}
	return tool.New(tool.Spec{
		Name:        "listJiraProjects",
		Description: "List Jira projects visible to the bot account (key and name). Use startAt from the result for the next window." + untrusted,
		Input:       schema.Object(most(entries, mostEntries), offset()),
	}, func(ctx context.Context, _ tool.Request, in input) (tool.Result, error) {
		var answer struct {
			Total  *int
			IsLast bool
			Values []project
		}
		if err := j.Get(ctx, "/rest/api/3/project/search", window(in.MaxResults, in.StartAt), &answer); err != nil {
			return tool.Result{}, err
		}
		if answer.Values == nil {
			return tool.Result{}, j.Lacks("projects")
		}
		return tool.JSON(listing(answer.Values, in.StartAt, answer.Total, answer.IsLast))
	})
}

func window(most, from int) url.Values {
	return url.Values{"maxResults": {strconv.Itoa(cmp.Or(most, entries))}, "startAt": {strconv.Itoa(from)}}
}

func listing[T any](items []T, from int, total *int, last bool) listed[T] {
	out := listed[T]{StartAt: from, ReturnedCount: len(items), Total: total, Items: append([]T{}, items...)}
	if next := from + len(items); !last && len(items) > 0 && (total == nil || next < *total) {
		out.NextStartAt = &next
	}
	return out
}
