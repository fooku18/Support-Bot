import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { it, expect, vi } from 'vitest';
import { mcpConnectServer } from '../src/mcp-connect.js';
import { mcpDestinationPolicy } from '../src/mcp-destination.js';
import { McpHosts } from '../src/mcp-hosts.js';
import { mcpEgressConfiguration } from '../src/mcp-egress.js';
import { parseCidr } from '../src/net.js';

const env = {
  ADMIN_URL: 'http://admin:9883',
  ADMIN_INTERNAL_TOKEN: 'synthetic-admin-token-for-testing-only',
  SUPPORT_AGENT_MCP_SUBNET: '10.10.0.0/24',
};
it.each([
  { ADMIN_URL: '' },
  { ADMIN_URL: 'http://user:pass@example.com' },
  { ADMIN_URL: 'foo:' },
  { ADMIN_INTERNAL_TOKEN: '' },
  { ADMIN_INTERNAL_TOKEN: 'short' },
  { SUPPORT_AGENT_MCP_SUBNET: '0.0.0.0/0' },
])('refuses invalid listener configuration: %j', (patch) => {
  expect(() => mcpEgressConfiguration({ ...env, ...patch })).toThrow();
});

it('admits only current public hosts and expires the last successful list during admin outages', async () => {
  const serverId = 'a'.repeat(24);
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  let now = 100;
  let enabled = false;
  let listed = 'public.example';
  let fail = false;
  const hosts = new McpHosts(
    mcpEgressConfiguration(env).admin,
    async () => {
      if (fail) return new Response(null, { status: 503 });
      return Response.json({
        enabled,
        servers: [
          { id: 'b'.repeat(24), endpoint: 'https://' + listed + '/second' },
          { id: serverId, endpoint: 'https://' + listed + '/mcp' },
        ],
      });
    },
    () => now,
  );
  const policy = mcpDestinationPolicy({ MCP_DENY_CIDRS: '8.8.8.8' });
  let ip = '1.1.1.1';
  const upstream = net.createServer();
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as net.AddressInfo).port;
  const dial = vi.fn(async (address: string) => {
    expect(address).toBe('1.1.1.1');
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    return socket;
  });
  const denied: string[] = [];
  const { server } = mcpConnectServer(
    parseCidr('127.0.0.0/8')!,
    hosts,
    {
      ...policy,
      resolve: (host) => policy.resolve(host, async () => [{ address: ip, family: 4 }]),
    },
    (msg) => denied.push(msg),
    dial,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connect = (path: string) =>
    new Promise<string>((ok, fail) => {
      const req = http.request({
        host: '127.0.0.1',
        port: (server.address() as net.AddressInfo).port,
        method: 'CONNECT',
        headers: { 'x-fixture': 'secret-header-value' },
        path,
      });
      req.once('error', fail);
      req.once('connect', (res, sock) => {
        sock.destroy();
        ok(res.statusCode + ' ' + res.statusMessage);
      });
      req.end();
    });
  try {
    await hosts.refresh();
    expect(await connect('public.example:443')).toContain('not listed');
    enabled = true;
    await hosts.refresh();
    expect(await connect('public.example:443')).toMatch(/^200/);
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      {
        event: 'mcp-connect',
        decision: 'admitted',
        host: 'public.example',
        port: 443,
        serverIds: [serverId, 'b'.repeat(24)],
      },
    ]);
    expect(await connect('other.example:443')).toContain('not listed');
    expect(await connect('public.example:80')).toContain('443 required');
    for (ip of ['10.0.0.1', '8.8.8.8'])
      expect(await connect('public.example:443')).toContain('denied network');
    ip = '1.1.1.1';
    listed = 'next.example';
    await hosts.refresh();
    expect(await connect('public.example:443')).toContain('not listed');
    fail = true;
    await hosts.refresh();
    expect(await connect('next.example:443')).toMatch(/^200/);
    now += 10_000;
    expect(await connect('next.example:443')).toContain('list unavailable');
    expect(denied).toContain('Admin host list unavailable');
    expect(dial).toHaveBeenCalledTimes(2);
  } finally {
    logs.mockRestore();
    server.close();
    upstream.close();
  }
});

it('limits connections by normalized destination and releases capacity on close', async () => {
  const upstream = net.createServer();
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const policy = mcpDestinationPolicy({});
  const { server } = mcpConnectServer(
    parseCidr('127.0.0.0/8')!,
    { require: () => {} },
    {
      ...policy,
      resolve: (host) => policy.resolve(host, async () => [{ address: '1.1.1.1', family: 4 }]),
    },
    () => {},
    async () => {
      const socket = net.connect((upstream.address() as net.AddressInfo).port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clients: net.Socket[] = [];
  const proxySockets: net.Socket[] = [];
  server.on('connection', (socket) => proxySockets.push(socket));
  const connect = (hostname: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: (server.address() as net.AddressInfo).port,
        method: 'CONNECT',
        path: hostname + ':443',
      });
      req.once('error', reject);
      req.once('connect', (res, socket) => {
        clients.push(socket);
        resolve(res.statusCode);
      });
      req.end();
    });
  try {
    expect(await connect('one.example')).toBe(200);
    expect(await Promise.all(Array.from({ length: 15 }, () => connect('one.example')))).toEqual(
      Array(15).fill(200),
    );
    expect(await connect('ONE.example.')).toBe(503);
    expect(await connect('other.example')).toBe(200);
    const closed = once(proxySockets[0]!, 'close');
    clients[0]!.destroy();
    await closed;
    expect(await connect('one.example')).toBe(200);
  } finally {
    clients.forEach((socket) => socket.destroy());
    server.close();
    upstream.close();
  }
});
