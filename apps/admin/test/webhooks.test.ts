import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword, Sessions, tokenHash } from '../src/auth.js';
import type { AdminConfig } from '../src/config.js';
import { SlackApi } from '../src/slack.js';
import { AdminStore } from '../src/store.js';

const INTERNAL = 'internal-token-internal-token-internal-token';
const BOT_TOKEN = 'xoxb-fake-team-token';
const TEAM = 'T0123456789';
const CHANNEL = 'C0123456789';
const MEMBER = 'U0123456789';
const HOOKS = `/workspaces/${TEAM}/channels/${CHANNEL}/webhooks`;
const SECRET = 'S'.repeat(43);

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('channel webhooks', () => {
  let store: AdminStore;
  let config: AdminConfig;
  let base: string;
  let servers: http.Server[];
  let members: Set<string>;
  let emails: Map<string, string>;
  let slackCalls: string[];
  let ephemerals: URLSearchParams[];
  let ephemeralError: string | null;
  let logs: string[];

  beforeEach(async () => {
    servers = [];
    members = new Set([MEMBER]);
    emails = new Map([['jane@example.com', MEMBER]]);
    slackCalls = [];
    ephemerals = [];
    ephemeralError = null;
    logs = [];
    const slack = await listen(async (req, res) => {
      const method = (req.url ?? '').split('/').pop() ?? '';
      slackCalls.push(method);
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const params = new URLSearchParams(raw);
      const reply = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${BOT_TOKEN}`)
        return reply({ ok: false, error: 'invalid_auth' });
      if (method === 'users.lookupByEmail') {
        const id = emails.get(params.get('email') ?? '');
        return reply(id ? { ok: true, user: { id } } : { ok: false, error: 'users_not_found' });
      }
      if (method === 'conversations.members')
        return reply({ ok: true, members: [...members], response_metadata: {} });
      if (method === 'chat.postEphemeral') {
        if (ephemeralError) return reply({ ok: false, error: ephemeralError });
        ephemerals.push(params);
        return reply({ ok: true });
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
      codingSecretToken: null,
      storeKey: Buffer.alloc(32, 1),
      sessionKey: Buffer.alloc(32, 2),
      slackClientId: 'client-id',
      slackClientSecret: 'client-secret',
      slackApiUrl: `${slack.url}/api/`,
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: { keys: ['sonnet'], defaultKey: 'sonnet' },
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
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    const app = createApp({
      config,
      store,
      slack: new SlackApi({ apiUrl: `${slack.url}/api/` }),
      log: (line) => logs.push(line),
    });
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

  const get = (path: string, cookie = '') =>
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
  const hook = (
    path: string,
    body: RequestInit['body'] = '{"event":"opened"}',
    headers: Record<string, string> = { 'content-type': 'application/json' },
    method = 'POST',
  ) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'x-forwarded-proto': 'https', ...headers },
      ...(method === 'GET' ? {} : { body }),
    });
  const claim = async () =>
    (
      (await (
        await fetch(`${base}/internal/webhooks/claim`, {
          method: 'POST',
          headers: { authorization: `Bearer ${INTERNAL}` },
        })
      ).json()) as { delivery: Record<string, unknown> | null }
    ).delivery;
  const signIn = async () => {
    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
    return (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  };
  const member = async (email: string) =>
    `__Host-support_agent_session=${await new Sessions(store, config.sessionKey).create(await store.ssoAccount(email))}`;
  const csrfOf = async (cookie: string) =>
    /name="csrf" value="([^"]+)"/.exec(await (await get(HOOKS, cookie)).text())![1]!;
  const added = async (name = 'Alerts', enabled = true, channelId = CHANNEL) => {
    const webhook = await store.createWebhook('test', {
      teamId: TEAM,
      channelId,
      name,
      instructions: 'Summarize the alert.',
      creatorUserId: MEMBER,
      secretHash: tokenHash(SECRET),
    });
    if (!enabled)
      await store.updateWebhook('test', TEAM, channelId, webhook.id, { enabled: false });
    return { ...webhook, path: `/hooks/channel/${webhook.id}.${SECRET}` };
  };

  it('lets a local admin add a webhook as a channel member and shows its URL once', async () => {
    const cookie = await signIn();
    const csrf = await csrfOf(cookie);
    const page = await (await get(HOOKS, cookie)).text();
    expect(page).toContain('Webhooks');
    expect(page).toContain('name="creatorUserId"');
    const fields = { csrf, name: 'Alerts', instructions: 'Summarize the alert.' };
    const refused = await form(HOOKS, fields, cookie);
    expect(refused.status).toBe(303);
    expect(refused.headers.get('location')).toBe(HOOKS);
    expect(await (await get(HOOKS, cookie)).text()).toContain('Enter the Slack user ID');
    expect((await form(HOOKS, { ...fields, creatorUserId: 'U0OUTSIDER' }, cookie)).status).toBe(
      303,
    );
    expect(await (await get(HOOKS, cookie)).text()).toContain('U0OUTSIDER is not a member');
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);

    const created = await form(HOOKS, { ...fields, creatorUserId: MEMBER }, cookie);
    expect(created.status).toBe(200);
    const shown = await created.text();
    expect(shown).toContain('Copy the URL now. It is not shown again.');
    const url =
      /https:\/\/admin\.example\.com\/hooks\/channel\/([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})/.exec(
        shown,
      )!;
    const [webhook] = await store.listWebhooks(TEAM, CHANNEL);
    expect(webhook).toMatchObject({
      id: url[1],
      name: 'Alerts',
      creatorUserId: MEMBER,
      enabled: true,
      createdBy: 'alice',
    });
    const rows = await store.all('SELECT * FROM channel_webhooks');
    expect(rows[0]!.secret_hash).toBe(createHash('sha256').update(url[2]!).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(url[2]);
    const later = await (await get(HOOKS, cookie)).text();
    expect(later).not.toContain(url[2]);
    expect(later).toContain(`Runs as ${MEMBER}`);
    expect((await store.listAudit(5)).find((row) => row.action === 'webhook.create')).toMatchObject(
      { actor: 'alice', target: `${TEAM}/${CHANNEL}` },
    );
    expect((await hook(`/hooks/channel/${url[1]}.${url[2]}`)).status).toBe(202);
  });

  it("checks a single sign-on member's channel membership on every write", async () => {
    const cookie = await member('jane@example.com');
    const csrf = await csrfOf(cookie);
    expect(await (await get(HOOKS, cookie)).text()).not.toContain('name="creatorUserId"');
    const created = await form(
      HOOKS,
      { csrf, name: 'Alerts', instructions: 'Summarize.', creatorUserId: 'U0OTHER' },
      cookie,
    );
    expect(created.status).toBe(200);
    const [webhook] = await store.listWebhooks(TEAM, CHANNEL);
    expect(webhook).toMatchObject({ creatorUserId: MEMBER, createdBy: 'sso:jane@example.com' });
    const path = `${HOOKS}/${webhook!.id}`;
    const writes = [
      () => form(path, { csrf, enabled: 'false' }, cookie),
      () => form(path, { csrf, name: 'Renamed', instructions: 'Other.' }, cookie),
      () => form(`${path}/delete`, { csrf }, cookie),
    ];
    members.delete(MEMBER);
    for (const write of writes) {
      const lookups = slackCalls.filter((call) => call === 'users.lookupByEmail').length;
      expect((await write()).status).toBe(303);
      expect(await (await get(HOOKS, cookie)).text()).toContain(
        'Only members of this channel can change its webhooks.',
      );
      expect(slackCalls.filter((call) => call === 'users.lookupByEmail').length).toBe(lookups + 1);
    }
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([webhook]);
    members.add(MEMBER);
    await writes[0]!();
    expect((await store.listWebhooks(TEAM, CHANNEL))[0]!.enabled).toBe(false);
    await writes[1]!();
    expect((await store.listWebhooks(TEAM, CHANNEL))[0]).toMatchObject({
      name: 'Renamed',
      instructions: 'Other.',
    });
    await writes[2]!();
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);
    expect(
      (await store.listAudit(10))
        .filter((row) => row.action.startsWith('webhook.'))
        .map((row) => [row.actor, row.action]),
    ).toEqual([
      ['sso:jane@example.com', 'webhook.delete'],
      ['sso:jane@example.com', 'webhook.update'],
      ['sso:jane@example.com', 'webhook.disable'],
      ['sso:jane@example.com', 'webhook.create'],
    ]);

    const stranger = await member('sam@example.com');
    await form(HOOKS, { csrf: await csrfOf(stranger), name: 'X', instructions: 'Y' }, stranger);
    expect(await (await get(HOOKS, stranger)).text()).toContain('No Slack account');
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);
  });

  it('refuses webhook writes from guests', async () => {
    config.uiLoginRequired = false;
    config.oidc = null;
    const page = await get(HOOKS);
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
    const html = await page.text();
    expect(html).not.toContain('Add webhook');
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const refused = await form(HOOKS, { csrf, name: 'X', instructions: 'Y' }, cookie);
    expect(refused.status).toBe(401);
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);
  });

  it('queues a delivery of any content type without a session and answers 202', async () => {
    const { path, id } = await added();
    const bodies: Array<[RequestInit['body'], Record<string, string>]> = [
      ['{"event":"opened"}', { 'content-type': 'application/json' }],
      ['[1,2]', { 'content-type': 'application/json' }],
      ['plain text', { 'content-type': 'text/plain; charset=utf-8' }],
      ['a=1&b=2', { 'content-type': 'application/x-www-form-urlencoded' }],
      [new Uint8Array([104, 0, 105]), { 'content-type': 'application/octet-stream' }],
      ['', {}],
    ];
    for (const [body, headers] of bodies) {
      const response = await hook(path, body, headers);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ ok: true });
    }
    const claimed = [];
    for (let delivery = await claim(); delivery !== null; delivery = await claim())
      claimed.push([delivery.body, delivery.contentType]);
    expect(claimed).toHaveLength(6);
    expect(claimed).toEqual(
      expect.arrayContaining([
        ['{"event":"opened"}', 'application/json'],
        ['[1,2]', 'application/json'],
        ['plain text', 'text/plain; charset=utf-8'],
        ['a=1&b=2', 'application/x-www-form-urlencoded'],
        ['h�i', 'application/octet-stream'],
        ['', expect.any(String)],
      ]),
    );
    expect(logs.join('\n')).not.toContain(SECRET);
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it('answers 404 alike for unknown IDs, wrong secrets, switched-off webhooks and other paths', async () => {
    const live = await added();
    const off = await added('Off', false);
    const other = 'O'.repeat(43);
    const paths = [
      `/hooks/channel/${'x'.repeat(12)}.${SECRET}`,
      `/hooks/channel/${live.id}.${other}`,
      off.path,
      `/hooks/${live.id}.${SECRET}`,
      `/hooks/other/${live.id}.${SECRET}`,
      '/hooks/channel/',
      '/hooks',
    ];
    const answers = [];
    for (const path of paths) {
      const response = await hook(path);
      answers.push([response.status, await response.text()]);
    }
    const get404 = await hook(live.path, undefined, {}, 'GET');
    answers.push([get404.status, await get404.text()]);
    await store.setChannel('test', {
      teamId: TEAM,
      channelId: CHANNEL,
      name: 'alerts',
      isPrivate: false,
      botMember: true,
      enabled: false,
    });
    const disabled = await hook(live.path);
    answers.push([disabled.status, await disabled.text()]);
    expect(new Set(answers.map((answer) => JSON.stringify(answer)))).toEqual(
      new Set([JSON.stringify([404, '{"error":"not found"}'])]),
    );
    const plain = await fetch(`${base}${live.path}`, { method: 'POST', body: '{}' });
    expect(plain.status).toBe(403);
    expect(await store.all('SELECT * FROM channel_webhook_deliveries')).toEqual([]);
  });

  it('refuses a body above 64 KiB', async () => {
    const { path } = await added();
    expect(
      (await hook(path, 'x'.repeat(64 * 1024 + 1), { 'content-type': 'text/plain' })).status,
    ).toBe(413);
    expect((await hook(path, 'x'.repeat(64 * 1024), { 'content-type': 'text/plain' })).status).toBe(
      202,
    );
    expect((await claim())!.body).toHaveLength(64 * 1024);
  });

  it('caps pending deliveries per webhook and in total', async () => {
    const hooks = [];
    for (let index = 0; index < 6; index++) hooks.push(await added(`Hook ${index}`));
    for (let index = 0; index < 20; index++) expect((await hook(hooks[0]!.path)).status).toBe(202);
    expect((await hook(hooks[0]!.path)).status).toBe(429);
    for (const { path } of hooks.slice(1, 5))
      for (let index = 0; index < 20; index++) expect((await hook(path)).status).toBe(202);
    expect((await hook(hooks[5]!.path)).status).toBe(429);
    await claim();
    expect((await hook(hooks[5]!.path)).status).toBe(202);
  });

  it('accepts at most 30 deliveries per webhook an hour', async () => {
    const { path } = await added();
    for (let index = 0; index < 30; index++) {
      expect((await hook(path)).status).toBe(202);
      await claim();
    }
    expect((await hook(path)).status).toBe(429);
    const other = await added('Other');
    expect((await hook(other.path)).status).toBe(202);
  });

  it('logs a failed delivery without the secret', async () => {
    const { path, id } = await added();
    vi.spyOn(store, 'recordWebhookDelivery').mockRejectedValueOnce(new Error('broken'));
    expect((await hook(path)).status).toBe(500);
    expect(logs).toEqual([`request failed path=/hooks/channel/${id} reason=Error`]);
  });

  it('claims the oldest delivery once, whatever the state of its channel', async () => {
    const channel = (channelId: string, enabled: boolean) =>
      store.setChannel('test', {
        teamId: TEAM,
        channelId,
        name: channelId,
        isPrivate: false,
        botMember: true,
        enabled,
      });
    await channel('C0SECOND', true);
    const first = await added('First');
    const second = await added('Second', true, 'C0SECOND');
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    const limits = { perWebhook: 20, total: 100 };
    await store.recordWebhookDelivery(first.id, 'a1', 'text/plain', limits);
    await store.recordWebhookDelivery(second.id, 'b1', 'text/plain', limits);
    await store.recordWebhookDelivery(first.id, 'a2', 'text/plain', limits);
    clock.mockRestore();

    const unauthorized = await fetch(`${base}/internal/webhooks/claim`, { method: 'POST' });
    expect(unauthorized.status).toBe(401);
    expect(await claim()).toEqual({
      id: expect.any(String),
      body: 'a1',
      contentType: 'text/plain',
      receivedAt: 1001,
      webhook: {
        id: first.id,
        teamId: TEAM,
        channelId: CHANNEL,
        name: 'First',
        instructions: 'Summarize the alert.',
        creatorUserId: MEMBER,
      },
    });
    await channel('C0SECOND', false);
    expect((await claim())!.body).toBe('b1');
    expect((await claim())!.body).toBe('a2');
    expect(await claim()).toBeNull();

    await store.recordWebhookDelivery(first.id, 'a3', 'text/plain', limits);
    await store.updateWebhook('test', TEAM, CHANNEL, first.id, { enabled: false });
    expect(await store.recordWebhookDelivery(first.id, 'late', 'text/plain', limits)).toBe('gone');
    await store.updateWebhook('test', TEAM, CHANNEL, first.id, { enabled: true });
    expect(await claim()).toBeNull();

    await store.recordWebhookDelivery(first.id, 'a4', 'text/plain', limits);
    const [one, two] = await Promise.all([claim(), claim()]);
    expect([one?.body ?? null, two?.body ?? null].sort()).toEqual(['a4', null]);
    const document = await (
      await fetch(`${base}/internal/config`, { headers: { authorization: `Bearer ${INTERNAL}` } })
    ).text();
    expect(document).not.toContain('First');
    expect(document).not.toContain(first.id);
  });

  describe('managed from a Slack thread', () => {
    const THREAD = '1700000000.000100';
    const manage = async (body: Record<string, unknown>, token = INTERNAL) => {
      const response = await fetch(`${base}/internal/webhooks/manage`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          teamId: TEAM,
          channelId: CHANNEL,
          userId: MEMBER,
          threadTs: THREAD,
          ...body,
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as { webhook: { id: string; enabled: boolean } } & Record<
          string,
          unknown
        >,
      };
    };
    const audits = async () =>
      (
        await store.all("SELECT actor, action FROM audit WHERE action LIKE 'webhook.%' ORDER BY at")
      ).map((row) => `${row.actor} ${row.action}`);

    it('adds a webhook as the requester and sends its URL only to them, in the thread', async () => {
      expect((await manage({ action: 'list' }, 'wrong')).status).toBe(401);
      const added = await manage({
        action: 'add',
        name: 'Deploys',
        instructions: 'Post each deploy.',
      });
      expect(added.status).toBe(200);
      const webhook = added.body.webhook;
      expect(webhook).toEqual({
        id: expect.any(String),
        name: 'Deploys',
        instructions: 'Post each deploy.',
        enabled: true,
        creatorUserId: MEMBER,
      });
      expect(JSON.stringify(added.body)).not.toContain('/hooks/');
      expect(ephemerals).toHaveLength(1);
      const sent = ephemerals[0]!;
      expect([sent.get('channel'), sent.get('user'), sent.get('thread_ts')]).toEqual([
        CHANNEL,
        MEMBER,
        THREAD,
      ]);
      const url = new RegExp(
        `https://admin\\.example\\.com(/hooks/channel/${webhook.id}\\.[A-Za-z0-9_-]{43})`,
      ).exec(sent.get('text') ?? '');
      expect(url).not.toBeNull();
      expect((await hook(url![1]!)).status).toBe(202);
      expect((await manage({ action: 'list' })).body).toEqual({ webhooks: [webhook] });
      expect(await audits()).toEqual([`slack:${TEAM}/${MEMBER} webhook.create`]);
    });

    it('removes a new webhook again when its URL cannot reach the requester', async () => {
      ephemeralError = 'channel_not_found';
      const added = await manage({
        action: 'add',
        name: 'Deploys',
        instructions: 'Post each deploy.',
      });
      expect(added.status).toBe(502);
      expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);
    });

    it('edits one field, switches and deletes a webhook of this channel only', async () => {
      const { id, path } = await added();
      const other = await added('Other');
      const edited = await manage({ action: 'edit', id, instructions: 'Only firing alerts.' });
      expect(edited.body.webhook).toMatchObject({
        name: 'Alerts',
        instructions: 'Only firing alerts.',
      });
      expect((await manage({ action: 'edit', id, name: 'Pages' })).body.webhook).toMatchObject({
        name: 'Pages',
        instructions: 'Only firing alerts.',
      });
      expect((await manage({ action: 'switch', id, enabled: false })).body.webhook.enabled).toBe(
        false,
      );
      expect((await hook(path)).status).toBe(404);
      expect((await manage({ action: 'switch', id })).status).toBe(400);
      expect((await manage({ action: 'delete', id })).body).toEqual({ deleted: id });
      expect((await manage({ action: 'delete', id })).status).toBe(404);
      await store.setChannel('test', {
        teamId: TEAM,
        channelId: 'C0SECOND',
        name: 'second',
        isPrivate: false,
        botMember: true,
        enabled: true,
      });
      const elsewhere = await manage({ action: 'delete', id: other.id, channelId: 'C0SECOND' });
      expect(elsewhere.status).toBe(404);
      expect((await store.listWebhooks(TEAM, CHANNEL)).map((w) => w.id)).toEqual([other.id]);
      expect(await audits()).toEqual([
        'test webhook.create',
        'test webhook.create',
        `slack:${TEAM}/${MEMBER} webhook.update`,
        `slack:${TEAM}/${MEMBER} webhook.update`,
        `slack:${TEAM}/${MEMBER} webhook.disable`,
        `slack:${TEAM}/${MEMBER} webhook.delete`,
      ]);
    });

    it('refuses non-members, a disabled channel and malformed requests', async () => {
      members.delete(MEMBER);
      expect((await manage({ action: 'list' })).status).toBe(403);
      members.add(MEMBER);
      expect((await manage({ action: 'list', threadTs: 'nope' })).status).toBe(400);
      expect((await manage({ action: 'rotate' })).status).toBe(400);
      await store.setChannel('test', {
        teamId: TEAM,
        channelId: CHANNEL,
        name: 'alerts',
        isPrivate: false,
        botMember: true,
        enabled: false,
      });
      expect((await manage({ action: 'list' })).status).toBe(404);
    });
  });

  it('removes webhooks and their deliveries with the saved channel', async () => {
    const { path } = await added();
    expect((await hook(path)).status).toBe(202);
    await store.deleteChannel('test', TEAM, CHANNEL);
    expect(await store.listWebhooks(TEAM, CHANNEL)).toEqual([]);
    expect(await store.all('SELECT * FROM channel_webhook_deliveries')).toEqual([]);
  });
});
