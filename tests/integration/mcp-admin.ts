import { createApp } from '../../apps/admin/src/app.js';
import { SlackApi } from '../../apps/admin/src/slack.js';
import { AdminStore } from '../../apps/admin/src/store.js';

export const ACTOR = 'fixture';
export const TEAM = 'T1';
export const CHANNEL = 'C1';

/** The real admin application on an empty store, with one workspace and one enabled channel. */
export async function mcpAdmin(tokens: { internalToken: string; secretToken: string }) {
  const db = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
  await db.saveInstallation(ACTOR, {
    teamId: TEAM,
    teamName: 'Team',
    botId: 'B1',
    botUserId: 'U1',
    scopes: '',
    botToken: 'fixture',
  });
  await db.setChannel(ACTOR, {
    teamId: TEAM,
    channelId: CHANNEL,
    name: 'test',
    enabled: true,
    isPrivate: false,
    botMember: true,
  });
  const app = createApp({
    store: db,
    slack: new SlackApi({ apiUrl: 'http://unused.invalid' }),
    log: () => {},
    config: {
      publicUrl: 'https://admin.example',
      uiLoginRequired: true,
      passwordLogin: true,
      oidc: null,
      ...tokens,
      adapterToken: 'a'.repeat(32),
      storeKey: Buffer.alloc(32, 7),
      sessionKey: Buffer.alloc(32, 2),
      slackClientId: 'fixture',
      slackClientSecret: 'fixture',
      slackApiUrl: 'http://unused.invalid',
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: { keys: ['model'], defaultKey: 'model' },
      studioUrl: null,
      costRetentionDays: 400,
    },
  });
  return {
    db,
    app,
    /** Gives the channel exactly this server. */
    assign: async (id: string) =>
      db.mcp.assign(
        ACTOR,
        TEAM,
        CHANNEL,
        [id],
        (await db.mcp.assignmentView(TEAM, CHANNEL)).fingerprint,
      ),
  };
}
