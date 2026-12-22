import { verifyReviewedInventoryUpgrade } from './helpers/mcp-upgrade.js';
import { SettingsDatabase } from '../src/database.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { baselineSchema, SETTINGS_MIGRATIONS } from '../src/migrations.js';
import { AdminStore } from '../src/store.js';

const KEY = Buffer.alloc(32, 7);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function file(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'admin-migrations-'));
  dirs.push(dir);
  return path.join(dir, 'admin.sqlite');
}

function preRunnerStore(target: string, seed = ''): void {
  const db = new DatabaseSync(target);
  db.exec(baselineSchema('sqlite'));
  db.exec(`CREATE TABLE run_limits (
    id INTEGER PRIMARY KEY CHECK (id = 1), limits_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO run_limits VALUES (1, '{}', 1);`);
  db.exec(seed);
  db.close();
}

function read<T>(target: string, sql: string): T[] {
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

const schema = (target: string) =>
  read<{ name: string; sql: string }>(
    target,
    "SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name <> 'sqlite_sequence' ORDER BY name",
  );
const applied = (target: string) =>
  read<{ id: string; applied_at: number }>(
    target,
    'SELECT id, applied_at FROM schema_migrations ORDER BY id',
  );

describe('settings migrations', () => {
  it('lists append-only IDs in order', () => {
    const names = SETTINGS_MIGRATIONS.map((migration) => migration.name);
    expect(names.slice(0, 4)).toEqual([
      '0001-baseline',
      '0002-drop-run-limits',
      '0003-remove-retired-tool-kinds',
      '0004-clear-optimizely-projects',
    ]);
    expect([...names].sort()).toEqual(names);
    for (const name of names) expect(name).toMatch(/^\d{4}-[a-z0-9-]+$/);
  });

  it('applies every migration to a new store and nothing on reopen', async () => {
    const target = file();
    await (await AdminStore.open({ path: target }, KEY)).close();
    const first = applied(target);
    expect(first.map((row) => row.id)).toEqual(SETTINGS_MIGRATIONS.map((m) => m.name));
    await (await AdminStore.open({ path: target }, KEY)).close();
    expect(applied(target)).toEqual(first);
  });

  it('backfills reviewed names from the previous SQLite schema', async () => {
    const target = file();
    await (await AdminStore.open({ path: target }, KEY)).close();
    const db = new SettingsDatabase({ path: target });
    try {
      await verifyReviewedInventoryUpgrade(db);
    } finally {
      await db.close();
    }
  });

  it('moves budgets of the first budget schema into the workspace and channel tables', async () => {
    const target = file();
    const store = await AdminStore.open({ path: target }, KEY);
    await store.saveInstallation('fixture', {
      teamId: 'T0123456789',
      teamName: 'Example',
      botUserId: 'U0BOT000001',
      botId: 'B0BOT000002',
      botToken: 'xoxb-budget-fixture',
      scopes: '',
    });
    await store.setChannel('fixture', {
      teamId: 'T0123456789',
      channelId: 'C0123456789',
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.close();
    // The store as the first version of 0022 left it, with a budget of a deleted channel.
    const db = new DatabaseSync(target);
    db.exec(`DROP TABLE mcp_usage; DROP TABLE channel_mcp_limits; DROP TABLE workspace_mcp_limits;
      ALTER TABLE mcp_servers DROP COLUMN members_can_assign;
      ALTER TABLE mcp_servers DROP COLUMN when_to_use_json;
      ALTER TABLE mcp_servers DROP COLUMN give_to_new_channels;
      DROP TABLE workspace_cross_posts; DROP TABLE channel_cross_posts; DROP TABLE channel_schedules; DROP TABLE channel_budgets; DROP TABLE workspace_budgets;
      CREATE TABLE cost_budgets (team_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        monthly_cents INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (team_id, channel_id));
      INSERT INTO cost_budgets VALUES ('T0123456789', '', 5000, 1), ('T0123456789', 'C0123456789', 29, 1),
        ('T0123456789', 'C0UNSAVED', 7, 1);
      ALTER TABLE skills DROP COLUMN channel_id;
      ALTER TABLE mcp_server_credentials DROP COLUMN auth_kind;
      ALTER TABLE mcp_server_credentials DROP COLUMN token_url;
      ALTER TABLE mcp_server_credentials DROP COLUMN client_id;
      DELETE FROM schema_migrations WHERE id IN ('0023-split-cost-budgets', '0024-channel-schedules',
        '0025-channel-owned-skills', '0026-channel-cross-posts', '0027-workspace-cross-posts',
        '0028-mcp-new-channels', '0029-mcp-client-credentials',
        '0030-mcp-daily-limits', '0031-mcp-when-to-use', '0032-mcp-members-can-assign');`);
    db.close();
    const upgraded = await AdminStore.open({ path: target }, KEY);
    try {
      expect(await upgraded.budget('T0123456789', null)).toBe(5000);
      expect(await upgraded.budget('T0123456789', 'C0123456789')).toBe(29);
      expect(await upgraded.budget('T0123456789', 'C0UNSAVED')).toBeNull();
      const audit = (await upgraded.listAudit(20)).filter(
        (entry) => entry.action === 'channel.budget.drop',
      );
      expect(audit.map((entry) => [entry.actor, entry.target, entry.detail])).toEqual([
        [
          'migration',
          'T0123456789',
          {
            migration: '0023-split-cost-budgets',
            budgets: [{ channelId: 'C0UNSAVED', monthlyCents: 7 }],
          },
        ],
      ]);
    } finally {
      await upgraded.close();
    }
    const fresh = file();
    await (await AdminStore.open({ path: fresh }, KEY)).close();
    expect(schema(target)).toEqual(schema(fresh));
  });

  it('starts the workspace cross-posting switch off and clears the per-channel switches, audited', async () => {
    const target = file();
    const store = await AdminStore.open({ path: target }, KEY);
    for (const teamId of ['T0123456789', 'T0SECOND']) {
      await store.saveInstallation('fixture', {
        teamId,
        teamName: 'Example',
        botUserId: 'U0BOT000001',
        botId: 'B0BOT000002',
        botToken: 'xoxb-cross-post-fixture',
        scopes: '',
      });
      for (const channelId of ['C0123456789', 'C0SECOND'])
        await store.setChannel('fixture', {
          teamId,
          channelId,
          name: 'alerts',
          isPrivate: false,
          botMember: true,
          enabled: true,
        });
    }
    await store.close();
    // The store as 0026 left it, with per-channel switches on in one workspace.
    const db = new DatabaseSync(target);
    db.exec(`DROP TABLE mcp_usage; DROP TABLE channel_mcp_limits; DROP TABLE workspace_mcp_limits;
      ALTER TABLE mcp_servers DROP COLUMN members_can_assign;
      ALTER TABLE mcp_servers DROP COLUMN when_to_use_json;
      ALTER TABLE mcp_servers DROP COLUMN give_to_new_channels;
      DROP TABLE workspace_cross_posts;
      INSERT INTO channel_cross_posts VALUES ('T0123456789', 'C0SECOND', 1), ('T0123456789', 'C0123456789', 1);
      ALTER TABLE mcp_server_credentials DROP COLUMN auth_kind;
      ALTER TABLE mcp_server_credentials DROP COLUMN token_url;
      ALTER TABLE mcp_server_credentials DROP COLUMN client_id;
      DELETE FROM schema_migrations WHERE id IN ('0027-workspace-cross-posts', '0028-mcp-new-channels', '0029-mcp-client-credentials',
        '0030-mcp-daily-limits', '0031-mcp-when-to-use', '0032-mcp-members-can-assign');`);
    db.close();
    const upgraded = await AdminStore.open({ path: target }, KEY);
    try {
      expect(await upgraded.listCrossPostWorkspaces()).toEqual([]);
      expect(await upgraded.workspaceCrossPost('T0123456789')).toBe(false);
      const audit = (await upgraded.listAudit(20)).filter(
        (entry) => entry.action === 'channel.crossPost.clear',
      );
      expect(audit.map((entry) => [entry.actor, entry.target, entry.detail])).toEqual([
        [
          'migration',
          'T0123456789',
          { migration: '0027-workspace-cross-posts', channels: ['C0123456789', 'C0SECOND'] },
        ],
      ]);
      const compiled = (await upgraded.currentDocument())!.toolAssignments;
      expect(compiled).toHaveLength(4);
      expect(compiled.every((row) => !row.crossPost)).toBe(true);
    } finally {
      await upgraded.close();
    }
    // The old table stays for an older image, empty, so a rollback starts off too.
    expect(read(target, 'SELECT * FROM channel_cross_posts')).toEqual([]);
    expect(read(target, 'SELECT * FROM workspace_cross_posts')).toEqual([]);
  });

  it('keeps the Bearer token of an MCP server added before client credentials existed', async () => {
    const target = file();
    const store = await AdminStore.open({ path: target }, KEY);
    await store.saveInstallation('fixture', {
      teamId: 'T0123456789',
      teamName: 'Example',
      botUserId: 'U0BOT000001',
      botId: 'B0BOT000002',
      botToken: 'xoxb-mcp-fixture',
      scopes: '',
    });
    const server = await store.mcp.create('fixture', 'T0123456789', {
      slug: 'example',
      label: 'Example',
      endpoint: 'https://mcp.example.org/mcp',
      token: 'synthetic-bearer-value',
    });
    await store.mcp.switch('fixture', true);
    await store.close();
    const db = new DatabaseSync(target);
    db.exec(`DROP TABLE mcp_usage; DROP TABLE channel_mcp_limits; DROP TABLE workspace_mcp_limits;
      ALTER TABLE mcp_servers DROP COLUMN members_can_assign;
      ALTER TABLE mcp_servers DROP COLUMN when_to_use_json;
      ALTER TABLE mcp_server_credentials DROP COLUMN auth_kind;
      ALTER TABLE mcp_server_credentials DROP COLUMN token_url;
      ALTER TABLE mcp_server_credentials DROP COLUMN client_id;
      DELETE FROM schema_migrations WHERE id IN ('0029-mcp-client-credentials', '0030-mcp-daily-limits', '0031-mcp-when-to-use', '0032-mcp-members-can-assign');`);
    db.close();
    const upgraded = await AdminStore.open({ path: target }, KEY);
    try {
      expect(await upgraded.mcp.detail('T0123456789', server.id)).toMatchObject({
        server,
        auth: { kind: 'bearer' },
      });
      expect(await upgraded.mcp.accessToken(server.id, server.configRevision)).toMatchObject({
        accessToken: 'synthetic-bearer-value',
      });
    } finally {
      await upgraded.close();
    }
  });

  it('upgrades a store created before migrations to the schema of a new store', async () => {
    const fresh = file();
    await (await AdminStore.open({ path: fresh }, KEY)).close();
    const old = file();
    preRunnerStore(old);
    expect(schema(old).some((row) => row.name === 'run_limits')).toBe(true);
    await (await AdminStore.open({ path: old }, KEY)).close();
    expect(schema(old)).toEqual(schema(fresh));
    expect(applied(old).map((row) => row.id)).toEqual(SETTINGS_MIGRATIONS.map((m) => m.name));
  });

  it('drops the retired access columns and tables and keeps the installations', async () => {
    const target = file();
    preRunnerStore(
      target,
      `INSERT INTO installations (team_id, status, last_seen_at, updated_at)
         VALUES ('T0', 'whitelisted', 1, 1);
       CREATE TABLE blocked_members (team_id TEXT NOT NULL, channel_id TEXT NOT NULL,
         user_id TEXT NOT NULL, PRIMARY KEY (team_id, channel_id, user_id));
       CREATE TABLE channel_users (team_id TEXT NOT NULL, channel_id TEXT NOT NULL,
         user_id TEXT NOT NULL, PRIMARY KEY (team_id, channel_id, user_id));
       INSERT INTO channel_users VALUES ('T1', 'C1', 'U0OLD');`,
    );
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      await store.saveInstallation('fixture', {
        teamId: 'T1',
        teamName: 'Workspace',
        botUserId: 'UBOT',
        botId: 'B1',
        botToken: 'xoxb-migration-fixture',
        scopes: '',
      });
      await store.setChannel('fixture', {
        teamId: 'T1',
        channelId: 'C1',
        name: 'fixture',
        isPrivate: false,
        botMember: true,
        enabled: true,
      });
    } finally {
      await store.close();
    }
    const reopened = await AdminStore.open({ path: target }, KEY);
    try {
      const policy = (await reopened.currentDocument())!.authorizationPolicy;
      expect(policy.bindings).toEqual([{ workspace: 'T1', channels: ['C1'], roles: ['user'] }]);
      expect(JSON.stringify(policy)).not.toContain('U0OLD');
    } finally {
      await reopened.close();
    }
    expect(read(target, 'SELECT team_id FROM installations ORDER BY team_id')).toEqual([
      { team_id: 'T0' },
      { team_id: 'T1' },
    ]);
    const installations = schema(target).find((row) => row.name === 'installations')?.sql;
    expect(installations).not.toContain('status');
    expect(installations).not.toContain('last_seen_at');
    expect(
      schema(target).filter((row) => ['blocked_members', 'channel_users'].includes(row.name)),
    ).toEqual([]);
  });

  it('adds the test flag to saved channels as off and keeps their state', async () => {
    const target = file();
    preRunnerStore(
      target,
      `INSERT INTO installations (team_id, status, updated_at) VALUES ('T1', 'whitelisted', 1);
       INSERT INTO channels (team_id, channel_id, name, is_private, enabled, bot_member, updated_at)
         VALUES ('T1', 'C1', 'alerts', 1, 1, 1, 1);`,
    );
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      expect(await store.channel('T1', 'C1')).toEqual({
        teamId: 'T1',
        channelId: 'C1',
        name: 'alerts',
        isPrivate: true,
        enabled: true,
        botMember: true,
        isTest: false,
      });
    } finally {
      await store.close();
    }
    expect(read(target, 'SELECT is_test FROM channels')).toEqual([{ is_test: 0 }]);
  });

  it('moves a stored trusted bot sender into the sender list, with an audit row', async () => {
    const target = file();
    preRunnerStore(
      target,
      `INSERT INTO installations (team_id, status, trusted_bot_sender_json, updated_at) VALUES
         ('T0', 'whitelisted', '{"botId":"BA","userId":"UA","channelIds":["C1","C2"]}', 1),
         ('T1', 'whitelisted', '{"botId":"BB","userId":"UB","channelId":"C3"}', 1),
         ('T2', 'whitelisted', NULL, 1),
         ('T3', 'whitelisted', '{"botId":"BC","userId":"UC"}', 1);`,
    );
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      expect(
        Object.fromEntries(
          (await store.listInstallations()).map((row) => [row.teamId, row.trustedBotSenders]),
        ),
      ).toEqual({
        T0: [{ botId: 'BA', channelIds: ['C1', 'C2'] }],
        T1: [{ botId: 'BB', channelIds: ['C3'] }],
        T2: [],
        T3: [],
      });
      const audit = (await store.listAudit(10)).filter(
        (row) => row.action === 'installation.trustedBotSenders',
      );
      expect(
        audit
          .map((row) => [row.actor, row.target, (row.detail as { migration: string }).migration])
          .sort(),
      ).toEqual([
        ['migration', 'T0', '0008-trusted-bot-senders'],
        ['migration', 'T1', '0008-trusted-bot-senders'],
        ['migration', 'T3', '0008-trusted-bot-senders'],
      ]);
    } finally {
      await store.close();
    }
  });

  it('removes tool kinds retired before the migration list, with an audit row', async () => {
    const target = file();
    preRunnerStore(
      target,
      `INSERT INTO tool_instances (id, team_id, kind, label, host, settings_json, credential_enc,
         credential_ver, status, created_at, updated_at) VALUES
         ('ti_files', 'T1', 'files', 'Task files', NULL, '{}', NULL, 0, 'enabled', 1, 1),
         ('ti_gitlab', 'T1', 'gitlab', 'GitLab', 'gitlab.example.test', '{}', NULL, 0, 'enabled', 1, 1);
       INSERT INTO tool_instance_status VALUES ('ti_files', 'ready', '', NULL, 0, 'r', 1);
       INSERT INTO channel_tools VALUES
         ('T1', 'C1', 'files', 'ti_files', 1),
         ('T1', 'C2', 'localExec', 'ti_gone', 1),
         ('T1', 'C1', 'gitlab', 'ti_gitlab', 1);`,
    );
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      expect((await store.listToolInstances('T1')).map((row) => row.id)).toEqual(['ti_gitlab']);
      expect(await store.all('SELECT kind FROM channel_tools ORDER BY kind')).toEqual([
        { kind: 'gitlab' },
      ]);
      expect(await store.all('SELECT instance_id FROM tool_instance_status')).toEqual([]);
      const audit = (await store.listAudit(10)).find((row) => row.action === 'tool.kind.remove');
      expect(audit).toMatchObject({
        actor: 'migration',
        detail: {
          migration: '0003-remove-retired-tool-kinds',
          kinds: ['files', 'localExec'],
          instances: ['ti_files'],
          assignments: 2,
        },
      });
    } finally {
      await store.close();
    }
  });

  it('clears stored Optimizely project lists once, with an audit row', async () => {
    const target = file();
    preRunnerStore(
      target,
      `INSERT INTO tool_instances (id, team_id, kind, label, host, settings_json, credential_enc,
         credential_ver, status, created_at, updated_at) VALUES
         ('ti_opt', 'T1', 'optimizely', 'Optimizely', NULL,
          '{"projects":[{"name":"Web shop","projectId":"1001"}]}', NULL, 0, 'enabled', 1, 1),
         ('ti_new', 'T1', 'optimizely', 'Optimizely 2', NULL, '{}', NULL, 0, 'enabled', 1, 1);`,
    );
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      expect(
        Object.fromEntries(
          (await store.listToolInstances('T1')).map((row) => [row.id, row.settings]),
        ),
      ).toEqual({ ti_new: {}, ti_opt: {} });
      const audit = (await store.listAudit(10)).find(
        (row) => row.action === 'tool.settings.normalize',
      );
      expect(audit).toMatchObject({
        actor: 'migration',
        detail: {
          migration: '0004-clear-optimizely-projects',
          instances: ['ti_opt'],
          dropped: ['projects'],
        },
      });
    } finally {
      await store.close();
    }
  });

  it('ignores, without deleting, tool kinds a later image added', async () => {
    const target = file();
    await (await AdminStore.open({ path: target }, KEY)).close();
    const db = new DatabaseSync(target);
    db.exec(`INSERT INTO tool_instances (id, team_id, kind, label, host, settings_json,
        credential_enc, credential_ver, status, created_at, updated_at)
        VALUES ('ti_00000000000000ff', 'T1', 'laterKind', 'Later', NULL, '{}', NULL, 0, 'enabled', 1, 1);
      INSERT INTO channel_tools VALUES ('T1', 'C1', 'laterKind', 'ti_00000000000000ff', 1);
      INSERT INTO schema_migrations VALUES ('9999-from-a-later-image', 1);`);
    db.close();
    const store = await AdminStore.open({ path: target }, KEY);
    try {
      expect(await store.listToolInstances('T1')).toEqual([]);
      expect(await store.listChannelTools('T1')).toEqual([]);
      expect(await store.toolInstance('ti_00000000000000ff')).toBeNull();
      expect(JSON.stringify(await store.currentDocument())).not.toContain('laterKind');
      expect(await store.all("SELECT id FROM tool_instances WHERE kind = 'laterKind'")).toEqual([
        { id: 'ti_00000000000000ff' },
      ]);
    } finally {
      await store.close();
    }
  });

  it('opens a store ahead of the image and refuses one with a gap', async () => {
    const ahead = file();
    await (await AdminStore.open({ path: ahead }, KEY)).close();
    const db = new DatabaseSync(ahead);
    db.exec("INSERT INTO schema_migrations VALUES ('9999-from-a-later-image', 1)");
    db.close();
    await (await AdminStore.open({ path: ahead }, KEY)).close();

    db.open();
    db.exec("DELETE FROM schema_migrations WHERE id = '0002-drop-run-limits'");
    db.close();
    await expect(AdminStore.open({ path: ahead }, KEY)).rejects.toThrow(
      'settings migrations out of order',
    );
  });
});

it('opens a legacy workspace for repair without publishing an oversized configuration', async () => {
  const target = file();
  const legacyPrompt = '界'.repeat(4000);
  preRunnerStore(
    target,
    `INSERT INTO installations(team_id,status,updated_at) VALUES ('T1','whitelisted',1);
    INSERT INTO prompt_assignments VALUES ('T1','','${legacyPrompt}',1);` +
      Array.from(
        { length: 100 },
        (_, i) =>
          `INSERT INTO channels(team_id,channel_id,enabled,updated_at) VALUES ('T1','C${i}',1,1);`,
      ).join('\n'),
  );
  const store = await AdminStore.open({ path: target }, KEY);
  try {
    expect(await store.mcp.enabled()).toBe(false);
    expect(await store.promptAssignment('T1', null)).toBe(legacyPrompt);
    const fallback = await store.currentDocument();
    expect(fallback).toMatchObject({ installations: [], toolAssignments: [] });
    const doc = await store.setWorkspacePrompt('test', 'T1', 'Shorter instructions');
    expect(doc.toolAssignments).toHaveLength(100);
    expect(doc.toolAssignments.every((c) => !Object.hasOwn(c, 'mcpServers'))).toBe(true);
    expect(doc.version).toBe(fallback!.version + 1);
    expect(Buffer.byteLength(JSON.stringify(doc))).toBeLessThanOrEqual(2 ** 20);
  } finally {
    await store.close();
  }
});
