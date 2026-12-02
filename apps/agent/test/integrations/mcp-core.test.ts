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
