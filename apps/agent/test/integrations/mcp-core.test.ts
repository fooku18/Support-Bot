import { DatadogMcpProvider } from '../../src/integrations/datadog/datadog-mcp-provider.js';
import { validateDatadogArguments } from '../../src/integrations/datadog/datadog-schema.js';
import { validateMcpArguments, mcpOutputValidator } from '../../src/integrations/mcp/mcp-schema.js';
import { MCP_PROFILE, McpSession } from '../../src/integrations/mcp/mcp-client.js';
import { fakeDatadog } from './helpers/datadog-mcp.js';
import fixture from '../../../../tests/fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { compareProbeTools } from '../../../../scripts/mcp-probe-diff.js';

import { expect, it } from 'vitest';
import { replayOrgChart } from '../../../../tests/integration/mastra/n8n-contract.js';
import { mcpCatalogHash, partitionMcpCatalog } from '../../src/integrations/mcp/mcp-client.js';

it('replays the recorded n8n SSE contract including session cleanup', async () => {
  expect(await replayOrgChart()).toMatchObject({ status: 'completed', calls: 1 });
});
it.each([
  [401, 'invalid_auth'],
  [404, 'session_lost'],
  [503, 'upstream_error'],
])('sends one tools/call after HTTP %s', async (status, category) => {
  expect(await replayOrgChart(Number(status))).toEqual({ status: 'failed', calls: 1, category });
});
it('pins only served schemas and retains specific exclusion reasons', () => {
  const policy = { mode: 'custom' as const, allowed: ['read', 'large', 'duplicate'], denied: [] };
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
  const catalog = partitionMcpCatalog(
    [
      tool('read'),
      tool('off'),
      tool('duplicate'),
      tool('duplicate'),
      { name: 'large', inputSchema: { type: 'object', description: 'a'.repeat(17000) } },
    ],
    policy,
  );
  expect(catalog.blockedTools).toEqual([
    { name: 'duplicate', reason: 'duplicate' },
    { name: 'large', reason: 'schema_too_large' },
    { name: 'off', reason: 'not_allowed' },
  ]);
  expect(mcpCatalogHash(catalog)).toBe(
    mcpCatalogHash(partitionMcpCatalog([tool('read'), tool('another-denied')], policy)),
  );
});

it('refuses private endpoint syntax before attaching the credential', async () => {
  const { guardedMcpFetch } = await import('../../src/integrations/mcp/mcp-client.js');
  for (const endpoint of [
    'https://intranet/mcp',
    'https://server.internal/mcp',
    'https://127.0.0.1/mcp',
    'https://server.example:444/mcp',
    'https://server.example/mcp?token=bad',
  ])
    expect(() => guardedMcpFetch(endpoint, 'unused', { label: 'fixture' })).toThrow(
      'Invalid public MCP endpoint',
    );
});

it('admits only explicit read hints in Auto and honors exact denials', () => {
  const tools = [
    { name: 'get.one', annotations: { readOnlyHint: true } },
    { name: 'get.two', annotations: { readOnlyHint: true } },
    { name: 'unannotated' },
    { name: 'DELETE_item', annotations: { readOnlyHint: true } },
    { name: 'destroy', annotations: { readOnlyHint: true, destructiveHint: true } },
    { name: 'read', annotations: { readOnlyHint: false } },
  ].map((tool) => ({ ...tool, inputSchema: { type: 'object' } }));
  const result = partitionMcpCatalog(tools, { mode: 'auto', allowed: [], denied: ['get.two'] });
  expect(result.tools.map((t) => t.name)).toEqual(['get.one']);
  expect(result.blockedTools).toContainEqual({ name: 'DELETE_item', reason: 'mutating' });
  expect(result.blockedTools).toContainEqual({ name: 'destroy', reason: 'destructive' });
  expect(result.blockedTools).toContainEqual({ name: 'read', reason: 'mutating' });
});

it.each(['auto', 'custom'] as const)(
  'blocks mutating verbs in either position in %s mode',
  (mode) => {
    const names = ['delete_records', 'deleteRecords', 'records_delete', 'recordsDelete'];
    const tools = names.map((name) => ({
      name,
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    }));
    const catalog = partitionMcpCatalog(tools, { mode, allowed: names, denied: [] });
    expect(catalog.tools).toEqual([]);
    expect(catalog.blockedTools).toEqual(
      [...names].sort().map((name) => ({ name, reason: 'mutating' })),
    );
  },
);

it.each([{ $async: true }, { $schema: 'https://example.invalid/schema' }])(
  'refuses unsupported input and output validators',
  (keywords) => {
    const schema = { type: 'object', ...keywords };
    const catalog = partitionMcpCatalog([{ name: 'read', inputSchema: schema }], {
      mode: 'custom',
      allowed: ['read'],
      denied: [],
    });
    expect(catalog.blockedTools).toEqual([{ name: 'read', reason: 'invalid_schema' }]);
    const outputOnly = partitionMcpCatalog(
      [{ name: 'read', inputSchema: { type: 'object' }, outputSchema: schema }],
      { mode: 'custom', allowed: ['read'], denied: [] },
    );
    expect(outputOnly.blockedTools).toEqual([{ name: 'read', reason: 'invalid_schema' }]);
    expect(() => validateMcpArguments(schema, {})).toThrow('cannot be compiled');
    expect(mcpOutputValidator.getValidator(schema)({})).toMatchObject({ valid: false });
  },
);
it('applies 2020-12 evaluation and admits the recorded n8n schemas in Custom', () => {
  const schema = {
    type: 'object',
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    unevaluatedProperties: false,
  };
  expect(() => validateMcpArguments(schema, { extra: 1 })).toThrow();
  expect(mcpOutputValidator.getValidator(schema)({ extra: 1 })).toMatchObject({ valid: false });
  const tools = fixture['tools/list'].result.tools;
  const allowed = tools.map((t) => t.name);
  const custom = partitionMcpCatalog(tools, { mode: 'custom', allowed, denied: [] });
  expect(custom.tools.map((t) => t.name)).toEqual([...allowed].sort());
  expect(partitionMcpCatalog(tools, { mode: 'auto', allowed: [], denied: [] }).tools).toEqual([]);
  expect(
    validateMcpArguments(custom.tools.find((t) => t.name === 'get_org_chart')!.inputSchema, {
      max_depth: 1,
    }),
  ).toEqual({ max_depth: 1 });
  expect(
    compareProbeTools(tools, [...tools, tools.find((t) => t.name === 'get_org_chart')!]),
  ).toEqual({ added: 1, changed: [], removed: [] });
});
it.each(['success', 'tool_error', 'hint'])(
  'redacts upstream text before %s output is bounded',
  async (path) => {
    const token = 'synthetic-key-' + 'x'.repeat(360);
    const profile = {
      ...MCP_PROFILE,
      truncationMarker: '...',
      classifyRefusal: () => (path === 'hint' ? ('forbidden_scope' as const) : null),
      permissionHint: (text: string) => text.slice(0, 256),
    };
    const fake = fakeDatadog({
      call: () => ({
        content: [{ type: 'text', text: 'a'.repeat(130) + token }],
        isError: path !== 'success',
      }),
    });
    const url = new URL('https://fixture.example/mcp');
    const session = new McpSession({
      endpoint: url.href,
      requestUrl: url,
      token,
      profile,
      fetchImpl: fake.fetchImpl,
    });
    try {
      const result = await session.callTool('read', {}, { timeoutMs: 1000, maxOutputBytes: 256 });
      expect(result.status).toBe(path === 'success' ? 'completed' : 'failed');
      expect(result.output).toContain('[redacted]');
      expect(result.output).not.toContain('synthetic-key');
    } finally {
      await session.close();
    }
  },
);

it('keeps Datadog dialect behavior and refuses asynchronous arguments before dispatch', async () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    unevaluatedProperties: false,
  };
  expect(validateDatadogArguments(schema, { extra: 1 })).toEqual({ extra: 1 });
  const upstream = fakeDatadog({
    tools: [{ name: 'read', inputSchema: { type: 'object', $async: true } }],
  });
  const provider = new DatadogMcpProvider(
    { site: 'datadoghq.eu', toolsets: 'all', token: 'synthetic-fixture-token' },
    upstream.fetchImpl,
  );
  await provider.refresh();
  const count = upstream.seen.length;
  expect(await provider.call('read', {}, { timeoutMs: 1000, maxOutputBytes: 1024 })).toMatchObject({
    status: 'not_run',
    refused: expect.stringContaining('cannot be compiled'),
  });
  expect(upstream.seen).toHaveLength(count);
});
