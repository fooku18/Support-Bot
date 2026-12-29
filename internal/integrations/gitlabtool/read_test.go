package gitlabtool_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"lumi/e2e/fakegitlab"
	"lumi/internal/spec"
)

const (
	pipelineRow = `"sha":"8888888888888888888888888888888888888888","ref":"main","status":"failed","web_url":"https://gitlab.example.com/group/project/-/pipelines/71","created_at":"2026-11-01T08:00:00.000Z","updated_at":"2026-11-01T08:10:00.000Z","duration":595,"coverage":"81.5"`
	jobTimes    = `"web_url":"https://gitlab.example.com/group/project/-/jobs/711","created_at":"2026-11-01T08:00:00.000Z","started_at":"2026-11-01T08:00:05.000Z","finished_at":"2026-11-01T08:05:00.000Z","duration":295.25`
)

func fill(p *fakegitlab.Project) {
	author, reviewer := fakegitlab.Person(1, "author"), fakegitlab.Person(2, "reviewer")
	commit := fakegitlab.Commit(object{"id": fakegitlab.SHA(3), "title": "Fix it", "message": "Fix it\n\nBecause"})
	p.Issues = []object{fakegitlab.Issue(object{"iid": 4, "title": "Broken", "description": "Steps", "labels": []string{"bug"}, "author": author, "assignees": []object{reviewer}, "milestone": fakegitlab.Milestone(5, "v2"), "due_date": "2026-12-24"})}
	p.MergeRequests = []object{fakegitlab.MergeRequest(object{"iid": 7, "title": "Repair", "description": "Why", "reviewers": []object{reviewer}, "source_project_id": 90})}
	p.Commits = map[string][]object{"main": {commit}}
	p.Branches = []object{fakegitlab.Branch("main", commit)}
	p.Tags = []object{fakegitlab.Tag("v1.0", "2026-11-03T08:00:00Z", commit)}
	p.Pipelines = []object{fakegitlab.Pipeline(object{"id": 71, "status": "failed"})}
	p.Jobs = []object{fakegitlab.Job(object{"id": 711, "status": "failed", "failure_reason": "script_failure"})}
	p.Deployments = []object{fakegitlab.Deployment(object{"id": 41})}
	p.Logs = map[int]string{711: "all is well\n"}
	p.Files = map[string]map[string]string{"main": {"src/app.go": "package app\n", "README.md": "Read app\n"}}
	p.Under = map[string][]object{
		"issues/4/notes":             {fakegitlab.Note(1, "On the issue")},
		"merge_requests/7/notes":     {fakegitlab.Note(2, "On the change")},
		"merge_requests/7/diffs":     {fakegitlab.Diff(object{"new_path": "src/app.go", "diff": "@@ -1 +1 @@\n-a\n+b\n"})},
		"merge_requests/7/commits":   {commit},
		"merge_requests/7/pipelines": {{"id": 71, "sha": fakegitlab.SHA(8), "ref": "main", "status": "failed", "source": "push"}},
		"pipelines/71/jobs":          p.Jobs,
	}
}

func TestAnAnswerCanReadGitLab(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-5", "GLB-6")
	b := newBench(t)
	fill(b.project)
	const (
		author   = `{"id":1,"username":"author","name":"Person author"}`
		reviewer = `{"id":2,"username":"reviewer","name":"Person reviewer"}`
		sha      = `3333333333333333333333333333333333333333`
		tagged   = `{"id":"` + sha + `","short_id":"33333333","title":"Fix it","committed_date":"2026-11-01T08:00:00.000+00:00"}`
		commit   = `"id":"` + sha + `","short_id":"33333333","title":"Fix it","author_name":"Author"`
		atCommit = `"web_url":"https://gitlab.example.com/group/project/-/commit/` + sha + `"`
		issue    = `{"iid":4,"project_id":81,"title":"Broken","description":"Steps","state":"opened","labels":["bug"],"web_url":"https://gitlab.example.com/group/project/-/issues/4","created_at":"2026-11-01T08:00:00.000Z","updated_at":"2026-11-02T08:00:00.000Z","due_date":"2026-12-24","author":` + author + `,"assignees":[` + reviewer + `],"milestone":{"id":5,"title":"v2"},"user_notes_count":0}`
		change   = `{"iid":7,"project_id":81,"title":"Repair","description":"Why","state":"opened","draft":false,"source_branch":"feature","target_branch":"main","source_project_id":90,"target_project_id":81,"sha":"8888888888888888888888888888888888888888","web_url":"https://gitlab.example.com/group/project/-/merge_requests/7","created_at":"2026-11-01T08:00:00.000Z","updated_at":"2026-11-02T08:00:00.000Z","author":` + author + `,"reviewers":[` + reviewer + `],"detailed_merge_status":"mergeable","has_conflicts":false,"user_notes_count":0}`
		project  = `{"id":81,"path_with_namespace":"group/project","name":"group/project","default_branch":"main","web_url":"https://gitlab.example.com/group/project",%s"last_activity_at":"2026-12-01T08:00:00.000Z"}`
		note     = `"author":` + reviewer + `,"system":false,"created_at":"2026-11-02T08:00:00.000Z","updated_at":"2026-11-02T08:00:00.000Z"}`
		entry    = `{"id":"5937ac0a7beb003549fc5fd26fc247adbce4a52e","name":"src","type":"tree","path":"src","mode":"040000"}`
	)
	reads := []struct {
		name  string
		input object
		want  string
	}{
		{"get_project", object{}, fmt.Sprintf(project, `"visibility":"private",`)},
		{"list_projects", object{"project": nil}, `[` + fmt.Sprintf(project, "") + `]`},
		{"get_issue", object{"issue_iid": 4}, issue},
		{"list_issues", object{}, `[` + issue + `]`},
		{"get_issue_notes", object{"issue_iid": 4}, `[{"id":1,"noteable_iid":7,"body":"On the issue",` + note + `]`},
		{"search", object{"scope": "issues", "search": "broken"}, `[` + issue + `]`},
		{"search", object{"scope": "merge_requests", "search": "repair"}, `[` + change + `]`},
		{"search", object{"scope": "commits", "search": "because"}, `[{` + commit + `,"project_id":81,"created_at":"2026-11-01T08:00:00.000+00:00",` + atCommit + `}]`},
		{"search", object{"scope": "blobs", "search": "package"}, `[{"project_id":81,"path":"src/app.go","filename":"src/app.go","ref":"main","startline":1,"data":"package app\n"}]`},
		{"search", object{"project": nil, "scope": "projects", "search": "project"}, `[` + fmt.Sprintf(project, "") + `]`},
		{"list_branches", object{}, `[{"name":"main","default":true,"protected":true,"merged":false,"web_url":"https://gitlab.example.com/group/project/-/tree/main","commit":` + tagged + `}]`},
		{"list_tags", object{}, `[{"name":"v1.0","message":"Release v1.0","created_at":"2026-11-03T08:00:00Z","commit":` + tagged + `}]`},
		{"list_merge_requests", object{}, `[` + change + `]`},
		{"get_merge_request", object{"merge_request_iid": 7}, change},
		{"get_merge_request_diffs", object{"merge_request_iid": 7}, `[{"old_path":"src/app.go","new_path":"src/app.go","a_mode":"100644","b_mode":"100644","diff":"@@ -1 +1 @@\n-a\n+b\n","new_file":false,"renamed_file":false,"deleted_file":false}]`},
		{"get_merge_request_commits", object{"merge_request_iid": 7}, `[{` + commit + `,"message":"Fix it\n\nBecause","created_at":"2026-11-01T08:00:00.000+00:00","committed_date":"2026-11-01T08:00:00.000+00:00"}]`},
		{"get_merge_request_notes", object{"merge_request_iid": 7}, `[{"id":2,"noteable_iid":7,"body":"On the change",` + note + `]`},
		{"get_merge_request_pipelines", object{"merge_request_iid": 7}, `[{"id":71,"sha":"8888888888888888888888888888888888888888","ref":"main","status":"failed"}]`},
		{"list_pipelines", object{"status": "failed"}, `[{"id":71,` + pipelineRow + `}]`},
		{"get_pipeline", object{"pipeline_id": 71}, `{"id":71,` + pipelineRow + `}`},
		{"get_pipeline_jobs", object{"pipeline_id": 71}, `[{"id":711,"name":"test","stage":"test","status":"failed","failure_reason":"script_failure",` + jobTimes + `}]`},
		{"get_job", object{"job_id": 711}, `{"id":711,"name":"test","stage":"test","status":"failed","ref":"main","failure_reason":"script_failure",` + jobTimes + `}`},
		{"list_repository_tree", object{"ref": "main", "path": ""}, ""},
		{"list_repository_tree", object{"ref": "main"}, `[{"id":"79f7bbd25901e8334750839545a9bd021f0e4c83","name":"README.md","type":"blob","path":"README.md","mode":"100644"},` + entry + `]`},
		{"list_repository_tree", object{"ref": "main", "path": "src", "recursive": true}, `[{"id":"79f7bbd25901e8334750839545a9bd021f0e4c83","name":"app.go","type":"blob","path":"src/app.go","mode":"100644"}]`},
		{"get_repository_file", object{"ref": "main", "file_path": "src/app.go"}, `{"file_path":"src/app.go","file_name":"app.go","size":12,"ref":"main","blob_id":"79f7bbd25901e8334750839545a9bd021f0e4c83","commit_id":"d5a3ff139356ce33e37e73add446f16869741b50","last_commit_id":"570e7b2abdd848b95f2f578043fc23bd6f6fd24d","content":"package app\n","start_line":1,"total_lines":1}`},
		{"get_commit", object{"sha": "33333333"}, `{` + commit + `,"message":"Fix it\n\nBecause","author_email":"author@example.com","created_at":"2026-11-01T08:00:00.000+00:00","committed_date":"2026-11-01T08:00:00.000+00:00","parent_ids":["1111111111111111111111111111111111111111"],` + atCommit + `}`},
		{"list_commits", object{}, `[{` + commit + `,"committed_date":"2026-11-01T08:00:00.000+00:00",` + atCommit + `}]`},
		{"list_deployments", object{}, `[{"id":41,"iid":41,"ref":"main","sha":"8888888888888888888888888888888888888888","status":"success","created_at":"2026-11-01T08:00:00.000Z","updated_at":"2026-11-01T08:10:00.000Z","user":` + author + `,"environment":{"name":"prod"},"deployable":{"id":712,"status":"success","finished_at":"2026-11-01T08:09:00.000Z","web_url":"https://gitlab.example.com/group/project/-/jobs/712","pipeline":{"id":71}}}]`},
	}
	used := map[string]bool{"get_job_trace": true}
	for _, r := range reads {
		if r.want == "" {
			b.fails(r.name, in(r.input), "input.path must have between 1 and 1024 characters")
			continue
		}
		used[r.name] = true
		input := in(r.input)
		if input["project"] == nil {
			delete(input, "project")
		}
		data, warnings := b.read(r.name, input)
		b.same(r.name, data, r.want)
		if warnings != "" {
			t.Errorf("%s warns %q", r.name, warnings)
		}
	}
	b.contains("the log", b.call("get_job_trace", in(object{"job_id": 711})).Text, "bytes 0-12 of 12, truncated: false\n--- log ---\nall is well\n")
	if len(b.tools) != 24 {
		t.Errorf("there are %d tools", len(b.tools))
	}
	for _, one := range b.tools {
		if !used[one.Name] || one.Writes || one.Public || !strings.Contains(one.Description, "GitLab") {
			t.Errorf("%s: used %v, %+v", one.Name, used[one.Name], one.Spec)
		}
	}
	for _, c := range b.gitlab.Calls() {
		if c.Method != http.MethodGet {
			t.Errorf("%s %s", c.Method, c.Path)
		}
	}
}

func TestMergeRequestsAndIssuesOfAProjectAGroupOrTheHost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-7")
	b := newBench(t)
	ann, ben := fakegitlab.Person(3, "ann"), fakegitlab.Person(4, "ben")
	b.project.MergeRequests = []object{
		fakegitlab.MergeRequest(object{"iid": 1, "author": ann, "updated_at": "2026-11-01T08:00:00Z", "labels": []string{"bug", "ui"}, "source_branch": "one"}),
		fakegitlab.MergeRequest(object{"iid": 2, "author": ben, "updated_at": "2026-11-05T08:00:00Z", "assignees": []object{ann}, "draft": true, "labels": []string{"bug"}, "target_branch": "next"}),
		fakegitlab.MergeRequest(object{"iid": 3, "author": ann, "updated_at": "2026-11-03T08:00:00Z", "state": "closed", "reviewers": []object{ben}, "milestone": fakegitlab.Milestone(1, "v2")}),
	}
	b.project.Issues = []object{
		fakegitlab.Issue(object{"iid": 11, "author": ann, "created_at": "2026-11-01T08:00:00Z", "due_date": "2026-12-31"}),
		fakegitlab.Issue(object{"iid": 12, "author": ben, "created_at": "2026-11-05T08:00:00Z", "due_date": "2026-12-01", "assignees": []object{ann}}),
		fakegitlab.Issue(object{"iid": 13, "author": ben, "created_at": "2026-11-03T08:00:00Z", "state": "closed"}),
	}
	b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 82, "path_with_namespace": "group/sub/other"}, MergeRequests: []object{fakegitlab.MergeRequest(object{"iid": 21, "author": ben, "updated_at": "2026-11-04T08:00:00Z"})}, Issues: []object{fakegitlab.Issue(object{"iid": 31, "author": ann, "created_at": "2026-11-04T08:00:00Z"})}})
	b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 83, "path_with_namespace": "elsewhere/third"}, MergeRequests: []object{fakegitlab.MergeRequest(object{"iid": 22, "author": ann, "updated_at": "2026-11-06T08:00:00Z"})}, Issues: []object{fakegitlab.Issue(object{"iid": 32, "author": ann, "created_at": "2026-11-06T08:00:00Z"})}})
	for _, c := range []struct {
		tool  string
		input object
		want  string
	}{
		{"list_merge_requests", in(nil), "2 1"},
		{"list_merge_requests", in(object{"state": "all", "order_by": "created_at", "sort": "asc"}), "1 2 3"},
		{"list_merge_requests", in(object{"state": "closed"}), "3"},
		{"list_merge_requests", object{"group": "group"}, "2 21 1"},
		{"list_merge_requests", object{"author_username": "ann"}, "22 1"},
		{"list_merge_requests", object{"assignee_username": "ann"}, "2"},
		{"list_merge_requests", object{"reviewer_username": "ben", "state": "all"}, "3"},
		{"list_merge_requests", object{"labels": []string{"bug", "ui"}}, "1"},
		{"list_merge_requests", object{"milestone": "v2", "state": "all"}, "3"},
		{"list_merge_requests", in(object{"draft": true}), "2"},
		{"list_merge_requests", in(object{"draft": false}), "1"},
		{"list_merge_requests", in(object{"source_branch": "one"}), "1"},
		{"list_merge_requests", in(object{"target_branch": "next"}), "2"},
		{"list_merge_requests", in(object{"updated_after": "2026-11-02T00:00:00Z", "updated_before": "2026-11-06T00:00:00Z"}), "2"},
		{"list_issues", in(nil), "12 11"},
		{"list_issues", in(object{"state": "all", "order_by": "due_date", "sort": "asc"}), "13 12 11"},
		{"list_issues", object{"group": "group", "author_username": "ann"}, "31 11"},
		{"list_issues", object{"author_username": "ann"}, "32 31 11"},
		{"list_issues", in(object{"created_after": "2026-11-02T00:00:00+02:00"}), "12"},
	} {
		if c.want == "13 12 11" {
			b.project.Issues[2]["due_date"] = "2026-11-30"
		}
		if got := b.names("iid", c.tool, c.input); got != c.want {
			t.Errorf("%s %v lists %q, want %q", c.tool, c.input, got, c.want)
		}
	}
	b.fails("list_merge_requests", object{"target_branch": "main"}, "without project or group the list covers the whole instance and needs at least one of author_username, assignee_username, reviewer_username, search, labels or milestone")
	b.fails("list_issues", object{"search": " "}, "needs at least one of")
	b.fails("list_issues", object{"labels": []string{}}, "needs at least one of author_username, assignee_username, search, labels or milestone")
	b.fails("list_issues", in(object{"group": "group"}), "give either project or group, not both")
	b.fails("list_issues", object{"author_username": "@ann"}, "input.author_username does not match")
}

func TestWhatChangedInAWindow(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-8")
	b := newBench(t)
	b.project.MergeRequests = []object{
		fakegitlab.MergeRequest(object{"iid": 1, "state": "merged", "merged_at": "2026-11-01T08:00:00Z", "updated_at": "2026-11-09T08:00:00Z"}),
		fakegitlab.MergeRequest(object{"iid": 2, "state": "merged", "merged_at": "2026-11-05T08:00:00Z"}),
		fakegitlab.MergeRequest(object{"iid": 3, "updated_at": "2026-11-05T08:00:00Z"}),
	}
	at := func(n int, day string, paths ...string) object {
		return fakegitlab.Commit(object{"id": fakegitlab.SHA(n), "committed_date": day + "T08:00:00.000+00:00", "_paths": paths})
	}
	b.project.Commits = map[string][]object{"main": {at(5, "2026-11-05", "src"), at(4, "2026-11-04"), at(1, "2026-11-01", "src")}, "v1.0": {at(1, "2026-11-01", "src")}}
	b.project.Deployments = []object{
		fakegitlab.Deployment(object{"id": 1, "updated_at": "2026-11-01T08:00:00Z"}),
		fakegitlab.Deployment(object{"id": 2, "updated_at": "2026-11-05T08:00:00Z"}),
		fakegitlab.Deployment(object{"id": 3, "updated_at": "2026-11-04T08:00:00Z", "environment": object{"id": 2, "name": "test"}}),
	}
	b.project.Tags = []object{fakegitlab.Tag("v2.0", nil, at(5, "2026-11-05")), fakegitlab.Tag("beta-1", nil, at(4, "2026-11-04"))}
	from, to := "2026-11-03T00:00:00Z", "2026-11-08T00:00:00+01:00"
	for _, c := range []struct {
		key, tool string
		input     object
		want      string
	}{
		{"iid", "list_merge_requests", object{"merged_after": from, "merged_before": to}, "2"},
		{"iid", "list_merge_requests", object{"merged_before": to, "state": "all"}, "1 2"},
		{"short_id", "list_commits", object{"since": from, "until": to}, "55555555 44444444"},
		{"short_id", "list_commits", object{"path": "src"}, "55555555 11111111"},
		{"short_id", "list_commits", object{"ref": "v1.0"}, "11111111"},
		{"id", "list_deployments", object{"updated_after": from, "updated_before": to}, "2 3"},
		{"id", "list_deployments", object{"environment": "prod"}, "2 1"},
		{"name", "list_tags", object{}, "v2.0 beta-1"},
		{"name", "list_tags", object{"search": "^v"}, "v2.0"},
	} {
		if got := b.names(c.key, c.tool, in(c.input)); got != c.want {
			t.Errorf("%s %v lists %q, want %q", c.tool, c.input, got, c.want)
		}
	}
	calls := b.gitlab.Calls()
	if q := calls[len(calls)-1].Query; q.Get("order_by") != "updated" || q.Get("sort") != "desc" {
		t.Errorf("tags are asked for with %v", q)
	}
	b.fails("list_merge_requests", in(object{"merged_after": to, "merged_before": from}), "merged_after must not be later than merged_before")
	b.fails("list_merge_requests", in(object{"merged_after": from, "state": "opened"}), "need state merged or all")
	b.fails("list_commits", in(object{"since": to, "until": from}), "since must not be later than until")
	b.fails("list_deployments", in(object{"updated_after": to, "updated_before": from}), "updated_after must not be later than updated_before")
	b.fails("list_commits", in(object{"since": "2026-02-30T00:00:00Z"}), "since must be an RFC 3339 timestamp such as")
	b.fails("list_commits", in(object{"since": "yesterday"}), "input.since does not match")
}

func TestProjectsAreListedByActivity(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-9")
	b := newBench(t)
	for i := range 59 {
		b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 100 + i, "path_with_namespace": fmt.Sprintf("team-%d/shop", i%2), "last_activity_at": fmt.Sprintf("2026-10-%02dT08:%02d:00Z", 1+i/4, i)}})
	}
	b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 900, "path_with_namespace": "public/shop", "last_activity_at": "2026-12-20T08:00:00Z"}, NotMember: true})
	rows, warnings := b.rows("list_projects", object{})
	if len(rows) != 50 || rows[0]["path_with_namespace"] != "group/project" || rows[1]["id"] != 158.0 || rows[49]["id"] != 110.0 {
		t.Errorf("%d projects, first %v", len(rows), rows[:2])
	}
	b.contains("the warning", warnings, "read page 2")
	if rows, _ = b.rows("list_projects", object{"page": 2}); len(rows) != 10 {
		t.Errorf("the second page has %d projects", len(rows))
	}
	rows, _ = b.rows("list_projects", object{"search": "team-1"})
	if len(rows) != 20 || rows[0]["path_with_namespace"] != "team-1/shop" {
		t.Errorf("a search by group finds %d projects", len(rows))
	}
	if got := b.names("id", "search", object{"scope": "projects", "search": "public"}); got != "900" {
		t.Errorf("the search over the host finds %q", got)
	}
}

var goOn = regexp.MustCompile(`page (\d+)(?: and per_page (\d+))?(?: \(its first \d+ rows repeat\))? before treating the list as complete`)

func TestEveryRowCanBeReached(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-14", "GLB-21")
	b := newBench(t)
	var all []object
	for i := range 45 {
		all = append(all, fakegitlab.Note(i+1, fmt.Sprintf("%d %s", i, strings.Repeat("x", 100+i*211%6000))))
	}
	b.project.Under = map[string][]object{"merge_requests/7/notes": all, "merge_requests/8/notes": all[:20], "merge_requests/9/notes": {}}
	for _, size := range []int{0, 1, 7, 30, 100} {
		input, seen, calls := in(object{"merge_request_iid": 7}), map[any]bool{}, 0
		if size > 0 {
			input["per_page"] = size
		}
		for more := true; more && calls < 60; calls++ {
			rows, warnings := b.rows("get_merge_request_notes", input)
			for _, row := range rows {
				seen[row["id"]] = true
			}
			m := goOn.FindStringSubmatch(warnings)
			if more = m != nil; more {
				input["page"] = json.Number(m[1])
				if m[2] != "" {
					input["per_page"] = json.Number(m[2])
				}
			}
		}
		if len(seen) != 45 {
			t.Errorf("with per_page %d the model reaches %d of 45 rows in %d calls", size, len(seen), calls)
		}
	}
	if _, warnings := b.rows("get_merge_request_notes", in(object{"merge_request_iid": 8, "per_page": 20})); strings.Contains(warnings, "more rows may follow") {
		t.Errorf("the last page is full and warns %q", warnings)
	}
	rows, warnings := b.rows("get_merge_request_notes", in(object{"merge_request_iid": 9}))
	if len(rows) != 0 || warnings != "" {
		t.Errorf("without notes: %v, %q", rows, warnings)
	}
	b.fails("get_merge_request_notes", in(object{"merge_request_iid": 7, "per_page": 101}), "input.per_page must have between 1 and 100")
	b.fails("list_deployments", in(object{"per_page": 21}), "input.per_page must have between 1 and 20")
	b.answers(always(200, `[{"name":"a"},{"name":"b"}]`))
	if _, warnings := b.rows("list_branches", in(object{"per_page": 2})); !strings.Contains(warnings, "read page 2") {
		t.Errorf("a full page without a header about the next one warns %q", warnings)
	}
}
