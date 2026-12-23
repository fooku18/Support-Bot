import { AdminStore } from '/app/apps/admin/dist/store.js';
import { ChannelCommands } from '/app/apps/admin/dist/channel-commands.js';
import { hashPassword, login, Sessions, tokenHash } from '/app/apps/admin/dist/auth.js';

const target = process.argv[2];
const config = target.startsWith('postgres') ? { connectionString: target } : { path: target };
const key = Buffer.from('a1'.repeat(32), 'hex');
const lostKey = Buffer.from('b2'.repeat(32), 'hex');
const admin = 'casey';
const [team, second, unpaired] = ['T0123456789', 'T0000000002', 'T0000000003'];
const [alerts, secret, quiet, general, gone] = [
  'C0123456789',
  'G0123456789',
  'C0000000003',
  'C0000000004',
  'C0000000009',
];
const user = 'U0123456789';
const colleague = 'U0000000002';

const store = await AdminStore.open(config, key);

const pair = (into, teamId, teamName, botToken) =>
  into.saveInstallation(admin, {
    teamId,
    teamName,
    botUserId: `U${teamId.slice(1)}`,
    botId: `B${teamId.slice(1)}`,
    botToken,
    scopes: 'chat:write,channels:history',
  });
await pair(store, team, 'Example', 'synthetic-bot-token-of-example');
await pair(store, second, 'Second <Team>', 'synthetic-bot-token-of-second');

const channel = (teamId, channelId, name, enabled, isPrivate = false) =>
  store.setChannel(admin, { teamId, channelId, name, isPrivate, botMember: true, enabled });
await channel(team, alerts, 'alerts', true);
await channel(team, secret, 'private-team', true, true);
await channel(team, quiet, 'quiet', false);
await channel(second, general, 'general', true);
await channel(team, gone, 'gone', true);
await store.setChannelTest(admin, team, secret, true);

const models = ['opus', 'sonnet', 'haiku', 'retired'];
await store.setWorkspacePrompt(admin, team, 'Answer in English.\nName your sources.');
await store.setWorkspaceModel(admin, team, 'sonnet', models, 'medium', 'opus', 'haiku');
const change = async (channelId, settings) =>
  store.setChannelSettings(
    admin,
    team,
    channelId,
    (await store.channelSettings(team, channelId)).fingerprint,
    settings,
    models,
  );
await change(alerts, {
  model: 'opus',
  planningModel: 'sonnet',
  codingModel: 'retired',
  effort: 'high',
  prompt: 'Look at Datadog first. ✓',
  autoReplies: false,
  newThreads: true,
});
await store.setWorkspaceCrossPost(admin, team, true);
await store.setTrustedBotSenders(admin, team, [
  { botId: 'B0000000001', channelIds: [alerts, secret] },
  { botId: 'B0000000002', channelIds: [], allChannels: true },
]);

const tool = async (into, teamId, input) =>
  (await into.createToolInstance(admin, teamId, input)).instance.id;
const tools = {
  gitlab: await tool(store, team, {
    kind: 'gitlab',
    label: 'Main GitLab',
    host: 'gitlab.example.com',
    credential: 'synthetic-gitlab-token',
  }),
  atlassian: await tool(store, team, {
    kind: 'atlassian',
    label: 'Wiki and tickets',
    host: 'example.atlassian.net',
    settings: {
      cloudId: '01234567-89ab-cdef-0123-456789abcdef',
      email: 'bot@example.com',
      operations: ['getJiraIssue', 'searchJiraIssues'],
    },
    credential: { jira: 'synthetic-jira-token', confluence: 'synthetic-confluence-token' },
  }),
  datadog: await tool(store, team, {
    kind: 'datadog',
    label: 'Datadog EU',
    host: 'datadoghq.eu',
    settings: { toolsets: 'core,apm', denyTools: ['search_datadog_rum_events'] },
    credential: 'synthetic-datadog-token',
  }),
  cloudflare: await tool(store, team, {
    kind: 'cloudflare',
    label: 'Cloudflare',
    settings: { accountId: '0123456789abcdef0123456789abcdef', zones: ['example.com'] },
    credential: 'synthetic-cloudflare-token',
  }),
  slack: await tool(store, team, { kind: 'slack', label: 'Slack' }),
  webSearch: await tool(store, team, { kind: 'webSearch', label: 'Search' }),
  webFetch: await tool(store, team, { kind: 'webFetch', label: 'Pages' }),
  optimizely: await tool(store, team, {
    kind: 'optimizely',
    label: 'Experiments',
    credential: 'synthetic-optimizely-token',
  }),
  opsgenie: await tool(store, team, { kind: 'opsgenie', label: 'On call' }),
  codeMode: await tool(store, team, { kind: 'codeMode', label: 'Code Mode' }),
};
await store.updateToolInstance(admin, tools.gitlab, { note: 'Our own projects only.' });
await store.setChannelTools(admin, team, alerts, tools);
await store.setChannelTools(admin, team, secret, { gitlab: tools.gitlab, slack: tools.slack });
await store.setChannelTools(admin, team, gone, { gitlab: tools.gitlab });
await store.updateToolInstance(admin, tools.optimizely, { status: 'disabled' });
await store.recordToolStatus('cli-runtime', [
  { instanceId: tools.gitlab, state: 'ready', toolsCount: 12, credentialVersion: 1 },
  { instanceId: tools.datadog, state: 'error', detail: '401', credentialVersion: 1 },
]);
await store.audit('cli-runtime', 'tool.secret.read', tools.gitlab, { credentialVersion: 1 });
await store.audit('adapter', 'installation.token.read', team);
const port = await tool(store, second, {
  kind: 'gitlab',
  label: 'Old GitLab',
  host: 'gitlab.example.com',
  credential: 'synthetic-old-gitlab-token',
});
await store.setChannelTools(admin, second, general, { gitlab: port });
await store.run("UPDATE tool_instances SET host = 'gitlab.example.com:8443' WHERE id = ?", port);

const webhook = async (name, secretText) =>
  store.createWebhook(admin, {
    teamId: team,
    channelId: alerts,
    name,
    instructions: `Say what ${name} reports.`,
    creatorUserId: user,
    secretHash: tokenHash(secretText),
  });
const build = await webhook('Build', 'synthetic-secret-of-build-0123456789-abcdef');
const off = await webhook('Off', 'synthetic-secret-of-off-0123456789-abcdefgh');
await store.updateWebhook(admin, team, alerts, off.id, { enabled: false });
await store.recordWebhookDelivery(build.id, '{"status":"failed"}', 'application/json', {
  perWebhook: 20,
  total: 100,
});
const schedule = (name, cron) =>
  store.createSchedule(admin, {
    teamId: team,
    channelId: alerts,
    name,
    instructions: `Report ${name}.`,
    cron,
    timezone: 'Europe/Berlin',
    creatorUserId: user,
  });
await schedule('open alerts', '0 9 * * 1-5');
await schedule('the day', '@daily');
const paused = await schedule('paused', '30 7 * * MON#1');
await store.updateSchedule(admin, team, alerts, paused.id, { enabled: false });

const commands = new ChannelCommands(store, () => models);
let sent = Math.floor(Date.now() / 1000) + 5;
const say = (text, threadTs, userId = user) =>
  commands.execute({
    teamId: team,
    channelId: alerts,
    userId,
    messageTs: `${sent++}.000100`,
    ...(threadTs ? { threadTs } : {}),
    text: `<@U0123456789> ${text}`,
  });
await say('!memory remember Deploys happen on Tuesday.');
await say('!memory remember The cache is <b>Redis</b>.', '1760000000.000200');
await say('!memory remember Wrong.');
await say('!memory replace #2 The cache is Valkey.', undefined, colleague);
await say('!memory delete #3');
await say('!config');
const report = async (text, threadTs) => {
  const { grant } = await say('!feedback', threadTs);
  await commands.feedbackReport(grant, team, user, text, Date.now() + 60_000);
};
await report('The answers are too long.', '1760000000.000200');
await report('Two lines\nof praise.');
await say('!feedback a draft nobody sends');

const skill = async (body) => (await store.skills.create(admin, team, body)).skill.id;
await skill({
  slug: 'release-notes',
  description: 'Write release notes.',
  instructions: 'List what changed.',
  scope: 'all_channels',
});
const chosen = await skill({
  slug: 'incident',
  description: 'Handle an incident.',
  instructions: 'Ask for the time first.',
});
await skill({
  slug: 'alert-triage',
  description: 'Sort an alert.',
  instructions: 'Look at the monitor.',
  channelId: alerts,
});
await skill({
  slug: 'unused',
  description: 'Off.',
  instructions: 'Nothing.',
  enabled: false,
});
await store.skills.assign(
  admin,
  team,
  alerts,
  [chosen],
  (await store.skills.assignmentView(team, alerts)).fingerprint,
);

await store.setBudget(admin, team, null, 50_000);
await store.setBudget(admin, team, alerts, 1_250);

await store.mcp.switch(admin, true);
const docs = await store.mcp.create(admin, team, {
  slug: 'docs',
  label: 'Docs',
  endpoint: 'https://mcp.example.com/docs',
  token: 'synthetic-mcp-bearer',
  giveToNewChannels: true,
});
const shop = await store.mcp.create(admin, team, {
  slug: 'shop',
  label: 'Shop',
  endpoint: 'https://shop.example.com/mcp',
  authKind: 'client_credentials',
  tokenUrl: 'https://shop.example.com/token',
  clientId: 'lumi',
  clientSecret: 'synthetic-client-secret',
});
const offered = (name, classification) => ({
  name,
  classification,
  reason: classification === 'blocked' ? 'it changes something' : null,
  schemaHash: classification === 'blocked' ? null : tokenHash(name),
  inputSchemaBytes: 40,
});
await store.mcp.report(docs.id, {
  configRevision: 1,
  ready: true,
  detail: null,
  checks: { initialize: 'passed', toolsList: 'passed' },
  inventory: [
    offered('search_docs', 'read_only'),
    offered('delete_draft', 'name_blocked'),
    offered('drop_all', 'blocked'),
  ],
});
await store.mcp.update(admin, team, docs.id, {
  expectedConfigRevision: 1,
  expectedEndpointRevision: 1,
  mode: 'custom',
  allowed: [{ name: 'search_docs', schemaHash: tokenHash('search_docs') }],
  denied: [],
  whenToUse: { search_docs: 'Questions about the product.' },
});
await store.mcp.assign(
  admin,
  team,
  alerts,
  [docs.id, shop.id],
  (await store.mcp.assignmentView(team, alerts)).fingerprint,
);
await store.mcpLimits.set(admin, team, docs.id, null, 'search_docs', 100);
await store.mcpLimits.set(admin, team, docs.id, alerts, 'search_docs', 10);
await store.mcpLimits.reserve(docs.id, { teamId: team, channelId: alerts, tool: 'search_docs' });
await store.audit('cli-runtime', 'mcp.token.read', docs.id);

const password = 'correct horse battery';
await store.createAdmin('cli', admin, await hashPassword(password));
await store.createAdmin('cli', 'former', await hashPassword('another long password'));
await store.setAdminDisabled(admin, (await store.adminByName('former')).id, true);
const sessions = new Sessions(store, Buffer.from('c3'.repeat(32), 'hex'));
await sessions.create((await login(store, admin, password)).admin);
await login(store, admin, 'a wrong password');
const colleagues = await store.ssoAccount('colleague@example.com');
await store.ssoAccount('member@example.com');
await store.setAdminRole(admin, colleagues.id, true);
await store.saveOauthState('synthetic-nonce', Date.now() + 600_000);
await store.createApiToken('cli', 'deploy', tokenHash('cat_synthetic-deploy'));
await store.createApiToken('cli', 'deploy', tokenHash('cat_synthetic-deploy-again'));

const day = Date.UTC(2026, 11, 1);
const run = '00000000-0000-4000-8000-000000000001';
const later = '00000000-0000-4000-8000-000000000002';
const at = {
  instance: 'synthetic',
  teamId: team,
  channelId: alerts,
  requesterUserId: user,
  mode: 'answer',
  model: 'claude-opus-5-6',
  route: 'anthropic',
  connection: 'anthropic',
};
let rows = 0;
const id = () => `00000000-0000-4000-9000-${String(++rows).padStart(12, '0')}`;
const request = (completedAt, more = {}) => ({
  ...at,
  id: id(),
  completedAt,
  rootTs: '1760000000.000200',
  runId: run,
  runSeq: 0,
  attempt: 1,
  status: 200,
  durationMs: 1500,
  outcome: 'completed',
  inputTokens: 1000,
  outputTokens: 200,
  ...more,
});
const step = (completedAt, estimateUsd, more = {}) => ({
  ...at,
  id: id(),
  completedAt,
  runId: run,
  estimateUsd,
  ...more,
});
await store.recordCostRows({
  requests: [
    request(day + 1_000),
    request(day + 2_000, {
      status: 529,
      outcome: 'failed',
      inputTokens: null,
      outputTokens: null,
    }),
    request(day + 3_000),
    request(day + 4_000, { runId: later, rootTs: null, requesterUserId: null }),
    request(day + 5_000, { mode: 'studio', teamId: null, channelId: null, rootTs: null }),
  ],
  steps: [
    step(day + 1_000, 0.25),
    step(day + 3_000, 0.5),
    step(day + 4_000, null, { runId: later }),
    step(day + 86_400_000, 0.125, { runId: later }),
    step(day + 5_000, 4, { mode: 'studio', teamId: null, channelId: null }),
  ],
});
await store.recordFeedback({
  runId: run,
  userId: user,
  teamId: team,
  channelId: alerts,
  rootTs: '1760000000.000200',
  answerTs: '1760000001.000300',
  vote: 'down',
  reason: 'too_long',
});

await store.deleteChannel(admin, team, gone);
await store.run(
  'INSERT INTO model_assignments (team_id, channel_id, model_key, updated_at) VALUES (?, ?, ?, ?)',
  team,
  gone,
  'opus',
  Date.now(),
);
await store.close();

const lost = await AdminStore.open(config, lostKey);
await pair(lost, unpaired, 'Third', 'synthetic-bot-token-of-third');
await tool(lost, unpaired, {
  kind: 'optimizely',
  label: 'Lost',
  credential: 'synthetic-lost-token',
});
await lost.run(
  'DELETE FROM config_versions WHERE version < (SELECT MAX(version) FROM config_versions)',
);
await lost.close();
