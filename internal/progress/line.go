package progress

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

const thinking = "Thinking…"

var silent = map[string]bool{"ask_user": true, "propose_plan": true, "offer_change": true, "update_steps": true, "confirm_review": true}

var known = map[string]string{
	"exec":                     "Running a command in the sandbox…",
	"verify":                   "Running checks in the sandbox…",
	"ci_job":                   "Checking CI jobs in the sandbox…",
	"acceptance":               "Running the acceptance case in the sandbox…",
	"route_to_coding":          "Handing the request to the planning model…",
	"start_process":            "Starting a process in the sandbox…",
	"process_logs":             "Checking a process in the sandbox…",
	"stop_process":             "Stopping a process in the sandbox…",
	"wait_for_port":            "Waiting for a server in the sandbox…",
	"compose_up":               "Starting a Compose stack in the sandbox…",
	"compose_down":             "Stopping a Compose stack in the sandbox…",
	"screenshot":               "Taking a screenshot…",
	"record_video":             "Recording a video…",
	"provide_git_dependency":   "Providing a repository to the sandbox…",
	"publish":                  "Publishing the merge request…",
	"write_file":               "Editing files…",
	"edit_file":                "Editing files…",
	"mkdir":                    "Editing files…",
	"delete":                   "Editing files…",
	"read_file":                "Reading the code…",
	"list_files":               "Reading the code…",
	"file_stat":                "Reading the code…",
	"grep":                     "Searching the code…",
	"find_references":          "Searching the code…",
	"comment_on_merge_request": "Posting review comments…",
	"search":                   "Searching GitLab…",
	"slack_search_messages":    "Searching Slack…",
	"web_search":               "Searching the web…",
	"web_fetch":                "Reading a web page…",
}

var (
	pipelines = regexp.MustCompile(`pipeline|_job`)
	gitlab    = regexp.MustCompile(`repository|commit|branch|project|deployment`)
	jiraKey   = regexp.MustCompile(`^[A-Z][A-Z0-9]{0,19}-\d{1,9}$`)
)

func activity(tool string, input json.RawMessage) string {
	if silent[tool] {
		return ""
	}
	name := strings.TrimPrefix(tool, "mastra_workspace_")
	if line, ok := known[name]; ok {
		return line
	}
	var in struct {
		MergeRequest json.RawMessage `json:"merge_request_iid"`
		Issue        json.RawMessage `json:"issue_iid"`
		Key          json.RawMessage `json:"issueKey"`
	}
	json.Unmarshal(input, &in)
	lower := strings.ToLower(name)
	switch {
	case strings.Contains(name, "merge_request"):
		if n := number(in.MergeRequest); n > 0 {
			return fmt.Sprintf("Reading merge request !%d…", n)
		}
		return "Looking at merge requests…"
	case pipelines.MatchString(name):
		return "Checking GitLab pipelines…"
	case strings.Contains(name, "issue") && !strings.Contains(lower, "jira"):
		if n := number(in.Issue); n > 0 {
			return fmt.Sprintf("Reading GitLab issue #%d…", n)
		}
		return "Looking at GitLab issues…"
	case gitlab.MatchString(name):
		return "Searching GitLab…"
	case strings.Contains(lower, "jira"):
		var key string
		if json.Unmarshal(in.Key, &key) == nil && jiraKey.MatchString(key) {
			return "Reading " + key + "…"
		}
		return "Searching Jira…"
	case strings.Contains(lower, "confluence"):
		return "Reading Confluence…"
	case strings.HasPrefix(name, "datadog_"):
		return "Checking Datadog…"
	case strings.HasPrefix(name, "cloudflare_"):
		return "Checking Cloudflare…"
	case strings.HasPrefix(name, "slack_"):
		return "Reading Slack…"
	}
	return "Working…"
}

func number(raw json.RawMessage) int {
	var n int
	json.Unmarshal(raw, &n)
	return n
}
