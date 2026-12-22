package gitlabtool

import (
	"context"

	"lumi/internal/gitlabapi"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

const (
	usualPage     = 20
	mostRows      = 100
	mostDeploys   = 20
	projectNote   = " project is a group/name path or numeric project ID on the configured GitLab host."
	dateNote      = " created_after/created_before/updated_after/updated_before take RFC 3339 timestamps (e.g. 2026-09-01T00:00:00Z)."
	peopleNote    = "). People are GitLab usernames (without @)."
	scopeNote     = " Scope: project, or group (a group/subgroup path or numeric group ID; subgroups included), or neither for the whole instance (then give at least one of "
	usernameLike  = `^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$`
	timestampLike = `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$`
)

func text(description string, most float64) schema.Schema {
	return schema.String(description).Between(1, most)
}

func id(name, description string) schema.Field {
	return schema.Need(name, schema.Int(description).Between(1, 1e15))
}

func person(name, role string) schema.Field {
	return schema.May(name, schema.String(role+" GitLab username (without @)").Like(usernameLike))
}

func moment(name, what string) schema.Field {
	return schema.May(name, schema.String(what+" (RFC 3339, e.g. 2026-09-01T00:00:00Z)").Like(timestampLike))
}

var (
	project      = schema.Need("project", text("GitLab project: full path from the top-level group (group/subgroup/name) or numeric project ID", 255))
	anyProject   = schema.May("project", text("Project scope (omit for group or instance)", 255))
	anyGroup     = schema.May("group", text("Group scope: group/subgroup path or numeric group ID (subgroups included)", 255))
	page         = schema.May("page", schema.Int("Positive page (default 1)").Between(1, 10_000))
	perPage      = schema.May("per_page", schema.Int("Results per page (default 20, max 100)").Between(1, mostRows))
	issue        = id("issue_iid", "Project-local issue IID")
	mergeRequest = id("merge_request_iid", "Project-local merge request IID")
	pipeline     = id("pipeline_id", "Pipeline ID")
	job          = id("job_id", "Job ID")
	phrase       = schema.May("search", text("", 512))
	ref          = schema.Need("ref", text("Branch, tag, or commit ref (required)", 256))
	labels       = schema.May("labels", schema.List("", text("", 100).Like(`^[^,]+$`)).Between(0, 20))
	milestone    = schema.May("milestone", text("Milestone title (None: without milestone, Any: with any)", 255))
	sorted       = schema.May("sort", schema.String("asc or desc (default desc)").OneOf("asc", "desc"))
)

type entry struct {
	name  string
	about string
	input schema.Schema
	run   read
}

var catalog = []entry{
	{
		"get_project",
		"Get a project's metadata (ID, path, default branch, URL)." + projectNote,
		schema.Object(project),
		one("projects/:project", func(p *gitlabapi.Project) { p.Description = cut(p.Description, maxText) }),
	},
	{
		"list_projects",
		"List projects the GitLab token can reach (membership), most recently active first (path_with_namespace, last_activity_at). Without a search phrase it returns the first 50: list once and pick from the result instead of guessing project names; with a phrase it filters by name, path or group path. Search here before asking for a repository path.",
		schema.Object(schema.May("search", text("Optional name/path phrase", 512)), page, perPage),
		projects,
	},
	{
		"get_issue",
		"Get one issue by IID (title, description, state, labels, URL)." + projectNote,
		schema.Object(project, issue),
		one("projects/:project/issues/:issue_iid", func(i *gitlabapi.Issue) { i.Description = cut(i.Description, maxText) }),
	},
	{
		"list_issues",
		"List issues, newest first by default (state opened by default; also closed, all)." + scopeNote + narrowedBy("issues") + peopleNote + " Filters: author_username, assignee_username, search, labels, milestone (title, or None/Any), date ranges; order_by created_at, updated_at or due_date, sort asc or desc. Results include a description excerpt, author, assignees, milestone and due date. Use get_issue for details." + dateNote + projectNote,
		schema.Object(anyProject, anyGroup,
			schema.May("state", schema.String("").OneOf("opened", "closed", "all")),
			phrase, labels, person("author_username", "Author"), person("assignee_username", "Assignee"), milestone,
			moment("created_after", "Created at or after"), moment("created_before", "Created at or before"),
			moment("updated_after", "Updated at or after"), moment("updated_before", "Updated at or before"),
			schema.May("order_by", schema.String("Sort key (default created_at)").OneOf("created_at", "updated_at", "due_date")),
			sorted, page, perPage),
		issues,
	},
	{
		"get_issue_notes",
		"List an issue's notes (IDs, author, body, system-note flag)." + projectNote,
		schema.Object(project, issue, page, perPage),
		notes("projects/:project/issues/:issue_iid"),
	},
	{
		"search",
		"Search. With project: scopes issues, merge_requests, blobs, commits inside that project. Without project: instance-wide scopes projects, issues, merge_requests, blobs, commits. An unavailable scope is an explicit error, never an empty success. Keyword matching only: for merge requests or issues by author, assignee or reviewer use list_merge_requests / list_issues instead." + projectNote,
		schema.Object(schema.May("project", text("Omit for an instance-wide search", 255)),
			schema.Need("scope", schema.String("projects (instance-wide only), issues, merge_requests, blobs, commits").OneOf("projects", "issues", "merge_requests", "blobs", "commits")),
			schema.Need("search", text("Search query", 512)), page, perPage),
		search,
	},
	{
		"list_branches",
		"List a project's branches (optional search)." + projectNote,
		schema.Object(project, phrase, page, perPage),
		many("projects/:project/repository/branches", []string{"search"}, func(b *gitlabapi.Branch) { b.Commit = brief(b.Commit) }),
	},
	{
		"list_tags",
		"List a project's tags, newest tag first (by creation date; for a lightweight tag, its commit's date), optionally matching search (^prefix or suffix$). Projects that release by tag (versions like v1.2.3) show here what was released and when. Rows: name, message and created date (annotated tags only; a lightweight tag's commit date is only the earliest it can have been released), and the tagged commit (SHA, title, committed date). A merged change is in a release only if the commit that landed is in the tag's history: list_commits with ref set to the tag, since the earliest committed date in get_merge_request_commits and until just after merged_at, shows it, matched by SHA. A title match (a squash commit is usually titled like the merge request) is only a lead until get_commit's message and author confirm it. A squash or a rebase at merge can land a commit with a new SHA and another title, so no match means inconclusive, not unreleased." + projectNote,
		schema.Object(project, schema.May("search", text("Tag name filter: ^prefix, suffix$ or a substring", 512)), page, perPage),
		tags,
	},
	{
		"list_merge_requests",
		"List merge requests, most recently updated first by default (state opened by default; also closed, merged, all)." + scopeNote + narrowedBy("merge_requests") + peopleNote + " Filters: author_username, assignee_username, reviewer_username, search, labels, milestone (title, or None/Any), draft, source_branch, target_branch, date ranges; order_by created_at or updated_at, sort asc or desc. merged_after/merged_before (RFC 3339) list what was merged in that window (state defaults to merged): use them, not updated_*, for \"what changed\". Results include a description excerpt, author, assignees, reviewers and merge status. Use get_merge_request for details." + dateNote + projectNote,
		schema.Object(anyProject, anyGroup,
			schema.May("state", schema.String("MR state filter (default opened)").OneOf("opened", "closed", "merged", "all")),
			schema.May("search", text("Optional search filter", 512)),
			schema.May("source_branch", text("", 256)), schema.May("target_branch", text("", 256)),
			person("author_username", "Author"), person("assignee_username", "Assignee"), person("reviewer_username", "Reviewer"),
			labels, milestone, schema.May("draft", schema.Bool("true: drafts only, false: no drafts")),
			moment("created_after", "Created at or after"), moment("created_before", "Created at or before"),
			moment("updated_after", "Updated at or after"), moment("updated_before", "Updated at or before"),
			moment("merged_after", "Merged at or after (state defaults to merged)"), moment("merged_before", "Merged at or before (state defaults to merged)"),
			schema.May("order_by", schema.String("Sort key (default updated_at)").OneOf("created_at", "updated_at")),
			sorted, page, perPage),
		mergeRequests,
	},
	{
		"get_merge_request",
		"Get one merge request (description, head SHA, branches, state, URL)." + projectNote,
		schema.Object(project, mergeRequest),
		one("projects/:project/merge_requests/:merge_request_iid", func(m *gitlabapi.MergeRequest) { describe(m, maxText) }),
	},
	{
		"get_merge_request_diffs",
		"List a merge request's changed paths and patch data, with truncation indicators." + projectNote,
		schema.Object(project, mergeRequest, page, perPage),
		diffs,
	},
	{
		"get_merge_request_commits",
		"List a merge request's commits (SHA, title, dates)." + projectNote,
		schema.Object(project, mergeRequest, page, perPage),
		many("projects/:project/merge_requests/:merge_request_iid/commits", nil, func(c *gitlabapi.Commit) {
			c.Message, c.AuthorEmail, c.ParentIDs, c.WebURL = cut(c.Message, maxText), "", nil, ""
		}),
	},
	{
		"get_merge_request_notes",
		"List a merge request's notes (IDs, author, body, system-note flag)." + projectNote,
		schema.Object(project, mergeRequest, page, perPage),
		notes("projects/:project/merge_requests/:merge_request_iid"),
	},
	{
		"get_merge_request_pipelines",
		"List a merge request's pipelines." + projectNote,
		schema.Object(project, mergeRequest, page, perPage),
		many[gitlabapi.Pipeline]("projects/:project/merge_requests/:merge_request_iid/pipelines", nil, nil),
	},
	{
		"list_pipelines",
		"List a project's pipelines (optional ref and status filters)." + projectNote,
		schema.Object(project, schema.May("ref", text("Optional branch/tag ref filter", 256)),
			schema.May("status", schema.String("Optional pipeline status filter").OneOf("created", "waiting_for_resource", "preparing", "pending", "running", "success", "failed", "canceled", "skipped", "manual", "scheduled")),
			page, perPage),
		many[gitlabapi.Pipeline]("projects/:project/pipelines", []string{"ref", "status"}, nil),
	},
	{
		"get_pipeline",
		"Get one pipeline by ID." + projectNote,
		schema.Object(project, pipeline),
		one[gitlabapi.Pipeline]("projects/:project/pipelines/:pipeline_id", nil),
	},
	{
		"get_pipeline_jobs",
		"List the jobs of one pipeline." + projectNote,
		schema.Object(project, pipeline, page, perPage),
		many("projects/:project/pipelines/:pipeline_id/jobs", nil, func(j *gitlabapi.Job) { j.Ref = "" }),
	},
	{
		"get_job",
		"Get one job's metadata, durations and failure reason. Use get_job_trace for the log." + projectNote,
		schema.Object(project, job),
		one[gitlabapi.Job]("projects/:project/jobs/:job_id", nil),
	},
	{
		"list_repository_tree",
		"List repository tree entries (paths, object IDs, types) at a ref." + projectNote,
		schema.Object(project, ref, schema.May("path", text("Optional directory path", 1024)), schema.May("recursive", schema.Bool("Recurse into subdirectories")), page, perPage),
		many[gitlabapi.Entry]("projects/:project/repository/tree", []string{"ref", "path", "recursive"}, nil),
	},
	{
		"get_repository_file",
		"Read one decoded text file at a ref, up to 30 KB per call; a longer file says how many lines it has and where to read on with start_line. Binary/oversize content is reported explicitly." + projectNote,
		schema.Object(project, schema.Need("file_path", text("Repository file path", 1024)), ref, schema.May("start_line", schema.Int("First line to return (default 1)").Between(1, 1e9))),
		file,
	},
	{
		"get_commit",
		"Get one commit's metadata, parents, and message." + projectNote,
		schema.Object(project, schema.Need("sha", schema.String("Commit SHA (4-64 hex characters)").Like(`^[0-9a-fA-F]{4,64}$`))),
		one("projects/:project/repository/commits/:sha", func(c *gitlabapi.Commit) { c.Message = cut(c.Message, maxText) }),
	},
	{
		"list_commits",
		"List a project's commits, newest first, on the default branch or ref, optionally only those touching path, and within since/until (RFC 3339). Rows: SHA, title, author name, committed date, URL; get_commit has the message. For \"what changed\" in a window combine it with list_merge_requests (merged_after/merged_before), list_deployments and list_tags. For a regression, list the owning project's commits in the days before it started rather than searching commits by keyword." + projectNote,
		schema.Object(project, schema.May("ref", text("Branch, tag or SHA (default: the default branch)", 256)),
			schema.May("path", text("Only commits touching this file or directory", 1024)),
			moment("since", "Committed at or after"), moment("until", "Committed at or before"), page, perPage),
		commits,
	},
	{
		"list_deployments",
		"List a project's deployments, most recently updated first, optionally for one environment (its name, e.g. prod; every row names its environment, so list without it to see which exist) and within updated_after/updated_before (RFC 3339). At most 20 per page. Rows: status, ref, SHA, environment, who deployed, the deploy job (for get_job_trace) and pipeline. updated_at selects the window; only a success row means its SHA went live, at deployable.finished_at. A merged change is live only once a successful deployment carries it." + projectNote,
		schema.Object(project, schema.May("environment", text("Environment name, e.g. prod (omit for every environment)", 255)),
			moment("updated_after", "Deployment updated at or after"), moment("updated_before", "Deployment updated at or before"), page,
			schema.May("per_page", schema.Int("Results per page (default 20, max 20)").Between(1, mostDeploys))),
		deployments,
	},
}

func tools(g *gitlabapi.Client) []tool.Tool {
	all := make([]tool.Tool, 0, len(catalog)+1)
	add := func(name, about string, input schema.Schema, run func(ctx context.Context, in args) (tool.Result, error)) {
		all = append(all, tool.New(tool.Spec{Name: name, Description: about, Input: input}, func(ctx context.Context, _ tool.Request, in args) (tool.Result, error) {
			if in == nil {
				in = args{}
			}
			result, err := run(ctx, in)
			if err != nil {
				return tool.Result{}, explain(ctx, g, in, err)
			}
			return result, nil
		}))
	}
	for _, e := range catalog {
		add(e.name, e.about, e.input, func(ctx context.Context, in args) (tool.Result, error) {
			a, err := e.run(ctx, g, in)
			if err != nil {
				return tool.Result{}, err
			}
			return tool.JSON(a)
		})
	}
	add("get_job_trace",
		"Read the last 45 KB of one job's log (or the first 45 KB with head: true, or 45 KB from any byte with offset): test output, timings, retries, runner messages. Always bounded; the response states how much of the log it holds and how to read the rest. The log may contain sensitive output: quote only what the question needs. Find the job with list_pipelines and get_pipeline_jobs first."+projectNote,
		schema.Object(project, job, schema.May("head", schema.Bool("Return the beginning of the log instead of the end")), schema.May("offset", schema.Int("Return the part that starts at this byte").Between(0, 1e15))),
		func(ctx context.Context, in args) (tool.Result, error) { return jobLog(ctx, g, in) })
	return all
}
