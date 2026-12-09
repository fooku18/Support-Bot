import { afterEach, describe, expect, it } from 'vitest';
import {
  CliInstanceRegistry,
  handleOpsgenie,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import { opsgenieCredentialFingerprint } from '../../src/integrations/opsgenie/opsgenie-provider.js';
import {
  OPSGENIE_ADAPTER,
  OPSGENIE_CONTRACT_VERSION,
} from '../../src/integrations/opsgenie/opsgenie-operations.js';
import type {
  SyncedToolInstance,
  ToolInstanceStatusReport,
} from '../../src/integrations/tools/tool-instances.js';
import { ALERT_TINY, fakeOpsgenie } from './helpers/opsgenie-api.js';

const TEAM = 'T0TEAM1';
const ID = 'ti_000000000000000a';
const KEY = 'opsgenie-held-key-123456';

function opsgenieInstance(
  overrides: Partial<SyncedToolInstance<'opsgenie'>> = {},
): SyncedToolInstance<'opsgenie'> {
  return {
    id: ID,
    teamId: TEAM,
    kind: 'opsgenie',
    label: 'Opsgenie (test)',
    host: 'api.opsgenie.com',
    settings: {},
    credentialVersion: 1,
    hasCredential: true,
    ...overrides,
  };
}

async function harness(api = fakeOpsgenie(), instance = opsgenieInstance()) {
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
      return { credential: KEY, credentialVersion: 1 };
    },
    report: async (statuses) => {
      reports.push(...statuses);
    },
    opsgenieFetch: api.fetchImpl,
    readinessRetry: { attempts: 1, retryDelayMs: 0 },
  });
  setInstanceRegistry(registry);
  await registry.apply(new Map([[ID, instance]]));
  await registry.probe(ID);
  return { registry, reports, secretCalls, api };
}

const BINDING = {
  adapter: OPSGENIE_ADAPTER,
  contractVersion: OPSGENIE_CONTRACT_VERSION,
  credentialFingerprint: opsgenieCredentialFingerprint(KEY),
};

function request(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: ID,
    teamId: TEAM,
    operation: 'alertStatus',
    operationArgs: { kind: 'alertStatus', alert: ALERT_TINY },
    binding: BINDING,
    timeoutMs: 10_000,
    maxOutputBytes: 48_000,
    ...overrides,
  };
}

afterEach(() => {
  setInstanceRegistry(null);
});

describe('cli-runtime Opsgenie instances', () => {
  it('blocks an instance on another host: no secret, no request', async () => {
    const api = fakeOpsgenie();
    const h = await harness(api, opsgenieInstance({ host: 'api.eu.opsgenie.com' }));
    expect(h.secretCalls).toEqual([]);
    expect(api.seen).toEqual([]);
    expect(h.reports[0]).toMatchObject({
      state: 'blocked',
      detail: 'host not admitted: api.eu.opsgenie.com is not api.opsgenie.com',
    });
  });

  it('probes, reports ready and exposes only sanitized readiness', async () => {
    const h = await harness();
    expect(h.reports.at(-1)).toMatchObject({ instanceId: ID, state: 'ready' });
    const status = h.registry.statuses()[0]!;
    expect(status.opsgenie).toMatchObject({
      ready: true,
      credentialFingerprint: BINDING.credentialFingerprint,
    });
    expect(JSON.stringify(status)).not.toContain(KEY);
    expect(h.registry.secrets()).toContain(KEY);
  });

  it('serves a bound read with only GET requests and redacts the key', async () => {
    const h = await harness(
      fakeOpsgenie({
        '/v2/teams': () =>
          new Response(
            JSON.stringify({
              data: [{ id: '11111111-1111-4111-8111-111111111111', name: `leak ${KEY}` }],
            }),
          ),
      }),
    );
    const result = await handleOpsgenie(request());
    expect(result.status).toBe('completed');
    expect(result.output).not.toContain(KEY);
    expect(result.output).toContain('[redacted]');
    expect(() => JSON.parse(result.output)).not.toThrow();
    expect(h.api.seen.every((r) => r.method === 'GET' && !r.hasBody)).toBe(true);
    expect(h.api.seen.every((r) => r.authorization === `GenieKey ${KEY}`)).toBe(true);
  });

  it.each([
    ['an unknown transport field', { method: 'POST' }],
    ['another workspace', { teamId: 'T0OTHER' }],
    ['an unknown operation', { operation: 'acknowledge' }],
    ['a crafted alert', { operationArgs: { kind: 'alertStatus', alert: '../v2/users' } }],
    [
      'an extra argument',
      { operationArgs: { kind: 'alertStatus', alert: '1', path: '/v2/users' } },
    ],
    [
      'an argument of another operation',
      { operation: 'routing', operationArgs: { kind: 'alertStatus', alert: '1' } },
    ],
    ['another credential', { binding: { ...BINDING, credentialFingerprint: 'b'.repeat(16) } }],
    ['an extra binding key', { binding: { ...BINDING, host: 'evil.example' } }],
    ['unbounded execution', { maxOutputBytes: 10_000_000 }],
  ])('refuses %s without a request', async (_label, overrides) => {
    const h = await harness();
    const before = h.api.seen.length;
    const result = await handleOpsgenie(request(overrides));
    expect(result.status).toBe('not_run');
    expect(h.api.seen.length).toBe(before);
  });
});
