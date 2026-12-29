package gitlabtool_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakegitlab"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestAConnectionNeedsABareHost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-1")
	b := newBench(t)
	for _, host := range []string{"https://gitlab.example.com", "gitlab.example.com:8443", "gitlab.example.com/api", "user@gitlab.example.com", "gitlab", "gitlab.example.com?x", "-a.example.com"} {
		_, err := rig.Connect(t.Context(), b.Settings, b.kind.Kind, "Other", map[string]any{"host": host}, good)
		if err == nil || !strings.Contains(err.Error(), "Host must be a bare hostname served on port 443, such as gitlab.example.com") {
			t.Errorf("%s: %v", host, err)
		}
	}
	if _, err := rig.Connect(t.Context(), b.Settings, b.kind.Kind, "Other", map[string]any{"host": "GitLab.Example.com"}, nil); err == nil || !strings.Contains(err.Error(), "Access token is missing") {
		t.Errorf("without a token: %v", err)
	}
	c, err := rig.Connect(t.Context(), b.Settings, b.kind.Kind, "Other", map[string]any{"host": " GitLab.Example.com "}, good)
	b.Must(err)
	b.same("settings", c.Settings, `{"host":"gitlab.example.com"}`)
}

func TestAnotherHostNeedsTheTokenAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-24")
	b := newBench(t)
	save := func(host string, credential settings.Credential) (settings.Connection, error) {
		return b.Settings.SaveConnection(t.Context(), rig.Actor, b.connection.TeamID, b.connection.ID, b.kind.Kind, settings.Edit{Settings: map[string]any{"host": host}, Credential: credential})
	}
	for _, credential := range []settings.Credential{nil, {"token": " "}} {
		if _, err := save("elsewhere.example.com", credential); err == nil || !strings.Contains(err.Error(), "Enter Access token again: Host changed") {
			t.Errorf("the host changed with the stored token: %v", err)
		}
	}
	c, err := b.Settings.Connection(t.Context(), b.connection.TeamID, b.connection.ID)
	b.Must(err)
	b.same("settings", c.Settings, `{"host":"`+fakegitlab.Host+`"}`)
	_, err = save(strings.ToUpper(fakegitlab.Host), nil)
	b.Must(err)
	c, err = save("elsewhere.example.com", settings.Credential{"token": "synthetic-new-token"})
	b.Must(err)
	credential, err := b.Settings.Open(c)
	b.Must(err)
	if credential["token"] != "synthetic-new-token" {
		t.Error("the new host has another token than the entered one")
	}
}

func TestTheConnectionIsChecked(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-2")
	b := newBench(t)
	box := &tool.Toolbox{Settings: b.Settings, Kinds: []tool.Integration{b.kind}, Log: b.Log}
	problem := func() string {
		c, err := b.Settings.Connection(t.Context(), b.connection.TeamID, b.connection.ID)
		b.Must(err)
		return c.Problem
	}
	refused := func(want string) {
		t.Helper()
		b.Must(box.Check(t.Context(), b.connection))
		if got := problem(); got != want {
			t.Errorf("it shows %q, want %q", got, want)
		}
	}
	refused("")
	b.gitlab.SetToken("another-token", "read_api")
	refused("GitLab rejected the token (wrong, expired or revoked). Enter a new one.")
	b.gitlab.SetToken(fakegitlab.Token, "read_user", "read_repository")
	refused("The token lacks the scope read_api. Enter one that has it.")
	b.gitlab.SetToken(fakegitlab.Token, "read_api")
	refused("")
	b.answers(always(403, `{"message":"403 Forbidden - Your account has been blocked."}`))
	refused("GitLab refused the token (blocked user or no access to the API).")
	for _, outage := range []fakegitlab.Fault{always(502, "<html>"), {Status: 429, Header: map[string]string{"Retry-After": "60"}, Body: "Retry later"}} {
		b.answers(outage)
		if err := box.Check(t.Context(), b.connection); err == nil || problem() != "GitLab refused the token (blocked user or no access to the API)." {
			t.Errorf("after an outage: %v, it shows %q", err, problem())
		}
	}
	b.answers(always(200, "<html>Welcome</html>"))
	refused("gitlab.example.com did not answer the way GitLab's API does. Check the host.")
	b.answers(always(404, "<html>nothing here</html>"))
	refused("The host does not answer like GitLab (HTTP 404). Check its name.")
	b.answers(fakegitlab.Fault{Status: 302, Header: map[string]string{"Location": "https://login.example.com/"}})
	refused("The host does not answer like GitLab (HTTP 302). Check its name.")
	b.gitlab.SetFault(nil)
	refused("")
}

func TestTheTokenStaysAtItsHost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-1")
	b := newBench(t)
	b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 82, "path_with_namespace": "group/new"}, FormerPath: "group/old", Branches: []object{fakegitlab.Branch("main", nil)}})
	if got := b.names("name", "list_branches", object{"project": "group/old"}); got != "main" {
		t.Errorf("the renamed project has the branches %q", got)
	}
	const refused = "GitLab sent a redirect to another address, which is not followed"
	for to, requests := range map[string]int{
		"https://evil.example.com/api/v4/projects/1":           1,
		"http://gitlab.example.com/api/v4/projects/1":          1,
		"https://gitlab.example.com:8443/api/v4/projects/1":    1,
		"https://gitlab.example.com/users/sign_in":             1,
		"https://someone@gitlab.example.com/api/v4/projects/1": 1,
		"//evil.example.com/api/v4/projects/1":                 1,
		"/api/v4/projects/1":                                   4,
	} {
		before := len(b.gitlab.Calls())
		b.answers(fakegitlab.Fault{Status: 302, Header: map[string]string{"Location": to}})
		b.fails("get_project", in(nil), refused)
		if n := len(b.gitlab.Calls()) - before; n != requests {
			t.Errorf("a redirect to %s led to %d requests, want %d", to, n, requests)
		}
	}
	for _, c := range b.gitlab.Calls() {
		if c.Host != fakegitlab.Host || c.Token != fakegitlab.Token || !strings.HasPrefix(c.Path, "/api/v4/") || strings.Contains(c.Query.Encode(), fakegitlab.Token) {
			t.Errorf("a request went to %s%s", c.Host, c.Path)
		}
	}
}

func TestWhatTheModelPassesIsOneValue(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-4")
	b := newBench(t)
	odd, branch := "docs/ü b+c/100%2F #1?ref=x&y.md", "feature/ü #1&ref=main"
	b.project.Files = map[string]map[string]string{branch: {odd: "found", "a/../b": "never"}}
	b.project.Issues = []object{fakegitlab.Issue(object{"iid": 1, "title": "a&scope=blobs 50%"})}
	data, _ := b.read("get_repository_file", in(object{"file_path": odd, "ref": branch}))
	if got := data.(object); got["content"] != "found" || got["file_path"] != odd || got["ref"] != branch {
		t.Errorf("read %v", got)
	}
	if got := b.names("iid", "search", in(object{"scope": "issues", "search": "A&SCOPE=blobs 50%"})); got != "1" {
		t.Errorf("found the issues %q", got)
	}
	before := len(b.gitlab.Calls())
	for _, path := range []string{"..", "."} {
		b.fails("get_repository_file", in(object{"file_path": path, "ref": "main"}), "cannot name anything in GitLab")
	}
	for project, words := range map[string]string{
		"https://gitlab.example.com/group/project": "plain group/name path or a numeric project ID (no URL",
		"group%2Fproject":                          "plain group/name path",
		"group/../project":                         "plain group/name path",
		"../user":                                  "plain group/name path",
		"group/project?x=1":                        "plain group/name path",
		"project":                                  "must include its group",
	} {
		b.fails("get_project", object{"project": project}, words)
	}
	b.fails("list_issues", object{"group": "group/..//x"}, "group must be a plain group/subgroup path")
	if n := len(b.gitlab.Calls()); n != before {
		t.Errorf("%d requests were made for inputs that name nothing", n-before)
	}
}

func TestFailuresAreToldApart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-17")
	b := newBench(t)
	for _, c := range []struct {
		status int
		body   string
		words  string
	}{
		{401, `{"error":"invalid_token","error_description":"Token was revoked."}`, "GitLab refuses the access token (wrong, expired or revoked). An administrator has to enter a new one"},
		{403, `{"error":"insufficient_scope","error_description":"More privileges","scope":"api read_api"}`, "the access token lacks the scope read_api"},
		{403, `{"message":"403 Forbidden - Issues are disabled"}`, "GitLab refused the request (forbidden for this token): 403 Forbidden - Issues are disabled"},
		{400, `{"message":{"ref":["is invalid"]}}`, "GitLab rejected the request (HTTP 400): ref: is invalid"},
		{400, `{"error":"state does not have a valid value"}`, "state does not have a valid value"},
		{502, "<html>Whoops, GitLab is taking too much time to respond</html>", "GitLab has a problem of its own (HTTP 502); try again later"},
	} {
		b.answers(always(c.status, c.body))
		b.fails("get_project", in(nil), c.words)
	}
	b.gitlab.SetFault(nil)
	b.fails("search", object{"scope": "blobs", "search": "x"}, "Scope supported only with advanced search", "search inside one with project")
}

func TestARateLimitIsWaitedFor(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-3", "SVC-5")
	b := newBench(t)
	limited := func(times int, after string) {
		b.gitlab.SetFault(func(fakegitlab.Call) *fakegitlab.Fault {
			if times--; times < 0 {
				return nil
			}
			return &fakegitlab.Fault{Status: http.StatusTooManyRequests, Header: map[string]string{"Retry-After": after, "Content-Type": "text/plain"}, Body: "Retry later\n"}
		})
	}
	limited(1, "1")
	start := time.Now()
	b.read("get_project", in(nil))
	if took := time.Since(start); took < time.Second {
		t.Errorf("it waited %s for a limit of one second", took)
	}
	limited(3, "0")
	b.fails("get_project", in(nil), "GitLab's rate limit is reached")
	before := len(b.gitlab.Calls())
	limited(1, "21")
	b.fails("get_project", in(nil), "GitLab's rate limit is reached; it answers again in 21s")
	limited(1, "99999999999")
	b.fails("get_project", in(nil), "GitLab's rate limit is reached; it answers again in 24h0m0s")
	if n := len(b.gitlab.Calls()) - before; n != 2 {
		t.Errorf("%d requests for two limits that are too long to wait for", n)
	}
}

func TestADamagedAnswerIsAFailure(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-11", "SVC-6", "SVC-7")
	b := newBench(t)
	broken := map[string]string{"Content-Length": "5000"}
	for _, c := range []struct {
		fault fakegitlab.Fault
		words string
	}{
		{fakegitlab.Fault{Status: 200, Header: broken, Body: `[{"iid":1},`}, "closed the connection before its answer was complete"},
		{fakegitlab.Fault{Status: 200, Header: broken, Body: `[]`}, "closed the connection before its answer was complete"},
		{always(200, "<html>Sign in</html>"), "did not answer the way GitLab's API does"},
		{always(200, `{"message":"maintenance"}`), "did not answer the way GitLab's API does"},
		{always(200, "null"), "did not answer the way GitLab's API does"},
		{always(204, ""), "did not answer the way GitLab's API does"},
		{always(202, "[]"), "did not answer the way GitLab's API does"},
		{always(200, ""), "did not answer the way GitLab's API does"},
		{always(200, "["+strings.Repeat(" ", 16<<20)+"]"), "larger than 16 MB"},
	} {
		b.answers(c.fault)
		b.fails("list_issues", in(nil), c.words)
	}
	for tool, input := range map[string]object{
		"get_project": {}, "get_issue": {"issue_iid": 4}, "get_merge_request": {"merge_request_iid": 7}, "get_pipeline": {"pipeline_id": 71}, "get_job": {"job_id": 711}, "get_commit": {"sha": "3333"},
		"get_repository_file": {"file_path": "a.go", "ref": "main"},
	} {
		b.answers(always(200, `{"message":"GitLab is in maintenance mode"}`))
		b.fails(tool, in(input), "did not answer the way GitLab's API does")
	}
	for _, tool := range []string{"list_issues", "list_merge_requests", "list_branches", "list_tags", "list_commits", "list_pipelines", "list_deployments"} {
		for _, body := range []string{`[{"error":"timeout"}]`, `[null]`} {
			b.answers(always(200, body))
			b.fails(tool, in(nil), "did not answer the way GitLab's API does")
		}
	}
	b.answers(always(200, `{"file_path":"a.go","file_name":"a.go","size":12}`))
	b.fails("get_repository_file", in(object{"file_path": "a.go", "ref": "main"}), "did not answer the way GitLab's API does")
	b.answers(fakegitlab.Fault{Status: 200, Header: map[string]string{"Content-Type": "text/html; charset=utf-8"}, Body: "<html>Sign in</html>\n"})
	b.fails("get_job_trace", in(object{"job_id": 1}), "did not answer the way GitLab's API does")
	b.fails("get_job_trace", in(object{"job_id": 1, "head": true}), "did not answer the way GitLab's API does")
	broken["Content-Type"] = "text/plain"
	b.answers(fakegitlab.Fault{Status: 200, Header: broken, Body: "first line\nsecond"})
	b.fails("get_job_trace", in(object{"job_id": 1}), "closed the connection before its answer was complete")
	b.fails("get_job_trace", in(object{"job_id": 1, "head": true}), "closed the connection before its answer was complete")
}

func TestNotFoundNamesWhatMayBeMeant(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-16")
	b := newBench(t)
	for i, path := range []string{"other/tools/shop", "top/group/shop", "group/shop-extras", "a/shop", "b/shop", "c/shop", "d/shop"} {
		b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 100 + i, "path_with_namespace": path, "last_activity_at": "2026-12-0" + string(rune('9'-i)) + "T08:00:00Z"}})
	}
	b.gitlab.Add(&fakegitlab.Project{Data: object{"id": 99, "path_with_namespace": "secret/plans"}, Hidden: true})
	b.fails("list_branches", object{"project": "group/shop"},
		"GitLab project was not found (or is not visible to this token)",
		`Projects named "shop" this token can reach: top/group/shop, other/tools/shop, a/shop, b/shop, c/shop, …. Use the full path, starting at the top-level group`)
	b.fails("get_project", object{"project": "secret/plans"}, "not visible to this token", `No project named "plans" is visible to this token; list_projects shows the reachable ones`)
	b.fails("get_merge_request", in(object{"merge_request_iid": 5}), "GitLab resource was not found (or is not visible to this token): 404 Not found")
	b.project.Files = map[string]map[string]string{"main": {"a.md": "a"}}
	b.fails("get_repository_file", in(object{"file_path": "b.md", "ref": "main"}), "404 File Not Found")
	before := len(b.gitlab.Calls())
	b.fails("get_project", object{"project": "4711"}, "GitLab project was not found")
	if n := len(b.gitlab.Calls()) - before; n != 1 {
		t.Errorf("%d requests for an unknown ID", n)
	}
}
