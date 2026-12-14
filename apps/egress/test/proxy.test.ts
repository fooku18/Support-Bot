import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { allowlistPolicyFromEnv, policyFromEnv, sandboxPolicyFromEnv } from '../src/policy.js';
import { createProxyServer, parseTarget, type ProxyServer } from '../src/proxy.js';

const LOCAL_ENV: Record<string, string> = {
  SUPPORT_AGENT_FRONTEND_SUBNET: '127.0.0.0/8',
  SUPPORT_AGENT_TOOLS_SUBNET: '10.255.1.0/24',
  SUPPORT_AGENT_WEB_SUBNET: '10.255.2.0/24',
  SUPPORT_AGENT_EGRESS_EXTRA_HOSTS: 'api.extra.example.net',
  GITLAB_HOSTS: 'gitlab.com',
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function echoServer(): Promise<number> {
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.pipe(socket);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        for (const socket of open) socket.destroy();
        server.close(() => r());
      }),
  );
  return (server.address() as net.AddressInfo).port;
}

async function proxy(
  overrides: Partial<Parameters<typeof createProxyServer>[0]> & {
    env?: Record<string, string>;
  } = {},
): Promise<{ port: number; proxy: ProxyServer; lines: Record<string, unknown>[] }> {
  const lines: Record<string, unknown>[] = [];
  const env = { ...LOCAL_ENV, ...(overrides.env ?? {}) };
  const p = createProxyServer({
    policy: policyFromEnv((n) => env[n]),
    log: (line) => lines.push(line),
    ...overrides,
  });
  await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
  cleanup.push(() => p.close());
  return { port: (p.server.address() as net.AddressInfo).port, proxy: p, lines };
}

function connect(port: number, allowHalfOpen = false): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function read(socket: net.Socket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('read timeout')), timeoutMs);
    socket.once('data', (chunk) => {
      clearTimeout(timer);
      resolve(chunk.toString('utf8'));
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

function closed(socket: net.Socket, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    const timer = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('parseTarget', () => {
  it('accepts host:port and bracketed IPv6 forms only', () => {
    expect(parseTarget('slack.com:443')).toEqual({ host: 'slack.com', port: 443 });
    expect(parseTarget('[2001:db8::1]:443')).toEqual({ host: '2001:db8::1', port: 443 });
    expect(parseTarget('slack.com')).toBeNull();
    expect(parseTarget('slack.com:0')).toBeNull();
    expect(parseTarget('slack.com:99999')).toBeNull();
    expect(parseTarget('http://slack.com:443')).toBeNull();
    expect(parseTarget(undefined)).toBeNull();
  });
});

describe('CONNECT proxy', () => {
  it('flushes a malformed authority response and closes the server socket', async () => {
    const { port, proxy: p } = await proxy();
    const serverSocketClosed = new Promise<void>((resolve, reject) => {
      p.server.once('connect', (req) => closed(req.socket).then(resolve, reject));
    });
    const client = await connect(port, true);
    cleanup.push(() => {
      client.destroy();
    });
    client.write('CONNECT slack.com HTTP/1.1\r\n\r\n');
    expect(await read(client)).toBe(
      'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
    );
    await serverSocketClosed;
  });

  it('refuses a gateway DNS answer containing a metadata address before opening a tunnel', async () => {
    const { port } = await proxy({
      env: {
        SUPPORT_AGENT_TOOLS_SUBNET: '127.0.0.0/8',
        SUPPORT_AGENT_FRONTEND_SUBNET: '10.255.1.0/24',
        MODEL_CATALOG: '[{"key":"gemini","route":"vertex-gemini","model":"fixture"}]',
        MODEL_DEFAULT_KEY: 'gemini',
        NATIVE_VERTEX_BASE_URL:
          'https://gateway.example.test/v1/projects/test-project/locations/global/publishers',
      },
      resolve: async () => ['10.1.2.3', '::ffff:169.254.169.254'],
    });
    const client = await connect(port);
    client.write('CONNECT gateway.example.test:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 403/);
  });

  it('tunnels an admitted pinned host and logs the tunnel', async () => {
    const target = await echoServer();
    const {
      port,
      proxy: p,
      lines,
    } = await proxy({
      resolve: async () => ['127.0.0.1'],
      dial: (address, _port, timeout) => defaultDial(address, target, timeout),
    });
    const client = await connect(port);
    client.write('CONNECT slack.com:443 HTTP/1.1\r\nHost: slack.com:443\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n$/);
    client.write('ping');
    expect(await read(client)).toBe('ping');
    expect(p.stats().active.frontend).toBe(1);
    client.destroy();
    await expect.poll(() => p.stats().active.frontend).toBe(0);
    expect(p.stats().tunnels.frontend).toBe(1);
    expect(lines.find((l) => l.event === 'open')).toEqual({
      event: 'open',
      source: 'frontend',
      host: 'slack.com',
      port: 443,
      mode: 'pinned',
    });
    const tunnel = lines.find((l) => l.event === 'tunnel');
    expect(tunnel).toMatchObject({
      source: 'frontend',
      host: 'slack.com',
      port: 443,
      mode: 'pinned',
    });
    expect(tunnel?.bytesIn).toBe(4);
    expect(tunnel?.bytesOut).toBe(4);
  });

  it('refuses a host outside the source policy with 403 and counts the denial', async () => {
    const { port, proxy: p, lines } = await proxy({ resolve: async () => ['127.0.0.1'] });
    const client = await connect(port);
    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
    await closed(client);
    expect(p.stats().denied).toEqual({ frontend: 1, tools: 0, web: 0, unknown: 0 });
    expect('clients' in p.stats()).toBe(false);
    expect(lines.find((l) => l.event === 'denied')).toMatchObject({
      reason: 'host',
      host: 'example.com',
    });
  });

  it('refuses the pinned host on a non-443 port and malformed targets', async () => {
    const { port } = await proxy({ resolve: async () => ['127.0.0.1'] });
    const a = await connect(port);
    a.write('CONNECT slack.com:80 HTTP/1.1\r\n\r\n');
    expect(await read(a)).toMatch(/^HTTP\/1\.1 403 /);
    const b = await connect(port);
    b.write('CONNECT slack.com HTTP/1.1\r\n\r\n');
    expect(await read(b)).toMatch(/^HTTP\/1\.1 400 /);
  });

  it('refuses a web target that resolves to a private address before connecting', async () => {
    let dialed = 0;
    const { port, lines } = await proxy({
      env: {
        SUPPORT_AGENT_FRONTEND_SUBNET: '10.255.0.0/24',
        SUPPORT_AGENT_WEB_SUBNET: '127.0.0.0/8',
      },
      resolve: async () => ['93.184.216.34', '10.0.0.5'],
      dial: async () => {
        dialed += 1;
        throw new Error('must not dial');
      },
    });
    const client = await connect(port);
    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 403 /);
    expect(dialed).toBe(0);
    expect(lines.find((l) => l.event === 'denied')).toMatchObject({
      source: 'web',
      reason: 'private-address',
    });
  });

  it('tunnels a public web target on port 80 and 443', async () => {
    const target = await echoServer();
    const { port } = await proxy({
      env: {
        SUPPORT_AGENT_FRONTEND_SUBNET: '10.255.0.0/24',
        SUPPORT_AGENT_WEB_SUBNET: '127.0.0.0/8',
      },
      resolve: async () => ['93.184.216.34'],
      dial: (address, _port, timeout) =>
        defaultDial(address === '93.184.216.34' ? '127.0.0.1' : address, target, timeout),
    });
    for (const p of [80, 443]) {
      const client = await connect(port);
      client.write(`CONNECT example.com:${p} HTTP/1.1\r\n\r\n`);
      expect(await read(client)).toMatch(/^HTTP\/1\.1 200 /);
      client.write('x');
      expect(await read(client)).toBe('x');
      client.destroy();
    }
  });

  it('tools: tunnels GitLab, the registries and the Gateway; refuses anything else', async () => {
    const target = await echoServer();
    const {
      port,
      proxy: p,
      lines,
    } = await proxy({
      env: {
        SUPPORT_AGENT_FRONTEND_SUBNET: '10.255.0.0/24',
        SUPPORT_AGENT_TOOLS_SUBNET: '127.0.0.0/8',
      },
      resolve: async () => ['127.0.0.1'],
      dial: (address, _port, timeout) => defaultDial(address, target, timeout),
    });
    for (const host of ['gitlab.com', 'registry.npmjs.org', 'api.extra.example.net', 'slack.com']) {
      const client = await connect(port);
      client.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      expect(await read(client), host).toMatch(/^HTTP\/1\.1 200 /);
      client.destroy();
    }
    for (const [line, reason] of [
      ['example.com:443', 'host'],
      ['gitlab.com:80', 'port'],
      ['169.254.169.254:80', 'malformed'],
    ] as const) {
      const client = await connect(port);
      client.write(`CONNECT ${line} HTTP/1.1\r\n\r\n`);
      expect(await read(client), line).toMatch(/^HTTP\/1\.1 403 /);
      await closed(client);
      expect(lines.filter((l) => l.event === 'denied').at(-1)).toMatchObject({
        source: 'tools',
        reason,
      });
    }
    await expect.poll(() => p.stats().tunnels.tools).toBe(4);
    expect(p.stats().denied.tools).toBe(3);
    expect(p.stats().tunnels.frontend).toBe(0);
  });

  it('denies clients from an unknown network', async () => {
    const { port, proxy: p } = await proxy({
      env: { SUPPORT_AGENT_FRONTEND_SUBNET: '10.255.0.0/24' },
    });
    const client = await connect(port);
    client.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 403 /);
    expect(p.stats().denied.unknown).toBe(1);
  });

  it('answers 502 when the host does not resolve and 504 on a connect timeout', async () => {
    const { port, lines } = await proxy({
      resolve: async (host) => (host === 'slack.com' ? [] : ['127.0.0.1']),
      dial: () =>
        new Promise((_r, reject) => setTimeout(() => reject(new Error('connect timeout')), 20)),
      connectTimeoutMs: 20,
    });
    const a = await connect(port);
    a.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(a)).toMatch(/^HTTP\/1\.1 502 /);
    expect(lines.find((l) => l.reason === 'unresolved')?.code).toBe('empty');
    const b = await connect(port);
    b.write('CONNECT api.extra.example.net:443 HTTP/1.1\r\n\r\n');
    expect(await read(b)).toMatch(/^HTTP\/1\.1 504 /);
  });

  it('logs the lookup error code on unresolved and retries EAI_AGAIN once', async () => {
    const calls: Record<string, number> = {};
    const fail = (code: string): never => {
      throw Object.assign(new Error(`getaddrinfo ${code}`), { code });
    };
    const { port, lines } = await proxy({
      resolveRetryMs: 1,
      resolve: async (host) => {
        calls[host] = (calls[host] ?? 0) + 1;
        if (host === 'slack.com') return fail('ENOTFOUND');
        // Extra host: EAI_AGAIN on every attempt.
        return fail('EAI_AGAIN');
      },
    });
    for (const host of ['slack.com', 'api.extra.example.net']) {
      const socket = await connect(port);
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      expect(await read(socket)).toMatch(/^HTTP\/1\.1 502 /);
    }
    const unresolved = lines.filter((l) => l.reason === 'unresolved');
    expect(unresolved.map((l) => [l.host, l.code, l.port])).toEqual([
      ['slack.com', 'ENOTFOUND', 443],
      ['api.extra.example.net', 'EAI_AGAIN', 443],
    ]);
    expect(calls).toEqual({ 'slack.com': 1, 'api.extra.example.net': 2 });
  });

  it('opens the tunnel when an EAI_AGAIN lookup succeeds on the retry', async () => {
    const target = await echoServer();
    let attempts = 0;
    const { port, lines } = await proxy({
      resolveRetryMs: 1,
      resolve: async () => {
        attempts += 1;
        if (attempts === 1)
          throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
        return ['127.0.0.1'];
      },
      dial: (_address, _port, timeoutMs) =>
        new Promise((resolve, reject) => {
          const socket = net.connect({ host: '127.0.0.1', port: target });
          const timer = setTimeout(() => socket.destroy(new Error('connect timeout')), timeoutMs);
          socket.once('connect', () => {
            clearTimeout(timer);
            resolve(socket);
          });
          socket.once('error', reject);
        }),
    });
    const client = await connect(port);
    client.write('CONNECT api.extra.example.net:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 200 /);
    expect(attempts).toBe(2);
    expect(lines.some((l) => l.reason === 'unresolved')).toBe(false);
    client.destroy();
  });

  it('falls back to the next address when the first connect fails', async () => {
    const target = await echoServer();
    const tried: string[] = [];
    const { port } = await proxy({
      resolve: async () => ['192.0.2.1', '127.0.0.1'],
      dial: (address, _port, timeout) => {
        tried.push(address);
        if (address === '192.0.2.1') return Promise.reject(new Error('ECONNREFUSED'));
        return defaultDial(address, target, timeout);
      },
    });
    const client = await connect(port);
    client.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 200 /);
    expect(tried).toEqual(['192.0.2.1', '127.0.0.1']);
  });

  it('ends an idle tunnel and refuses non-CONNECT requests', async () => {
    const target = await echoServer();
    const { port, lines } = await proxy({
      resolve: async () => ['127.0.0.1'],
      dial: (address, _port, timeout) => defaultDial(address, target, timeout),
      idleTimeoutMs: 100,
    });
    const client = await connect(port);
    client.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(client)).toMatch(/^HTTP\/1\.1 200 /);
    await closed(client, 1500);
    expect(lines.find((l) => l.event === 'tunnel')).toMatchObject({ end: 'idle' });
    const plain = await connect(port);
    plain.write('GET http://slack.com/ HTTP/1.1\r\nHost: slack.com\r\n\r\n');
    expect(await read(plain)).toMatch(/^HTTP\/1\.1 405 /);
  });

  it('limits concurrent tunnels per source', async () => {
    const target = await echoServer();
    const { port } = await proxy({
      resolve: async () => ['127.0.0.1'],
      dial: (address, _port, timeout) => defaultDial(address, target, timeout),
      maxTunnelsPerSource: 1,
    });
    const first = await connect(port);
    first.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(first)).toMatch(/^HTTP\/1\.1 200 /);
    const second = await connect(port);
    second.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(second)).toMatch(/^HTTP\/1\.1 503 /);
    first.destroy();
  });

  it('counts a CONNECT against the limit while it is still resolving', async () => {
    const target = await echoServer();
    let started!: () => void;
    const resolving = new Promise<void>((r) => (started = r));
    let answer!: (addresses: string[]) => void;
    const { port, proxy: p } = await proxy({
      resolve: (host) => {
        if (host === 'api.extra.example.net') return Promise.resolve([]);
        started();
        return new Promise((r) => (answer = r));
      },
      dial: (address, _port, timeout) => defaultDial(address, target, timeout),
      maxTunnelsPerSource: 1,
    });
    const first = await connect(port);
    first.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    await resolving;
    const second = await connect(port);
    second.write('CONNECT slack.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(second)).toMatch(/^HTTP\/1\.1 503 /);
    answer(['127.0.0.1']);
    expect(await read(first)).toMatch(/^HTTP\/1\.1 200 /);
    first.destroy();
    await closed(first);
    await expect.poll(() => p.stats().active.frontend).toBe(0);
    const unresolved = await connect(port);
    unresolved.write('CONNECT api.extra.example.net:443 HTTP/1.1\r\n\r\n');
    expect(await read(unresolved)).toMatch(/^HTTP\/1\.1 502 /);
    expect(p.stats().active.frontend).toBe(0);
  });
});

describe('CONNECT proxy, sandbox mode', () => {
  const SANDBOX_ENV: Record<string, string> = {
    EXECUTOR_EGRESS_HOSTS: 'registry.npmjs.org',
    EXECUTOR_EGRESS_RUNTIME_HOSTS: 'shop.example.com',
  };

  async function sandboxProxy(
    overrides: Partial<Parameters<typeof createProxyServer>[0]> = {},
  ): Promise<{ port: number; proxy: ProxyServer; lines: Record<string, unknown>[] }> {
    const lines: Record<string, unknown>[] = [];
    const p = createProxyServer({
      policy: sandboxPolicyFromEnv((n) => SANDBOX_ENV[n]),
      log: (line) => lines.push(line),
      ...overrides,
    });
    await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
    cleanup.push(() => p.close());
    return { port: (p.server.address() as net.AddressInfo).port, proxy: p, lines };
  }

  it('tunnels a host of each list, also to a cluster-private address, and names the list', async () => {
    const target = await echoServer();
    const dialed: string[] = [];
    const {
      port,
      proxy: p,
      lines,
    } = await sandboxProxy({
      // The runtime host resolves in-cluster, like an ingress Service.
      resolve: async (host) => (host === 'shop.example.com' ? ['10.43.0.10'] : ['93.184.216.34']),
      dial: (address, upstreamPort, timeout) => {
        dialed.push(`${address}:${upstreamPort}`);
        return defaultDial('127.0.0.1', target, timeout);
      },
    });
    for (const host of ['registry.npmjs.org', 'shop.example.com']) {
      const client = await connect(port);
      client.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      expect(await read(client), host).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\n$/);
      client.write('ping');
      expect(await read(client)).toBe('ping');
      client.destroy();
      await closed(client);
    }
    expect(dialed).toEqual(['93.184.216.34:443', '10.43.0.10:443']);
    expect(lines.filter((l) => l.event === 'allowed')).toEqual([
      {
        event: 'allowed',
        source: 'sandbox',
        host: 'registry.npmjs.org',
        port: 443,
        list: 'build',
        client: '127.0.0.1',
      },
      {
        event: 'allowed',
        source: 'sandbox',
        host: 'shop.example.com',
        port: 443,
        list: 'runtime',
        client: '127.0.0.1',
      },
    ]);
    expect(lines.filter((l) => l.event === 'open').map((l) => l.list)).toEqual([
      'build',
      'runtime',
    ]);
    await expect
      .poll(() => lines.filter((l) => l.event === 'tunnel').map((l) => [l.host, l.list]))
      .toEqual([
        ['registry.npmjs.org', 'build'],
        ['shop.example.com', 'runtime'],
      ]);
    expect(p.stats()).toEqual({
      active: { sandbox: 0 },
      tunnels: { sandbox: 2 },
      denied: { sandbox: 0 },
      clients: {},
    });
  });

  it('refuses a host outside the allowlist with a 403 that names it, and logs no list', async () => {
    let resolved = 0;
    const {
      port,
      proxy: p,
      lines,
    } = await sandboxProxy({
      resolve: async () => {
        resolved += 1;
        return ['93.184.216.34'];
      },
    });
    const serverSocketClosed = new Promise<void>((resolve, reject) => {
      p.server.once('connect', (req) => closed(req.socket).then(resolve, reject));
    });
    const client = await connect(port, true);
    cleanup.push(() => {
      client.destroy();
    });
    client.write('CONNECT Blocked.Example.org:443 HTTP/1.1\r\n\r\n');
    const response = await read(client);
    await serverSocketClosed;
    const body =
      'egress denied: blocked.example.org:443: the host is not on the sandbox egress allowlist\n';
    expect(response).toBe(
      'HTTP/1.1 403 Forbidden (egress denied blocked.example.org:443)\r\n' +
        'Connection: close\r\nContent-Type: text/plain; charset=utf-8\r\n' +
        `Content-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect(resolved).toBe(0);
    expect(lines).toEqual([
      {
        event: 'denied',
        status: 403,
        source: 'sandbox',
        reason: 'host',
        host: 'blocked.example.org',
        port: 443,
        client: '127.0.0.1',
      },
    ]);
    expect(p.stats().denied).toEqual({ sandbox: 1 });
  });

  it('refuses an admitted host on any port but 443', async () => {
    const { port, lines } = await sandboxProxy({ resolve: async () => ['93.184.216.34'] });
    for (const target of ['shop.example.com:80', 'registry.npmjs.org:8443']) {
      const client = await connect(port);
      client.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
      const response = await read(client);
      expect(response.startsWith(`HTTP/1.1 403 Forbidden (egress denied ${target})\r\n`)).toBe(
        true,
      );
      expect(response).toContain(`egress denied: ${target}: only port 443 is allowed\n`);
      await closed(client);
    }
    expect(lines.map((l) => [l.event, l.reason, l.port, 'list' in l])).toEqual([
      ['denied', 'port', 80, false],
      ['denied', 'port', 8443, false],
    ]);
  });

  it('refuses plain HTTP and logs its host and port but never its path or query', async () => {
    const { port, proxy: p, lines } = await sandboxProxy();
    const client = await connect(port);
    client.write(
      'GET http://shop.example.com/account?token=opaque-value HTTP/1.1\r\nHost: shop.example.com\r\n\r\n',
    );
    const response = await read(client);
    expect(response).toMatch(/^HTTP\/1\.1 405 /);
    expect(response.toLowerCase()).toContain('allow: connect');
    expect(response).toContain(
      'egress denied: plain HTTP is not forwarded (shop.example.com:80); use HTTPS (CONNECT to port 443)\n',
    );
    expect(lines).toEqual([
      {
        event: 'denied',
        status: 405,
        source: 'sandbox',
        reason: 'plain-http',
        method: 'GET',
        host: 'shop.example.com',
        port: 80,
        client: '127.0.0.1',
      },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/account|token|opaque/);
    expect(p.stats().denied).toEqual({ sandbox: 1 });
    const origin = await connect(port);
    origin.write('GET /healthz HTTP/1.1\r\nHost: egress\r\n\r\n');
    expect(await read(origin)).toContain('egress denied: plain HTTP is not forwarded; use HTTPS');
    expect(lines.at(-1)).not.toHaveProperty('host');
  });

  it('refuses an admitted host that resolves to a local or metadata address', async () => {
    let dialed = 0;
    const { port, lines } = await sandboxProxy({
      resolve: async () => ['10.43.0.10', '169.254.169.254'],
      dial: async () => {
        dialed += 1;
        throw new Error('must not dial');
      },
    });
    const client = await connect(port);
    client.write('CONNECT shop.example.com:443 HTTP/1.1\r\n\r\n');
    const response = await read(client);
    expect(response).toMatch(/^HTTP\/1\.1 403 Forbidden \(egress denied shop\.example\.com:443\)/);
    expect(response).toContain('the host resolves to a refused address');
    expect(dialed).toBe(0);
    expect(lines.at(-1)).toMatchObject({
      event: 'denied',
      reason: 'private-address',
      host: 'shop.example.com',
      list: 'runtime',
    });
  });

  it('tells an upstream failure (502, 504) apart from a policy refusal (403)', async () => {
    const { port, lines } = await sandboxProxy({
      resolve: async (host) => (host === 'shop.example.com' ? [] : ['93.184.216.34']),
      dial: () => Promise.reject(new Error('connect timeout')),
    });
    const unresolved = await connect(port);
    unresolved.write('CONNECT shop.example.com:443 HTTP/1.1\r\n\r\n');
    expect(await read(unresolved)).toMatch(
      /^HTTP\/1\.1 502 Bad Gateway \(egress failed shop\.example\.com:443\)[^]*egress failed: shop\.example\.com:443: the host does not resolve\n$/,
    );
    const timeout = await connect(port);
    timeout.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n');
    expect(await read(timeout)).toMatch(
      /^HTTP\/1\.1 504 Gateway Timeout \(egress failed registry\.npmjs\.org:443\)[^]*the host is unreachable\n$/,
    );
    expect(lines.map((l) => [l.event, l.reason ?? null, l.list])).toEqual([
      ['allowed', null, 'runtime'],
      ['denied', 'unresolved', 'runtime'],
      ['allowed', null, 'build'],
      ['denied', 'upstream', 'build'],
    ]);
  });

  describe('passthrough', () => {
    const PASSTHROUGH_ENV: Record<string, string> = {
      ...SANDBOX_ENV,
      EGRESS_CONNECT_PASSTHROUGH: 'registry.npmjs.org=registry-proxy.tools.svc:8443',
    };
    const passthroughPolicy = () => sandboxPolicyFromEnv((n) => PASSTHROUGH_ENV[n]);

    it('splices the mapped host to its upstream without touching the bytes; other hosts as before', async () => {
      const target = await echoServer();
      const resolved: string[] = [];
      const dialed: string[] = [];
      const { port, lines } = await sandboxProxy({
        policy: passthroughPolicy(),
        resolve: async (host) => {
          resolved.push(host);
          return host === 'registry-proxy.tools.svc' ? ['10.43.0.7'] : ['93.184.216.34'];
        },
        dial: (address, upstreamPort, timeout) => {
          dialed.push(`${address}:${upstreamPort}`);
          return defaultDial('127.0.0.1', target, timeout);
        },
      });
      for (const host of ['registry.npmjs.org', 'shop.example.com']) {
        const client = await connect(port);
        client.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
        expect(await read(client)).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
        // A TLS ClientHello's first bytes pass unchanged: the proxy never terminates TLS.
        const hello = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01]);
        client.write(hello);
        const echoed = await new Promise<Buffer>((r) => client.once('data', r));
        expect(echoed.equals(hello)).toBe(true);
        client.destroy();
        await closed(client);
      }
      expect(resolved).toEqual(['registry-proxy.tools.svc', 'shop.example.com']);
      expect(dialed).toEqual(['10.43.0.7:8443', '93.184.216.34:443']);
      const allowed = lines.filter((l) => l.event === 'allowed');
      expect(allowed[0]).toMatchObject({
        host: 'registry.npmjs.org',
        port: 443,
        list: 'build',
        via: 'registry-proxy.tools.svc:8443',
      });
      expect(allowed[1]).not.toHaveProperty('via');
      expect(
        lines.find((l) => l.event === 'open' && l.host === 'registry.npmjs.org'),
      ).toMatchObject({ via: 'registry-proxy.tools.svc:8443' });
    });

    it('dials an IPv4 upstream without a lookup', async () => {
      const IPV4_ENV: Record<string, string> = {
        ...SANDBOX_ENV,
        EGRESS_CONNECT_PASSTHROUGH: 'registry.npmjs.org=10.43.0.9:8443',
      };
      const target = await echoServer();
      const dialed: string[] = [];
      const { port } = await sandboxProxy({
        policy: sandboxPolicyFromEnv((n) => IPV4_ENV[n]),
        resolve: async () => {
          throw new Error('must not resolve');
        },
        dial: (address, upstreamPort, timeout) => {
          dialed.push(`${address}:${upstreamPort}`);
          return defaultDial('127.0.0.1', target, timeout);
        },
      });
      const client = await connect(port);
      client.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n');
      expect(await read(client)).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.destroy();
      expect(dialed).toEqual(['10.43.0.9:8443']);
    });

    it('keeps requiring port 443 from the client', async () => {
      const { port, lines } = await sandboxProxy({
        policy: passthroughPolicy(),
        dial: () => Promise.reject(new Error('must not dial')),
      });
      for (const target of ['registry.npmjs.org:8443', 'registry.npmjs.org:80']) {
        const client = await connect(port);
        client.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
        expect(await read(client)).toMatch(
          /^HTTP\/1\.1 403 Forbidden [^]*only port 443 is allowed\n$/,
        );
      }
      expect(lines.map((l) => l.reason)).toEqual(['port', 'port']);
    });

    it.each([
      [
        'an upstream that does not resolve',
        { resolve: async () => [] },
        'the host does not resolve',
      ],
      [
        'an upstream that refuses',
        { dial: () => Promise.reject(new Error('connect ECONNREFUSED')) },
        'the host is unreachable',
      ],
      [
        'an upstream that times out',
        { dial: () => Promise.reject(new Error('connect timeout')) },
        'the host is unreachable',
      ],
    ])(
      'fails closed with 502 on %s and never dials the host itself',
      async (_what, failure, body) => {
        const dialed: string[] = [];
        const resolved: string[] = [];
        const { port, lines } = await sandboxProxy({
          policy: passthroughPolicy(),
          resolve: async (host) => {
            resolved.push(host);
            return ['10.43.0.7'];
          },
          dial: (address, upstreamPort) => {
            dialed.push(`${address}:${upstreamPort}`);
            return Promise.reject(new Error('connect ECONNREFUSED'));
          },
          ...failure,
        });
        const client = await connect(port);
        client.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n');
        const answer = await read(client);
        expect(answer).toMatch(
          /^HTTP\/1\.1 502 Bad Gateway \(egress failed registry\.npmjs\.org:443\)/,
        );
        expect(answer).toContain(`${body}\n`);
        expect(resolved).not.toContain('registry.npmjs.org');
        expect(dialed.every((d) => d.endsWith(':8443'))).toBe(true);
        expect(lines.at(-1)).toMatchObject({
          event: 'denied',
          status: 502,
          host: 'registry.npmjs.org',
          via: 'registry-proxy.tools.svc:8443',
        });
      },
    );

    it('refuses an upstream on a local or metadata address', async () => {
      const { port } = await sandboxProxy({
        policy: passthroughPolicy(),
        resolve: async () => ['127.0.0.1'],
        dial: () => Promise.reject(new Error('must not dial')),
      });
      const client = await connect(port);
      client.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n');
      expect(await read(client)).toMatch(
        /^HTTP\/1\.1 403 [^]*the host resolves to a refused address/,
      );
    });
  });

  async function limitedProxy(overrides: Partial<Parameters<typeof createProxyServer>[0]> = {}) {
    const target = await echoServer();
    const clients = new Map<number, string>();
    const result = await sandboxProxy({
      resolve: async () => ['93.184.216.34'],
      dial: (_address, _port, timeout) => defaultDial('127.0.0.1', target, timeout),
      clientOf: (socket) => clients.get(socket.remotePort ?? 0) ?? 'unknown',
      ...overrides,
    });
    const open = async (client: string): Promise<{ socket: net.Socket; answer: string }> => {
      const socket = await connect(result.port);
      clients.set(socket.localPort ?? 0, client);
      socket.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n');
      return { socket, answer: await read(socket) };
    };
    return { ...result, open };
  }

  it('limits open tunnels per sandbox: one at its limit leaves another its own', async () => {
    const { open, proxy: p, lines } = await limitedProxy({ maxTunnelsPerClient: 2 });
    const a1 = await open('10.0.0.1');
    const a2 = await open('10.0.0.1');
    expect([a1.answer, a2.answer]).toEqual([
      expect.stringMatching(/^HTTP\/1\.1 200 /),
      expect.stringMatching(/^HTTP\/1\.1 200 /),
    ]);
    const a3 = await open('10.0.0.1');
    expect(a3.answer).toMatch(/^HTTP\/1\.1 503 Service Unavailable \(egress failed /);
    expect(a3.answer).toContain('too many open tunnels from this sandbox\n');
    const b1 = await open('10.0.0.2');
    const b2 = await open('10.0.0.2');
    expect([b1.answer, b2.answer]).toEqual([
      expect.stringMatching(/^HTTP\/1\.1 200 /),
      expect.stringMatching(/^HTTP\/1\.1 200 /),
    ]);
    expect((await open('10.0.0.2')).answer).toMatch(/^HTTP\/1\.1 503 /);
    expect(p.stats().active).toEqual({ sandbox: 4 });
    expect(p.stats().clients).toEqual({ '10.0.0.1': 2, '10.0.0.2': 2 });
    expect(
      lines.filter((l) => l.event === 'denied').map((l) => [l.reason, l.client, l.status]),
    ).toEqual([
      ['limit', '10.0.0.1', 503],
      ['limit', '10.0.0.2', 503],
    ]);
    for (const { socket } of [a1, a2, b1, b2]) socket.destroy();
  });

  it('caps the open tunnels of every sandbox together', async () => {
    const { open, proxy: p } = await limitedProxy({ maxTunnelsPerClient: 2, maxTunnels: 3 });
    const held = [await open('10.0.0.1'), await open('10.0.0.1'), await open('10.0.0.2')];
    for (const { answer } of held) expect(answer).toMatch(/^HTTP\/1\.1 200 /);
    const refused = await open('10.0.0.3');
    expect(refused.answer).toMatch(/^HTTP\/1\.1 503 /);
    expect(refused.answer).toContain('too many open tunnels in total\n');
    expect(p.stats().denied).toEqual({ sandbox: 1 });
    held[0]!.socket.destroy();
    await closed(held[0]!.socket);
    await expect.poll(() => p.stats().clients).toEqual({ '10.0.0.1': 1, '10.0.0.2': 1 });
    expect((await open('10.0.0.3')).answer).toMatch(/^HTTP\/1\.1 200 /);
    for (const { socket } of held) socket.destroy();
  });

  it('counts a sandbox CONNECT while it resolves and leaves no count after its close', async () => {
    let started!: () => void;
    const resolving = new Promise<void>((r) => (started = r));
    let answer!: (addresses: string[]) => void;
    let calls = 0;
    const { open, proxy: p } = await limitedProxy({
      maxTunnelsPerClient: 1,
      resolve: (host) => {
        calls += 1;
        if (calls === 1) {
          started();
          return new Promise((r) => (answer = r));
        }
        return Promise.resolve(host === 'registry.npmjs.org' ? [] : ['93.184.216.34']);
      },
    });
    const pending = open('10.0.0.1');
    await resolving;
    expect(p.stats().clients).toEqual({ '10.0.0.1': 1 });
    expect((await open('10.0.0.1')).answer).toMatch(/^HTTP\/1\.1 503 /);
    answer(['93.184.216.34']);
    const first = await pending;
    expect(first.answer).toMatch(/^HTTP\/1\.1 200 /);
    first.socket.destroy();
    await closed(first.socket);
    await expect.poll(() => p.stats().clients).toEqual({});
    expect((await open('10.0.0.1')).answer).toMatch(/^HTTP\/1\.1 502 /);
    expect(p.stats().active).toEqual({ sandbox: 0 });
    expect(p.stats().clients).toEqual({});
  });
});

describe('CONNECT proxy, allowlist mode', () => {
  const ALLOWLIST_ENV: Record<string, string> = {
    EGRESS_ALLOWED_HOSTS: 'gateway.example.test,git.example.test',
  };

  async function allowlistProxy(
    overrides: Partial<Parameters<typeof createProxyServer>[0]> = {},
  ): Promise<{ port: number; proxy: ProxyServer; lines: Record<string, unknown>[] }> {
    const lines: Record<string, unknown>[] = [];
    const p = createProxyServer({
      policy: allowlistPolicyFromEnv((n) => ALLOWLIST_ENV[n]),
      log: (line) => lines.push(line),
      ...overrides,
    });
    await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', r));
    cleanup.push(() => p.close());
    return { port: (p.server.address() as net.AddressInfo).port, proxy: p, lines };
  }

  it('tunnels an allowed host, also to a private gateway address, and logs no list', async () => {
    const target = await echoServer();
    const dialed: string[] = [];
    const {
      port,
      proxy: p,
      lines,
    } = await allowlistProxy({
      // The gateway resolves to an internal address, like a cluster ingress.
      resolve: async () => ['10.0.0.10'],
      dial: (address, upstreamPort, timeout) => {
        dialed.push(`${address}:${upstreamPort}`);
        return defaultDial('127.0.0.1', target, timeout);
      },
    });
    const client = await connect(port);
    client.write(
      'CONNECT Gateway.Example.Test.:443 HTTP/1.1\r\nHost: gateway.example.test:443\r\n\r\n',
    );
    expect(await read(client)).toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
    client.write('ping');
    expect(await read(client)).toBe('ping');
    client.destroy();
    await closed(client);
    expect(dialed).toEqual(['10.0.0.10:443']);
    await expect.poll(() => lines.map((l) => l.event)).toEqual(['allowed', 'open', 'tunnel']);
    expect(lines[0]).toEqual({
      event: 'allowed',
      source: 'allowlist',
      host: 'gateway.example.test',
      port: 443,
      client: '127.0.0.1',
    });
    expect(lines[1]).toEqual({
      event: 'open',
      source: 'allowlist',
      host: 'gateway.example.test',
      port: 443,
      mode: 'pinned',
    });
    expect(lines[2]).toMatchObject({
      event: 'tunnel',
      source: 'allowlist',
      host: 'gateway.example.test',
      port: 443,
      bytesIn: 4,
      bytesOut: 4,
      end: 'client-closed',
    });
    for (const line of lines) expect(line).not.toHaveProperty('list');
    expect(p.stats()).toEqual({
      active: { allowlist: 0 },
      tunnels: { allowlist: 1 },
      denied: { allowlist: 0 },
      clients: {},
    });
  });

  it('refuses a host outside the allowlist with a 403 that names it, before resolving', async () => {
    let resolved = 0;
    const {
      port,
      proxy: p,
      lines,
    } = await allowlistProxy({
      resolve: async () => {
        resolved += 1;
        return ['93.184.216.34'];
      },
    });
    for (const host of ['other.example.test', 'sub.gateway.example.test', 'example.test']) {
      const client = await connect(port);
      client.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      const body = `egress denied: ${host}:443: the host is not on the egress allowlist\n`;
      expect(await read(client)).toBe(
        `HTTP/1.1 403 Forbidden (egress denied ${host}:443)\r\n` +
          'Connection: close\r\nContent-Type: text/plain; charset=utf-8\r\n' +
          `Content-Length: ${body.length}\r\n\r\n${body}`,
      );
      await closed(client);
    }
    expect(resolved).toBe(0);
    expect(lines[0]).toEqual({
      event: 'denied',
      status: 403,
      source: 'allowlist',
      reason: 'host',
      host: 'other.example.test',
      port: 443,
      client: '127.0.0.1',
    });
    expect(lines.map((l) => [l.reason, l.host])).toEqual([
      ['host', 'other.example.test'],
      ['host', 'sub.gateway.example.test'],
      ['host', 'example.test'],
    ]);
    expect(p.stats().denied).toEqual({ allowlist: 3 });
  });

  it('refuses an allowed host on any port but 443', async () => {
    const { port, lines } = await allowlistProxy({ resolve: async () => ['93.184.216.34'] });
    for (const target of [
      'gateway.example.test:80',
      'git.example.test:22',
      'git.example.test:8443',
    ]) {
      const client = await connect(port);
      client.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
      const response = await read(client);
      expect(response.startsWith(`HTTP/1.1 403 Forbidden (egress denied ${target})\r\n`)).toBe(
        true,
      );
      expect(response).toContain(`egress denied: ${target}: only port 443 is allowed\n`);
      await closed(client);
    }
    expect(lines.map((l) => [l.event, l.status, l.reason, l.port])).toEqual([
      ['denied', 403, 'port', 80],
      ['denied', 403, 'port', 22],
      ['denied', 403, 'port', 8443],
    ]);
  });

  it.each([
    ['loopback', ['127.0.0.1']],
    ['IPv6 loopback', ['::1']],
    ['link-local metadata', ['10.0.0.10', '169.254.169.254']],
    ['a mapped metadata address', ['::ffff:169.254.169.254']],
    ['cloud metadata', ['100.100.100.200']],
    ['IPv6 metadata', ['fd00:ec2::254']],
    ['IPv6 link-local', ['fe80::1']],
    ['the unspecified address', ['0.0.0.0']],
  ])('refuses an allowed host that resolves to %s', async (_name, addresses) => {
    let dialed = 0;
    const { port, lines } = await allowlistProxy({
      resolve: async () => addresses,
      dial: async () => {
        dialed += 1;
        throw new Error('must not dial');
      },
    });
    const client = await connect(port);
    client.write('CONNECT gateway.example.test:443 HTTP/1.1\r\n\r\n');
    const response = await read(client);
    expect(response).toMatch(
      /^HTTP\/1\.1 403 Forbidden \(egress denied gateway\.example\.test:443\)/,
    );
    expect(response).toContain('the host resolves to a refused address');
    expect(dialed).toBe(0);
    expect(lines.at(-1)).toEqual({
      event: 'denied',
      status: 403,
      source: 'allowlist',
      reason: 'private-address',
      host: 'gateway.example.test',
      port: 443,
    });
  });

  it.each([
    [
      'does not resolve',
      {
        resolve: async () => {
          throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        },
      },
      502,
      'unresolved',
    ],
    ['resolves to nothing', { resolve: async () => [] }, 502, 'unresolved'],
    [
      'resolves to a refused address',
      { resolve: async () => ['169.254.169.254'] },
      403,
      'private-address',
    ],
    [
      'does not answer',
      {
        resolve: async () => ['10.0.0.10'],
        dial: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
      502,
      'upstream',
    ],
    ['is over the tunnel limit', { maxTunnels: 0 }, 503, 'limit-total'],
  ] as const)(
    'logs one denied line and no allowed line for a matched host that %s',
    async (_name, overrides, status, reason) => {
      const { port, proxy: p, lines } = await allowlistProxy(overrides);
      const client = await connect(port);
      client.write('CONNECT gateway.example.test:443 HTTP/1.1\r\n\r\n');
      expect(await read(client)).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
      await closed(client);
      expect(lines).toEqual([
        expect.objectContaining({ event: 'denied', status, reason, host: 'gateway.example.test' }),
      ]);
      expect(p.stats()).toMatchObject({ tunnels: { allowlist: 0 }, denied: { allowlist: 1 } });
    },
  );

  it('refuses IP literals and malformed targets, and never logs a host that could carry more', async () => {
    let resolved = 0;
    const { port, lines } = await allowlistProxy({
      resolve: async () => {
        resolved += 1;
        return ['93.184.216.34'];
      },
    });
    for (const target of [
      '10.0.0.10:443',
      'gateway.example.test?token=opaque-value:443',
      'x%40y:443',
    ]) {
      const client = await connect(port);
      client.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
      expect(await read(client)).toMatch(/^HTTP\/1\.1 403 /);
      await closed(client);
    }
    const garbage = await connect(port);
    garbage.write('CONNECT /path?token=opaque-value HTTP/1.1\r\n\r\n');
    expect(await read(garbage)).toMatch(/^HTTP\/1\.1 400 /);
    expect(resolved).toBe(0);
    expect(lines.map((l) => [l.status, l.reason, l.host ?? null])).toEqual([
      [403, 'malformed', '10.0.0.10'],
      [403, 'malformed', null],
      [403, 'malformed', null],
      [400, 'malformed', null],
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/token|opaque|path|%40/);
  });

  it('refuses plain HTTP and logs its host and port but never its path or query', async () => {
    const { port, proxy: p, lines } = await allowlistProxy();
    const client = await connect(port);
    client.write(
      'POST http://gateway.example.test/v1/messages?key=opaque-value HTTP/1.1\r\nHost: gateway.example.test\r\nContent-Length: 0\r\n\r\n',
    );
    const response = await read(client);
    expect(response).toMatch(/^HTTP\/1\.1 405 /);
    expect(response).toContain(
      'egress denied: plain HTTP is not forwarded (gateway.example.test:80)',
    );
    expect(lines).toEqual([
      {
        event: 'denied',
        status: 405,
        source: 'allowlist',
        reason: 'plain-http',
        method: 'POST',
        host: 'gateway.example.test',
        port: 80,
        client: '127.0.0.1',
      },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/messages|key|opaque/);
    expect(p.stats().denied).toEqual({ allowlist: 1 });
  });

  it('logs no header, credential or tunnelled payload', async () => {
    const target = await echoServer();
    const { port, lines } = await allowlistProxy({
      resolve: async () => ['10.0.0.10'],
      dial: (_address, _port, timeout) => defaultDial('127.0.0.1', target, timeout),
    });
    const secrets = [
      'synthetic-proxy-credential',
      'synthetic-bearer-value',
      'synthetic-prompt-text',
    ];
    const client = await connect(port);
    client.write(
      'CONNECT git.example.test:443 HTTP/1.1\r\n' +
        `Proxy-Authorization: Basic ${Buffer.from(`user:${secrets[0]}`).toString('base64')}\r\n` +
        `X-Fixture: ${secrets[1]}\r\n\r\n`,
    );
    expect(await read(client)).toMatch(/^HTTP\/1\.1 200 /);
    client.write(`POST /v1/messages?key=${secrets[1]} HTTP/1.1\r\n\r\n${secrets[2]}`);
    await read(client);
    client.destroy();
    await expect.poll(() => lines.some((l) => l.event === 'tunnel')).toBe(true);
    const logged = JSON.stringify(lines);
    for (const secret of [...secrets, 'messages', 'key=', 'Proxy-Authorization', 'X-Fixture'])
      expect(logged).not.toContain(secret);
  });

  it('limits open tunnels per client and in total', async () => {
    const target = await echoServer();
    const clients = new Map<number, string>();
    const {
      port,
      proxy: p,
      lines,
    } = await allowlistProxy({
      resolve: async () => ['93.184.216.34'],
      dial: (_address, _port, timeout) => defaultDial('127.0.0.1', target, timeout),
      clientOf: (socket) => clients.get(socket.remotePort ?? 0) ?? 'unknown',
      maxTunnelsPerClient: 1,
      maxTunnels: 2,
    });
    const open = async (client: string) => {
      const socket = await connect(port);
      clients.set(socket.localPort ?? 0, client);
      socket.write('CONNECT gateway.example.test:443 HTTP/1.1\r\n\r\n');
      return { socket, answer: await read(socket) };
    };
    const a = await open('10.0.4.1');
    expect(a.answer).toMatch(/^HTTP\/1\.1 200 /);
    const again = await open('10.0.4.1');
    expect(again.answer).toMatch(/^HTTP\/1\.1 503 Service Unavailable \(egress failed /);
    expect(again.answer).toContain('too many open tunnels from this client\n');
    const b = await open('10.0.4.2');
    expect(b.answer).toMatch(/^HTTP\/1\.1 200 /);
    const c = await open('10.0.4.3');
    expect(c.answer).toContain('too many open tunnels in total\n');
    expect(lines.filter((l) => l.event === 'denied').map((l) => [l.status, l.reason])).toEqual([
      [503, 'limit'],
      [503, 'limit-total'],
    ]);
    expect(p.stats().clients).toEqual({ '10.0.4.1': 1, '10.0.4.2': 1 });
    for (const { socket } of [a, b]) socket.destroy();
  });
});

function defaultDial(address: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const timer = setTimeout(() => socket.destroy(new Error('connect timeout')), timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
