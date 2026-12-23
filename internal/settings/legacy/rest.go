package legacy

import (
	"context"
	"slices"
	"strings"
)

var taken = []string{
	"installations", "workspace_cross_posts", "channels", "channel_reply_settings", "channel_new_threads", "channel_memory", "channel_memory_state",
	"model_assignments", "planning_model_assignments", "coding_model_assignments", "effort_assignments", "prompt_assignments",
	"tool_instances", "channel_tools", "channel_webhooks", "channel_schedules", "admin_users", "api_tokens", "feedback_reports",
	"provider_requests", "agent_step_estimates", "audit", "schema_migrations",
}

const (
	notYet    = "the import does not take them over yet; enter again on the settings pages what you want to keep"
	noBudget  = "the import does not take them over yet, so nothing limits the cost until somebody sets them again on the settings pages"
	again     = "everybody signs in once more"
	reopen    = "whoever has one open in Slack asks for it again"
	commanded = "they belong to commands that were handled; what those changed comes over"
)

var staying = []struct{ table, one, many, why string }{
	{"skills", "skill", "skills", notYet},
	{"channel_skills", "skill chosen for a channel", "skills chosen for channels", notYet},
	{"workspace_budgets", "monthly budget of a workspace", "monthly budgets of workspaces", noBudget},
	{"channel_budgets", "monthly budget of a channel", "monthly budgets of channels", noBudget},
	{"mcp_settings", "switch for remote MCP servers", "switches for remote MCP servers", notYet},
	{"mcp_servers", "remote MCP server", "remote MCP servers", notYet},
	{"mcp_server_credentials", "sign-in to a remote MCP server", "sign-ins to remote MCP servers", notYet},
	{"mcp_reviewed_inventory", "reviewed list of tools of a remote MCP server", "reviewed lists of tools of remote MCP servers", notYet},
	{"mcp_server_status", "result of a check of a remote MCP server", "results of checks of remote MCP servers", notYet},
	{"channel_mcp_servers", "remote MCP server of a channel", "remote MCP servers of channels", notYet},
	{"workspace_mcp_limits", "daily limit of a remote MCP server in a workspace", "daily limits of remote MCP servers in workspaces", notYet},
	{"channel_mcp_limits", "daily limit of a remote MCP server in a channel", "daily limits of remote MCP servers in channels", notYet},
	{"mcp_usage", "count of the calls of a remote MCP server", "counts of the calls of remote MCP servers", notYet},
	{"answer_feedback", "vote on an answer", "votes on answers", "each belongs to an answer of the TypeScript version, and those do not come over"},
	{"channel_webhook_deliveries", "webhook delivery that waits", "webhook deliveries that wait", "the TypeScript version has to work them off before it stops"},
	{"tool_instance_status", "result of a check of a connection", "results of checks of connections", "the server checks every connection when it starts"},
	{"sessions", "session", "sessions", again},
	{"login_failures", "failed sign-in that still counts", "failed sign-ins that still count", again},
	{"oauth_states", "installation link that was not used", "installation links that were not used", "the settings pages make a new one"},
	{"feedback_grants", "feedback form", "feedback forms", reopen},
	{"channel_config_grants", "button for the settings of a channel", "buttons for the settings of a channel", reopen},
	{"channel_config_sessions", "form for the settings of a channel", "forms for the settings of a channel", reopen},
	{"channel_commands", "result", "results", commanded},
	{"channel_command_aliases", "message ID", "message IDs", commanded},
	{"channel_command_receipts", "reply", "replies", commanded},
	{"channel_command_receipt_tables", "table in a reply", "tables in replies", commanded},
	{"channel_cross_posts", "switch for cross-posting of a channel", "switches for cross-posting of channels", "the switch of the workspace took their place in the TypeScript version already"},
	{"config_versions", "compiled configuration", "compiled configurations", "this version reads the settings themselves"},
	{"cost_runs", "cost of a whole run", "costs of whole runs", "they are older than the record of model requests, and no page showed them any more"},
}

const (
	ofWorkspace = "not exists (select 1 from installations i where i.team_id = a.team_id)"
	ofChannel   = ofWorkspace + " or a.channel_id <> '' and not exists (select 1 from channels c where c.team_id = a.team_id and c.channel_id = a.channel_id)"
)

var orphans = []struct{ table, one, many, without string }{
	{"channels", "channel", "channels", ofWorkspace},
	{"tool_instances", "connection", "connections", ofWorkspace},
	{"feedback_reports", "feedback report", "feedback reports", ofWorkspace},
	{"workspace_cross_posts", "switch for cross-posting", "switches for cross-posting", ofWorkspace},
	{"prompt_assignments", "text with instructions", "texts with instructions", ofChannel},
	{"model_assignments", "choice of a model", "choices of a model", ofChannel},
	{"planning_model_assignments", "choice of a planning model", "choices of a planning model", ofChannel},
	{"coding_model_assignments", "choice of a coding model", "choices of a coding model", ofChannel},
	{"effort_assignments", "choice of an effort", "choices of an effort", ofChannel},
	{"channel_reply_settings", "switch for replies without a mention", "switches for replies without a mention", ofChannel},
	{"channel_new_threads", "switch for new threads without a mention", "switches for new threads without a mention", ofChannel},
	{"channel_tools", "choice of a tool", "choices of a tool", ofChannel},
	{"channel_memory", "note", "notes", ofChannel},
	{"channel_memory_state", "count of notes", "counts of notes", ofChannel},
	{"channel_webhooks", "webhook", "webhooks", ofChannel},
	{"channel_schedules", "schedule", "schedules", ofChannel},
}

func (m *mover) leave(ctx context.Context) error {
	for _, o := range orphans {
		n, err := m.number(ctx, o.table+" a where "+o.without)
		if err != nil {
			return err
		}
		if n > 0 {
			m.stays("%s of a workspace or channel that is not in the old settings any more.", count(n, o.one, o.many))
		}
	}
	known := slices.Clone(taken)
	var reasons []string
	left := map[string][]string{}
	for _, s := range staying {
		known = append(known, s.table)
		if !slices.Contains(m.tables, s.table) {
			continue
		}
		n, err := m.number(ctx, s.table)
		if err != nil {
			return err
		}
		if n == 0 {
			continue
		}
		if left[s.why] == nil {
			reasons = append(reasons, s.why)
		}
		left[s.why] = append(left[s.why], count(n, s.one, s.many))
	}
	for _, why := range reasons {
		m.stays("%s: %s.", strings.Join(left[why], ", "), why)
	}
	for _, table := range m.tables {
		if slices.Contains(known, table) {
			continue
		}
		n, err := m.number(ctx, quoted(table))
		if err != nil {
			return err
		}
		if n > 0 {
			m.stays("The table %s with %s: this version does not know what it is for.", table, count(n, "row", "rows"))
		}
	}
	return nil
}
