import type { McpServerStatus } from './generated/mcp-servers.js';
import { hasInventory, inventoryNames } from './mcp-reviewed.js';
import { createMcpTables } from './mcp-migration.js';
import { ConfigError } from './config.js';
import type { SettingsDatabase } from './database.js';
import { appliedOrNone, awaitMigrations, migrationStatus } from './generated/migration-status.js';

interface SettingsMigration {
  name: string;
  up(database: SettingsDatabase): Promise<void>;
}

export const SETTINGS_MIGRATIONS: readonly SettingsMigration[] = [
  { name: '0001-baseline', up: (database) => database.exec(baselineSchema(database.backend)) },
  {
    name: '0002-drop-run-limits',
    up: (database) => database.exec('DROP TABLE IF EXISTS run_limits'),
  },
  { name: '0003-remove-retired-tool-kinds', up: removeRetiredToolKinds },
  { name: '0004-clear-optimizely-projects', up: clearOptimizelyProjects },
  { name: '0005-retire-installation-status', up: retireInstallationStatus },
  {
    name: '0006-effort-assignments',
    up: (database) =>
      database.exec(`CREATE TABLE IF NOT EXISTS effort_assignments (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  effort TEXT NOT NULL,
  updated_at ${database.backend === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
)`),
  },
  { name: '0007-drop-retired-access-columns', up: dropRetiredAccessColumns },
  { name: '0008-trusted-bot-senders', up: listTrustedBotSenders },
  { name: '0009-mcp-servers', up: createMcpTables },
  {
    name: '0010-provider-request-spend',
    up: (db) => db.exec('ALTER TABLE provider_requests ADD COLUMN billed_usd DOUBLE PRECISION'),
  },
  {
    name: '0011-agent-step-estimates',
    up: (db) =>
      db.exec(`CREATE TABLE agent_step_estimates (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, instance TEXT NOT NULL, team_id TEXT, channel_id TEXT,
    requester_user_id TEXT, run_id TEXT NOT NULL, mode TEXT NOT NULL, route TEXT NOT NULL,
    model TEXT NOT NULL, connection TEXT NOT NULL, estimate_usd DOUBLE PRECISION
  ); CREATE INDEX agent_step_estimates_by_day ON agent_step_estimates(day, team_id, channel_id)`),
  },
  { name: '0012-mcp-reviewed-inventory', up: addReviewedInventory },
  {
    name: '0013-coding-model-assignments',
    up: (db) =>
      db.exec(`CREATE TABLE coding_model_assignments (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  updated_at ${db.backend === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
)`),
  },
  {
    name: '0014-planning-model-assignments',
    up: (db) =>
      db.exec(`CREATE TABLE planning_model_assignments (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  updated_at ${db.backend === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
)`),
  },
  {
    name: '0015-tool-instance-notes',
    up: (db) => db.exec('ALTER TABLE tool_instances ADD COLUMN note TEXT'),
  },
  {
    name: '0016-channel-test-flag',
    up: (db) =>
      db.exec(
        `ALTER TABLE channels ADD COLUMN is_test ${db.backend === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL DEFAULT 0`,
      ),
  },
  {
    name: '0017-channel-webhooks',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE channel_webhooks (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  creator_user_id TEXT NOT NULL,
  enabled ${integer} NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE INDEX channel_webhooks_by_channel ON channel_webhooks(team_id, channel_id);
CREATE TABLE channel_webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES channel_webhooks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  content_type TEXT NOT NULL,
  received_at ${integer} NOT NULL
);
CREATE INDEX channel_webhook_deliveries_by_webhook ON channel_webhook_deliveries(webhook_id, received_at)`);
    },
  },
  {
    name: '0018-account-roles',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`ALTER TABLE admin_users ADD COLUMN admin ${integer} NOT NULL DEFAULT 1;
ALTER TABLE admin_users ADD COLUMN last_login_at ${integer}`);
    },
  },
  {
    name: '0019-skills',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE skills (
  id TEXT PRIMARY KEY NOT NULL,
  team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  description TEXT NOT NULL,
  instructions TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('all_channels', 'selected_channels')),
  enabled ${integer} NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision ${integer} NOT NULL DEFAULT 1,
  created_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  UNIQUE (team_id, id),
  UNIQUE (team_id, slug)
);
CREATE TABLE channel_skills (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY (team_id, channel_id, skill_id),
  FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id, channel_id) ON DELETE CASCADE,
  FOREIGN KEY (team_id, skill_id) REFERENCES skills(team_id, id) ON DELETE CASCADE
);
CREATE INDEX channel_skills_by_skill ON channel_skills(team_id, skill_id)`);
    },
  },
  {
    name: '0020-answer-feedback-reasons',
    up: (db) => db.exec('ALTER TABLE answer_feedback ADD COLUMN reason TEXT'),
  },
  {
    name: '0021-feedback-reports',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE feedback_grants (
  grant_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_ts TEXT,
  draft TEXT NOT NULL,
  epoch ${integer} NOT NULL,
  expires_at ${integer} NOT NULL,
  entry_expires_at ${integer} NOT NULL DEFAULT 0,
  used_at ${integer}
);
CREATE INDEX feedback_grants_by_expiry ON feedback_grants(expires_at);
CREATE TABLE feedback_reports (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  thread_ts TEXT,
  user_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
  created_at ${integer} NOT NULL
);
CREATE INDEX feedback_reports_by_time ON feedback_reports(created_at)`);
    },
  },
  {
    // Monthly cost budgets: channel_id '' is the workspace's budget. No row, no limit.
    name: '0022-cost-budgets',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE cost_budgets (
  team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  monthly_cents ${integer} NOT NULL CHECK (monthly_cents >= 0 AND monthly_cents <= 100000000),
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
)`);
    },
  },
  {
    // A channel budget belongs to its saved channel: deleting the channel deletes
    // it, also when an older image deletes it. A budget of a channel that is no
    // longer saved is dropped.
    name: '0023-split-cost-budgets',
    up: async (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      const columns = `monthly_cents ${integer} NOT NULL CHECK (monthly_cents >= 0 AND monthly_cents <= 100000000),
  updated_at ${integer} NOT NULL`;
      await db.exec(`CREATE TABLE workspace_budgets (
  team_id TEXT PRIMARY KEY NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  ${columns}
);
CREATE TABLE channel_budgets (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  ${columns},
  PRIMARY KEY (team_id, channel_id),
  FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id, channel_id) ON DELETE CASCADE
);
INSERT INTO workspace_budgets (team_id, monthly_cents, updated_at)
  SELECT team_id, monthly_cents, updated_at FROM cost_budgets WHERE channel_id = '';
INSERT INTO channel_budgets (team_id, channel_id, monthly_cents, updated_at)
  SELECT b.team_id, b.channel_id, b.monthly_cents, b.updated_at FROM cost_budgets b
  JOIN channels c ON c.team_id = b.team_id AND c.channel_id = b.channel_id
  WHERE b.channel_id <> ''`);
      const dropped = (
        await db.query(`SELECT b.team_id, b.channel_id, b.monthly_cents FROM cost_budgets b
          WHERE b.channel_id <> '' AND NOT EXISTS (SELECT 1 FROM channels c
            WHERE c.team_id = b.team_id AND c.channel_id = b.channel_id)
          ORDER BY b.team_id, b.channel_id`)
      ).rows;
      const teams = new Map<string, { channelId: string; monthlyCents: number }[]>();
      for (const row of dropped) {
        const team = String(row.team_id);
        teams.set(team, [
          ...(teams.get(team) ?? []),
          { channelId: String(row.channel_id), monthlyCents: Number(row.monthly_cents) },
        ]);
      }
      for (const [team, budgets] of teams)
        await auditMigration(
          db,
          '0023-split-cost-budgets',
          'channel.budget.drop',
          { budgets },
          team,
        );
      await db.exec('DROP TABLE cost_budgets');
    },
  },
  {
    // A schedule belongs to its saved channel: deleting the channel deletes it,
    // also when an older image deletes the channel.
    name: '0024-channel-schedules',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE channel_schedules (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  creator_user_id TEXT NOT NULL,
  enabled ${integer} NOT NULL DEFAULT 1,
  next_run_at ${integer} NOT NULL,
  created_by TEXT NOT NULL,
  created_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL,
  FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id, channel_id) ON DELETE CASCADE
);
CREATE INDEX channel_schedules_by_channel ON channel_schedules(team_id, channel_id)`);
    },
  },
  {
    name: '0025-channel-owned-skills',
    up: (db) => db.exec('ALTER TABLE skills ADD COLUMN channel_id TEXT'),
  },
  {
    // Cross-posting from a channel (`slack_cross_post`): a row turns it on, so
    // every channel starts with it off. It belongs to its saved channel, also
    // when an older image deletes the channel. Admins set it.
    name: '0026-channel-cross-posts',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      return db.exec(`CREATE TABLE channel_cross_posts (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id),
  FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id, channel_id) ON DELETE CASCADE
)`);
    },
  },
  {
    // Cross-posting is one switch per workspace: a row turns it on for every
    // enabled public channel of the workspace, so every workspace starts with it
    // off. It belongs to its installation, also when an older image deletes it.
    // The per-channel switches of 0026 no longer apply: their rows are audited
    // and cleared, so a rollback starts with every channel off too. The table
    // stays, because older images still read it.
    name: '0027-workspace-cross-posts',
    up: async (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      await db.exec(`CREATE TABLE workspace_cross_posts (
  team_id TEXT PRIMARY KEY NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
  updated_at ${integer} NOT NULL
)`);
      const cleared = (
        await db.query(
          'SELECT team_id, channel_id FROM channel_cross_posts ORDER BY team_id, channel_id',
        )
      ).rows;
      const teams = new Map<string, string[]>();
      for (const row of cleared) {
        const team = String(row.team_id);
        teams.set(team, [...(teams.get(team) ?? []), String(row.channel_id)]);
      }
      for (const [team, channels] of teams)
        await auditMigration(
          db,
          '0027-workspace-cross-posts',
          'channel.crossPost.clear',
          { channels },
          team,
        );
      await db.exec('DELETE FROM channel_cross_posts');
    },
  },
  {
    // "Give to new channels" of a remote MCP server. Servers that exist now keep
    // being given to new channels; one added later is not, also when an older
    // image adds it.
    name: '0028-mcp-new-channels',
    up: async (db) => {
      await db.exec(`ALTER TABLE mcp_servers ADD COLUMN give_to_new_channels INTEGER NOT NULL DEFAULT 0
  CHECK (give_to_new_channels IN (0,1))`);
      const servers = (await db.query('SELECT id FROM mcp_servers')).rows.length;
      if (servers === 0) return;
      await db.exec('UPDATE mcp_servers SET give_to_new_channels = 1');
      await auditMigration(db, '0028-mcp-new-channels', 'mcp.newChannels.keep', { servers }, 'mcp');
    },
  },
  {
    // How a remote MCP server authenticates. Existing servers keep their Bearer, and so does
    // one an older image adds.
    name: '0029-mcp-client-credentials',
    up: (db) =>
      db.exec(`ALTER TABLE mcp_server_credentials ADD COLUMN auth_kind TEXT NOT NULL DEFAULT 'bearer'
  CHECK (auth_kind IN ('bearer','client_credentials'));
ALTER TABLE mcp_server_credentials ADD COLUMN token_url TEXT;
ALTER TABLE mcp_server_credentials ADD COLUMN client_id TEXT`),
  },
  {
    // Daily call limits of remote MCP tools and the calls of each UTC day. No
    // row, no limit. A channel's limits go with the channel, its calls stay
    // until the server is deleted or they are pruned: they count for the workspace.
    name: '0030-mcp-daily-limits',
    up: (db) => {
      const integer = db.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
      const limit = `daily_calls ${integer} NOT NULL CHECK (daily_calls >= 0 AND daily_calls <= 1000000),
  updated_at ${integer} NOT NULL`;
      const server =
        'FOREIGN KEY (team_id, server_id) REFERENCES mcp_servers(team_id, id) ON DELETE CASCADE';
      return db.exec(`CREATE TABLE workspace_mcp_limits (
  team_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  ${limit},
  PRIMARY KEY (team_id, server_id, tool),
  ${server}
);
CREATE TABLE channel_mcp_limits (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  ${limit},
  PRIMARY KEY (team_id, channel_id, server_id, tool),
  FOREIGN KEY (team_id, channel_id) REFERENCES channels(team_id, channel_id) ON DELETE CASCADE,
  ${server}
);
CREATE TABLE mcp_usage (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  day TEXT NOT NULL,
  calls ${integer} NOT NULL CHECK (calls >= 0),
  PRIMARY KEY (team_id, server_id, tool, day, channel_id),
  ${server}
)`);
    },
  },
  {
    name: '0031-mcp-when-to-use',
    up: (db) =>
      db.exec("ALTER TABLE mcp_servers ADD COLUMN when_to_use_json TEXT NOT NULL DEFAULT '{}'"),
  },
  {
    // "Channel members can add this server" of a remote MCP server: off for every server.
    name: '0032-mcp-members-can-assign',
    up: (db) =>
      db.exec(`ALTER TABLE mcp_servers ADD COLUMN members_can_assign INTEGER NOT NULL DEFAULT 0
  CHECK (members_can_assign IN (0,1))`),
  },
];

async function addReviewedInventory(db: SettingsDatabase) {
  await db.exec(`CREATE TABLE mcp_reviewed_inventory (
    server_id TEXT PRIMARY KEY NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
    endpoint_revision INTEGER NOT NULL, names_json TEXT NOT NULL
  )`);
  const rows = (
    await db.query(`SELECT s.id,s.endpoint_revision,t.report_json FROM mcp_servers s
    JOIN mcp_server_status t ON t.server_id=s.id`)
  ).rows;
  let backfilled = 0;
  for (const row of rows) {
    const report: McpServerStatus = JSON.parse(String(row.report_json));
    if (!hasInventory(report)) continue;
    await db.query(
      'INSERT INTO mcp_reviewed_inventory(server_id,endpoint_revision,names_json) VALUES (?,?,?)',
      String(row.id),
      Number(row.endpoint_revision),
      JSON.stringify(inventoryNames(report.inventory)),
    );
    backfilled++;
  }
  if (backfilled)
    await auditMigration(
      db,
      '0012-mcp-reviewed-inventory',
      'mcp.inventory.baseline',
      { servers: backfilled },
      'mcp',
    );
}

export function baselineSchema(backend: 'sqlite' | 'postgres'): string {
  const postgres = backend === 'postgres';
  const integer = postgres ? 'BIGINT' : 'INTEGER';
  const real = postgres ? 'DOUBLE PRECISION' : 'REAL';
  const identity = postgres
    ? 'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'
    : 'INTEGER PRIMARY KEY';
  const auditId = postgres ? identity : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const loginFailureId = postgres ? `  id ${identity},\n` : '';
  return `
CREATE TABLE IF NOT EXISTS admin_users (
  id ${identity},
  name TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL,
  disabled ${integer} NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id ${integer} NOT NULL,
  csrf TEXT NOT NULL,
  expires_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id ${identity},
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS login_failures (
${loginFailureId}  name TEXT NOT NULL,
  at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_states (
  nonce TEXT PRIMARY KEY,
  expires_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS installations (
  team_id TEXT PRIMARY KEY,
  team_name TEXT NOT NULL DEFAULT '',
  bot_user_id TEXT NOT NULL DEFAULT '',
  bot_id TEXT NOT NULL DEFAULT '',
  bot_token_enc TEXT,
  scopes TEXT NOT NULL DEFAULT '',
  installed_by TEXT NOT NULL DEFAULT '',
  installed_at ${integer},
  status TEXT NOT NULL CHECK (status IN ('pending', 'whitelisted', 'disabled')),
  trusted_bot_sender_json TEXT,
  last_seen_at ${integer},
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  is_private ${integer} NOT NULL DEFAULT 0,
  enabled ${integer} NOT NULL DEFAULT 0,
  bot_member ${integer} NOT NULL DEFAULT 0,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
);
CREATE TABLE IF NOT EXISTS config_versions (
  version ${integer} PRIMARY KEY,
  compiled_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at ${integer} NOT NULL,
  actor TEXT NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_instances (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  host TEXT,
  settings_json TEXT NOT NULL,
  credential_enc TEXT,
  credential_ver ${integer} NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('enabled', 'disabled')),
  created_at ${integer} NOT NULL,
  updated_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_instance_status (
  instance_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('ready', 'error', 'blocked')),
  detail TEXT NOT NULL DEFAULT '',
  tools_count ${integer},
  credential_ver ${integer} NOT NULL,
  reporter TEXT NOT NULL,
  reported_at ${integer} NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_tools (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id, kind)
);
CREATE TABLE IF NOT EXISTS model_assignments (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
);
CREATE TABLE IF NOT EXISTS channel_reply_settings (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  auto_replies ${integer} NOT NULL CHECK (auto_replies IN (0, 1)),
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
);
CREATE TABLE IF NOT EXISTS channel_new_threads (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
);
CREATE TABLE IF NOT EXISTS prompt_assignments (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (team_id, channel_id)
);
CREATE TABLE IF NOT EXISTS provider_requests (
  id TEXT PRIMARY KEY,
  instance TEXT NOT NULL,
  day TEXT NOT NULL,
  completed_at ${integer} NOT NULL,
  received_at ${integer} NOT NULL,
  team_id TEXT,
  channel_id TEXT,
  root_ts TEXT,
  run_id TEXT,
  run_seq ${integer},
  attempt ${integer},
  mode TEXT NOT NULL,
  requester_user_id TEXT,
  model TEXT NOT NULL,
  route TEXT NOT NULL,
  connection TEXT NOT NULL,
  status ${integer} NOT NULL,
  duration_ms ${integer} NOT NULL,
  outcome TEXT NOT NULL,
  input_tokens ${integer},
  output_tokens ${integer}
);
CREATE INDEX IF NOT EXISTS provider_requests_by_day ON provider_requests (day, team_id, channel_id);
CREATE INDEX IF NOT EXISTS provider_requests_by_run ON provider_requests (run_id, attempt);
CREATE TABLE IF NOT EXISTS answer_feedback (
  run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  root_ts TEXT NOT NULL,
  answer_ts TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('up', 'down')),
  updated_at ${integer} NOT NULL,
  PRIMARY KEY (run_id, user_id)
);
CREATE TABLE IF NOT EXISTS cost_runs (
  run_id TEXT NOT NULL,
  attempt ${integer} NOT NULL,
  instance TEXT NOT NULL,
  day TEXT NOT NULL,
  completed_at ${integer} NOT NULL,
  received_at ${integer} NOT NULL,
  team_id TEXT,
  channel_id TEXT,
  root_ts TEXT,
  mode TEXT NOT NULL,
  model TEXT,
  requester_user_id TEXT,
  input_tokens ${integer},
  output_tokens ${integer},
  cache_read_tokens ${integer},
  cache_creation_tokens ${integer},
  estimate_usd ${real},
  cost_basis TEXT,
  outcome TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt)
);
CREATE INDEX IF NOT EXISTS cost_runs_by_day ON cost_runs (day, team_id, channel_id);
CREATE TABLE IF NOT EXISTS audit (
  id ${auditId},
  at ${integer} NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  config_version ${integer},
  updated_at ${integer} NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_memory_state (
 team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, next_id ${integer} NOT NULL DEFAULT 1, revision ${integer} NOT NULL DEFAULT 0,
 PRIMARY KEY(team_id,channel_id));
CREATE TABLE IF NOT EXISTS channel_memory (
 team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, id ${integer} NOT NULL, entry_json TEXT NOT NULL,
 PRIMARY KEY(team_id,channel_id,id));
CREATE TABLE IF NOT EXISTS channel_commands (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, actor TEXT NOT NULL, source_ts TEXT NOT NULL, thread_ts TEXT NOT NULL,
 outcome_json TEXT NOT NULL, committed_at ${integer} NOT NULL);
CREATE TABLE IF NOT EXISTS channel_command_aliases (
 team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 alias TEXT NOT NULL, command_id TEXT NOT NULL REFERENCES channel_commands(id) ON DELETE CASCADE,
 PRIMARY KEY(team_id,alias));
CREATE TABLE IF NOT EXISTS channel_command_receipts (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, body TEXT,
 state TEXT NOT NULL DEFAULT 'pending', lease TEXT, lease_until ${integer} NOT NULL DEFAULT 0,
 attempts ${integer} NOT NULL DEFAULT 0, slack_ts TEXT, committed_at ${integer} NOT NULL,
 last_error TEXT);
CREATE TABLE IF NOT EXISTS channel_command_receipt_tables (
 receipt_id TEXT PRIMARY KEY REFERENCES channel_command_receipts(id) ON DELETE CASCADE,
 table_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS channel_config_grants (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, actor TEXT NOT NULL, thread_ts TEXT NOT NULL,
 epoch ${integer} NOT NULL, expires_at ${integer} NOT NULL);
CREATE TABLE IF NOT EXISTS channel_config_sessions (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES installations(team_id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL, actor TEXT NOT NULL, thread_ts TEXT NOT NULL,
 epoch ${integer} NOT NULL, expires_at ${integer} NOT NULL, fingerprint TEXT NOT NULL,
 payload_hash TEXT, result_json TEXT);
`;
}

async function auditMigration(
  database: SettingsDatabase,
  migration: string,
  action: string,
  detail: Record<string, unknown>,
  target = 'tools',
): Promise<void> {
  const now = Date.now();
  await database.query(
    `INSERT INTO audit (at, actor, action, target, detail_json, config_version, updated_at)
     VALUES (?, 'migration', ?, ?, ?, NULL, ?)`,
    now,
    action,
    target,
    JSON.stringify({ migration, ...detail }),
    now,
  );
}

const RETIRED_KIND = `kind NOT IN ('gitlab', 'atlassian', 'datadog', 'cloudflare', 'slack',
  'webSearch', 'webFetch', 'optimizely', 'codeMode')`;

async function removeRetiredToolKinds(database: SettingsDatabase): Promise<void> {
  const instances = (
    await database.query(`SELECT id, kind FROM tool_instances WHERE ${RETIRED_KIND} ORDER BY id`)
  ).rows;
  const assignments = (await database.query(`SELECT kind FROM channel_tools WHERE ${RETIRED_KIND}`))
    .rows;
  if (instances.length === 0 && assignments.length === 0) return;
  const retired = `SELECT id FROM tool_instances WHERE ${RETIRED_KIND}`;
  await database.query(
    `DELETE FROM channel_tools WHERE ${RETIRED_KIND} OR instance_id IN (${retired})`,
  );
  await database.query(`DELETE FROM tool_instance_status WHERE instance_id IN (${retired})`);
  await database.query(`DELETE FROM tool_instances WHERE ${RETIRED_KIND}`);
  await auditMigration(database, '0003-remove-retired-tool-kinds', 'tool.kind.remove', {
    kinds: [...new Set([...instances, ...assignments].map((row) => String(row.kind)))].sort(),
    instances: instances.map((row) => String(row.id)),
    assignments: assignments.length,
  });
}

async function clearOptimizelyProjects(database: SettingsDatabase): Promise<void> {
  const cleared = (
    await database.query(
      `UPDATE tool_instances SET settings_json = '{}'
       WHERE kind = 'optimizely' AND settings_json <> '{}' RETURNING id`,
    )
  ).rows;
  if (cleared.length === 0) return;
  await auditMigration(database, '0004-clear-optimizely-projects', 'tool.settings.normalize', {
    instances: cleared.map((row) => String(row.id)).sort(),
    dropped: ['projects'],
  });
}

async function retireInstallationStatus(database: SettingsDatabase): Promise<void> {
  if (database.backend === 'postgres') {
    await database.exec(`DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'installations' AND column_name = 'status')
  THEN ALTER TABLE installations ALTER COLUMN status SET DEFAULT 'whitelisted';
  END IF;
END $$`);
    return;
  }
  const columns = (await database.query("SELECT name FROM pragma_table_info('installations')"))
    .rows;
  if (columns.some((column) => column.name === 'status'))
    await database.exec('ALTER TABLE installations DROP COLUMN status');
}

async function dropRetiredAccessColumns(database: SettingsDatabase): Promise<void> {
  await database.exec('DROP TABLE IF EXISTS blocked_members; DROP TABLE IF EXISTS channel_users');
  if (database.backend === 'postgres') {
    await database.exec(
      'ALTER TABLE installations DROP COLUMN IF EXISTS status, DROP COLUMN IF EXISTS last_seen_at',
    );
    return;
  }
  const columns = (await database.query("SELECT name FROM pragma_table_info('installations')"))
    .rows;
  for (const name of ['status', 'last_seen_at'])
    if (columns.some((column) => column.name === name))
      await database.exec(`ALTER TABLE installations DROP COLUMN ${name}`);
}

async function listTrustedBotSenders(database: SettingsDatabase): Promise<void> {
  await database.exec(
    "ALTER TABLE installations ADD COLUMN trusted_bot_senders_json TEXT NOT NULL DEFAULT '[]'",
  );
  const rows = (
    await database.query(
      'SELECT team_id, trusted_bot_sender_json FROM installations WHERE trusted_bot_sender_json IS NOT NULL ORDER BY team_id',
    )
  ).rows;
  for (const row of rows) {
    const { botId, userId, channelIds, channelId } = JSON.parse(
      String(row.trusted_bot_sender_json),
    ) as { botId: string; userId: string; channelIds?: string[]; channelId?: string };
    const listed = {
      botId,
      userId,
      channelIds: channelIds ?? (channelId === undefined ? [] : [channelId]),
    };
    const senders = listed.channelIds.length > 0 ? [listed] : [];
    await database.query(
      'UPDATE installations SET trusted_bot_senders_json = ? WHERE team_id = ?',
      JSON.stringify(senders),
      String(row.team_id),
    );
    await auditMigration(
      database,
      '0008-trusted-bot-senders',
      'installation.trustedBotSenders',
      senders.length > 0 ? { senders } : { senders, dropped: [{ botId, userId }] },
      String(row.team_id),
    );
  }
}

const KNOWN = SETTINGS_MIGRATIONS.map((migration) => migration.name);

async function appliedMigrations(database: SettingsDatabase): Promise<string[]> {
  return (await database.query('SELECT id FROM schema_migrations ORDER BY id')).rows.map((row) =>
    String(row.id),
  );
}

function status(applied: string[]): { pending: string[]; ahead: string[] } {
  try {
    return migrationStatus('settings', KNOWN, applied);
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
}

async function missingRuntimeGrants(database: SettingsDatabase): Promise<boolean> {
  if (database.backend !== 'postgres') return false;
  const row = (
    await database.query(
      `SELECT count(*) AS missing FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
         AND NOT (has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT')
           AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE'))`,
    )
  ).rows[0];
  return Number(row?.missing) > 0;
}

async function pendingSettings(database: SettingsDatabase): Promise<string[]> {
  const { pending } = status(await appliedOrNone(() => appliedMigrations(database)));
  if (pending.length) return pending;
  return (await missingRuntimeGrants(database)) ? ['runtime grants'] : [];
}

export async function migrateSettings(database: SettingsDatabase): Promise<string[]> {
  const { Umzug } = await import('umzug');
  const integer = database.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
  await database.transaction(() =>
    database.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at ${integer} NOT NULL)`,
    ),
  );
  const { ahead } = status(await appliedMigrations(database));
  if (ahead.length) console.log(`settings store ahead of this image: ${ahead.join(', ')}`);
  const applied: string[] = [];
  const umzug = new Umzug({
    migrations: SETTINGS_MIGRATIONS.map((migration) => ({
      name: migration.name,
      up: () =>
        database.transaction(async () => {
          const { pending } = status(await appliedMigrations(database));
          if (!pending.includes(migration.name)) return;
          await migration.up(database);
          await database.query(
            'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
            migration.name,
            Date.now(),
          );
          applied.push(migration.name);
        }),
    })),
    storage: {
      executed: () => appliedMigrations(database),
      logMigration: async () => undefined,
      unlogMigration: async () => {
        throw new Error('settings migrations have no down step');
      },
    },
    logger: undefined,
  });
  await umzug.up();
  if (applied.length) console.log(`settings migrations applied: ${applied.join(', ')}`);
  return applied;
}

export function awaitSettingsMigrations(database: SettingsDatabase, waitMs: number): Promise<void> {
  return awaitMigrations(
    'settings',
    () => pendingSettings(database),
    waitMs,
    (line) => console.log(line),
    (pending) =>
      new ConfigError(
        `Settings store not ready: ${pending.join(', ')}. Run provision-postgres and grant the settings runtime access to its tables.`,
      ),
  );
}
