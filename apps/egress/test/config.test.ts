import { describe, expect, it } from 'vitest';
import { egressConfigFromEnv } from '../src/config.js';
import { decideSandbox, sandboxPolicyFromEnv } from '../src/policy.js';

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
    [{ EGRESS_MODE: 'subnet' }, 'EGRESS_MODE: unknown mode "subnet"; expected sandbox or unset'],
    [{ EGRESS_MODE: 'Sandbox!' }, 'EGRESS_MODE: unknown mode; expected sandbox or unset'],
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
