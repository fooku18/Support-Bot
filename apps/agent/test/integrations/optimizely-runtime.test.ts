import { afterEach, describe, expect, it } from 'vitest';
import {
  CliInstanceRegistry,
  handleOptimizely,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import { optimizelyCredentialFingerprint } from '../../src/integrations/optimizely/optimizely-provider.js';
import {
  OPTIMIZELY_ADAPTER,
  OPTIMIZELY_CONTRACT_VERSION,
} from '../../src/integrations/optimizely/optimizely-operations.js';
import type {
  SyncedToolInstance,
  ToolInstanceStatusReport,
} from '../../src/integrations/tools/tool-instances.js';
import { fakeOptimizely } from './helpers/optimizely-api.js';

const TEAM = 'T0TEAM1';
const ID = 'ti_0000000000000009';
const TOKEN = '2:optimizely-held-token-123456';

function optimizelyInstance(
  overrides: Partial<SyncedToolInstance<'optimizely'>> = {},
): SyncedToolInstance<'optimizely'> {
  return {
    id: ID,
    teamId: TEAM,
    kind: 'optimizely',
    label: 'Optimizely (test)',
    host: 'api.optimizely.com',
    settings: {},
    credentialVersion: 1,
    hasCredential: true,
    ...overrides,
  };
}

async function harness(api = fakeOptimizely(), instance = optimizelyInstance()) {
  const reports: ToolInstanceStatusReport[] = [];
  const secretCalls: string[] = [];
  const registry = new CliInstanceRegistry({
    admitted: {
      gitlab: new Set(),
      atlassian: new Set(),
      datadog: new Set(),
      cloudflare: new Set(),
    },
    secret: async (instanceId) => {
      secretCalls.push(instanceId);
      return { credential: TOKEN, credentialVersion: 1 };
    },
    report: async (statuses) => {
      reports.push(...statuses);
    },
    optimizelyFetch: api.fetchImpl,
    readinessRetry: { attempts: 1, retryDelayMs: 0 },
  });
  setInstanceRegistry(registry);
  await registry.apply(new Map([[ID, instance]]));
  await registry.probe(ID);
  return { registry, reports, secretCalls, api };
}

const BINDING = {
  adapter: OPTIMIZELY_ADAPTER,
  contractVersion: OPTIMIZELY_CONTRACT_VERSION,
  credentialFingerprint: optimizelyCredentialFingerprint(TOKEN),
};

function request(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: ID,
    teamId: TEAM,
    operation: 'flag',
    operationArgs: {
      kind: 'flag',
      flagKey: 'shop_banner',
      environment: 'production',
      project: 'Shop',
    },
    binding: BINDING,
    timeoutMs: 10_000,
    maxOutputBytes: 48_000,
    ...overrides,
  };
}

afterEach(() => {
  setInstanceRegistry(null);
});

describe('cli-runtime Optimizely instances', () => {
  it('blocks an instance on another host: no secret, no request', async () => {
    const api = fakeOptimizely();
    const h = await harness(api, optimizelyInstance({ host: 'evil.example' }));
    expect(h.secretCalls).toEqual([]);
    expect(api.seen).toEqual([]);
    expect(h.reports[0]).toMatchObject({
      state: 'blocked',
      detail: 'host not admitted: evil.example is not api.optimizely.com',
    });
  });

  it('probes, reports ready and exposes only sanitized readiness', async () => {
    const h = await harness();
    expect(h.reports.at(-1)).toMatchObject({ instanceId: ID, state: 'ready' });
    const status = h.registry.statuses()[0]!;
    expect(status.optimizely).toMatchObject({
      ready: true,
      credentialFingerprint: BINDING.credentialFingerprint,
    });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(h.registry.secrets()).toContain(TOKEN);
  });

  it('serves a bound read with only GET requests and redacts the token', async () => {
    const h = await harness(
      fakeOptimizely({
        '/flags/v1/projects/1001/flags/shop_banner/variations': () =>
          new Response(
            JSON.stringify({ items: [{ key: 'a', variables: { v: { value: TOKEN } } }] }),
          ),
      }),
    );
    const result = await handleOptimizely(request());
    expect(result.status).toBe('completed');
    expect(result.output).not.toContain(TOKEN);
    expect(result.output).toContain('[redacted]');
    expect(h.api.seen.every((r) => r.method === 'GET' && !r.hasBody)).toBe(true);
    expect(h.api.seen.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it.each([
    ['an unknown transport field', { method: 'PATCH' }],
    ['another workspace', { teamId: 'T0OTHER' }],
    ['an unknown operation', { operation: 'archive' }],
    ['a crafted key', { operationArgs: { kind: 'flag', flagKey: 'f/archive' } }],
    [
      'an argument of another operation',
      { operation: 'changes', operationArgs: { kind: 'flag', flagKey: 'f' } },
    ],
    [
      'a project outside the allowlist',
      {
        operationArgs: { kind: 'flag', flagKey: 'f', project: '1003' },
      },
    ],
    ['another credential', { binding: { ...BINDING, credentialFingerprint: 'b'.repeat(16) } }],
    ['an extra binding key', { binding: { ...BINDING, host: 'evil.example' } }],
    ['unbounded execution', { maxOutputBytes: 10_000_000 }],
  ])('refuses %s without a request', async (_label, overrides) => {
    const h = await harness();
    const before = h.api.seen.length;
    const result = await handleOptimizely(request(overrides));
    expect(result.status).toBe('not_run');
    expect(h.api.seen.length).toBe(before);
  });
});
