import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeMcpBinding, verifyMcpServer } from '../../src/application/bindings/mcp.js';
import { mcpCatalogHash } from '../../src/integrations/mcp/mcp-client.js';
import { testSelection } from '../model-fixture.js';

const channel = { teamId: 'TTEAM', channelId: 'CTEST' };
const assigned = {
  id: '1'.repeat(24),
  slug: 'directory',
  label: 'Directory',
  ready: true,
  detail: null,
  endpointDigest: 'a'.repeat(64),
  endpointRevision: 2,
  grantGeneration: 3,
};
const inputSchema = {
  type: 'object',
  properties: { description: { type: 'string', description: 'Untrusted nested prose' } },
  required: ['description'],
  unevaluatedProperties: false,
};
const tools = [{ name: 'get_chart', description: 'Untrusted top-level prose', inputSchema }];
const wire = { ...assigned, tools, toolCatalogHash: mcpCatalogHash({ tools, excludedTools: [] }) };
function config(granted = true) {
  const document = compileDocument(1, {
    installations: [
      {
        teamId: 'TTEAM',
        teamName: 'Test',
        botId: 'BBOT',
        botUserId: 'UBOT',
        trustedBotSenders: [],
      },
    ],
    channels: [{ ...channel, enabled: true }],
    mcpAssignments: new Map([['TTEAM/CTEST', [assigned]]]),
  });
  if (!granted) {
    const { version, installations, authorizationPolicy, toolAssignments, skills } = document;
    const body = { version, installations, authorizationPolicy, toolAssignments, skills };
    const bindings = body.authorizationPolicy.bindings as { roles: string[] }[];
    bindings[0]!.roles = bindings[0]!.roles.filter((role) => !role.startsWith('mcp-'));
    document.hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  }
  return deriveCoordinatorConfig(document, {
    modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
    admission: { global: 1, perThread: 1 },
    execution: { maxInferenceInvocations: 4 },
  });
}
it.each([
  { id: '2'.repeat(24) },
  { endpointDigest: 'b'.repeat(64) },
  { endpointRevision: 4 },
  { grantGeneration: 4 },
  { ready: false },
  { toolCatalogHash: '1'.repeat(32) },
  { tools: [{ ...tools[0], inputSchema: { type: 'object' } }] },
])('compares the catalog to the compiled assignment and served schemas: %o', (change) => {
  expect(() => verifyMcpServer(assigned, { ...wire, ...change })).toThrow('unavailable');
});
it('checks per-server grants for describe and call, hides prose and validates before dispatch', async () => {
  let current = config();
  const calls: string[] = [];
  const peer = http
    .createServer((req, res) => {
      calls.push(req.method!);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.method === 'GET' ? wire : { status: 'completed', output: '42' }));
    })
    .listen(0, '127.0.0.1');
  try {
    await once(peer, 'listening');
    const address = peer.address();
    if (!address || typeof address === 'string') throw Error('missing test port');
    const binding = nativeMcpBinding(
      { url: 'http://127.0.0.1:' + address.port, token: 'synthetic-runtime' },
      async () => current,
    );
    const signal = new AbortController().signal;
    const pins = await binding.accept(current, channel, signal);
    const guard = vi.fn(async () => {});
    const bound = binding.tools(current, channel, pins, signal, guard);
    const describe = () =>
      bound.mcp_describe_tools!.execute!({ server: 'directory', tool: 'get_chart' }, {} as never);
    const call = (args: Record<string, unknown>) =>
      bound.mcp_call!.execute!(
        { server: 'directory', tool: 'get_chart', arguments: args },
        {} as never,
      );
    expect(await describe()).toMatchObject({
      inputSchema: { properties: { description: { type: 'string' } } },
    });
    expect(JSON.stringify(await describe())).not.toContain('Untrusted');
    await expect(call({ extra: true })).rejects.toThrow('arguments do not match');
    expect(calls).not.toContain('POST');
    await expect(call({ description: 'ok' })).resolves.toMatchObject({ result: { output: '42' } });
    current = config(false);
    const before = calls.length;
    expect(await binding.accept(current, channel, signal)).toEqual([]);
    await expect(describe()).rejects.toThrow('unavailable');
    await expect(call({ description: 'ok' })).rejects.toThrow('unavailable');
    expect(calls).toHaveLength(before);
    expect(guard).toHaveBeenCalled();
  } finally {
    peer.closeAllConnections();
    peer.close();
  }
});
