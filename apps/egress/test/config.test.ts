import { describe, expect, it } from 'vitest';
import { egressConfigFromEnv } from '../src/config.js';
import { decideAllowlist, decideSandbox, sandboxPolicyFromEnv } from '../src/policy.js';

const SANDBOX: Record<string, string> = {
  EGRESS_MODE: 'sandbox',
  EXECUTOR_EGRESS_HOSTS: 'registry.npmjs.org, Registry-1.Docker.io.',
  EXECUTOR_EGRESS_RUNTIME_HOSTS: 'shop.example.com,registry.npmjs.org',
};

function config(env: Record<string, string | undefined>) {
  return egressConfigFromEnv((name) => env[name]);
}

describe('egressConfigFromEnv', () => {
  it('keeps the subnet policy and its lenient port when EGRESS_MODE is unset or blank', () => {
    for (const mode of [undefined, '', '  ']) {
      const c = config({
        EGRESS_MODE: mode,
        SUPPORT_AGENT_TOOLS_SUBNET: '172.30.21.0/24',
        EGRESS_PROXY_PORT: 'not-a-port',
        // Sandbox-only settings change nothing in the subnet mode.
        EXECUTOR_EGRESS_RUNTIME_HOSTS: 'shop.example.com',
      });
      expect(c.mode).toBe('subnet');
      expect(c.port).toBe(3128);
      if (c.mode !== 'subnet') throw new Error('unreachable');
      expect(c.policy.toolsHosts.has('registry.npmjs.org')).toBe(true);
      expect(c.policy.toolsHosts.has('shop.example.com')).toBe(false);
    }
    expect(config({ EGRESS_PROXY_PORT: '8080' }).port).toBe(8080);
  });

  it('keeps the sandbox allowlist free of the page reader host', () => {
    const c = config({
      ...SANDBOX,
      NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
      NATIVE_WEB_FETCH_BASE_URL: 'https://reader.example.org/v1beta',
    });
    if (c.mode !== 'sandbox') throw new Error('unreachable');
    for (const host of ['generativelanguage.googleapis.com', 'reader.example.org'])
      expect(decideSandbox(c.policy, host, 443)).toEqual({ allow: false, reason: 'host' });
  });

  it('builds the sandbox allowlist from both lists on the default port 3128', () => {
    const c = config(SANDBOX);
    expect(c.mode).toBe('sandbox');
    expect(c.port).toBe(3128);
    if (c.mode !== 'sandbox') throw new Error('unreachable');
    expect([...c.policy.hosts]).toEqual([
      ['registry.npmjs.org', 'build'],
      ['registry-1.docker.io', 'build'],
      // A host on both lists is reported as build.
      ['shop.example.com', 'runtime'],
    ]);
    expect(config({ ...SANDBOX, EGRESS_PROXY_PORT: ' 8443 ' }).port).toBe(8443);
  });

  it('reads the tunnel limits per client and in total, with defaults 256 and 1024', () => {
    const limits = (env: Record<string, string>) => {
      const c = config({ ...SANDBOX, ...env });
      if (c.mode !== 'sandbox') throw new Error('unreachable');
      return c.tunnels;
    };
    expect(limits({})).toEqual({ perClient: 256, total: 1024 });
    expect(limits({ EGRESS_MAX_TUNNELS_PER_CLIENT: ' 64 ', EGRESS_MAX_TUNNELS: '512' })).toEqual({
      perClient: 64,
      total: 512,
    });
    expect(
      limits({ EGRESS_MAX_TUNNELS_PER_CLIENT: '\t32\n', EGRESS_MAX_TUNNELS: '\r\n128 ' }),
    ).toEqual({ perClient: 32, total: 128 });
    for (const bad of ['', '   ', '0', '-1', 'many', '70000', '256oops', '1.5', '1e3', '+8', '6 4'])
      expect(limits({ EGRESS_MAX_TUNNELS_PER_CLIENT: bad, EGRESS_MAX_TUNNELS: bad }), bad).toEqual({
        perClient: 256,
        total: 1024,
      });
    expect('tunnels' in config({ EGRESS_MAX_TUNNELS: '8' })).toBe(false);
  });

  it('accepts either list alone', () => {
    const build = config({ EGRESS_MODE: 'sandbox', EXECUTOR_EGRESS_HOSTS: 'pypi.org' });
    const runtime = config({ EGRESS_MODE: 'sandbox', EXECUTOR_EGRESS_RUNTIME_HOSTS: 'a.example' });
    if (build.mode !== 'sandbox' || runtime.mode !== 'sandbox') throw new Error('unreachable');
    expect([...build.policy.hosts]).toEqual([['pypi.org', 'build']]);
    expect([...runtime.policy.hosts]).toEqual([['a.example', 'runtime']]);
  });

  it.each([
    [
      { EGRESS_MODE: 'subnet' },
      'EGRESS_MODE: unknown mode "subnet"; expected sandbox, allowlist or unset',
    ],
    [
      { EGRESS_MODE: 'Sandbox!' },
      'EGRESS_MODE: unknown mode; expected sandbox, allowlist or unset',
    ],
    [
      { EGRESS_MODE: 'sandbox' },
      'EGRESS_MODE=sandbox needs at least one host in EXECUTOR_EGRESS_HOSTS or EXECUTOR_EGRESS_RUNTIME_HOSTS',
    ],
    [
      { EGRESS_MODE: 'sandbox', EXECUTOR_EGRESS_HOSTS: ' , ', EXECUTOR_EGRESS_RUNTIME_HOSTS: '' },
      'EGRESS_MODE=sandbox needs at least one host',
    ],
    [
      { ...SANDBOX, EXECUTOR_EGRESS_HOSTS: 'registry.npmjs.org,localhost' },
      'EXECUTOR_EGRESS_HOSTS: "localhost" is not a host name',
    ],
    [
      { ...SANDBOX, EXECUTOR_EGRESS_RUNTIME_HOSTS: '10.0.0.1' },
      'EXECUTOR_EGRESS_RUNTIME_HOSTS: "10.0.0.1" is not a host name',
    ],
    [
      { ...SANDBOX, EXECUTOR_EGRESS_RUNTIME_HOSTS: '*.example.com' },
      'EXECUTOR_EGRESS_RUNTIME_HOSTS: "*.example.com" is not a host name',
    ],
    [{ ...SANDBOX, EGRESS_PROXY_PORT: '0' }, 'EGRESS_PROXY_PORT: not a port (1-65535)'],
    [{ ...SANDBOX, EGRESS_PROXY_PORT: '65536' }, 'EGRESS_PROXY_PORT: not a port'],
    [{ ...SANDBOX, EGRESS_PROXY_PORT: '3128abc' }, 'EGRESS_PROXY_PORT: not a port'],
  ])('refuses startup: %j', (env, message) => {
    expect(() => config(env)).toThrow(message);
  });

  it('never echoes an entry that could carry more than a host name', () => {
    const secret = 'https://user:s3cret@registry.example.com/path?token=x';
    let message = '';
    try {
      config({ EGRESS_MODE: 'sandbox', EXECUTOR_EGRESS_HOSTS: `pypi.org,${secret}` });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('EXECUTOR_EGRESS_HOSTS: entry 2 is not a host name');
  });
});

describe('EGRESS_CONNECT_PASSTHROUGH', () => {
  const policy = (value: string) => {
    const c = config({ ...SANDBOX, EGRESS_CONNECT_PASSTHROUGH: value });
    if (c.mode !== 'sandbox') throw new Error('unreachable');
    return c.policy.passthrough;
  };

  it('maps admitted hosts of either list to an upstream host name or IPv4 address and port', () => {
    expect([
      ...policy(
        ' Registry.npmjs.org.=registry-proxy.tools.svc.cluster.local:8443 , shop.example.com=10.43.0.7:443',
      ),
    ]).toEqual([
      ['registry.npmjs.org', { host: 'registry-proxy.tools.svc.cluster.local', port: 8443 }],
      ['shop.example.com', { host: '10.43.0.7', port: 443 }],
    ]);
    // A single-label Service name is an upstream too.
    expect([...policy('registry.npmjs.org=registry-proxy:8443')]).toEqual([
      ['registry.npmjs.org', { host: 'registry-proxy', port: 8443 }],
    ]);
    expect([...policy('')]).toEqual([]);
    expect([...policy(' , ')]).toEqual([]);
  });

  it.each([
    ['registry.npmjs.org', 'entry 1 is not <host>=<upstream>:<port>'],
    ['registry.npmjs.org=registry-proxy', 'entry 1 is not <host>=<upstream>:<port>'],
    ['registry.npmjs.org=https://registry-proxy:8443', 'entry 1 is not <host>=<upstream>:<port>'],
    ['registry.npmjs.org=registry-proxy:8443:1', 'entry 1 is not <host>=<upstream>:<port>'],
    ['registry.npmjs.org=[::1]:8443', 'entry 1 is not <host>=<upstream>:<port>'],
    ['*.npmjs.org=registry-proxy:8443', 'entry 1 does not name a host'],
    ['10.0.0.1=registry-proxy:8443', 'entry 1 does not name a host'],
    [
      'pypi.org=registry-proxy:8443',
      '"pypi.org" is not in EXECUTOR_EGRESS_HOSTS or EXECUTOR_EGRESS_RUNTIME_HOSTS',
    ],
    ['registry.npmjs.org=a:1,Registry.npmjs.org=b:2', '"registry.npmjs.org" is mapped twice'],
    ['registry.npmjs.org=-bad-:8443', 'entry 1 has no valid upstream host name or IPv4 address'],
    ['registry.npmjs.org=1.2.3:8443', 'entry 1 has no valid upstream host name or IPv4 address'],
    ['registry.npmjs.org=registry-proxy:0', 'entry 1 has no valid port (1-65535)'],
    ['registry.npmjs.org=registry-proxy:65536', 'entry 1 has no valid port (1-65535)'],
  ])('refuses startup: %s', (value, message) => {
    expect(() => policy(value)).toThrow(`EGRESS_CONNECT_PASSTHROUGH: ${message}`);
  });

  it('refuses startup in the subnet mode', () => {
    expect(() =>
      config({ EGRESS_CONNECT_PASSTHROUGH: 'registry.npmjs.org=registry-proxy:8443' }),
    ).toThrow('EGRESS_CONNECT_PASSTHROUGH needs EGRESS_MODE=sandbox');
    expect(config({ EGRESS_CONNECT_PASSTHROUGH: ' ' }).mode).toBe('subnet');
  });

  it('never echoes an entry that could carry more than a host name', () => {
    expect(() => policy('https://user:s3cret@x.example/?t=1=registry-proxy:8443')).toThrow(
      'EGRESS_CONNECT_PASSTHROUGH: entry 1 is not <host>=<upstream>:<port>',
    );
  });
});

describe('decideSandbox', () => {
  const policy = sandboxPolicyFromEnv((name) => SANDBOX[name]);

  it('admits each list on 443 and names the list', () => {
    expect(decideSandbox(policy, 'registry.npmjs.org', 443)).toEqual({
      allow: true,
      list: 'build',
    });
    expect(decideSandbox(policy, 'Shop.Example.com.', 443)).toEqual({
      allow: true,
      list: 'runtime',
    });
  });

  it('refuses other ports, other hosts and non-host targets', () => {
    expect(decideSandbox(policy, 'shop.example.com', 80)).toEqual({ allow: false, reason: 'port' });
    expect(decideSandbox(policy, 'shop.example.com', 8443)).toEqual({
      allow: false,
      reason: 'port',
    });
    expect(decideSandbox(policy, 'example.org', 443)).toEqual({ allow: false, reason: 'host' });
    // No suffix matching: a subdomain of an admitted host is another host.
    expect(decideSandbox(policy, 'evil.registry.npmjs.org', 443)).toEqual({
      allow: false,
      reason: 'host',
    });
    expect(decideSandbox(policy, '169.254.169.254', 443)).toEqual({
      allow: false,
      reason: 'malformed',
    });
  });
});

describe('EGRESS_MODE=allowlist', () => {
  const ALLOWLIST: Record<string, string> = {
    EGRESS_MODE: 'allowlist',
    EGRESS_ALLOWED_HOSTS: ' Gateway.Example.Test. , git.example.test,gateway.example.test',
  };

  it('builds one exact-host allowlist with the strict port and the tunnel limits', () => {
    const c = config(ALLOWLIST);
    if (c.mode !== 'allowlist') throw new Error('unreachable');
    expect([...c.policy.hosts]).toEqual(['gateway.example.test', 'git.example.test']);
    expect(c.port).toBe(3128);
    expect(c.tunnels).toEqual({ perClient: 256, total: 1024 });
    const tuned = config({
      ...ALLOWLIST,
      EGRESS_PROXY_PORT: '8080',
      EGRESS_MAX_TUNNELS_PER_CLIENT: '64',
      EGRESS_MAX_TUNNELS: '128',
    });
    if (tuned.mode !== 'allowlist') throw new Error('unreachable');
    expect(tuned.port).toBe(8080);
    expect(tuned.tunnels).toEqual({ perClient: 64, total: 128 });
  });

  it('decides by exact host on port 443 only', () => {
    const c = config(ALLOWLIST);
    if (c.mode !== 'allowlist') throw new Error('unreachable');
    expect(decideAllowlist(c.policy, 'GATEWAY.example.test.', 443)).toEqual({ allow: true });
    expect(decideAllowlist(c.policy, 'gateway.example.test', 80)).toEqual({
      allow: false,
      reason: 'port',
    });
    for (const host of ['api.gateway.example.test', 'example.test', 'other.example.test'])
      expect(decideAllowlist(c.policy, host, 443), host).toEqual({ allow: false, reason: 'host' });
    for (const host of ['10.0.0.1', 'localhost', '', 'a b.example'])
      expect(decideAllowlist(c.policy, host, 443), host).toEqual({
        allow: false,
        reason: 'malformed',
      });
  });

  // Numeric IPv4 forms a resolver or URL parser reads as an address, never as a DNS name.
  const NUMERIC_HOSTS = [
    '0xc0.0x00.0x02.0x01', // hex
    '0xC0.0xA8.0x00.0x01', // hex, upper case
    '0300.0250.0.1', // octal
    '3221225985', // a single number
    '0xc0000201', // a single hex number
    '192.168.1', // shortened
    '192.0x01', // shortened, hex
    '0300.168.0x0.1', // mixed
    'a.0x', // an empty hex label
    'a.09', // an invalid octal label
  ];

  it('refuses numeric IPv4 forms at CONNECT admission', () => {
    const c = config(ALLOWLIST);
    if (c.mode !== 'allowlist') throw new Error('unreachable');
    for (const host of NUMERIC_HOSTS)
      expect(decideAllowlist(c.policy, host, 443), host).toEqual({
        allow: false,
        reason: 'malformed',
      });
  });

  it('refuses numeric IPv4 forms in the allowlist and keeps names that only contain digits', () => {
    for (const host of NUMERIC_HOSTS)
      expect(() => config({ ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: host }), host).toThrow(
        /^EGRESS_ALLOWED_HOSTS: .* is not a host name$/,
      );
    const c = config({
      ...ALLOWLIST,
      EGRESS_ALLOWED_HOSTS: '0x7f.example.test,123.example.test,1password.example',
    });
    if (c.mode !== 'allowlist') throw new Error('unreachable');
    expect([...c.policy.hosts]).toEqual([
      '0x7f.example.test',
      '123.example.test',
      '1password.example',
    ]);
  });

  it.each([
    [
      { EGRESS_MODE: 'allowlist' },
      'EGRESS_MODE=allowlist needs at least one host in EGRESS_ALLOWED_HOSTS',
    ],
    [
      { ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: ' , ' },
      'EGRESS_MODE=allowlist needs at least one host',
    ],
    [
      { ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: 'gateway.example.test,*.example.test' },
      'EGRESS_ALLOWED_HOSTS: "*.example.test" is not a host name',
    ],
    [
      { ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: '10.0.0.10' },
      'EGRESS_ALLOWED_HOSTS: "10.0.0.10" is not a host name',
    ],
    [
      { ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: 'gateway' },
      'EGRESS_ALLOWED_HOSTS: "gateway" is not a host name',
    ],
    [
      { ...ALLOWLIST, EGRESS_ALLOWED_HOSTS: 'gateway.example.test:443' },
      'EGRESS_ALLOWED_HOSTS: entry 1 is not a host name',
    ],
    [{ ...ALLOWLIST, EGRESS_PROXY_PORT: 'http' }, 'EGRESS_PROXY_PORT: not a port (1-65535)'],
    [{ ...ALLOWLIST, EGRESS_PROXY_PORT: '70000' }, 'EGRESS_PROXY_PORT: not a port'],
    [
      { ...ALLOWLIST, EXECUTOR_EGRESS_HOSTS: 'registry.npmjs.org' },
      'EXECUTOR_EGRESS_HOSTS is a sandbox mode setting; EGRESS_MODE=allowlist does not use it',
    ],
    [
      { ...ALLOWLIST, EXECUTOR_EGRESS_RUNTIME_HOSTS: 'shop.example.com' },
      'EXECUTOR_EGRESS_RUNTIME_HOSTS is a sandbox mode setting',
    ],
    [
      { ...ALLOWLIST, EGRESS_CONNECT_PASSTHROUGH: 'gateway.example.test=upstream:8443' },
      'EGRESS_CONNECT_PASSTHROUGH is a sandbox mode setting',
    ],
    [
      { EGRESS_ALLOWED_HOSTS: 'gateway.example.test' },
      'EGRESS_ALLOWED_HOSTS needs EGRESS_MODE=allowlist',
    ],
    [
      { ...SANDBOX, EGRESS_ALLOWED_HOSTS: 'gateway.example.test' },
      'EGRESS_ALLOWED_HOSTS needs EGRESS_MODE=allowlist',
    ],
    [{ ...ALLOWLIST, EGRESS_MODE: 'Allowlist' }, 'EGRESS_MODE: unknown mode "Allowlist"'],
  ])('refuses startup: %j', (env, message) => {
    expect(() => config(env)).toThrow(message);
  });

  it('never echoes an entry that could carry more than a host name', () => {
    let message = '';
    try {
      config({
        ...ALLOWLIST,
        EGRESS_ALLOWED_HOSTS: 'gateway.example.test,https://user:s3cret@git.example.test/?token=x',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('EGRESS_ALLOWED_HOSTS: entry 2 is not a host name');
  });
});
