import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import contract from '../../../../tests/fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { mcpDestinationPolicy } from '../../../egress/src/mcp-destination.js';
import { confirmationRequired } from '../../../tool-runtime/src/mcp-confirmation.js';
import { McpRuntime, partitionDiscovery } from '../../../tool-runtime/src/mcp-runtime.js';
import { verifyMcpServer } from '../../src/application/bindings/mcp.js';
import { mcpCatalogHash } from '../../src/integrations/mcp/mcp-client.js';
import type {
  AssignedMcpServer,
  McpServerConfig,
  McpServerStatus,
} from '../../src/contracts/mcp-servers.js';
import { fakeDatadog, type FakeTool } from './helpers/datadog-mcp.js';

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
const TODAY = { day: '2026-12-30', resetsAt: '2026-12-31T00:00:00Z' };
function fixture(
  onReport?: () => void,
  answer?: (name: string, args: Record<string, unknown>) => unknown,
) {
  let config: McpServerConfig = { ...base },
    enabled = false,
    ready = false,
    assigned = true;
  const token = () => 'fixture-token-for-' + config.endpointRevision;
  const upstream: FakeTool[] = [
    {
      name: 'read_info',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object' },
    },
  ];
  const peer = fakeDatadog({ tools: upstream, pageSize: 10, ...(answer && { call: answer }) });
  const reports: McpServerStatus[] = [];
  let releases = 0;
  /** What the settings service answers to a reservation, and every request about one. */
  const counts = {
    reserve: async (): Promise<unknown> => ({ refused: null, ...TODAY }),
    release: async (): Promise<unknown> => ({ ok: true }),
    seen: [] as { path: string; body: unknown }[],
  };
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
    const call = /^\/internal\/mcp-servers\/a{24}\/(reserve|release)-call$/.exec(path)?.[1];
    if (call) {
      counts.seen.push({ path: call, body });
      return (await counts[call as 'reserve' | 'release']()) as T;
    }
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
    counts,
    peer,
    reports,
    factory,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    upstream,
    configure: (patch: Partial<McpServerConfig>) => {
      config = {
        ...config,
        ...patch,
        configRevision: config.configRevision + 1,
        grantGeneration: config.grantGeneration + 1,
      };
      ready = false;
    },
    write: (whenToUse: Record<string, string>) => {
      config = { ...config, whenToUse };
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
it('serves new "When to use" texts at once, on the same connection and catalog hash', async () => {
  const f = fixture();
  f.setEnabled(true);
  await f.runtime.tick();
  const catalog = async () => (await f.runtime.catalog('T1', 'C1', base.id))!;
  const before = await catalog();
  expect(before.tools[0]).toMatchObject({ name: 'read_info', whenToUse: undefined });
  f.write({ read_info: 'First text.', constructor: 'Not a tool here.' });
  expect((await catalog()).tools).toEqual([{ ...before.tools[0], whenToUse: 'First text.' }]);
  f.write({ read_info: 'Second text.' });
  const after = await catalog();
  expect(after.tools).toEqual([{ ...before.tools[0], whenToUse: 'Second text.' }]);
  expect(after.toolCatalogHash).toBe(before.toolCatalogHash);
  f.write({});
  expect((await catalog()).tools).toEqual(before.tools);
  expect(f.factory).toHaveBeenCalledTimes(1);
  expect(f.reports).toHaveLength(1);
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

const SQL = { type: 'string' };
const QUERY: FakeTool = {
  name: 'execute_query',
  inputSchema: {
    type: 'object',
    properties: { sql: SQL, confirmed: { type: 'boolean' } },
    required: ['sql'],
  },
};
const discover = (tools: FakeTool[], config: McpServerConfig) =>
  partitionDiscovery(tools, config, (text) => text);
/** Custom with every selectable tool of `tools` approved at its current schema. */
function approving(tools: FakeTool[]): McpServerConfig {
  const custom = { ...base, mode: 'custom' as const };
  return {
    ...custom,
    allowed: discover(tools, custom).inventory.flatMap(({ name, schemaHash }) =>
      schemaHash ? [{ name, schemaHash }] : [],
    ),
  };
}

it('reports a tool blocked only by its name and admits it through a matching Custom pin', () => {
  const config = approving([QUERY]);
  expect(discover([QUERY], { ...config, allowed: [] })).toMatchObject({
    inventory: [
      {
        name: 'execute_query',
        classification: 'name_blocked',
        reason: null,
        schemaHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ],
    catalog: { tools: [] },
  });
  expect(discover([QUERY], config).catalog.tools.map((t) => t.name)).toEqual(['execute_query']);
  const hinted = { ...QUERY, annotations: { readOnlyHint: true } };
  const auto = discover([hinted], base);
  expect(auto.catalog.tools).toEqual([]);
  expect(auto.inventory[0]?.classification).toBe('name_blocked');
  const refused = discover([{ ...QUERY, annotations: { readOnlyHint: false } }], config);
  expect(refused.catalog.tools).toEqual([]);
  expect(refused.inventory).toMatchObject([
    { name: '!execute_query', classification: 'blocked', reason: 'mutating', schemaHash: null },
  ]);
});

it('pins the original schema while the catalog hides the reserved argument', () => {
  const config = approving([QUERY]);
  const { catalog } = discover([QUERY], config);
  expect(catalog.tools[0]?.inputSchema).toEqual({
    type: 'object',
    properties: { sql: SQL },
    required: ['sql'],
  });
  const without = { ...QUERY, inputSchema: catalog.tools[0]!.inputSchema };
  for (const changed of [
    without,
    {
      ...QUERY,
      inputSchema: {
        ...QUERY.inputSchema,
        properties: { sql: SQL, confirmed: { type: 'boolean', default: false } },
      },
    },
  ]) {
    const drifted = discover([changed], config);
    expect(drifted.catalog.tools).toEqual([]);
    expect(drifted.inventory[0]?.schemaHash).not.toBe(config.allowed[0]?.schemaHash);
  }
});

it('leaves the inventory, pins and catalog of a server without such tools unchanged', () => {
  const tools = contract['tools/list'].result.tools as FakeTool[];
  const sha256 = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const { inventory, catalog, directOnly } = discover(tools, approving(tools));
  // Recorded before name-blocked tools and the reserved argument existed.
  expect(sha256(inventory)).toBe(
    'f94dd36d7b93791d3bd6863d2e565ccaaeb95066ae8887290d36ed878d8022dc',
  );
  expect(sha256(catalog.tools)).toBe(
    '1706e07b8582317be58679e9f624b867e816f7c6af233135cf6353b44a5da4b0',
  );
  expect(mcpCatalogHash(catalog)).toBe('8fe1ff2d15c48c04ee7b985730830ace');
  expect(directOnly.size).toBe(0);
});

it('never sends the reserved argument and keeps query tools out of Code Mode', async () => {
  const f = fixture();
  const reports: FakeTool = {
    name: 'list_reports',
    inputSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } } },
  };
  const plain: FakeTool = { name: 'list_tables', inputSchema: { type: 'object' } };
  f.upstream.splice(0, 1, QUERY, reports, plain);
  f.configure(approving(f.upstream));
  f.setEnabled(true);
  const catalog = async () => (await f.runtime.catalog('T1', 'C1', base.id))!;
  const calls = () =>
    f.peer.seen.filter((r) => (r.body as { method?: string })?.method === 'tools/call').length;
  const call = async (name: string, args: unknown, more: object = {}) =>
    f.runtime.call(
      {
        ...(await catalog()),
        teamId: 'T1',
        channelId: 'C1',
        serverId: base.id,
        name,
        arguments: args,
        ...more,
      },
      new AbortController().signal,
    );
  const wire = await catalog();
  expect(JSON.stringify(wire.tools)).not.toContain('confirmed');
  expect(verifyMcpServer(wire as unknown as AssignedMcpServer, wire).pin.toolCatalogHash).toBe(
    wire.toolCatalogHash,
  );

  for (const name of ['execute_query', 'list_reports', 'list_tables'])
    for (const value of [true, false, null])
      for (const more of [{}, { codeMode: true }])
        expect(await call(name, { sql: 'SELECT 1', confirmed: value }, more)).toMatchObject({
          status: 'not_run',
          refused: 'reserved_argument',
        });
  for (const [name, args] of [
    ['execute_query', { sql: 'SELECT 1' }],
    ['list_reports', {}],
  ] as const)
    expect(await call(name, args, { codeMode: true })).toMatchObject({
      status: 'not_run',
      refused: 'code_mode',
    });
  expect(calls()).toBe(0);

  expect(await call('execute_query', { sql: 'SELECT 1' })).toMatchObject({ status: 'completed' });
  expect(await call('list_reports', {})).toMatchObject({ status: 'completed' });
  expect(await call('list_tables', {}, { codeMode: true })).toMatchObject({ status: 'completed' });
  expect(calls()).toBe(3);

  // The server drops the argument and an admin approves the new schema.
  f.upstream.splice(0, 1, {
    name: 'execute_query',
    inputSchema: { type: 'object', properties: { sql: SQL } },
  });
  f.configure(approving(f.upstream));
  expect(await call('execute_query', { sql: 'SELECT 1' }, { codeMode: true })).toMatchObject({
    refused: 'code_mode',
  });
  expect(await call('execute_query', { sql: 'SELECT 1' })).toMatchObject({ status: 'completed' });
  expect(calls()).toBe(4);
});

const CONFIRM = JSON.stringify({ error: 'confirmation_required', estimated_bytes: 40 });
const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

it('recognizes only a normal answer that asks for a confirmation', () => {
  const completed = (output: string) => confirmationRequired({ status: 'completed', output });
  for (const output of [CONFIRM, JSON.stringify({ result: CONFIRM })])
    expect(completed(output)).toEqual({ error: 'confirmation_required', estimated_bytes: 40 });
  for (const output of [
    '',
    'confirmation_required',
    'Please confirm: ' + CONFIRM,
    'null',
    '[' + CONFIRM + ']',
    JSON.stringify(CONFIRM),
    JSON.stringify({ error: 'daily_quota_exceeded' }),
    JSON.stringify({ error: { code: 'confirmation_required' } }),
    JSON.stringify({ rows: [{ error: 'confirmation_required' }] }),
    JSON.stringify({ result: { error: 'confirmation_required' } }),
    JSON.stringify({ result: JSON.stringify({ result: CONFIRM }) }),
    JSON.stringify({ error: 'rate_limited', result: CONFIRM }),
  ])
    expect(completed(output), output).toBeNull();
  for (const status of ['failed', 'timed_out', 'not_run'] as const)
    expect(confirmationRequired({ status, output: CONFIRM })).toBeNull();
});

/** A server with a query tool, one of the same kind without `confirmed`, and a plain one. */
async function limitedFixture(answer: (name: string) => unknown, config = approving) {
  const f = fixture(undefined, answer);
  const unsure = { type: ['boolean', 'null'] };
  f.upstream.splice(
    0,
    1,
    { ...QUERY, name: 'query', annotations: { readOnlyHint: true } },
    {
      name: 'loose',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { sql: SQL, confirmed: unsure } },
    },
    {
      name: 'plain',
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { sql: SQL } },
    },
  );
  f.configure(config(f.upstream));
  f.setEnabled(true);
  const pin = await f.runtime.catalog('T1', 'C1', base.id);
  return {
    ...f,
    sent: () =>
      f.peer.seen.filter((r) => (r.body as { method?: string })?.method === 'tools/call').length,
    call: (name: string, more: object = {}, signal = new AbortController().signal) =>
      f.runtime.call(
        {
          ...pin,
          teamId: 'T1',
          channelId: 'C1',
          serverId: base.id,
          name,
          arguments: { sql: 'SELECT 1' },
          ...more,
        },
        signal,
      ),
  };
}

it('reserves every call before it is sent and nothing for a call it refuses itself', async () => {
  const f = await limitedFixture(() => text('42'));
  for (const more of [
    { arguments: { sql: 1 } },
    { arguments: { sql: 'SELECT 1', confirmed: true } },
    { name: 'query', codeMode: true },
    { name: 'other' },
    { grantGeneration: 99 },
  ])
    expect(await f.call('plain', more)).toMatchObject({ status: 'not_run' });
  expect(f.counts.seen).toEqual([]);

  f.counts.reserve = async () => {
    expect(f.sent()).toBe(0);
    return { refused: null, ...TODAY };
  };
  // A direct call and one of a script count alike.
  expect(await f.call('plain')).toMatchObject({ status: 'completed', output: '42' });
  f.counts.reserve = async () => ({ refused: null, ...TODAY });
  expect(await f.call('plain', { codeMode: true })).toMatchObject({ status: 'completed' });
  const reserved = {
    path: 'reserve',
    body: { teamId: 'T1', channelId: 'C1', tool: 'plain' },
  };
  expect(f.counts.seen).toEqual([reserved, reserved]);
  expect(f.sent()).toBe(2);

  // Without an answer of the settings service the call does not run.
  f.counts.reserve = async () => {
    throw new Error('timeout');
  };
  expect(await f.call('plain')).toMatchObject({ status: 'not_run', refused: 'limits' });
  expect(f.sent()).toBe(2);
});

it.each([
  ['limit_channel', 5, 'limit for this channel of 5 calls', 'resets at 2026-12-31T00:00:00Z'],
  ['limit_workspace', 7, 'limit for the workspace of 7 calls', 'resets at 2026-12-31T00:00:00Z'],
  ['limit_workspace', 0, 'blocked this tool for the workspace', 'A new day does not change that'],
] as const)('refuses a call over %s (%i) and says so', async (refused, dailyCalls, ...parts) => {
  const f = await limitedFixture(() => text('42'));
  f.counts.reserve = async () => ({ refused, dailyCalls, ...TODAY });
  const result = await f.call('query');
  expect(result).toMatchObject({ status: 'not_run', refused, resetsAt: TODAY.resetsAt });
  for (const part of parts) expect(result.output).toContain(part);
  expect(f.sent()).toBe(0);
  expect(f.counts.seen).toHaveLength(1);
});

it('neither counts nor sends a call whose caller left or whose checks took too long', async () => {
  const f = await limitedFixture(() => text('42'));
  expect(await f.call('plain', {}, AbortSignal.abort())).toMatchObject({ refused: 'aborted' });
  expect(f.counts.seen).toEqual([]);

  // Any tool, on the day of the reservation, and also if the give-back fails.
  f.counts.release = async () => {
    throw new Error('timeout');
  };
  const leaving = new AbortController();
  f.counts.reserve = async () => {
    leaving.abort();
    return { refused: null, ...TODAY };
  };
  expect(await f.call('plain', {}, leaving.signal)).toMatchObject({ refused: 'aborted' });
  const body = { teamId: 'T1', channelId: 'C1', tool: 'plain' };
  expect(f.counts.seen).toEqual([
    { path: 'reserve', body },
    { path: 'release', body: { ...body, day: TODAY.day } },
  ]);

  // The agent's deadline allows 20 seconds before the reservation.
  const clock = vi.spyOn(performance, 'now');
  clock.mockReturnValueOnce(0).mockReturnValueOnce(20_001);
  expect(await f.call('plain')).toMatchObject({ refused: 'binding' });
  clock.mockRestore();
  expect(f.counts.seen).toHaveLength(2);
  expect(f.sent()).toBe(0);
});

it('gives back only the reservation of a call that asked for a confirmation', async () => {
  let reply: () => unknown = () => text(CONFIRM);
  const f = await limitedFixture(() => reply());
  const given = () => f.counts.seen.filter((entry) => entry.path === 'release');
  const released = {
    path: 'release',
    body: { teamId: 'T1', channelId: 'C1', tool: 'query', day: TODAY.day },
  };
  expect(await f.call('query')).toMatchObject({ status: 'completed', output: CONFIRM });
  expect(given()).toEqual([released]);
  reply = () => ({ content: [], structuredContent: { result: CONFIRM } });
  await f.call('query');
  expect(given()).toEqual([released, released]);
  // A failed give-back loses nothing but the count.
  f.counts.release = async () => {
    throw new Error('timeout');
  };
  expect(await f.call('query')).toMatchObject({ status: 'completed' });
  expect(given()).toHaveLength(3);

  // The tool must have a boolean `confirmed`.
  for (const name of ['plain', 'loose'])
    expect(await f.call(name)).toMatchObject({ status: 'completed' });
  for (reply of [
    () => text('42'),
    () => text(JSON.stringify({ error: 'daily_quota_exceeded' })),
    () => ({ ...text(CONFIRM), isError: true }),
    () => 503,
    () => 401,
  ])
    await f.call('query');
  expect(given()).toHaveLength(3);
  expect(f.counts.seen).toHaveLength(13);
});

it('confirms a call only by the field of its own, and only for a tool that can ask for it', async () => {
  const f = await limitedFixture(() => text('42'));
  const sent = () =>
    f.peer.seen.flatMap((r) => {
      const body = r.body as { method?: string; params?: { arguments?: unknown } } | undefined;
      return body?.method === 'tools/call' ? [body.params?.arguments] : [];
    });
  for (const [name, more] of [
    ['plain', { confirmed: true }],
    ['loose', { confirmed: true }],
    ['query', { confirmed: 'true' }],
    ['query', { confirmed: false }],
    ['query', { confirmed: true, codeMode: true }],
  ] as const)
    expect(await f.call(name, more)).toMatchObject({ status: 'not_run', refused: 'confirmation' });
  // The argument stays reserved, also next to the field.
  expect(
    await f.call('query', { confirmed: true, arguments: { sql: 'SELECT 1', confirmed: true } }),
  ).toMatchObject({ status: 'not_run', refused: 'reserved_argument' });
  expect(f.counts.seen).toEqual([]);

  expect(await f.call('query', { confirmed: true })).toMatchObject({ output: '42' });
  expect(await f.call('query')).toMatchObject({ output: '42' });
  expect(sent()).toEqual([{ sql: 'SELECT 1', confirmed: true }, { sql: 'SELECT 1' }]);
  // It counts like any other call, and a reached limit refuses it.
  expect(f.counts.seen.map((entry) => entry.path)).toEqual(['reserve', 'reserve']);
  f.counts.reserve = async () => ({ refused: 'limit_channel', dailyCalls: 2, ...TODAY });
  expect(await f.call('query', { confirmed: true })).toMatchObject({
    status: 'not_run',
    refused: 'limit_channel',
  });
  expect(sent()).toHaveLength(2);
});

it('hands the question of a tool on only where it counts as one', async () => {
  const f = await limitedFixture(() => text(CONFIRM));
  expect(await f.call('query')).toMatchObject({ confirmation: JSON.parse(CONFIRM) });
  for (const name of ['plain', 'loose'])
    expect(await f.call(name)).not.toHaveProperty('confirmation');
});

it('gives an approved call 50 seconds, and any other 20', async () => {
  const f = await limitedFixture(() => text('42'));
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const delays = async (more: object) => {
    timers.mockClear();
    await f.call('query', more);
    return timers.mock.calls.map(([, ms]) => ms);
  };
  try {
    const approved = await delays({ confirmed: true });
    expect(approved).toContain(50_000);
    expect(approved).not.toContain(20_000);
    const other = await delays({});
    expect(other).toContain(20_000);
    expect(other).not.toContain(50_000);
  } finally {
    timers.mockRestore();
  }
});

it('gives nothing back for a tool that Auto offers', async () => {
  const f = await limitedFixture(
    () => text(CONFIRM),
    () => base,
  );
  expect(await f.call('query')).toMatchObject({ status: 'completed', output: CONFIRM });
  expect(f.counts.seen.map((entry) => entry.path)).toEqual(['reserve']);
});

it('keeps the session of a token source through failed refreshes until its configuration changes', async () => {
  let release = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  const peer = fakeDatadog({
    tools: [
      { name: 'read_info', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
    ],
    call: async () => {
      await held;
      return { content: [{ type: 'text', text: 'late result' }] };
    },
  });
  let config: McpServerConfig = { ...base };
  let tokenUrl = 'https://first.example/oauth/token';
  let ready = false;
  let listFails = false;
  let tokenRequests = 0;
  const closed: string[] = [];
  const reports: McpServerStatus[] = [];
  const admin = async <T>(path: string, body?: unknown): Promise<T> => {
    if (path === '/internal/mcp-servers') return { enabled: true, servers: [config] } as T;
    if (path === '/internal/config')
      return {
        toolAssignments: [
          {
            teamId: 'T1',
            channelId: 'C1',
            mcpServers: [
              {
                ...config,
                endpointDigest: createHash('sha256').update(config.endpoint).digest('hex'),
                ready,
              },
            ],
          },
        ],
      } as T;
    if (path.endsWith('/reserve-call')) return { refused: null, ...TODAY } as T;
    if (path.endsWith('/access-token'))
      return {
        ...config,
        clientCredentials: {
          tokenUrl,
          clientId: 'example-reader',
          clientSecret: 'synthetic-client-secret',
        },
      } as T;
    reports.push(body as McpServerStatus);
    ready = reports.at(-1)!.ready;
    return {} as T;
  };
  const runtime = new McpRuntime(
    admin,
    async (url) => ({
      fetchImpl: async (input, init) => {
        if (input.pathname === '/oauth/token') {
          tokenRequests++;
          return Response.json({
            access_token: 'synthetic-access-token-' + tokenRequests,
            token_type: 'bearer',
            expires_in: 3600,
          });
        }
        if (listFails && String(init.body).includes('"tools/list"'))
          return new Response(null, { status: 503 });
        return peer.fetchImpl(input, init);
      },
      close: async () => void closed.push(url.pathname),
    }),
    0,
  );
  await runtime.tick();
  expect(reports.at(-1)).toMatchObject({ ready: true, checks: { auth: 'passed' } });
  const { assignment, hash } = await runtime.catalog('T1', 'C1', base.id).then((value) => ({
    assignment: value!,
    hash: value!.toolCatalogHash,
  }));
  const call = () =>
    runtime.call(
      {
        ...assignment,
        teamId: 'T1',
        channelId: 'C1',
        serverId: base.id,
        name: 'read_info',
        arguments: {},
        toolCatalogHash: hash,
      },
      new AbortController().signal,
    );
  const running = call();
  await vi.waitFor(() =>
    expect(peer.seen.some((r) => JSON.stringify(r.body).includes('tools/call'))).toBe(true),
  );
  listFails = true;
  await runtime.tick();
  expect(reports.at(-1)).toMatchObject({ ready: false, detail: 'toolsList' });
  expect(await call()).toMatchObject({ refused: 'binding' });
  expect(closed).toEqual([]);
  release();
  expect(await running).toMatchObject({ status: 'completed', output: 'late result' });
  listFails = false;
  await runtime.tick();
  expect(reports.at(-1)).toMatchObject({ ready: true });
  expect(tokenRequests).toBe(1);

  // A stored token URL elsewhere never gets the secret.
  tokenUrl = 'https://second.example/oauth/token';
  config = { ...config, configRevision: 2, grantGeneration: 2 };
  await runtime.tick();
  expect(closed.slice(0, 2).sort()).toEqual(['/mcp', '/oauth/token']);
  expect(reports.at(-1)).toMatchObject({ ready: false, configRevision: 2 });
  expect(tokenRequests).toBe(1);
  runtime.stop();
});
