import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { mcpDestinationPolicy } from '../../../egress/src/mcp-destination.js';
import { McpRuntime, partitionDiscovery } from '../../../tool-runtime/src/mcp-runtime.js';
import type { McpServerConfig, McpServerStatus } from '../../src/contracts/mcp-servers.js';
import { fakeDatadog } from './helpers/datadog-mcp.js';

const base: McpServerConfig = {
  id: 'a'.repeat(24),
  teamId: 'T1',
  slug: 'example',
  label: 'Example',
  endpoint: 'https://first.example/mcp',
  endpointRevision: 1,
  configRevision: 1,
  grantGeneration: 1,
  mode: 'auto',
  allowed: [],
  denied: [],
};
function fixture(onReport?: () => void) {
  let config = { ...base },
    enabled = false,
    ready = false,
    assigned = true;
  const token = () => 'fixture-token-for-' + config.endpointRevision;
  const tool = {
    name: 'read_info',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object' },
  };
  const peer = fakeDatadog({ tools: [tool] });
  const reports: McpServerStatus[] = [];
  let releases = 0;
  const admin = async <T>(path: string, body?: unknown): Promise<T> => {
    if (path === '/internal/mcp-servers') return { enabled, servers: enabled ? [config] : [] } as T;
    if (path === '/internal/config')
      return {
        toolAssignments: [
          {
            teamId: 'T1',
            channelId: 'C1',
            skillIds: ['sk-0000000000000001'],
            mcpServers: assigned
              ? [
                  {
                    ...config,
                    endpointDigest: createHash('sha256').update(config.endpoint).digest('hex'),
                    ready,
                  },
                ]
              : [],
          },
        ],
        skills: [
          {
            id: 'sk-0000000000000001',
            teamId: 'T1',
            slug: 'triage',
            description: 'Triage checklist',
            instructions: 'Check metrics first.',
          },
        ],
      } as T;
    if (path.endsWith('/status')) onReport?.();
    if (!enabled || (body as McpServerStatus).configRevision !== config.configRevision)
      throw Error('stale status');
    if (path.endsWith('/access-token')) {
      releases++;
      return { ...config, accessToken: token() } as T;
    }
    if (path.endsWith('/status')) {
      const report = body as McpServerStatus;
      reports.push(report);
      ready = report.ready;
      return {} as T;
    }
    throw Error('unexpected path');
  };
  const factory = vi.fn(async () => ({ fetchImpl: peer.fetchImpl, close: async () => {} }));
  const runtime = new McpRuntime(admin, factory);
  return {
    runtime,
    peer,
    reports,
    factory,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    unassign: () => {
      assigned = false;
    },
    move: () => {
      config = {
        ...config,
        endpoint: 'https://second.example/mcp',
        configRevision: 2,
        endpointRevision: 2,
        grantGeneration: 2,
      };
      ready = false;
    },
    releases: () => releases,
  };
}
it('retains the credential acquired for a binding after its entry is retired', async () => {
  const f = fixture();
  const retained = new Set<string>();
  const guard = f.runtime.responseGuard(retained);
  const collision = { output: 'fixture-token-for-1' };
  expect(guard(collision)).toBe(true);
  f.setEnabled(true);
  expect(await f.runtime.catalog('T1', 'C1', base.id, retained)).toMatchObject({ ready: true });
  expect(f.releases()).toBe(1);

  f.setEnabled(false);
  await f.runtime.tick();
  expect(f.runtime.responseGuard()(collision)).toBe(true);
  expect(guard(collision)).toBe(false);
  expect(guard({ output: '42' })).toBe(true);
});
it('gates discovery, pins calls and discards the old endpoint credential', async () => {
  const f = fixture();
  const catalog = () => f.runtime.catalog('T1', 'C1', base.id);
  await f.runtime.tick();
  expect(await catalog()).toBeNull();
  expect(f.factory).not.toHaveBeenCalled();
  expect(f.releases()).toBe(0);
  f.setEnabled(true);
  await f.runtime.tick();
  const first = await catalog();
  expect(first?.tools.map((t) => t.name)).toEqual(['read_info']);
  expect(f.releases()).toBe(1);
  const body = {
    ...first,
    teamId: 'T1',
    channelId: 'C1',
    serverId: base.id,
    name: 'read_info',
    arguments: {},
  };
  const call = (patch: Record<string, unknown> = {}) =>
    f.runtime.call({ ...body, ...patch }, new AbortController().signal);
  expect(await call()).toMatchObject({ status: 'completed' });
  for (const key of ['endpointDigest', 'endpointRevision', 'grantGeneration', 'toolCatalogHash'])
    expect(await call({ [key]: 'wrong' })).toMatchObject({ status: 'not_run' });
  f.move();
  expect(await call()).toMatchObject({ status: 'not_run' });
  expect(f.releases()).toBe(2);
  expect(
    f.peer.seen
      .filter((r) => r.url === 'https://second.example/mcp')
      .every((r) => r.authorization === 'Bearer fixture-token-for-2'),
  ).toBe(true);
  expect(f.reports.map((r) => r.configRevision)).toEqual([1, 2]);
  f.unassign();
  expect(await catalog()).toBeNull();
  f.setEnabled(false);
  const count = f.peer.seen.length;
  await f.runtime.tick();
  expect(await call()).toMatchObject({ status: 'not_run' });
  expect(f.peer.seen).toHaveLength(count);
});
it('excludes a Custom tool whose output schema drifted while retaining its current inventory', () => {
  const raw = {
    name: 'read_info',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
  };
  const original = partitionDiscovery([raw], base, (s) => s);
  const config = {
    ...base,
    mode: 'custom' as const,
    allowed: [{ name: raw.name, schemaHash: original.inventory[0]!.schemaHash! }],
  };
  expect(partitionDiscovery([raw], config, (s) => s).catalog.tools).toHaveLength(1);
  const changed = partitionDiscovery(
    [{ ...raw, outputSchema: { type: 'object', additionalProperties: false } }],
    config,
    (s) => s,
  );
  expect(changed.catalog.tools).toHaveLength(0);
  expect(changed.inventory[0]?.schemaHash).not.toBe(config.allowed[0]?.schemaHash);
});

it('keeps a catalog unavailable when admin rejects a stale discovery report', async () => {
  const f = fixture(() => f.move());
  f.setEnabled(true);
  await expect(f.runtime.tick()).rejects.toThrow('stale status');
  expect(f.reports).toEqual([]);
  expect(f.peer.seen.some((r) => (r.body as { method?: string })?.method === 'tools/call')).toBe(
    false,
  );
});
it.each(['mesh_routed', 'publicAddress'] as const)(
  'reports %s before requesting a Bearer',
  async (failure) => {
    const f = fixture();
    f.setEnabled(true);
    f.factory.mockImplementationOnce(async () => {
      const policy = mcpDestinationPolicy({ MCP_MESH_ROUTED_HOSTS: '*.mesh.example' });
      await policy.resolve(
        failure === 'mesh_routed' ? 'router.mesh.example' : '10.0.0.1.nip.io',
        async () => [{ address: '10.0.0.1', family: 4 }],
      );
      throw Error('unexpected accepted address');
    });
    await f.runtime.tick();
    expect(f.releases()).toBe(0);
    expect(f.reports).toMatchObject([
      { ready: false, detail: failure, checks: { publicAddress: 'failed' } },
    ]);
    expect(await f.runtime.catalog('T1', 'C1', base.id)).toMatchObject({
      ready: false,
      tools: [],
      toolCatalogHash: null,
    });
    expect(f.peer.seen).toHaveLength(0);
  },
);
