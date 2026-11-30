/** Populate a disposable settings database for the reopen test. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { AdminStore } from '../../src/store.js';
import { ChannelCommands } from '../../src/channel-commands.js';
import { hashPassword, tokenHash } from '../../src/auth.js';

export const LEGACY_BLOCKED_MEMBERS_TABLE = `CREATE TABLE IF NOT EXISTS blocked_members (
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, channel_id, user_id)
)`;

export async function createSettingsFixture(file: string, key: Buffer): Promise<void> {
  if (existsSync(file)) throw new Error('Supply a new fixture path.');
  const store = await AdminStore.open({ path: file }, key);
  try {
    await store.createAdmin(
      'fixture',
      'operator',
      await hashPassword('synthetic fixture password'),
    );
    await store.createApiToken('fixture', 'automation', tokenHash('synthetic-fixture-api-token'));
    await store.createSession(
      'fixture-session',
      (await store.adminByName('operator'))!.id,
      'fixture-csrf',
      4e12,
    );
    await store.saveInstallation('fixture', {
      teamId: 'T1',
      teamName: 'Fixture workspace',
      botUserId: 'UBOT',
      botId: 'B1',
      botToken: 'xoxb-synthetic-fixture',
      scopes: 'app_mentions:read,chat:write',
    });
    await store.updateInstallation('fixture', 'T1', { status: 'whitelisted' });
    await store.setTrustedBotSender('fixture', 'T1', {
      userId: 'UTEST',
      botId: 'BTEST',
      channelIds: ['C1'],
    });
    await store.setChannel('fixture', {
      teamId: 'T1',
      channelId: 'C1',
      name: 'fixture',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.setWorkspaceModel('fixture', 'T1', 'sonnet', ['sonnet', 'opus']);
    await store.setWorkspacePrompt('fixture', 'T1', 'Workspace fixture prompt.');
    await store.setChannelSettings(
      'fixture',
      'T1',
      'C1',
      (await store.channelSettings('T1', 'C1')).fingerprint,
      { model: 'opus', prompt: 'Channel fixture prompt.', autoReplies: false },
      ['sonnet', 'opus'],
    );
    const { instance } = await store.createToolInstance('fixture', 'T1', {
      kind: 'gitlab',
      label: 'Fixture GitLab',
      host: 'gitlab.example.test',
      credential: `glpat-${randomBytes(16).toString('hex')}`,
    });
    await store.assignTool('fixture', 'T1', 'C1', 'gitlab', instance.id);
    const commands = new ChannelCommands(store, () => ['sonnet', 'opus']);
    await commands.execute({
      teamId: 'T1',
      channelId: 'C1',
      userId: 'U1',
      messageTs: `${Math.floor(Date.now() / 1000) + 1}.000001`,
      eventId: 'EvFixture',
      text: '<@UBOT> !memory remember Fixture memory.',
    });
    await store.audit('fixture', 'fixture.retained', 'settings');
    const runLimits = {
      maxToolCalls: 17,
      maxCostUsd: 10,
      maxActiveMinutes: 30,
      pauseWaitMinutes: 30,
      toolTimeoutMs: 60_000,
      maxOutputBytes: 200_000,
    };
    await store.run(
      `CREATE TABLE IF NOT EXISTS run_limits (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        limits_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    await store.run(
      'INSERT INTO run_limits (id, limits_json, updated_at) VALUES (1, ?, ?)',
      JSON.stringify(runLimits),
      Date.now(),
    );
    await store.run(LEGACY_BLOCKED_MEMBERS_TABLE);
    await store.run(
      'INSERT INTO blocked_members (team_id, channel_id, user_id, display_name, updated_at) VALUES (?, ?, ?, ?, ?)',
      'T1',
      'C1',
      'UBLOCKED',
      'Blocked',
      Date.now(),
    );
    const document = (await store.currentDocument())!;
    const authorizationPolicy = {
      ...document.authorizationPolicy,
      blocked: [{ workspace: 'T1', channel: 'C1', user: 'UBLOCKED' }],
    };
    await store.run(
      'UPDATE config_versions SET compiled_json = ? WHERE version = ?',
      JSON.stringify({ ...document, authorizationPolicy, feedbackIssues: null, runLimits }),
      document.version,
    );
  } finally {
    await store.close();
  }
}
