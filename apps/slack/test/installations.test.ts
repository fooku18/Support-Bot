/**
 * Workspace installations from the admin service: the registry against a
 * fake admin internal API and a fake Slack Web API (both node:http on
 * 127.0.0.1), unknown-workspace handling at the receiver, and per-team
 * routing of intake, delivery and context history.
 */

import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { compileDocument } from '../../admin/src/compile.js';
import { decideMention } from '../src/intake.js';
import {
  adminStaleAfterMs,
  InstallationRegistry,
  type InstallationRegistryOptions,
} from '../src/installations.js';
import type { StageLogger } from '../src/logger.js';
import { handleEnvelope } from '../src/receiver.js';

const ADAPTER_TOKEN = 'a'.repeat(32);
const ADMIN_TOKEN = 'admin-internal-test-token';
const TOKEN_A = 'xoxb-team-a-secret-token';
const TOKEN_B = 'xoxb-team-b-secret-token';

interface TeamEntry {
  teamId: string;
  teamName: string;
  botUserId: string;
  botId: string;
  trustedBotSenders: { botId: string; channelIds: string[]; allChannels?: true }[];
  installedAt: number | null;
}

const TEAM_A: TeamEntry = {
  teamId: 'TAAA',
  teamName: 'Team A',
  botUserId: 'UBOTA',
  botId: 'BBOTA',
  trustedBotSenders: [],
  installedAt: null,
};
const TEAM_B: TeamEntry = {
  teamId: 'TBBB',
  teamName: 'Team B',
  botUserId: 'UBOTB',
  botId: 'BBOTB',
  trustedBotSenders: [{ botId: 'BAUTO', channelIds: ['CBBB'] }],
  installedAt: null,
};
const DENY_ALL = compileDocument(1, { installations: [], channels: [] }).authorizationPolicy;

interface Listening {
  url: string;
  close(): Promise<void>;
}

async function listen(handler: http.RequestListener): Promise<Listening> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return body;
}

/** Stand-in for the admin service's internal API (see apps/admin/src/app.ts). */
function fakeAdmin() {
  const state = {
    version: 1,
    teams: [] as TeamEntry[],
    tokens: new Map<string, string>([
      [TEAM_A.teamId, TOKEN_A],
      [TEAM_B.teamId, TOKEN_B],
    ]),
    available: true,
    configRequests: [] as Array<{ ifNoneMatch: string | undefined; status: number }>,
    tokenRequests: [] as string[],
    toolAssignments: [] as unknown[],
    skills: [] as unknown[],
    staleHash: false,
  };
  const body = () => ({
    version: state.version,
    installations: state.teams,
    authorizationPolicy: DENY_ALL,
    toolAssignments: state.toolAssignments,
    skills: state.skills,
  });
  const hash = (): string =>
    state.staleHash
      ? 'f'.repeat(64)
      : createHash('sha256').update(JSON.stringify(body())).digest('hex');
  const handler: http.RequestListener = (req, res) => {
    void (async () => {
      await readBody(req);
      if (!state.available) {
        res.writeHead(503).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/internal/config') {
        const etag = `"${hash()}"`;
        const ifNoneMatch = req.headers['if-none-match'];
        if (ifNoneMatch === etag) {
          state.configRequests.push({ ifNoneMatch, status: 304 });
          res.writeHead(304, { etag }).end();
          return;
        }
        state.configRequests.push({ ifNoneMatch, status: 200 });
        res
          .writeHead(200, { 'content-type': 'application/json', etag })
          .end(JSON.stringify({ ...body(), hash: hash() }));
        return;
      }
      const token = /^\/internal\/installations\/([A-Z0-9]+)\/token$/.exec(req.url ?? '');
      if (req.method === 'GET' && token !== null) {
        if (req.headers['x-support-agent-adapter-token'] !== ADAPTER_TOKEN) {
          res.writeHead(403).end();
          return;
        }
        const teamId = token[1] as string;
        state.tokenRequests.push(teamId);
        const listed = state.teams.some((team) => team.teamId === teamId);
        const botToken = state.tokens.get(teamId);
        if (!listed || botToken === undefined) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ teamId, botToken }));
        return;
      }
      res.writeHead(404).end();
    })();
  };
  return { state, hash, handler };
}

/**
 * Fake Slack Web API: identifies the workspace by the bearer token and
 * records every call with that token's team.
 */
function fakeSlackApi() {
  const identities = new Map<string, { team_id: string; user_id: string; bot_id: string }>([
    [TOKEN_A, { team_id: TEAM_A.teamId, user_id: TEAM_A.botUserId, bot_id: TEAM_A.botId }],
    [TOKEN_B, { team_id: TEAM_B.teamId, user_id: TEAM_B.botUserId, bot_id: TEAM_B.botId }],
  ]);
  const calls: Array<{ method: string; team: string; params: URLSearchParams }> = [];
  const replies = new Map<string, Array<Record<string, unknown>>>();
  const handler: http.RequestListener = (req, res) => {
    void (async () => {
      const params = new URLSearchParams(await readBody(req));
      const method = (req.url ?? '').replace(/^\/api\//, '');
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const identity = identities.get(token);
      const send = (body: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (identity === undefined) {
        send({ ok: false, error: 'invalid_auth' });
        return;
      }
      calls.push({ method, team: identity.team_id, params });
      switch (method) {
        case 'conversations.members':
          send({
            ok: true,
            members: ['UHUMAN1', 'UHUMAN2', 'UAUTO', 'WEXTERNAL'],
            response_metadata: {},
          });
          return;
        case 'auth.test':
          send({ ok: true, team: 'fake', ...identity });
          return;
        case 'users.info':
        case 'conversations.info':
          return; // Never answered.
        case 'chat.postEphemeral':
          send({ ok: true, message_ts: '1716235000.000002' });
          return;
        case 'chat.postMessage':
          send({ ok: true, ts: '1716235000.000001', channel: params.get('channel') });
          return;
        case 'conversations.replies':
          send({
            ok: true,
            messages: replies.get(identity.team_id) ?? [],
            response_metadata: {},
          });
          return;
        default:
          send({ ok: false, error: 'unknown_method' });
      }
    })();
  };
  return { identities, calls, replies, handler };
}

function capturingLog(): StageLogger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (message) => lines.push(`info ${message}`),
    warn: (message) => lines.push(`warn ${message}`),
    error: (message) => lines.push(`error ${message}`),
  };
}

describe('installation registry (fake admin service, fake Slack API)', () => {
  let admin: ReturnType<typeof fakeAdmin>;
  let slack: ReturnType<typeof fakeSlackApi>;
  let adminServer: Listening;
  let slackServer: Listening;
  const allLogs: string[] = [];
  const registries: InstallationRegistry[] = [];

  beforeAll(async () => {
    admin = fakeAdmin();
    slack = fakeSlackApi();
    adminServer = await listen((req, res) => admin.handler(req, res));
    slackServer = await listen((req, res) => slack.handler(req, res));
  });

  afterEach(() => {
    for (const registry of registries.splice(0)) registry.stop();
  });

  afterAll(async () => {
    // No token (bot or admin credential) ever reaches a log line.
    const joined = allLogs.join('\n');
    expect(joined).not.toContain('xoxb-');
    expect(joined).not.toContain(ADMIN_TOKEN);
    expect(joined).not.toContain(ADAPTER_TOKEN);
    await adminServer?.close();
    await slackServer?.close();
  });

  function reset(teams: TeamEntry[], version = 1): void {
    const fresh = fakeAdmin();
    Object.assign(admin.state, fresh.state, { teams, version });
    slack.calls.length = 0;
    slack.replies.clear();
  }

  function registry(overrides: Partial<InstallationRegistryOptions> = {}) {
    const log = capturingLog();
    const created = new InstallationRegistry({
      adminUrl: adminServer.url,
      adminToken: ADMIN_TOKEN,
      adapterToken: ADAPTER_TOKEN,
      pollIntervalMs: 60_000,
      slackApiUrl: `${slackServer.url}/api/`,
      log,
      ...overrides,
    });
    registries.push(created);
    return {
      registry: created,
      log,
      sync: async () => {
        await created.syncOnce();
        await created.settled();
        allLogs.push(...log.lines);
      },
    };
  }

  it('syncs the document, verifies each team with auth.test, and revalidates with ETag', async () => {
    reset([TEAM_A, TEAM_B], 7);
    const { registry: reg, log, sync } = registry();
    expect(reg.readiness()).toEqual({
      name: 'admin_config_synced',
      ok: false,
      reason: 'never_evaluated',
    });
    await sync();
    expect(reg.configVersion).toBe(7);
    expect(reg.size).toBe(2);
    expect(reg.readiness()).toEqual({ name: 'admin_config_synced', ok: true });
    expect(admin.state.tokenRequests.sort()).toEqual(['TAAA', 'TBBB']);
    expect(
      slack.calls
        .filter((c) => c.method === 'auth.test')
        .map((c) => c.team)
        .sort(),
    ).toEqual(['TAAA', 'TBBB']);
    // The task-key installation discriminator is the team's bot user.
    expect(reg.get('TAAA')?.identity).toEqual({
      teamId: 'TAAA',
      installationId: 'UBOTA',
      botUserId: 'UBOTA',
      botId: 'BBOTA',
      trustedBotSenders: [],
    });
    expect(reg.get('TBBB')?.identity.trustedBotSenders).toEqual([
      {
        teamId: 'TBBB',
        botId: 'BAUTO',
        channelIds: ['CBBB'],
      },
    ]);
    expect(reg.get('TBBB')?.slack).toMatchObject({ botUserId: 'UBOTB', botId: 'BBOTB' });

    // Unchanged document: 304 with the ETag, no token fetch, no auth.test.
    await sync();
    expect(admin.state.configRequests.at(-1)).toEqual({
      ifNoneMatch: `"${admin.hash()}"`,
      status: 304,
    });
    expect(admin.state.tokenRequests).toHaveLength(2);
    expect(slack.calls.filter((c) => c.method === 'auth.test')).toHaveLength(2);
    expect(log.lines.filter((line) => line.includes('admin config synced'))).toHaveLength(1);
  });

  it('looks names up on a client of their own, so slow lookups delay no other call', async () => {
    reset([TEAM_A]);
    const { registry: reg, sync } = registry();
    await sync();
    const { webClient, receiptWebClient, userNames } = reg.get('TAAA')!.slack;
    let settled = false;
    const names = userNames!(['U1', 'U2', 'U3', 'U4', 'U5']).finally(() => (settled = true));
    await vi.waitFor(() =>
      expect(slack.calls.filter((c) => c.method === 'users.info')).toHaveLength(3),
    );
    await webClient.conversations.members({ channel: 'C1' });
    await receiptWebClient!.conversations.members({ channel: 'C1' });
    expect(settled).toBe(false);
    expect(await names).toEqual({});
    expect(slack.calls.filter((c) => c.method === 'users.info')).toHaveLength(3);
  });

  it('looks topics up on a client of their own, so slow lookups delay no other call', async () => {
    reset([TEAM_A]);
    const { registry: reg, sync } = registry();
    await sync();
    const { webClient, receiptWebClient, channelTopic } = reg.get('TAAA')!.slack;
    const lookups = () => slack.calls.filter((c) => c.method === 'conversations.info');
    let settled = false;
    const topics = Promise.all(['C1', 'C2', 'C3'].map((id) => channelTopic!(id))).finally(
      () => (settled = true),
    );
    await vi.waitFor(() => expect(lookups()).toHaveLength(3));
    await webClient.conversations.members({ channel: 'C1' });
    await receiptWebClient!.conversations.members({ channel: 'C1' });
    expect(settled).toBe(false);
    expect(await topics).toEqual(Array(3).fill({ status: 'unavailable' }));
    expect(lookups()).toHaveLength(3);
  });

  it('never sends the admin credential after a redirect', async () => {
    const seen: string[] = [];
    const elsewhere = await listen((req, res) => {
      seen.push(String(req.headers.authorization));
      res.writeHead(200).end('{}');
    });
    const redirecting = await listen((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/internal/config` }).end();
    });
    try {
      const { registry: reg, sync } = registry({ adminUrl: redirecting.url });
      await expect(sync()).rejects.toThrow('fetch failed');
      expect(seen).toEqual([]);
      expect(reg.readiness().ok).toBe(false);
    } finally {
      await Promise.all([redirecting.close(), elsewhere.close()]);
    }
  });

  it('fetches tokens only for new or re-keyed teams and drops a removed team at once', async () => {
    reset([TEAM_A], 1);
    const { registry: reg, log, sync } = registry();
    await sync();
    const clientA = reg.get('TAAA')?.slack.webClient;
    expect(clientA).toBeDefined();

    admin.state.version = 2;
    admin.state.teams = [TEAM_B];
    await reg.syncOnce();
    // Removal is synchronous with the sync; the new team is set up after.
    expect(reg.get('TAAA')).toBeUndefined();
    await reg.settled();
    allLogs.push(...log.lines);
    expect(reg.get('TBBB')).toBeDefined();
    expect(admin.state.tokenRequests).toEqual(['TAAA', 'TBBB']);

    // A sender change reuses the verified client; a new bot identity re-verifies.
    admin.state.version = 3;
    admin.state.teams = [{ ...TEAM_B, trustedBotSenders: [] }];
    await sync();
    expect(admin.state.tokenRequests).toEqual(['TAAA', 'TBBB']);
    expect(reg.get('TBBB')?.identity.trustedBotSenders).toEqual([]);

    admin.state.version = 4;
    admin.state.teams = [{ ...TEAM_B, botId: 'BNEWBOT' }];
    await sync();
    expect(admin.state.tokenRequests).toEqual(['TAAA', 'TBBB', 'TBBB']);
    // auth.test still reports the old bot: the team stays unusable.
    expect(reg.get('TBBB')).toBeUndefined();
  });

  it('leaves a team unusable when auth.test disagrees with the document, logging IDs only', async () => {
    reset([{ ...TEAM_A, botUserId: 'UIMPOSTOR' }], 1);
    const { registry: reg, log, sync } = registry();
    await sync();
    expect(reg.get('TAAA')).toBeUndefined();
    expect(reg.size).toBe(0);
    const failure = log.lines.find((line) =>
      line.startsWith('error installation unusable team=TAAA'),
    );
    expect(failure).toContain('auth.test identity mismatch');
    expect(failure).toContain('bot_user_id=UBOTA');
    // Not retried on every poll: the back-off applies to the same identity.
    await sync();
    expect(admin.state.tokenRequests).toEqual(['TAAA']);
  });

  it('refuses a document whose trusted bot sender is the application itself', async () => {
    reset([
      {
        ...TEAM_A,
        trustedBotSenders: [{ botId: 'BBOTA', channelIds: ['CAAA'] }],
      },
    ]);
    const { registry: reg } = registry();
    await expect(reg.syncOnce()).rejects.toThrow(/malformed/);
    expect(reg.get('TAAA')).toBeUndefined();
  });

  it('refuses a document whose hash does not match its content', async () => {
    reset([TEAM_A], 1);
    admin.state.staleHash = true;
    const { registry: reg } = registry();
    await expect(reg.syncOnce()).rejects.toThrow(/malformed/);
    expect(reg.configVersion).toBeUndefined();
    expect(reg.get('TAAA')).toBeUndefined();
  });

  it('reads an all channels sender and follows a scope change without fetching the token again', async () => {
    const listed = { ...TEAM_A, trustedBotSenders: [{ botId: 'BAUTO', channelIds: ['CAAA'] }] };
    const everywhere = {
      ...TEAM_A,
      trustedBotSenders: [{ botId: 'BAUTO', channelIds: [], allChannels: true as const }],
    };
    reset([listed], 1);
    const { registry: reg, sync } = registry();
    await sync();
    admin.state.version = 2;
    admin.state.teams = [everywhere];
    await sync();
    expect(reg.configVersion).toBe(2);
    expect(reg.get('TAAA')?.identity.trustedBotSenders).toEqual([
      { teamId: 'TAAA', botId: 'BAUTO', channelIds: [], allChannels: true },
    ]);
    admin.state.version = 3;
    admin.state.teams = [listed];
    await sync();
    expect(reg.get('TAAA')?.identity.trustedBotSenders).toEqual([
      { teamId: 'TAAA', botId: 'BAUTO', channelIds: ['CAAA'] },
    ]);
    expect(admin.state.tokenRequests).toEqual(['TAAA']);
    expect(slack.calls.filter((c) => c.method === 'auth.test')).toHaveLength(1);
  });

  it('rejects a malformed sender scope and keeps the last applied document', async () => {
    const listed = { ...TEAM_A, trustedBotSenders: [{ botId: 'BAUTO', channelIds: ['CAAA'] }] };
    reset([listed], 1);
    const { registry: reg, sync } = registry();
    await sync();
    for (const sender of [
      { botId: 'BAUTO', channelIds: ['CAAA'], allChannels: 'true' },
      { botId: 'BAUTO', channelIds: ['CAAA'], allChannels: false },
      { botId: 'BAUTO', channelIds: ['CAAA'], allChannels: true },
      { botId: 'BAUTO', channelIds: [] },
      { botId: 'BAUTO' },
    ]) {
      admin.state.version += 1;
      admin.state.teams = [{ ...TEAM_A, trustedBotSenders: [sender] }] as unknown as TeamEntry[];
      await expect(reg.syncOnce()).rejects.toThrow(/malformed/);
      expect(reg.configVersion).toBe(1);
      expect(reg.get('TAAA')?.identity.trustedBotSenders).toEqual([
        { teamId: 'TAAA', botId: 'BAUTO', channelIds: ['CAAA'] },
      ]);
    }
  });

  it('knows the channels that answer new threads from the last applied document', async () => {
    reset([TEAM_A], 1);
    admin.state.toolAssignments = compileDocument(1, {
      installations: [TEAM_A],
      channels: ['CON', 'COFF'].map((channelId) => ({
        teamId: 'TAAA',
        channelId,
        enabled: true,
        name: channelId.toLowerCase(),
      })),
      newThreadChannels: [{ teamId: 'TAAA', channelId: 'CON' }],
    }).toolAssignments;
    const { registry: reg, sync } = registry();
    await sync();
    expect(reg.answersNewThreads('TAAA', 'CON')).toBe(true);
    expect(reg.answersNewThreads('TAAA', 'COFF')).toBe(false);
    expect(reg.answersNewThreads('TBBB', 'CON')).toBe(false);
    admin.state.version = 2;
    admin.state.toolAssignments = [];
    await reg.syncOnce();
    expect(reg.answersNewThreads('TAAA', 'CON')).toBe(false);
  });

  it("applies the workspace's cross-posting switch to its enabled public channels only", async () => {
    reset([TEAM_A], 1);
    const compiled = (version: number, crossPostWorkspaces: string[]) =>
      compileDocument(version, {
        installations: [TEAM_A],
        channels: [
          { teamId: 'TAAA', channelId: 'CPUB1', enabled: true, isPrivate: false },
          { teamId: 'TAAA', channelId: 'CPUB2', enabled: true, isPrivate: false },
          { teamId: 'TAAA', channelId: 'CPRIV', enabled: true, isPrivate: true },
          { teamId: 'TAAA', channelId: 'COFF', enabled: false, isPrivate: false },
        ],
        crossPostWorkspaces,
      }).toolAssignments;
    admin.state.toolAssignments = compiled(1, []);
    const { registry: reg, sync } = registry();
    expect(reg.crossPosts('TAAA', 'CPUB1')).toBe(false);
    await sync();
    // Off by default.
    for (const channel of ['CPUB1', 'CPUB2', 'CPRIV', 'COFF'])
      expect(reg.crossPosts('TAAA', channel)).toBe(false);
    admin.state.version = 2;
    admin.state.toolAssignments = compiled(2, ['TAAA']);
    await reg.syncOnce();
    expect(reg.crossPosts('TAAA', 'CPUB1')).toBe(true);
    expect(reg.crossPosts('TAAA', 'CPUB2')).toBe(true);
    expect(reg.crossPosts('TAAA', 'CPRIV')).toBe(false);
    expect(reg.crossPosts('TAAA', 'COFF')).toBe(false);
    expect(reg.crossPosts('TBBB', 'CPUB1')).toBe(false);
    // Turning it off stops every channel of the workspace with the next sync.
    admin.state.version = 3;
    admin.state.toolAssignments = compiled(3, []);
    await reg.syncOnce();
    for (const channel of ['CPUB1', 'CPUB2', 'CPRIV', 'COFF'])
      expect(reg.crossPosts('TAAA', channel)).toBe(false);
  });

  it('accepts a document without installations and rejects a malformed one', async () => {
    reset([], 1);
    const { registry: reg, sync } = registry();
    await sync();
    expect(reg.configVersion).toBe(1);
    expect(reg.size).toBe(0);
    expect(reg.readiness().ok).toBe(true);

    admin.state.version = 2;
    admin.state.teams = [{ ...TEAM_A, botId: 'not-a-bot' }];
    await expect(reg.syncOnce()).rejects.toThrow(/malformed/);
    // The last applied document stays in force.
    expect(reg.configVersion).toBe(1);
  });

  it('reports readiness stale once no sync succeeded within the bound', async () => {
    reset([], 1);
    let now = 1_000_000;
    const { registry: reg, sync } = registry({ pollIntervalMs: 2_000, now: () => now });
    await sync();
    expect(adminStaleAfterMs(2_000)).toBe(60_000);
    expect(adminStaleAfterMs(30_000)).toBe(90_000);
    now += 60_000;
    expect(reg.synced).toBe(true);
    now += 1;
    expect(reg.readiness()).toEqual({ name: 'admin_config_synced', ok: false, reason: 'stale' });
    admin.state.available = false;
    await expect(reg.syncOnce()).rejects.toThrow(/HTTP 503/);
    expect(reg.synced).toBe(false);
    admin.state.available = true;
    await sync();
    expect(reg.synced).toBe(true);
  });

  it('acks events from an unknown team and never intakes them', async () => {
    reset([TEAM_A], 1);
    const { registry: reg, sync } = registry();
    await sync();
    const intake = vi.fn(async () => undefined);
    const interaction = vi.fn(async () => undefined);
    const ack = vi.fn(async () => undefined);
    const deps = {
      appToken: 'unused',
      installations: reg,
      intake,
      interaction,
      log: { info() {}, warn() {}, error() {} },
    };
    const mention = (teamId: string, eventId: string) => ({
      type: 'events_api',
      ack,
      body: {
        type: 'event_callback',
        team_id: teamId,
        event_id: eventId,
        event: {
          type: 'app_mention',
          user: 'UHUMAN1',
          channel: 'C0123456789',
          ts: '1716234567.111111',
        },
      },
    });
    await handleEnvelope(mention('TUNKNOWN', 'Ev1'), deps);
    await handleEnvelope(
      { type: 'interactive', ack, body: { type: 'block_actions', team: { id: 'TUNKNOWN' } } },
      deps,
    );
    expect(ack).toHaveBeenCalledTimes(2);
    expect(intake).not.toHaveBeenCalled();
    expect(interaction).not.toHaveBeenCalled();
    expect(slack.calls.filter((call) => call.method === 'chat.postEphemeral')).toEqual([]);
    // A paired team reaches intake.
    await handleEnvelope(mention('TAAA', 'Ev2'), deps);
    expect(intake).toHaveBeenCalledOnce();
  });

  it('routes two paired teams to their own identities and Slack clients', async () => {
    reset([TEAM_A, TEAM_B], 1);
    const { registry: reg, sync } = registry();
    await sync();

    const accepted: Array<{ installationId: string; teamId: string }> = [];
    const deps = {
      appToken: 'unused',
      installations: reg,
      intake: async (
        event: Parameters<typeof decideMention>[0],
        _eventId: string | undefined,
        installation: { identity: Parameters<typeof decideMention>[1] },
      ) => {
        const decision = decideMention(event, installation.identity);
        if (decision.kind === 'accept') accepted.push(decision.request);
      },
      log: { info() {}, warn() {}, error() {} },
    };
    for (const [team, channel] of [
      ['TAAA', 'CAAA'],
      ['TBBB', 'CBBB'],
    ] as const) {
      await handleEnvelope(
        {
          type: 'events_api',
          ack: async () => undefined,
          body: {
            type: 'event_callback',
            team_id: team,
            event: { type: 'app_mention', user: 'UHUMAN1', channel, ts: '1716234567.111111' },
          },
        },
        deps,
      );
    }
    expect(accepted.map((r) => [r.installationId, r.teamId])).toEqual([
      ['UBOTA', 'TAAA'],
      ['UBOTB', 'TBBB'],
    ]);

    // Slack Connect's outer team can be the actor's home workspace. Route
    // by the recipient installation, then verify its channel roster.
    await handleEnvelope(
      {
        type: 'events_api',
        ack: async () => undefined,
        body: {
          type: 'event_callback',
          team_id: 'TEXTERNAL',
          authorizations: [{ team_id: 'TAAA' }],
          event: {
            type: 'app_mention',
            user: 'WEXTERNAL',
            channel: 'CAAA',
            ts: '1716234567.333333',
          },
        },
      },
      deps,
    );
    expect(accepted.at(-1)).toMatchObject({
      installationId: 'UBOTA',
      teamId: 'TAAA',
      userId: 'WEXTERNAL',
    });
  });

  it('accepts compiled skills in the admin document', async () => {
    reset([TEAM_A], 1);
    const compiled = compileDocument(1, {
      installations: [TEAM_A],
      channels: [{ teamId: 'TAAA', channelId: 'CAAA', enabled: true, name: 'triage' }],
      skills: [
        {
          id: 'sk-0000000000000001',
          teamId: 'TAAA',
          slug: 'triage',
          description: 'Triage checklist',
          instructions: 'Check metrics first.',
          scope: 'all_channels',
          enabled: true,
        },
      ],
    });
    expect(compiled.skills).toHaveLength(1);
    admin.state.toolAssignments = compiled.toolAssignments;
    admin.state.skills = compiled.skills;
    const { registry: reg, sync } = registry();
    await sync();
    expect(reg.synced).toBe(true);
    expect(reg.get('TAAA')?.identity.teamId).toBe('TAAA');
  });
});
