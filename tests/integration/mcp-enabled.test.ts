import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { AdminStore } from '../../apps/admin/src/store.js';
import { fakeDatadog } from '../../apps/agent/test/integrations/helpers/datadog-mcp.js';
import { mcpConnectServer } from '../../apps/egress/src/mcp-connect.js';
import { McpHosts } from '../../apps/egress/src/mcp-hosts.js';
import { parseCidr } from '../../apps/egress/src/net.js';
import { defaultDialer } from '../../apps/egress/src/proxy.js';
import { mcpEgressConfiguration } from '../../apps/egress/src/mcp-egress.js';
import * as startup from '../../apps/tool-runtime/src/startup-config.js';
import { McpRuntime } from '../../apps/tool-runtime/src/mcp-runtime.js';
import { startCliRuntimeServer } from '../../apps/tool-runtime/src/main.js';
import {
  createOauthMcp,
  oauthMcpCredentials,
  MCP_PATH,
  TOKEN_PATH,
  type OauthMcp,
} from '../fixtures/oauth-mcp/server.js';
import { ACTOR, CHANNEL, TEAM, mcpAdmin } from './mcp-admin.js';

const close = (server: http.Server) => new Promise<void>((ok) => server.close(() => ok()));
const port = (server: http.Server) => (server.address() as AddressInfo).port;
async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + port(server);
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const certDir = mkdtempSync(join(tmpdir(), 'mcp-enabled-'));
const certs = {
  key: join(certDir, 'key'),
  cert: join(certDir, 'cert'),
  leafKey: join(certDir, 'leaf.key'),
  leafCert: join(certDir, 'leaf.crt'),
};
const ecKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
beforeAll(() => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      ...ecKey,
      '-days',
      '1',
      '-subj',
      '/CN=fixture.example',
      '-addext',
      'subjectAltName=DNS:fixture.example',
      '-keyout',
      certs.key,
      '-out',
      certs.cert,
    ],
    { stdio: 'ignore' },
  );
  // Sign a leaf with a fixture-only issuer, then send just the leaf.
  const csr = join(certDir, 'leaf.csr');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      ...ecKey,
      '-subj',
      '/CN=fixture.example',
      '-keyout',
      certs.leafKey,
      '-out',
      csr,
    ],
    { stdio: 'ignore' },
  );
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      certs.cert,
      '-CAkey',
      certs.key,
      '-CAcreateserial',
      '-days',
      '1',
      '-out',
      certs.leafCert,
    ],
    { stdio: 'ignore' },
  );
});
afterAll(() => rmSync(certDir, { recursive: true }));

const discoveryModes = [
  'direct',
  'connect',
  'connect-dns-failure',
  'connect-denied',
  'connect-incomplete-chain',
  'direct-retire-sibling',
  'direct-retire-collision',
  'direct-forbidden',
  'direct-query-tool',
  'connect-forbidden',
  'credential-collision',
] as const;
it.each(discoveryModes)(
  'enabled %s path crosses real admin, cli-runtime and upstream HTTP boundaries',
  async (mode) => {
    const teamId = TEAM,
      channelId = CHANNEL,
      actor = ACTOR,
      name = 'r'.repeat(128);
    const collision = mode === 'credential-collision';
    const direct = mode.startsWith('direct');
    const bearer = collision ? 'requires_task_execution' : 'synthetic-upstream-credential',
      internalToken = 'synthetic-admin-internal-token-for-test',
      secretToken = 'synthetic-release-secret';
    const ca = readFileSync(certs.cert);
    const [peerKey, peerCert] =
      mode === 'connect-incomplete-chain'
        ? [certs.leafKey, certs.leafCert]
        : [certs.key, certs.cert];
    const tool = { name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } };
    const taskTool = { ...tool, name: 'read_job', execution: { taskSupport: 'required' } };
    const queryTool = {
      name: 'execute_query',
      inputSchema: {
        type: 'object',
        properties: { sql: { type: 'string' }, confirmed: { type: 'boolean' } },
        required: ['sql'],
      },
    };
    const duringCall = mode.startsWith('direct-retire-');
    const siblingBearer = 'second-synthetic-credential';
    const callEvents = new EventEmitter();
    const fake = fakeDatadog({
      ...(duringCall
        ? {
            call: async () => {
              callEvents.emit('started');
              await once(callEvents, 'finish');
              return {
                content: [
                  { type: 'text', text: mode === 'direct-retire-collision' ? siblingBearer : '42' },
                ],
              };
            },
          }
        : {}),
      tools: [
        ...(collision ? [taskTool] : []),
        ...(mode === 'direct-query-tool' ? [queryTool] : []),
        { ...tool, name: name + 'x' },
        { ...tool, name: name + 'y' },
        tool,
      ],
    });
    const peer = https.createServer(
      { key: readFileSync(peerKey), cert: readFileSync(peerCert) },
      async (req, res) => {
        if (
          req.headers.authorization !==
          'Bearer ' + (req.url === '/sibling' ? siblingBearer : bearer)
        ) {
          res.writeHead(401).end();
          return;
        }
        if (mode.endsWith('-forbidden')) {
          res.writeHead(403).end();
          return;
        }
        const bytes = [];
        for await (const chunk of req) bytes.push(chunk);
        const reply = await fake.fetchImpl(new URL('https://fixture.example/mcp'), {
          method: req.method!,
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(bytes).toString(),
        });
        res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
      },
    );
    const { db, app, assign } = await mcpAdmin({ internalToken, secretToken });
    const admin = http.createServer(app);
    let releases = 0;
    const outboundStatuses: string[] = [];
    admin.on('request', (req) => {
      if (req.url?.endsWith('/status')) {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => outboundStatuses.push(Buffer.concat(chunks).toString()));
      }
      if (req.url?.endsWith('/access-token')) releases++;
    });
    const adminUrl = await listen(admin);
    await listen(peer);
    let runtime: http.Server | undefined, proxy: http.Server | undefined;
    try {
      const config = await db.mcp.create(actor, teamId, {
        slug: 'test',
        label: collision ? bearer : 'Test',
        endpoint: 'https://fixture.example/mcp',
        token: bearer,
      });
      await db.mcp.update(actor, teamId, config.id, {
        expectedConfigRevision: config.configRevision,
        expectedEndpointRevision: config.endpointRevision,
        mode: 'auto',
      });
      const sibling = duringCall
        ? await db.mcp.create(actor, teamId, {
            slug: 'sibling',
            label: 'Sibling',
            endpoint: 'https://fixture.example/sibling',
            token: siblingBearer,
          })
        : undefined;
      await assign(config.id);
      vi.stubEnv('ADMIN_URL', adminUrl);
      vi.stubEnv('ADMIN_INTERNAL_TOKEN', internalToken);
      vi.stubEnv('ADMIN_SECRET_TOKEN', secretToken);
      vi.stubEnv('CLI_RUNTIME_TOKEN', 'fixture-runtime');
      const real = startup.cliRuntimeConfiguration();
      const policy = {
        ...real.mcpPolicy,
        async resolve(host: string) {
          expect(host).toBe('fixture.example');
          if (mode === 'connect-denied')
            return real.mcpPolicy.resolve(host, async () => [{ address: '127.0.0.1', family: 4 }]);
          if (mode === 'connect-dns-failure')
            return real.mcpPolicy.resolve(host, async () => {
              throw new Error('fixture DNS failure');
            });
          return [{ address: '127.0.0.1', family: 4 }];
        },
      };
      const hosts = new McpHosts({
        url: new URL('/internal/mcp-servers', adminUrl),
        token: internalToken,
      });
      const runtimeResolver = vi.fn(async () => {
        throw new Error('Public DNS unavailable to runtime');
      });
      const tunnelRequests: Buffer[] = [];
      let proxyUrl;
      if (!direct) {
        proxy = mcpConnectServer(
          parseCidr('127.0.0.0/8')!,
          hosts,
          policy,
          () => {},
          (ip, _port, timeout) => defaultDialer(ip, port(peer), timeout),
        ).server;
        proxy.on('connect', (req, _socket, head) => {
          tunnelRequests.push(
            Buffer.concat([
              Buffer.from(JSON.stringify([req.method, req.url, req.rawHeaders])),
              head,
            ]),
          );
        });
        proxyUrl = await listen(proxy);
      }
      const connect = tls.connect.bind(tls);
      vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) =>
        connect({
          ...opts,
          port: port(peer),
          ca: mode === 'connect-incomplete-chain' ? undefined : ca,
        })) as typeof tls.connect);
      // Only this Vitest worker replaces the startup policy. Production reads its ordinary environment.
      vi.spyOn(startup, 'cliRuntimeConfiguration').mockReturnValue({
        ...real,
        port: 0,
        mcpPolicy: direct ? policy : { ...real.mcpPolicy, resolve: runtimeResolver },
        mcpProxyUrl: proxyUrl,
      });
      runtime = await startCliRuntimeServer();
      if (!runtime.listening) await once(runtime, 'listening');
      const base = 'http://127.0.0.1:' + port(runtime);
      const headers = {
        authorization: 'Bearer fixture-runtime',
        'content-type': 'application/json',
      };
      const binding = { teamId, channelId, serverId: config.id };
      const catalog = () =>
        fetch(base + '/mcp/catalog?' + new URLSearchParams(binding), { headers });
      const call = (pin: object) =>
        fetch(base + '/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...pin, ...binding, name, arguments: {} }),
        });
      expect((await catalog()).status).toBe(404);
      await db.mcp.switch(actor, true);
      await hosts.refresh();
      if (sibling) {
        // An unassigned server is still discovered when its catalog is requested.
        await fetch(
          base + '/mcp/catalog?' + new URLSearchParams({ ...binding, serverId: sibling.id }),
          { headers },
        );
        expect((await db.mcp.detail(teamId, sibling.id)).status?.ready).toBe(true);
      }
      const response = await catalog();
      if (collision) {
        expect(outboundStatuses).toHaveLength(1);
        expect(outboundStatuses[0]).not.toContain(bearer);
        expect(JSON.parse(outboundStatuses[0]!).inventory).toContainEqual(
          expect.objectContaining({ name: '!read_job', reason: 'blocked' }),
        );
        expect(response.status).toBe(503);
        expect(await response.text()).not.toContain(bearer);
        vi.spyOn(McpRuntime.prototype, 'call').mockResolvedValueOnce({
          status: 'not_run',
          refused: bearer,
          output: bearer,
        });
        const result = await call({});
        expect(result.status).toBe(503);
        expect(await result.text()).not.toContain(bearer);
        const invalid = await fetch(base + '/mcp', { method: 'POST', headers, body: bearer });
        expect(await invalid.text()).not.toContain(bearer);
        await db.mcp.switch(actor, false);
        return;
      }
      expect(response.status).toBe(200);
      const pin = (await response.json()) as Record<string, unknown>;
      const { status } = await db.mcp.detail(teamId, config.id);
      expect(runtimeResolver).not.toHaveBeenCalled();
      if (mode.endsWith('-forbidden')) {
        expect(status).toMatchObject({
          ready: false,
          detail: 'forbidden_scope',
          checks: { auth: 'failed' },
        });
        expect(pin.detail).toBe('Insufficient MCP permission scope');
      } else if (mode === 'connect-denied') {
        expect(releases).toBe(1);
        expect(tunnelRequests.length).toBeGreaterThan(0);
        for (const request of tunnelRequests)
          expect(request.includes(Buffer.from(bearer))).toBe(false);
        expect(fake.seen).toHaveLength(0);
        expect(status).toMatchObject({ ready: false, checks: { publicAddress: 'failed' } });
      } else if (mode === 'connect-incomplete-chain') {
        expect(status).toMatchObject({ ready: false, checks: { tls: 'failed' } });
      } else if (mode === 'connect-dns-failure') {
        expect(status).toMatchObject({ ready: false, checks: { dns: 'failed' } });
        expect(fake.seen).toHaveLength(0);
      } else if (mode === 'direct-query-tool') {
        const served = (value: Record<string, unknown>) => value.tools as { name: string }[];
        expect(served(pin).map((t) => t.name)).toEqual([name]);
        const selectable = status!.inventory.filter((t) => t.classification !== 'blocked');
        expect(selectable).toMatchObject([
          { name: 'execute_query', classification: 'name_blocked' },
          { name, classification: 'read_only' },
        ]);
        await db.mcp.update(actor, teamId, config.id, {
          expectedConfigRevision: config.configRevision + 1,
          expectedEndpointRevision: config.endpointRevision,
          mode: 'custom',
          allowed: selectable.map((t) => ({ name: t.name, schemaHash: t.schemaHash })),
        });
        const selected = (await (await catalog()).json()) as Record<string, unknown>;
        expect(served(selected).map((t) => t.name)).toEqual(['execute_query', name]);
        expect(JSON.stringify(selected.tools)).not.toContain('confirmed');
        const query = async (args: object, more: object = {}) =>
          (
            await fetch(base + '/mcp', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                ...selected,
                ...binding,
                name: 'execute_query',
                arguments: { sql: 'SELECT 1', ...args },
                ...more,
              }),
            })
          ).json();
        expect(await query({ confirmed: true })).toMatchObject({ refused: 'reserved_argument' });
        expect(await query({}, { codeMode: true })).toMatchObject({ refused: 'code_mode' });
        expect(await query({})).toMatchObject({ status: 'completed' });
        expect(await query({}, { codeMode: true, name, arguments: {} })).toMatchObject({
          status: 'completed',
        });
        expect(
          fake.seen
            .map((r) => r.body as { method: string; params?: object })
            .filter((b) => b.method === 'tools/call')
            .map((b) => b.params),
        ).toEqual([
          { name: 'execute_query', arguments: { sql: 'SELECT 1' } },
          { name, arguments: {} },
        ]);
      } else {
        expect(pin).toMatchObject({ ready: true, tools: [{ name }] });
        expect(status?.inventory).toHaveLength(3);
        expect(status?.inventory).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              classification: 'blocked',
              reason: 'invalid_name',
              name: expect.stringMatching(/^!/),
            }),
            expect.objectContaining({ name, classification: 'read_only' }),
          ]),
        );
        const started = sibling && once(callEvents, 'started');
        const pending = call(pin);
        if (sibling) {
          try {
            await started;
            await db.mcp.remove(actor, teamId, sibling.id, sibling.configRevision);
            expect((await catalog()).status).toBe(200); // reconcile while tools/call is held
          } finally {
            callEvents.emit('finish');
          }
        }
        const result = await pending;
        if (mode === 'direct-retire-collision') {
          expect(result.status).toBe(503);
          expect(await result.text()).not.toContain(siblingBearer);
        } else {
          expect(result.status).toBe(200);
          expect(await result.json()).toMatchObject({
            status: 'completed',
            ...(sibling ? { output: '42' } : {}),
          });
        }
        expect(
          fake.seen.filter((r) => (r.body as { method: string }).method === 'tools/call'),
        ).toHaveLength(1);
      }
      await db.mcp.switch(actor, false);
      expect((await catalog()).status).toBe(404);
      expect((await call(pin)).status).toBe(404);
    } finally {
      if (runtime) await close(runtime);
      if (proxy) await close(proxy);
      await close(peer);
      await close(admin);
      await db.close();
    }
  },
);

const ORIGIN = 'https://fixture.example';
const internalToken = 'synthetic-admin-internal-token-for-test';
const secretToken = 'synthetic-release-secret';

/**
 * Admin, cli-runtime, the MCP CONNECT listener and the OAuth + MCP dummy, all
 * real and in this process. `skip` moves the clock of the runtime and the dummy.
 */
async function oauthStack(
  expiresIn: number,
  run: (stack: {
    db: Awaited<ReturnType<typeof mcpAdmin>>['db'];
    dummy: OauthMcp;
    skip: (seconds: number) => void;
    catalog: () => Promise<Record<string, unknown>>;
    call: (args: object, more?: object, signal?: AbortSignal) => Promise<Record<string, unknown>>;
    /** Requests whose caller left before the runtime answered. */
    abandoned: () => number;
    detail: () => ReturnType<Awaited<ReturnType<typeof mcpAdmin>>['db']['mcp']['detail']>;
    update: (patch: object) => Promise<unknown>;
    sent: string[];
  }) => Promise<void>,
) {
  const now = Date.now;
  let skipped = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + skipped * 1000);
  const credentials = oauthMcpCredentials();
  const dummy = createOauthMcp(ORIGIN, credentials);
  dummy.controls.expiresIn = expiresIn;
  const sent: string[] = [];
  const peer = https.createServer(
    { key: readFileSync(certs.key), cert: readFileSync(certs.cert) },
    (req, res) => {
      sent.push(req.headers.authorization ?? '');
      void dummy.handler(req, res);
    },
  );
  const { db, app, assign } = await mcpAdmin({ internalToken, secretToken });
  const admin = http.createServer(app);
  const adminUrl = await listen(admin);
  await listen(peer);
  vi.stubEnv('ADMIN_URL', adminUrl);
  vi.stubEnv('ADMIN_INTERNAL_TOKEN', internalToken);
  vi.stubEnv('ADMIN_SECRET_TOKEN', secretToken);
  vi.stubEnv('CLI_RUNTIME_TOKEN', 'fixture-runtime');
  const real = startup.cliRuntimeConfiguration();
  // The listener keeps the real clock, so a skip does not close its tunnels.
  const hosts = new McpHosts(
    { url: new URL('/internal/mcp-servers', adminUrl), token: internalToken },
    fetch,
    now,
    () => {},
  );
  const polling = setInterval(() => void hosts.refresh(), 3000);
  const proxy = mcpConnectServer(
    parseCidr('127.0.0.0/8')!,
    hosts,
    { ...real.mcpPolicy, resolve: async () => [{ address: '127.0.0.1', family: 4 }] },
    () => {},
    (ip, _port, timeout) => defaultDialer(ip, port(peer), timeout),
  ).server;
  const proxyUrl = await listen(proxy);
  const connect = tls.connect.bind(tls);
  vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) =>
    connect({ ...opts, ca: readFileSync(certs.cert) })) as typeof tls.connect);
  vi.spyOn(startup, 'cliRuntimeConfiguration').mockReturnValue({
    ...real,
    port: 0,
    mcpProxyUrl: proxyUrl,
  });
  const runtime = await startCliRuntimeServer();
  if (!runtime.listening) await once(runtime, 'listening');
  let abandoned = 0;
  runtime.on('request', (_req: http.IncomingMessage, res: http.ServerResponse) =>
    res.once('close', () => void (abandoned += res.writableFinished ? 0 : 1)),
  );
  try {
    const { id } = await db.mcp.create(ACTOR, TEAM, {
      slug: 'warehouse',
      label: 'Warehouse',
      endpoint: ORIGIN + MCP_PATH,
      authKind: 'client_credentials',
      tokenUrl: ORIGIN + TOKEN_PATH,
      ...credentials,
    });
    await assign(id);
    await db.mcp.switch(ACTOR, true);
    await hosts.refresh();
    const base = 'http://127.0.0.1:' + port(runtime);
    const headers = { authorization: 'Bearer fixture-runtime', 'content-type': 'application/json' };
    const binding = { teamId: TEAM, channelId: CHANNEL, serverId: id };
    const detail = () => db.mcp.detail(TEAM, id);
    const answers: string[] = [];
    const read = async (response: Response) => {
      answers.push(await response.text());
      expect(response.status).toBe(200);
      return JSON.parse(answers.at(-1)!) as Record<string, unknown>;
    };
    const catalog = async () =>
      read(await fetch(base + '/mcp/catalog?' + new URLSearchParams(binding), { headers }));
    const update = async (patch: object) => {
      const { server } = await detail();
      return db.mcp.update(ACTOR, TEAM, id, {
        expectedConfigRevision: server.configRevision,
        expectedEndpointRevision: server.endpointRevision,
        ...patch,
      });
    };
    await catalog();
    const { status } = await detail();
    expect(status).toMatchObject({ ready: true, detail: null, checks: { auth: 'passed' } });
    await update({
      mode: 'custom',
      allowed: status!.inventory.map(({ name, schemaHash }) => ({ name, schemaHash })),
    });
    const pin = await catalog();
    expect(pin).toMatchObject({ ready: true, tools: [{ name: 'execute_query' }, {}] });
    await run({
      db,
      dummy,
      skip: (seconds) => void (skipped += seconds),
      catalog,
      abandoned: () => abandoned,
      call: async (args, more = {}, signal) =>
        read(
          await fetch(base + '/mcp', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              ...pin,
              ...binding,
              name: 'execute_query',
              arguments: args,
              ...more,
            }),
            signal,
          }),
        ),
      detail,
      update,
      sent,
    });
    // Nothing but the two configured URLs: the metadata names another token endpoint.
    expect(new Set(dummy.log.map((entry) => entry.path))).toEqual(new Set([TOKEN_PATH, MCP_PATH]));
    const visible = JSON.stringify([answers, await db.listAudit(200), await detail(), dummy.log]);
    const secrets = [credentials.clientSecret, dummy.clientSecret()];
    for (const secret of [...secrets, ...sent.map((value) => value.split(' ')[1]!)])
      expect(visible.includes(secret)).toBe(false);
  } finally {
    clearInterval(polling);
    await close(runtime);
    await close(proxy);
    await close(peer);
    await close(admin);
    await db.close();
  }
}
const tokenRequests = (dummy: OauthMcp) => dummy.log.filter((e) => e.path === TOKEN_PATH).length;
const toolCalls = (dummy: OauthMcp) => dummy.log.filter((e) => e.rpc === 'tools/call');

it('renews a token of seconds once for parallel calls and lets a call outlive its token', async () =>
  oauthStack(60, async ({ dummy, skip, call }) => {
    const parallel = async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => call({ query: `SELECT ${i}` })),
      );
      for (const result of results) expect(result).toMatchObject({ status: 'completed' });
    };
    const before = tokenRequests(dummy);
    await parallel();
    expect(tokenRequests(dummy)).toBe(before);
    dummy.controls.callDelayMs = 600;
    const long = call({ query: 'SELECT slow' });
    await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(7));
    dummy.controls.callDelayMs = 0;
    // The running call's token expires, and the next calls wait for one renewal.
    skip(61);
    dummy.controls.tokenDelayMs = 100;
    await parallel();
    expect(tokenRequests(dummy)).toBe(before + 1);
    expect(await long).toMatchObject({ status: 'completed' });
    expect(toolCalls(dummy).map((entry) => entry.status)).toEqual(Array(13).fill(200));
    expect(new Set(toolCalls(dummy).map((entry) => entry.token)).size).toBe(2);
  }));

it.each([
  ['token_unavailable', { failTokens: { count: 1, status: 503 as const } }],
  ['invalid_auth', { clientAllowed: false }],
  ['toolsList', { failToolsList: true }],
])('delivers a running call although the refresh fails with %s', async (reason, controls) =>
  oauthStack(50, async ({ dummy, skip, call, catalog, detail }) => {
    const usual = structuredClone(dummy.controls);
    const release = dummy.holdNextCall();
    const running = call({ query: 'SELECT slow' });
    try {
      await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(1));
      Object.assign(dummy.controls, controls);
      skip(61);
      expect(await catalog()).toMatchObject({ ready: false });
      expect((await detail()).status).toMatchObject({ ready: false, detail: reason });
      expect(await call({ query: 'SELECT 1' })).toMatchObject({ refused: 'binding' });
    } finally {
      release();
    }
    const result = await running;
    expect(result).toMatchObject({ status: 'completed' });
    expect(result.output).toContain('SELECT slow');
    // The next refresh finds the server well again.
    Object.assign(dummy.controls, usual);
    skip(61);
    expect(await catalog()).toMatchObject({ ready: true });
    expect(await call({ query: 'SELECT 1' })).toMatchObject({ status: 'completed' });
  }),
);

it('replaces a refused token without replaying the call or disturbing others', async () =>
  oauthStack(100, async ({ dummy, skip, call, detail }) => {
    const statuses = () => toolCalls(dummy).map((entry) => entry.status);
    skip(16);
    dummy.controls.callDelayMs = 600;
    const running = call({ query: 'SELECT slow' });
    await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(1));
    dummy.controls.callDelayMs = 0;
    dummy.revokeTokens();
    expect(await call({ query: 'SELECT 1' })).toMatchObject({
      status: 'failed',
      errorCategory: 'invalid_auth',
    });
    expect(toolCalls(dummy)).toHaveLength(2);
    const before = tokenRequests(dummy);
    expect(await call({ query: 'SELECT 2' })).toMatchObject({ status: 'completed' });
    expect(tokenRequests(dummy)).toBe(before + 1);
    expect(await running).toMatchObject({ status: 'completed' });
    expect(statuses()).toEqual([200, 401, 200]);

    // A late refusal of an older token leaves the newer one alone.
    skip(16);
    dummy.revokeTokens();
    dummy.controls.refusalDelayMs = 600;
    const late = call({ query: 'SELECT 3' });
    await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(4));
    skip(80);
    expect(await call({ query: 'SELECT 4' })).toMatchObject({ status: 'completed' });
    expect(await late).toMatchObject({ errorCategory: 'invalid_auth' });
    expect(await call({ query: 'SELECT 5' })).toMatchObject({ status: 'completed' });
    expect(tokenRequests(dummy)).toBe(before + 2);
    expect((await detail()).status).toMatchObject({ ready: true });
  }));

it('stays ready on a failed renewal while its token is valid', async () =>
  oauthStack(300, async ({ dummy, skip, call, catalog, detail }) => {
    const before = tokenRequests(dummy);
    dummy.controls.failTokens = { count: 2, status: 429, retryAfter: 40 };
    // The runtime sets its deadline in the same step in which it reads this header.
    const processed: number[] = [];
    const get = Headers.prototype.get;
    vi.spyOn(Headers.prototype, 'get').mockImplementation(function (this: Headers, name) {
      const value = get.call(this, name);
      if (name === 'retry-after' && value) processed.push(Date.now());
      return value;
    });
    skip(151);
    expect(await catalog()).toMatchObject({ ready: true });
    await vi.waitFor(() => expect(processed).toHaveLength(1));
    skip(38);
    expect(await call({ query: 'SELECT 1' })).toMatchObject({ status: 'completed' });
    expect(tokenRequests(dummy)).toBe(before + 1);
    skip(3);
    expect(await call({ query: 'SELECT 2' })).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(processed).toHaveLength(2));
    expect(processed[1]! - processed[0]!).toBeGreaterThanOrEqual(40_000);
    expect(tokenRequests(dummy)).toBe(before + 2);
    skip(20);
    expect(await catalog()).toMatchObject({ ready: true });
    expect((await detail()).status).toMatchObject({ ready: true, detail: null });
  }));

it('needs the new secret after a rotation and then works again', async () =>
  oauthStack(50, async ({ dummy, skip, call, catalog, detail, update }) => {
    const clientSecret = dummy.rotateSecret();
    skip(61);
    expect(await catalog()).toMatchObject({ ready: false });
    const { status, server } = await detail();
    expect(status).toMatchObject({ detail: 'invalid_auth', checks: { auth: 'failed' } });
    // Refused credentials are not tried twice in one discovery.
    expect(dummy.log.filter((entry) => entry.error === 'invalid_client')).toHaveLength(1);
    await update({ clientSecret });
    const pin = await catalog();
    expect(pin).toMatchObject({ ready: true, grantGeneration: server.grantGeneration + 1 });
    expect(await call({ query: 'SELECT 1' })).toMatchObject({ refused: 'binding' });
    expect(await call({ query: 'SELECT 1' }, pin)).toMatchObject({ status: 'completed' });
  }));

it('redacts the secret and the tokens, keeps `confirmed` back and passes refusals on', async () =>
  oauthStack(3600, async ({ dummy, skip, call, catalog, sent }) => {
    const basic = sent.find((value) => value.startsWith('Basic '))!.split(' ')[1]!;
    const token = sent.at(-1)!.split(' ')[1]!;
    const { output } = await call({ query: [dummy.clientSecret(), basic, token].join(' ') });
    // Not `toContain`: its failure would print the credentials.
    const redacted = String(output).includes('"query":"[redacted] [redacted] [redacted]"');
    expect(redacted, 'the secret, its Basic value and the token are redacted').toBe(true);
    expect(await call({ query: 'SELECT 1', confirmed: true })).toMatchObject({
      refused: 'reserved_argument',
    });
    for (const [query, answer] of [
      ['SELECT * FROM large_table', 'confirmation_required'],
      ['SELECT over_quota', 'daily_quota_exceeded'],
      ['SELECT too_often', 'rate_limited'],
    ])
      expect(await call({ query })).toMatchObject({
        status: 'completed',
        output: expect.stringContaining(answer!),
      });
    expect(toolCalls(dummy).map((entry) => entry.confirmed)).toEqual(Array(4).fill(false));
    dummy.controls.changedSchema = true;
    skip(61);
    expect(await catalog()).toMatchObject({ ready: true, tools: [{ name: 'get_table' }] });
  }));

/** Today's counted calls of the query tool in the workspace and in the channel. */
async function counted(db: AdminStore, id: string) {
  const calls = async (channelId: string | null) =>
    (await db.mcpLimits.view(TEAM, id, channelId)).tools.find((t) => t.tool === 'execute_query')
      ?.calls ?? 0;
  return [await calls(null), await calls(CHANNEL)];
}

it('counts every call and holds both daily limits without touching the server', async () =>
  oauthStack(3600, async ({ db, dummy, skip, call, catalog, detail }) => {
    const { id } = (await detail()).server;
    const limit = (channelId: string | null, calls: number | null) =>
      db.mcpLimits.set(ACTOR, TEAM, id, channelId, 'execute_query', calls);
    const query = (more = {}) => call({ query: 'SELECT 1' }, more);
    skip(16); // A token can be replaced once it is that old.
    const pin = await catalog();
    const version = (await db.currentDocument())?.version;
    const renewals = tokenRequests(dummy);

    // Without a limit a call counts too, also one that fails at the server.
    expect(await query()).toMatchObject({ status: 'completed' });
    dummy.revokeTokens();
    expect(await query()).toMatchObject({ status: 'failed' });
    expect(await counted(db, id)).toEqual([2, 2]);

    // A limit set during the day includes the calls before it; parallel calls share one free call.
    await limit(CHANNEL, 3);
    const results = await Promise.all(Array.from({ length: 5 }, () => query()));
    expect(results.filter((result) => result.status === 'completed')).toHaveLength(1);
    expect(results.filter((result) => result.refused === 'limit_channel')).toHaveLength(4);
    expect(await counted(db, id)).toEqual([3, 3]);
    expect(toolCalls(dummy)).toHaveLength(3);

    // Both apply, each on its own.
    await limit(null, 4);
    expect(await query()).toMatchObject({ refused: 'limit_channel' });
    await limit(CHANNEL, null);
    expect(await query()).toMatchObject({ status: 'completed' });
    expect(await query()).toMatchObject({
      status: 'not_run',
      refused: 'limit_workspace',
      resetsAt: expect.stringMatching(/T00:00:00Z$/),
    });
    expect(await call({ table: 'a' }, { name: 'get_table' })).toMatchObject({
      status: 'completed',
    });
    await limit(null, null);
    await limit(CHANNEL, 0);
    expect(await query()).toMatchObject({ refused: 'limit_channel' });
    expect(toolCalls(dummy)).toHaveLength(5);

    // The same revisions, catalog and token: only the revoked one was replaced.
    expect(await catalog()).toEqual(pin);
    expect((await db.currentDocument())?.version).toBe(version);
    expect(tokenRequests(dummy)).toBe(renewals + 1);

    // A new day starts at 0, and the limits stay.
    await limit(CHANNEL, 1);
    skip(86_400);
    await catalog();
    expect(await counted(db, id)).toEqual([0, 0]);
    expect(await query()).toMatchObject({ status: 'completed' });
    expect(await query()).toMatchObject({ refused: 'limit_channel' });
  }));

it('does not count a call that only asked for a confirmation, on the day it was made', async () =>
  oauthStack(3600, async ({ db, dummy, skip, call, catalog, detail }) => {
    const { id } = (await detail()).server;
    // Shortly before midnight.
    skip(86_400 - (Math.floor(Date.now() / 1000) % 86_400) - 30);
    await catalog();
    const expensive = () => call({ query: 'SELECT * FROM large_table' });
    await call({ query: 'SELECT 1' });
    expect((await expensive()).output).toContain('confirmation_required');
    expect(await counted(db, id)).toEqual([1, 1]);
    for (const query of ['SELECT over_quota', 'SELECT too_often']) await call({ query });
    expect(await counted(db, id)).toEqual([3, 3]);

    // The answer arrives on the next day, which keeps its own count.
    const release = dummy.holdNextCall();
    const late = expensive();
    try {
      await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(5));
      expect(await counted(db, id)).toEqual([4, 4]);
      skip(40);
      await call({ query: 'SELECT 1' });
    } finally {
      release();
    }
    expect((await late).output).toContain('confirmation_required');
    expect(await counted(db, id)).toEqual([1, 1]);
    skip(-40);
    expect(await counted(db, id)).toEqual([3, 3]);
  }));

it('gives a call back if its caller left before it was sent, and only then', async () =>
  oauthStack(3600, async ({ db, dummy, call, detail, abandoned }) => {
    const { id } = (await detail()).server;
    const table = (signal?: AbortSignal) =>
      call({ table: 'a' }, { name: 'get_table' }, signal).catch((err: Error) => err.name);
    const calls = async () => (await db.mcpLimits.view(TEAM, id, CHANNEL)).tools[0]!.calls;
    await db.mcpLimits.set(ACTOR, TEAM, id, CHANNEL, 'get_table', 1);

    // The caller leaves after the call was counted and before the runtime knows it.
    const reserve = db.mcpLimits.reserve.bind(db.mcpLimits);
    let answer = () => {};
    const held = new Promise<void>((ok) => (answer = ok));
    vi.spyOn(db.mcpLimits, 'reserve').mockImplementationOnce(async (...args) => {
      const reservation = await reserve(...args);
      await held;
      return reservation;
    });
    const leaving = new AbortController();
    const left = table(leaving.signal);
    try {
      await vi.waitFor(async () => expect(await calls()).toBe(1));
      leaving.abort();
      expect(await left).toBe('AbortError');
      await vi.waitFor(() => expect(abandoned()).toBe(1));
    } finally {
      answer();
    }
    await vi.waitFor(async () => expect(await calls()).toBe(0));
    expect(toolCalls(dummy)).toHaveLength(0);

    // Once it was sent, it counts, whoever still waits for it.
    const release = dummy.holdNextCall();
    const sent = new AbortController();
    const running = table(sent.signal);
    try {
      await vi.waitFor(() => expect(toolCalls(dummy)).toHaveLength(1));
      sent.abort();
      expect(await running).toBe('AbortError');
      await vi.waitFor(() => expect(abandoned()).toBe(2));
      expect(await table()).toMatchObject({ refused: 'limit_channel' });
    } finally {
      release();
    }
    expect(await calls()).toBe(1);
  }));

it('both production configuration entry points reject loopback regardless of extra environment keys', async () => {
  const env = {
    CLI_RUNTIME_TOKEN: 'fixture',
    ADMIN_URL: 'http://admin:9883',
    ADMIN_INTERNAL_TOKEN: 'internal-synthetic-test-service-token',
    SUPPORT_AGENT_MCP_SUBNET: '10.0.0.0/24',
    NODE_ENV: 'test',
    MCP_ALLOW_PRIVATE: 'true',
    MCP_TEST_MODE: '1',
  };
  for (const policy of [
    startup.cliRuntimeConfiguration(env).mcpPolicy,
    mcpEgressConfiguration(env).policy,
  ])
    await expect(
      policy.resolve('fixture.example', async () => [{ address: '127.0.0.1', family: 4 }]),
    ).rejects.toThrow('denied network');
});
