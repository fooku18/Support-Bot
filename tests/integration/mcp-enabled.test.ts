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
import { createApp } from '../../apps/admin/src/app.js';
import { AdminStore } from '../../apps/admin/src/store.js';
import { SlackApi } from '../../apps/admin/src/slack.js';
import { fakeDatadog } from '../../apps/agent/test/integrations/helpers/datadog-mcp.js';
import { mcpConnectServer } from '../../apps/egress/src/mcp-connect.js';
import { McpHosts } from '../../apps/egress/src/mcp-hosts.js';
import { parseCidr } from '../../apps/egress/src/net.js';
import { defaultDialer } from '../../apps/egress/src/proxy.js';
import { mcpEgressConfiguration } from '../../apps/egress/src/mcp-egress.js';
import * as startup from '../../apps/tool-runtime/src/startup-config.js';
import { McpRuntime } from '../../apps/tool-runtime/src/mcp-runtime.js';
import { startCliRuntimeServer } from '../../apps/tool-runtime/src/main.js';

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
    const teamId = 'T1',
      channelId = 'C1',
      actor = 'fixture',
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
    const db = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 7));
    const app = createApp({
      store: db,
      slack: new SlackApi({ apiUrl: 'http://unused.invalid' }),
      log: () => {},
      config: {
        publicUrl: 'https://admin.example',
        uiLoginRequired: true,
        passwordLogin: true,
        oidc: null,
        internalToken,
        adapterToken: 'a'.repeat(32),
        secretToken,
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
      await db.saveInstallation(actor, {
        teamId,
        teamName: 'Team',
        botId: 'B1',
        botUserId: 'U1',
        scopes: '',
        botToken: 'fixture',
      });
      await db.setChannel(actor, {
        teamId,
        channelId,
        name: 'test',
        enabled: true,
        isPrivate: false,
        botMember: true,
      });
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
      await db.mcp.assign(
        actor,
        teamId,
        channelId,
        [config.id],
        (await db.mcp.assignmentView(teamId, channelId)).fingerprint,
      );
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
