package legacy_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/accounts"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestWorkspaces(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-6")
	both(t, func(b *bench) {
		b.change("update installations set installed_at = 1700000000000")
		b.run()
		b.same("workspaces", b.rows("select team_id, name, bot_user_id, bot_id, scopes, installed_by, installed_at, model, planning_model, coding_model, effort, instructions, cross_post from workspaces order by team_id"),
			"T0000000002|Second <Team>|U0000000002|B0000000002|chat:write,channels:history|casey|2023-11-14 22:13:20||||||false\n"+
				"T0000000003|Third|U0000000003|B0000000003|chat:write,channels:history|casey|2023-11-14 22:13:20||||||false\n"+
				"T0123456789|Example|U0123456789|B0123456789|chat:write,channels:history|casey|2023-11-14 22:13:20|sonnet|haiku|opus|medium|Answer in English.\nName your sources.|true")
		token, err := b.store().BotToken(b.Context(), team)
		b.must(err)
		b.same("the bot token", token, "synthetic-bot-token-of-example")
		b.same("trusted bots", b.rows("select team_id, bot_id, everywhere, channels from trusted_bots order by bot_id"),
			team+"|B0000000001|false|[C0123456789 G0123456789]\n"+team+"|B0000000002|true|[]")
	})
}

func TestATrustedBotThatMeansNothingHere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-15")
	both(t, func(b *bench) {
		b.change(`update installations set trusted_bot_senders_json = '[{"botId":"B0123456789","channelIds":[],"allChannels":true},{"botId":"B0000000001","channelIds":["C0123456789"]}]' where team_id = '` + team + "'")
		b.says(b.run(), "- 1 trusted bot.", "The trusted bot B0123456789 in Example: The bot itself cannot be a trusted bot.")
	})
}

func TestChannels(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-17", "IMP-7")
	both(t, func(b *bench) {
		b.run()
		b.same("channels", b.rows("select team_id, channel_id, name, private, enabled, test, auto_replies, new_threads, model, planning_model, coding_model, effort, instructions from channels order by team_id, channel_id"),
			"T0000000002|C0000000004|general|false|true|false|true|false|||||\n"+
				"T0000000002|direct|Direct messages|true|false|false|false|false|||||\n"+
				"T0000000003|direct|Direct messages|true|false|false|false|false|||||\n"+
				"T0123456789|C0000000003|quiet|false|false|false|true|false|||||\n"+
				"T0123456789|C0123456789|alerts|false|true|false|false|true|opus|sonnet|retired|high|Look at Datadog first. ✓\n"+
				"T0123456789|direct|Direct messages|true|false|false|false|false|||||\n"+
				"T0123456789|G0123456789|private-team|true|true|true|true|false|||||")
	})
}

func TestConnections(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-8")
	both(t, func(b *bench) {
		b.change("update tool_instances set created_at = 1700000000000 where label = 'Main GitLab'")
		b.run()
		var got []string
		for _, id := range []string{team, "T0000000003"} {
			all, err := b.store().Connections(b.Context(), id)
			b.must(err)
			for _, c := range all {
				held, err := b.store().Open(c)
				b.must(err)
				got = append(got, fmt.Sprintf("%s|%s|%s|%s|%v|%v|%v", c.Kind, c.Label, c.Note, c.Settings, c.Enabled, c.Channels, map[string]string(held)))
			}
		}
		b.same("connections", strings.Join(got, "\n"), strings.Join([]string{
			`atlassian|Wiki and tickets||{"site": "example.atlassian.net", "email": "bot@example.com", "cloudId": "01234567-89ab-cdef-0123-456789abcdef", "operations": ["getJiraIssue", "searchJiraIssues"]}|true|[C0123456789]|map[confluence:synthetic-confluence-token jira:synthetic-jira-token]`,
			`cloudflare|Cloudflare||{"zones": ["example.com"], "accountId": "0123456789abcdef0123456789abcdef"}|true|[C0123456789]|map[token:synthetic-cloudflare-token]`,
			`codeMode|Code Mode||{}|true|[C0123456789]|map[]`,
			`datadog|Datadog EU||{"site": "datadoghq.eu", "toolsets": ["apm", "core"], "denyTools": ["search_datadog_rum_events"]}|true|[C0123456789]|map[token:synthetic-datadog-token]`,
			`gitlab|Main GitLab|Our own projects only.|{"host": "gitlab.example.com"}|true|[C0123456789 G0123456789]|map[token:synthetic-gitlab-token]`,
			`mcp|Docs||{"slug": "docs", "endpoint": "https://mcp.example.com/docs"}|true|[C0123456789]|map[token:synthetic-mcp-bearer]`,
			`mcp|Shop||{"slug": "shop", "clientId": "lumi", "endpoint": "https://shop.example.com/mcp", "tokenUrl": "https://shop.example.com/token"}|true|[C0123456789]|map[clientSecret:synthetic-client-secret]`,
			`opsgenie|On call||{}|true|[C0123456789]|map[]`,
			`optimizely|Experiments||{}|false|[C0123456789]|map[token:synthetic-optimizely-token]`,
			`slack|Slack||{}|true|[C0123456789 G0123456789]|map[]`,
			`webFetch|Pages||{}|true|[C0123456789]|map[]`,
			`webSearch|Search||{}|true|[C0123456789]|map[]`,
			`optimizely|Lost||{}|true|[]|map[]`,
		}, "\n"))
		b.same("the age", b.rows("select created_at from connections where kind = 'gitlab'"), "2023-11-14 22:13:20")
	})
}

func TestNotes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-9")
	both(t, func(b *bench) {
		b.change(`update channel_memory set entry_json = '{"id":2,"text":"The cache is Valkey.","creator":"U0123456789","editor":"U0000000002","channelId":"C0123456789","threadTs":"1700000000.000100","messageTs":"1700000000.000200","createdAt":1,"lastConfirmedAt":1700000000000}' where id = 2`)
		b.run()
		b.same("notes", b.rows("select id, text, created_by, confirmed_by from channel_notes order by id"), "1|Deploys happen on Tuesday.|U0123456789|U0123456789\n2|The cache is Valkey.|U0123456789|U0000000002")
		b.same("where the second comes from", b.rows("select team_id, channel_id, confirmed_at, thread_ts, source_ts from channel_notes where id = 2"), team+"|"+alerts+"|2023-11-14 22:13:20|1700000000.000100|1700000000.000200")
		var next int
		b.must(b.db.Tx(b.Context(), func(tx pgx.Tx) (err error) {
			next, err = settings.Remember(b.Context(), tx, settings.NoteChange{Team: team, Channel: alerts, User: "U0123456789", Text: "Another one.", Thread: "1.1", Source: "1.1"})
			return err
		}))
		if next != 4 {
			b.Errorf("the next note is #%d; #3 was deleted there", next)
		}
	})
}

func TestWebhooksAndSchedules(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FUP-17", "IMP-10")
	both(t, func(b *bench) {
		b.change("update channel_schedules set next_run_at = 1800000000000", "update channel_schedules set cron = '0 9 * * SAT-SUN' where name = 'the day'", "update channel_webhooks set created_at = 1700000000000")
		build, off := b.value("select id from channel_webhooks where name = 'Build'"), b.value("select id from channel_webhooks where name = 'Off'")
		b.run()
		hook, err := settings.Hook(b.Context(), b.db, build, "synthetic-secret-of-build-0123456789-abcdef")
		b.must(err)
		b.same("the webhook", fmt.Sprint(hook.Name, hook.ChannelID, hook.Creator, hook.CreatedAt.Unix()), fmt.Sprint("Build", alerts, "U0123456789", 1700000000))
		if _, err := settings.Hook(b.Context(), b.db, off, "synthetic-secret-of-off-0123456789-abcdefgh"); err == nil {
			b.Error("a webhook that was off is on")
		}
		b.same("webhooks", b.rows("select name, enabled, instructions from triggers where kind = 'webhook' order by name"), "Build|true|Say what Build reports.\nOff|false|Say what Off reports.")
		b.same("schedules", b.rows("select name, enabled, instructions, cron, zone, next_run, creator from triggers where kind = 'schedule' order by name"),
			"open alerts|true|Report open alerts.|0 9 * * 1-5|Europe/Berlin|2027-01-15 08:00:00|U0123456789\n"+
				"paused|false|Report paused.|30 7 * * MON#1|Europe/Berlin|<nil>|U0123456789\n"+
				"the day|true|Report the day.|0 9 * * SAT-SUN|Europe/Berlin|2027-01-15 08:00:00|U0123456789")
	})
}

func TestAccountsAndTokens(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-11")
	both(t, func(b *bench) {
		b.change("update admin_users set created_at = 1700000000000, last_login_at = 1700000000000 where name = 'casey'")
		b.run()
		b.same("accounts", b.rows("select name, password <> '', admin, disabled from accounts order by name"),
			"casey|true|true|false\ncolleague@example.com|false|true|false\nformer|true|true|true\nmember@example.com|false|false|false")
		b.same("times", b.rows("select created_at, signed_in_at from accounts where name = 'casey'"), "2023-11-14 22:13:20|2023-11-14 22:13:20")
		people := accounts.New(b.db, b.store().Now)
		if _, err := people.SignIn(b.Context(), "casey", "correct horse battery"); err != nil {
			b.Errorf("the old password: %v", err)
		}
		if _, err := people.SignInWithProvider(b.Context(), "colleague@example.com"); err != nil {
			b.Errorf("single sign-on: %v", err)
		}
		b.same("the account after single sign-on", b.rows("select admin, signed_in_at is not null from accounts where name = 'colleague@example.com'"), "true|true")
		for token, want := range map[string]string{"cat_synthetic-deploy": "deploy", "cat_synthetic-deploy-again": "deploy-2"} {
			name, err := people.TokenName(b.Context(), token)
			b.must(err)
			b.same(token, name, want)
		}
	})
}

func TestTokensWithTheNumberOfAnother(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-11")
	b := newBench(t, sqlite)
	b.change("insert into api_tokens (name, hash, created_by, updated_at) values ('deploy-2', '"+strings.Repeat("ab", 32)+"', 'casey', 1)", "insert into api_tokens (name, hash, created_by, updated_at) values ('deploy', '"+strings.Repeat("cd", 32)+"', 'casey', 1)")
	b.says(b.run(), `Another API token named "deploy", as "deploy-3"`, `as "deploy-4"`)
	b.same("tokens", b.rows("select name, created_by from api_tokens order by id"), "deploy|cli\ndeploy-3|cli\ndeploy-2|casey\ndeploy-4|casey")
}

func TestFeedback(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-12")
	both(t, func(b *bench) {
		b.change("update feedback_reports set created_at = 1700000000000, channel_id = 'C0000000009' where thread_ts is null")
		b.run()
		b.same("feedback", b.rows("select channel_id, thread_ts, user_id, text from feedback_reports order by id"),
			"C0000000009||U0123456789|Two lines\nof praise.\nC0123456789|1760000000.000200|U0123456789|The answers are too long.")
		b.same("its time", b.rows("select created_at from feedback_reports where thread_ts = ''"), "2023-11-14 22:13:20")
	})
}

func TestChanges(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-13")
	both(t, func(b *bench) {
		b.change(
			"update audit set at = 1700000000000 where action = 'workspace.model'",
			`update audit set detail_json = '{"text":"a\u0000b \\u0000 \ud800 `+"\u200b"+` end","n":12345678901234567890}' where action = 'workspace.prompt'`,
			"update audit set detail_json = 'no document' where action = 'mcp.switch'",
		)
		b.run()
		all, err := b.store().Changes(b.Context(), 200)
		b.must(err)
		if len(all) != 74 || all[0].Action != "settings.import" || all[0].Actor != "lumi import" || all[1].Action != "tool.create" || all[73].Action != "installation.paired" {
			b.Fatalf("%d changes, the last ones %+v", len(all), all[:2])
		}
		b.same("an entry", b.rows("select at, actor, target, detail from audit where action = 'workspace.model'"), "2023-11-14 22:13:20|casey|T0123456789|map[codingKey:opus effort:medium key:sonnet planningKey:haiku]")
		b.same("hostile text", b.rows("select detail->>'text', detail->>'n' from audit where action = 'workspace.prompt'"), "ab \\u0000 \uFFFD \u200b end|12345678901234567890")
		b.same("no document", b.rows("select detail from audit where action = 'mcp.switch'"), "map[text:no document]")
		b.same("entries of the old services", b.rows("select action from audit where action in ('installation.token.read', 'tool.secret.read', 'tool.status', 'mcp.token.read', 'mcp.status', 'config.initialize')"), "")
		b.says(b.rows("select detail::text from audit where action = 'settings.import'"), "2 trusted bots.")
	})
}

func TestModelRequests(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-14")
	both(t, func(b *bench) {
		b.change("update provider_requests set status = 200, outcome = 'interrupted' where id = '00000000-0000-4000-9000-000000000003'", "update agent_step_estimates set estimate_usd = 0.5 where id = '00000000-0000-4000-9000-000000000009'",
			"update provider_requests set run_id = 'no-uuid' where id = '00000000-0000-4000-9000-000000000004'")
		b.run()
		const one, two = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"
		b.same("requests", b.rows("select at, purpose, coalesce(run_id::text, ''), team_id, channel_id, thread_ts, user_id, route, model, outcome, status, duration_ms, input_tokens, output_tokens, usd from model_requests order by at, usd"),
			"2026-12-01 00:00:00|run|"+one+"|T0123456789|C0123456789|||anthropic|claude-opus-5-6|completed|200|0|0|0|0.5\n"+
				"2026-12-01 00:00:01|run|"+one+"|T0123456789|C0123456789|1760000000.000200|U0123456789|anthropic|claude-opus-5-6|completed|200|1500|1000|200|0.25\n"+
				"2026-12-01 00:00:02|run|"+one+"|T0123456789|C0123456789|1760000000.000200|U0123456789|anthropic|claude-opus-5-6|failed|529|1500|0|0|0\n"+
				"2026-12-01 00:00:03|run|"+one+"|T0123456789|C0123456789|1760000000.000200|U0123456789|anthropic|claude-opus-5-6|interrupted|200|1500|1000|200|<nil>\n"+
				"2026-12-01 00:00:04|run||T0123456789|C0123456789|||anthropic|claude-opus-5-6|completed|200|1500|1000|200|<nil>\n"+
				"2026-12-02 00:00:00|run|"+two+"|T0123456789|C0123456789|||anthropic|claude-opus-5-6|completed|200|0|0|0|0.5")
	})
}

func TestTablesNobodyKnows(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-15")
	both(t, func(b *bench) {
		b.change("create table new_things (id text)", "insert into new_things values ('one'), ('two')", "create table empty_things (id text)",
			"insert into prompt_assignments (team_id, channel_id, text, updated_at) values ('T0000000009', '', 'Of nobody.', 1)", "update channel_tools set instance_id = 'ti_gone' where channel_id = 'G0123456789' and kind = 'gitlab'")
		report := b.run()
		b.says(report, "The table new_things with 2 rows: this version does not know what it is for.",
			"1 text with instructions of a workspace or channel that is not in the old settings any more.",
			"1 tool chosen for a channel: the connection is gone or belongs elsewhere.")
		b.hides(report, "empty_things")
	})
}

func TestSkills(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-27")
	both(t, func(b *bench) {
		b.change("update skills set revision = 3, updated_at = 1700000000000 where slug = 'incident'")
		b.says(b.run(), "- 4 skills.", "- 1 skill chosen for a channel.")
		b.same("skills", b.rows("select id ~ '^sk-[0-9a-f]{16}$', team_id, channel_id, slug, description, instructions, everywhere, enabled, revision from skills order by slug"),
			"true|T0123456789|C0123456789|alert-triage|Sort an alert.|Look at the monitor.|false|true|1\n"+
				"true|T0123456789|<nil>|incident|Handle an incident.|Ask for the time first.|false|true|3\n"+
				"true|T0123456789|<nil>|release-notes|Write release notes.|List what changed.|true|true|1\n"+
				"true|T0123456789|<nil>|unused|Off.|Nothing.|false|false|1")
		b.same("its time", b.rows("select updated_at from skills where slug = 'incident'"), "2023-11-14 22:13:20")
		for channel, want := range map[string]string{alerts: "alert-triage incident release-notes ", "C0000000003": "release-notes "} {
			active, err := settings.ActiveSkills(b.Context(), b.db, team, channel)
			b.must(err)
			got := ""
			for _, k := range active {
				got += k.Slug + " "
			}
			b.same("the skills that count in "+channel, got, want)
		}
	})
}

func TestBudgets(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-14", "IMP-28")
	both(t, func(b *bench) {
		today := time.Now().UTC().Format(time.DateOnly)
		b.change("update agent_step_estimates set day = '"+today+"'", fmt.Sprintf("update provider_requests set day = '%s', completed_at = %d", today, time.Now().UnixMilli()),
			"update provider_requests set mode = 'coding' where id = '00000000-0000-4000-9000-000000000001'", "update agent_step_estimates set mode = 'coding' where id = '00000000-0000-4000-9000-000000000006'")
		b.says(b.run(), "- 2 monthly budgets. What was spent this month counts.", "- 4 model requests, together 0.88 USD.", "- 2 records of Mastra Studio: they did not count for the figures.")
		for channel, want := range map[string]string{"": "500.00 0.875", alerts: "12.50 0.875", "C0000000003": " 0"} {
			budget, err := b.store().Budget(b.Context(), team, channel)
			b.must(err)
			b.same("the budget of "+team+"/"+channel, fmt.Sprint(budget.USD, " ", budget.Spent), want)
		}
	})
}

func TestRecordsOfAWorkspaceThatIsGone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-15")
	b := newBench(t, sqlite)
	b.change(
		"insert into skills (id, team_id, channel_id, slug, description, instructions, scope, created_at, updated_at, created_by, updated_by) values ('sk-1', 'T0000000009', null, 'a', 'A.', 'A.', 'all_channels', 1, 1, 'casey', 'casey'), ('sk-2', '"+team+"', 'C0000000009', 'b', 'B.', 'B.', 'selected_channels', 1, 1, 'casey', 'casey')",
		"insert into channel_skills values ('"+team+"', 'C0000000009', 'sk-2')",
		"insert into workspace_budgets values ('T0000000009', 100, 1)", "insert into channel_budgets values ('"+team+"', 'C0000000009', 100, 1)",
		"update mcp_servers set team_id = 'T0000000009' where slug = 'shop'", "insert into channel_mcp_servers select team_id, 'C0000000009', id from mcp_servers where slug = 'docs'",
		"insert into workspace_mcp_limits select team_id, id, 'search', 5, 1 from mcp_servers where slug = 'shop'", "insert into channel_mcp_limits select team_id, 'C0000000009', id, 'search', 5, 1 from mcp_servers where slug = 'docs'",
	)
	const gone = " of a workspace or channel that is not in the old settings any more."
	b.says(b.run(), "- 2 skills"+gone, "- 1 choice of a skill"+gone, "- 1 monthly budget of a workspace"+gone, "- 1 monthly budget of a channel"+gone, "- 1 MCP server"+gone, "- 1 choice of an MCP server"+gone,
		"- 1 daily limit of an MCP tool"+gone, "- 1 daily limit of an MCP tool in a channel"+gone, "- 4 skills.", "- 2 monthly budgets.", "1 MCP server,", "- 2 daily limits of MCP tools.")
}

func TestDamagedRecords(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-25")
	both(t, func(b *bench) {
		b.change(
			"update channel_memory set entry_json = '{\"text\":5}' where id = 1",
			"update channel_memory set entry_json = 'null' where id = 2",
			"update installations set trusted_bot_senders_json = 'damaged' where team_id = '"+team+"'",
			"update tool_instances set settings_json = '[]' where kind = 'datadog'",
			"update tool_instances set settings_json = 'null' where kind = 'optimizely'",
			"update channel_webhooks set secret_hash = 'damaged' where name = 'Build'",
			"update api_tokens set hash = 'damaged' where id = 1",
			"update mcp_servers set allowed_json = 'damaged' where slug = 'shop'",
		)
		b.says(b.run(), "The note #1 of #alerts (Example) cannot be read", "The note #2 of #alerts (Example) cannot be read", "The list of trusted bots in Example cannot be read",
			`The connection "Datadog EU" (Datadog): Its settings cannot be read; the old store is damaged there. Used in #alerts (Example).`, "11 connections", "2 Optimizely",
			`The connection "Shop" (MCP server): Its settings cannot be read; the old store is damaged there. Used in #alerts (Example).`, "1 MCP server",
			`The webhook "Build" of #alerts (Example) cannot be read; the old store is damaged there. Create it again, its sender needs the new address.`, "- 1 webhook.",
			`The API token "deploy" cannot be read; the old store is damaged there. Create it again.`, "- 1 API token.", "The import is complete.")
	})
}

func TestNamesWithoutText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-3", "IMP-17")
	b := newBench(t, sqlite)
	b.change("update installations set team_name = 'Se' || char(0) || 'cond' where team_id = 'T0000000002'", "update installations set team_name = '' where team_id = 'T0000000003'")
	b.says(b.run(), "defaults: Se cond, T0000000003, Example.", "The bot token of T0000000003: it does not open")
	b.same("the name", b.rows("select name from workspaces where team_id = 'T0000000002'"), "Second")
}

func TestConnectionsThatStay(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-16")
	both(t, func(b *bench) {
		b.change(`update tool_instances set settings_json = '{"toolsets":"core","region":"eu"}' where kind = 'datadog'`, "update tool_instances set kind = 'runbooks' where label = 'Pages'",
			"update mcp_servers set endpoint = 'https://mcp.internal/docs' where slug = 'docs'")
		report := b.run()
		b.says(report, `The connection "Pages" of the kind runbooks: this version has no such kind. Used in #alerts (Example).`,
			`The connection "Old GitLab" (GitLab): Host must be`, "Used in #general (Second <Team>).",
			`The connection "Datadog EU" (Datadog): A Datadog connection has no setting "region". Used in #alerts (Example).`,
			`The connection "Docs" (MCP server): the endpoint must be an address such as https://example.org/mcp`, "a fragment. Used in #alerts (Example).", "- 10 connections", "- 11 tools chosen for channels.")
		b.hides(report, "of MCP tools")
		b.same("connections", b.rows("select label from connections where label in ('Pages', 'Old GitLab', 'Datadog EU', 'Docs', 'Slack')"), "Slack")
		b.same("tools of its channel", b.rows("select count(*) from channel_connections where channel_id = 'C0000000004' or kind = 'datadog'"), "0")
	})
}

func TestCredentialsOfAnEarlierKey(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-17")
	both(t, func(b *bench) {
		b.change("update tool_instances set credential_enc = (select credential_enc from tool_instances where label = 'Main GitLab') where kind = 'datadog'",
			"update mcp_server_credentials set bearer_enc = (select credential_enc from tool_instances where label = 'Main GitLab') where auth_kind = 'bearer'")
		b.says(b.run(), "The bot token of Third: it does not open, so it was stored with an earlier key or is damaged. Install the app there again.",
			`The credential of the connection "Lost" (Optimizely): it does not open, so it was stored with an earlier key or is damaged. Enter it again.`,
			`The credential of the connection "Datadog EU" (Datadog): it does not open`, `The credential of the connection "Docs" (MCP server): it does not open`)
		b.same("without credentials", b.rows("select label from connections where credential is null order by label"), "Code Mode\nDatadog EU\nDocs\nLost\nOn call\nPages\nSearch\nSlack")
		if err := b.check(b.server("Docs"), nil); err == nil || !strings.Contains(err.Error(), "the token or the client secret is missing. Enter it again.") {
			b.Errorf("the check of a server without its credential: %v", err)
		}
		kind, none := b.remote(b.server("Docs"), nil)
		_, held := b.remote(b.server("Shop"), nil)
		shared, err := kind.Together(b.Context(), []tool.Opened{{Connection: b.server("Docs"), Credential: none}, {Connection: b.server("Shop"), Credential: held}})
		if err != nil {
			b.Errorf("a server without its credential takes the others of the channel along: %v", err)
		}
		b.says(shared.System, "- docs (Docs)", "- shop (Shop)")
		token, err := b.store().BotToken(b.Context(), "T0000000003")
		b.must(err)
		b.same("the token of the third workspace", token, "")
	})
}

func TestValuesThatMeanNothingHere(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "IMP-18")
	both(t, func(b *bench) {
		b.change("update channel_schedules set cron = '0 0 30 2 *' where name = 'paused'", "update model_assignments set model_key = 'older' where channel_id = ''")
		b.says(b.run(), `Choose another model than "retired", or add it to MODEL_CATALOG`, "It is set for #alerts (Example).", `another model than "older"`, "It is set for Example.",
			`Give the schedule "the day" in #alerts (Example) another pattern and switch it on: this version cannot read "@daily"`, `Give the schedule "paused"`)
		b.same("the schedule", b.rows("select enabled, cron from triggers where name = 'the day'"), "false|@daily")
		b.same("the models", b.rows("select w.model, c.coding_model from workspaces w join channels c using (team_id) where c.channel_id = $1", alerts), "older|retired")
	})
}
