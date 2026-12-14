import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { mcpConnectServer, type McpRefusalTarget } from '../src/mcp-connect.js';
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
      { event: 'mcp-hosts-loaded', enabled: false, hosts: [] },
      { event: 'mcp-hosts-loaded', enabled: true, hosts: ['public.example'] },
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

describe('Kubernetes mode', () => {
  const k8s = {
    ADMIN_URL: 'http://admin-app:9883',
    ADMIN_INTERNAL_TOKEN: 'synthetic-admin-token-for-testing-only',
    MCP_EGRESS_MODE: 'kubernetes',
  };

  it('needs no subnet or interface; the destination restrictions stay', () => {
    const config = mcpEgressConfiguration({
      ...k8s,
      MCP_DENY_CIDRS: '203.0.113.0/24',
      MCP_MESH_ROUTED_HOSTS: '*.mesh.example',
    });
    expect(config.clients).toEqual({ mode: 'kubernetes' });
    expect(config.admin.url.href).toBe('http://admin-app:9883/internal/mcp-servers');
    expect(() => config.policy.checkHost('api.mesh.example')).toThrow(
      'Endpoint routed by the cluster mesh',
    );
    expect(mcpEgressConfiguration(env).clients).toEqual({
      mode: 'compose',
      subnet: parseCidr('10.10.0.0/24'),
    });
    expect(mcpEgressConfiguration({ ...env, MCP_EGRESS_MODE: ' compose ' }).clients.mode).toBe(
      'compose',
    );
  });

  it.each([
    [{ SUPPORT_AGENT_MCP_SUBNET: '10.10.0.0/24' }, 'SUPPORT_AGENT_MCP_SUBNET is a Compose setting'],
    [{ MCP_EGRESS_MODE: 'k8s' }, 'MCP_EGRESS_MODE must be compose, kubernetes or unset'],
    [{ ADMIN_INTERNAL_TOKEN: '' }, 'ADMIN_INTERNAL_TOKEN is missing or invalid'],
    [{ ADMIN_INTERNAL_TOKEN: '<operator: admin token>' }, 'ADMIN_INTERNAL_TOKEN is missing'],
    [{ ADMIN_URL: 'http://admin-app:9883/internal' }, 'ADMIN_URL must be an HTTP(S) origin'],
    [{ MCP_DENY_CIDRS: '10.0.0.0/8,,' }, 'MCP_DENY_CIDRS: invalid entry at position 2'],
    [
      { MCP_MESH_ROUTED_HOSTS: 'ok.example,bad host' },
      'MCP_MESH_ROUTED_HOSTS: invalid entry at position 2',
    ],
  ])('refuses startup: %j', (patch, message) => {
    expect(() => mcpEgressConfiguration({ ...k8s, ...patch })).toThrow(message);
  });

  it('admits any client address only without a subnet', async () => {
    const policy = mcpDestinationPolicy({});
    const servers = [parseCidr('10.10.0.0/24')!, null].map(
      (subnet) =>
        mcpConnectServer(
          subnet,
          { require: () => {} },
          { ...policy, resolve: async () => [{ address: '1.1.1.1', family: 4 }] },
          () => {},
          async () => {
            throw new Error('unreachable fixture');
          },
        ).server,
    );
    const answers: string[] = [];
    try {
      for (const server of servers) {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        answers.push(
          await new Promise<string>((ok, fail) => {
            const req = http.request({
              host: '127.0.0.1',
              port: (server.address() as net.AddressInfo).port,
              method: 'CONNECT',
              path: 'public.example:443',
            });
            req.once('error', fail);
            req.once('connect', (res, sock) => {
              sock.destroy();
              ok(String(res.statusMessage));
            });
            req.end();
          }),
        );
      }
    } finally {
      servers.forEach((server) => server.close());
    }
    // The Compose listener refuses a client outside its subnet; the Kubernetes
    // listener gets past the client check to the destination (whose dial fails here).
    expect(answers).toEqual(['Private MCP clients only', 'Destination connection failed']);
  });

  it('follows the admin list: refresh admits, removal and expiry revoke open tunnels', async () => {
    const serverId = 'c'.repeat(24);
    let now = 1_000;
    let enabled = true;
    let listed: string[] = ['mcp.example'];
    let fail = false;
    const hostLines: Record<string, unknown>[] = [];
    const hosts = new McpHosts(
      mcpEgressConfiguration(k8s).admin,
      async (url, init) => {
        expect(String(url)).toBe('http://admin-app:9883/internal/mcp-servers');
        expect(new Headers(init?.headers).get('authorization')).toBe(
          'Bearer synthetic-admin-token-for-testing-only',
        );
        if (fail) throw new Error('connect ECONNREFUSED');
        return Response.json({
          enabled,
          servers: listed.map((host) => ({
            id: serverId,
            endpoint: `https://${host}/mcp?tenant=synthetic`,
          })),
        });
      },
      () => now,
      (line) => hostLines.push(line),
    );
    const policy = mcpDestinationPolicy({
      MCP_DENY_CIDRS: '203.0.113.0/24',
      MCP_MESH_ROUTED_HOSTS: 'mesh.example',
    });
    let ip = '1.1.1.1';
    const upstream = net.createServer((socket) => socket.pipe(socket));
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const dialed: string[] = [];
    const refusals: [string, McpRefusalTarget][] = [];
    const admitted = vi.spyOn(console, 'log').mockImplementation(() => {});
    const proxy = mcpConnectServer(
      null,
      hosts,
      {
        ...policy,
        resolve: (host) => policy.resolve(host, async () => [{ address: ip, family: 4 }]),
      },
      (reason, target) => refusals.push([reason, target ?? {}]),
      async (address) => {
        dialed.push(address);
        const socket = net.connect((upstream.address() as net.AddressInfo).port, '127.0.0.1');
        await once(socket, 'connect');
        return socket;
      },
    );
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const open = (target: string) =>
      new Promise<{ status: string; socket: net.Socket }>((ok, failed) => {
        const req = http.request({
          host: '127.0.0.1',
          port: (proxy.server.address() as net.AddressInfo).port,
          method: 'CONNECT',
          path: target,
          headers: { 'proxy-authorization': 'Basic c3ludGhldGljOnNlY3JldA==' },
        });
        req.once('error', failed);
        req.once('connect', (res, socket) =>
          ok({ status: `${res.statusCode} ${res.statusMessage}`, socket }),
        );
        req.end();
      });
    const refresh = async () => {
      await hosts.refresh();
      proxy.revoke();
    };
    try {
      // Before the first successful poll nothing is admitted.
      expect((await open('mcp.example:443')).status).toBe('403 Admin host list unavailable');
      await refresh();
      const first = await open('mcp.example:443');
      expect(first.status).toBe('200 Connection Established');
      first.socket.write('ping');
      const [echo] = await once(first.socket, 'data');
      expect(String(echo)).toBe('ping');
      expect(dialed).toEqual(['1.1.1.1']);
      expect((await open('other.example:443')).status).toBe('403 Endpoint host is not listed');
      expect((await open('mcp.example:8443')).status).toBe('403 HTTPS port 443 required');

      // Removal: the next refresh closes the open tunnel and refuses new ones.
      listed = ['next.example'];
      const revoked = once(first.socket, 'close');
      await refresh();
      await revoked;
      expect((await open('mcp.example:443')).status).toBe('403 Endpoint host is not listed');

      // Disabling MCP in admin empties the list.
      enabled = false;
      await refresh();
      expect((await open('next.example:443')).status).toBe('403 Endpoint host is not listed');
      enabled = true;
      await refresh();

      // Validated dialing: a denied answer is refused before any dial.
      for (ip of ['10.0.4.7', '203.0.113.9', '169.254.169.254'])
        expect((await open('next.example:443')).status).toBe(
          '403 Endpoint resolves to a denied network',
        );
      ip = '1.1.1.1';
      listed = ['next.example', 'mesh.example'];
      await refresh();
      expect((await open('mesh.example:443')).status).toBe(
        '403 Endpoint routed by the cluster mesh',
      );

      // Expiry: an admin outage keeps the last list for ten seconds, then
      // refuses new tunnels and revokes the open ones.
      const second = await open('next.example:443');
      expect(second.status).toBe('200 Connection Established');
      fail = true;
      now += 5_000;
      await refresh();
      expect(second.socket.destroyed).toBe(false);
      now += 5_000;
      const expired = once(second.socket, 'close');
      await refresh();
      await expired;
      expect((await open('next.example:443')).status).toBe('403 Admin host list unavailable');
      expect(dialed).toEqual(['1.1.1.1', '1.1.1.1']);

      expect(refusals).toEqual([
        ['Admin host list unavailable', { host: 'mcp.example', port: 443 }],
        ['Endpoint host is not listed', { host: 'other.example', port: 443 }],
        ['HTTPS port 443 required', { host: 'mcp.example', port: 8443 }],
        ['Endpoint host is not listed', { host: 'mcp.example', port: 443 }],
        ['Endpoint host is not listed', { host: 'next.example', port: 443 }],
        ['Endpoint resolves to a denied network', { host: 'next.example', port: 443 }],
        ['Endpoint resolves to a denied network', { host: 'next.example', port: 443 }],
        ['Endpoint resolves to a denied network', { host: 'next.example', port: 443 }],
        ['Endpoint routed by the cluster mesh', { host: 'mesh.example', port: 443 }],
        ['Admin host list unavailable', { host: 'next.example', port: 443 }],
      ]);
      expect(hostLines).toEqual([
        { event: 'mcp-hosts-loaded', enabled: true, hosts: ['mcp.example'] },
        { event: 'mcp-hosts-loaded', enabled: true, hosts: ['next.example'] },
        { event: 'mcp-hosts-loaded', enabled: false, hosts: [] },
        { event: 'mcp-hosts-loaded', enabled: true, hosts: ['next.example'] },
        { event: 'mcp-hosts-loaded', enabled: true, hosts: ['mesh.example', 'next.example'] },
        { event: 'mcp-hosts-unavailable', reason: 'request failed' },
      ]);
      const logged = JSON.stringify([refusals, hostLines, admitted.mock.calls]);
      for (const secret of ['tenant', 'synthetic-admin', 'c3ludGhldGlj', '/mcp'])
        expect(logged).not.toContain(secret);
      expect(admitted.mock.calls.map(([line]) => JSON.parse(line).host)).toEqual([
        'mcp.example',
        'next.example',
      ]);
    } finally {
      admitted.mockRestore();
      proxy.server.close();
      upstream.close();
    }
  });

  it('closes every tunnel at the list deadline without waiting for a poll', async () => {
    // Only the timers are fake: the clock is `now`, advanced together with them.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 50_000;
    const advance = (ms: number) => {
      now += ms;
      vi.advanceTimersByTime(ms);
    };
    const hosts = new McpHosts(
      mcpEgressConfiguration(k8s).admin,
      async () =>
        Response.json({ enabled: true, servers: [{ endpoint: 'https://mcp.example/mcp' }] }),
      () => now,
      () => {},
    );
    const upstream = net.createServer((socket) => socket.pipe(socket));
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const refusals: string[] = [];
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const policy = mcpDestinationPolicy({});
    const proxy = mcpConnectServer(
      null,
      hosts,
      {
        ...policy,
        resolve: (host) => policy.resolve(host, async () => [{ address: '1.1.1.1', family: 4 }]),
      },
      (reason) => refusals.push(reason),
      async () => {
        const socket = net.connect((upstream.address() as net.AddressInfo).port, '127.0.0.1');
        await once(socket, 'connect');
        return socket;
      },
    );
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const open = () =>
      new Promise<{ status: string; socket: net.Socket }>((ok, failed) => {
        const req = http.request({
          host: '127.0.0.1',
          port: (proxy.server.address() as net.AddressInfo).port,
          method: 'CONNECT',
          path: 'mcp.example:443',
        });
        req.once('error', failed);
        req.once('connect', (res, socket) =>
          ok({ status: `${res.statusCode} ${res.statusMessage}`, socket }),
        );
        req.end();
      });
    try {
      await hosts.refresh();
      const first = await open();
      expect(first.status).toBe('200 Connection Established');
      // A successful refresh five seconds in moves the deadline to fifteen seconds.
      advance(5_000);
      await hosts.refresh();
      advance(9_999);
      expect(first.socket.destroyed).toBe(false);
      const second = await open();
      expect(second.status).toBe('200 Connection Established');
      // No poll runs past this point: the deadline alone closes both tunnels.
      const closed = Promise.all([once(first.socket, 'close'), once(second.socket, 'close')]);
      advance(1);
      await closed;
      expect((await open()).status).toBe('403 Admin host list unavailable');
      // A fresh list admits again.
      await hosts.refresh();
      const third = await open();
      expect(third.status).toBe('200 Connection Established');
      third.socket.destroy();
      expect(refusals).toEqual(['Admin host list unavailable']);
    } finally {
      vi.useRealTimers();
      logs.mockRestore();
      proxy.server.close();
      upstream.close();
    }
  });

  it('never logs a host that could carry more than a host name', async () => {
    const refusals: McpRefusalTarget[] = [];
    const policy = mcpDestinationPolicy({});
    const { server } = mcpConnectServer(null, { require: () => {} }, policy, (_reason, target) =>
      refusals.push(target ?? {}),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const ask = (raw: string) =>
      new Promise<string>((ok, failed) => {
        const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
        let data = '';
        socket.setEncoding('latin1');
        socket.on('data', (chunk) => (data += chunk));
        socket.on('close', () => ok(data));
        socket.on('error', failed);
        socket.write(raw);
      });
    try {
      expect(await ask('CONNECT x?token=opaque-value:443 HTTP/1.1\r\n\r\n')).toMatch(
        /^HTTP\/1\.1 403 Invalid MCP hostname/,
      );
      expect(await ask('CONNECT 10.0.0.1:443 HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 403 /);
    } finally {
      server.close();
    }
    expect(refusals).toEqual([{ port: 443 }, { host: '10.0.0.1', port: 443 }]);
  });
});

describe('MCP host names', () => {
  it('refuses numeric IPv4 forms a resolver reads as an address', () => {
    const policy = mcpDestinationPolicy({});
    for (const host of [
      '0xc0.0x00.0x02.0x01',
      '0300.0250.0.1',
      '3221225985',
      '192.168.1',
      '1.0x1',
      'a.0x',
    ])
      expect(() => policy.checkHost(host), host).toThrow('Invalid MCP hostname');
    expect(policy.checkHost('0x7f.example.test')).toBe('0x7f.example.test');
  });
});

describe('McpHosts logging', () => {
  it('logs each new list and the first failure of a run, with host names only', async () => {
    const lines: Record<string, unknown>[] = [];
    let answer: () => Response | Promise<Response> = () =>
      Response.json({
        enabled: true,
        servers: [{ endpoint: 'https://b.example/x?y=z' }, { endpoint: 'https://A.example./' }],
      });
    const hosts = new McpHosts(
      mcpEgressConfiguration(env).admin,
      async () => answer(),
      () => 0,
      (line) => lines.push(line),
    );
    await hosts.refresh();
    await hosts.refresh();
    answer = () => new Response('internal details', { status: 503 });
    await hosts.refresh();
    await hosts.refresh();
    answer = () => Response.json({ servers: 'nope' });
    await hosts.refresh();
    answer = () =>
      Response.json({
        enabled: true,
        servers: [{ endpoint: 'https://a.example/' }, { endpoint: 'https://b.example/' }],
      });
    await hosts.refresh();
    expect(lines).toEqual([
      { event: 'mcp-hosts-loaded', enabled: true, hosts: ['a.example', 'b.example'] },
      { event: 'mcp-hosts-unavailable', reason: 'status 503' },
      { event: 'mcp-hosts-loaded', enabled: true, hosts: ['a.example', 'b.example'] },
    ]);
  });
});

describe('McpHosts expiry', () => {
  it('expires a list whose deadline passed before its timer ran when a late refresh arrives', async () => {
    // Only the timers are fake, and they lag the clock: the deadline passes
    // before the expiry callback has had a turn.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 50_000;
    const hosts = new McpHosts(
      mcpEgressConfiguration(env).admin,
      async () =>
        Response.json({ enabled: true, servers: [{ endpoint: 'https://mcp.example/mcp' }] }),
      () => now,
      () => {},
    );
    let expired = 0;
    hosts.onExpiry(() => expired++);
    try {
      await hosts.refresh();
      // A refresh before the deadline extends it without closing tunnels.
      now += 5_000;
      vi.advanceTimersByTime(5_000);
      await hosts.refresh();
      expect(expired).toBe(0);
      // The extended deadline passes; its timer has not run yet.
      now += 10_000;
      vi.advanceTimersByTime(9_000);
      await hosts.refresh();
      expect(expired).toBe(1);
      expect(hosts.require('mcp.example')).toEqual([]);
      // The new list expires once, at its own deadline.
      vi.advanceTimersByTime(9_999);
      expect(expired).toBe(1);
      vi.advanceTimersByTime(1);
      expect(expired).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
