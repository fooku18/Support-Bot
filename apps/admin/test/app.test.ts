import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAuthorizationPolicy } from '../../agent/src/domain/authorization/policy.js';
import { createApp } from '../src/app.js';
import { hashPassword, newApiToken, tokenHash } from '../src/auth.js';
import type { CompiledDocument } from '../src/compile.js';
import type { AdminConfig } from '../src/config.js';
import type { McpServerConfig } from '../src/generated/mcp-servers.js';
import { ATLASSIAN_READ_OPERATIONS, TOOL_KINDS } from '../src/generated/tool-kinds.js';
import { SlackApi } from '../src/slack.js';
import { AdminStore } from '../src/store.js';
import { fakeOidc } from './helpers/fake-oidc.js';

const ADAPTER = 'a'.repeat(32);
const INTERNAL = 'internal-token-internal-token-internal-token';
/** ADMIN_SECRET_TOKEN of the tests that release a credential (synthetic). */
const SECRET_READ = 'secret-read-token-secret-read-token-0001';
const BOT_TOKEN = 'xoxb-fake-team-token';

interface Fake {
  url: string;
  calls: string[];
  memberChannels: Set<string>;
  /** Methods answering 429 (with this Retry-After) for their next N calls. */
  rateLimits: Map<string, { remaining: number; retryAfter: string }>;
  botsInfoHold: Promise<void>;
  /** `users.info` answers by user ID; a missing user is `user_not_found`. */
  users: Record<string, Record<string, unknown>>;
  close(): Promise<void>;
}

async function listen(
  handler: http.RequestListener,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const cookieOf = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .map((line) => line.split(';')[0]!)
    .find((pair) => pair.startsWith(`${name}=`))!;

async function fakeSlack(): Promise<Fake> {
  const calls: string[] = [];
  const memberChannels = new Set(['C0GENERAL']);
  const rateLimits = new Map<string, { remaining: number; retryAfter: string }>();
  const fake: Fake = {
    url: '',
    calls,
    memberChannels,
    rateLimits,
    botsInfoHold: Promise.resolve(),
    users: {
      U0ALICE: { team_id: 'T0TEAM1' },
      U0GUEST: { team_id: 'T0TEAM1', is_restricted: true },
      U0OUTSIDER: { team_id: 'T0OTHER' },
      U0GRID: { team_id: 'T0OTHER', enterprise_user: { teams: ['T0OTHER', 'T0TEAM1'] } },
    },
    close: async () => undefined,
  };
  const channels: Record<
    string,
    { id: string; name: string; is_private: boolean; is_ext_shared?: boolean }
  > = {
    C0GENERAL: { id: 'C0GENERAL', name: 'general', is_private: false },
    C0OTHER: { id: 'C0OTHER', name: '<script>x</script>', is_private: false },
    C0SHARED: { id: 'C0SHARED', name: 'partners', is_private: false, is_ext_shared: true },
  };
  const { url, server } = await listen(async (req, res) => {
    const method = (req.url ?? '').split('/').pop() ?? '';
    calls.push(method);
    const auth = req.headers.authorization ?? '';
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const params = new URLSearchParams(raw);
    const reply = (body: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const limit = rateLimits.get(method);
    if (limit !== undefined && limit.remaining > 0) {
      limit.remaining -= 1;
      res.writeHead(429, { 'retry-after': limit.retryAfter });
      res.end();
      return;
    }
    if (method === 'oauth.v2.access') {
      const expected = `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`;
      if (auth !== expected) return reply({ ok: false, error: 'invalid_client' });
      return reply({
        ok: true,
        access_token: BOT_TOKEN,
        token_type: 'bot',
        scope: 'app_mentions:read,chat:write',
        bot_user_id: 'U0BOTUSER',
        team: { id: 'T0TEAM1', name: 'Team <One>' },
        authed_user: { id: 'U0INSTALLER' },
      });
    }
    if (auth !== `Bearer ${BOT_TOKEN}`) return reply({ ok: false, error: 'invalid_auth' });
    if (method === 'auth.test') {
      return reply({ ok: true, team_id: 'T0TEAM1', user_id: 'U0BOTUSER', bot_id: 'B0BOT' });
    }
    if (method === 'users.conversations') {
      return reply({ ok: true, channels: [...memberChannels].map((id) => channels[id]) });
    }
    if (method === 'conversations.info') {
      const channel = channels[params.get('channel') ?? ''];
      if (channel === undefined) return reply({ ok: false, error: 'channel_not_found' });
      return reply({
        ok: true,
        channel: {
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_org_shared: false,
          ...channel,
          is_member: memberChannels.has(channel.id),
        },
      });
    }
    if (method === 'conversations.members') {
      const members = memberChannels.has(params.get('channel') ?? '')
        ? ['U0ALICE', 'U0GUEST', 'U0OUTSIDER', 'U0GRID', 'U0GONE']
        : [];
      return reply({ ok: true, members });
    }
    if (method === 'users.info') {
      const user = fake.users[params.get('user') ?? ''];
      if (user === undefined) return reply({ ok: false, error: 'user_not_found' });
      return reply({ ok: true, user: { id: params.get('user'), ...user } });
    }
    if (method === 'bots.info') {
      await fake.botsInfoHold;
      const name = { B0SENDER: '<Sender> bot', B0SLOW: 'Slow bot' }[params.get('bot') ?? ''];
      if (name === undefined) return reply({ ok: false, error: 'bot_not_found' });
      return reply({ ok: true, bot: { name } });
    }
    reply({ ok: false, error: 'unknown_method' });
  });
  Object.assign(fake, {
    url: `${url}/api/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
  return fake;
}

/** A promise and its resolver. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('admin app', () => {
  let slack: Fake;
  let store: AdminStore;
  let base: string;
  let server: http.Server;
  let apiToken: string;
  let config: AdminConfig;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    slack = await fakeSlack();
    config = {
      publicUrl: 'https://admin.example.test',
      uiLoginRequired: true,
      passwordLogin: true,
      oidc: null,
      internalToken: INTERNAL,
      adapterToken: ADAPTER,
      secretToken: null,
      storeKey: Buffer.alloc(32, 1),
      sessionKey: Buffer.alloc(32, 2),
      slackClientId: 'client-id',
      slackClientSecret: 'client-secret',
      slackApiUrl: slack.url,
      egressProxyUrl: undefined,
      port: 0,
      host: '127.0.0.1',
      database: { path: ':memory:' },
      models: { keys: ['sonnet', 'opus'], defaultKey: 'sonnet' },
      studioUrl: null,
      costRetentionDays: 400,
    };
    store = await AdminStore.open({ path: ':memory:' }, config.storeKey);
    apiToken = newApiToken();
    await store.createApiToken('test', 'harness', tokenHash(apiToken));
    app = createApp({
      config,
      store,
      slack: new SlackApi({ apiUrl: slack.url }),
      log: () => undefined,
    });
    const started = await listen(app);
    base = started.url;
    server = started.server;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await slack.close();
    await store.close();
  });

  const call = async (
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        'x-forwarded-proto': 'https',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  const api = async (path: string, method = 'GET', body?: unknown): Promise<Response> =>
    await call(`/api${path}`, { method, body, headers: { authorization: `Bearer ${apiToken}` } });
  const form = (path: string, body: Record<string, string>, cookie: string) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', cookie },
      body: new URLSearchParams(body),
    });
  const internalConfig = (etag?: string): Promise<Response> =>
    fetch(`${base}/internal/config`, {
      headers: {
        authorization: `Bearer ${INTERNAL}`,
        ...(etag === undefined ? {} : { 'if-none-match': etag }),
      },
    });

  async function startSso() {
    const idp = await fakeOidc();
    config.oidc = {
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      emailDomains: ['example.com'],
    };
    const sso = createApp({
      config,
      store,
      slack: new SlackApi({ apiUrl: slack.url }),
      log: () => undefined,
    });
    const started = await listen(sso);
    const request = (path: string, cookie = '', body?: Record<string, string>) =>
      fetch(`${started.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'manual',
        headers: { 'x-forwarded-proto': 'https', cookie },
        ...(body === undefined ? {} : { body: new URLSearchParams(body) }),
      });
    return { idp, sso, started, request };
  }

  async function pair(): Promise<void> {
    const { url } = (await (await api('/installations/authorize', 'POST')).json()) as {
      url: string;
    };
    const authorize = new URL(url);
    expect(authorize.origin).toBe('https://slack.com');
    expect(authorize.searchParams.get('redirect_uri')).toBe(
      'https://admin.example.test/slack/oauth/callback',
    );
    expect(authorize.searchParams.get('scope')).toContain('users:read');
    expect(authorize.searchParams.get('scope')?.split(',')).toContain('chat:write.public');
    const state = authorize.searchParams.get('state') ?? '';
    const callback = await call(
      `/slack/oauth/callback?code=abc&state=${encodeURIComponent(state)}`,
    );
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain('Team &lt;One&gt;');
    // Single use.
    const replay = await call(`/slack/oauth/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(replay.status).toBe(400);
  }

  it('serves a deny-all document before anything is configured, with ETag revalidation', async () => {
    const first = await internalConfig();
    expect(first.status).toBe(200);
    const document = (await first.json()) as CompiledDocument;
    expect(document.version).toBe(1);
    expect(document.installations).toEqual([]);
    parseAuthorizationPolicy(JSON.stringify(document.authorizationPolicy));
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toBe(`"${document.hash}"`);
    expect((await internalConfig(etag)).status).toBe(304);
    expect((await internalConfig('"other"')).status).toBe(200);
  });

  it('guards the internal API with its bearer token and refuses proxied requests', async () => {
    expect((await fetch(`${base}/internal/config`)).status).toBe(401);
    const proxied = await fetch(`${base}/internal/config`, {
      headers: { authorization: `Bearer ${INTERNAL}`, 'x-forwarded-for': '203.0.113.9' },
    });
    expect(proxied.status).toBe(404);
  });

  it('adds and edits an MCP server with client credentials in the form', async () => {
    await pair();
    await store.createAdmin('cli', 'alice', await hashPassword('fixture password for alice'));
    const login = await form(
      '/login',
      { name: 'alice', password: 'fixture password for alice' },
      '',
    );
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const page = async (path: string) => (await call(path, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page('/config'))![1]!;
    await store.mcp.switch('fixture', true);
    const root = '/workspaces/T0TEAM1/mcp-servers';
    const clientSecret = 'synthetic-client-secret';
    const fields = {
      csrf,
      label: 'Example',
      endpoint: 'https://example.invalid/mcp',
      tokenUrl: 'https://example.invalid/oauth/token',
      clientId: 'example-reader',
    };
    // Nothing the browser checks, because a hidden invalid field blocks the form silently.
    const addForm = '/workspaces/T0TEAM1/tools/new?kind=mcp';
    const [, groups] = /<div class="mcp-bearer([^]*?)name="giveToNewChannels"/.exec(
      await page(addForm),
    )!;
    expect(groups).toContain('name="clientSecret"');
    expect(groups).not.toMatch(/type="url"|minlength|required|pattern=/);
    const refusals: [Record<string, string>, string][] = [
      [{ authKind: 'bearer', token: 'short' }, 'Bearer token must contain at least 16'],
      [{ authKind: 'client_credentials', clientSecret: 'short' }, 'client secret must contain 16'],
      [{ authKind: 'client_credentials', clientSecret, tokenUrl: 'x' }, 'token URL must be'],
    ];
    for (const [bad, message] of refusals) {
      await form(root, { ...fields, slug: 'example', ...bad }, cookie);
      expect(await page(addForm)).toContain(message);
    }
    // A browser also sends the fields of the kind that is not chosen.
    await form(
      root,
      { ...fields, slug: 'example', authKind: 'client_credentials', token: '', clientSecret },
      cookie,
    );
    const [server] = await store.mcp.list('T0TEAM1');
    const url = root + '/' + server!.id;
    const detail = await page(url);
    expect(detail).toContain('Client credentials');
    expect(detail).toContain('value="https://example.invalid/oauth/token"');
    expect(detail).toContain('value="example-reader"');
    expect(detail).not.toContain('name="token"');
    expect(detail).not.toContain(clientSecret);
    const save = async (patch: Record<string, string>) => {
      const { configRevision, endpointRevision } = (await store.mcp.list('T0TEAM1'))[0]!;
      const answer = await form(
        url + '/connection',
        {
          ...fields,
          clientSecret: '',
          expectedConfigRevision: String(configRevision),
          expectedEndpointRevision: String(endpointRevision),
          ...patch,
        },
        cookie,
      );
      return decodeURIComponent(answer.headers.get('location') ?? '');
    };
    await save({ label: 'Renamed' });
    expect((await store.mcp.list('T0TEAM1'))[0]).toMatchObject({
      label: 'Renamed',
      grantGeneration: 1,
    });
    await save({ clientId: 'second-reader' });
    expect((await store.mcp.detail('T0TEAM1', server!.id)).auth).toMatchObject({
      clientId: 'example-reader',
    });
    await save({ clientId: 'second-reader', clientSecret });
    expect(await store.mcp.detail('T0TEAM1', server!.id)).toMatchObject({
      auth: { clientId: 'second-reader' },
      server: { grantGeneration: 2 },
    });
    await store.mcp.report(server!.id, {
      configRevision: 3,
      ready: false,
      detail: 'token_unavailable',
      checks: { auth: 'failed' },
      inventory: [],
    });
    expect(await page(url)).toContain('Token endpoint unavailable');
  });

  it('saves reviewed MCP permissions, escapes server text and hides workspace forms while off', async () => {
    await pair();
    await store.createAdmin('cli', 'alice', await hashPassword('fixture password for alice'));
    const login = await form(
      '/login',
      { name: 'alice', password: 'fixture password for alice' },
      '',
    );
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const get = async (path: string) => call(path, { headers: { cookie } });
    const config = '/config/mcp-servers',
      root = '/workspaces/T0TEAM1/mcp-servers';
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await get('/config')).text())![1]!;
    expect((await get(root)).status).toBe(404);
    expect((await form(config, { enabled: 'on' }, cookie)).status).toBe(403);
    await form(config, { csrf, enabled: 'on' }, cookie);
    const label = '<img src=x onerror=alert(1)>',
      token = 'synthetic-private-token';
    await form(
      root,
      { csrf, label, slug: 'example', endpoint: 'https://example.invalid/mcp', token },
      cookie,
    );
    const [server] = await store.mcp.list('T0TEAM1');
    const url = root + '/' + server!.id;
    const inventory = ['get_alpha', 'get_beta', 'get_more'].map((name, i) => ({
      name,
      classification: i === 2 ? 'unannotated' : 'read_only',
      schemaHash: 'a'.repeat(64),
      inputSchemaBytes: 20,
    }));
    const report = (revision: number, tools: typeof inventory) =>
      store.mcp.report(server!.id, {
        configRevision: revision,
        ready: true,
        detail: null,
        checks: { auth: 'passed' },
        inventory: tools,
      });
    await report(1, inventory);
    const detail = await (await get(url)).text();
    expect(detail).not.toContain(label);
    expect(detail).toContain('&lt;img');
    expect(detail).not.toContain(token);
    const hidden = (html: string, name: string) =>
      new RegExp('name="' + name + '"\\s+value="([^"]+)"').exec(html)![1]!;
    const data = {
      csrf,
      inventory: hidden(detail, 'inventory'),
      displayed: hidden(detail, 'displayed').replaceAll('&quot;', '"'),
      expectedConfigRevision: '1',
      expectedEndpointRevision: '1',
      mode: 'custom',
      custom_get_alpha: 'a'.repeat(64),
      custom_get_beta: 'a'.repeat(64),
    };
    expect((await form(url + '/permissions', { ...data, csrf: 'no' }, cookie)).status).toBe(403);
    expect((await store.mcp.list())[0]?.allowed).toEqual([]);
    const extra = { ...inventory[0]!, name: 'new_read' };
    await report(1, [...inventory, extra]);
    expect(await (await get(url)).text()).toContain('new_read is new');
    expect((await form(url + '/permissions', { ...data, csrf: '' }, cookie)).status).toBe(403);
    await form(url + '/permissions', data, cookie);
    expect(await (await get(url)).text()).toContain('new_read is new');
    expect((await store.mcp.detail('T0TEAM1', server!.id)).reviewedNames).toEqual(
      inventory.map((t) => t.name),
    );
    expect((await store.mcp.list())[0]?.allowed.map((t) => t.name)).toEqual([
      'get_alpha',
      'get_beta',
    ]);
    const changed = [{ ...inventory[0]!, schemaHash: 'b'.repeat(64) }, inventory[2]!];
    await report(2, changed);
    for (const path of [url, '/']) {
      const html = await (await get(path)).text();
      expect(html).toContain('get_alpha changed');
      expect(html).toContain('get_beta disappeared');
    }
    await form(url + '/permissions', { ...data, expectedConfigRevision: '2' }, cookie);
    expect((await store.mcp.list())[0]?.configRevision).toBe(2);
    const now = await (await get(url)).text();
    await report(2, [...changed, extra]);
    await form(
      url + '/permissions',
      {
        csrf,
        inventory: hidden(now, 'inventory'),
        displayed: hidden(now, 'displayed').replaceAll('&quot;', '"'),
        mode: 'auto',
        expectedConfigRevision: '2',
        expectedEndpointRevision: '1',
      },
      cookie,
    );
    expect((await store.mcp.list())[0]).toMatchObject({
      mode: 'auto',
      denied: ['get_alpha'],
      allowed: [],
    });
    await report(3, [...changed, extra]);
    for (const path of [url, '/'])
      expect(await (await get(path)).text()).toContain('new_read is new');
    const refreshed = await (await get(url)).text();
    await form(
      url + '/permissions',
      {
        csrf,
        expectedConfigRevision: '3',
        expectedEndpointRevision: '1',
        mode: 'auto',
        inventory: hidden(refreshed, 'inventory'),
        displayed: hidden(refreshed, 'displayed').replaceAll('&quot;', '"'),
        auto_new_read: extra.schemaHash,
      },
      cookie,
    );
    await report(4, [...changed, extra]);
    expect(await (await get('/')).text()).not.toContain('new_read is new');
    expect(JSON.stringify(await store.mcp.list())).not.toContain('reviewedNames');
    await store.mcp.update('test', 'T0TEAM1', server!.id, {
      expectedConfigRevision: 4,
      expectedEndpointRevision: 1,
      endpoint: 'https://replacement.invalid/mcp',
      token: 'new-fixture-credential',
    });
    expect((await store.mcp.detail('T0TEAM1', server!.id)).reviewedNames).toBeNull();
    await store.mcp.report(server!.id, {
      ready: false,
      configRevision: 5,
      checks: { dns: 'failed' },
      detail: null,
      inventory: [],
    });
    expect((await store.mcp.detail('T0TEAM1', server!.id)).reviewedNames).toBeNull();
    await report(5, [extra]);
    expect(await (await get(url)).text()).not.toContain('new_read is new');
    const stale = Array.from({ length: 1000 }, (_, i) => 'old_' + i);
    await store.mcp.update('test', 'T0TEAM1', server!.id, {
      expectedConfigRevision: 5,
      expectedEndpointRevision: 2,
      mode: 'auto',
      denied: stale,
    });
    await report(6, [extra]);
    const full = await (await get(url)).text();
    const permissions = {
      csrf,
      expectedConfigRevision: '6',
      expectedEndpointRevision: '2',
      inventory: hidden(full, 'inventory'),
      displayed: hidden(full, 'displayed').replaceAll('&quot;', '"'),
    };
    await form(url + '/permissions', { ...permissions, mode: 'auto' }, cookie);
    expect(await (await get(url)).text()).toContain(
      'Auto supports at most 1000 denied tools. Denials of disappeared tools count toward this limit.',
    );
    expect((await store.mcp.detail('T0TEAM1', server!.id)).server.denied).toEqual(stale.sort());
    await form(
      url + '/permissions',
      { ...permissions, mode: 'custom', custom_new_read: extra.schemaHash },
      cookie,
    );
    expect((await store.mcp.detail('T0TEAM1', server!.id)).server).toMatchObject({
      mode: 'custom',
      denied: [],
      allowed: [{ name: extra.name, schemaHash: extra.schemaHash }],
    });
    await form(config, { csrf }, cookie);
    expect((await get(url)).status).toBe(404);
    expect((await get('/workspaces/T0TEAM1/channels')).status).toBe(200);
  });

  it('submits the rendered maximum permission form and excludes disabled and untrusted fields', async () => {
    await pair();
    await store.createAdmin('cli', 'tester', await hashPassword('fixture password for tester'));
    const login = await form(
      '/login',
      { name: 'tester', password: 'fixture password for tester' },
      '',
    );
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    await store.mcp.switch('fixture', true);
    const server = await store.mcp.create('fixture', 'T0TEAM1', {
      slug: 'sample',
      label: 'Sample',
      endpoint: 'https://example.invalid/mcp',
      token: 'synthetic-fixture-token',
    });
    const url = '/workspaces/T0TEAM1/mcp-servers/' + server.id;
    const tools = Array.from({ length: 1000 }, (_, i) => ({
      name: ('get_' + i + '_').padEnd(128, 'x'),
      schemaHash: 'a'.repeat(64),
      classification: 'read_only',
      inputSchemaBytes: 2,
    }));
    const report = (rev: number, inventory: unknown[], detail: string | null = null) =>
      store.mcp.report(server.id, {
        configRevision: rev,
        ready: detail === null,
        checks: { toolsList: 'passed' },
        detail,
        inventory,
      });
    await report(1, tools);
    await store.mcp.update('fixture', 'T0TEAM1', server.id, {
      expectedConfigRevision: 1,
      expectedEndpointRevision: 1,
      mode: 'custom',
      allowed: tools.map(({ name, schemaHash }) => ({ name, schemaHash })),
    });
    await report(2, tools);
    const renderedForm = async () => {
      const page = await (await call(url, { headers: { cookie } })).text();
      return page.match(/<form class="card mcp-permissions"[\s\S]*?<\/form>/)![0];
    };
    const inputs = (html: string) => Array.from(html.matchAll(/<input\b[^>]*>/g), (m) => m[0]);
    const submitted: Record<string, string> = {};
    for (const input of inputs(await renderedForm())) {
      if (
        /\bdisabled\b/.test(input) ||
        (/type="(?:checkbox|radio)"/.test(input) && !/\bchecked\b/.test(input))
      )
        continue;
      const name = /name="([^"]+)"/.exec(input)![1]!;
      submitted[name] = /value="([^"]*)"/
        .exec(input)![1]!
        .replaceAll('&quot;', '"')
        .replaceAll('&amp;', '&');
    }
    expect(new URLSearchParams(submitted).toString().length).toBeGreaterThan(512 * 1024);
    expect((await form(url + '/permissions', submitted, cookie)).status).toBe(303);
    expect((await store.mcp.detail('T0TEAM1', server.id)).server.configRevision).toBe(3);
    const markup = '<b>untrusted</b>';
    await report(
      3,
      [
        {
          ...tools[0],
          name: 'plain_read',
          classification: 'unannotated',
          description: markup + 'description',
        },
        { ...tools[0], name: 'execute_query', classification: 'name_blocked' },
        {
          ...tools[0],
          name: '!<blocked>',
          classification: 'blocked',
          reason: 'invalid_name',
          schemaHash: null,
        },
        {
          ...tools[0],
          name: '!large',
          classification: 'blocked',
          reason: 'schema_too_large',
          schemaHash: null,
        },
      ],
      markup + 'detail',
    );
    const page = await (await call(url, { headers: { cookie } })).text();
    expect(page).not.toContain(markup);
    expect(page).not.toContain('!<blocked>');
    const customRow = page.split('name="custom_plain_read"')[1]!.split('</label')[0];
    expect(customRow).toContain('Unannotated · make sure the token is read-only');
    expect(page).not.toContain('untrusted&lt;/b&gt;description');
    expect(page).not.toContain('untrusted&lt;/b&gt;detail');
    expect(page).toContain('schema_too_large');
    const controls = inputs(page);
    for (const mode of ['auto', 'custom']) {
      for (const name of ['!&lt;blocked&gt;', '!large'])
        expect(controls.find((i) => i.includes('name="' + mode + '_' + name + '"'))).toMatch(
          /\bdisabled\b/,
        );
    }
    for (const name of ['plain_read', 'execute_query']) {
      expect(controls.find((i) => i.includes(`name="auto_${name}"`))).toMatch(/\bdisabled\b/);
      expect(controls.find((i) => i.includes(`name="custom_${name}"`))).not.toMatch(
        /\bdisabled\b|\bchecked\b/,
      );
    }
    const label = (mode: string) =>
      page.split(`name="${mode}_execute_query"`)[1]!.split('</label')[0]!.replace(/\s+/g, ' ');
    expect(label('custom')).toContain(
      'Blocked by name · allow only if this server itself refuses writes for this tool. The assistant cannot check this',
    );
    expect(label('auto')).toContain('Blocked by name');
    expect(label('auto')).not.toContain('allow only if');
    const hiddenValue = (name: string) =>
      controls
        .find((input) => input.includes('name="' + name + '"'))!
        .match(/value="([^"]*)"/)![1]!
        .replaceAll('&quot;', '"')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&');
    for (const [mode, name] of [
      ['custom', '!<blocked>'],
      ['custom', '!large'],
      ['auto', 'plain_read'],
      ['auto', 'execute_query'],
      ['custom', 'execute_query'],
    ] as const) {
      await form(
        url + '/permissions',
        {
          csrf: submitted.csrf!,
          expectedConfigRevision: '3',
          expectedEndpointRevision: '1',
          inventory: hiddenValue('inventory'),
          displayed: hiddenValue('displayed'),
          mode,
          [mode + '_' + name]: 'a'.repeat(64),
        },
        cookie,
      );
      const saved = (await store.mcp.detail('T0TEAM1', server.id)).server;
      if (mode === 'custom' && name === 'execute_query')
        expect(saved).toMatchObject({
          configRevision: 4,
          allowed: [{ name, schemaHash: 'a'.repeat(64) }],
        });
      else expect(saved.configRevision).toBe(3);
    }
  });

  it('gates MCP credential release on direct service auth, the runtime identity and the secret token', async () => {
    await pair();
    const basePath = '/installations/T0TEAM1/mcp-servers';
    const result = await api(basePath, 'POST', {
      slug: 'org',
      label: 'Org',
      endpoint: 'https://mcp.example.org/path',
      token: 'synthetic-bearer',
    });
    expect(result.status).toBe(201);
    const {
      server: { id },
    } = (await result.json()) as { server: { id: string } };
    const read = (caller: string, secret: string, auth = INTERNAL) =>
      fetch(`${base}/internal/mcp-servers/${id}/access-token`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${auth}`,
          'x-support-agent-caller': caller,
          'x-support-agent-secret-token': secret,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ configRevision: 1 }),
      });
    const listing = async () =>
      (
        await fetch(base + '/internal/mcp-servers', {
          headers: { authorization: 'Bearer ' + INTERNAL },
        })
      ).json();
    const status = () =>
      store.mcp.report(id, {
        configRevision: 1,
        ready: true,
        detail: null,
        inventory: [],
        checks: {},
      });
    expect(await listing()).toEqual({ enabled: false, servers: [] });
    await expect(status()).rejects.toMatchObject({ status: 403 });
    config.secretToken = 'synthetic-secret';
    expect((await read('cli-runtime', config.secretToken)).status).toBe(403);
    await store.mcp.switch('test', true);
    config.secretToken = null;
    expect((await read('cli-runtime', 'synthetic-secret')).status).toBe(403);
    config.secretToken = 'synthetic-secret';
    expect((await read('runner', config.secretToken)).status).toBe(403);
    expect((await read('cli-runtime', '')).status).toBe(403);
    expect((await read('cli-runtime', config.secretToken, 'wrong')).status).toBe(401);
    expect(await (await read('cli-runtime', config.secretToken)).json()).toMatchObject({
      id,
      accessToken: 'synthetic-bearer',
    });
    expect(await listing()).toMatchObject({ enabled: true, servers: [{ id }] });
    await store.mcp.switch('test', false);
    expect(await listing()).toEqual({ enabled: false, servers: [] });
    await expect(status()).rejects.toMatchObject({ status: 403 });
    expect((await store.mcp.detail('T0TEAM1', id)).status).toBeNull();
    expect((await read('cli-runtime', config.secretToken)).status).toBe(403);
    for (const path of [basePath, basePath + '/' + id, '/config', '/audit']) {
      const response = await api(path);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain('synthetic-bearer');
    }
  });

  it('requires the current server revision for deletion over HTTP', async () => {
    await pair();
    const path = '/installations/T0TEAM1/mcp-servers';
    const { server } = (await (
      await api(path, 'POST', {
        slug: 'delete-test',
        label: 'Delete test',
        endpoint: 'https://mcp.example.org/path',
        token: 'synthetic-bearer',
      })
    ).json()) as { server: McpServerConfig };
    const url = path + '/' + server.id;
    const updated = await api(url, 'PATCH', {
      expectedConfigRevision: server.configRevision,
      expectedEndpointRevision: server.endpointRevision,
      token: 'synthetic-new-token',
    });
    expect(updated.status).toBe(200);
    const revision = server.configRevision + 1;
    expect(await updated.json()).toMatchObject({ server: { configRevision: revision } });
    for (const body of [undefined, { expectedConfigRevision: server.configRevision }]) {
      expect((await api(url, 'DELETE', body)).status).toBe(409);
      expect(await (await api(url)).json()).toMatchObject({ server: { configRevision: revision } });
    }
    expect((await api(url, 'DELETE', { expectedConfigRevision: revision })).status).toBe(200);
    expect((await api(url)).status).toBe(404);
  });

  it('enforces Bearer length and whitespace rules on creation, rotation and endpoint changes', async () => {
    await pair();
    const path = '/installations/T0TEAM1/mcp-servers';
    const input = {
      slug: 'token-rule',
      label: 'Token rule',
      endpoint: 'https://mcp.example.org/mcp',
    };
    const refused = async (response: Response, value: string) => {
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).toContain('16 characters and no whitespace');
      expect(text).not.toContain(value);
    };
    const short = '0123456789abcde',
      spaced = '0123456789 abcdef';
    for (const token of [short, spaced])
      await refused(await api(path, 'POST', { ...input, token }), token);
    const result = await api(path, 'POST', { ...input, token: '0123456789abcdef' });
    expect(result.status).toBe(201);
    const {
      server: { id },
    } = (await result.json()) as { server: { id: string } };
    for (const edit of [{}, { endpoint: 'https://other.example.org/mcp' }])
      for (const token of [short, spaced])
        await refused(
          await api(path + '/' + id, 'PATCH', {
            ...edit,
            token,
            expectedConfigRevision: 1,
            expectedEndpointRevision: 1,
          }),
          token,
        );
    expect(
      (
        await api(path + '/' + id, 'PATCH', {
          token: 'abcdefghijklmnop',
          expectedConfigRevision: 1,
          expectedEndpointRevision: 1,
        })
      ).status,
    ).toBe(200);
  });

  it('accepts a full thousand-tool Custom selection over HTTP', async () => {
    await pair();
    const basePath = '/installations/T0TEAM1/mcp-servers';
    const { id } = await store.mcp.create('test', 'T0TEAM1', {
      slug: 'large',
      label: 'Large',
      endpoint: 'https://mcp.example.org/path',
      token: 'synthetic-bearer',
    });
    const tools = Array.from({ length: 1000 }, (_, i) => ({
      name: 'lookup_' + i,
      schemaHash: 'a'.repeat(64),
    }));
    await store.mcp.switch('test', true);
    await store.mcp.report(id, {
      configRevision: 1,
      ready: true,
      detail: null,
      checks: {},
      inventory: tools.map((t) => ({ ...t, classification: 'read_only', inputSchemaBytes: 32 })),
    });
    expect(
      (
        await api(basePath + '/' + id, 'PATCH', {
          expectedConfigRevision: 1,
          expectedEndpointRevision: 1,
          mode: 'custom',
          allowed: tools,
        })
      ).status,
    ).toBe(200);
    expect((await store.mcp.detail('T0TEAM1', id)).server.allowed).toHaveLength(1000);
  });

  it('closes a request with an unparseable target and keeps serving other requests', async () => {
    const parse = URL.parse;
    const parseTarget = vi
      .spyOn(URL, 'parse')
      .mockImplementation((input, base) =>
        input === '/invalid-target' ? null : parse(input, base),
      );
    try {
      const response = await fetch(`${base}/invalid-target`);
      expect(response.status).toBe(400);
      expect(response.headers.get('connection')).toBe('close');
      expect(await response.json()).toEqual({ error: 'invalid request target' });
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    } finally {
      parseTarget.mockRestore();
    }
  });

  it('requires HTTPS through the proxy for everything but health and internal routes', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/login`)).status).toBe(403);
    expect((await call('/login')).status).toBe(200);
    expect((await call('/workspaces')).headers.get('location')).toBe('/login');
    expect((await call('/api/installations')).status).toBe(401);
  });

  it('admits guests per deployment and browser without granting persistent credentials', async () => {
    await pair();
    config.uiLoginRequired = false;
    const page = await call('/workspaces');
    expect(page.status).toBe(200);
    const cookie = page.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { cookie };
    const channels = await (await call('/workspaces/T0TEAM1/channels', { headers })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(channels)![1]!;
    expect(await app.resolveSession(cookie)).toMatchObject({ adminId: null });
    expect(await app.resolveSession(cookie + 'x')).toBeNull();
    expect((await fetch(`${base}/`, { headers })).status).toBe(403);
    for (const path of ['/admins', '/tokens']) {
      expect((await call(path, { headers })).headers.get('location')).toBe('/login');
      expect((await call(path, { method: 'POST', headers, body: { csrf } })).status).toBe(401);
    }
    for (const path of ['/api/installations', '/api/costs'])
      expect((await call(path, { headers })).status).toBe(401);
    expect((await call('/costs.csv', { headers })).status).toBe(200);
    const analytics = await call('/analytics', { headers });
    expect(analytics.status).toBe(200);
    expect(await analytics.text()).toContain('<h1>Analytics</h1>');
    expect((await call('/costs', { headers })).status).toBe(404);
    expect(
      (await call('/workspaces/T0TEAM1/tools', { method: 'POST', headers, body: { csrf } })).status,
    ).toBe(401);
    const switchPath = '/config/mcp-servers';
    const guestPost = (url: string) => form(url, { csrf, enabled: 'on' }, cookie);
    expect((await guestPost(switchPath)).status).toBe(401);
    expect(await store.mcp.enabled()).toBe(false);
    expect(await (await call('/config', { headers })).text()).not.toContain(
      'action="/config/mcp-servers"',
    );
    await store.mcp.switch('fixture', true);
    const server = await store.mcp.create('fixture', 'T0TEAM1', {
      slug: 'sample',
      label: 'Sample',
      endpoint: 'https://example.invalid/mcp',
      token: 'synthetic-fixture-token',
    });
    const root = '/workspaces/T0TEAM1/mcp-servers',
      detail = root + '/' + server.id;
    for (const url of [
      root,
      detail + '/connection',
      detail + '/permissions',
      detail + '/when-to-use',
      detail + '/new-channels',
      detail + '/delete',
      switchPath,
    ])
      expect((await guestPost(url)).status).toBe(401);
    expect(await (await call(root, { headers })).text()).not.toContain('Add MCP server');
    const readOnly = await (await call(detail, { headers })).text();
    expect(readOnly).toContain('Tool permissions');
    for (const control of [
      'Save permissions',
      'Edit connection',
      'Delete server',
      'name="giveToNewChannels"',
      'When to use',
    ])
      expect(readOnly).not.toContain(control);
    expect(readOnly).toContain('New channels do not get this server.');
    const tool = {
      name: 'get_fixture',
      classification: 'read_only',
      inputSchemaBytes: 2,
      schemaHash: 'a'.repeat(64),
    };
    const report = (configRevision: number) =>
      store.mcp.report(server.id, {
        configRevision,
        ready: true,
        detail: null,
        checks: { toolsList: 'passed' },
        inventory: [tool],
      });
    const guestView = async () => (await call(detail, { headers })).text();
    await report(1);
    expect(await guestView()).toContain('Not selected');
    await store.mcp.update('fixture', 'T0TEAM1', server.id, {
      expectedConfigRevision: 1,
      expectedEndpointRevision: 1,
      mode: 'custom',
      allowed: [{ name: tool.name, schemaHash: tool.schemaHash }],
    });
    tool.classification = 'unannotated';
    await report(2);
    const granted = await guestView();
    expect(granted).toContain('Unannotated · make sure the token is read-only');
    expect(granted).toContain('Allowed');
    tool.classification = 'read_only';
    await store.mcp.update('fixture', 'T0TEAM1', server.id, {
      expectedConfigRevision: 2,
      expectedEndpointRevision: 1,
      mode: 'auto',
      denied: [tool.name],
    });
    await report(3);
    expect(await guestView()).toContain('Denied');
    await store.mcp.update('fixture', 'T0TEAM1', server.id, {
      expectedConfigRevision: 3,
      whenToUse: { [tool.name]: 'For <fixtures>.' },
    });
    const texts = await guestView();
    expect(texts).toContain('For &lt;fixtures&gt;.');
    expect(texts).not.toContain('Save when to use');
    await store.mcp.report(server.id, {
      configRevision: 3,
      ready: true,
      detail: null,
      checks: {},
      inventory: [
        { ...tool, classification: 'blocked', reason: 'invalid_schema', schemaHash: null },
      ],
    });
    expect(await guestView()).toContain('Blocked · invalid_schema');
    const path = '/workspaces/T0TEAM1/channels/C0CHAN1';
    const other = (await call('/')).headers.get('set-cookie')!.split(';')[0]!;
    const post = (cookie: string) =>
      call(path, { method: 'POST', headers: { cookie }, body: { csrf, enabled: 'false' } });
    expect((await post(other)).status).toBe(403);
    expect((await post(cookie)).status).toBe(303);
    expect(await store.listAudit(10)).toContainEqual(
      expect.objectContaining({ actor: 'ui:anonymous' }),
    );
    config.uiLoginRequired = true;
    expect((await call('/', { headers })).headers.get('location')).toBe('/login');
    expect((await post(cookie)).status).toBe(401);
    expect(await app.resolveSession(cookie)).toBeNull();
  });

  it('signs members in through single sign-on with guest rights under their email', async () => {
    await pair();
    const { idp, sso, started, request: get } = await startSso();
    const begin = async () => {
      const start = await get('/login/oidc');
      expect(start.status).toBe(303);
      const location = start.headers.get('location')!;
      return {
        flow: cookieOf(start, '__Host-support_agent_oidc'),
        code: idp.authorize(location),
        state: new URL(location).searchParams.get('state')!,
      };
    };
    try {
      expect(await (await get('/login')).text()).toContain('href="/login/oidc"');
      const { flow, code, state } = await begin();
      const callback = (query: string, cookie = flow) =>
        get(`/login/oidc/callback?${query}`, cookie);
      expect((await callback(`code=${code}&state=wrong`)).status).toBe(401);
      expect((await callback(`code=${code}&state=${state}`, '')).status).toBe(401);
      expect((await callback(`error=access_denied&state=${state}`)).status).toBe(401);
      await store.createAdmin('fixture', 'local-admin', await hashPassword('local-password-1'));
      const local = await fetch(`${started.url}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'x-forwarded-proto': 'https' },
        body: new URLSearchParams({ name: 'local-admin', password: 'local-password-1' }),
      });
      const adminCookie = cookieOf(local, '__Host-support_agent_session');
      const done = await callback(`code=${code}&state=${state}`, `${flow}; ${adminCookie}`);
      expect(await sso.resolveSession(adminCookie)).toBeNull();
      expect(done.status).toBe(303);
      expect(done.headers.get('location')).toBe('/');
      expect(cookieOf(done, '__Host-support_agent_oidc')).toBe('__Host-support_agent_oidc=');
      const cookie = cookieOf(done, '__Host-support_agent_session');
      expect((await callback(`code=${code}&state=${state}`)).status).toBe(401);
      const page = await get('/workspaces', cookie);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('jane.doe@example.com');
      expect(html).toContain('action="/logout"');
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
      const account = (await store.adminByName('jane.doe@example.com'))!;
      expect(account).toMatchObject({ admin: false, passwordHash: '' });
      expect(await sso.resolveSession(cookie)).toMatchObject({ adminId: account.id });
      const analytics = await get('/analytics', cookie);
      expect(analytics.status).toBe(200);
      expect(await analytics.text()).toContain('<h1>Analytics</h1>');
      expect((await get('/costs', cookie)).status).toBe(404);
      const post = (path: string, body: Record<string, string>) =>
        fetch(`${started.url}${path}`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'x-forwarded-proto': 'https', cookie },
          body: new URLSearchParams({ csrf, ...body }),
        });
      expect(
        (await post('/workspaces/T0TEAM1/channels/C0CHAN1', { enabled: 'false' })).status,
      ).toBe(303);
      expect(await store.listAudit(10)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor: 'sso:jane.doe@example.com',
            action: 'admin.login.oidc',
          }),
          expect.objectContaining({ actor: 'sso:jane.doe@example.com' }),
        ]),
      );
      expect((await get('/admins', cookie)).headers.get('location')).toBe('/login');
      for (const path of ['/tokens', '/workspaces/T0TEAM1/tools'])
        expect((await post(path, {})).status).toBe(401);
      config.oidc!.emailDomains = ['example.org'];
      expect((await get('/workspaces', cookie)).headers.get('location')).toBe('/login');
      config.oidc!.emailDomains = ['example.com'];
      const out = await post('/logout', {});
      expect(out.headers.get('location')).toBe('/login');
      expect(cookieOf(out, '__Host-support_agent_session')).toBe('__Host-support_agent_session=');
      expect(await sso.resolveSession(cookie)).toBeNull();
      idp.claims = { email: 'eve@example.org' };
      const foreign = await begin();
      expect(
        (await callback(`code=${foreign.code}&state=${foreign.state}`, foreign.flow)).status,
      ).toBe(401);
      await idp.close();
      const unreachable = createApp({
        config,
        store,
        slack: new SlackApi({ apiUrl: slack.url }),
        log: () => undefined,
      });
      const down = await listen(unreachable);
      try {
        const page = await fetch(`${down.url}/login/oidc`, {
          headers: { 'x-forwarded-proto': 'https' },
        });
        expect(page.status).toBe(401);
        expect(await page.text()).toContain('Single sign-on failed');
      } finally {
        await new Promise<void>((resolve) => down.server.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close().catch(() => undefined);
    }
  });

  it('lists single sign-on accounts for admins to promote, disable and keep password sign-in off', async () => {
    const { idp, sso, started, request } = await startSso();
    const signIn = async (email: string) => {
      idp.claims = { email };
      const start = await request('/login/oidc');
      const location = start.headers.get('location')!;
      return request(
        `/login/oidc/callback?code=${idp.authorize(location)}&state=${new URL(location).searchParams.get('state')}`,
        cookieOf(start, '__Host-support_agent_oidc'),
      );
    };
    const csrfOf = async (cookie: string) =>
      /name="csrf" value="([^"]+)"/.exec(await (await request('/admins', cookie)).text())![1]!;
    try {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const alice = cookieOf(
        await request('/login', '', { name: 'alice', password: 'correct horse battery' }),
        '__Host-support_agent_session',
      );
      const jane = cookieOf(await signIn('jane@example.com'), '__Host-support_agent_session');
      const sam = cookieOf(await signIn('sam@example.com'), '__Host-support_agent_session');
      const samSession = sam.slice(sam.indexOf('=') + 1, sam.lastIndexOf('.'));
      const unscoped = createHmac('sha256', config.sessionKey)
        .update(samSession)
        .digest('base64url');
      expect(
        await sso.resolveSession(`__Host-support_agent_session=${samSession}.${unscoped}`),
      ).toBeNull();
      expect(await sso.resolveSession(sam)).not.toBeNull();
      expect((await request('/admins', jane)).headers.get('location')).toBe('/login');
      const accounts = await (await request('/admins', alice)).text();
      expect(accounts).toContain('jane@example.com');
      expect(accounts).toContain('Single sign-on');
      expect(accounts).toContain('Make admin');
      expect(accounts).toContain('Add a password account');
      expect(accounts).toContain('Change your password');
      const janeId = (await store.adminByName('jane@example.com'))!.id;
      const samId = (await store.adminByName('sam@example.com'))!.id;
      const aliceId = (await store.adminByName('alice'))!.id;
      const csrf = await csrfOf(alice);
      expect((await request(`/admins/${janeId}/role`, alice, { csrf, admin: 'true' })).status).toBe(
        303,
      );
      expect(
        (await request(`/admins/${aliceId}/role`, alice, { csrf, admin: 'false' })).status,
      ).toBe(400);
      const janePage = await request('/admins', jane);
      expect(janePage.status).toBe(200);
      const janeCsrf = await csrfOf(jane);
      expect(
        (await request(`/admins/${janeId}/role`, jane, { csrf: janeCsrf, admin: 'false' })).status,
      ).toBe(400);
      expect(
        (await request(`/admins/${samId}`, jane, { csrf: janeCsrf, disabled: 'true' })).status,
      ).toBe(303);
      expect(await sso.resolveSession(sam)).toBeNull();
      const refused = await signIn('sam@example.com');
      expect(refused.status).toBe(401);
      expect(await refused.text()).toContain('Your account is disabled.');
      expect(await store.listAudit(20)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor: 'alice',
            action: 'admin.grant',
            target: 'jane@example.com',
          }),
          expect.objectContaining({
            actor: 'sso:jane@example.com',
            action: 'admin.disable',
            target: 'sam@example.com',
          }),
        ]),
      );

      config.passwordLogin = false;
      const login = await (await request('/login')).text();
      expect(login).toContain('href="/login/oidc"');
      expect(login).not.toContain('action="/login"');
      expect(
        (await request('/login', '', { name: 'alice', password: 'correct horse battery' })).status,
      ).toBe(403);
      expect(await sso.resolveSession(alice)).toBeNull();
      const off = await (await request('/admins', jane)).text();
      expect(off).toContain('Password sign-in is off');
      expect(off).not.toContain('Add a password account');
      expect(
        (await request('/admins', jane, { csrf: janeCsrf, name: 'bob', password: 'x'.repeat(12) }))
          .status,
      ).toBe(403);
    } finally {
      config.passwordLogin = true;
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close();
    }
  });

  it('lets only admins add or remove MCP servers on a channel and saves the rest of a member form', async () => {
    await pair();
    await store.setChannel('test', {
      teamId: 'T0TEAM1',
      channelId: 'C0GENERAL',
      name: 'general',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.mcp.switch('test', true);
    const add = async (slug: string) =>
      (
        await store.mcp.create('test', 'T0TEAM1', {
          slug,
          label: slug,
          endpoint: 'https://example.invalid/mcp',
          token: 'synthetic-fixture-token',
        })
      ).id;
    const assigned = await add('assigned'),
      other = await add('other');
    const view = () => store.mcp.assignmentView('T0TEAM1', 'C0GENERAL');
    await store.mcp.assign('test', 'T0TEAM1', 'C0GENERAL', [assigned], (await view()).fingerprint);
    const path = '/workspaces/T0TEAM1/channels/C0GENERAL/tools';
    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    const { idp, started, request } = await startSso();
    const page = async (cookie: string) => (await request(path, cookie)).text();
    const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    try {
      const start = await request('/login/oidc', '');
      const location = start.headers.get('location')!;
      const member = cookieOf(
        await request(
          `/login/oidc/callback?code=${idp.authorize(location)}&state=${new URL(location).searchParams.get('state')}`,
          cookieOf(start, '__Host-support_agent_oidc'),
        ),
        '__Host-support_agent_session',
      );
      config.uiLoginRequired = false;
      const guest = cookieOf(await request('/workspaces', ''), '__Host-support_agent_visitor');
      const admin = cookieOf(
        await request('/login', '', { name: 'alice', password: 'correct horse battery' }),
        '__Host-support_agent_session',
      );

      // With only MCP servers to choose from, a member has nothing to save.
      const bare = await page(guest);
      expect(bare).toContain('Only admins can add or remove this server.');
      expect(bare).not.toContain('Save changes');
      const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
        kind: 'webSearch',
        label: 'Web search',
      });
      const { skill } = await store.skills.create('test', 'T0TEAM1', {
        slug: 'runbook',
        description: 'Runbook',
        instructions: 'Steps',
      });
      const tools = async () =>
        (await store.listChannelTools('T0TEAM1', 'C0GENERAL')).map((row) => row.instanceId);

      for (const cookie of [guest, member]) {
        const html = await page(cookie);
        expect(html).not.toContain('name="mcpFingerprint"');
        expect(html).toMatch(
          new RegExp(`name="mcp_${assigned}"\\s+value="on"\\s+checked\\s+disabled`),
        );
        expect(html).toMatch(new RegExp(`name="mcp_${other}"\\s+value="on"\\s+disabled`));
        const csrf = csrfOf(html);
        // What the form sends, then hand-made requests that add and remove servers.
        const attempts: Array<Record<string, string>> = [
          {},
          { mcpFingerprint: (await view()).fingerprint },
          { [`mcp_${other}`]: 'on' },
          {
            mcpFingerprint: (await view()).fingerprint,
            [`mcp_${assigned}`]: 'on',
            [`mcp_${other}`]: 'on',
          },
        ];
        for (const [i, attempt] of attempts.entries()) {
          const wanted = i % 2 === 0 ? instance.id : 'none';
          const saved = await request(path, cookie, { csrf, kind_webSearch: wanted, ...attempt });
          expect(saved.status).toBe(303);
          expect(await tools()).toEqual(i % 2 === 0 ? [instance.id] : []);
          expect((await view()).serverIds).toEqual([assigned]);
        }
      }
      const skills = await store.skills.assignmentView('T0TEAM1', 'C0GENERAL');
      await request(path, member, {
        csrf: csrfOf(await page(member)),
        skillsFingerprint: skills.fingerprint,
        [`skill_${skill.id}`]: 'on',
        mcpFingerprint: (await view()).fingerprint,
      });
      expect((await store.skills.assignmentView('T0TEAM1', 'C0GENERAL')).skillIds).toEqual([
        skill.id,
      ]);
      expect((await view()).serverIds).toEqual([assigned]);

      const html = await page(admin);
      expect(html).not.toContain('Only admins can add or remove this server.');
      expect(html).toContain(`name="mcpFingerprint" value="${(await view()).fingerprint}"`);
      const swapped = await request(path, admin, {
        csrf: csrfOf(html),
        mcpFingerprint: (await view()).fingerprint,
        [`mcp_${other}`]: 'on',
      });
      expect(swapped.status).toBe(303);
      expect((await view()).serverIds).toEqual([other]);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close();
    }
  });

  it('lets only admins limit the daily calls of an MCP tool, in forms of their own', async () => {
    await pair();
    await store.setChannel('test', {
      teamId: 'T0TEAM1',
      channelId: 'C0GENERAL',
      name: 'general',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.mcp.switch('test', true);
    const { id } = await store.mcp.create('test', 'T0TEAM1', {
      slug: 'warehouse',
      label: 'Warehouse',
      endpoint: 'https://example.invalid/mcp',
      token: 'synthetic-fixture-token',
    });
    const tool = {
      name: 'execute_query',
      classification: 'name_blocked',
      schemaHash: 'a'.repeat(64),
      inputSchemaBytes: 32,
    };
    const report = (configRevision: number) =>
      store.mcp.report(id, {
        configRevision,
        ready: true,
        detail: null,
        checks: {},
        inventory: [tool, { ...tool, name: 'delete_table' }],
      });
    await report(1);
    await store.mcp.update('test', 'T0TEAM1', id, {
      expectedConfigRevision: 1,
      expectedEndpointRevision: 1,
      mode: 'custom',
      allowed: [{ name: tool.name, schemaHash: tool.schemaHash }],
    });
    await report(2);
    const { fingerprint } = await store.mcp.assignmentView('T0TEAM1', 'C0GENERAL');
    await store.mcp.assign('test', 'T0TEAM1', 'C0GENERAL', [id], fingerprint);
    const call = { teamId: 'T0TEAM1', channelId: 'C0GENERAL', tool: tool.name };
    for (let i = 0; i < 3; i += 1) await store.mcpLimits.reserve(id, call);
    const state = async () => ({
      document: await store.currentDocument(),
      detail: await store.mcp.detail('T0TEAM1', id),
    });
    const before = await state();
    const limit = async (channelId: string | null) =>
      (await store.mcpLimits.view('T0TEAM1', id, channelId)).tools[0]?.dailyCalls;

    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    const { idp, started, request } = await startSso();
    const text = async (path: string, cookie: string) =>
      (await (await request(path, cookie)).text()).replace(/\s+/g, ' ');
    const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const serverPage = `/workspaces/T0TEAM1/mcp-servers/${id}`;
    const channel = '/workspaces/T0TEAM1/channels/C0GENERAL';
    const fields = { serverId: id, tool: tool.name };
    try {
      const start = await request('/login/oidc', '');
      const location = start.headers.get('location')!;
      const done = await request(
        `/login/oidc/callback?code=${idp.authorize(location)}&state=${new URL(location).searchParams.get('state')}`,
        cookieOf(start, '__Host-support_agent_oidc'),
      );
      const member = cookieOf(done, '__Host-support_agent_session');
      config.uiLoginRequired = false;
      const guest = cookieOf(await request('/workspaces', ''), '__Host-support_agent_visitor');
      for (const cookie of [guest, member]) {
        const tools = await text(`${channel}/tools`, cookie);
        for (const page of [tools, await text(serverPage, cookie)]) {
          expect(page).toContain('3 calls today, no limit');
          expect(page).toContain('Only admins can change the limits.');
          expect(page).not.toContain('name="dailyCalls"');
        }
        const body = { csrf: csrfOf(tools), ...fields, dailyCalls: '5' };
        const refused = await request(`${channel}/mcp-limit`, cookie, body);
        expect(refused.status).toBe(403);
        expect(await refused.text()).toContain('Only admins can change MCP call limits');
        expect((await request(`${serverPage}/limit`, cookie, body)).status).toBe(401);
        // The Tools form, which members may save, has no limits.
        await request(`${channel}/tools`, cookie, body);
        expect([await limit(null), await limit('C0GENERAL')]).toEqual([null, null]);
      }

      const login = await request('/login', '', {
        name: 'alice',
        password: 'correct horse battery',
      });
      const admin = cookieOf(login, '__Host-support_agent_session');
      const csrf = csrfOf(await text(serverPage, admin));
      const post = async (path: string, body: Record<string, string>) => {
        const saved = await request(path, admin, { csrf, ...fields, ...body });
        expect(saved.status).toBe(303);
        return saved.headers.get('location');
      };
      const page = await text(serverPage, admin);
      expect(page).toContain(`action="${serverPage}/limit"`);
      // Only selected tools can be limited here.
      expect(page).toContain('aria-label="Calls per day for execute_query"');
      expect(page).not.toContain('aria-label="Calls per day for delete_table"');
      expect(await post(`${serverPage}/limit`, { dailyCalls: '3' })).toBe(`${serverPage}#limits`);
      const limited = await text(serverPage, admin);
      expect(limited).toContain('Daily limit of execute_query set to 3.');
      expect(limited).toContain('3 of 3 calls today');
      expect(limited).toContain('<span class="badge">Used up</span>');
      expect(await text(`${channel}/tools`, admin)).toContain('3 calls today, no limit');
      expect(await post(`${channel}/mcp-limit`, { dailyCalls: '0' })).toBe(
        `${channel}/tools#limits`,
      );
      const blocked = await text(`${channel}/tools`, admin);
      expect(blocked).toContain('3 of 0 calls today');
      expect(blocked).toContain('<span class="badge">Blocked</span>');
      expect(await text(`${channel}/settings`, admin)).not.toContain('Daily call limits');

      // A mistake or a missing field changes nothing.
      const withoutTool = { serverId: fields.serverId, dailyCalls: '1' };
      for (const body of [fields, { ...fields, dailyCalls: 'ten' }, withoutTool])
        for (const path of [`${serverPage}/limit`, `${channel}/mcp-limit`])
          expect((await request(path, admin, { csrf, ...body })).status).toBe(303);
      expect(await text(serverPage, admin)).toContain('class="notice err"');
      expect([await limit(null), await limit('C0GENERAL')]).toEqual([3, 0]);
      expect(await state()).toEqual(before);

      // The limit of a tool that is no longer selected can still be removed.
      await store.mcp.update('test', 'T0TEAM1', id, {
        expectedConfigRevision: 2,
        expectedEndpointRevision: 1,
        mode: 'custom',
        allowed: [],
      });
      expect(await text(serverPage, admin)).toContain('3 of 3 calls today');
      await post(`${serverPage}/limit`, { dailyCalls: '' });
      await post(`${channel}/mcp-limit`, { dailyCalls: '' });
      expect([await limit(null), await limit('C0GENERAL')]).toEqual([null, null]);
      expect(await text(serverPage, admin)).not.toContain('id="limits"');
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close();
    }
  });

  it('serves MCP limits to the API and reservations to the runtime identity only', async () => {
    await pair();
    await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
    await store.mcp.switch('test', true);
    const { id } = await store.mcp.create('test', 'T0TEAM1', {
      slug: 'warehouse',
      label: 'Warehouse',
      endpoint: 'https://example.invalid/mcp',
      token: 'synthetic-fixture-token',
    });
    const tool = 'list_tables';
    await store.mcp.report(id, {
      configRevision: 1,
      ready: true,
      detail: null,
      checks: {},
      inventory: [
        {
          name: tool,
          classification: 'read_only',
          schemaHash: 'a'.repeat(64),
          inputSchemaBytes: 32,
        },
      ],
    });
    const workspace = `/installations/T0TEAM1/mcp-servers/${id}/limits`;
    const channel = `/installations/T0TEAM1/channels/C0GENERAL/mcp-servers/${id}/limits`;
    expect(await (await api(workspace)).json()).toMatchObject({ tools: [] });
    for (const dailyCalls of [2, '2'])
      expect(await (await api(workspace, 'PUT', { tool, dailyCalls })).json()).toMatchObject({
        resetsAt: expect.stringMatching(/T00:00:00Z$/),
        tools: [{ tool, dailyCalls: 2, calls: 0 }],
      });
    expect(await (await api(channel, 'PUT', { tool, dailyCalls: 1 })).json()).toMatchObject({
      tools: [{ tool, dailyCalls: 1, calls: 0 }],
    });
    for (const body of [{}, { tool }, { dailyCalls: 1 }, { tool, dailyCalls: 1.5 }])
      expect((await api(workspace, 'PUT', body)).status, JSON.stringify(body)).toBe(400);
    expect((await api(workspace, 'PUT', { tool, dailyCalls: 1, note: 'x' })).status).toBe(400);
    expect((await api(workspace, 'PUT', { tool: 'other', dailyCalls: 1 })).status).toBe(404);
    expect((await api(workspace, 'DELETE')).status).toBe(405);
    expect((await api(channel.replace('C0GENERAL', 'C0UNSAVED'))).status).toBe(404);
    expect((await api(workspace.replace(id, 'f'.repeat(24)))).status).toBe(404);
    expect((await call(`/api${workspace}`)).status).toBe(401);

    config.secretToken = 'synthetic-secret';
    const internal = (route: string, body: object, caller = 'cli-runtime', secret = true) =>
      fetch(`${base}/internal/mcp-servers/${id}/${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${INTERNAL}`,
          'x-support-agent-caller': caller,
          'x-support-agent-secret-token': secret ? config.secretToken! : 'wrong',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    const counted = { teamId: 'T0TEAM1', channelId: 'C0GENERAL', tool };
    for (const route of ['reserve-call', 'release-call']) {
      expect((await internal(route, counted, 'runner')).status).toBe(403);
      expect((await internal(route, counted, 'cli-runtime', false)).status).toBe(403);
      expect((await internal(route, {})).status).toBe(400);
    }
    expect((await store.listAudit(4)).map((entry) => entry.action)).toEqual(
      Array(4).fill('mcp.call.refused'),
    );
    const reserved = (await (await internal('reserve-call', counted)).json()) as { day: string };
    expect(reserved).toMatchObject({ refused: null });
    expect(await (await internal('reserve-call', counted)).json()).toMatchObject({
      refused: 'limit_channel',
      dailyCalls: 1,
    });
    await internal('release-call', { ...counted, day: reserved.day });
    expect(await (await internal('reserve-call', counted)).json()).toMatchObject({ refused: null });
    expect(await (await api(workspace)).json()).toMatchObject({ tools: [{ calls: 1 }] });
  });

  it('lets only admins change workspace defaults, remove workspaces and reset channels', async () => {
    await pair();
    await store.setChannel('test', {
      teamId: 'T0TEAM1',
      channelId: 'C0GENERAL',
      name: 'general',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    await store.setTrustedBotSenders('test', 'T0TEAM1', () => [
      { botId: 'B0ALERT', channelIds: ['C0GENERAL'] },
    ]);
    await store.setWorkspacePrompt('test', 'T0TEAM1', 'Answer in <German>.');
    await store.setWorkspaceModel('test', 'T0TEAM1', 'opus', config.models!.keys);
    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    const { idp, started, request } = await startSso();
    const csrfOf = async (path: string, cookie: string) =>
      /name="csrf" value="([^"]+)"/.exec(await (await request(path, cookie)).text())![1]!;
    try {
      const start = await request('/login/oidc', '');
      const location = start.headers.get('location')!;
      const done = await request(
        `/login/oidc/callback?code=${idp.authorize(location)}&state=${new URL(location).searchParams.get('state')}`,
        cookieOf(start, '__Host-support_agent_oidc'),
      );
      const member = cookieOf(done, '__Host-support_agent_session');
      config.uiLoginRequired = false;
      const guest = cookieOf(await request('/workspaces', ''), '__Host-support_agent_visitor');
      const login = await request('/login', '', {
        name: 'alice',
        password: 'correct horse battery',
      });
      const admin = cookieOf(login, '__Host-support_agent_session');
      const team = '/workspaces/T0TEAM1';
      const adminOnly: Array<[string, Record<string, string>]> = [
        [`${team}/trusted-senders`, { botId: 'B0OTHER', channelIds: 'C0GENERAL' }],
        [`${team}/trusted-senders/B0ALERT/delete`, {}],
        [`${team}/delete`, {}],
        [`${team}/tools/model`, { key: 'sonnet' }],
        [`${team}/tools/prompt`, { text: 'Changed.' }],
        [`${team}/channels/C0GENERAL/delete`, {}],
        [`${team}/budget`, { monthlyUsd: '5' }],
        [`${team}/channels/C0GENERAL/budget`, { monthlyUsd: '5' }],
        [`${team}/cross-post`, { crossPost: 'true' }],
      ];
      for (const cookie of [guest, member]) {
        const csrf = await csrfOf(`${team}/channels/C0GENERAL/tools`, cookie);
        const version = (await store.currentDocument())!.version;
        for (const [path, body] of adminOnly) {
          const refused = await request(path, cookie, { csrf, ...body });
          expect(refused.status, path).toBe(403);
          expect(await refused.text(), path).toContain('Only admins can');
        }
        expect((await store.currentDocument())!.version).toBe(version);
        expect((await request(`${team}/tools/new?kind=gitlab`, cookie)).status).toBe(401);
        expect((await store.installation('T0TEAM1'))?.trustedBotSenders).toEqual([
          { botId: 'B0ALERT', channelIds: ['C0GENERAL'] },
        ]);
        expect(await store.promptAssignment('T0TEAM1', null)).toBe('Answer in <German>.');
        expect(await store.modelAssignment('T0TEAM1', null)).toBe('opus');
        expect(await store.channel('T0TEAM1', 'C0GENERAL')).not.toBeNull();
        const saved = await request(`${team}/channels/C0GENERAL/settings`, cookie, {
          csrf,
          fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
          prompt: `Channel text from ${cookie === guest ? 'a guest' : 'a member'}.`,
        });
        expect(saved.status).toBe(303);
        expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toContain('Channel text');
        const channelPage = await (
          await request(`${team}/channels/C0GENERAL/settings`, cookie)
        ).text();
        expect(channelPage).not.toContain(`action="${team}/channels/C0GENERAL/delete"`);
        expect(channelPage).toContain('Only admins can change the budget.');
        expect(channelPage).not.toContain(`action="${team}/channels/C0GENERAL/budget"`);
        expect(channelPage).toContain(`action="${team}/channels/C0GENERAL/test"`);

        const defaults = await (await request(`${team}/defaults`, cookie)).text();
        expect(defaults).toContain('Only admins can change these.');
        expect(defaults).toContain('Answer in &lt;German&gt;.');
        expect(defaults).toContain('<dd>opus</dd>');
        expect(defaults).toContain('B0ALERT');
        expect(defaults).not.toContain(`action="${team}/`);
        expect(defaults).toContain('Only admins can change the budget.');
        expect(await store.budget('T0TEAM1', null)).toBeNull();
        expect(defaults).toContain('id="cross-post"');
        expect(await store.workspaceCrossPost('T0TEAM1')).toBe(false);
        expect(await store.budget('T0TEAM1', 'C0GENERAL')).toBeNull();
        expect(await (await request('/workspaces', cookie)).text()).not.toContain(
          `action="${team}/delete"`,
        );
        expect(await (await request(`${team}/channels`, cookie)).text()).not.toContain(
          `action="${team}/channels/C0GENERAL/delete"`,
        );
      }

      const page = async (path: string) => (await request(path, admin)).text();
      const defaults = await page(`${team}/defaults`);
      expect(defaults).not.toContain('Only admins can change these.');
      for (const action of [
        'tools/model',
        'tools/prompt',
        'trusted-senders',
        'trusted-senders/B0ALERT/delete',
      ])
        expect(defaults).toContain(`action="${team}/${action}"`);
      expect(defaults).toMatch(/href="\/workspaces\/T0TEAM1\/defaults"\s+aria-current="page"/);
      const tools = await page(`${team}/tools`);
      expect(tools).not.toContain(`href="${team}/mcp-servers"`);
      expect(tools).not.toContain(`action="${team}/tools/model"`);
      expect(tools).not.toContain(`action="${team}/tools/prompt"`);
      expect(tools).toMatch(/href="\/workspaces\/T0TEAM1\/tools"\s+aria-current="page"/);
      const workspaces = await page('/workspaces');
      expect(workspaces).not.toContain('trusted-senders');
      expect(workspaces).toContain(`action="${team}/delete"`);
      expect(await page(`${team}/channels/C0GENERAL/settings`)).toContain(
        `action="${team}/channels/C0GENERAL/delete"`,
      );
      const csrf = await csrfOf(`${team}/defaults`, admin);
      for (const [path, body] of adminOnly.slice(0, 2)) {
        const response = await request(path, admin, { csrf, ...body });
        expect(response.headers.get('location')).toBe(`${team}/defaults`);
      }
      expect((await store.installation('T0TEAM1'))?.trustedBotSenders).toEqual([
        { botId: 'B0OTHER', channelIds: ['C0GENERAL'] },
      ]);
      const reset = await request(`${team}/channels/C0GENERAL/delete`, admin, { csrf });
      expect(reset.headers.get('location')).toBe(`${team}/channels`);
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toBeNull();
      await store.mcp.switch('fixture', true);
      expect(await page(`${team}/tools`)).toContain('<option value="mcp">MCP server</option>');
      const removed = await request(`${team}/delete`, admin, { csrf });
      expect(removed.status).toBe(303);
      expect(removed.headers.get('location')).toBe('/workspaces');
      expect(await store.installation('T0TEAM1')).toBeNull();
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close();
    }
  });

  it('keeps both list pages available when a listed MCP server disappears', async () => {
    await pair();
    config.uiLoginRequired = false;
    await store.mcp.switch('fixture', true);
    const create = (slug: string) =>
      store.mcp.create('fixture', 'T0TEAM1', {
        slug,
        label: slug,
        endpoint: 'https://example.invalid/mcp',
        token: 'synthetic-fixture-token',
      });
    await create('surviving-server');
    const list = store.mcp.list.bind(store.mcp);
    for (const path of ['/', '/workspaces/T0TEAM1/tools']) {
      const removed = await create('deleted-server');
      const spy = vi.spyOn(store.mcp, 'list').mockImplementationOnce(async (team) => {
        const rows = await list(team);
        await store.mcp.remove('fixture', 'T0TEAM1', removed.id, 1);
        return rows;
      });
      try {
        const page = await call(path);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain('surviving-server');
        expect(html).not.toContain('href="/workspaces/T0TEAM1/mcp-servers/' + removed.id + '"');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('serves a paired workspace and hands its token to the adapter', async () => {
    await pair();
    const installations = (await (await api('/installations')).json()) as {
      installations: Array<Record<string, unknown>>;
    };
    expect(installations.installations[0]).toMatchObject({
      teamId: 'T0TEAM1',
      botUserId: 'U0BOTUSER',
      botId: 'B0BOT',
    });
    expect(JSON.stringify(installations)).not.toContain(BOT_TOKEN);
    const document = (await (await internalConfig()).json()) as CompiledDocument;
    expect(document.installations).toEqual([
      {
        teamId: 'T0TEAM1',
        teamName: 'Team <One>',
        botUserId: 'U0BOTUSER',
        botId: 'B0BOT',
        trustedBotSenders: [],
        installedAt: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(document)).not.toContain(BOT_TOKEN);
    config.secretToken = 's'.repeat(32);
    const authorization = `Bearer ${INTERNAL}`;
    const route = `${base}/internal/installations/T0TEAM1/token`;
    for (const extra of [
      {},
      { 'x-support-agent-adapter-token': 'wrong' },
      { 'x-support-agent-adapter-token': INTERNAL },
      { 'x-support-agent-secret-token': config.secretToken },
    ] as Record<string, string>[]) {
      const refused = await fetch(route, { headers: { authorization, ...extra } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain(BOT_TOKEN);
    }
    const adapterHeader = { 'x-support-agent-adapter-token': ADAPTER };
    expect((await fetch(route, { headers: adapterHeader })).status).toBe(401);
    const headers = { authorization, ...adapterHeader };
    const released = await fetch(route, { headers });
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ teamId: 'T0TEAM1', botToken: BOT_TOKEN });
    expect((await fetch(`${base}/internal/installations/T0OTHER/token`, { headers })).status).toBe(
      404,
    );
    expect(
      (await fetch(`${base}/internal/installations/T0TEAM1/notice-token`, { headers })).status,
    ).toBe(404);
    // Stored encrypted, never in clear text.
    const stored = (await store.get('SELECT bot_token_enc FROM installations')) as {
      bot_token_enc: string;
    };
    expect(stored.bot_token_enc).not.toContain(BOT_TOKEN);
    const audit = (await (await api('/audit')).json()) as {
      entries: Array<{ action: string; actor: string }>;
    };
    expect(audit.entries.filter((entry) => entry.action === 'installation.token.read')).toEqual([
      expect.objectContaining({ actor: 'adapter' }),
    ]);
    expect(audit.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'installation.paired' })]),
    );
  });

  it('enables only channels the bot is in and compiles every channel member into the policy', async () => {
    await pair();
    const refused = await api('/installations/T0TEAM1/channels/C0OTHER', 'PUT', { enabled: true });
    expect(refused.status).toBe(409);
    const enabled = await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', {
      enabled: true,
    });
    expect(enabled.status).toBe(200);
    const { configVersion } = (await enabled.json()) as { configVersion: number };
    const document = (await (await internalConfig()).json()) as CompiledDocument;
    expect(document.version).toBe(configVersion);
    const policy = parseAuthorizationPolicy(JSON.stringify(document.authorizationPolicy));
    expect(policy.policyId).toBe(`admin-v${configVersion}`);
    expect(policy.bindings).toEqual([
      { workspace: 'T0TEAM1', channels: ['C0GENERAL'], roles: ['user'] },
    ]);
    expect(Object.keys(policy.roles)).toEqual(['user']);
  });

  it('holds the login lock against parallel attempts and bounds the audit rows', async () => {
    await store.createAdmin('cli', 'carol', await hashPassword('correct horse battery'));
    const attempt = (password: string) =>
      fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name: 'carol', password }).toString(),
      });
    await Promise.all(Array.from({ length: 40 }, () => attempt('wrong password!!')));
    const actions = (await store.listAudit(200)).map((entry) => entry.action);
    expect(actions.filter((action) => action === 'admin.login.failed').length).toBeLessThanOrEqual(
      5,
    );
    expect(actions.filter((action) => action === 'admin.login.locked').length).toBeLessThanOrEqual(
      1,
    );
    // Further attempts while locked write nothing new.
    for (let index = 0; index < 5; index += 1) await attempt('wrong password!!');
    const after = (await store.listAudit(200)).map((entry) => entry.action);
    expect(after.filter((action) => action === 'admin.login.failed').length).toBeLessThanOrEqual(5);
    expect(after.filter((action) => action === 'admin.login.locked')).toHaveLength(1);
    const locked = await attempt('correct horse battery');
    expect(locked.status).toBe(401);
    expect(await locked.text()).toContain('Too many failed sign-ins');
  });

  it('validates the trusted bot senders', async () => {
    await pair();
    const self = await api('/installations/T0TEAM1', 'PATCH', {
      trustedBotSenders: [{ botId: 'B0BOT', channelIds: ['C0GENERAL'] }],
    });
    expect(self.status).toBe(400);
    const sender = { botId: 'B0SENDER', channelIds: ['C0GENERAL'] };
    const alert = { botId: 'B0ALERT', channelIds: ['C0ALERTS'] };
    expect(
      (await api('/installations/T0TEAM1', 'PATCH', { trustedBotSender: sender })).status,
    ).toBe(400);
    expect(
      (await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: sender })).status,
    ).toBe(400);
    expect(
      (
        await api('/installations/T0TEAM1', 'PATCH', {
          trustedBotSenders: [sender, { ...alert, botId: 'B0SENDER' }],
        })
      ).status,
    ).toBe(400);
    const many = Array.from({ length: 101 }, (_, index) => ({
      ...alert,
      botId: `B0MANY${index}`,
    }));
    expect((await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: many })).status).toBe(
      400,
    );
    expect(
      (await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: [sender, alert] })).status,
    ).toBe(200);
    expect(await store.installation('T0TEAM1')).toMatchObject({
      trustedBotSenders: [sender, alert],
    });
    expect(
      (await store.currentDocument())?.installations.find((row) => row.teamId === 'T0TEAM1')
        ?.trustedBotSenders,
    ).toEqual([sender, alert]);
    const everywhere = { botId: 'B0FEED', channelIds: [], allChannels: true };
    for (const bad of [
      { ...everywhere, allChannels: 'true' },
      { ...alert, allChannels: true },
      { botId: 'B0EMPTY', channelIds: [] },
      { ...everywhere, allChannels: false },
    ])
      expect(
        (await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: [bad] })).status,
      ).toBe(400);
    expect(
      (await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: [everywhere, sender] }))
        .status,
    ).toBe(200);
    expect(
      (await store.currentDocument())?.installations.find((row) => row.teamId === 'T0TEAM1')
        ?.trustedBotSenders,
    ).toEqual([everywhere, sender]);
    expect((await api('/installations/T0TEAM1', 'PATCH', { trustedBotSenders: [] })).status).toBe(
      200,
    );
    expect(await store.installation('T0TEAM1')).toMatchObject({ trustedBotSenders: [] });
    const retired = await api('/installations/T0TEAM1', 'PATCH', { status: 'disabled' });
    expect(retired.status).toBe(400);
    const seen = await fetch(`${base}/internal/installations/seen`, {
      method: 'POST',
      headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: 'T0STRANGER' }),
    });
    expect(seen.status).toBe(404);
    expect(await store.installation('T0STRANGER')).toBeNull();
  });

  it('signs admins in with a session cookie, checks CSRF and escapes Slack names', async () => {
    await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
    await pair();
    const form = (body: Record<string, string>, cookie?: string): RequestInit => ({
      method: 'POST',
      redirect: 'manual',
      headers: {
        'x-forwarded-proto': 'https',
        'content-type': 'application/x-www-form-urlencoded',
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: new URLSearchParams(body).toString(),
    });
    const bad = await fetch(`${base}/login`, form({ name: 'alice', password: 'wrong password!' }));
    expect(bad.status).toBe(401);
    const ok = await fetch(
      `${base}/login`,
      form({ name: 'alice', password: 'correct horse battery' }),
    );
    expect(ok.status).toBe(303);
    const setCookie = ok.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const cookie = setCookie.split(';')[0] as string;
    const workspaces = await call('/workspaces', { headers: { cookie } });
    const body = await workspaces.text();
    expect(body).toContain('Team &lt;One&gt;');
    expect(body).not.toContain('Team <One>');
    const csrf = /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? '';
    await store.setChannel('test', {
      teamId: 'T0TEAM1',
      channelId: 'C0GENERAL',
      name: 'general',
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
    slack.memberChannels.add('C0OTHER');
    const channels = await (
      await call('/workspaces/T0TEAM1/channels', { headers: { cookie } })
    ).text();
    expect(channels).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(channels).not.toContain('<script>x</script>');
    expect(channels).toContain('and answers in 1.');

    const senderForm = { botId: 'B0SENDER', channelIds: 'C0GENERAL' };
    const senders = `${base}/workspaces/T0TEAM1/trusted-senders`;
    const forged = await fetch(senders, form({ ...senderForm, csrf: 'forged' }, cookie));
    expect(forged.status).toBe(403);
    const saved = await fetch(senders, form({ ...senderForm, csrf }, cookie));
    expect(saved.status).toBe(303);
    const alertForm = { botId: 'B0ALERT', channelIds: 'C0ALERTS, C0OPS' };
    expect((await fetch(senders, form({ ...alertForm, csrf }, cookie))).status).toBe(303);
    const everywhereForm = { botId: 'B0FEED', allChannels: 'on' };
    expect((await fetch(senders, form({ ...everywhereForm, csrf }, cookie))).status).toBe(303);
    expect(
      (await fetch(senders, form({ ...everywhereForm, channelIds: 'C0OPS', csrf }, cookie))).status,
    ).toBe(400);
    expect((await fetch(senders, form({ botId: 'B0EMPTY', csrf }, cookie))).status).toBe(400);
    const duplicate = { ...senderForm, channelIds: 'C0GENERAL C0OPS' };
    expect((await fetch(senders, form({ ...duplicate, csrf }, cookie))).status).toBe(409);
    expect((await store.installation('T0TEAM1'))?.trustedBotSenders).toEqual([
      { botId: 'B0SENDER', channelIds: ['C0GENERAL'] },
      { botId: 'B0ALERT', channelIds: ['C0ALERTS', 'C0OPS'] },
      { botId: 'B0FEED', channelIds: [], allChannels: true },
    ]);
    expect(saved.headers.get('location')).toBe('/workspaces/T0TEAM1/defaults');
    slack.calls.length = 0;
    const defaults = await call('/workspaces/T0TEAM1/defaults', { headers: { cookie } });
    expect(defaults.status).toBe(200);
    const listed = await defaults.text();
    for (const botId of ['B0SENDER', 'B0ALERT', 'B0FEED']) expect(listed).toContain(botId);
    expect(listed).toContain('&lt;Sender&gt; bot <span class="id">B0SENDER</span>');
    expect(listed).not.toContain('<Sender>');
    expect(listed).toContain('#general');
    expect(listed).toContain('C0ALERTS, C0OPS');
    expect(listed).toContain('all channels');
    expect(slack.calls.filter((method) => method === 'bots.info')).toHaveLength(3);
    await call('/workspaces/T0TEAM1/defaults', { headers: { cookie } });
    expect(slack.calls.filter((method) => method === 'bots.info')).toHaveLength(3);
    const removed = await fetch(`${senders}/B0ALERT/delete`, form({ csrf }, cookie));
    expect(removed.status).toBe(303);
    expect(removed.headers.get('location')).toBe('/workspaces/T0TEAM1/defaults');
    expect(
      (await store.installation('T0TEAM1'))?.trustedBotSenders.map((row) => row.botId),
    ).toEqual(['B0SENDER', 'B0FEED']);
    const audit = (await store.listAudit(20)).find(
      (entry) => entry.action === 'installation.trustedBotSenders',
    );
    expect(audit?.actor).toBe('alice');

    let release = (): void => undefined;
    slack.botsInfoHold = new Promise<void>((resolve) => (release = resolve));
    const slowForm = { botId: 'B0SLOW', channelIds: 'C0GENERAL', csrf };
    expect((await fetch(senders, form(slowForm, cookie))).status).toBe(303);
    const started = Date.now();
    const waiting = await call('/workspaces/T0TEAM1/defaults', { headers: { cookie } });
    expect(waiting.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3_000);
    const waitingText = await waiting.text();
    expect(waitingText).toContain('B0SLOW');
    expect(waitingText).not.toContain('Slow bot');
    release();
    await vi.waitFor(
      async () =>
        expect(
          await (await call('/workspaces/T0TEAM1/defaults', { headers: { cookie } })).text(),
        ).toContain('Slow bot <span class="id">B0SLOW</span>'),
      { timeout: 5_000 },
    );
  });

  describe('tool instances', () => {
    const GITLAB_SECRET = 'glpat-secret-value-0001';
    const JIRA_SECRET = 'jira-secret-token-0001';
    const CONFLUENCE_SECRET = 'confluence-secret-token-0001';
    const CLOUD_ID = '11111111-2222-3333-4444-555555555555';
    const internalGet = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${base}/internal${path}`, {
        headers: { authorization: `Bearer ${INTERNAL}`, ...headers },
      });
    const report = (body: unknown): Promise<Response> =>
      fetch(`${base}/internal/tool-instances/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const currentDocument = async (): Promise<CompiledDocument> =>
      (await (await internalConfig()).json()) as CompiledDocument;
    type View = {
      id: string;
      hasCredential: boolean;
      credentialVersion: number;
      ready: boolean;
      detail: string | null;
      readiness: { state: string; current: boolean } | null;
      assignedTo: string[];
    };

    async function setup(): Promise<{ gitlab: View; atlassian: View }> {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const gitlab = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'gitlab',
        label: 'GitLab (example)',
        host: 'gitlab.example.com',
        credential: GITLAB_SECRET,
      });
      expect(gitlab.status).toBe(201);
      const atlassian = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'atlassian',
        label: 'Jira (example)',
        host: 'example.atlassian.net',
        settings: { cloudId: CLOUD_ID, email: 'owner@example.com' },
        credential: { jira: JIRA_SECRET, confluence: CONFLUENCE_SECRET },
      });
      expect(atlassian.status).toBe(201);
      return {
        gitlab: ((await gitlab.json()) as { instance: View }).instance,
        atlassian: ((await atlassian.json()) as { instance: View }).instance,
      };
    }

    function expectNoSecret(text: string): void {
      for (const secret of [GITLAB_SECRET, JIRA_SECRET, CONFLUENCE_SECRET])
        expect(text).not.toContain(secret);
    }

    it('keeps credentials write-only in the API, the audit log and the database', async () => {
      const { gitlab, atlassian } = await setup();
      expect(gitlab).toMatchObject({
        hasCredential: true,
        credentialVersion: 1,
        readiness: null,
        ready: false,
        detail: 'waiting for runtime readiness',
      });
      expect(gitlab.id).toMatch(/^ti_[a-f0-9]{16}$/);
      expect(atlassian).toMatchObject({ hasCredential: true, credentialVersion: 1 });
      const invalid = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'gitlab',
        label: 'bad',
        host: 'https://gitlab.example.com',
      });
      expect(invalid.status).toBe(400);
      expect(
        (await api('/installations/T0TEAM1/tools', 'POST', { kind: 'unknown', label: 'x' })).status,
      ).toBe(400);
      const replaced = await api(`/installations/T0TEAM1/tools/${gitlab.id}`, 'PUT', {
        credential: 'glpat-secret-value-0002',
      });
      expect(replaced.status).toBe(200);
      const replacedText = await replaced.text();
      expect(replacedText).not.toContain('glpat-secret-value-0002');
      expect((JSON.parse(replacedText) as { instance: View }).instance.credentialVersion).toBe(2);

      const listed = await (await api('/installations/T0TEAM1/tools')).text();
      expectNoSecret(listed);
      expect(listed).not.toContain('glpat-secret-value-0002');
      expect(listed).toContain(CLOUD_ID);
      const audit = await (await api('/audit?limit=1000')).text();
      expectNoSecret(audit);
      expect(audit).not.toContain('glpat-secret-value-0002');
      expect(audit).toContain('"credentialChanged":true');
      expectNoSecret(JSON.stringify(await currentDocument()));
      const stored = await store.all('SELECT credential_enc FROM tool_instances ORDER BY id');
      for (const row of stored) expect(row.credential_enc).toMatch(/^v1:/);
      expectNoSecret(JSON.stringify(stored));
      expect((await store.toolSecret(atlassian.id))?.credential).toBe(
        JSON.stringify({ jira: JIRA_SECRET, confluence: CONFLUENCE_SECRET }),
      );
      // A ciphertext is bound to its instance (AAD): a swapped one does not decrypt.
      const atlassianCipher = String(
        (await store.get('SELECT credential_enc FROM tool_instances WHERE id = ?', atlassian.id))
          ?.credential_enc,
      );
      await store.run(
        'UPDATE tool_instances SET credential_enc = ? WHERE id = ?',
        atlassianCipher,
        gitlab.id,
      );
      await expect(store.toolSecret(gitlab.id)).rejects.toThrow();
    });

    it('serves enabled instances to the runtimes with ETag revalidation', async () => {
      const { gitlab, atlassian } = await setup();
      const first = await internalGet('/tool-instances');
      expect(first.status).toBe(200);
      const text = await first.text();
      expectNoSecret(text);
      const body = JSON.parse(text) as {
        configVersion: number;
        instances: Array<Record<string, unknown>>;
      };
      expect(body.instances.map((row) => row.id).sort()).toEqual([gitlab.id, atlassian.id].sort());
      expect(body.instances.find((row) => row.id === atlassian.id)).toMatchObject({
        teamId: 'T0TEAM1',
        kind: 'atlassian',
        host: 'example.atlassian.net',
        settings: { cloudId: CLOUD_ID, email: 'owner@example.com', operations: null },
        credentialVersion: 1,
        hasCredential: true,
      });
      const etag = first.headers.get('etag') ?? '';
      expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
      expect((await internalGet('/tool-instances', { 'if-none-match': etag })).status).toBe(304);
      await api(`/installations/T0TEAM1/tools/${gitlab.id}`, 'PUT', { status: 'disabled' });
      const changed = await internalGet('/tool-instances', { 'if-none-match': etag });
      expect(changed.status).toBe(200);
      const after = (await changed.json()) as { instances: Array<{ id: string }> };
      expect(after.instances.map((row) => row.id)).toEqual([atlassian.id]);
      await api('/installations/T0TEAM1', 'DELETE');
      const none = (await (await internalGet('/tool-instances')).json()) as {
        instances: unknown[];
      };
      expect(none.instances).toEqual([]);
      // Proxied or unauthenticated callers get nothing.
      expect((await fetch(`${base}/internal/tool-instances`)).status).toBe(401);
    });

    it('releases no credential without the secret token, and only with it', async () => {
      const { gitlab } = await setup();
      const read = (token?: string) =>
        internalGet(`/tool-instances/${gitlab.id}/secret`, {
          'x-support-agent-caller': 'cli-runtime',
          ...(token === undefined ? {} : { 'x-support-agent-secret-token': token }),
        });
      // Not configured: the internal token alone releases nothing.
      for (const token of [undefined, INTERNAL, SECRET_READ]) {
        const refused = await read(token);
        expect(refused.status, token).toBe(403);
        expect(await refused.text()).not.toContain(GITLAB_SECRET);
      }
      config.secretToken = SECRET_READ;
      for (const token of [undefined, INTERNAL, 'wrong'.repeat(10)]) {
        const refused = await read(token);
        expect(refused.status, token).toBe(403);
        expect(await refused.text()).not.toContain(GITLAB_SECRET);
      }
      const ok = await read(config.secretToken);
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { credential: string }).credential).toBe(GITLAB_SECRET);
      const refusals = (await store.listAudit(50)).filter(
        (row) => row.action === 'tool.secret.refused',
      );
      expect(refusals.map((row) => row.detail)).toEqual(
        expect.arrayContaining([
          { caller: 'cli-runtime', secretToken: 'unconfigured' },
          { caller: 'cli-runtime', secretToken: 'missing' },
          { caller: 'cli-runtime', secretToken: 'wrong' },
        ]),
      );
      expect((await internalGet('/tool-instances')).status).toBe(200);
    });

    it('never releases a credential to the agent (caller runner), not even a GitLab one', async () => {
      const { gitlab, atlassian } = await setup();
      config.secretToken = SECRET_READ;
      const read = (id: string, headers: Record<string, string>) =>
        internalGet(`/tool-instances/${id}/secret`, {
          'x-support-agent-caller': 'runner',
          ...headers,
        });
      for (const [id, headers] of [
        [gitlab.id, {}],
        [gitlab.id, { 'x-support-agent-secret-token': SECRET_READ }],
        // The removed coding token unlocks nothing.
        [gitlab.id, { 'x-support-agent-coding-token': 'coding-read-token-coding-read-token-0001' }],
        [atlassian.id, { 'x-support-agent-secret-token': SECRET_READ }],
      ] as const) {
        const refused = await read(id, headers);
        expect(refused.status, `${id} ${JSON.stringify(headers)}`).toBe(403);
        const body = await refused.text();
        for (const secret of [GITLAB_SECRET, JIRA_SECRET, CONFLUENCE_SECRET])
          expect(body).not.toContain(secret);
      }
      const audit = await store.listAudit(50);
      expect(audit.filter((row) => row.action === 'tool.secret.read')).toEqual([]);
      expect(
        audit.filter((row) => row.action === 'tool.secret.refused').map((row) => row.detail),
      ).toEqual(
        expect.arrayContaining([
          { caller: 'runner' },
          { caller: 'runner', secretToken: 'missing' },
        ]),
      );
    });

    it('audits every internal secret read and refuses unusable instances', async () => {
      const { gitlab } = await setup();
      config.secretToken = SECRET_READ;
      const secretHeader = { 'x-support-agent-secret-token': SECRET_READ };
      const read = await internalGet(`/tool-instances/${gitlab.id}/secret`, {
        'x-support-agent-caller': 'cli-runtime',
        ...secretHeader,
      });
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        id: gitlab.id,
        kind: 'gitlab',
        teamId: 'T0TEAM1',
        credentialVersion: 1,
        credential: GITLAB_SECRET,
      });
      // Only the CLI runtime reads credentials; other callers read nothing.
      for (const caller of ['someone', 'web-runtime', 'runner', '']) {
        const refused = await internalGet(`/tool-instances/${gitlab.id}/secret`, {
          ...(caller === '' ? {} : { 'x-support-agent-caller': caller }),
          ...secretHeader,
        });
        expect(refused.status, caller).toBe(403);
        expect(await refused.text()).not.toContain(GITLAB_SECRET);
      }
      const reads = (await store.listAudit(50)).filter((row) => row.action === 'tool.secret.read');
      expect(reads.map((row) => [row.actor, row.target, row.detail])).toEqual([
        ['cli-runtime', gitlab.id, { credentialVersion: 1 }],
      ]);
      expect(
        (await store.listAudit(50)).filter((row) => row.action === 'tool.secret.refused'),
      ).toHaveLength(4);
      expect((await internalGet('/tool-instances/ti_0000000000000000/secret')).status).toBe(404);
      const code = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'codeMode',
        label: 'Code Mode',
      });
      const codeId = ((await code.json()) as { instance: View }).instance.id;
      expect((await internalGet(`/tool-instances/${codeId}/secret`)).status).toBe(404);
      await api(`/installations/T0TEAM1/tools/${gitlab.id}`, 'PUT', { status: 'disabled' });
      expect((await internalGet(`/tool-instances/${gitlab.id}/secret`)).status).toBe(404);
      expect(
        (await store.listAudit(50)).filter((row) => row.action === 'tool.secret.read'),
      ).toHaveLength(1);
    });

    it("serves a slack instance the workspace's bot token, versioned by the install", async () => {
      await setup();
      const created = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'slack',
        label: 'Slack users',
      });
      expect(created.status).toBe(201);
      const slackView = ((await created.json()) as { instance: View & { settings: unknown } })
        .instance;
      const installedAt = (await store.installation('T0TEAM1'))!.installedAt!;
      expect(slackView).toMatchObject({
        hasCredential: true,
        credentialVersion: installedAt,
        settings: {},
      });
      // It takes no credential of its own.
      const refusedCreate = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'slack',
        label: 'Slack 2',
        credential: 'xoxb-other-token-0001',
      });
      expect(refusedCreate.status).toBe(400);
      expect(await refusedCreate.text()).toContain("uses the workspace's bot token");
      const refusedPut = await api(`/installations/T0TEAM1/tools/${slackView.id}`, 'PUT', {
        credential: 'xoxb-other-token-0001',
      });
      expect(refusedPut.status).toBe(400);
      // Paired with a token: the cli-runtime reads it, audited.
      config.secretToken = SECRET_READ;
      const read = await internalGet(`/tool-instances/${slackView.id}/secret`, {
        'x-support-agent-caller': 'cli-runtime',
        'x-support-agent-secret-token': SECRET_READ,
      });
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        id: slackView.id,
        kind: 'slack',
        teamId: 'T0TEAM1',
        credentialVersion: installedAt,
        credential: BOT_TOKEN,
      });
      expect(
        (await store.listAudit(50)).filter(
          (row) => row.action === 'tool.secret.read' && row.target === slackView.id,
        ),
      ).toHaveLength(1);
      // The runner never reads it.
      expect(
        (
          await internalGet(`/tool-instances/${slackView.id}/secret`, {
            'x-support-agent-caller': 'runner',
            'x-support-agent-secret-token': SECRET_READ,
          })
        ).status,
      ).toBe(403);
      const listed = (await (await internalGet('/tool-instances')).json()) as {
        instances: Array<Record<string, unknown>>;
      };
      expect(listed.instances.find((row) => row.id === slackView.id)).toEqual({
        id: slackView.id,
        teamId: 'T0TEAM1',
        kind: 'slack',
        label: 'Slack users',
        host: 'slack.com',
        settings: {},
        credentialVersion: installedAt,
        hasCredential: true,
      });
      // The document carries the instance, never the token.
      await api(`/installations/T0TEAM1/channels/C0GENERAL/tools/slack`, 'PUT', {
        instanceId: slackView.id,
      });
      const document = await currentDocument();
      expect(JSON.stringify(document)).not.toContain(BOT_TOKEN);
      expect(
        document.toolAssignments?.[0]?.tools.find((tool) => tool.kind === 'slack'),
      ).toMatchObject({ credentialVersion: installedAt, ready: false });
      // A reinstall rotates the token and bumps the version.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await pair();
      const reinstalledAt = (await store.installation('T0TEAM1'))!.installedAt!;
      expect(reinstalledAt).toBeGreaterThan(installedAt);
      expect((await store.toolInstance(slackView.id))?.credentialVersion).toBe(reinstalledAt);
      expect(
        (await currentDocument()).toolAssignments?.[0]?.tools.find((tool) => tool.kind === 'slack')
          ?.credentialVersion,
      ).toBe(reinstalledAt);
    });

    it('reports a slack instance without a stored bot token as having no credential', async () => {
      await setup();
      const created = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'slack',
        label: 'Slack users',
      });
      const id = ((await created.json()) as { instance: View }).instance.id;
      await store.run('UPDATE installations SET bot_token_enc = NULL WHERE team_id = ?', 'T0TEAM1');
      expect(await store.toolInstance(id)).toMatchObject({ hasCredential: false });
      expect(
        (
          await internalGet(`/tool-instances/${id}/secret`, {
            'x-support-agent-caller': 'cli-runtime',
          })
        ).status,
      ).toBe(404);
    });

    it('assigns one instance per kind, refuses cross-team and deletes only unassigned instances', async () => {
      const { gitlab, atlassian } = await setup();
      const assigned = await api('/installations/T0TEAM1/channels/C0GENERAL/tools/gitlab', 'PUT', {
        instanceId: gitlab.id,
      });
      expect(assigned.status).toBe(200);
      const view = (await assigned.json()) as {
        configVersion: number;
        tools: Array<{ kind: string; instanceId: string; ready: boolean; detail: string | null }>;
        compiled: { tools: Array<{ instanceId: string }> } | null;
      };
      expect(view.tools).toEqual([
        {
          kind: 'gitlab',
          instanceId: gitlab.id,
          label: 'GitLab (example)',
          ready: false,
          detail: 'waiting for runtime readiness',
        },
      ]);
      expect(view.compiled?.tools.map((row) => row.instanceId)).toEqual([gitlab.id]);
      const document = await currentDocument();
      expect(document.version).toBe(view.configVersion);
      const policy = parseAuthorizationPolicy(JSON.stringify(document.authorizationPolicy));
      expect(policy.bindings).toEqual([
        { workspace: 'T0TEAM1', channels: ['C0GENERAL'], roles: ['user-gl'] },
      ]);

      // A second GitLab instance replaces the first.
      const second = await api('/installations/T0TEAM1/tools', 'POST', {
        kind: 'gitlab',
        label: 'GitLab (other)',
        host: 'gitlab.other.example',
      });
      const secondId = ((await second.json()) as { instance: View }).instance.id;
      await api('/installations/T0TEAM1/channels/C0GENERAL/tools/gitlab', 'PUT', {
        instanceId: secondId,
      });
      expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toEqual([
        { teamId: 'T0TEAM1', channelId: 'C0GENERAL', kind: 'gitlab', instanceId: secondId },
      ]);
      // Kind mismatch, unknown channel, disabled instance.
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0GENERAL/tools/datadog', 'PUT', {
            instanceId: atlassian.id,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0NOPE/tools/gitlab', 'PUT', {
            instanceId: gitlab.id,
          })
        ).status,
      ).toBe(404);
      await api(`/installations/T0TEAM1/tools/${gitlab.id}`, 'PUT', { status: 'disabled' });
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0GENERAL/tools/gitlab', 'PUT', {
            instanceId: gitlab.id,
          })
        ).status,
      ).toBe(409);
      // Another workspace's instance cannot be assigned or edited through this one.
      await store.saveInstallation('test', {
        teamId: 'T0OTHER',
        teamName: 'Other',
        botUserId: 'U0OTHERBOT',
        botId: 'B0OTHERBOT',
        botToken: 'xoxb-other',
        scopes: '',
      });
      const foreign = (
        await store.createToolInstance('test', 'T0OTHER', {
          kind: 'codeMode',
          label: 'Other',
        })
      ).instance;
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0GENERAL/tools/codeMode', 'PUT', {
            instanceId: foreign.id,
          })
        ).status,
      ).toBe(404);
      expect(
        (await api(`/installations/T0TEAM1/tools/${foreign.id}`, 'PUT', { label: 'x' })).status,
      ).toBe(404);
      expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toHaveLength(1);

      // Delete is refused while assigned, allowed after unassigning.
      const refused = await api(`/installations/T0TEAM1/tools/${secondId}`, 'DELETE');
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toContain('C0GENERAL');
      await api('/installations/T0TEAM1/channels/C0GENERAL/tools/gitlab', 'DELETE');
      expect((await api(`/installations/T0TEAM1/tools/${secondId}`, 'DELETE')).status).toBe(200);
      expect(await store.toolInstance(secondId)).toBeNull();

      // Removing the workspace removes its instances and assignments.
      await api('/installations/T0TEAM1', 'DELETE');
      expect(await store.listToolInstances('T0TEAM1')).toEqual([]);
      expect(await store.listChannelTools('T0TEAM1')).toEqual([]);
    });

    it('recompiles on readiness changes only and ignores stale or unknown reports', async () => {
      const { gitlab } = await setup();
      await api('/installations/T0TEAM1/channels/C0GENERAL/tools/gitlab', 'PUT', {
        instanceId: gitlab.id,
      });
      const before = await currentDocument();
      const ready = {
        reporter: 'cli-runtime',
        statuses: [
          { instanceId: gitlab.id, state: 'ready', toolsCount: null, credentialVersion: 1 },
          { instanceId: 'ti_00000000000000aa', state: 'ready', credentialVersion: 1 },
        ],
      };
      expect((await report(ready)).status).toBe(204);
      const readyDoc = await currentDocument();
      expect(readyDoc.version).toBe(before.version + 1);
      expect(readyDoc.toolAssignments[0]?.tools[0]).toMatchObject({ ready: true, detail: null });
      const statusRows = async () =>
        (await store.listAudit(100)).filter((row) => row.action === 'tool.status');
      expect(await statusRows()).toHaveLength(1);
      expect((await statusRows())[0]).toMatchObject({ actor: 'cli-runtime', target: gitlab.id });
      // A repeat refreshes the time only.
      expect((await report(ready)).status).toBe(204);
      expect((await currentDocument()).version).toBe(readyDoc.version);
      expect(await statusRows()).toHaveLength(1);
      // A stale probe (older credential version) is ignored.
      await report({
        reporter: 'cli-runtime',
        statuses: [{ instanceId: gitlab.id, state: 'error', detail: 'old', credentialVersion: 0 }],
      });
      expect((await currentDocument()).version).toBe(readyDoc.version);
      // An error recompiles, with a sanitized, bounded detail.
      await report({
        reporter: 'cli-runtime',
        statuses: [
          {
            instanceId: gitlab.id,
            state: 'error',
            detail: `token rejected\u0000\n(401) ${'x'.repeat(400)}`,
            credentialVersion: 1,
          },
        ],
      });
      const errorDoc = await currentDocument();
      expect(errorDoc.version).toBe(readyDoc.version + 1);
      const detail = errorDoc.toolAssignments[0]?.tools[0]?.detail ?? '';
      expect(detail.startsWith('token rejected (401) x')).toBe(true);
      expect(detail).toHaveLength(200);
      const tools = (await (await api('/installations/T0TEAM1/tools')).json()) as {
        instances: View[];
      };
      expect(tools.instances.find((row) => row.id === gitlab.id)?.readiness).toMatchObject({
        state: 'error',
        current: true,
      });
      expect(tools.instances.find((row) => row.id === gitlab.id)).toMatchObject({
        ready: false,
        detail: errorDoc.toolAssignments[0]?.tools[0]?.detail,
      });
      // A new credential drops readiness until the runtime probes it again.
      await api(`/installations/T0TEAM1/tools/${gitlab.id}`, 'PUT', {
        credential: 'glpat-secret-value-0003',
      });
      expect((await currentDocument()).toolAssignments[0]?.tools[0]).toMatchObject({
        ready: false,
        detail: 'waiting for runtime readiness',
        credentialVersion: 2,
      });
      expect(await store.toolStatus(gitlab.id)).toBeNull();
      // Bad reports are refused.
      expect((await report({ reporter: 'agent', statuses: [] })).status).toBe(400);
      expect(
        (
          await report({
            reporter: 'cli-runtime',
            statuses: [{ instanceId: gitlab.id, state: 'fine', credentialVersion: 2 }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await report({
            reporter: 'cli-runtime',
            statuses: Array.from({ length: 257 }, () => ready.statuses[0]),
          })
        ).status,
      ).toBe(400);
    });

    it('checks combined channel edits at the final 64-role boundary and rolls back an excess', async () => {
      const { gitlab } = await setup();
      const team = 'T0TEAM1',
        channel = 'C0GENERAL',
        actor = 'fixture';
      await store.mcp.switch(actor, true);
      const ids: string[] = [];
      for (let i = 0; i < 64; i++)
        ids.push(
          (
            await store.mcp.create(actor, team, {
              slug: 'server-' + i,
              label: 'Server',
              endpoint: 'https://example.invalid/mcp',
              token: 'synthetic-fixture-token',
            })
          ).id,
        );
      for (let i = 0; i < 3; i++) {
        const peer = 'CPEER' + i;
        await store.setChannel(actor, {
          teamId: team,
          channelId: peer,
          name: peer,
          enabled: true,
          isPrivate: false,
          botMember: true,
        });
        await store.mcp.assign(
          actor,
          team,
          peer,
          ids.slice(i * 16, i * 16 + 16),
          (await store.mcp.assignmentView(team, peer)).fingerprint,
        );
      }
      const initial = ids.slice(48, 62);
      await store.setChannelTools(
        actor,
        team,
        channel,
        { gitlab: gitlab.id },
        { ids: initial, fingerprint: (await store.mcp.assignmentView(team, channel)).fingerprint },
      );
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
      const path = '/workspaces/' + team + '/channels/' + channel + '/tools';
      const page = await call(path, { headers: { cookie } });
      const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
      const fingerprint = (await store.mcp.assignmentView(team, channel)).fingerprint;
      const settings = (await store.channelSettings(team, channel)).fingerprint;
      const save = (selected: string[]) =>
        form(
          path,
          {
            csrf,
            fingerprint: settings,
            mcpFingerprint: fingerprint,
            kind_gitlab: 'none',
            ...Object.fromEntries(selected.map((id) => ['mcp_' + id, 'on'])),
          },
          cookie,
        );
      const audits = () => store.get('SELECT count(*) AS n FROM audit');
      const count = Number((await audits())!.n);
      const before = (await store.currentDocument())!;
      expect(
        Object.keys(parseAuthorizationPolicy(JSON.stringify(before.authorizationPolicy)).roles),
      ).toHaveLength(64);
      await save(ids.slice(48));
      expect(await store.currentDocument()).toEqual(before);
      expect(await store.mcp.assignments(team, channel)).toEqual([...initial].sort());
      expect(await store.listChannelTools(team, channel)).toHaveLength(1);
      expect((await audits())!.n).toBe(count);
      await save(ids.slice(48, 63));
      expect(await store.listChannelTools(team, channel)).toHaveLength(0);
      expect(await store.mcp.assignments(team, channel)).toEqual(ids.slice(48, 63).sort());
      const after = (await store.currentDocument())!;
      expect(after.version).toBe(before.version + 1);
      expect(
        Object.keys(parseAuthorizationPolicy(JSON.stringify(after.authorizationPolicy)).roles),
      ).toHaveLength(64);
      expect((await audits())!.n).toBe(count + 1);
    });

    it('checks the MCP assignment fingerprint and CSRF before changing either tool selection', async () => {
      const { gitlab } = await setup();
      const ids: string[] = [];
      for (const slug of ['first', 'second']) {
        const s = await store.mcp.create('fixture', 'T0TEAM1', {
          slug,
          label: 'Same & label',
          endpoint: 'https://example.invalid/mcp',
          token: 'synthetic-token-for-test',
        });
        ids.push(s.id);
      }
      const path = '/installations/T0TEAM1/channels/C0GENERAL/mcp-servers';
      const view = async () =>
        (await (await api(path)).json()) as { serverIds: string[]; fingerprint: string };
      const first = await view();
      expect((await api(path, 'PUT', { serverIds: ids })).status).toBe(409);
      expect(await view()).toEqual(first);
      expect(
        (await api(path, 'PUT', { serverIds: ids, fingerprint: first.fingerprint })).status,
      ).toBe(200);
      const both = await view();
      expect(both.serverIds).toEqual([...ids].sort());
      expect(
        (await api(path, 'PUT', { serverIds: [], fingerprint: first.fingerprint })).status,
      ).toBe(409);
      expect(await view()).toEqual(both);

      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const ui = '/workspaces/T0TEAM1/channels/C0GENERAL/tools';
      const page = async () => (await call(ui, { headers: { cookie } })).text();
      expect(await page()).not.toContain('name="mcpFingerprint"');
      await store.mcp.switch('fixture', true);
      const rendered = await page();
      for (const slug of ['first', 'second'])
        expect(rendered).toMatch(
          new RegExp(
            `Same &amp; label <span class="id muted">${slug}</span>\\s*<span class="badge">MCP</span>`,
          ),
        );
      const csrf = /name="csrf" value="([^"]+)"/.exec(rendered)![1]!;
      const fingerprint = (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint;
      expect(rendered).toContain(`name="mcpFingerprint" value="${both.fingerprint}"`);
      expect(
        (await form(ui, { fingerprint, mcpFingerprint: both.fingerprint }, cookie)).status,
      ).toBe(403);
      const stale = await form(
        ui,
        { csrf, fingerprint, mcpFingerprint: first.fingerprint, kind_gitlab: gitlab.id },
        cookie,
      );
      expect(stale.status).toBe(409);
      const conflict = await stale.text();
      expect(conflict).toContain(
        'Someone changed this channel while you edited. The page shows the current tools.',
      );
      expect(conflict).toContain(`name="mcpFingerprint" value="${both.fingerprint}"`);
      expect(conflict).not.toMatch(
        new RegExp(`name="kind_gitlab"\\s+value="${gitlab.id}"\\s+checked`),
      );
      expect(await view()).toEqual(both);
      expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toEqual([]);
      await form(ui, { csrf, fingerprint, mcpFingerprint: both.fingerprint }, cookie);
      const empty = await view();
      expect(empty.serverIds).toEqual([]);
      await form(
        ui,
        {
          csrf,
          fingerprint,
          mcpFingerprint: empty.fingerprint,
          ...Object.fromEntries(ids.map((id) => ['mcp_' + id, 'on'])),
        },
        cookie,
      );
      expect((await view()).serverIds).toEqual(both.serverIds);
      const unchanged = {
        csrf,
        fingerprint,
        mcpFingerprint: both.fingerprint,
        ...Object.fromEntries(ids.map((id) => ['mcp_' + id, 'on'])),
      };
      const countAssigns = async () =>
        (await store.get("SELECT count(*) AS n FROM audit WHERE action='mcp.assign'"))?.n;
      const count = await countAssigns(),
        version = (await store.currentDocument())!.version;
      await form(ui, unchanged, cookie);
      expect((await store.currentDocument())?.version).toBe(version);
      expect(await countAssigns()).toBe(count);
      await form(ui, { ...unchanged, kind_gitlab: gitlab.id }, cookie);
      expect(await countAssigns()).toBe(count);
    });

    it('manages instances and channel tools through the UI without ever showing a credential', async () => {
      const { gitlab, atlassian } = await setup();
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const signedIn = await form(
        '/login',
        { name: 'alice', password: 'correct horse battery' },
        '',
      );
      const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0] as string;
      const page = async (path: string): Promise<string> =>
        await (await call(path, { headers: { cookie } })).text();
      let tools = await page('/workspaces/T0TEAM1/tools');
      expectNoSecret(tools);
      expect(tools).toContain('GitLab (example)');
      expect(tools).toContain('Not checked yet');
      expect(await page('/workspaces')).toContain('/workspaces/T0TEAM1/tools');
      expect(await page('/workspaces/T0TEAM1/channels')).toContain(
        '/workspaces/T0TEAM1/channels/C0GENERAL/settings',
      );
      const csrf = /name="csrf" value="([^"]+)"/.exec(tools)?.[1] ?? '';

      const created = await form(
        '/workspaces/T0TEAM1/tools',
        {
          csrf,
          kind: 'datadog',
          label: 'Datadog',
          host: 'datadoghq.eu',
          toolsets: 'all',
          denyTools: 'a_b, c_d',
          credential: 'dd-secret-token-0001',
        },
        cookie,
      );
      expect(created.status).toBe(303);
      expect(created.headers.get('location')).toBe('/workspaces/T0TEAM1/tools');
      const datadog = (await store.listToolInstances('T0TEAM1')).find(
        (row) => row.kind === 'datadog',
      );
      expect(datadog).toMatchObject({
        host: 'datadoghq.eu',
        settings: { toolsets: 'all', denyTools: ['a_b', 'c_d'] },
        hasCredential: true,
      });
      await form(
        '/workspaces/T0TEAM1/tools',
        {
          csrf,
          kind: 'cloudflare',
          label: 'Cloudflare',
          accountId: '',
          zones: 'shop.example.com\r\ncloud.example.com\r\n',
          credential: 'cf-secret-token-0001',
        },
        cookie,
      );
      expect(
        (await store.listToolInstances('T0TEAM1')).find((row) => row.kind === 'cloudflare'),
      ).toMatchObject({
        host: 'api.cloudflare.com',
        settings: { accountId: null, zones: ['cloud.example.com', 'shop.example.com'] },
        hasCredential: true,
      });
      expect(await page('/workspaces/T0TEAM1/tools')).not.toContain('cf-secret-token-0001');
      await form(
        '/workspaces/T0TEAM1/tools',
        {
          csrf,
          kind: 'optimizely',
          label: 'Optimizely',
          credential: '2:optimizely-secret-token-0001',
        },
        cookie,
      );
      expect(
        (await store.listToolInstances('T0TEAM1')).find((row) => row.kind === 'optimizely'),
      ).toMatchObject({
        host: 'api.optimizely.com',
        settings: {},
        hasCredential: true,
      });
      expect(await page('/workspaces/T0TEAM1/tools')).not.toContain('optimizely-secret-token-0001');
      // A validation error comes back as a notice, not a stored instance.
      const invalid = await form(
        '/workspaces/T0TEAM1/tools',
        { csrf, kind: 'gitlab', label: 'Bad', host: 'not a host' },
        cookie,
      );
      expect(invalid.headers.get('location')).toBe('/workspaces/T0TEAM1/tools/new?kind=gitlab');
      tools = await page('/workspaces/T0TEAM1/tools/new?kind=gitlab');
      expect(tools).toContain('host must be');
      expect(tools).not.toContain('dd-secret-token-0001');
      // Edit without a credential keeps it.
      const edited = await form(
        `/workspaces/T0TEAM1/tools/${gitlab.id}`,
        { csrf, label: 'GitLab (renamed)', host: 'gitlab.example.com', credential: '' },
        cookie,
      );
      expect(edited.headers.get('location')).toBe(`/workspaces/T0TEAM1/tools/${gitlab.id}`);
      expect(await store.toolInstance(gitlab.id)).toMatchObject({
        label: 'GitLab (renamed)',
        credentialVersion: 1,
        note: null,
      });
      await form(
        `/workspaces/T0TEAM1/tools/${gitlab.id}`,
        {
          csrf,
          label: 'GitLab (renamed)',
          host: 'gitlab.example.com',
          note: 'Start from <the> project path.',
        },
        cookie,
      );
      expect(await store.toolInstance(gitlab.id)).toMatchObject({
        note: 'Start from <the> project path.',
      });
      tools = await page(`/workspaces/T0TEAM1/tools/${gitlab.id}`);
      expect(tools).toContain('name="note"');
      expect(tools).toContain('Start from &lt;the&gt; project path.');
      await form(
        `/workspaces/T0TEAM1/tools/${gitlab.id}`,
        { csrf, label: 'GitLab (renamed)', host: 'gitlab.example.com', note: '' },
        cookie,
      );
      expect(await store.toolInstance(gitlab.id)).toMatchObject({ note: null });
      const rotated = await form(
        `/workspaces/T0TEAM1/tools/${atlassian.id}`,
        {
          csrf,
          label: 'Jira (example)',
          host: 'example.atlassian.net',
          cloudId: CLOUD_ID,
          email: 'owner@example.com',
          ...Object.fromEntries(ATLASSIAN_READ_OPERATIONS.map((name) => [`op_${name}`, 'on'])),
          credentialJira: 'jira-secret-token-0002',
          credentialConfluence: '',
        },
        cookie,
      );
      expect(rotated.status).toBe(303);
      expect(JSON.parse((await store.toolSecret(atlassian.id))?.credential ?? '{}')).toEqual({
        jira: 'jira-secret-token-0002',
        confluence: CONFLUENCE_SECRET,
      });
      expect(await store.toolInstance(atlassian.id)).toMatchObject({ credentialVersion: 2 });

      const channelPath = '/workspaces/T0TEAM1/channels/C0GENERAL/tools';
      const settingsPath = '/workspaces/T0TEAM1/channels/C0GENERAL/settings';
      const save = async (body: Record<string, string>, path = settingsPath) =>
        await form(
          path,
          {
            csrf,
            fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
            ...body,
          },
          cookie,
        );
      const assign = await save(
        {
          kind_gitlab: gitlab.id,
          kind_datadog: datadog?.id ?? '',
          kind_codeMode: 'none',
        },
        channelPath,
      );
      expect(assign.status).toBe(303);
      expect(assign.headers.get('location')).toBe(channelPath);
      expect((await store.listChannelTools('T0TEAM1', 'C0GENERAL')).map((row) => row.kind)).toEqual(
        ['datadog', 'gitlab'],
      );
      const configPage = await page('/config');
      expect(configPage).toContain('Configuration in force');
      const savedModel = await form(
        '/workspaces/T0TEAM1/tools/model',
        { csrf, key: 'opus' },
        cookie,
      );
      expect(savedModel.headers.get('location')).toBe('/workspaces/T0TEAM1/defaults');
      expect(await store.modelAssignment('T0TEAM1', null)).toBe('opus');
      expect(await page('/workspaces/T0TEAM1/defaults')).toContain('Runs use opus');
      await save({ key: 'sonnet', effort: 'medium' });
      expect(await store.modelAssignment('T0TEAM1', 'C0GENERAL')).toBe('sonnet');
      expect((await store.channelSettings('T0TEAM1', 'C0GENERAL')).effort).toBe('medium');
      expect(await page(channelPath)).toContain('It uses 2 tools and sonnet');
      const refused = await save({ key: 'gpt', prompt: 'Typed <text> kept.' });
      expect(refused.status).toBe(400);
      const channelPage = await refused.text();
      expect(channelPage).toContain('unknown model gpt');
      expect(channelPage).toContain(
        'Your instructions are kept; everything else shows the current',
      );
      expect(channelPage).toContain('Typed &lt;text&gt; kept.</textarea');
      expect(await store.modelAssignment('T0TEAM1', 'C0GENERAL')).toBe('sonnet');
      expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBeNull();
      expect(channelPage).toContain('Inherit (workspace default: opus)');
      for (const gone of [
        'rotates the native session',
        'What the agent enforces',
        'CLAUDE_MAX_PROMPT_CHARS',
        'config v',
        'C0GENERAL</span>',
        'Not assigned',
      ])
        expect(channelPage).not.toContain(gone);
      const toolsPage = await page(channelPath);
      expect(toolsPage).toContain('GitLab (renamed) (gitlab.example.com)');
      expect(toolsPage).toContain('switch for coding');
      const relabel = async (label: string) =>
        await form(
          `/workspaces/T0TEAM1/tools/${gitlab.id}`,
          { csrf, label, host: 'gitlab.example.com' },
          cookie,
        );
      expect((await relabel('GitLab (GitLab.Example.com)')).status).toBe(303);
      const hostOnce = await page(channelPath);
      expect(hostOnce).toContain('GitLab (GitLab.Example.com)');
      expect(hostOnce).not.toContain('(gitlab.example.com)');
      await relabel('GitLab (renamed)');
      expect(channelPage).toMatch(/name="autoReplies"\s+checked[\s\S]*name="newThreads"\s+\/>/);
      await save({ autoReplies: 'off', newThreads: 'on' });
      expect(await store.channelSettings('T0TEAM1', 'C0GENERAL')).toMatchObject({
        autoReplies: false,
        newThreads: true,
      });
      expect(
        (await store.currentDocument())?.toolAssignments.find(
          (row) => row.channelId === 'C0GENERAL',
        ),
      ).toMatchObject({ autoReplies: false, newThreads: true });
      const repliesPage = await page(settingsPath);
      expect(repliesPage).toContain('Saved.');
      expect(repliesPage).toContain(
        'The assistant answers mentions and new top-level messages here.',
      );
      expect(repliesPage).toMatch(/name="autoReplies"\s+\/>[\s\S]*name="newThreads"\s+checked/);
      expectNoSecret(channelPage);

      const savedPrompt = await form(
        '/workspaces/T0TEAM1/tools/prompt',
        { csrf, text: 'Answer in <German>.' },
        cookie,
      );
      expect(savedPrompt.headers.get('location')).toBe('/workspaces/T0TEAM1/defaults');
      expect(await store.promptAssignment('T0TEAM1', null)).toBe('Answer in <German>.');
      const defaults = await page('/workspaces/T0TEAM1/defaults');
      expect(defaults).toContain('Workspace instructions saved.');
      expect(defaults).toContain('Answer in &lt;German&gt;.');
      let promptPage = await page(settingsPath);
      expect(promptPage).toContain('follows the workspace instructions');
      expect(promptPage).toContain('Workspace instructions (19');
      expect(promptPage).toContain('<pre>Answer in &lt;German&gt;.</pre>');
      await save({ prompt: 'Line one\r\nLine two' });
      expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBe('Line one\nLine two');
      const tooLong = await save({ prompt: 'x'.repeat(4001) });
      expect(tooLong.status).toBe(400);
      expect(await tooLong.text()).toContain('at most 4000 characters');
      promptPage = await page(settingsPath);
      expect(promptPage).toContain('follows this channel&#39;s own instructions');
      expect(promptPage).not.toMatch(/>Clear<\/button>/);
      await save({ prompt: '' });
      expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBeNull();
      // Delete is refused while assigned.
      const refusedDelete = await form(
        `/workspaces/T0TEAM1/tools/${gitlab.id}/delete`,
        { csrf },
        cookie,
      );
      expect(refusedDelete.headers.get('location')).toBe(`/workspaces/T0TEAM1/tools/${gitlab.id}`);
      expect(await store.toolInstance(gitlab.id)).not.toBeNull();
      expect(await page(`/workspaces/T0TEAM1/tools/${gitlab.id}`)).toContain('unassign it first');
    });

    describe('channel page', () => {
      const channel = '/workspaces/T0TEAM1/channels/C0GENERAL';
      const ui = `${channel}/settings`;
      const toolsUi = `${channel}/tools`;
      const signIn = async () => {
        await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
        const login = await form(
          '/login',
          { name: 'alice', password: 'correct horse battery' },
          '',
        );
        const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
        const page = async (path = ui) => (await call(path, { headers: { cookie } })).text();
        const fields = (html: string) => ({
          csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]!,
          fingerprint: /name="fingerprint" value="([^"]+)"/.exec(html)![1]!,
        });
        return { cookie, page, fields };
      };

      const browserBody = (html: string, prompt?: string): Array<[string, string]> => {
        const start = html.indexOf('id="channel">');
        const form = html.slice(start, html.indexOf('</form>', start));
        const text = (value: string) =>
          value
            .replaceAll('&lt;', '<')
            .replaceAll('&gt;', '>')
            .replaceAll('&quot;', '"')
            .replaceAll('&#39;', "'")
            .replaceAll('&amp;', '&');
        const attr = (tag: string, name: string) =>
          new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
        const body: Array<[string, string]> = [];
        for (const [element] of form.matchAll(
          /<input\b[^>]*>|<select\b[\s\S]*?<\/select>|<textarea\b[\s\S]*?<\/textarea>/g,
        )) {
          const name = attr(element, 'name');
          if (name === undefined) continue;
          if (element.startsWith('<textarea'))
            body.push([
              name,
              prompt ??
                text(element.slice(element.indexOf('>') + 1, -'</textarea>'.length)).replace(
                  /^\n/,
                  '',
                ),
            ]);
          else if (element.startsWith('<select')) {
            const options = [...element.matchAll(/<option\b[^>]*>/g)].map(([tag]) => tag);
            const chosen = options.find((tag) => /\sselected\b/.test(tag)) ?? options[0]!;
            body.push([name, text(attr(chosen, 'value')!)]);
          } else if (attr(element, 'type') !== 'checkbox' || /\schecked\b/.test(element))
            body.push([name, text(attr(element, 'value') ?? 'on')]);
        }
        return body;
      };
      const post = (cookie: string, body: Array<[string, string]>, path = ui) =>
        fetch(`${base}${path}`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'x-forwarded-proto': 'https', cookie },
          body: new URLSearchParams(body),
        });

      it('re-renders a conflict with the current settings and the typed instructions, so the next Save keeps both', async () => {
        const { gitlab } = await setup();
        const { cookie, page } = await signIn();
        const stale = await page();
        const settings = (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint;
        await store.setChannelSettings(
          'other',
          'T0TEAM1',
          'C0GENERAL',
          settings,
          { newThreads: true, model: 'opus' },
          config.models!.keys,
        );
        await store.assignTool('other', 'T0TEAM1', 'C0GENERAL', 'gitlab', gitlab.id);
        const typed = 'Typed while someone else saved.';
        const body = browserBody(stale, typed);
        expect(body).toEqual(
          expect.arrayContaining([
            ['newThreads', 'off'],
            ['key', 'inherit'],
            ['prompt', typed],
          ]),
        );
        expect(body.some(([name]) => name.includes('kind_'))).toBe(false);
        const conflict = await post(cookie, body);
        expect(conflict.status).toBe(409);
        const rendered = await conflict.text();
        expect(rendered).toContain(
          'Someone changed this channel while you edited. Your instructions are kept; everything else shows the current settings. Check and save again.',
        );
        expect(rendered).toContain(`${typed}</textarea`);
        expect(rendered).toMatch(/name="newThreads"\s+checked/);
        expect(rendered).toMatch(/<option value="opus"\s+selected>/);
        expect(rendered).not.toContain('name="kind_');
        expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBeNull();
        expect((await post(cookie, browserBody(rendered, typed))).status).toBe(303);
        expect(await store.channelSettings('T0TEAM1', 'C0GENERAL')).toMatchObject({
          prompt: typed,
          model: 'opus',
          autoReplies: true,
          newThreads: true,
        });
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
          { kind: 'gitlab', instanceId: gitlab.id },
        ]);
      });

      it('keeps instructions someone else saved when a stale Save left them unedited', async () => {
        await setup();
        const { cookie, page } = await signIn();
        const stale = await page();
        await store.setChannelSettings(
          'other',
          'T0TEAM1',
          'C0GENERAL',
          (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
          { prompt: 'Their <instructions>.' },
          null,
        );
        const untick = (body: Array<[string, string]>) =>
          body.filter(([name, value]) => !(name === 'autoReplies' && value === 'on'));
        const conflict = await post(cookie, untick(browserBody(stale)));
        expect(conflict.status).toBe(409);
        const rendered = await conflict.text();
        expect(rendered).toContain('Their &lt;instructions&gt;.</textarea');
        expect((await post(cookie, untick(browserBody(rendered)))).status).toBe(303);
        expect(await store.channelSettings('T0TEAM1', 'C0GENERAL')).toMatchObject({
          prompt: 'Their <instructions>.',
          autoReplies: false,
        });
      });

      it('offers one connection as a checkbox and several as a select, and keeps a turned-off one', async () => {
        await setup();
        const { cookie, page, fields } = await signIn();
        const create = async (label: string) =>
          (await store.createToolInstance('test', 'T0TEAM1', { kind: 'webFetch', label })).instance
            .id;
        const first = await create('Fetch one');
        let html = await page(toolsUi);
        expect(html).toMatch(
          new RegExp(
            `name="kind_webFetch" value="none" />\\s*<input\\s+type="checkbox"\\s+id="kind_webFetch"\\s+name="kind_webFetch"\\s+value="${first}"\\s*/>`,
          ),
        );
        const second = await create('Fetch two');
        html = await page(toolsUi);
        expect(html).toContain('<select id="kind_webFetch" name="kind_webFetch"');
        expect(html).toMatch(/<option value="none"\s+selected>None<\/option>/);
        await store.assignTool('test', 'T0TEAM1', 'C0GENERAL', 'webFetch', second);
        await store.updateToolInstance('test', second, { status: 'disabled' });
        html = await page(toolsUi);
        expect(html).toContain('Not working: instance disabled');
        expect(html).toMatch(new RegExp(`<option value="${second}"\\s+selected>`));
        expect(html).not.toContain(' disabled ');
        expect((await post(cookie, browserBody(html), toolsUi)).status).toBe(303);
        expect(
          (await form(ui, { ...fields(await page()), prompt: 'Only the instructions.' }, cookie))
            .status,
        ).toBe(303);
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
          { kind: 'webFetch', instanceId: second },
        ]);
      });

      it('saves on a deployment without a model catalog', async () => {
        await setup();
        config.models = null;
        const { cookie, page, fields } = await signIn();
        const html = await page();
        expect(html).not.toContain('name="key"');
        expect(html).not.toContain('name="effort"');
        expect((await form(ui, { ...fields(html), prompt: 'No catalog.' }, cookie)).status).toBe(
          303,
        );
        expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBe('No catalog.');
      });

      it('turns the channel off and on from the Tools tab and comes back to it', async () => {
        await setup();
        const { cookie, page, fields } = await signIn();
        const switchForm = (html: string, label: string) => {
          const match = [
            ...html
              .slice(0, html.indexOf(`>${label}</button>`))
              .matchAll(
                /<form class="inline" method="post" action="([^"]+)">([\s\S]*?)(?=<form|$)/g,
              ),
          ].at(-1)!;
          return {
            action: match[1]!,
            body: Object.fromEntries(
              [...match[2]!.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(([, n, v]) => [
                n!,
                v!,
              ]),
            ),
          };
        };
        const turnOff = switchForm(await page(toolsUi), 'Turn off');
        expect(turnOff).toMatchObject({
          action: channel,
          body: { enabled: 'false', back: 'tools' },
        });
        const off = await form(turnOff.action, turnOff.body, cookie);
        expect(off.headers.get('location')).toBe(toolsUi);
        const html = await page(toolsUi);
        expect(html).toContain('Channel turned off.');
        expect(html).toContain('stays quiet while it is off');
        expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(false);
        const turnOn = switchForm(html, 'Turn on');
        expect(turnOn.body).toMatchObject({ enabled: 'true', back: 'tools' });
        const on = await form(turnOn.action, turnOn.body, cookie);
        expect(on.headers.get('location')).toBe(toolsUi);
        expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
        const { csrf } = fields(await page());
        for (const back of [undefined, 'delete', '../config'])
          expect(
            (
              await form(channel, { csrf, enabled: 'true', ...(back && { back }) }, cookie)
            ).headers.get('location'),
          ).toBe(ui);
      });

      it('gives each tab its own content and marks it in the tab row', async () => {
        await setup();
        const { page } = await signIn();
        const current = (html: string) =>
          /<nav class="tabs" aria-label="Channel">[\s\S]*?href="([^"]+)"\s+aria-current="page"/.exec(
            html,
          )?.[1];
        const settings = await page(ui);
        expect(current(settings)).toBe(ui);
        expect(settings).toContain(`action="${ui}"`);
        expect(settings).toContain('name="prompt"');
        expect(settings).toContain(`action="${channel}/test"`);
        expect(settings).not.toContain('name="kind_');
        const tools = await page(toolsUi);
        expect(current(tools)).toBe(toolsUi);
        expect(tools).toContain('name="kind_gitlab"');
        expect(tools).not.toContain('name="prompt"');
        expect(tools).not.toContain('name="fingerprint"');
        expect(tools).not.toContain(`action="${channel}/test"`);
        const webhooks = await page(`${channel}/webhooks`);
        expect(current(webhooks)).toBe(`${channel}/webhooks`);
        expect(webhooks).toContain('id="webhooks"');
        expect(webhooks).not.toContain('name="kind_');
        expect(webhooks).not.toContain('name="prompt"');
        for (const html of [settings, tools, webhooks])
          expect(html).toContain('The assistant answers mentions and follow-ups here.');
      });

      it('saves Settings without touching tools someone changed meanwhile', async () => {
        const { gitlab } = await setup();
        const { cookie, page } = await signIn();
        const stale = await page();
        await store.assignTool('other', 'T0TEAM1', 'C0GENERAL', 'gitlab', gitlab.id);
        const saved = await post(cookie, browserBody(stale, 'Only settings.'));
        expect(saved.status).toBe(303);
        expect(saved.headers.get('location')).toBe(ui);
        expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBe('Only settings.');
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
          { kind: 'gitlab', instanceId: gitlab.id },
        ]);
      });

      it('saves Tools without touching settings someone changed meanwhile', async () => {
        const { gitlab } = await setup();
        const { cookie, page } = await signIn();
        const stale = await page(toolsUi);
        await store.setChannelSettings(
          'other',
          'T0TEAM1',
          'C0GENERAL',
          (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
          { prompt: 'Their instructions.', newThreads: true },
          null,
        );
        const body = browserBody(stale).map(([name, value]): [string, string] =>
          name === 'kind_gitlab' ? [name, gitlab.id] : [name, value],
        );
        expect(body.map(([name]) => name)).not.toContain('fingerprint');
        const saved = await post(cookie, body, toolsUi);
        expect(saved.status).toBe(303);
        expect(saved.headers.get('location')).toBe(toolsUi);
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
          { kind: 'gitlab', instanceId: gitlab.id },
        ]);
        expect(await store.channelSettings('T0TEAM1', 'C0GENERAL')).toMatchObject({
          prompt: 'Their instructions.',
          newThreads: true,
        });
      });

      it('shows no Save on a Tools tab with nothing to choose', async () => {
        await pair();
        await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
        const { page } = await signIn();
        const html = await page(toolsUi);
        expect(html).toContain('More tools can be added under');
        expect(html).not.toContain('Save changes');
      });
    });
  });

  describe('channel model', () => {
    type ModelBody = {
      model: {
        effective: string | null;
        source: string;
        channel: string | null;
        workspace: string | null;
        available: boolean;
      };
      compiled: { modelKey: string | null } | null;
      configVersion?: number;
    };
    const channelModel = async (key: unknown): Promise<Response> =>
      await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {
        key,
        fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
      });
    const view = async (): Promise<ModelBody> =>
      (await (await api('/installations/T0TEAM1/channels/C0GENERAL/tools')).json()) as ModelBody;

    beforeEach(async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
    });

    it('resolves channel → workspace → deployment default, audited, and recompiles', async () => {
      expect((await view()).model).toMatchObject({
        effective: 'sonnet',
        source: 'deployment',
        channel: null,
        workspace: null,
        available: true,
      });
      expect((await view()).compiled?.modelKey).toBeNull();

      const workspace = await api('/installations/T0TEAM1/model', 'PUT', { key: 'opus' });
      expect(workspace.status).toBe(200);
      expect(await workspace.json()).toMatchObject({ effective: 'opus', source: 'workspace' });
      expect((await view()).compiled?.modelKey).toBe('opus');

      const set = await channelModel('sonnet');
      expect(set.status).toBe(200);
      const body = (await set.json()) as ModelBody;
      expect(body.model).toMatchObject({ effective: 'sonnet', source: 'channel' });
      expect(body.compiled?.modelKey).toBe('sonnet');
      const config = (await (await internalConfig()).json()) as CompiledDocument;
      expect(config.version).toBe(body.configVersion);
      expect(config.toolAssignments[0]?.modelKey).toBe('sonnet');

      // Clearing inherits again; the same value twice keeps the version.
      const cleared = (await (await channelModel(null)).json()) as ModelBody;
      expect(cleared.model).toMatchObject({ effective: 'opus', source: 'workspace' });
      const again = (await (await channelModel(null)).json()) as ModelBody;
      expect(again.configVersion).toBe(cleared.configVersion);
      await api('/installations/T0TEAM1/model', 'PUT', { key: null });
      expect((await view()).compiled?.modelKey).toBeNull();

      const actions = (await store.listAudit(20)).map((row) => [
        row.action,
        row.target,
        row.detail,
      ]);
      expect(actions).toContainEqual(['workspace.model', 'T0TEAM1', { key: 'opus' }]);
      expect(actions).toContainEqual(['channel.model', 'T0TEAM1/C0GENERAL', { key: 'sonnet' }]);
      expect(actions).toContainEqual(['channel.model', 'T0TEAM1/C0GENERAL', { key: null }]);
    });

    it('resolves effort channel → workspace → provider default and refuses unknown levels', async () => {
      const channelEffort = async (effort: unknown): Promise<Response> =>
        await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {
          key: null,
          effort,
          fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
        });
      const compiledEffort = async () =>
        (
          (await (await api('/installations/T0TEAM1/channels/C0GENERAL/tools')).json()) as {
            compiled: { effort: string | null } | null;
          }
        ).compiled?.effort;
      expect(await compiledEffort()).toBeNull();

      const workspace = await api('/installations/T0TEAM1/model', 'PUT', {
        key: null,
        effort: 'low',
      });
      expect(await workspace.json()).toMatchObject({ workspaceEffort: 'low' });
      expect(await compiledEffort()).toBe('low');

      expect((await channelEffort('max')).status).toBe(200);
      expect(await compiledEffort()).toBe('max');
      await api('/installations/T0TEAM1/model', 'PUT', { key: 'opus' });
      expect(await store.effortAssignment('T0TEAM1', null)).toBe('low');

      expect((await channelEffort('inherit')).status).toBe(200);
      expect(await compiledEffort()).toBe('low');
      for (const effort of ['huge', 'none', 3])
        expect((await channelEffort(effort)).status).toBe(400);
      expect(
        (await api('/installations/T0TEAM1/model', 'PUT', { key: null, effort: 'HIGH' })).status,
      ).toBe(400);

      const actions = (await store.listAudit(20)).map((row) => [
        row.action,
        row.target,
        row.detail,
      ]);
      expect(actions).toContainEqual(['channel.effort', 'T0TEAM1/C0GENERAL', { effort: 'max' }]);
      expect(actions).toContainEqual(['workspace.model', 'T0TEAM1', { key: null, effort: 'low' }]);
    });

    it('resolves the coding model channel → workspace → none and keeps it when omitted', async () => {
      const channelCoding = async (codingKey: unknown): Promise<Response> =>
        await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {
          key: null,
          codingKey,
          fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
        });
      const compiledCoding = async () =>
        (
          (await (await api('/installations/T0TEAM1/channels/C0GENERAL/tools')).json()) as {
            compiled: { codingModelKey: string | null } | null;
          }
        ).compiled?.codingModelKey;
      expect(await compiledCoding()).toBeNull();

      const workspace = await api('/installations/T0TEAM1/model', 'PUT', {
        key: null,
        codingKey: 'opus',
      });
      expect(await workspace.json()).toMatchObject({ workspaceCoding: 'opus' });
      expect(await compiledCoding()).toBe('opus');

      expect((await channelCoding('sonnet')).status).toBe(200);
      expect(await compiledCoding()).toBe('sonnet');
      await api('/installations/T0TEAM1/model', 'PUT', { key: 'opus' });
      expect(await store.modelAssignment('T0TEAM1', null, 'coding_model_assignments')).toBe('opus');
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {
            key: 'opus',
            fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
          })
        ).status,
      ).toBe(200);
      expect(await compiledCoding()).toBe('sonnet');

      expect((await channelCoding('inherit')).status).toBe(200);
      expect(await compiledCoding()).toBe('opus');
      for (const codingKey of ['gpt', 'default', 7])
        expect((await channelCoding(codingKey)).status).toBe(400);

      const actions = (await store.listAudit(30)).map((row) => [
        row.action,
        row.target,
        row.detail,
      ]);
      expect(actions).toContainEqual([
        'channel.codingModel',
        'T0TEAM1/C0GENERAL',
        { key: 'sonnet' },
      ]);
      expect(actions).toContainEqual(['channel.codingModel', 'T0TEAM1/C0GENERAL', { key: null }]);
      expect(actions).toContainEqual([
        'workspace.model',
        'T0TEAM1',
        { key: null, codingKey: 'opus' },
      ]);
    });

    it('resolves the planning model channel → workspace → none apart from the coding model', async () => {
      const channelPlanning = async (planningKey: unknown): Promise<Response> =>
        await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {
          key: null,
          planningKey,
          fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
        });
      const compiled = async () =>
        (
          (await (await api('/installations/T0TEAM1/channels/C0GENERAL/tools')).json()) as {
            compiled: { planningModelKey: string | null; codingModelKey: string | null } | null;
          }
        ).compiled;
      expect(await compiled()).not.toHaveProperty('planningModelKey');

      const workspace = await api('/installations/T0TEAM1/model', 'PUT', {
        key: null,
        planningKey: 'opus',
      });
      expect(await workspace.json()).toMatchObject({ workspacePlanning: 'opus' });
      expect(await compiled()).toMatchObject({ planningModelKey: 'opus', codingModelKey: null });

      expect((await channelPlanning('sonnet')).status).toBe(200);
      expect(await compiled()).toMatchObject({ planningModelKey: 'sonnet', codingModelKey: null });
      expect((await view()).model).toMatchObject({
        channelPlanning: 'sonnet',
        workspacePlanning: 'opus',
      });
      await api('/installations/T0TEAM1/model', 'PUT', { key: 'opus', codingKey: 'sonnet' });
      expect(await store.modelAssignment('T0TEAM1', null, 'planning_model_assignments')).toBe(
        'opus',
      );
      expect(await compiled()).toMatchObject({
        planningModelKey: 'sonnet',
        codingModelKey: 'sonnet',
      });

      expect((await channelPlanning('inherit')).status).toBe(200);
      expect((await compiled())?.planningModelKey).toBe('opus');
      for (const planningKey of ['gpt', 'default', 7])
        expect((await channelPlanning(planningKey)).status).toBe(400);

      const actions = (await store.listAudit(30)).map((row) => [
        row.action,
        row.target,
        row.detail,
      ]);
      expect(actions).toContainEqual([
        'channel.planningModel',
        'T0TEAM1/C0GENERAL',
        { key: 'sonnet' },
      ]);
      expect(actions).toContainEqual(['channel.planningModel', 'T0TEAM1/C0GENERAL', { key: null }]);
      expect(actions).toContainEqual([
        'workspace.model',
        'T0TEAM1',
        { key: null, planningKey: 'opus' },
      ]);
    });

    it('labels each model select by what it does', async () => {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      for (const [ui, answers] of [
        ['/workspaces/T0TEAM1/channels/C0GENERAL/settings', 'Model'],
        ['/workspaces/T0TEAM1/defaults', 'Model (answers)'],
      ]) {
        const page = await (await call(ui!, { headers: { cookie } })).text();
        expect(page).toContain(`aria-label="${answers}"`);
        expect(page).toContain('aria-label="Planning model"');
        expect(page).toContain('aria-label="Coding model"');
        expect(page).toContain('name="planningKey"');
      }
      const ui = '/workspaces/T0TEAM1/channels/C0GENERAL/settings';
      const page = await (await call(ui, { headers: { cookie } })).text();
      expect(page).toContain('id="roles" >');
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
      const fingerprint = /name="fingerprint" value="([^"]+)"/.exec(page)![1]!;
      await form(
        ui,
        {
          csrf,
          fingerprint,
          key: 'inherit',
          effort: 'inherit',
          planningKey: 'opus',
          codingKey: 'inherit',
        },
        cookie,
      );
      expect((await store.channelSettings('T0TEAM1', 'C0GENERAL')).planningModel).toBe('opus');
      expect(await (await call(ui, { headers: { cookie } })).text()).toContain('id="roles" open>');
    });

    it('refuses keys outside the allowlist, "default", malformed bodies and unknown channels', async () => {
      for (const key of ['gpt', 'default', 'Opus', 7]) {
        expect((await channelModel(key)).status).toBe(400);
      }
      expect((await api('/installations/T0TEAM1/channels/C0GENERAL/model', 'PUT', {})).status).toBe(
        400,
      );
      expect(
        (await api('/installations/T0TEAM1/channels/C0NOPE/model', 'PUT', { key: 'opus' })).status,
      ).toBe(404);
      expect(await store.listModelAssignments()).toEqual([]);
    });

    it('keeps a stored key after the operator removes it from the allowlist and flags it', async () => {
      await channelModel('opus');
      // Simulates a restart with MODEL_CATALOG with sonnet only.
      const trimmed = await listen(
        createApp({
          config: {
            publicUrl: 'https://admin.example.test',
            uiLoginRequired: true,
            passwordLogin: true,
            oidc: null,
            internalToken: INTERNAL,
            adapterToken: ADAPTER,
            secretToken: null,
            storeKey: Buffer.alloc(32, 1),
            sessionKey: Buffer.alloc(32, 2),
            slackClientId: 'client-id',
            slackClientSecret: 'client-secret',
            slackApiUrl: slack.url,
            egressProxyUrl: undefined,
            port: 0,
            host: '127.0.0.1',
            database: { path: ':memory:' },
            models: { keys: ['sonnet'], defaultKey: 'sonnet' },
            studioUrl: null,
            costRetentionDays: 400,
          },
          store,
          slack: new SlackApi({ apiUrl: slack.url }),
          log: () => undefined,
        }),
      );
      try {
        const response = await fetch(
          `${trimmed.url}/api/installations/T0TEAM1/channels/C0GENERAL/tools`,
          { headers: { 'x-forwarded-proto': 'https', authorization: `Bearer ${apiToken}` } },
        );
        const body = (await response.json()) as ModelBody;
        expect(body.model).toMatchObject({
          effective: 'opus',
          source: 'channel',
          available: false,
        });
        expect(body.compiled?.modelKey).toBe('opus');
      } finally {
        await new Promise<void>((resolve) => trimmed.server.close(() => resolve()));
      }
    });

    it('logs the route and cause code of an internal error, never its message', async () => {
      const logs: string[] = [];
      const broken = Object.create(store) as AdminStore;
      broken.listInstallations = () =>
        Promise.reject(
          new Error('secret detail', {
            cause: Object.assign(new Error('socket detail'), { code: 'ECONNRESET' }),
          }),
        );
      const started = await listen(
        createApp({
          config,
          store: broken,
          slack: new SlackApi({ apiUrl: slack.url }),
          log: (line: string) => logs.push(line),
        }),
      );
      try {
        const response = await fetch(`${started.url}/api/installations`, {
          headers: { 'x-forwarded-proto': 'https', authorization: `Bearer ${apiToken}` },
        });
        expect(response.status).toBe(500);
        expect(logs).toContain(
          'request failed path=/api/installations reason=Error cause=Error:ECONNRESET',
        );
        expect(logs.join('\n')).not.toContain('detail');
      } finally {
        await new Promise<void>((resolve) => started.server.close(() => resolve()));
      }
    });

    it('saves answer new threads through the channel API and refuses non-boolean values', async () => {
      const replies = async (body: Record<string, unknown>): Promise<Response> =>
        await api('/installations/T0TEAM1/channels/C0GENERAL/replies', 'PUT', {
          ...body,
          fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
        });
      expect((await replies({ newThreads: null })).status).toBe(400);
      expect((await replies({})).status).toBe(400);
      const saved = await replies({ newThreads: true });
      expect(saved.status).toBe(200);
      expect(((await saved.json()) as { newThreads: boolean }).newThreads).toBe(true);
      expect(await store.listNewThreadChannels()).toEqual([
        { teamId: 'T0TEAM1', channelId: 'C0GENERAL' },
      ]);
    });

    it('removes model choices with the workspace', async () => {
      await api('/installations/T0TEAM1/model', 'PUT', { key: 'opus', effort: 'high' });
      await channelModel('sonnet');
      await api('/installations/T0TEAM1', 'DELETE');
      expect(await store.listModelAssignments()).toEqual([]);
      expect(await store.listEffortAssignments()).toEqual([]);
    });
  });

  describe('channel prompt', () => {
    type PromptBody = {
      channel: string | null;
      workspace: string | null;
      maxChars: number;
      configVersion?: number;
    };
    type ChannelBody = {
      prompt: PromptBody;
      compiled: { workspacePrompt: string | null; systemPrompt: string | null } | null;
    };
    const channelPrompt = async (text: unknown): Promise<Response> =>
      await api('/installations/T0TEAM1/channels/C0GENERAL/prompt', 'PUT', {
        text,
        fingerprint: (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
      });
    const view = async (): Promise<ChannelBody> =>
      (await (await api('/installations/T0TEAM1/channels/C0GENERAL/tools')).json()) as ChannelBody;

    beforeEach(async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
    });

    it('stores workspace and channel prompts side by side, audited, and recompiles', async () => {
      expect((await view()).prompt).toMatchObject({
        channel: null,
        workspace: null,
        maxChars: 4000,
      });
      expect((await view()).compiled?.systemPrompt).toBeNull();

      const workspace = await api('/installations/T0TEAM1/prompt', 'PUT', {
        text: ' Answer in German. ',
      });
      expect(workspace.status).toBe(200);
      expect(await workspace.json()).toMatchObject({
        workspace: 'Answer in German.',
      });
      expect(await (await api('/installations/T0TEAM1/prompt')).json()).toMatchObject({
        workspace: 'Answer in German.',
      });
      expect((await view()).compiled).toMatchObject({
        workspacePrompt: 'Answer in German.',
        systemPrompt: null,
      });

      const set = await channelPrompt('Answer in French.');
      expect(set.status).toBe(200);
      const body = (await set.json()) as PromptBody;
      expect(body).toMatchObject({
        channel: 'Answer in French.',
        workspace: 'Answer in German.',
      });
      const config = (await (await internalConfig()).json()) as CompiledDocument;
      expect(config.version).toBe(body.configVersion);
      expect(config.toolAssignments[0]).toMatchObject({
        workspacePrompt: 'Answer in German.',
        systemPrompt: 'Answer in French.',
      });

      // Whitespace clears the channel prompt; the same value twice keeps the version.
      const cleared = (await (await channelPrompt('   ')).json()) as PromptBody;
      expect(cleared).toMatchObject({ channel: null, workspace: 'Answer in German.' });
      const again = (await (await channelPrompt(null)).json()) as PromptBody;
      expect(again.configVersion).toBe(cleared.configVersion);
      await api('/installations/T0TEAM1/prompt', 'PUT', { text: null });
      expect((await view()).compiled).toMatchObject({ workspacePrompt: null, systemPrompt: null });

      const actions = (await store.listAudit(20)).map((row) => [
        row.action,
        row.target,
        row.detail,
      ]);
      expect(actions).toContainEqual([
        'workspace.prompt',
        'T0TEAM1',
        {
          chars: 17,
          sha256: createHash('sha256').update('Answer in German.').digest('hex'),
          text: 'Answer in German.',
        },
      ]);
      expect(actions).toContainEqual([
        'channel.prompt',
        'T0TEAM1/C0GENERAL',
        {
          chars: 17,
          sha256: createHash('sha256').update('Answer in French.').digest('hex'),
          text: 'Answer in French.',
        },
      ]);
      expect(actions).toContainEqual([
        'channel.prompt',
        'T0TEAM1/C0GENERAL',
        { chars: 0, sha256: null, text: null },
      ]);
    });

    it('refuses over-long, control-character and malformed bodies and unknown channels', async () => {
      expect((await channelPrompt('x'.repeat(4000))).status).toBe(200);
      for (const text of ['x'.repeat(4001), 'bell\u0007', 7]) {
        expect((await channelPrompt(text)).status).toBe(400);
      }
      expect(
        (await api('/installations/T0TEAM1/channels/C0GENERAL/prompt', 'PUT', {})).status,
      ).toBe(400);
      expect(
        (await api('/installations/T0TEAM1/channels/C0NOPE/prompt', 'PUT', { text: 'x' })).status,
      ).toBe(404);
      expect(await store.promptAssignment('T0TEAM1', 'C0GENERAL')).toBe('x'.repeat(4000));
    });

    it('refuses a prompt for an unregistered channel with 409 in the store', async () => {
      let status: number | undefined;
      try {
        await store.setChannelSettings('admin', 'T0TEAM1', 'C0UNKNOWN', '', { prompt: 'x' }, [
          'sonnet',
        ]);
      } catch (err) {
        status = (err as { status?: number }).status;
      }
      expect(status).toBe(409);
      expect(await store.listPromptAssignments()).toEqual([]);
    });

    it('removes prompts with the workspace', async () => {
      await api('/installations/T0TEAM1/prompt', 'PUT', { text: 'Workspace.' });
      await channelPrompt('Channel.');
      await api('/installations/T0TEAM1', 'DELETE');
      expect(await store.listPromptAssignments()).toEqual([]);
    });
  });

  describe('cost ledger and analytics', () => {
    const postCosts = (body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${base}/internal/costs`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${INTERNAL}`,
          'content-type': 'application/json',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    let rowSeq = 0;
    const requestRow = (overrides: Record<string, unknown> = {}) => {
      rowSeq += 1;
      return {
        id: `00000000-0000-4000-8000-${String(rowSeq).padStart(12, '0')}`,
        instance: 'test',
        completedAt: Date.now(),
        teamId: 'T0TEAM1',
        channelId: 'C0GENERAL',
        rootTs: '1716234567.111111',
        runId: 'run-1-abc',
        runSeq: 1,
        attempt: 1,
        mode: 'answer',
        requesterUserId: 'U0ALICE',
        model: 'claude-5.5-sonnet',
        route: 'anthropic',
        connection: 'anthropic',
        status: 200,
        durationMs: 800,
        outcome: 'completed',
        inputTokens: 1200,
        outputTokens: 40,
        ...overrides,
      };
    };
    const stepRow = () => {
      const { id, instance, completedAt, teamId, channelId, requesterUserId, runId, mode } =
        requestRow();
      return {
        id,
        instance,
        completedAt,
        teamId,
        channelId,
        requesterUserId,
        runId,
        mode,
        route: 'anthropic',
        model: 'claude-5.5-sonnet',
        connection: 'anthropic',
        estimateUsd: 0.0042,
      };
    };
    const signIn = async (): Promise<string> => {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const login = await fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name: 'alice', password: 'correct horse battery' }).toString(),
      });
      return (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    };

    it('takes ledger rows from the runner with the internal token only', async () => {
      const batch = { requests: [requestRow(), requestRow()], steps: [stepRow()] };
      expect((await postCosts(batch, { authorization: 'Bearer wrong' })).status).toBe(401);
      expect((await postCosts(batch, { 'x-forwarded-for': '203.0.113.9' })).status).toBe(404);
      const stored = await postCosts(batch);
      expect(stored.status).toBe(200);
      expect(await stored.json()).toEqual({ stored: { requests: 2 } });
      // Ledger writes are telemetry, not audited configuration.
      expect((await store.listAudit(50)).some((entry) => entry.action.startsWith('cost'))).toBe(
        false,
      );
    });

    it('accepts a batch from an older runner that still sends an empty runs list', async () => {
      const stored = await postCosts({ requests: [requestRow()], runs: [], steps: [stepRow()] });
      expect(stored.status).toBe(200);
      expect(await stored.json()).toEqual({ stored: { requests: 1 } });
      expect((await store.costLedgerStatus()).requestRows).toBe(1);
    });

    it('counts the inference requests of one run for the internal token only', async () => {
      const count = (runId: string, token = INTERNAL): Promise<Response> =>
        fetch(`${base}/internal/costs/requests?runId=${encodeURIComponent(runId)}`, {
          headers: { authorization: `Bearer ${token}` },
        });
      await postCosts({
        requests: [
          requestRow({ runId: 'run-count-1' }),
          requestRow({ runId: 'run-count-1' }),
          requestRow({
            runId: 'run-count-1',
            route: 'vertex-claude',
            connection: 'vertex:fixture:global:account',
          }),
          requestRow({ runId: 'run-count-2' }),
        ],
      });
      expect(await (await count('run-count-1')).json()).toEqual({
        runId: 'run-count-1',
        requests: 3,
        inference: [
          { route: 'anthropic', connection: 'anthropic', model: 'claude-5.5-sonnet', requests: 2 },
          {
            route: 'vertex-claude',
            connection: 'vertex:fixture:global:account',
            model: 'claude-5.5-sonnet',
            requests: 1,
          },
        ],
      });
      expect(await (await count('run-unknown')).json()).toEqual({
        runId: 'run-unknown',
        requests: 0,
        inference: [],
      });
      expect((await count('run-count-1', 'wrong')).status).toBe(401);
      expect((await count('not a run')).status).toBe(400);
    });

    it('refuses an invalid batch and bodies above 256 KiB', async () => {
      const refused = await postCosts({
        requests: [requestRow({ prompt: 'what did the customer say' })],
      });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/not a field/);
      expect((await store.costLedgerStatus()).requestRows).toBe(0);
      // Two full batches (above the 64 KiB form limit) fit; more than 256 KiB does not.
      const full = {
        requests: Array.from({ length: 200 }, () => requestRow()),
        steps: Array.from({ length: 200 }, () => stepRow()),
      };
      expect(JSON.stringify(full).length).toBeGreaterThan(64 * 1024);
      expect((await postCosts(full)).status).toBe(200);
      const huge = JSON.stringify({ requests: [], pad: 'x'.repeat(300 * 1024) });
      expect((await postCosts(huge)).status).toBe(413);
      // Other internal routes keep the small limit.
      const big = await fetch(`${base}/internal/tool-instances/status`, {
        method: 'POST',
        headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reports: [], pad: 'x'.repeat(100 * 1024) }),
      });
      expect(big.status).toBe(413);
    });

    it('serves /api/costs to an API token or a session, never anonymously', async () => {
      await postCosts({
        requests: [requestRow({ outcome: 'interrupted' }), requestRow()],
        steps: [stepRow()],
      });
      expect((await call('/api/costs')).status).toBe(401);
      expect((await call('/api/costs', { headers: { authorization: 'Bearer nope' } })).status).toBe(
        401,
      );
      const response = await api('/costs?group=channel');
      expect(response.status).toBe(200);
      const view = (await response.json()) as {
        from: string;
        to: string;
        group: string;
        totals: Record<string, unknown>;
        rows: Array<Record<string, unknown>>;
        ledger: Record<string, unknown>;
        days?: unknown;
      };
      expect(view.group).toBe('channel');
      expect(view.days).toBeUndefined();
      expect(view.rows).toHaveLength(1);
      expect(view.rows[0]).toMatchObject({
        key: { teamId: 'T0TEAM1', channelId: 'C0GENERAL' },
        requests: 2,
        completedRequests: 1,
        interruptedRequests: 1,
        stepUsd: 0.0042,
      });
      for (const key of [
        'runs',
        'estimateUsd',
        'billedUsd',
        'cacheReadTokens',
        'cacheCreationTokens',
      ]) {
        expect(view.totals).not.toHaveProperty(key);
        expect(view.rows[0]).not.toHaveProperty(key);
      }
      expect(view.ledger).toEqual({
        requestRows: 2,
        lastReceivedAt: expect.any(Number),
        firstDay: expect.any(String),
        instances: ['test'],
        retentionDays: 400,
      });
      const days = (await (await api('/costs')).json()) as { group: string; rows: unknown[] };
      expect(days.group).toBe('day');
      expect(days.rows).toHaveLength(1);
      expect((await api('/costs?group=everything')).status).toBe(400);
      expect((await api('/costs?group=requester')).status).toBe(400);
      for (const group of ['mode', 'model', 'route']) {
        const grouped = (await (await api(`/costs?group=${group}`)).json()) as { rows: unknown[] };
        expect(grouped.rows).toHaveLength(1);
      }
      expect((await api('/costs?from=2026-10-15&to=2026-10-01')).status).toBe(400);
      expect((await api('/costs', 'POST', {})).status).toBe(405);
      const cookie = await signIn();
      expect((await call('/api/costs', { headers: { cookie } })).status).toBe(200);
    });

    it('renders /analytics for a session where /costs was, and exports CSV', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await postCosts({ requests: [requestRow()], steps: [stepRow()] });
      expect((await call('/analytics')).headers.get('location')).toBe('/login');
      expect((await call('/costs.csv')).status).toBe(401);
      const cookie = await signIn();
      const page = await call('/analytics', { headers: { cookie } });
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain('<h1>Analytics</h1>');
      expect(body).toMatch(/<a\s+href="\/analytics"\s+aria-current="page"/);
      expect(body).not.toContain('href="/costs"');
      expect(body).toContain('#general');
      expect(body).not.toContain('U0ALICE');
      expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(body).toContain('data-live-topics="costs"');
      expect(body).not.toMatch(/<script(?! src="\/assets\/(?:admin|live)\.js")/);
      expect((await call('/costs', { headers: { cookie } })).status).toBe(404);
      expect((await call('/costs?group=channel', { headers: { cookie } })).status).toBe(404);
      const home = await (await call('/', { headers: { cookie } })).text();
      expect(home).toContain('<a class="stat" href="/analytics">');
      expect(home).not.toContain('href="/costs"');

      const models = await call('/analytics?tab=models', { headers: { cookie } });
      expect(models.status).toBe(200);
      const modelsBody = await models.text();
      expect(modelsBody).toContain('Most expensive threads');
      expect(modelsBody).toContain('anthropic/claude-5.5-sonnet');
      expect(modelsBody).not.toMatch(/<script(?! src="\/assets\/(?:admin|live)\.js")/);

      const csv = await call('/costs.csv?group=day', { headers: { cookie } });
      expect(csv.status).toBe(200);
      expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(csv.headers.get('content-disposition')).toMatch(
        /^attachment; filename="costs-day-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv"$/,
      );
      const lines = (await csv.text()).trimEnd().split('\r\n');
      expect(lines[0]?.startsWith('day,label,requests,')).toBe(true);
      expect(lines).toHaveLength(2);
      const byModel = await call('/costs.csv?group=model', { headers: { cookie } });
      expect((await byModel.text()).startsWith('route,model,connection,label,requests,')).toBe(
        true,
      );
      expect((await call('/costs.csv?group=requester', { headers: { cookie } })).status).toBe(400);
      const byToken = await call('/costs.csv', {
        headers: { authorization: `Bearer ${apiToken}` },
      });
      expect(byToken.status).toBe(200);
      for (const query of ['from=nope', 'tab=channels', 'channel=C0GENERAL']) {
        expect((await call(`/analytics?${query}`, { headers: { cookie } })).status).toBe(400);
      }
    });

    it("serves a channel's month budgets to the internal token only", async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await postCosts({ requests: [requestRow()], steps: [stepRow(), stepRow()] });
      const status = (query: string, token = INTERNAL): Promise<Response> =>
        fetch(`${base}/internal/costs/budget?${query}`, {
          headers: { authorization: `Bearer ${token}` },
        });
      const query = 'teamId=T0TEAM1&channelId=C0GENERAL';
      expect((await status(query, 'wrong')).status).toBe(401);
      for (const bad of ['teamId=T0TEAM1', 'teamId=x&channelId=C0GENERAL', 'channelId=C0GENERAL']) {
        expect((await status(bad)).status).toBe(400);
      }
      const none = await status(query);
      expect(none.status).toBe(200);
      expect(none.headers.get('cache-control')).toBe('no-store');
      expect(await none.json()).toMatchObject({ workspace: null, channel: null, exhausted: null });
      // Direct messages are ledger scopes too.
      expect((await status('teamId=T0TEAM1&channelId=D0DIRECT1')).status).toBe(200);

      await store.setBudget('test', 'T0TEAM1', null, 1);
      await store.setBudget('test', 'T0TEAM1', 'C0GENERAL', 0);
      const body = (await (await status(query)).json()) as { month: string };
      expect(body).toMatchObject({
        workspace: { limitCents: 1, spentMicros: 8400, steps: 2, pricedSteps: 2 },
        channel: { limitCents: 0, spentMicros: 8400, steps: 2, pricedSteps: 2 },
        exhausted: 'channel',
      });
      expect(body.month).toMatch(/^\d{4}-\d{2}$/);
    });

    it('shows this month’s budgets on /analytics only when one exists', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await postCosts({ requests: [requestRow()], steps: [stepRow()] });
      const cookie = await signIn();
      const overview = async (): Promise<string> =>
        (await (await call('/analytics', { headers: { cookie } })).text()).replace(/\s+/g, ' ');
      expect(await overview()).not.toContain("This month's budgets");
      await store.setBudget('test', 'T0TEAM1', 'C0GENERAL', 0);
      await store.setBudget('test', 'T0TEAM1', null, 100);
      const body = await overview();
      expect(body).toContain("This month's budgets");
      expect(body).toContain('#general');
      expect(body).toContain('Team &lt;One&gt; (workspace)');
      expect(body).toContain('<span class="badge">Used up</span>');
      expect(body).toContain('<span class="faint">Open</span>');
    });

    it('sets, reads and clears workspace and channel budgets through the API', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await postCosts({ requests: [requestRow()], steps: [stepRow()] });
      const version = (await store.currentDocument())?.version;
      const workspace = '/installations/T0TEAM1/budget';
      const channel = '/installations/T0TEAM1/channels/C0GENERAL/budget';
      expect(await (await api(workspace)).json()).toMatchObject({
        monthlyUsd: null,
        spentUsd: 0.0042,
        steps: 1,
        pricedSteps: 1,
        exhausted: false,
      });
      const set = await api(channel, 'PUT', { monthlyUsd: '$0.42' });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({ monthlyUsd: '0.42', exhausted: false });
      expect(await (await api(workspace, 'PUT', { monthlyUsd: '0' })).json()).toMatchObject({
        monthlyUsd: '0.00',
        exhausted: true,
      });
      for (const body of [{}, { monthlyUsd: '$' }, { monthlyUsd: 5 }, { monthlyUsd: '1.234' }]) {
        expect((await api(channel, 'PUT', body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await api(channel, 'PUT', { monthlyUsd: '1', note: 'x' })).status).toBe(400);
      expect(await store.budget('T0TEAM1', 'C0GENERAL')).toBe(42);
      expect((await api('/installations/T0TEAM1/channels/C0UNSAVED/budget')).status).toBe(404);
      expect((await api('/installations/T0NOPE/budget')).status).toBe(404);
      expect(await (await api(channel, 'PUT', { monthlyUsd: null })).json()).toMatchObject({
        monthlyUsd: null,
      });
      expect(await (await api(workspace, 'PUT', { monthlyUsd: '' })).json()).toMatchObject({
        monthlyUsd: null,
      });
      expect((await store.currentDocument())?.version).toBe(version);
      const audit = (await store.listAudit(10)).filter((entry) =>
        String(entry.action).endsWith('.budget'),
      );
      expect(audit.map((entry) => [entry.action, entry.actor])).toEqual([
        ['workspace.budget', 'token:harness'],
        ['channel.budget', 'token:harness'],
        ['workspace.budget', 'token:harness'],
        ['channel.budget', 'token:harness'],
      ]);
    });

    it('lets an admin edit budgets on the Defaults page and the channel Settings tab', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const cookie = await signIn();
      const team = '/workspaces/T0TEAM1';
      const text = async (path: string) =>
        (await (await call(path, { headers: { cookie } })).text()).replace(/\s+/g, ' ');
      const csrf = /name="csrf" value="([^"]+)"/.exec(await text(`${team}/defaults`))![1]!;
      expect(await text(`${team}/defaults`)).toContain('no budget');
      const saved = await form(`${team}/budget`, { csrf, monthlyUsd: '25.5' }, cookie);
      expect(saved.status).toBe(303);
      expect(saved.headers.get('location')).toBe(`${team}/defaults#budget`);
      expect(await store.budget('T0TEAM1', null)).toBe(2550);
      const defaults = await text(`${team}/defaults`);
      expect(defaults).toContain('Monthly budget set to $25.50.');
      expect(defaults).toContain('value="25.50"');
      expect(defaults).toContain('of $25.50 spent in');

      // A post without the field keeps the budget.
      const missing = await form(`${team}/budget`, { csrf }, cookie);
      expect(missing.headers.get('location')).toBe(`${team}/defaults#budget`);
      expect(await store.budget('T0TEAM1', null)).toBe(2550);
      const channel = `${team}/channels/C0GENERAL`;
      const wrong = await form(`${channel}/budget`, { csrf, monthlyUsd: 'ten' }, cookie);
      expect(wrong.headers.get('location')).toBe(`${channel}/settings#budget`);
      expect(await text(`${channel}/settings`)).toContain('Enter the monthly budget in USD');
      expect(await store.budget('T0TEAM1', 'C0GENERAL')).toBeNull();
      await form(`${channel}/budget`, { csrf, monthlyUsd: '0' }, cookie);
      const settings = await text(`${channel}/settings`);
      expect(settings).toContain('of $0.00 spent in');
      expect(settings).toContain('<span class="badge">Used up</span>');
      expect(settings).toContain(`action="${channel}/budget"`);
      expect(await text(`${channel}/tools`)).not.toContain('Monthly budget');
      await form(`${channel}/budget`, { csrf, monthlyUsd: '' }, cookie);
      expect(await store.budget('T0TEAM1', 'C0GENERAL')).toBeNull();
      expect(await text(`${channel}/settings`)).toContain('Monthly budget removed.');
    });

    it('leaves a test channel out of /analytics unless it is included or chosen', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await postCosts({ requests: [requestRow()], steps: [stepRow()] });
      await store.setChannelTest('test', 'T0TEAM1', 'C0GENERAL', true);
      const cookie = await signIn();
      const text = async (query: string): Promise<string> =>
        (await (await call(`/analytics?${query}`, { headers: { cookie } })).text()).replace(
          /\s+/g,
          ' ',
        );
      for (const tab of ['overview', 'models']) {
        expect(await text(`tab=${tab}`)).toContain('No model calls in this range.');
        for (const query of ['tests=1', 'channel=T0TEAM1%2FC0GENERAL']) {
          const body = await text(`tab=${tab}&${query}`);
          expect(body).not.toContain('No model calls in this range.');
          expect(body).toContain('<div class="stat-v">$0.0042</div>');
        }
      }
      const included = await text('tests=1');
      expect(included).toContain('<span class="badge">Test</span>');
      expect(included).toMatch(/name="tests" value="1" checked/);
      expect(included).toContain('channel=T0TEAM1%2FC0GENERAL&amp;tests=1');
    });

    it('stores one answer vote per user and shows the counts on /analytics', async () => {
      const runId = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
      const vote = (userId: string, value: string, extra: Record<string, unknown> = {}) =>
        fetch(`${base}/internal/channel-commands/feedback`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${INTERNAL}`,
            'x-support-agent-adapter-token': ADAPTER,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            teamId: 'T0TEAM1',
            channelId: 'C0GENERAL',
            rootTs: '1716234567.111111',
            answerTs: '1716234567.222222',
            runId,
            userId,
            vote: value,
            ...extra,
          }),
        });
      expect((await vote('U0ALICE', 'down', { reason: 'wrong' })).status).toBe(200);
      expect((await vote('U0ALICE', 'up')).status).toBe(200);
      expect((await vote('U0BOB', 'down', { reason: 'incomplete' })).status).toBe(200);
      expect((await vote('U0BOB', 'down')).status).toBe(200);
      expect((await vote('U0CAROL', 'down', { reason: 'unneeded' })).status).toBe(200);
      expect((await vote('U0BOB', 'up', { reason: 'wrong' })).status).toBe(400);
      expect((await vote('U0BOB', 'down', { reason: 'angry' })).status).toBe(400);
      expect(
        (
          await fetch(`${base}/internal/channel-commands/feedback`, {
            method: 'POST',
            headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(401);
      // The internal token alone cannot act for a Slack user.
      for (const route of ['feedback', 'execute', 'feedback-report'])
        expect(
          (
            await fetch(`${base}/internal/channel-commands/${route}`, {
              method: 'POST',
              headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
              body: JSON.stringify({ teamId: 'T0TEAM1', userId: 'U0ALICE' }),
            })
          ).status,
        ).toBe(403);
      expect((await vote('U0BOB', 'maybe')).status).toBe(400);
      expect((await vote('U0BOB', 'up', { answerTs: 'x' })).status).toBe(400);
      expect(await store.answerFeedback()).toEqual([
        {
          channelId: 'C0GENERAL',
          rootTs: '1716234567.111111',
          answerTs: '1716234567.222222',
          runId,
          up: 1,
          down: 2,
          lastAt: expect.any(Number),
          reasons: [
            { reason: 'incomplete', count: 1 },
            { reason: 'unneeded', count: 1 },
          ],
        },
      ]);
      const body = await (
        await call('/analytics?from=2026-01-01&to=2026-01-02&channel=T0TEAM1%2FC0OTHER', {
          headers: { cookie: await signIn() },
        })
      ).text();
      expect(body).toContain('Answer feedback');
      expect(body).toContain(`run ${runId}`);
      expect(body).toContain('Incomplete or too shallow');
      expect(body).toContain('No answer needed');
    });
  });

  describe('written feedback', () => {
    const command = (route: string, body: Record<string, unknown>) =>
      fetch(`${base}/internal/channel-commands/${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${INTERNAL}`,
          'x-support-agent-adapter-token': ADAPTER,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ teamId: 'T0TEAM1', ...body }),
      });
    const signIn = async (name: string, admin: boolean): Promise<string> => {
      await store.createAdmin('cli', name, await hashPassword('correct horse battery'));
      if (!admin) await store.run('UPDATE admin_users SET admin = 0 WHERE name = ?', name);
      const login = await fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name, password: 'correct horse battery' }).toString(),
      });
      return (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    };

    it('takes a report from a channel member, lists it on /analytics and lets admins delete it', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const executed = await command('execute', {
        channelId: 'C0GENERAL',
        userId: 'U0ALICE',
        messageTs: `${Math.floor(Date.now() / 1000) + 5}.000100`,
        threadTs: '1716234567.111111',
        text: '<@U0BOTUSER> !feedback it never checks the runbook',
      });
      expect(executed.status).toBe(200);
      const { kind, grant } = (await executed.json()) as { kind: string; grant: string };
      expect(kind).toBe('feedback');
      // Membership comes first, also for a form submission that names no channel.
      expect(
        (await command('feedback-open', { channelId: 'C0GENERAL', userId: 'U0BOB', grant })).status,
      ).toBe(403);
      // Another sender's form names no channel for them and reads as expired.
      const foreign = await command('feedback-report', {
        userId: 'U0BOB',
        grant,
        text: 'x',
        deadline: Date.now() + 1000,
      });
      expect(foreign.status).toBe(409);
      expect(await foreign.json()).toEqual({
        error: 'This feedback entry expired; send `!feedback` again.',
      });
      const opened = await command('feedback-open', {
        channelId: 'C0GENERAL',
        userId: 'U0ALICE',
        grant,
      });
      expect(await opened.json()).toEqual({ grant, draft: 'it never checks the runbook' });
      const empty = await command('feedback-report', {
        userId: 'U0ALICE',
        grant,
        text: '  ',
        deadline: Date.now() + 1000,
      });
      expect(empty.status).toBe(400);
      expect(await empty.json()).toEqual({ error: 'Write your feedback first.' });
      const sent = await command('feedback-report', {
        userId: 'U0ALICE',
        grant,
        text: 'It never checks <the> runbook.',
        deadline: Date.now() + 1000,
      });
      expect(await sent.json()).toEqual({ channelId: 'C0GENERAL', threadTs: '1716234567.111111' });
      const again = await command('feedback-report', {
        userId: 'U0ALICE',
        grant,
        text: 'twice',
        deadline: Date.now() + 1000,
      });
      expect(again.status).toBe(409);
      const [report] = await store.feedbackReports();
      expect(report!.text).toBe('It never checks <the> runbook.');

      const member = await signIn('bob', false);
      const memberPage = await (await call('/analytics', { headers: { cookie: member } })).text();
      expect(memberPage).toContain('It never checks &lt;the&gt; runbook.');
      expect(memberPage).not.toContain(`/feedback/${report!.id}/delete`);
      const remove = (cookie: string, csrf: string, id = report!.id) =>
        form(`/feedback/${id}/delete`, { csrf }, cookie);
      // A non-admin gets no form token for it and cannot delete.
      expect((await remove(member, 'none')).status).toBe(403);

      const admin = await signIn('alice', true);
      const adminPage = await (await call('/analytics', { headers: { cookie: admin } })).text();
      expect(adminPage).toContain(`action="/feedback/${report!.id}/delete"`);
      expect(adminPage).toContain('href="https://slack.com/archives/C0GENERAL/p1716234567111111"');
      const csrf = /name="csrf" value="([^"]+)"/.exec(adminPage)![1]!;
      expect((await remove(admin, 'wrong')).status).toBe(403);
      expect((await remove(admin, csrf, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
      expect((await remove(admin, csrf, 'not-a-uuid')).status).toBe(404);
      expect((await remove(admin, csrf)).status).toBe(303);
      expect(await store.feedbackReports()).toEqual([]);
      const audit = (await store.listAudit(20)).filter((row) => row.action === 'feedback.delete');
      expect(audit).toEqual([expect.objectContaining({ actor: 'alice', target: report!.id })]);
    });
  });

  it('pages written feedback by 50 so every report can be reached', async () => {
    await pair();
    for (let i = 0; i < 51; i++)
      await store.run(
        `INSERT INTO feedback_reports(id,team_id,channel_id,thread_ts,user_id,body,created_at)
         VALUES (?,'T0TEAM1','C0GENERAL',NULL,'U0ALICE',?,?)`,
        `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        `report number ${i}.`,
        1_000 + i,
      );
    await store.createAdmin('cli', 'pager', await hashPassword('correct horse battery'));
    const login = await fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'x-forwarded-proto': 'https',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ name: 'pager', password: 'correct horse battery' }).toString(),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const first = await (await call('/analytics', { headers: { cookie } })).text();
    expect(first).toContain('report number 50.');
    expect(first).not.toContain('report number 0.');
    expect(first).not.toContain('>Newer</a>');
    const older = /href="([^"]*reports=50[^"]*)">Older<\/a>/.exec(first)?.[1];
    expect(older).toBeDefined();
    const second = await (
      await call(older!.replaceAll('&amp;', '&'), { headers: { cookie } })
    ).text();
    expect(second).toContain('report number 0.');
    expect(second).not.toContain('report number 1.');
    expect(second).toContain('action="/feedback/00000000-0000-4000-8000-000000000000/delete"');
    expect(second).toContain('>Newer</a>');
    expect(second).not.toContain('>Older</a>');
  });

  it('refuses written feedback from a requester who left the channel', async () => {
    await pair();
    await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
    const command = (route: string, body: Record<string, unknown>) =>
      fetch(`${base}/internal/channel-commands/${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${INTERNAL}`,
          'x-support-agent-adapter-token': ADAPTER,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ teamId: 'T0TEAM1', userId: 'U0ALICE', ...body }),
      });
    const grantFor = async (ts: number): Promise<string> => {
      const executed = await command('execute', {
        channelId: 'C0GENERAL',
        messageTs: `${Math.floor(Date.now() / 1000) + ts}.000100`,
        text: '<@U0BOTUSER> !feedback',
      });
      return ((await executed.json()) as { grant: string }).grant;
    };
    const report = (grant: string) =>
      command('feedback-report', { grant, text: 'x', deadline: Date.now() + 1000 });
    const beforeOpen = await grantFor(5);
    const afterOpen = await grantFor(6);
    expect(
      (await command('feedback-open', { channelId: 'C0GENERAL', grant: afterOpen })).status,
    ).toBe(200);
    slack.memberChannels.delete('C0GENERAL');
    try {
      expect(
        (await command('feedback-open', { channelId: 'C0GENERAL', grant: beforeOpen })).status,
      ).toBe(403);
      expect((await report(afterOpen)).status).toBe(403);
      expect(await store.feedbackReports()).toEqual([]);
      // A pruned grant reads as expired, not as a lost membership.
      await store.run('DELETE FROM feedback_grants WHERE grant_id = ?', afterOpen);
      const pruned = await report(afterOpen);
      expect(pruned.status).toBe(409);
      expect(await pruned.json()).toEqual({
        error: 'This feedback entry expired; send `!feedback` again.',
      });
    } finally {
      slack.memberChannels.add('C0GENERAL');
    }
  });

  it('lets only full members of the workspace change channel settings and memory', async () => {
    await pair();
    await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
    let ts = Math.floor(Date.now() / 1000) + 5;
    const command = (route: string, userId: string, body: Record<string, unknown>) =>
      fetch(`${base}/internal/channel-commands/${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${INTERNAL}`,
          'x-support-agent-adapter-token': ADAPTER,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ teamId: 'T0TEAM1', userId, ...body }),
      });
    const execute = (userId: string, text: string) =>
      command('execute', userId, {
        channelId: 'C0GENERAL',
        messageTs: `${ts++}.000100`,
        text: `<@U0BOTUSER> ${text}`,
      });
    const refusal = {
      error:
        'Only full members of this workspace can change my settings and memory here. Mention me with your question as usual.',
    };
    for (const user of ['U0GUEST', 'U0OUTSIDER', 'U0GONE'])
      for (const text of [
        '!config',
        '!memory remember a note',
        '!memory replace #1 x',
        '!memory delete #1',
      ]) {
        const refused = await execute(user, text);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toEqual(refusal);
      }
    for (const text of ['!help', '!feedback', '!memory list'])
      expect((await execute('U0GUEST', text)).status).toBe(200);
    const grid = await execute('U0GRID', '!memory remember from a sibling workspace');
    expect(grid.status).toBe(200);

    const configured = await execute('U0ALICE', '!config');
    const { grant } = (await configured.json()) as { grant: string };
    // The same requester's form checks the account again on open and on save.
    slack.users.U0ALICE = { team_id: 'T0TEAM1', is_restricted: true };
    const demoted = await command('open', 'U0ALICE', { channelId: 'C0GENERAL', grant });
    expect(demoted.status).toBe(403);
    expect(await demoted.json()).toEqual(refusal);
    slack.users.U0ALICE = { team_id: 'T0TEAM1' };
    const opened = await command('open', 'U0ALICE', { channelId: 'C0GENERAL', grant });
    const { session } = (await opened.json()) as { session: string };
    const save = (userId: string) =>
      command('save', userId, {
        session,
        model: null,
        part1: 'Answer in English.',
        part2: '',
        autoReplies: true,
        newThreads: false,
        deadline: Date.now() + 1000,
      });
    slack.users.U0ALICE = { team_id: 'T0TEAM1', is_ultra_restricted: true };
    expect((await save('U0ALICE')).status).toBe(403);
    expect((await store.channelSettings('T0TEAM1', 'C0GENERAL')).prompt).toBeNull();
    slack.users.U0ALICE = { team_id: 'T0TEAM1' };
    expect((await save('U0ALICE')).status).toBe(200);
    expect((await store.channelSettings('T0TEAM1', 'C0GENERAL')).prompt).toBe('Answer in English.');
    const notes = await store.all('SELECT entry_json FROM channel_memory');
    expect(notes).toHaveLength(1);
  });

  it('refuses a written feedback delete from a single sign-on member with 401', async () => {
    const { idp, started, request } = await startSso();
    try {
      await store.run("INSERT INTO installations(team_id,updated_at) VALUES ('T0SSO',1)");
      await store.run(
        `INSERT INTO feedback_reports(id,team_id,channel_id,thread_ts,user_id,body,created_at)
         VALUES ('11111111-2222-4333-8444-555555555555','T0SSO','C0X',NULL,'U0X','kept',1)`,
      );
      idp.claims = { email: 'jane@example.com' };
      const start = await request('/login/oidc');
      const location = start.headers.get('location')!;
      const jane = cookieOf(
        await request(
          `/login/oidc/callback?code=${idp.authorize(location)}&state=${new URL(location).searchParams.get('state')}`,
          cookieOf(start, '__Host-support_agent_oidc'),
        ),
        '__Host-support_agent_session',
      );
      const page = await (await request('/analytics', jane)).text();
      expect(page).toContain('kept');
      expect(page).not.toContain('/feedback/11111111-2222-4333-8444-555555555555/delete');
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
      const refused = await request('/feedback/11111111-2222-4333-8444-555555555555/delete', jane, {
        csrf,
      });
      expect(refused.status).toBe(401);
      expect(await store.feedbackReports()).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      await idp.close().catch(() => undefined);
    }
  });

  describe('bot joins a channel', () => {
    const joined = (body: Record<string, unknown>) =>
      fetch(`${base}/internal/channel-commands/joined`, {
        method: 'POST',
        headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: 'T0TEAM1', ...body }),
      });

    it('ignores a join before the workspace is paired', async () => {
      const response = await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      expect(await response.json()).toEqual({ outcome: 'ignored' });
      expect(slack.calls).toEqual([]);
    });

    it('enables the channel for the inviter and returns its settings page', async () => {
      await pair();
      const response = await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      expect(await response.json()).toEqual({
        outcome: 'enabled',
        settingsUrl: 'https://admin.example.test/workspaces/T0TEAM1/channels/C0GENERAL/tools',
      });
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toMatchObject({
        name: 'general',
        enabled: true,
        botMember: true,
      });
      expect(await store.listAudit(10)).toContainEqual(
        expect.objectContaining({
          actor: 'slack:T0TEAM1/U0ALICE',
          action: 'channel.enable',
          target: 'T0TEAM1/C0GENERAL',
        }),
      );
      const document = (await (await internalConfig()).json()) as CompiledDocument;
      expect(JSON.stringify(document)).toContain('C0GENERAL');
    });

    it('enables a switched-off channel again and records an unknown inviter', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: false });
      config.publicUrl = '';
      expect(await (await joined({ channelId: 'C0GENERAL' })).json()).toEqual({
        outcome: 'enabled',
      });
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
      expect(await store.listAudit(10)).toContainEqual(
        expect.objectContaining({ actor: 'slack:T0TEAM1/unknown', action: 'channel.enable' }),
      );
    });

    it('leaves a shared channel off and ignores channels the bot is not in', async () => {
      await pair();
      slack.memberChannels.add('C0SHARED');
      expect(await (await joined({ channelId: 'C0SHARED', inviter: 'U0ALICE' })).json()).toEqual({
        outcome: 'shared',
      });
      expect(await store.channel('T0TEAM1', 'C0SHARED')).toBeNull();
      expect(await (await joined({ channelId: 'C0OTHER' })).json()).toEqual({ outcome: 'ignored' });
      expect(await (await joined({ channelId: 'C0MISSING' })).json()).toEqual({
        outcome: 'ignored',
      });
      expect(await store.channel('T0TEAM1', 'C0OTHER')).toBeNull();
    });

    it('assigns the default tools on a first enable, by invitation or in the settings', async () => {
      await pair();
      const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
        kind: 'webSearch',
        label: 'Web search',
      });
      await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
        { kind: 'webSearch', instanceId: instance.id },
      ]);
      expect(await store.listAudit(10)).toContainEqual(
        expect.objectContaining({
          actor: 'slack:T0TEAM1/U0ALICE',
          action: 'tool.assignments',
          target: 'T0TEAM1/C0GENERAL',
        }),
      );
      slack.memberChannels.add('C0OTHER');
      await api('/installations/T0TEAM1/channels/C0OTHER', 'PUT', { enabled: true });
      expect(await store.listChannelTools('T0TEAM1', 'C0OTHER')).toMatchObject([
        { kind: 'webSearch', instanceId: instance.id },
      ]);
    });

    it('gives a new channel exactly the MCP servers with Give to new channels on', async () => {
      await pair();
      await store.mcp.switch('test', true);
      const add = async (slug: string, extra: Record<string, unknown>) => {
        const response = await api('/installations/T0TEAM1/mcp-servers', 'POST', {
          slug,
          label: slug,
          endpoint: 'https://example.invalid/mcp',
          token: 'synthetic-fixture-token',
          ...extra,
        });
        expect(response.status).toBe(201);
        return ((await response.json()) as { server: { id: string; giveToNewChannels: boolean } })
          .server;
      };
      const given = await add('given', { giveToNewChannels: true });
      const omitted = await add('omitted', {});
      expect([given.giveToNewChannels, omitted.giveToNewChannels]).toEqual([true, false]);
      const enable = (channelId: string) =>
        api(`/installations/T0TEAM1/channels/${channelId}`, 'PUT', { enabled: true });

      await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      expect(await store.mcp.assignments('T0TEAM1', 'C0GENERAL')).toEqual([given.id]);
      slack.memberChannels.add('C0OTHER');
      await enable('C0OTHER');
      expect(await store.mcp.assignments('T0TEAM1', 'C0OTHER')).toEqual([given.id]);

      for (const [id, giveToNewChannels] of [
        [given.id, false],
        [omitted.id, true],
      ] as const)
        expect(
          (
            await api(`/installations/T0TEAM1/mcp-servers/${id}`, 'PATCH', {
              expectedConfigRevision: 1,
              giveToNewChannels,
            })
          ).status,
        ).toBe(200);
      expect(await store.mcp.assignments('T0TEAM1', 'C0GENERAL')).toEqual([given.id]);
      await store.deleteChannel('test', 'T0TEAM1', 'C0GENERAL');
      await enable('C0GENERAL');
      expect(await store.mcp.assignments('T0TEAM1', 'C0GENERAL')).toEqual([omitted.id]);
      await store.deleteChannel('test', 'T0TEAM1', 'C0OTHER');
      await joined({ channelId: 'C0OTHER', inviter: 'U0ALICE' });
      expect(await store.mcp.assignments('T0TEAM1', 'C0OTHER')).toEqual([omitted.id]);
    });

    it('keeps the tools of a saved channel and gives a shared channel no default tools', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await store.createToolInstance('test', 'T0TEAM1', { kind: 'webSearch', label: 'Web search' });
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: false });
      await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: false });
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
      expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toEqual([]);
      slack.memberChannels.add('C0SHARED');
      await api('/installations/T0TEAM1/channels/C0SHARED', 'PUT', { enabled: true });
      expect((await store.channel('T0TEAM1', 'C0SHARED'))?.enabled).toBe(true);
      expect(await store.listChannelTools('T0TEAM1', 'C0SHARED')).toEqual([]);
    });

    it('turns the channel on when the default tools cannot be assigned', async () => {
      await pair();
      vi.spyOn(store, 'assignDefaultTools').mockRejectedValueOnce(new Error('store unavailable'));
      const response = await joined({ channelId: 'C0GENERAL', inviter: 'U0ALICE' });
      expect(await response.json()).toMatchObject({ outcome: 'enabled' });
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
    });

    /** Turns `C0GENERAL` on by an invitation or by the settings switch. */
    const turnOn = (by: 'invitation' | 'switch', url = base) =>
      by === 'invitation'
        ? fetch(`${url}/internal/channel-commands/joined`, {
            method: 'POST',
            headers: { authorization: `Bearer ${INTERNAL}`, 'content-type': 'application/json' },
            body: JSON.stringify({ teamId: 'T0TEAM1', channelId: 'C0GENERAL', inviter: 'U0ALICE' }),
          })
        : api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });

    it.each(['invitation', 'switch'] as const)(
      'shows no reader a new channel turned on by %s without its default tools',
      async (by) => {
        await pair();
        const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
          kind: 'webSearch',
          label: 'Web search',
        });
        const assign = store.assignDefaultTools.bind(store);
        const assigning = deferred<void>();
        const release = deferred<void>();
        vi.spyOn(store, 'assignDefaultTools').mockImplementationOnce(async (...args) => {
          assigning.resolve();
          await release.promise;
          await assign(...args);
        });
        const turned = turnOn(by);
        await assigning.promise;
        // A read that starts while the tools are being assigned: it ends at
        // once with what is committed, or waits for the commit.
        const read = internalConfig().then((r) => r.json() as Promise<CompiledDocument>);
        await Promise.race([read, new Promise((resolve) => setTimeout(resolve, 100))]);
        release.resolve();
        expect((await turned).ok).toBe(true);
        for (const document of [
          await read,
          (await (await internalConfig()).json()) as CompiledDocument,
        ]) {
          expect(JSON.stringify(document.authorizationPolicy)).toContain('C0GENERAL');
          expect(document.toolAssignments).toMatchObject([
            { channelId: 'C0GENERAL', tools: [{ instanceId: instance.id }] },
          ]);
        }
      },
    );

    it.each(['invitation', 'switch'] as const)(
      'turns the channel on alone by %s, and logs it, when assigning fails halfway',
      async (by) => {
        await pair();
        await store.createToolInstance('test', 'T0TEAM1', {
          kind: 'webSearch',
          label: 'Web search',
        });
        const before = (await store.currentDocument())!.version;
        const assign = store.assignDefaultTools.bind(store);
        vi.spyOn(store, 'assignDefaultTools').mockImplementationOnce(async (...args) => {
          await assign(...args);
          throw new Error('secret detail');
        });
        const logs: string[] = [];
        const started = await listen(
          createApp({
            config,
            store,
            slack: new SlackApi({ apiUrl: slack.url }),
            log: (line: string) => logs.push(line),
          }),
        );
        try {
          const response =
            by === 'invitation'
              ? await turnOn(by, started.url)
              : await fetch(`${started.url}/api/installations/T0TEAM1/channels/C0GENERAL`, {
                  method: 'PUT',
                  headers: {
                    'x-forwarded-proto': 'https',
                    authorization: `Bearer ${apiToken}`,
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({ enabled: true }),
                });
          expect(response.ok).toBe(true);
        } finally {
          await new Promise<void>((resolve) => started.server.close(() => resolve()));
        }
        expect(logs).toEqual(['default tools not assigned channel=C0GENERAL reason=Error']);
        expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toEqual([]);
        expect((await store.currentDocument())!.version).toBe(before + 1);
        const enabled = (await store.listAudit(20)).filter((row) =>
          ['channel.enable', 'tool.assignments'].includes(row.action),
        );
        expect(enabled.map((row) => row.action)).toEqual(['channel.enable']);
      },
    );

    it.each([
      ['invitation', 200, { outcome: 'ignored' }],
      [
        'switch',
        409,
        { error: 'the channel was changed while it was being turned on; check it and try again' },
      ],
    ] as const)(
      'keeps a channel off that is turned off while its %s falls back to no tools',
      async (by, status, body) => {
        await pair();
        let rolledBack = false;
        vi.spyOn(store, 'assignDefaultTools').mockImplementationOnce(async () => {
          rolledBack = true;
          throw new Error('unavailable');
        });
        const transaction = store.transaction.bind(store);
        vi.spyOn(store, 'transaction').mockImplementation(async (change) => {
          // The first transaction after the rollback is the fallback's.
          if (rolledBack) {
            rolledBack = false;
            const off = { enabled: false };
            expect((await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', off)).ok).toBe(
              true,
            );
          }
          return transaction(change);
        });
        const response = await turnOn(by);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual(body);
        expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(false);
        const changes = (await store.listAudit(20)).map((row) => row.action);
        expect(changes).toContain('channel.disable');
        expect(changes).not.toContain('channel.enable');
      },
    );

    it('stores nothing and tries nothing again when turning the channel on fails', async () => {
      await pair();
      const before = await store.currentDocument();
      const enable = vi
        .spyOn(store, 'setChannel')
        .mockRejectedValueOnce(new Error('store unavailable'));
      const assign = vi.spyOn(store, 'assignDefaultTools');
      expect((await turnOn('invitation')).status).toBe(500);
      expect(enable).toHaveBeenCalledOnce();
      expect(assign).not.toHaveBeenCalled();
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toBeNull();
      expect(await store.currentDocument()).toEqual(before);
    });

    it.each(['invitation', 'switch'] as const)(
      'keeps the chosen tools of a channel turned on again by %s',
      async (by) => {
        await pair();
        const search = (label: string) =>
          store.createToolInstance('test', 'T0TEAM1', { kind: 'webSearch', label });
        await search('Default');
        const { instance: chosen } = await search('Chosen');
        await turnOn('switch');
        await store.setChannelTools('test', 'T0TEAM1', 'C0GENERAL', { webSearch: chosen.id });
        await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: false });
        expect((await turnOn(by)).ok).toBe(true);
        expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.enabled).toBe(true);
        expect(await store.listChannelTools('T0TEAM1', 'C0GENERAL')).toMatchObject([
          { kind: 'webSearch', instanceId: chosen.id },
        ]);
      },
    );

    it('refuses malformed IDs and a missing internal token', async () => {
      expect((await joined({ channelId: 'D0DIRECT' })).status).toBe(400);
      expect((await joined({ channelId: 'C0GENERAL', inviter: '<!channel>' })).status).toBe(400);
      const anonymous = await fetch(`${base}/internal/channel-commands/joined`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(anonymous.status).toBe(401);
    });
  });

  describe('Slack rate limits', () => {
    let cookie: string;

    beforeEach(async () => {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const login = await fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name: 'alice', password: 'correct horse battery' }).toString(),
      });
      cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
      slack.calls.length = 0;
    });

    const page = async (path: string): Promise<string> =>
      await (await call(path, { headers: { cookie } })).text();

    it('enables a channel with one conversations.info call and never lists every channel', async () => {
      expect(slack.calls).toEqual([]);
      const refused = await api('/installations/T0TEAM1/channels/C0OTHER', 'PUT', {
        enabled: true,
      });
      expect(refused.status).toBe(409);
      expect(slack.calls).toEqual(['conversations.info']);
      await page('/workspaces/T0TEAM1/channels');
      await page('/workspaces/T0TEAM1/channels');
      expect(slack.calls).toEqual(['conversations.info', 'users.conversations']);
      expect(slack.calls).not.toContain('conversations.list');
      await page('/workspaces/T0TEAM1/channels?refresh=1');
      expect(slack.calls).toEqual([
        'conversations.info',
        'users.conversations',
        'users.conversations',
      ]);
    });

    it('links each channel to its settings tab', async () => {
      const channels = await page('/workspaces/T0TEAM1/channels');
      expect(channels).toContain('href="/workspaces/T0TEAM1/channels/C0GENERAL/settings"');
    });

    it('marks a saved channel as a test channel without touching the configuration', async () => {
      const path = '/workspaces/T0TEAM1/channels';
      slack.memberChannels.add('C0OTHER');
      const listing = await page(path);
      expect(listing).not.toContain('/test"');
      expect(listing).not.toContain('<span class="badge">Test</span>');
      const csrf = /name="csrf" value="([^"]+)"/.exec(listing)![1]!;
      const before = (await store.currentDocument())!;
      const mark = (channel: string, test: string, token = csrf) =>
        form(`${path}/${channel}/test`, { csrf: token, test }, cookie);
      expect((await mark('C0GENERAL', 'true', 'wrong')).status).toBe(403);
      expect((await mark('C0GENERAL', 'yes')).status).toBe(400);
      expect((await mark('C0OTHER', 'true')).status).toBe(404);
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.isTest).toBe(false);
      expect((await mark('C0GENERAL', 'true')).headers.get('location')).toBe(
        `${path}/C0GENERAL/settings`,
      );
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toMatchObject({
        isTest: true,
        enabled: true,
      });
      const marked = await page(`${path}/C0GENERAL/settings`);
      expect(marked).toContain('Channel marked as a test channel.');
      expect(marked).toContain('<span class="badge">Test</span>');
      expect(marked).toContain('Not a test channel');
      expect(await page(path)).toContain('<span class="badge">Test</span>');
      expect((await store.listAudit(1))[0]).toMatchObject({
        actor: 'alice',
        action: 'channel.test',
        target: 'T0TEAM1/C0GENERAL',
        detail: { test: true },
        configVersion: null,
      });
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: false });
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.isTest).toBe(true);
      const version = (await store.currentDocument())!.version;
      await mark('C0GENERAL', 'false');
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toMatchObject({
        isTest: false,
        enabled: true,
      });
      expect((await store.currentDocument())!.version).toBe(version);
      expect(version).toBe(before.version + 2);
      await form(`${path}/C0GENERAL/delete`, { csrf }, cookie);
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      expect((await store.channel('T0TEAM1', 'C0GENERAL'))?.isTest).toBe(false);
    });

    it('turns cross-posting on and off for the whole workspace, admins only, audited and compiled', async () => {
      const workspace = '/workspaces/T0TEAM1';
      for (const [channelId, isPrivate, enabled] of [
        ['C0PUBLIC2', false, true],
        ['C0SECRET', true, true],
        ['C0OFF', false, false],
      ] as const)
        await store.setChannel('test', {
          teamId: 'T0TEAM1',
          channelId,
          name: channelId.toLowerCase(),
          isPrivate,
          botMember: true,
          enabled,
        });
      // The channel pages offer no switch of their own any more.
      const settings = await page(`${workspace}/channels/C0GENERAL/settings`);
      expect(settings).not.toContain('id="cross-post"');
      expect(settings).not.toContain('/cross-post"');
      const defaults = await page(`${workspace}/defaults`);
      expect(defaults).toContain('id="cross-post"');
      expect(defaults).toContain(`action="${workspace}/cross-post"`);
      const csrf = /name="csrf" value="([^"]+)"/.exec(defaults)![1]!;
      const compiled = async () =>
        Object.fromEntries(
          ((await (await internalConfig()).json()) as CompiledDocument).toolAssignments.map(
            (row) => [row.channelId, row.crossPost],
          ),
        );
      // Off by default: no channel of the workspace cross-posts.
      expect(await store.workspaceCrossPost('T0TEAM1')).toBe(false);
      expect(await compiled()).toEqual({ C0GENERAL: false, C0PUBLIC2: false, C0SECRET: false });
      const set = (crossPost: string, token = csrf) =>
        form(`${workspace}/cross-post`, { csrf: token, crossPost }, cookie);
      expect((await set('true', 'wrong')).status).toBe(403);
      expect((await set('yes')).status).toBe(400);
      const fingerprint = (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint;
      const topics: string[][] = [];
      const listener = store.onCommitted;
      store.onCommitted = (changed) => {
        topics.push(changed);
        listener?.(changed);
      };
      const on = await set('true');
      expect(on.headers.get('location')).toBe(`${workspace}/defaults#cross-post`);
      expect(await store.listCrossPostWorkspaces()).toEqual(['T0TEAM1']);
      // On: every enabled public channel, never a private or a disabled one.
      expect(await compiled()).toEqual({ C0GENERAL: true, C0PUBLIC2: true, C0SECRET: false });
      // The switch is no channel editor field: an open channel draft keeps its fingerprint.
      expect((await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint).toBe(fingerprint);
      expect(await page(`${workspace}/defaults`)).toContain('Cross-posting turned on.');
      expect((await store.listAudit(1))[0]).toMatchObject({
        actor: 'alice',
        action: 'workspace.crossPost',
        target: 'T0TEAM1',
        detail: { crossPost: true },
      });
      // Live `/config` subscribers learn of a change; a no-op tells them nothing.
      expect(topics.flat()).toEqual(expect.arrayContaining(['config', 'audit']));
      topics.length = 0;
      const version = (await store.currentDocument())!.version;
      await set('true');
      expect((await store.currentDocument())!.version).toBe(version);
      expect(topics.flat()).not.toContain('config');
      // Off: every channel of the workspace at once.
      await set('false');
      expect(topics.flat()).toContain('config');
      store.onCommitted = listener;
      expect(await store.listCrossPostWorkspaces()).toEqual([]);
      expect(await compiled()).toEqual({ C0GENERAL: false, C0PUBLIC2: false, C0SECRET: false });
      expect((await store.listAudit(1))[0]).toMatchObject({
        action: 'workspace.crossPost',
        detail: { crossPost: false },
      });

      expect((await api('/installations/T0TEAM1/cross-post')).status).toBe(200);
      expect(
        (await api('/installations/T0TEAM1/cross-post', 'PUT', { crossPost: 'true' })).status,
      ).toBe(400);
      expect(
        (await api('/installations/T0TEAM1/cross-post', 'PUT', { crossPost: true, x: 1 })).status,
      ).toBe(400);
      const saved = await api('/installations/T0TEAM1/cross-post', 'PUT', { crossPost: true });
      expect(saved.status).toBe(200);
      const body = (await saved.json()) as { crossPost: boolean; configVersion: number };
      expect(body.crossPost).toBe(true);
      expect(body.configVersion).toBe((await store.currentDocument())!.version);
      expect(await compiled()).toEqual({ C0GENERAL: true, C0PUBLIC2: true, C0SECRET: false });
      // A channel enabled later gets the workspace's switch; resetting one leaves the rest.
      await store.setChannel('test', {
        teamId: 'T0TEAM1',
        channelId: 'C0OFF',
        name: 'c0off',
        isPrivate: false,
        botMember: true,
        enabled: true,
      });
      await form(`${workspace}/channels/C0PUBLIC2/delete`, { csrf }, cookie);
      expect(await compiled()).toEqual({ C0GENERAL: true, C0OFF: true, C0SECRET: false });
      expect(await store.workspaceCrossPost('T0TEAM1')).toBe(true);
      // The per-channel route is gone.
      expect(
        (
          await api('/installations/T0TEAM1/channels/C0GENERAL/cross-post', 'PUT', {
            crossPost: true,
          })
        ).status,
      ).toBe(404);
      // Removing the workspace drops its switch.
      await store.deleteInstallation('test', 'T0TEAM1');
      expect(await store.listCrossPostWorkspaces()).toEqual([]);
    });

    it('forgets an archived channel without contacting Slack and offers it unsaved on rediscovery', async () => {
      const path = '/workspaces/T0TEAM1/channels';
      const target = `${path}/C0GENERAL/delete`;
      slack.memberChannels.delete('C0GENERAL');
      const listing = await page(`${path}/C0GENERAL/settings`);
      expect(listing).toContain(`action="${target}"`);
      const csrf = /name="csrf" value="([^"]+)"/.exec(listing)![1]!;
      const remove = (token: string) => form(target, { csrf: token }, cookie);
      for (const id of ['', 'C0GENERAL', 'C0OTHER']) {
        await store.run(
          'INSERT INTO prompt_assignments VALUES(?,?,?,?)',
          'T0TEAM1',
          id,
          'prompt',
          1,
        );
      }
      await store.run(
        'INSERT INTO channel_memory VALUES(?,?,?,?)',
        'T0TEAM1',
        'C0GENERAL',
        1,
        '{}',
      );
      slack.calls.length = 0;
      expect((await remove('wrong')).status).toBe(403);
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).not.toBeNull();
      const removed = await remove(csrf);
      expect(removed.headers.get('location')).toContain(path);
      expect(slack.calls).toEqual([]);
      expect((await remove(csrf)).status).toBe(404);
      expect(
        await store.all('SELECT channel_id FROM prompt_assignments ORDER BY channel_id'),
      ).toEqual([{ channel_id: '' }, { channel_id: 'C0OTHER' }]);
      expect(await store.all('SELECT id FROM channel_memory')).toEqual([]);
      expect(await page(path)).not.toContain('C0GENERAL');
      expect((await call(`${path}/C0GENERAL/tools`, { headers: { cookie } })).status).toBe(404);
      slack.memberChannels.add('C0GENERAL');
      const rediscovered = await page(`${path}?refresh=1`);
      expect(rediscovered).toContain('C0GENERAL');
      expect(rediscovered).not.toContain(target);
      expect(await store.channel('T0TEAM1', 'C0GENERAL')).toBeNull();
    });

    it('waits out a short Retry-After and keeps the last listing when Slack stays limited', async () => {
      // Without any listing, the saved channels remain.
      slack.rateLimits.set('users.conversations', { remaining: 3, retryAfter: '0' });
      const unlisted = await page('/workspaces/T0TEAM1/channels');
      expect(unlisted).toContain('Slack did not list the channels (ratelimited)');
      expect(unlisted).toContain('Only channels saved earlier are shown.');
      expect(unlisted).toContain('#general');

      slack.calls.length = 0;
      slack.rateLimits.set('users.conversations', { remaining: 1, retryAfter: '0' });
      const retried = await call('/workspaces/T0TEAM1/channels?refresh=1', { headers: { cookie } });
      expect(retried.status).toBe(200);
      const listed = await retried.text();
      expect(listed).not.toContain('Slack did not list');
      expect(listed).toContain(
        'class="row-link" href="/workspaces/T0TEAM1/channels/C0GENERAL/settings"',
      );
      expect(slack.calls).toEqual(['users.conversations', 'users.conversations']);

      // Too long to wait for: the refresh fails at once and the cached list stays.
      slack.memberChannels.add('C0OTHER');
      slack.rateLimits.set('users.conversations', { remaining: 1, retryAfter: '60' });
      const stale = await page('/workspaces/T0TEAM1/channels?refresh=1');
      expect(stale).toContain('Slack did not list the channels (ratelimited)');
      expect(stale).toContain('Showing the list from');
      expect(stale).not.toContain('&lt;script&gt;');
      expect(slack.calls).toEqual([
        'users.conversations',
        'users.conversations',
        'users.conversations',
      ]);
    });
  });

  describe('channel list and connections', () => {
    const team = '/workspaces/T0TEAM1';
    let cookie: string;
    const page = async (path: string): Promise<string> =>
      await (await call(path, { headers: { cookie } })).text();
    const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const visible = (html: string) => html.replace(/(href|action)="[^"]*"/g, '');
    const gitlab = (label: string) =>
      store.createToolInstance('test', 'T0TEAM1', {
        kind: 'gitlab',
        label,
        host: 'gitlab.example.com',
        credential: 'glpat-list-secret-0001',
      });
    const mcpServer = (slug: string) =>
      store.mcp.create('fixture', 'T0TEAM1', {
        slug,
        label: slug,
        endpoint: 'https://example.invalid/mcp',
        token: 'synthetic-fixture-token',
      });
    const allChecks = (state: 'passed' | 'failed', failed: string[] = []) =>
      Object.fromEntries(
        ['dns', 'publicAddress', 'tls', 'initialize', 'toolsList', 'auth'].map((key) => [
          key,
          failed.includes(key) ? 'failed' : state,
        ]),
      );

    beforeEach(async () => {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      await pair();
      const login = await form('/login', { name: 'alice', password: 'correct horse battery' }, '');
      cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    });

    it('lists each channel with what it changes from the defaults, and an off one with Turn on', async () => {
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      slack.memberChannels.add('C0OTHER');
      const path = `${team}/channels`;
      let list = await page(path);
      expect(list).toContain('The assistant is in 2 channels and answers in 1.');
      expect(list).toContain('<span class="chip">No tools</span>');
      expect(list).toContain(`<a class="row-link" href="${path}/C0GENERAL/settings">#general</a>`);
      expect(list).toContain('<span>#&lt;script&gt;x&lt;/script&gt;</span>');
      expect(list).not.toContain(`href="${path}/C0OTHER/settings"`);
      expect(list).toMatch(
        /lamp idle">Off<[\s\S]*action="\/workspaces\/T0TEAM1\/channels\/C0OTHER"/,
      );
      expect(list).toContain('>Turn on</button>');
      expect(list).toContain('href="?refresh=1">Refresh the list</a>');
      for (const gone of ['/delete"', '/test"', 'C0GENERAL<', 'Public', 'Disable']) {
        expect(list).not.toContain(gone);
      }

      const { instance } = await store.createToolInstance('test', 'T0TEAM1', {
        kind: 'webFetch',
        label: 'Fetch',
      });
      await store.assignTool('test', 'T0TEAM1', 'C0GENERAL', 'webFetch', instance.id);
      list = await page(path);
      expect(list).toContain('Uses the defaults');
      expect(list).not.toContain('class="chip"');

      await store.setChannelSettings(
        'test',
        'T0TEAM1',
        'C0GENERAL',
        (await store.channelSettings('T0TEAM1', 'C0GENERAL')).fingerprint,
        { autoReplies: false, newThreads: true, prompt: 'Own text.', effort: 'high' },
        null,
      );
      await store.setChannelTest('test', 'T0TEAM1', 'C0GENERAL', true);
      list = await page(path);
      for (const chip of ['No follow-ups', 'Answers new messages', 'Own instructions', 'Own model'])
        expect(list).toContain(`<span class="chip">${chip}</span>`);
      expect(list).toContain('<span class="badge">Test</span>');
      expect(list).not.toContain('Uses the defaults');
    });

    it('counts an MCP server as a tool on the channel list', async () => {
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      await store.mcp.switch('fixture', true);
      const server = await mcpServer('handbook');
      const path = '/installations/T0TEAM1/channels/C0GENERAL/mcp-servers';
      const { fingerprint } = (await (await api(path)).json()) as { fingerprint: string };
      expect((await api(path, 'PUT', { serverIds: [server.id], fingerprint })).status).toBe(200);
      expect(await page(`${team}/channels`)).toContain('Uses the defaults');
    });

    it('lists connections and MCP servers in one list, problems first, without technical details', async () => {
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const working = (await gitlab('A working GitLab')).instance;
      const broken = (await gitlab('Z broken GitLab')).instance;
      await store.recordToolStatus('cli-runtime', [
        { instanceId: working.id, state: 'ready', toolsCount: 4, credentialVersion: 1 },
        { instanceId: broken.id, state: 'error', detail: 'token rejected', credentialVersion: 1 },
      ]);
      await store.assignTool('test', 'T0TEAM1', 'C0GENERAL', 'gitlab', working.id);
      await store.createToolInstance('test', 'T0TEAM1', { kind: 'codeMode', label: 'Code Mode' });
      await store.mcp.switch('fixture', true);
      const server = await mcpServer('handbook');
      await store.mcp.update('fixture', 'T0TEAM1', server.id, {
        expectedConfigRevision: 1,
        expectedEndpointRevision: 1,
        mode: 'auto',
      });
      await store.mcp.report(server.id, {
        configRevision: 2,
        ready: true,
        detail: null,
        checks: allChecks('passed'),
        inventory: [
          {
            name: 'search_pages',
            classification: 'read_only',
            schemaHash: 'a'.repeat(64),
            inputSchemaBytes: 2,
          },
        ],
      });
      const list = await page(`${team}/tools`);
      const order = ['Z broken GitLab', 'A working GitLab', 'Code Mode', 'handbook'].map((label) =>
        list.indexOf(`<span class="row-title">${label}</span>`),
      );
      expect(order.every((index) => index > 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(list).toContain('Not working');
      expect(list).toContain('token rejected');
      expect(list).toContain('1 channel<');
      expect(list).toContain('MCP server, 1 tool<');
      expect(list).toContain(`href="${team}/mcp-servers/${server.id}"`);
      expect(list).toContain(`href="${team}/tools/${broken.id}"`);
      expect(list).toContain(`action="${team}/tools/new"`);
      expect(list).toContain('<option value="mcp">MCP server</option>');
      expect(list.match(/>Working</g)).toBeNull();
      for (const gone of ['ti_', 'Set (v', 'Not needed', 'by cli-runtime', 'Unassign', 'config v'])
        expect(visible(list)).not.toContain(gone);
      expect(list).not.toContain('glpat-list-secret-0001');

      await store.mcp.update('fixture', 'T0TEAM1', server.id, {
        expectedConfigRevision: 2,
        expectedEndpointRevision: 1,
        mode: 'custom',
        allowed: [{ name: 'search_pages', schemaHash: 'a'.repeat(64) }],
      });
      await store.mcp.report(server.id, {
        configRevision: 3,
        ready: true,
        detail: null,
        checks: allChecks('passed'),
        inventory: [
          {
            name: 'search_pages',
            classification: 'read_only',
            schemaHash: 'b'.repeat(64),
            inputSchemaBytes: 2,
          },
        ],
      });
      const changed = await page(`${team}/tools`);
      expect(changed).toContain('MCP server, 0 tools');
      expect(changed).toContain('1 tool change to review');
      expect(changed.indexOf('>handbook<')).toBeLessThan(changed.indexOf('>A working GitLab<'));
      await store.mcp.update('fixture', 'T0TEAM1', server.id, {
        expectedConfigRevision: 3,
        expectedEndpointRevision: 1,
        mode: 'auto',
      });
      const waiting = await page(`${team}/tools`);
      expect(waiting).toContain('Waiting for discovery');
      expect(waiting).toContain('<span class="row-meta">MCP server</span>');
    });

    it('answers the old MCP list with the Connections page while MCP is on', async () => {
      expect((await call(`${team}/mcp-servers`, { headers: { cookie } })).status).toBe(404);
      await store.mcp.switch('fixture', true);
      const list = await call(`${team}/mcp-servers`, { headers: { cookie } });
      expect(list.status).toBe(303);
      expect(list.headers.get('location')).toBe(`${team}/tools`);
    });

    it('offers the create fields of each kind on its own page and returns there on an error', async () => {
      for (const kind of TOOL_KINDS) {
        const html = await page(`${team}/tools/new?kind=${kind}`);
        expect(html).toContain(`<input type="hidden" name="kind" value="${kind}" />`);
        expect(html).toContain(`action="${team}/tools"`);
      }
      expect(await page(`${team}/tools/new?kind=atlassian`)).toContain('name="credentialJira"');
      expect(await page(`${team}/tools/new?kind=webSearch`)).not.toContain('name="credential');
      for (const kind of ['unknown', 'mcp', ''])
        expect((await call(`${team}/tools/new?kind=${kind}`, { headers: { cookie } })).status).toBe(
          404,
        );
      expect((await call(`${team}/tools/new?kind=gitlab`)).status).not.toBe(200);
      await store.mcp.switch('fixture', true);
      const mcp = await page(`${team}/tools/new?kind=mcp`);
      expect(mcp).toContain(`action="${team}/mcp-servers"`);
      expect(mcp).toContain('name="slug"');
      expect(mcp).toMatch(/<input type="checkbox" name="giveToNewChannels"\s*\/>/);
      const csrf = csrfOf(mcp);
      const refused = await form(
        `${team}/mcp-servers`,
        {
          csrf,
          label: 'Bad',
          slug: 'Not A Slug',
          endpoint: 'https://example.invalid/mcp',
          token: 'x'.repeat(16),
        },
        cookie,
      );
      expect(refused.headers.get('location')).toBe(`${team}/tools/new?kind=mcp`);
      expect(await page(`${team}/tools/new?kind=mcp`)).toContain('invalid server slug');
      const added = await form(
        `${team}/mcp-servers`,
        {
          csrf,
          label: 'Handbook',
          slug: 'handbook',
          endpoint: 'https://example.invalid/mcp',
          token: 'x'.repeat(16),
        },
        cookie,
      );
      expect(added.headers.get('location')).toBe(`${team}/tools`);
      const [handbook] = await store.mcp.list('T0TEAM1');
      expect(handbook).toMatchObject({ giveToNewChannels: false, membersCanAssign: false });
      await form(
        `${team}/mcp-servers`,
        {
          csrf,
          label: 'Wiki',
          slug: 'wiki',
          endpoint: 'https://example.invalid/mcp',
          token: 'x'.repeat(16),
          giveToNewChannels: 'on',
          membersCanAssign: 'on',
        },
        cookie,
      );
      expect((await store.mcp.list('T0TEAM1'))[1]).toMatchObject({
        slug: 'wiki',
        giveToNewChannels: true,
        membersCanAssign: true,
      });
      const server = `${team}/mcp-servers/${handbook!.id}`;
      const revisions = { csrf, expectedConfigRevision: '1', expectedEndpointRevision: '1' };
      for (const on of [true, false]) {
        const saved = await form(
          `${server}/new-channels`,
          { ...revisions, ...(on && { giveToNewChannels: 'on' }) },
          cookie,
        );
        expect(saved.headers.get('location')).toBe(server);
        const html = await page(server);
        expect(html).toContain('New channels setting saved.');
        expect(/name="giveToNewChannels"\s+checked/.test(html)).toBe(on);
        expect((await store.mcp.list('T0TEAM1'))[0]).toEqual({
          ...handbook,
          giveToNewChannels: on,
        });
      }
      for (const on of [true, false]) {
        const saved = await form(
          `${server}/channel-members`,
          { ...revisions, ...(on && { membersCanAssign: 'on' }) },
          cookie,
        );
        expect(saved.headers.get('location')).toBe(server);
        const html = await page(server);
        expect(html).toContain('Channel members setting saved.');
        expect(/name="membersCanAssign"\s+checked/.test(html)).toBe(on);
        expect((await store.mcp.list('T0TEAM1'))[0]).toEqual({ ...handbook, membersCanAssign: on });
      }
      expect(await page(server)).not.toContain('When to use');
      await store.mcp.report(handbook!.id, {
        configRevision: 1,
        ready: true,
        detail: null,
        checks: {},
        inventory: ['find_page', 'read_page'].map((name) => ({
          name,
          classification: 'read_only',
          inputSchemaBytes: 2,
          schemaHash: 'a'.repeat(64),
        })),
      });
      await store.mcp.update('fixture', 'T0TEAM1', handbook!.id, {
        expectedConfigRevision: 1,
        expectedEndpointRevision: 1,
        mode: 'custom',
        allowed: [{ name: 'find_page', schemaHash: 'a'.repeat(64) }],
      });
      const write = async (fields: Record<string, string>) => {
        const saved = await form(
          `${server}/when-to-use`,
          { ...revisions, expectedConfigRevision: '2', ...fields },
          cookie,
        );
        expect(saved.headers.get('location')).toBe(`${server}#when-to-use`);
        return page(server);
      };
      const texts = async () => (await store.mcp.list('T0TEAM1'))[0]!.whenToUse;
      const offered = await page(server);
      expect(offered).toContain('name="tool_find_page"');
      expect(offered).not.toContain('name="tool_read_page"');
      expect(
        await write({ tool_find_page: 'For "how to" questions.', tool_old: 'Gone.' }),
      ).toContain('value="For &quot;how to&quot; questions."');
      const kept = await write({ tool_find_page: 'x'.repeat(301) });
      expect(kept).toContain('must be 1 to 300 characters');
      expect(kept).toContain('Not offered');
      expect(await texts()).toEqual({ find_page: 'For "how to" questions.', old: 'Gone.' });
      expect(
        await write({ tool_old: '', was_old: 'Gone.', tool_find_page: '', was_find_page: '' }),
      ).not.toContain('Not offered');
      expect(await texts()).toEqual({ find_page: 'For "how to" questions.' });
      const created = await form(
        `${team}/tools`,
        { csrf, kind: 'webFetch', label: 'Fetch' },
        cookie,
      );
      expect(created.headers.get('location')).toBe(`${team}/tools`);
      expect(await page(`${team}/tools`)).toContain('Fetch added.');
    });

    it('edits, turns off and deletes a connection on its own page without showing its token', async () => {
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const { instance } = await gitlab('GitLab');
      await store.assignTool('test', 'T0TEAM1', 'C0GENERAL', 'gitlab', instance.id);
      const path = `${team}/tools/${instance.id}`;
      let html = await page(path);
      expect(html).not.toContain('glpat-list-secret-0001');
      expect(html).toContain('A stored token is never shown; leave empty to keep it.');
      expect(html).toMatch(/<input name="credential" type="password" autocomplete="off"\s*\/>/);
      expect(html).toContain('name="note"');
      expect(html).toContain('Used by 1 channel');
      expect(html).toContain(`href="${team}/channels/C0GENERAL/tools"`);
      expect(html).toContain('Remove it from its channels first.');
      expect(html).not.toContain(`action="${path}/delete"`);
      expect(visible(html)).not.toContain('ti_');
      const csrf = csrfOf(html);
      const edited = await form(
        path,
        {
          csrf,
          label: 'GitLab renamed',
          host: 'gitlab.example.com',
          credential: '',
          note: 'Start from the <group> path.',
        },
        cookie,
      );
      expect(edited.headers.get('location')).toBe(path);
      expect(await store.toolInstance(instance.id)).toMatchObject({
        label: 'GitLab renamed',
        host: 'gitlab.example.com',
        credentialVersion: 1,
        note: 'Start from the <group> path.',
      });
      html = await page(path);
      expect(html).toContain('GitLab renamed saved.');
      expect(html).toContain('Start from the &lt;group&gt; path.</textarea');
      const off = await form(`${path}/status`, { csrf, status: 'disabled' }, cookie);
      expect(off.headers.get('location')).toBe(path);
      html = await page(path);
      expect(html).toContain('GitLab renamed turned off.');
      expect(html).toContain('>Turn on</button>');
      expect(await store.toolInstance(instance.id)).toMatchObject({
        status: 'disabled',
        label: 'GitLab renamed',
        note: 'Start from the <group> path.',
      });
      const refused = await form(`${path}/delete`, { csrf }, cookie);
      expect(refused.headers.get('location')).toBe(path);
      expect(await store.toolInstance(instance.id)).not.toBeNull();

      const { instance: search } = await store.createToolInstance('test', 'T0TEAM1', {
        kind: 'webSearch',
        label: 'Search',
      });
      html = await page(`${team}/tools/${search.id}`);
      expect(html).not.toContain('name="note"');
      expect(html).not.toContain('A stored token');
      expect(html).toContain(`action="${team}/tools/${search.id}/delete"`);
      const deleted = await form(`${team}/tools/${search.id}/delete`, { csrf }, cookie);
      expect(deleted.headers.get('location')).toBe(`${team}/tools`);
      expect(await store.toolInstance(search.id)).toBeNull();
      expect((await call(`${team}/tools/${search.id}`, { headers: { cookie } })).status).toBe(404);
    });

    it('shows only failed checks on an MCP server page, under Connections', async () => {
      await store.mcp.switch('fixture', true);
      const server = await mcpServer('handbook');
      const url = `${team}/mcp-servers/${server.id}`;
      const report = (ready: boolean, checks: Record<string, string>, revision = 1) =>
        store.mcp.report(server.id, {
          configRevision: revision,
          ready,
          detail: ready ? null : 'dns',
          checks,
          inventory: [],
        });
      await report(true, allChecks('passed'));
      let html = await page(url);
      expect(html).toMatch(
        /class="crumbs"[\s\S]*?href="\/workspaces\/T0TEAM1\/tools">Connections</,
      );
      expect(html).not.toContain(`href="${team}/mcp-servers"`);
      expect(html).toContain('fixed when added');
      for (const gone of ['<dt>DNS</dt>', '<dt>TLS</dt>', 'Bearer token</dt>', '>passed<'])
        expect(html).not.toContain(gone);
      await report(false, allChecks('passed', ['dns']));
      html = await page(url);
      expect(html).toContain('<dt>DNS</dt>');
      expect(html).not.toContain('<dt>TLS</dt>');
      expect(html).toContain('DNS lookup failed');
      const csrf = csrfOf(html);
      const deleted = await form(
        `${url}/delete`,
        { csrf, expectedConfigRevision: '1', expectedEndpointRevision: '1' },
        cookie,
      );
      expect(deleted.headers.get('location')).toBe(`${team}/tools`);
    });
  });

  describe('overview and app shell', () => {
    const signIn = async (): Promise<{ cookie: string; location: string | null }> => {
      await store.createAdmin('cli', 'alice', await hashPassword('correct horse battery'));
      const login = await fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'x-forwarded-proto': 'https',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name: 'alice', password: 'correct horse battery' }).toString(),
      });
      return {
        cookie: (login.headers.get('set-cookie') ?? '').split(';')[0] as string,
        location: login.headers.get('location'),
      };
    };

    it('serves the page enhancements as a script file without a session', async () => {
      const script = await call('/assets/admin.js');
      expect(script.status).toBe(200);
      expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      const body = await script.text();
      // It parses, and it reads the palette from the session-only endpoint.
      expect(() => new Function(body)).not.toThrow();
      expect(body).toContain("'/palette.json'");
      expect((await call('/palette.json')).headers.get('location')).toBe('/login');
    });

    it('lands on the Overview after sign-in and lists what needs attention', async () => {
      await pair();
      const { cookie, location } = await signIn();
      expect(location).toBe('/');
      const first = await (await call('/', { headers: { cookie } })).text();
      expect(first).toContain('<h1>Overview</h1>');
      expect(first).toMatch(/<a\s+href="\/"\s+aria-current="page"/);
      expect(first).toContain('<script src="/assets/admin.js"></script>');
      expect(first).not.toMatch(/<script>/);
      expect(first).toContain('Team &lt;One&gt;');
      expect(first).not.toContain('Team <One>');
      // Every page has the workspace switcher.
      const workspaces = await (await call('/workspaces', { headers: { cookie } })).text();
      expect(workspaces).toContain('href="/workspaces/T0TEAM1/channels"');

      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const live = await (await call('/', { headers: { cookie } })).text();
      expect(live).toContain('Nothing needs attention.');
      expect(live.replace(/\s+/g, ' ')).toContain('1<small> / 1</small>');
      expect(live).toMatch(/in 1 workspace\s*</);
    });

    it('gives the command palette every workspace and channel page', async () => {
      await pair();
      await api('/installations/T0TEAM1/channels/C0GENERAL', 'PUT', { enabled: true });
      const { cookie } = await signIn();
      const palette = await call('/palette.json', { headers: { cookie } });
      expect(palette.status).toBe(200);
      const { items } = (await palette.json()) as {
        items: Array<{ group: string; label: string; sub: string; href: string }>;
      };
      expect(items).toContainEqual({
        group: 'Pages',
        label: 'Analytics',
        sub: '',
        href: '/analytics',
      });
      expect(items.some((item) => item.href === '/costs')).toBe(false);
      expect(items).toContainEqual({
        group: 'Workspaces',
        label: 'Team <One>',
        sub: 'Connections',
        href: '/workspaces/T0TEAM1/tools',
      });
      expect(items).toContainEqual({
        group: 'Workspaces',
        label: 'Team <One>',
        sub: 'Defaults',
        href: '/workspaces/T0TEAM1/defaults',
      });
      expect(items).toContainEqual({
        group: 'Channels',
        label: '#general',
        sub: 'Team <One>',
        href: '/workspaces/T0TEAM1/channels/C0GENERAL/settings',
      });
      expect(items.every((item) => item.href.startsWith('/'))).toBe(true);
    });
  });
});
