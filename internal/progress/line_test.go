package progress

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"lumi/internal/spec"
)

func TestWhatALineSays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-4", "SLK-9")
	for _, c := range []struct{ tool, input, want string }{
		{"get_merge_request", `{"merge_request_iid":123}`, "Reading merge request !123…"},
		{"get_merge_request_diffs", `{"merge_request_iid":"<!here>"}`, "Looking at merge requests…"},
		{"list_pipelines", `{}`, "Checking GitLab pipelines…"},
		{"get_job_trace", `{}`, "Checking GitLab pipelines…"},
		{"get_issue", `{"issue_iid":7}`, "Reading GitLab issue #7…"},
		{"get_issue", `{"issue_iid":-7}`, "Looking at GitLab issues…"},
		{"get_repository_file", `{}`, "Searching GitLab…"},
		{"clone_repository", `{}`, "Searching GitLab…"},
		{"search", `{}`, "Searching GitLab…"},
		{"getJiraIssue", `{"issueKey":"SHOP-42"}`, "Reading SHOP-42…"},
		{"getJiraIssue", `{"issueKey":"SHOP-42 <@U1>"}`, "Searching Jira…"},
		{"searchJiraIssuesUsingJql", `{}`, "Searching Jira…"},
		{"getConfluencePage", `{}`, "Reading Confluence…"},
		{"datadog_call", `{}`, "Checking Datadog…"},
		{"cloudflare_graphql", `{}`, "Checking Cloudflare…"},
		{"slack_search_messages", `{}`, "Searching Slack…"},
		{"slack_read_message", `{}`, "Reading Slack…"},
		{"web_search", `{}`, "Searching the web…"},
		{"web_fetch", `{"url":"https://example.com"}`, "Reading a web page…"},
		{"exec", `{}`, "Running a command in the sandbox…"},
		{"mastra_workspace_read_file", `{}`, "Reading the code…"},
		{"comment_on_merge_request", `{"merge_request_iid":1}`, "Posting review comments…"},
		{"something_new", `not json`, "Working…"},
		{"ask_user", `{}`, ""},
		{"update_steps", `{}`, ""},
	} {
		if got := activity(c.tool, json.RawMessage(c.input)); got != c.want {
			t.Errorf("%s %s says %q, want %q", c.tool, c.input, got, c.want)
		}
	}
}

func TestAChecklistQuotesTitlesSafely(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-9")
	steps, ok := clean([]Step{
		{"Check <!here> <https://example.com|spoof> *bold*\n_now_", "in_progress"},
		{"First", "done"}, {"Second", "failed"}, {"Third", "skipped"},
		{strings.Repeat("&", 80), "pending"}, {strings.Repeat("&", 80), "pending"}, {strings.Repeat("&", 80), "pending"}, {strings.Repeat("&", 80), "pending"},
	})
	if !ok {
		t.Fatal("refused")
	}
	text, blocks := content(thinking, steps)
	if text != "Working (1/8 steps)…" {
		t.Fatalf("the notification says %q", text)
	}
	raw, err := json.Marshal(blocks)
	if err != nil {
		t.Fatal(err)
	}
	var shown []struct {
		Text     struct{ Text string }
		Elements []struct {
			Text     string
			Verbatim bool
		}
	}
	if err := json.Unmarshal(raw, &shown); err != nil {
		t.Fatal(err)
	}
	if shown[0].Elements[0].Text != "*Working* · 1/8 done" || shown[2].Elements[0].Text != "_Thinking…_" || !shown[2].Elements[0].Verbatim {
		t.Fatalf("%s", raw)
	}
	rows := strings.Split(shown[1].Text.Text, "\n")
	for i, want := range []string{"▸ *Check &lt;!here&gt; &lt;https://example.com|spoof&gt; bold now*", "✓ First", "✕ Second", "– Third"} {
		if rows[i] != want {
			t.Errorf("row %d is %q, want %q", i, rows[i], want)
		}
	}
	if len(rows) != 8 || !strings.HasPrefix(rows[7], "○ &amp;&amp;") || !strings.HasSuffix(rows[7], "&amp;…") || utf8.RuneCountInString(shown[1].Text.Text) > 3000 {
		t.Fatalf("%d rows with %d characters, the last is %q", len(rows), utf8.RuneCountInString(shown[1].Text.Text), rows[len(rows)-1])
	}
}
