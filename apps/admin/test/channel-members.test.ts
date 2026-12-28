import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { newApiToken, Sessions, tokenHash } from '../src/auth.js';
import type { AdminConfig } from '../src/config.js';
import { SlackApi } from '../src/slack.js';
import { AdminStore } from '../src/store.js';

const INTERNAL = 'internal-token-internal-token-internal-token';
const BOT_TOKEN = 'xoxb-fake-team-token';
const TEAM = 'T0123456789';
const CHANNEL = 'C0123456781';
const MEMBER = 'U0123456789';
const SERVERS = `/workspaces/${TEAM}/mcp-servers`;
const TOOLS = `/workspaces/${TEAM}/channels/${CHANNEL}/tools`;

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('what channel members can change', () => {
  let store: AdminStore;
  let config: AdminConfig;
  let base: string;
  let servers: http.Server[];
  let members: Set<string>;
  let calls: string[];
  /** `users.info` of the member, or the error Slack answers. */
  let user: Record<string, unknown> | string;
  /** `conversations.info` of the channel, or the error Slack answers. */
  let info: Record<string, unknown> | string;
  /** `conversations.history` of the channel, or the error Slack answers. */
  let history: Array<Record<string, unknown>> | string;
  /** Runs while Slack is asked, so between the first look at the Save and its transaction. */
  let whileAsked: () => Promise<unknown>;
  let open: string;
  let closed: string;

  beforeEach(async () => {
    servers = [];
    members = new Set([MEMBER]);
    calls = [];
    user = { id: MEMBER, team_id: TEAM };
    whileAsked = async () => undefined;
    history = [];
    info = {
      id: CHANNEL,
      name: 'support',
      is_ext_shared: false,
      is_pending_ext_shared: false,
      is_org_shared: false,
    };
    const slack = await listen(async (req, res) => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      calls.push(method);
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const params = new URLSearchParams(raw);
      const reply = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`)
        return reply({ ok: false, error: 'invalid_auth' });
      if (method === 'users.lookupByEmail')
        return reply(
          params.get('email')?.startsWith('jane') === true
            ? { ok: true, user: { id: MEMBER } }
            : { ok: false, error: 'users_not_found' },
        );
      if (method === 'users.info')
        return reply(typeof user === 'string' ? { ok: false, error: user } : { ok: true, user });
      if (method === 'conversations.history')
        return reply(
          typeof history === 'string'
            ? { ok: false, error: history }
            : { ok: true, messages: history },
        );
      if (method === 'conversations.members')
        return reply({
          ok: true,
          members: params.get('channel') === CHANNEL ? [...members] : [],
          response_metadata: {},
        });
      if (method === 'conversations.info') {
        await whileAsked();
        return reply(
          typeof info === 'string' ? { ok: false, error: info } : { ok: true, channel: info },
        );
      }
      reply({ ok: false, error: 'unknown_method' });
    });
    servers.push(slack.server);
    config = {
      publicUrl: 'https://admin.example.com',
      uiLoginRequired: true,
      passwordLogin: true,
      oidc: {
        issuer: 'https://accounts.example.com',
        clientId: 'client',
        clientSecret: 'secret',
        emailDomains: ['example.com'],
      },
      internalToken: INTERNAL,
      adapterToken: 'a'.repeat(32),
      secretToken: null,
      storeKey: Buffer.alloc(32, 1),
      sessionKey: Buffer.alloc(32, 2),
      slackClientId: 'client-id',
      slackClientSecret: 'client-secret',
      slackApiUrl: `${slack.url}/api/`,
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: null,
      studioUrl: null,
      costRetentionDays: 400,
    };
    store = await AdminStore.open({ path: ':memory:' }, config.storeKey);
    await store.saveInstallation('test', {
      teamId: TEAM,
      teamName: 'Example',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
      botToken: BOT_TOKEN,
      scopes: '',
    });
    await store.setChannel('test', {
      teamId: TEAM,
      channelId: CHANNEL,
      name: 'support',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.mcp.switch('test', true);
    open = await add('open', true);
    closed = await add('closed');
    const app = createApp({ config, store, slack: new SlackApi({ apiUrl: `${slack.url}/api/` }) });
    const started = await listen(app);
    servers.push(started.server);
    base = started.url;
  });

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await store.close();
  });

  const add = async (slug: string, membersCanAssign?: boolean) =>
    (
      await store.mcp.create('test', TEAM, {
        slug,
        label: slug,
        endpoint: 'https://example.invalid/mcp',
        token: 'synthetic-fixture-token',
        ...(membersCanAssign !== undefined && { membersCanAssign }),
      })
    ).id;
  const get = (path: string, cookie: string) =>
    fetch(`${base}${path}`, {
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', cookie },
    });
  const form = (path: string, body: Record<string, string>, cookie: string) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', cookie },
      body: new URLSearchParams(body),
    });
  const member = async (email: string) =>
    `__Host-support_agent_session=${await new Sessions(store, config.sessionKey).create(await store.ssoAccount(email))}`;
  const visitor = async () =>
    (await get(TOOLS, '')).headers
      .getSetCookie()
      .map((line) => line.split(';')[0]!)
      .find((pair) => pair.startsWith('__Host-support_agent_visitor='))!;
  const assigned = () => store.mcp.assignments(TEAM, CHANNEL);
  const assign = async (...ids: string[]) =>
    store.mcp.assign(
      'admin',
      TEAM,
      CHANNEL,
      ids,
      (await store.mcp.assignmentView(TEAM, CHANNEL)).fingerprint,
    );
  const setOpen = (id: string, membersCanAssign: boolean) =>
    store.mcp.update('admin', TEAM, id, { expectedConfigRevision: 1, membersCanAssign });
  const versions = async () => (await store.currentDocument())!.version;
  /** What the page's form carries besides the boxes; an empty fingerprint is left out. */
  const hidden = async (cookie: string) => {
    const html = await (await get(TOOLS, cookie)).text();
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
    const mcpFingerprint = field('mcpFingerprint');
    return { csrf: field('csrf')!, ...(mcpFingerprint !== undefined && { mcpFingerprint }) };
  };
  const tick = (...ids: string[]) => Object.fromEntries(ids.map((id) => [`mcp_${id}`, 'on']));
  /** A Save that must change nothing, neither servers nor the web search ticked with them. */
  const refuses = async (
    cookie: string,
    fields: Record<string, string>,
    status: number,
    reason: string,
  ) => {
    const { instance } = await store.createToolInstance('test', TEAM, {
      kind: 'webSearch',
      label: 'Web search',
    });
    const before = [await assigned(), await versions()];
    const refused = await form(TOOLS, { ...fields, kind_webSearch: instance.id }, cookie);
    expect(refused.status).toBe(status);
    expect(await refused.text()).toContain(reason);
    expect([await assigned(), await versions()]).toEqual(before);
    expect(await store.listChannelTools(TEAM, CHANNEL)).toEqual([]);
  };

  it('lets a member of the Slack channel add and remove an open server, named in the audit log', async () => {
    const cookie = await member('jane@example.com');
    const html = await (await get(TOOLS, cookie)).text();
    expect(html).toMatch(new RegExp(`name="mcp_${open}"\\s+value="on"\\s*/>`));
    expect(html).toMatch(new RegExp(`name="mcp_${closed}"\\s+value="on"\\s+disabled`));
    expect(html.match(/Only admins can add or remove this server\./g)).toHaveLength(1);
    expect(html).toContain('Save changes');
    for (const ids of [[open], []]) {
      const saved = await form(TOOLS, { ...(await hidden(cookie)), ...tick(...ids) }, cookie);
      expect(saved.status).toBe(303);
      expect(await assigned()).toEqual(ids);
      expect((await store.listAudit(1))[0]).toMatchObject({
        actor: 'sso:jane@example.com',
        action: 'mcp.assign',
        detail: { serverIds: ids },
      });
    }
  });

  it('changes only the open server of a hand-made member Save', async () => {
    const cookie = await member('jane@example.com');
    const other = await add('other');
    await assign(closed);
    // Adds an admin-only server and removes another one.
    await form(TOOLS, { ...(await hidden(cookie)), ...tick(open, other) }, cookie);
    expect(await assigned()).toEqual([open, closed].sort());
    await form(TOOLS, { ...(await hidden(cookie)), ...tick(other) }, cookie);
    expect(await assigned()).toEqual([closed]);
  });

  it('asks Slack only when a member Save changes a server', async () => {
    const cookie = await member('jane@example.com');
    await assign(open, closed);
    const fields = await hidden(cookie);
    calls = [];
    for (const extra of [tick(open), { ...tick(open, closed), kind_webSearch: 'none' }]) {
      expect((await form(TOOLS, { ...fields, ...extra }, cookie)).status).toBe(303);
      expect(calls).toEqual([]);
    }
    // A Save that is refused anyway needs no check either.
    await assign(closed);
    expect((await form(TOOLS, fields, cookie)).status).toBe(303);
    await refuses(cookie, { ...fields, ...tick(open) }, 409, 'Someone changed this channel');
    expect(calls).toEqual([]);
    await form(TOOLS, { ...(await hidden(cookie)), ...tick(open) }, cookie);
    expect(calls).toEqual([
      'users.lookupByEmail',
      'conversations.members',
      'users.info',
      'conversations.info',
    ]);
  });

  it('reads the switch and the assignment when it saves, not from the page or before the check', async () => {
    const cookie = await member('jane@example.com');
    // Switched off while Slack is asked: the Save leaves the server alone.
    let fields = { ...(await hidden(cookie)), ...tick(open) };
    whileAsked = () => setOpen(open, false);
    expect((await form(TOOLS, fields, cookie)).status).toBe(303);
    expect(await assigned()).toEqual([]);
    // An admin-only server assigned while Slack is asked: the stale Save is refused and it stays.
    await setOpen(open, true);
    fields = { ...(await hidden(cookie)), ...tick(open) };
    whileAsked = () => assign(closed);
    expect((await form(TOOLS, fields, cookie)).status).toBe(409);
    expect(await assigned()).toEqual([closed]);
    whileAsked = async () => undefined;
    // Opened after the page was shown, where its box was disabled: not taken as unticked.
    fields = { ...(await hidden(cookie)), ...tick(open) };
    await setOpen(closed, true);
    expect((await form(TOOLS, fields, cookie)).status).toBe(409);
    expect(await assigned()).toEqual([closed]);
  });

  it('shows the boxes and the fingerprint of one moment', async () => {
    const cookie = await member('jane@example.com');
    await assign(open);
    // An admin switches the server off right after the page read the fingerprint.
    let read = () => {};
    const switched = new Promise<void>((resolve) => (read = resolve)).then(() =>
      setOpen(open, false),
    );
    const selection = store.mcp.memberSelection.bind(store.mcp);
    vi.spyOn(store.mcp, 'memberSelection').mockImplementationOnce(async (...args) => {
      const result = await selection(...args);
      read();
      await Promise.race([switched, new Promise((resolve) => setTimeout(resolve, 100))]);
      return result;
    });
    const html = await (await get(TOOLS, cookie)).text();
    await switched;
    expect(html).toMatch(new RegExp(`name="mcp_${open}"\\s+value="on"\\s+checked\\s*/>`));
  });

  it('refuses a guest, who sees every server read-only', async () => {
    config.uiLoginRequired = false;
    const cookie = await visitor();
    const html = await (await get(TOOLS, cookie)).text();
    for (const id of [open, closed])
      expect(html).toMatch(new RegExp(`name="mcp_${id}"\\s+value="on"\\s+disabled`));
    expect(html).not.toContain('name="mcpFingerprint"');
    const { fingerprint } = await store.mcp.memberSelection(TEAM, CHANNEL, []);
    await refuses(
      cookie,
      { ...(await hidden(cookie)), mcpFingerprint: fingerprint, ...tick(open) },
      401,
      'sign in to manage MCP servers',
    );
    expect(calls).toEqual([]);
  });

  it('refuses a member who is not in the Slack channel or has no Slack account', async () => {
    const jane = await member('jane@example.com');
    members.clear();
    await refuses(
      jane,
      { ...(await hidden(jane)), ...tick(open) },
      403,
      'Only members of this channel can change its MCP servers.',
    );
    await store.deleteToolInstance('test', (await store.listToolInstances(TEAM))[0]!.id);
    const bob = await member('bob@example.com');
    await refuses(
      bob,
      { ...(await hidden(bob)), ...tick(open) },
      403,
      'No Slack account in this workspace has your email address.',
    );
  });

  it.each([
    ['a restricted account', { is_restricted: true }],
    ['an ultra-restricted account', { is_restricted: true, is_ultra_restricted: true }],
  ])('refuses a Slack guest in the channel: %s', async (_, flags) => {
    const cookie = await member('jane@example.com');
    user = { ...(user as object), ...flags };
    await refuses(
      cookie,
      { ...(await hidden(cookie)), ...tick(open) },
      403,
      'Only full members of the Slack workspace can add or remove MCP servers, not Slack guests.',
    );
  });

  it('refuses the change when Slack does not answer who the member is', async () => {
    const cookie = await member('jane@example.com');
    user = 'internal_error';
    await refuses(
      cookie,
      { ...(await hidden(cookie)), ...tick(open) },
      502,
      'Slack check failed: internal_error.',
    );
  });

  it.each([
    ['is_ext_shared', true],
    ['is_pending_ext_shared', true],
    ['is_org_shared', true],
    ['is_ext_shared', undefined],
  ])('refuses every member in a shared channel (%s: %s)', async (flag, value) => {
    const cookie = await member('jane@example.com');
    info = { ...(info as object), [flag]: value };
    await refuses(
      cookie,
      { ...(await hidden(cookie)), ...tick(open) },
      403,
      'in a channel shared beyond the workspace',
    );
  });

  it.each([
    ['channel_not_found', 403, 'Slack does not show this channel to the app.'],
    ['internal_error', 502, 'Slack check failed: internal_error.'],
  ])('refuses the change when Slack answers %s', async (error, status, reason) => {
    const cookie = await member('jane@example.com');
    info = error;
    await refuses(cookie, { ...(await hidden(cookie)), ...tick(open) }, status, reason);
  });

  it('lets only admins change the switch, and an API token assign without a Slack check', async () => {
    const cookie = await member('jane@example.com');
    const { csrf } = await hidden(cookie);
    const change = { csrf, expectedConfigRevision: '1', membersCanAssign: 'on' };
    const refused = await form(`${SERVERS}/${closed}/channel-members`, change, cookie);
    expect(refused.status).toBe(401);
    const api = (path: string, method: string, headers: Record<string, string>, body: unknown) =>
      fetch(`${base}/api/installations/${TEAM}${path}`, {
        method,
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const patch = { expectedConfigRevision: 1, membersCanAssign: true };
    const asMember = await api(`/mcp-servers/${closed}`, 'PATCH', { cookie }, patch);
    expect([401, 403]).toContain(asMember.status);
    expect((await store.mcp.detail(TEAM, closed)).server.membersCanAssign).toBe(false);
    const token = newApiToken();
    await store.createApiToken('test', 'ci', tokenHash(token));
    const bearer = { authorization: `Bearer ${token}` };
    const patched = await api(`/mcp-servers/${closed}`, 'PATCH', bearer, patch);
    expect(await patched.json()).toMatchObject({
      server: { membersCanAssign: true, configRevision: 1 },
    });
    await setOpen(closed, false);
    const { fingerprint } = await store.mcp.assignmentView(TEAM, CHANNEL);
    const put = { serverIds: [closed], fingerprint };
    const path = `/channels/${CHANNEL}/mcp-servers`;
    expect((await api(path, 'PUT', bearer, put)).status).toBe(200);
    expect(await assigned()).toEqual([closed]);
    expect(calls).toEqual([]);
  });

  describe('trusted bots', () => {
    const SETTINGS = `/workspaces/${TEAM}/channels/${CHANNEL}/settings`;
    const BOTS = `${SETTINGS}/trusted-bots`;
    const OTHER = 'C0123456782';
    const trusted = async () => (await store.installation(TEAM))!.trustedBotSenders;
    const refusesTrust = async (cookie: string, reason: string) => {
      const before = [await trusted(), await versions()];
      const csrf = (await hidden(cookie)).csrf;
      for (const [path, body] of [
        [BOTS, { csrf, botId: 'B0FEED' }],
        [`${BOTS}/B0ALERT/delete`, { csrf }],
      ] as const) {
        const refused = await form(path, body, cookie);
        expect(refused.headers.get('location')).toBe(`${SETTINGS}#trusted-bots`);
        expect(await (await get(SETTINGS, cookie)).text()).toContain(reason);
      }
      expect([await trusted(), await versions()]).toEqual(before);
    };

    beforeEach(async () => {
      await store.setTrustedBotSenders('test', TEAM, [
        { botId: 'B0ALERT', channelIds: [CHANNEL, OTHER] },
        { botId: 'B0EVERY', channelIds: [], allChannels: true },
      ]);
      history = [
        { ts: '6.0', bot_id: 'B0FEED' },
        { ts: '5.0', bot_id: 'B0FEED', bot_profile: { name: '<Feed>' }, username: 'Other' },
        { ts: '4.0', bot_id: 'B0ALERT', bot_profile: { name: 'Alerts' } },
        { ts: '3.0', bot_id: 'B0BOT', bot_profile: { name: 'Assistant' } },
        { ts: '2.0', user: MEMBER, text: 'hello' },
        { ts: '1.0', bot_id: 'B0QUIET' },
      ];
    });

    it('lets a member trust a bot that posted and stop trusting it, only for this channel', async () => {
      const cookie = await member('jane@example.com');
      const html = await (await get(SETTINGS, cookie)).text();
      expect(html).toContain('name="botId" value="B0FEED"');
      expect(html).toContain('name="botId" value="B0QUIET"');
      for (const botId of ['B0ALERT', 'B0EVERY', 'B0BOT'])
        expect(html).not.toContain(`name="botId" value="${botId}"`);
      expect(html).toContain('&lt;Feed&gt; <span class="id">B0FEED</span>');
      expect(html).toContain('Alerts <span class="id">B0ALERT</span>');
      expect(html).toContain(`action="${BOTS}/B0ALERT/delete"`);
      expect(html).not.toContain(`action="${BOTS}/B0EVERY/delete"`);

      const csrf = (await hidden(cookie)).csrf;
      const added = await form(BOTS, { csrf, botId: 'B0FEED' }, cookie);
      expect(added.headers.get('location')).toBe(`${SETTINGS}#trusted-bots`);
      const removed = await form(`${BOTS}/B0ALERT/delete`, { csrf }, cookie);
      expect(removed.status).toBe(303);
      expect(await trusted()).toEqual([
        { botId: 'B0ALERT', channelIds: [OTHER] },
        { botId: 'B0EVERY', channelIds: [], allChannels: true },
        { botId: 'B0FEED', channelIds: [CHANNEL] },
      ]);
      expect((await store.listAudit(1))[0]).toMatchObject({
        actor: 'sso:jane@example.com',
        action: 'installation.trustedBotSenders',
      });

      await form(BOTS, { csrf, botId: 'B0ALERT' }, cookie);
      await form(`${BOTS}/B0FEED/delete`, { csrf }, cookie);
      await form(BOTS, { csrf, botId: 'B0EVERY' }, cookie);
      await form(`${BOTS}/B0EVERY/delete`, { csrf }, cookie);
      expect(await trusted()).toEqual([
        { botId: 'B0ALERT', channelIds: [OTHER, CHANNEL] },
        { botId: 'B0EVERY', channelIds: [], allChannels: true },
      ]);
      const before = await trusted();
      for (const botId of ['B0BOT', 'nonsense', ''])
        expect((await form(BOTS, { csrf, botId }, cookie)).status).toBe(303);
      expect(await trusted()).toEqual(before);
    });

    it('keeps what an admin changes while Slack is asked', async () => {
      const cookie = await member('jane@example.com');
      const { csrf } = await hidden(cookie);
      const everywhere = [{ botId: 'B0ALERT', channelIds: [], allChannels: true as const }];
      whileAsked = () => store.setTrustedBotSenders('test', TEAM, everywhere);
      await form(`${BOTS}/B0ALERT/delete`, { csrf }, cookie);
      whileAsked = async () => undefined;
      expect(await trusted()).toEqual(everywhere);
      expect((await store.listAudit(1))[0]).toMatchObject({ actor: 'test' });
      expect(await (await get(SETTINGS, cookie)).text()).toContain(
        'This bot is trusted in all channels.',
      );
      whileAsked = () => store.setTrustedBotSenders('test', TEAM, []);
      await form(BOTS, { csrf, botId: 'B0FEED' }, cookie);
      expect(await trusted()).toEqual([{ botId: 'B0FEED', channelIds: [CHANNEL] }]);
    });

    it('refuses anyone the channel rules leave out, and changes nothing', async () => {
      const cookie = await member('jane@example.com');
      members.clear();
      await refusesTrust(cookie, 'Only members of this channel can change its trusted bots.');
      members.add(MEMBER);
      user = { id: MEMBER, team_id: TEAM, is_restricted: true };
      await refusesTrust(cookie, 'can add or remove trusted bots, not Slack guests.');
      user = 'internal_error';
      await refusesTrust(cookie, 'Slack check failed: internal_error.');
      user = { id: MEMBER, team_id: TEAM };
      info = { ...(info as object), is_ext_shared: true };
      await refusesTrust(cookie, 'Only admins can add or remove trusted bots in a channel shared');
    });

    it('lets an admin trust a bot in a shared channel without a Slack check', async () => {
      await store.createAdmin('test', 'alice', 'unused');
      const session = await new Sessions(store, config.sessionKey).create(
        (await store.adminByName('alice'))!,
      );
      const cookie = `__Host-support_agent_session=${session}`;
      const { csrf } = await hidden(cookie);
      info = { ...(info as object), is_ext_shared: true };
      calls = [];
      await form(BOTS, { csrf, botId: 'B0FEED' }, cookie);
      expect(calls).toEqual([]);
      expect(await trusted()).toContainEqual({ botId: 'B0FEED', channelIds: [CHANNEL] });
    });

    it('shows a guest the trusted bots only and refuses their change', async () => {
      config.uiLoginRequired = false;
      const cookie = await visitor();
      calls = [];
      const html = await (await get(SETTINGS, cookie)).text();
      expect(html).toContain('B0ALERT');
      expect(html).not.toContain('B0FEED');
      expect(html).not.toContain(BOTS);
      expect(calls).not.toContain('conversations.history');
      const before = await trusted();
      const csrf = (await hidden(cookie)).csrf;
      expect((await form(BOTS, { csrf, botId: 'B0FEED' }, cookie)).status).toBe(401);
      expect((await form(`${BOTS}/B0ALERT/delete`, { csrf }, cookie)).status).toBe(401);
      expect(await trusted()).toEqual(before);
    });

    it('renders the settings when Slack does not list the messages', async () => {
      history = 'internal_error';
      const page = await get(SETTINGS, await member('jane@example.com'));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('Slack did not list the bots that posted here.');
      expect(html).toContain('B0ALERT');
    });
  });
});
