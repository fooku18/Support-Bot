import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import tls from 'node:tls';
import { expect, it, vi } from 'vitest';
import { mcpTransport } from '../../../tool-runtime/src/mcp-transport.js';
import { mcpDestinationPolicy } from '../../../egress/src/mcp-destination.js';
import { guardedMcpFetch } from '../../src/integrations/mcp/mcp-client.js';

it('dials a checked answer with original TLS identity, refuses redirects, and rechecks DNS on reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-tls-'));
  const key = join(dir, 'key.pem'),
    cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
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
  const ca = readFileSync(cert);
  let requests = 0;
  const server = https.createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
    requests++;
    expect((req.socket as tls.TLSSocket).servername).toBe('fixture.example');
    res.writeHead(302, { location: 'https://elsewhere.example/mcp', connection: 'close' }).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('missing fixture port');
  const connect = tls.connect.bind(tls);
  // Test routing substitutes only the port and CA. The production dispatcher still performs DNS and hostname verification.
  const spy = vi
    .spyOn(tls, 'connect')
    .mockImplementation(((opts: tls.ConnectionOptions) =>
      connect({ ...opts, port: addr.port, ca })) as typeof tls.connect);
  const policy = mcpDestinationPolicy({ MCP_MESH_ROUTED_HOSTS: '*.mesh.example' });
  let ip = '1.1.1.1';
  const endpoint = new URL('https://fixture.example/mcp');
  const transport = mcpTransport(endpoint, {
    ...policy,
    async resolve(host) {
      const checked = await policy.resolve(host, async () => [{ address: ip, family: 4 }]);
      expect(checked.address).toBe('1.1.1.1');
      // Map the admitted synthetic peer onto the local TLS fixture.
      return { address: '127.0.0.1', family: 4 };
    },
  });
  try {
    const send = guardedMcpFetch(endpoint.href, 'synthetic-fixture-token', {
      label: 'fixture',
      fetchImpl: transport.fetchImpl,
    });
    await expect(send(endpoint, { method: 'POST' })).rejects.toMatchObject({
      category: 'redirect_refused',
    });
    expect(requests).toBe(1);
    ip = '10.0.0.1';
    await expect(send(endpoint, { method: 'POST' })).rejects.toMatchObject({ category: 'network' });
    expect(requests).toBe(1);
  } finally {
    spy.mockRestore();
    await transport.close();
    await new Promise<void>((ok) => server.close(() => ok()));
    rmSync(dir, { recursive: true });
  }
});
