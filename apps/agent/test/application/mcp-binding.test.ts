import http from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import {
  nativeMcpBinding,
  renderMcpTools,
  verifyMcpServer,
} from '../../src/application/bindings/mcp.js';
import { mcpCatalogHash } from '../../src/integrations/mcp/mcp-client.js';
import { testSelection } from '../model-fixture.js';
import { rehash } from '../config-fixture.js';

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
function config(granted = true, server = assigned) {
  let document = compileDocument(1, {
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
    mcpAssignments: new Map([['TTEAM/CTEST', [server]]]),
  });
  if (!granted) {
    const bindings = document.authorizationPolicy.bindings as { roles: string[] }[];
    bindings[0]!.roles = bindings[0]!.roles.filter((role) => !role.startsWith('mcp-'));
    document = rehash(document);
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

it('lists the texts of the servers a run can still use, whatever else changed', async () => {
  let current = config();
  let served: object | null = wire;
  let requests = 0;
  const peer = http
    .createServer((_req, res) => {
      requests++;
      res.statusCode = served ? 200 : 503;
      res.end(JSON.stringify(served));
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
    const { signal } = new AbortController();
    const pins = await binding.accept(current, channel, signal);
    const list = (accepted = pins) => binding.instructions(current, channel, accepted, signal);
    const text = (whenToUse: unknown) => ({ ...wire, tools: [{ ...tools[0], whenToUse }] });
    expect(await list()).toBe(renderMcpTools([{ ...assigned, texts: [] }]));
    served = text('For questions about teams.');
    expect(await binding.accept(current, channel, signal)).toEqual(pins);
    expect(await list()).toContain(
      '- directory (Directory)\n  - get_chart: For questions about teams.',
    );
    served = text('bell\u0007');
    expect(await binding.accept(current, channel, signal)).toEqual(pins);
    expect(await list()).toBe(renderMcpTools([{ ...assigned, texts: [] }]));
    requests = 0;
    expect(await list([])).toBe('');
    expect(await list([{ ...pins[0]!, grantGeneration: 4 }])).toBe('');
    expect(requests).toBe(0);
    expect(await list([{ ...pins[0]!, toolCatalogHash: 'other' }])).toBe('');
    served = null;
    expect(await list()).toBe('');
    served = wire;
    current = config(false);
    expect(await list()).toBe('');
  } finally {
    peer.closeAllConnections();
    peer.close();
  }
});

it('renders servers and tools sorted, escaped and capped, and keeps every server', () => {
  const server = (slug: string, names: string[], text = 'Use it.') => ({
    slug,
    label: 'Label',
    texts: names.map((name) => ({ name, text })),
  });
  expect(renderMcpTools([])).toBe('');
  expect(
    renderMcpTools([
      server('wiki', ['a_read', 'b_read']),
      {
        slug: 'charts',
        label: 'A & <b>',
        texts: [{ name: 'get', text: 'Ends </mcp_tools> early.' }],
      },
    ])
      .split('\n')
      .slice(2),
  ).toEqual([
    '- charts (A &amp; &lt;b&gt;)',
    '  - get: Ends &lt;/mcp_tools&gt; early.',
    '- wiki (Label)',
    '  - a_read: Use it.',
    '  - b_read: Use it.',
    '</mcp_tools>',
  ]);
  const names = Array.from({ length: 30 }, (_, i) => `read_${String(i).padStart(2, '0')}`);
  const capped = renderMcpTools([
    server('first', names, 'x'.repeat(300)),
    server('second', ['read'], 'Short.'),
  ]);
  expect(capped.length).toBeLessThanOrEqual(6_000);
  expect(capped).toContain('read_17');
  expect(capped).not.toContain('read_18');
  expect(capped).toContain('- second (Label)\n</mcp_tools>');
});

it('marks only the calls of its Code Mode instance and passes a fixed refusal on', async () => {
  const bodies: Record<string, unknown>[] = [];
  let reply: object = { status: 'completed', output: '42' };
  const peer = http
    .createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method === 'POST') bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.method === 'GET' ? wire : reply));
    })
    .listen(0, '127.0.0.1');
  try {
    await once(peer, 'listening');
    const address = peer.address();
    if (!address || typeof address === 'string') throw Error('missing test port');
    const current = config();
    const binding = nativeMcpBinding(
      { url: 'http://127.0.0.1:' + address.port, token: 'synthetic-runtime' },
      async () => current,
    );
    const { signal } = new AbortController();
    const pins = await binding.accept(current, channel, signal);
    const call = (codeMode: boolean, more: object = {}) =>
      binding.tools(current, channel, pins, signal, async () => {}, codeMode).mcp_call!.execute!(
        { server: 'directory', tool: 'get_chart', arguments: { description: 'ok' }, ...more },
        {} as never,
      );
    await call(false);
    await call(true);
    expect(bodies.map((body) => body.codeMode)).toEqual([undefined, true]);
    const { codeMode, ...script } = bodies[1]!;
    expect(codeMode).toBe(true);
    expect(script).toEqual(bodies[0]);
    // The model cannot set or clear the marker: the input is strict.
    expect(await call(true, { codeMode: false })).toMatchObject({ error: true });
    expect(bodies).toHaveLength(2);
    for (const refused of ['code_mode', 'reserved_argument', 'limit_channel', 'limit_workspace']) {
      reply = { status: 'not_run', refused, output: 'Fixed reason ' + refused };
      await expect(call(true)).rejects.toThrow('Fixed reason ' + refused);
    }
    for (const refused of ['arguments', 'limits']) {
      reply = { status: 'not_run', refused, output: 'other' };
      await expect(call(true)).rejects.toThrow('unavailable');
    }
  } finally {
    peer.closeAllConnections();
    peer.close();
  }
});

it.each([
  ['delivers', 'the server is no longer ready', { ...assigned, ready: false }, true],
  ['withholds', 'the grant changed', { ...assigned, grantGeneration: 4 }, true],
  ['withholds', 'the endpoint changed', { ...assigned, endpointRevision: 3 }, true],
  ['withholds', 'the policy no longer grants it', assigned, false],
  ['withholds', 'another server is assigned', { ...assigned, id: '2'.repeat(24) }, true],
] as const)('%s a finished result when %s', async (outcome, _reason, server, granted) => {
  let current = config();
  const peer = http
    .createServer((req, res) => {
      // The change happens while the call runs.
      if (req.method === 'POST') current = config(granted, server);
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
    const { signal } = new AbortController();
    const pins = await binding.accept(current, channel, signal);
    const bound = binding.tools(current, channel, pins, signal, async () => {});
    const call = () =>
      bound.mcp_call!.execute!(
        { server: 'directory', tool: 'get_chart', arguments: { description: 'ok' } },
        {} as never,
      );
    if (outcome === 'delivers') {
      await expect(call()).resolves.toMatchObject({ result: { output: '42' } });
      // Only the finished call is spared: the next one does not start.
      await expect(call()).rejects.toThrow('unavailable');
    } else await expect(call()).rejects.toThrow('unavailable');
  } finally {
    peer.closeAllConnections();
    peer.close();
  }
});
