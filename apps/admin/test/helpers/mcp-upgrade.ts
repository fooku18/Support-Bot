import { expect } from 'vitest';
import { SettingsDatabase } from '../../src/database.js';
import { migrateSettings } from '../../src/migrations.js';

// The caller provides a disposable, fully migrated settings fixture. Rewind just
// the additive migrations from this one on so the old format supplies both the servers and reports.
export async function verifyReviewedInventoryUpgrade(db: SettingsDatabase) {
  const name = '0012-mcp-reviewed-inventory';
  const later = [
    '0013-coding-model-assignments',
    '0014-planning-model-assignments',
    '0015-tool-instance-notes',
    '0016-channel-test-flag',
    '0017-channel-webhooks',
    '0018-account-roles',
    '0019-skills',
    '0020-answer-feedback-reasons',
    '0021-feedback-reports',
    '0022-cost-budgets',
    '0023-split-cost-budgets',
    '0024-channel-schedules',
    '0025-channel-owned-skills',
    '0026-channel-cross-posts',
    '0027-workspace-cross-posts',
    '0028-mcp-new-channels',
    '0029-mcp-client-credentials',
    '0030-mcp-daily-limits',
    '0031-mcp-when-to-use',
    '0032-mcp-members-can-assign',
  ];
  await db.transaction(async () => {
    for (const table of ['mcp_usage', 'channel_mcp_limits', 'workspace_mcp_limits'])
      await db.exec(`DROP TABLE ${table}`);
    for (const column of ['auth_kind', 'token_url', 'client_id'])
      await db.exec(`ALTER TABLE mcp_server_credentials DROP COLUMN ${column}`);
    await db.exec('ALTER TABLE mcp_servers DROP COLUMN members_can_assign');
    await db.exec('ALTER TABLE mcp_servers DROP COLUMN when_to_use_json');
    await db.exec('ALTER TABLE mcp_servers DROP COLUMN give_to_new_channels');
    await db.exec('DROP TABLE workspace_cross_posts');
    await db.exec('DROP TABLE channel_cross_posts');
    await db.exec('DROP TABLE channel_schedules');
    await db.exec('DROP TABLE channel_budgets');
    await db.exec('DROP TABLE workspace_budgets');
    await db.exec('DROP TABLE feedback_reports');
    await db.exec('DROP TABLE feedback_grants');
    await db.exec('ALTER TABLE answer_feedback DROP COLUMN reason');
    await db.exec('DROP TABLE channel_skills');
    await db.exec('DROP TABLE skills');
    await db.exec('DROP TABLE channel_webhook_deliveries');
    await db.exec('DROP TABLE channel_webhooks');
    await db.exec('DROP TABLE mcp_reviewed_inventory');
    await db.exec('DROP TABLE coding_model_assignments');
    await db.exec('DROP TABLE planning_model_assignments');
    await db.exec('ALTER TABLE tool_instances DROP COLUMN note');
    await db.exec('ALTER TABLE channels DROP COLUMN is_test');
    await db.exec('ALTER TABLE admin_users DROP COLUMN admin');
    await db.exec('ALTER TABLE admin_users DROP COLUMN last_login_at');
    await db.query(
      `DELETE FROM schema_migrations WHERE id IN (${[name, ...later].map(() => '?').join(',')})`,
      name,
      ...later,
    );
    await db.query("INSERT INTO installations(team_id,updated_at) VALUES ('TUPGRADE',1)");
    for (const id of ['populated', 'empty', 'failed', 'pending']) {
      await db.query(
        `INSERT INTO mcp_servers(id,team_id,slug,label,endpoint,mode,allowed_json,
        denied_json,endpoint_revision,grant_generation,config_revision,created_at,updated_at,created_by,updated_by)
        VALUES (?,'TUPGRADE',?,'Example','https://example.invalid','custom','[]','[]',1,1,1,1,1,'test','test')`,
        id,
        id,
      );
      if (id !== 'pending')
        await db.query(
          'INSERT INTO mcp_server_status VALUES (?,?,1)',
          id,
          JSON.stringify({
            ready: id !== 'failed',
            checks: {},
            inventory: id === 'populated' ? [{ name: 'read_example' }] : [],
          }),
        );
    }
    await db.query(
      "INSERT INTO mcp_server_credentials(server_id,bearer_enc) VALUES ('populated','sealed')",
    );
  });
  const docs = () => db.query('SELECT * FROM config_versions ORDER BY version');
  const before = await docs();
  expect(await migrateSettings(db)).toEqual([name, ...later]);
  expect(
    (await db.query('SELECT server_id,names_json FROM mcp_reviewed_inventory ORDER BY server_id'))
      .rows,
  ).toEqual([
    { server_id: 'empty', names_json: '[]' },
    { server_id: 'populated', names_json: '["read_example"]' },
  ]);
  expect(await docs()).toEqual(before);
  // 0028: every server that existed is still given to new channels. One that an
  // older image adds, which does not know the column, is not.
  await db.query(
    `INSERT INTO mcp_servers(id,team_id,slug,label,endpoint,mode,allowed_json,
    denied_json,endpoint_revision,grant_generation,config_revision,created_at,updated_at,created_by,updated_by)
    VALUES ('added','TUPGRADE','added','Example','https://example.invalid','custom','[]','[]',1,1,1,1,1,'test','test')`,
  );
  expect(
    (
      await db.query(
        "SELECT id,give_to_new_channels FROM mcp_servers WHERE team_id='TUPGRADE' ORDER BY id",
      )
    ).rows,
  ).toEqual([
    { id: 'added', give_to_new_channels: 0 },
    { id: 'empty', give_to_new_channels: 1 },
    { id: 'failed', give_to_new_channels: 1 },
    { id: 'pending', give_to_new_channels: 1 },
    { id: 'populated', give_to_new_channels: 1 },
  ]);
  expect(
    (
      await db.query(
        "SELECT actor,target,detail_json FROM audit WHERE action='mcp.newChannels.keep'",
      )
    ).rows.map((row) => ({ ...row, detail_json: JSON.parse(String(row.detail_json)) })),
  ).toEqual([
    {
      actor: 'migration',
      target: 'mcp',
      detail_json: { migration: '0028-mcp-new-channels', servers: 4 },
    },
  ]);
  // 0029: a server from before keeps its Bearer as it was sealed.
  expect((await db.query('SELECT * FROM mcp_server_credentials')).rows).toEqual([
    {
      server_id: 'populated',
      bearer_enc: 'sealed',
      auth_kind: 'bearer',
      token_url: null,
      client_id: null,
    },
  ]);
  expect((await db.query('SELECT DISTINCT when_to_use_json FROM mcp_servers')).rows).toEqual([
    { when_to_use_json: '{}' },
  ]);
  // 0032: only administrators assign the servers that existed, and one an older image adds.
  expect((await db.query('SELECT DISTINCT members_can_assign FROM mcp_servers')).rows).toEqual([
    { members_can_assign: 0 },
  ]);
  // 0030: no server starts with a limit.
  for (const table of ['mcp_usage', 'channel_mcp_limits', 'workspace_mcp_limits'])
    expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
  // 0027: the workspace's cross-posting switch goes with its installation, also
  // when an older image deletes it.
  await db.query("INSERT INTO workspace_cross_posts(team_id,updated_at) VALUES ('TUPGRADE',1)");
  await db.query("DELETE FROM installations WHERE team_id='TUPGRADE'");
  expect((await db.query('SELECT * FROM mcp_reviewed_inventory')).rows).toEqual([]);
  expect((await db.query('SELECT * FROM workspace_cross_posts')).rows).toEqual([]);
}
