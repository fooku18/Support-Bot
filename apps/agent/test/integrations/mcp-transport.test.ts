import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { once } from 'node:events';
import { mcpConnectServer } from '../../../egress/src/mcp-connect.js';
import { defaultDialer } from '../../../egress/src/proxy.js';
import { parseCidr } from '../../../egress/src/net.js';
import tls from 'node:tls';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mcpTransport } from '../../../tool-runtime/src/mcp-transport.js';
import { mcpDestinationPolicy } from '../../../egress/src/mcp-destination.js';
import { guardedMcpFetch } from '../../src/integrations/mcp/mcp-client.js';

let dir: string, key: string, cert: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-tls-'));
  key = join(dir, 'key.pem');
  cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=fixture.example',
      '-addext',
      'subjectAltName=DNS:fixture.example',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true });
});

it.each(['direct', 'proxy', 'untrusted-proxy'])(
  '%s transport verifies the original TLS identity, refuses redirects and rechecks DNS on reconnect',
  async (mode) => {
    const ca = readFileSync(cert);
    let requests = 0;
    let reply: number | 'reset' = 302;
    const posted: string[] = [];
    const server = https.createServer({ key: readFileSync(key), cert: ca }, async (req, res) => {
      requests++;
      expect(req.headers.authorization).toBe('Bearer synthetic-fixture-token');
      expect((req.socket as tls.TLSSocket).servername).toBe('fixture.example');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      posted.push(Buffer.concat(chunks).toString());
      if (reply === 'reset') {
        req.socket.destroy();
        return;
      }
      res
        .writeHead(reply, { location: 'https://elsewhere.example/mcp', connection: 'close' })
        .end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing fixture port');
    const connect = tls.connect.bind(tls);
    // Test routing substitutes only the port and CA. The production dispatcher still performs DNS and hostname verification.
    const spy = vi.spyOn(tls, 'connect').mockImplementation(((opts: tls.ConnectionOptions) =>
      connect({
        ...opts,
        port: addr.port,
        ca: mode === 'untrusted-proxy' ? undefined : ca,
      })) as typeof tls.connect);
    const policy = mcpDestinationPolicy({ MCP_MESH_ROUTED_HOSTS: '*.mesh.example' });
    let ip = '1.1.1.1';
    const endpoint = new URL('https://fixture.example/mcp');
    const fixturePolicy = {
      ...policy,
      async resolve(host: string) {
        const checked = await policy.resolve(host, async () => [{ address: ip, family: 4 }]);
        expect(checked[0]?.address).toBe('1.1.1.1');
        // Map the admitted synthetic peer onto the local TLS fixture.
        return [
          { address: '127.0.0.2', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ];
      },
    };
    const proxy = mcpConnectServer(
      parseCidr('127.0.0.0/8')!,
      {
        require: (host) => {
          expect(host).toBe(endpoint.hostname);
        },
      },
      fixturePolicy,
      () => {},
      (address, _port, timeout) => defaultDialer(address, addr.port, timeout),
    );
    let proxyUrl;
    if (mode !== 'direct') {
      proxy.server.on('connect', (req) => expect(req.headers.authorization).toBeUndefined());
      proxy.server.listen(0, '127.0.0.1');
      await once(proxy.server, 'listening');
      const address = proxy.server.address();
      if (!address || typeof address === 'string') throw Error('missing proxy port');
      proxyUrl = `http://127.0.0.1:${address.port}`;
    }
    const transport = mcpTransport(endpoint, fixturePolicy, proxyUrl);
    try {
      if (mode === 'untrusted-proxy') {
        vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
        await expect(transport.fetchImpl(endpoint, { method: 'POST' })).rejects.toMatchObject({
          cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
        });
        expect(requests).toBe(0);
        return;
      }
      const send = guardedMcpFetch(endpoint.href, 'synthetic-fixture-token', {
        label: 'fixture',
        fetchImpl: transport.fetchImpl,
      });
      await expect(send(endpoint, { method: 'POST' })).rejects.toMatchObject({
        category: 'redirect_refused',
      });
      expect(requests).toBe(1);
      for (const outcome of [421, 503, 'reset'] as const) {
        reply = outcome;
        const before = requests;
        const body = JSON.stringify({ method: 'tools/call', id: before });
        const result = transport.fetchImpl(endpoint, {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-fixture-token' },
          body,
        });
        if (outcome === 'reset') await expect(result).rejects.toThrow();
        else {
          const response = await result;
          expect(response.status).toBe(outcome);
          await response.text();
        }
        expect(requests).toBe(before + 1);
        expect(posted.at(-1)).toBe(body);
      }
      ip = '10.0.0.1';
      await expect(send(endpoint, { method: 'POST' })).rejects.toMatchObject({
        category: 'network',
      });
      expect(requests).toBe(4);
    } finally {
      vi.unstubAllEnvs();
      spy.mockRestore();
      await transport.close();
      if (proxy.server.listening) await new Promise<void>((ok) => proxy.server.close(() => ok()));
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  },
);

it('reports a denied network through the dedicated CONNECT listener without dialing or falling back', async () => {
  const policy = mcpDestinationPolicy({ MCP_DENY_CIDRS: '8.8.8.8' });
  const dial = vi.fn();
  const { server } = mcpConnectServer(
    parseCidr('127.0.0.0/8')!,
    { require: () => {} },
    {
      ...policy,
      resolve: (host) => policy.resolve(host, async () => [{ address: '8.8.8.8', family: 4 }]),
    },
    () => {},
    dial,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('missing fixture port');
  const url = new URL('https://fixture.example/mcp');
  const transport = mcpTransport(url, policy, `http://127.0.0.1:${address.port}`);
  try {
    await expect(transport.fetchImpl(url, { method: 'POST' })).rejects.toMatchObject({
      cause: { message: 'Endpoint resolves to a denied network' },
    });
    expect(dial).not.toHaveBeenCalled();
  } finally {
    await transport.close();
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});
