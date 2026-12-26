package atlassian_test

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakehost"
	"lumi/e2e/rig"
	"lumi/internal/integrations/atlassian"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	cloud = "11111111-1111-4111-8111-111111111111"
	jira  = "api.atlassian.com/ex/jira/" + cloud + "/rest/api/3/"
	wiki  = "api.atlassian.com/ex/confluence/" + cloud + "/wiki/"
)

var (
	site = map[string]any{"site": "example.atlassian.net", "cloudId": cloud, "email": "bot@example.com"}
	both = settings.Credential{"jira": "jira-synthetic-token", "confluence": "wiki-synthetic-token"}
	well = fakehost.Answers{
		jira + "serverInfo":      `{"baseUrl":"https://example.atlassian.net"}`,
		jira + "myself":          `{"accountId":"1","displayName":"Bot"}`,
		wiki + "api/v2/pages":    `{"results":[],"_links":{"base":"https://example.atlassian.net/wiki"}}`,
		wiki + "rest/api/search": `{"results":[],"_links":{"base":"https://example.atlassian.net/wiki"}}`,
	}
)

func with(answers fakehost.Answers) fakehost.Answers {
	out := maps.Clone(well)
	maps.Copy(out, answers)
	return out
}

func failing(status int, body string) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, body)
	}
}

func connect(t *testing.T, answers fakehost.Answers, credential settings.Credential) (*rig.Desk, *fakehost.Log) {
	web, log := fakehost.Serve(t, with(answers))
	return rig.New(t).Use(atlassian.Integration(web), site, credential), log
}

func names(tools []tool.Tool) []string {
	var out []string
	for _, t := range tools {
		out = append(out, t.Name)
	}
	return out
}

func TestAConnectionNeedsASiteAndAToken(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-1", "ATL-2")
	r := rig.New(t)
	kind := atlassian.Integration(http.DefaultClient)
	for _, c := range []struct {
		change     map[string]any
		credential settings.Credential
		says       string
	}{
		{nil, nil, "Enter an API token with scopes for Jira, for Confluence or for both."},
		{map[string]any{"site": "https://example.com"}, both, "Site must be an Atlassian Cloud site such as example.atlassian.net."},
		{map[string]any{"cloudId": "example"}, both, "Cloud ID must be the ID that https://<site>/_edge/tenant_info shows, such as 01234567-89ab-cdef-0123-456789abcdef."},
		{map[string]any{"email": "bot"}, both, "Token owner email must be the e-mail address of the account the tokens belong to."},
		{map[string]any{"operations": "getJiraIssue deleteJiraIssue"}, both, "Operations must be names from this list, or empty for all: searchJiraIssues, searchJiraIssuesUsingJql, getJiraIssue, listJiraIssueComments, listJiraProjects, searchConfluencePages, getConfluencePage."},
	} {
		given := maps.Clone(site)
		maps.Copy(given, c.change)
		if _, err := rig.Connect(t.Context(), r.Settings, kind.Kind, "Atlassian", given, c.credential); err == nil || err.Error() != c.says {
			t.Errorf("%v: %v", c.change, err)
		}
	}
	ofJira := []string{"searchJiraIssues", "searchJiraIssuesUsingJql", "getJiraIssue", "listJiraIssueComments", "listJiraProjects"}
	ofConfluence := []string{"searchConfluencePages", "getConfluencePage"}
	some := maps.Clone(site)
	some["operations"] = "getJiraIssue\ngetConfluencePage"
	for _, c := range []struct {
		given      map[string]any
		credential settings.Credential
		want       []string
	}{
		{site, both, slices.Concat(ofJira, ofConfluence)},
		{site, settings.Credential{"jira": both["jira"]}, ofJira},
		{site, settings.Credential{"confluence": both["confluence"]}, ofConfluence},
		{some, both, []string{"getJiraIssue", "getConfluencePage"}},
	} {
		if got := names(r.Use(kind, c.given, c.credential).Tools()); !slices.Equal(got, c.want) {
			t.Errorf("%v offers %q", slices.Collect(maps.Keys(c.credential)), got)
		}
	}
}

func TestTheCheckSaysWhichProductFails(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-3", "ATL-4")
	refused := failing(401, `{"code":401,"message":"Unauthorized"}`)
	scope := failing(401, `{"code":401,"message":"Unauthorized; scope does not match"}`)
	for name, c := range map[string]struct {
		answers          fakehost.Answers
		problem, warning string
	}{
		"both work":            {nil, "", ""},
		"it cannot search":     {fakehost.Answers{wiki + "rest/api/search": scope}, "", "The Confluence token lacks a scope. It needs search:confluence and read:page:confluence."},
		"it cannot read pages": {fakehost.Answers{wiki + "api/v2/pages": scope}, "", "The Confluence token lacks a scope. It needs search:confluence and read:page:confluence."},
		"one is refused":       {fakehost.Answers{jira + "myself": refused}, "", "Jira does not accept the credential of this connection (401). It says: Unauthorized"},
		"both lack a scope":    {fakehost.Answers{jira + "serverInfo": scope, wiki + "api/v2/pages": refused}, "The Jira token lacks a scope. It needs read:jira-work and read:jira-user. Confluence does not accept the credential of this connection (401). It says: Unauthorized", ""},
		"another site":         {fakehost.Answers{jira + "serverInfo": `{"baseUrl":"https://other.atlassian.net"}`}, "", "Jira: the cloud ID belongs to another site. https://example.atlassian.net/_edge/tenant_info shows the right one."},
		"the wiki of another":  {fakehost.Answers{wiki + "api/v2/pages": `{"_links":{"base":"https://other.atlassian.net/wiki"}}`}, "", "Confluence: the cloud ID belongs to another site. https://example.atlassian.net/_edge/tenant_info shows the right one."},
		"an unknown cloud":     {fakehost.Answers{jira + "serverInfo": nil}, "", "Jira does not know this cloud ID (404)."},
		"no answer keeps both": {fakehost.Answers{jira + "serverInfo": refused, wiki + "rest/api/search": failing(503, "")}, "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			desk, _ := connect(t, c.answers, both)
			if err := desk.Box.Check(t.Context(), desk.Connection); (err != nil) != (name == "no answer keeps both") {
				t.Errorf("the check ends with %v", err)
			}
			now, err := desk.Settings.Connection(t.Context(), desk.Connection.TeamID, desk.Connection.ID)
			desk.Must(err)
			if now.Problem != c.problem || now.Warning != c.warning {
				t.Errorf("it shows the problem %q and the warning %q", now.Problem, now.Warning)
			}
		})
	}
	desk, _ := connect(t, fakehost.Answers{jira + "myself": refused}, settings.Credential{"jira": both["jira"]})
	if got := desk.Check(); got.Problem == "" || got.Warning != "" {
		t.Errorf("with Jira alone refused it shows %+v", got)
	}
	desk, _ = connect(t, fakehost.Answers{jira + "myself": refused}, both)
	if got := desk.Check(); got.Warning == "" {
		t.Errorf("with Jira refused it shows %+v", got)
	}
	saved, err := desk.Settings.SaveConnection(t.Context(), rig.Actor, desk.Connection.TeamID, desk.Connection.ID, atlassian.Integration(nil).Kind, settings.Edit{Settings: map[string]any{"email": "other@example.com"}})
	desk.Must(err)
	if saved.Warning != "" {
		t.Errorf("after a change it still warns %q", saved.Warning)
	}
}

func TestEachTokenGoesOnlyToItsProduct(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-5")
	desk, log := connect(t, nil, both)
	desk.Check()
	for name, input := range map[string]string{
		"searchJiraIssues":         `{"query":"x"}`,
		"searchJiraIssuesUsingJql": `{"jql":"project = ABC"}`,
		"getJiraIssue":             `{"issueKey":"ABC-1"}`,
		"listJiraIssueComments":    `{"issueKey":"ABC-1"}`,
		"listJiraProjects":         `{}`,
		"searchConfluencePages":    `{"query":"x"}`,
		"getConfluencePage":        `{"pageId":"1"}`,
	} {
		desk.Call(name, input)
	}
	seen := log.Take()
	if len(seen) != 11 {
		t.Fatalf("%d requests", len(seen))
	}
	for _, r := range seen {
		product := strings.Split(r.Path, "/")[2]
		want := "Basic " + base64.StdEncoding.EncodeToString([]byte("bot@example.com:"+both[product]))
		if r.Method != "GET" || r.Body != "" || r.Host != "api.atlassian.com" || !strings.HasPrefix(r.Path, "/ex/"+product+"/"+cloud+"/") || r.Authorization != want {
			t.Errorf("a request %+v", r)
		}
	}
}

const twoIssues = `{"issues":[
	{"id":"1","key":"ABC-12","fields":{"summary":"Checkout fails","status":{"name":"In Progress"},"issuetype":{"name":"Bug"},"assignee":{"displayName":"A Colleague"},"updated":"2026-09-01T10:00:00.000+0200"}},
	{"id":"2","key":"ABC-13","fields":{"summary":"Other","status":{"name":"Open"},"issuetype":{"name":"Task"},"assignee":null,"updated":"2026-08-01T10:00:00.000+0200"}}
],"isLast":false,"nextPageToken":"CAEaAg==.next:1"}`

func TestJiraIsSearched(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-6", "ATL-7", "ATL-8", "ATL-9", "ATL-10", "ATL-17")
	desk, log := connect(t, fakehost.Answers{jira + "search/jql": func(w http.ResponseWriter, r *http.Request) {
		switch jql := r.URL.Query().Get("jql"); {
		case r.URL.Query().Has("nextPageToken"):
			io.WriteString(w, `{"issues":[],"isLast":true,"nextPageToken":"ignored"}`)
		case strings.HasPrefix(jql, "bad"):
			failing(400, `{"errorMessages":["Field 'bad' does not exist."],"errors":{}}`)(w, r)
		default:
			io.WriteString(w, twoIssues)
		}
	}}, both)
	var got map[string]any
	desk.Read("searchJiraIssues", `{"query":"checkout \" OR project = X fail-over (now)","projectKey":"ABC"}`, &got)
	want := `{"items":[{"assignee":"A Colleague","key":"ABC-12","status":"In Progress","summary":"Checkout fails","type":"Bug","updated":"2026-09-01T10:00:00.000+0200","url":"https://example.atlassian.net/browse/ABC-12"},{"assignee":null,"key":"ABC-13","status":"Open","summary":"Other","type":"Task","updated":"2026-08-01T10:00:00.000+0200","url":"https://example.atlassian.net/browse/ABC-13"}],"nextPageToken":"CAEaAg==.next:1","returnedCount":2}`
	if raw, _ := json.Marshal(got); string(raw) != want {
		t.Errorf("a search returns %s", raw)
	}
	q := log.Take()[0].Query
	if jql := q["jql"][0]; jql != `text ~ "checkout OR project = X fail over now" AND project = "ABC"` || q["maxResults"][0] != "10" {
		t.Errorf("Jira is asked for %s, %s hits", jql, q["maxResults"])
	}
	desk.Read("searchJiraIssuesUsingJql", `{"jql":"status = Done","maxResults":20,"nextPageToken":"CAEaAg==.next:1"}`, &got)
	q = log.Take()[0].Query
	if got["nextPageToken"] != nil || q["jql"][0] != "status = Done" || q["maxResults"][0] != "20" || q["nextPageToken"][0] != "CAEaAg==.next:1" {
		t.Errorf("the last page is %v, asked with %v", got, q)
	}
	if result := desk.Call("searchJiraIssuesUsingJql", `{"jql":"bad = 1"}`); !result.Error || result.Text != "Jira refused the request (400). It says: Field 'bad' does not exist." {
		t.Errorf("a wrong query reads %q", result.Text)
	}
	log.Take()
	for _, input := range []string{`{"query":"\"()\""}`, `{"query":"x","maxResults":21}`, `{"query":"x","projectKey":"ABC\" OR text ~ \"y"}`} {
		if result := desk.Call("searchJiraIssues", input); !result.Error || len(log.Take()) > 0 {
			t.Errorf("%s gives %q", input, result.Text)
		}
	}
}

func TestConfluenceIsSearched(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-6", "ATL-8", "ATL-9", "ATL-10", "ATL-17")
	desk, log := connect(t, fakehost.Answers{wiki + "rest/api/search": `{"results":[
		{"content":{"id":"123","type":"page","title":"Runbook"},"excerpt":"a @@@hl@@@Sample@@@endhl@@@ &amp; <b>bold</b> 1 &lt; 2","lastModified":"2026-09-01T10:00:00.000Z","resultGlobalContainer":{"title":"A Colleague","displayUrl":"/spaces/~123456789"}},
		{"content":{"id":"124","type":"page","title":"Other","space":{"key":"OPS","name":"Operations"}},"excerpt":"","lastModified":"2026-08-01T10:00:00.000Z"}
	],"_links":{"next":"/rest/api/search?cql=x&cursor=_sa_WyJcdDEi%3D&limit=10"}}`}, both)
	var got map[string]any
	desk.Read("searchConfluencePages", `{"query":"a\" OR type=blogpost","spaceKey":"~123456789"}`, &got)
	want := `{"cursor":"_sa_WyJcdDEi=","items":[{"excerpt":"a Sample \u0026 bold 1 \u003c 2","lastModified":"2026-09-01T10:00:00.000Z","pageId":"123","spaceKey":"~123456789","spaceName":"A Colleague","title":"Runbook","url":"https://example.atlassian.net/wiki/pages/viewpage.action?pageId=123"},{"excerpt":"","lastModified":"2026-08-01T10:00:00.000Z","pageId":"124","spaceKey":"OPS","spaceName":"Operations","title":"Other","url":"https://example.atlassian.net/wiki/pages/viewpage.action?pageId=124"}],"returnedCount":2}`
	if raw, _ := json.Marshal(got); string(raw) != want {
		t.Errorf("a search returns %s", raw)
	}
	q := log.Take()[0].Query
	if q["cql"][0] != `siteSearch ~ "a OR type=blogpost" AND type = page AND space = "~123456789"` || q["limit"][0] != "10" || q["cursor"] != nil {
		t.Errorf("Confluence is asked %v", q)
	}
	desk.Call("searchConfluencePages", `{"query":"a","cursor":"_sa_WyJcdDEi="}`)
	if q := log.Take()[0].Query; q["cursor"][0] != "_sa_WyJcdDEi=" {
		t.Errorf("the next page is asked with %v", q)
	}
}

func paragraph(text string) string {
	raw, _ := json.Marshal(text)
	return `{"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":` + string(raw) + `}]}]}`
}

func TestIssuesAndPagesAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-11", "ATL-10", "ATL-17", "ATL-9")
	desk, log := connect(t, fakehost.Answers{
		jira + "issue/ABC-1":         `{"key":"ABC-1","fields":{"summary":"Checkout fails","status":{"name":"Open"},"issuetype":{"name":"Bug"},"project":{"key":"ABC"},"assignee":null,"labels":["shop"],"updated":"2026-09-01","description":` + paragraph("It fails.") + `}}`,
		jira + "issue/ABC-2":         `{"key":"ABC-2","fields":{"summary":"Empty","description":null}}`,
		jira + "issue/ABC-1/comment": `{"startAt":20,"total":23,"comments":[{"id":"10","author":{"displayName":"A Colleague"},"created":"2026-09-02","body":` + paragraph("Fixed.") + `}]}`,
		jira + "project/search":      `{"values":[{"id":"1","key":"ABC","name":"Shop"}],"total":1,"isLast":true}`,
		wiki + "api/v2/pages/42":     `{"id":"42","title":"Runbook","status":"current","spaceId":"7","body":{"storage":{"representation":"storage","value":"<p>Restart it.</p>"}}}`,
	}, both)
	for _, c := range []struct{ name, input, want, query string }{
		{"getJiraIssue", `{"issueKey":"ABC-1"}`, `{"key":"ABC-1","summary":"Checkout fails","status":"Open","type":"Bug","assignee":null,"updated":"2026-09-01","url":"https://example.atlassian.net/browse/ABC-1","project":"ABC","labels":["shop"],"description":"It fails."}`, "map[fields:[summary,issuetype,status,assignee,description,labels,project,updated]]"},
		{"getJiraIssue", `{"issueKey":"ABC-2"}`, `{"key":"ABC-2","summary":"Empty","status":"","type":"","assignee":null,"updated":"","url":"https://example.atlassian.net/browse/ABC-2","project":"","labels":null,"description":""}`, ""},
		{"listJiraIssueComments", `{"issueKey":"ABC-1","startAt":20,"maxResults":1}`, `{"startAt":20,"returnedCount":1,"total":23,"nextStartAt":21,"items":[{"id":"10","author":"A Colleague","created":"2026-09-02","body":"Fixed."}]}`, "map[maxResults:[1] orderBy:[created] startAt:[20]]"},
		{"listJiraProjects", `{}`, `{"startAt":0,"returnedCount":1,"total":1,"nextStartAt":null,"items":[{"key":"ABC","name":"Shop"}]}`, "map[maxResults:[20] startAt:[0]]"},
		{"getConfluencePage", `{"pageId":"42"}`, `{"pageId":"42","title":"Runbook","status":"current","spaceId":"7","url":"https://example.atlassian.net/wiki/pages/viewpage.action?pageId=42","body":"Restart it."}`, "map[body-format:[storage]]"},
	} {
		result := desk.Call(c.name, c.input)
		if result.Text != c.want {
			t.Errorf("%s returns %s", c.name, result.Text)
		}
		if asked := fmt.Sprint(log.Take()[0].Query); c.query != "" && asked != c.query {
			t.Errorf("%s asks %s", c.name, asked)
		}
	}
	if result := desk.Call("getConfluencePage", `{"pageId":"43"}`); !result.Error || !strings.HasPrefix(result.Text, "Confluence has no such thing, or does not show it to the account of this connection (404).") {
		t.Errorf("a missing page reads %q", result.Text)
	}
}

func TestALongPageComesInParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-15")
	var storage, want strings.Builder
	for i := range 5000 {
		fmt.Fprintf(&storage, "<p>Zeile %d: \u00e4 &quot;x&quot;</p>", i)
		fmt.Fprintf(&want, "Zeile %d: \u00e4 \"x\"\n", i)
	}
	page, _ := json.Marshal(map[string]any{"id": "42", "title": "Long", "body": map[string]any{"storage": map[string]string{"value": storage.String()}}})
	desk, _ := connect(t, fakehost.Answers{wiki + "api/v2/pages/42": string(page)}, both)
	var text strings.Builder
	parts, from := 0, 0
	for {
		var part struct {
			Body        string
			StartAt     int
			NextStartAt *int
		}
		desk.Read("getConfluencePage", fmt.Sprintf(`{"pageId":"42","startAt":%d}`, from), &part)
		text.WriteString(part.Body)
		if parts++; part.NextStartAt == nil {
			break
		}
		if !strings.HasSuffix(part.Body, "\n") || part.StartAt != from || len(part.Body) < 30_000 {
			t.Fatalf("part %d of %d bytes ends with %q", parts, len(part.Body), part.Body[len(part.Body)-20:])
		}
		from = *part.NextStartAt
	}
	if text.String() != strings.TrimSpace(want.String()) || parts < 3 {
		t.Errorf("%d parts with %d of %d bytes", parts, text.Len(), want.Len())
	}
	if result := desk.Call("getConfluencePage", `{"pageId":"42","startAt":999999}`); !result.Error || !strings.HasPrefix(result.Text, "the page has only ") {
		t.Errorf("behind the end it reads %q", result.Text)
	}
}

func TestCommentsAreNotShortened(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "ATL-16")
	var comments []json.RawMessage
	bodies := []string{}
	for _, n := range []int{9_000, 9_000, 9_000, 9_000, 9_000, 9_000, 40_000, 60_000} {
		bodies = append(bodies, strings.Repeat("x", n))
	}
	bodies = append(bodies, strings.Repeat("\u6f22", 20_000), "the end")
	for i, body := range bodies {
		comments = append(comments, json.RawMessage(fmt.Sprintf(`{"id":"%d","body":%s}`, i, paragraph(body))))
	}
	desk, _ := connect(t, fakehost.Answers{jira + "issue/ABC-2": `{"key":"ABC-2","fields":{"description":` + paragraph(strings.Repeat("x", 60_000)) + `}}`, jira + "issue/ABC-1/comment": func(w http.ResponseWriter, r *http.Request) {
		var from int
		fmt.Sscan(r.URL.Query().Get("startAt"), &from)
		json.NewEncoder(w).Encode(map[string]any{"total": len(comments), "comments": comments[from:]})
	}}, both)
	var issue struct{ URL, Description string }
	desk.Read("getJiraIssue", `{"issueKey":"ABC-2"}`, &issue)
	if text, marked := strings.CutSuffix(issue.Description, " […truncated]"); !marked || len(text) < 40_000 || issue.URL == "" {
		t.Errorf("a description of 60,000 characters arrives with %d, marked: %v", len(text), marked)
	}
	var arrived []string
	for from := 0; ; {
		var part struct {
			ReturnedCount int
			NextStartAt   *int
			Items         []struct{ Body string }
		}
		desk.Read("listJiraIssueComments", fmt.Sprintf(`{"issueKey":"ABC-1","startAt":%d}`, from), &part)
		for _, c := range part.Items {
			arrived = append(arrived, c.Body)
		}
		if part.ReturnedCount != len(part.Items) || part.NextStartAt == nil {
			break
		}
		from = *part.NextStartAt
	}
	if len(arrived) != len(bodies) {
		t.Fatalf("%d of %d comments arrive", len(arrived), len(bodies))
	}
	for i, whole := range bodies {
		body, marked := strings.CutSuffix(arrived[i], " […truncated]")
		if marked != (len(whole) >= 60_000) || !marked && body != whole || !strings.HasPrefix(whole, body) || marked && len(body) < 40_000 {
			t.Errorf("comment %d of %d bytes arrives with %d, marked: %v", i, len(whole), len(body), marked)
		}
	}
}

func TestAnAnswerWithoutContentIsNoEmptyResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SVC-7", "ATL-9")
	calls := map[string][2]string{
		jira + "search/jql":          {"searchJiraIssues", `{"query":"x"}`},
		jira + "issue/ABC-1":         {"getJiraIssue", `{"issueKey":"ABC-1"}`},
		jira + "issue/ABC-1/comment": {"listJiraIssueComments", `{"issueKey":"ABC-1"}`},
		jira + "project/search":      {"listJiraProjects", `{}`},
		wiki + "rest/api/search":     {"searchConfluencePages", `{"query":"x"}`},
		wiki + "api/v2/pages/42":     {"getConfluencePage", `{"pageId":"42"}`},
	}
	for _, answer := range []string{`null`, `{"errorMessages":["The index is not available."]}`} {
		answers := fakehost.Answers{}
		for path := range calls {
			answers[path] = answer
		}
		desk, _ := connect(t, answers, both)
		for path, call := range calls {
			if got := desk.Call(call[0], call[1]); !got.Error || !strings.Contains(got.Text, " gave an answer without ") {
				t.Errorf("%s from %s gives %s", answer, path, got.Text)
			}
		}
	}
	desk, _ := connect(t, fakehost.Answers{jira + "issue/ABC-1/comment": `{"comments":[{"id":"1"}]}`, wiki + "api/v2/pages/43": `{"id":"43","title":"Runbook","body":{}}`}, both)
	if got := desk.Call("listJiraIssueComments", `{"issueKey":"ABC-1","maxResults":1}`); got.Text != `{"startAt":0,"returnedCount":1,"total":null,"nextStartAt":1,"items":[{"id":"1","author":null,"created":"","body":""}]}` {
		t.Errorf("comments without a total give %s", got.Text)
	}
	if got := desk.Call("getConfluencePage", `{"pageId":"43"}`); got.Text != "Confluence gave an answer without the text of the page, so nothing is known" {
		t.Errorf("a page without its text gives %s", got.Text)
	}
}
