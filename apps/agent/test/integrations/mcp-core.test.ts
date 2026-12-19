import { Script } from 'node:vm';
import { McpProvider } from '../../src/integrations/mcp/mcp-provider.js';
import { DatadogMcpProvider } from '../../src/integrations/datadog/datadog-mcp-provider.js';
import {
  datadogOutputValidator,
  validateDatadogArguments,
} from '../../src/integrations/datadog/datadog-schema.js';
import {
  McpArgumentError,
  validateMcpArguments,
  mcpOutputValidator,
} from '../../src/integrations/mcp/mcp-schema.js';
import { guardedMcpFetch, MCP_PROFILE, McpSession } from '../../src/integrations/mcp/mcp-client.js';
import { fakeDatadog } from './helpers/datadog-mcp.js';
import fixture from '../../../../tests/fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { compareProbeTools } from '../../../../scripts/mcp-probe-diff.js';

import { expect, it, vi } from 'vitest';
import { replayOrgChart } from '../../../../tests/integration/mastra/n8n-contract.js';
import {
  mcpCatalogHash,
  partitionMcpCatalog,
  withoutReservedArgument,
} from '../../src/integrations/mcp/mcp-client.js';

it('refuses timed-out input and output validation and can validate the same schema again', () => {
  const schema = {
    type: 'object',
    patternProperties: { '^item_': { type: 'string', pattern: '^ok$' } },
    additionalProperties: false,
  };
  const args = { item_one: 'ok' };
  const output = mcpOutputValidator.getValidator(schema);
  const timeoutMessage = 'schema validation exceeded its time limit';
  const slow = new Script('{ const end = Date.now() + 250; while (Date.now() < end) {} }');
  const run = Script.prototype.runInContext;
  const spy = vi.spyOn(Script.prototype, 'runInContext');
  try {
    // Exercise Node's actual watchdog with predictable CPU work.
    const expire: typeof run = (context, options) => {
      expect(options?.timeout).toBe(1_000);
      return run.call(slow, context, { ...options, timeout: 50 });
    };
    spy.mockImplementationOnce(expire).mockImplementationOnce(expire);
    expect(() => validateMcpArguments(schema, args)).toThrow(timeoutMessage);
    expect(output(args)).toEqual({ valid: false, data: undefined, errorMessage: timeoutMessage });
  } finally {
    spy.mockRestore();
  }
  expect(validateMcpArguments(schema, args)).toEqual(args);
  expect(output(args).valid).toBe(true);
  expect(output({ item_one: 'no' }).valid).toBe(false);
});

it('replays the recorded n8n SSE contract including session cleanup', async () => {
  expect(await replayOrgChart()).toMatchObject({ status: 'completed', calls: 1 });
});
it('releases each SSE body after the matching response while retaining the session', async () => {
  const finished: string[] = [];
  const started: [string, number][] = [];
  const endpoint = new URL('https://fixture.example/mcp');
  const peer = fakeDatadog({ tools: [{ name: 'get_info', inputSchema: { type: 'object' } }] });
  const session = new McpSession({
    endpoint: endpoint.href,
    requestUrl: endpoint,
    token: 'synthetic-test-token',
    profile: MCP_PROFILE,
    async fetchImpl(url, init) {
      const method = JSON.parse(String(init.body)).method;
      started.push([method, finished.length]);
      const original = await peer.fetchImpl(url, init);
      if (original.status !== 200) return original;
      const message = await original.text();
      const headers = new Headers(original.headers);
      headers.set('content-type', 'text/event-stream');
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${message}\n\n`));
          },
          cancel() {
            finished.push(method);
          },
        }),
        { headers },
      );
    },
  });
  try {
    await session.listTools(1000, ['get_info']);
    await session.listTools(1000, ['get_info']);
    expect(started).toEqual([
      ['initialize', 0],
      ['notifications/initialized', 1],
      ['tools/list', 1],
      ['tools/list', 2],
    ]);
    expect(finished).toEqual(['initialize', 'tools/list', 'tools/list']);
  } finally {
    await session.reset();
  }
});

it('releases a response body when its deadline expires after headers', async () => {
  const url = 'https://fixture.example/mcp';
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const cancel = vi.fn();
  const send = guardedMcpFetch(url, 'synthetic-test-token', {
    label: 'fixture',
    fetchImpl: async () => new Response(new ReadableStream({ cancel })),
  });
  try {
    const response = await send(url, { method: 'POST' });
    expect(timeout).toHaveBeenCalledWith(60_000);
    const body = response.text();
    deadline.abort(new DOMException('Deadline expired', 'TimeoutError'));
    await expect(body).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    timeout.mockRestore();
  }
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
    { name: 'duplicate', reason: 'duplicate' },
    { name: 'large', reason: 'schema_too_large' },
    { name: 'off', reason: 'not_allowed' },
  ]);
  expect(mcpCatalogHash(catalog)).toBe(
    mcpCatalogHash(partitionMcpCatalog([tool('read'), tool('another-denied')], policy)),
  );
});

it('refuses private endpoint syntax before attaching the credential', () => {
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
  expect(result.blockedTools).toContainEqual({ name: 'DELETE_item', reason: 'name_blocked' });
  expect(result.blockedTools).toContainEqual({ name: 'destroy', reason: 'destructive' });
  expect(result.blockedTools).toContainEqual({ name: 'read', reason: 'mutating' });
});

it.each([{ $async: true }, { $schema: 'https://example.invalid/schema' }])(
  'refuses unsupported input and output validators: %o',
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
      tools: [{ name: 'read', inputSchema: { type: 'object' } }],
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
      await session.listTools(1000, ['read']);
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

it('validates Datadog arguments against a fresh catalog schema without keeping an earlier $id registered', () => {
  const schema = () => ({
    $id: 'https://example.invalid/search_logs',
    type: 'object',
    properties: { query: { $ref: '#/definitions/query' } },
    definitions: { query: { type: 'string' } },
  });
  for (let refresh = 0; refresh < 3; refresh += 1) {
    const current = schema();
    expect(validateDatadogArguments(current, { query: 'service:web' })).toEqual({
      query: 'service:web',
    });
    expect(() => validateDatadogArguments(current, { query: 1 })).toThrow(McpArgumentError);
  }
  const declared = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { query: { type: 'string' } },
  };
  const validate = datadogOutputValidator.getValidator(declared);
  expect(validate({ query: 'service:web' }).valid).toBe(true);
  expect(validate({ query: 1 }).valid).toBe(false);
});

it('defaults to 2020-12 and uses draft-07 when explicitly declared', () => {
  const schema = { type: 'object', unevaluatedProperties: false };
  expect(() => validateMcpArguments(schema, { extra: 1 })).toThrow('invalid value');
  expect(mcpOutputValidator.getValidator(schema)({ extra: 1 }).valid).toBe(false);
  expect(
    validateMcpArguments(
      { ...schema, $schema: 'http://json-schema.org/draft-07/schema#' },
      { extra: 1 },
    ),
  ).toEqual({ extra: 1 });
});
it('includes served output schema drift in the pin and excludes denied output drift', () => {
  const hash = (served: string, denied: string) =>
    mcpCatalogHash(
      partitionMcpCatalog(
        [
          ['read', served],
          ['other', denied],
        ].map(([name, type]) => ({
          name,
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', properties: { value: { type } } },
        })),
        { mode: 'custom', allowed: ['read'], denied: [] },
      ),
    );
  expect(hash('string', 'number')).not.toBe(hash('number', 'number'));
  expect(hash('string', 'number')).toBe(hash('string', 'string'));
});
it('validates successful structured output from each discovery page and after reconnect', async () => {
  const names = ['read_first', 'read_last'];
  const tools = names.map((name) => ({
    name,
    inputSchema: { type: 'object' },
    outputSchema: {
      type: 'object',
      properties: { count: { type: 'integer' } },
      required: ['count'],
    },
  }));
  let valid = false;
  const peer = fakeDatadog({
    tools,
    pageSize: 1,
    call: () => ({ content: [], structuredContent: { count: valid ? 1 : 'invalid' } }),
  });
  const url = new URL('https://fixture.example/mcp');
  const session = new McpSession({
    requestUrl: url,
    endpoint: url.href,
    profile: MCP_PROFILE,
    token: 'outputSchema',
    fetchImpl: peer.fetchImpl,
  });
  try {
    await session.listCatalog(1000, (tools, redact) =>
      partitionMcpCatalog(tools, { mode: 'custom', allowed: names, denied: [] }, redact),
    );
    for (const phase of ['initial', 'reconnected']) {
      if (phase === 'reconnected') await session.reset();
      for (const name of names) {
        valid = false;
        expect(await session.callTool(name, {}, bounds)).toMatchObject({
          status: 'failed',
          errorCategory: 'tool_error',
        });
        valid = true;
        expect(await session.callTool(name, {}, bounds)).toMatchObject({ status: 'completed' });
      }
    }
    expect(peer.sessions()).toBe(2);
  } finally {
    await session.close();
  }
});
const bounds = { timeoutMs: 1000, maxOutputBytes: 256 };

it.each(['Q7jV9xZ2pL4sD6wB'.repeat(300), '918374625019', '918374625019918374'])(
  'removes synthetic credential echoes across discovery, readiness, catalog and calls (token %$)',
  async (token) => {
    const echoValue = /^\d+$/.test(token) ? Number(token) : token;
    const chunks = new Set(
      Array.from({ length: token.length - 7 }, (_, i) => token.slice(i, i + 8)),
    );
    const safe = (value: unknown) => {
      const text = JSON.stringify(value);
      expect([...chunks].some((chunk) => text.includes(chunk))).toBe(false);
    };
    const inputSchema = { type: 'object', additionalProperties: { type: 'integer' } };
    const safeTools = ['read_text', 'read_structured', 'read_error', 'read_output', 'read_rpc'].map(
      (name) => ({
        name,
        title: token,
        description: 'd'.repeat(1990) + token,
        inputSchema,
        ...(name === 'read_output' ? { outputSchema: inputSchema } : {}),
      }),
    );
    const tools = [
      ...safeTools,
      { name: 'read_' + token, inputSchema },
      {
        name: 'read_input',
        inputSchema: { type: 'object', properties: { [token]: { type: 'string' } } },
      },
      {
        name: 'read_output_echo',
        inputSchema,
        outputSchema: { type: 'object', properties: { value: { const: echoValue } } },
      },
    ];
    const fake = fakeDatadog({
      tools,
      serverVersion: 'v'.repeat(50) + token,
      call: (name) => ({
        content:
          name === 'read_structured' || name === 'read_output'
            ? []
            : [{ type: 'text', text: 'a'.repeat(190) + token }],
        isError: name === 'read_error',
        structuredContent: { [token]: token, plainValue: echoValue },
      }),
    });
    const url = new URL('https://fixture.example/mcp');
    const session = new McpSession({
      requestUrl: url,
      endpoint: url.href,
      profile: MCP_PROFILE,
      token,
      fetchImpl: async (url, init) => {
        const response = await fake.fetchImpl(url, init);
        if (init.method !== 'POST') return response;
        const request = JSON.parse(String(init.body));
        if (request.params?.name === 'read_rpc')
          return Response.json({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32602, message: token },
          });
        if (request.method !== 'initialize') return response;
        const frame = (await response.json()) as { result: { serverInfo: { name: string } } };
        frame.result.serverInfo.name = 'n'.repeat(111) + token;
        return Response.json(frame, { headers: response.headers });
      },
    });
    const provider = new McpProvider(
      {
        ready: false,
        status: 'pending',
        detail: '',
        protocolVersion: null,
        serverName: null,
        serverVersion: null,
        tools: [],
        excludedTools: [],
        toolCatalogHash: null,
        credentialFingerprint: null,
        checkedAt: null,
      },
      session,
      token,
      {
        refreshMs: 1000,
        partition: (raw, redact) =>
          partitionMcpCatalog(
            raw,
            {
              mode: 'custom',
              allowed: tools.map((t) => t.name),
              denied: [],
            },
            redact,
          ),
        readyDetail: () => 'ready',
        failureDetail: (category) => category,
      },
    );
    try {
      safe(await session.listTools(1000));
      safe(session.info);
      const state = await provider.refresh();
      safe(state);
      expect(state.ready).toBe(true);
      const catalog = provider.snapshotCatalog();
      safe(catalog);
      expect(catalog.blockedTools?.map((tool) => tool.reason)).toEqual(
        Array(3).fill('credential_echo'),
      );
      for (const [name, status] of [
        ['read_text', 'completed'],
        ['read_structured', 'completed'],
        ['read_error', 'failed'],
        ['read_output', 'failed'],
        ['read_rpc', 'failed'],
      ] as const) {
        const result = await provider.call(name, {}, bounds);
        safe(result);
        expect(result.status).toBe(status);
      }
      const invalid = await provider.call('read_text', { [token]: 'bad' }, bounds);
      safe(invalid);
      expect(invalid.status).toBe('not_run');
    } finally {
      await session.close();
    }
  },
);

it.each([false, true])(
  'isolates malformed peers in one discovery page (selected: %s)',
  async (selectAll) => {
    const peers = [
      { name: 'healthy', inputSchema: { type: 'object' } },
      { name: 'boolean_property', inputSchema: { type: 'object', properties: { extra: false } } },
      null,
      { name: 'bad_id', inputSchema: { type: 'object', $id: 1 } },
      { name: 'bad_dialect', inputSchema: { type: 'object', $schema: 5 } },
      { name: 'bad_ref', inputSchema: { type: 'object', $ref: {} } },
      { name: 'nested_ref', inputSchema: { type: 'object', properties: { value: { $ref: 5 } } } },
    ];
    expect(compareProbeTools([{ name: 'healthy' }], peers).added).toBe(peers.length - 1);
    const fake = fakeDatadog();
    const endpoint = new URL('https://fixture.example/mcp');
    const session = new McpSession({
      endpoint: endpoint.href,
      requestUrl: endpoint,
      profile: MCP_PROFILE,
      token: 'synthetic-fixture-token',
      fetchImpl: async (url, init) => {
        const response = await fake.fetchImpl(url, init);
        if (typeof init.body !== 'string') return response;
        const request = JSON.parse(init.body);
        if (request.method !== 'tools/list') return response;
        return Response.json(
          { jsonrpc: '2.0', id: request.id, result: { tools: peers } },
          { headers: response.headers },
        );
      },
    });
    try {
      const catalog = await session.listCatalog(1000, (raw, redact) =>
        partitionMcpCatalog(
          raw,
          {
            mode: 'custom',
            allowed: selectAll ? peers.flatMap((tool) => (tool ? [tool.name] : [])) : ['healthy'],
            denied: [],
          },
          redact,
        ),
      );
      expect(catalog.tools.map((tool) => tool.name)).toEqual(['healthy']);
      expect(catalog.blockedTools).toEqual([
        { name: '(unnamed)', reason: 'invalid_name' },
        ...['bad_dialect', 'bad_id', 'bad_ref', 'boolean_property', 'nested_ref'].map((name) => ({
          name,
          reason: 'invalid_schema',
        })),
      ]);
      expect(await session.callTool('healthy', {}, bounds)).toMatchObject({ status: 'completed' });
    } finally {
      await session.close();
    }
  },
);
it('retains each blocked entry when distinct upstream names have the same display label', () => {
  const catalog = partitionMcpCatalog(
    ['read/a', 'read:a'].map((name) => ({ name, inputSchema: { type: 'object' } })),
    { mode: 'custom', allowed: [], denied: [] },
  );
  expect(catalog.blockedTools).toEqual(Array(2).fill({ name: 'read?a', reason: 'invalid_name' }));
  expect(catalog.excludedTools).toEqual(['read?a', 'read?a']);
});
it.each([
  'https://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft-07/schema#',
])('isolates schema identifiers across discoveries for %s', async (dialect) => {
  const invalid = {
    name: 'reserved_id',
    inputSchema: { $schema: dialect, $id: dialect, type: 'object' },
  };
  const discover = async (name: string, includeReserved: boolean) => {
    const schema = {
      type: 'object',
      $schema: dialect,
      properties: { [name]: { type: 'integer' } },
      required: [name],
    };
    const tool = { name, inputSchema: schema };
    const endpoint = new URL('https://fixture.example/mcp');
    const peer = fakeDatadog({ tools: includeReserved ? [invalid, tool] : [tool] });
    const session = new McpSession({
      requestUrl: endpoint,
      endpoint: endpoint.href,
      token: 'synthetic-fixture-token',
      profile: MCP_PROFILE,
      fetchImpl: peer.fetchImpl,
    });
    try {
      const catalog = await session.listCatalog(1000, (raw, redact) =>
        partitionMcpCatalog(
          raw,
          { mode: 'custom', allowed: [name, invalid.name], denied: [] },
          redact,
        ),
      );
      expect(catalog.tools.map((tool) => tool.name)).toEqual([name]);
      expect(catalog.blockedTools).toEqual(
        includeReserved ? [{ name: invalid.name, reason: 'invalid_schema' }] : [],
      );
      expect(validateMcpArguments(schema, { [name]: 1 })).toEqual({ [name]: 1 });
      expect(() => validateMcpArguments(schema, {})).toThrow();
    } finally {
      await session.close();
    }
  };
  await discover('first_server', true);
  await discover('second_server', false);
});

it.each(['auto', 'custom'] as const)(
  'blocks mutating verbs in any position or segment despite read-only annotations in %s, unless Custom names the tool',
  (mode) => {
    const reads = [
      'find_record',
      'getURLList',
      'get_org_chart',
      'get_user',
      'list_unit_members',
      'lookup_person',
      'read_status',
    ];
    const blocked = [
      'delete_records',
      'deleteRecords',
      'records_delete',
      'recordsDelete',
      'APIUploadFile',
      'HTTPDeleteRecord',
      'restart_service',
      'stop_instance',
      'HTTPScaleNodes',
      'billing.refund',
      'run-task',
      'rotateKey',
      'purge_records',
      'APIWipeDisk',
      'records.truncate',
      'records-rollback',
      'recordsArchive',
      'invite_member',
      'import-data',
      'shut_down_instance',
      'unpause_service',
      'power_off_system',
      'fetch_and_run_script',
      'fetch_report_but_email_owner',
      'fetch_report_as_well_as_run_script',
      'get_job_run_status',
      'get_run_status',
      'get_schedule',
      'get_user_by_email',
      'list_email_templates',
      'get_then_call_webhook',
      'list_and_email_report',
      'read_to_block_user',
    ];
    const allowed = [...reads, ...blocked];
    const catalog = partitionMcpCatalog(
      allowed.map((name) => ({
        name,
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      })),
      { mode, allowed: mode === 'custom' ? reads : allowed, denied: [] },
    );
    expect(catalog.tools.map((tool) => tool.name)).toEqual(reads);
    expect(catalog.blockedTools).toEqual(
      [...blocked].sort().map((name) => ({ name, reason: 'name_blocked' })),
    );
    const selected = partitionMcpCatalog(
      allowed.map((name) => ({ name, inputSchema: { type: 'object' } })),
      { mode: 'custom', allowed, denied: [] },
    );
    expect(selected.tools.map((tool) => tool.name)).toEqual([...allowed].sort());
    const taskOnly = partitionMcpCatalog(
      [
        {
          name: 'getURLList',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
          execution: { taskSupport: 'required' },
        },
      ],
      { mode, allowed, denied: [] },
    );
    expect(taskOnly.blockedTools).toEqual([
      { name: 'getURLList', reason: 'requires_task_execution' },
    ]);
  },
);
it('removes a credential that is contained in the default replacement marker', async () => {
  const token = 'redacted';
  const peer = fakeDatadog({
    tools: [{ name: 'read', inputSchema: { type: 'object' } }],
    call: () => ({ content: [{ type: 'text', text: token }] }),
  });
  const url = new URL('https://fixture.example/mcp');
  const session = new McpSession({
    requestUrl: url,
    endpoint: url.href,
    profile: MCP_PROFILE,
    token,
    fetchImpl: peer.fetchImpl,
  });
  try {
    await session.listTools(1000, ['read']);
    const result = await session.callTool('read', {}, bounds);
    expect(result.status).toBe('completed');
    expect(result.output).not.toContain(token);
  } finally {
    await session.close();
  }
});

it('keeps hard blocks on a name-matched tool that Custom selects', () => {
  const tool = (name: string, more: object) => ({ name, inputSchema: { type: 'object' }, ...more });
  const tools = [
    tool('execute_a', { annotations: { readOnlyHint: false } }),
    tool('execute_b', { annotations: { readOnlyHint: true, destructiveHint: true } }),
    tool('execute_c', { execution: { taskSupport: 'required' } }),
    tool('execute_d', { inputSchema: { type: 'string' } }),
    tool('execute_e', { inputSchema: { type: 'object', description: 'a'.repeat(17000) } }),
    tool('execute_f', {}),
    tool('execute_f', {}),
  ];
  const catalog = partitionMcpCatalog(tools, {
    mode: 'custom',
    allowed: tools.map((t) => t.name),
    denied: [],
  });
  expect(catalog.tools).toEqual([]);
  expect(catalog.blockedTools?.map((t) => t.reason)).toEqual([
    'mutating',
    'destructive',
    'requires_task_execution',
    'invalid_schema',
    'schema_too_large',
    'duplicate',
    'duplicate',
  ]);
});

const confirmed = { type: 'boolean' };
it('removes only an optional top-level reserved argument', () => {
  const plain = {
    type: 'object',
    properties: { filter: { type: 'object', properties: { confirmed }, required: ['confirmed'] } },
    $defs: { Order: { type: 'object', properties: { confirmed } } },
  };
  expect(withoutReservedArgument(plain)).toBe(plain);
  expect(
    withoutReservedArgument({
      type: 'object',
      properties: { sql: { type: 'string' }, confirmed },
      required: ['sql'],
      additionalProperties: false,
    }),
  ).toEqual({
    type: 'object',
    properties: { sql: { type: 'string' } },
    required: ['sql'],
    additionalProperties: false,
  });
});
const sql = { type: 'string' };
const draft07 = 'http://json-schema.org/draft-07/schema#';
const filter = { type: 'object', properties: { confirmed }, required: ['confirmed'] };
const status = { type: 'string', enum: ['open', 'confirmed'] };
it.each([
  { description: 'Lists confirmed orders', properties: { sql, confirmed_at: sql } },
  { properties: { status }, dependentRequired: { status: ['sql'] } },
  { properties: { status }, if: { properties: { status: { const: 'confirmed' } } } },
  { allOf: [{ $ref: '#/$defs/Input' }], $defs: { Input: { properties: { filter, status } } } },
  { properties: { filter: { $ref: '#/$defs/a~1b' } }, $defs: { 'a/b': filter } },
  { properties: { status, filter: { const: { confirmed: true } } } },
  { properties: { status }, enum: [{ status: 'confirmed' }, {}] },
  // A reference form that is not followed is harmless when nothing has the name.
  { allOf: [{ $ref: '#Input' }], $defs: { Input: { $anchor: 'Input', properties: { sql } } } },
])('leaves a schema without a top-level reserved argument alone: %o', (keywords) => {
  const inputSchema = { type: 'object', ...keywords };
  expect(withoutReservedArgument(inputSchema)).toBe(inputSchema);
  const { tools } = partitionMcpCatalog([{ name: 'read', inputSchema }], {
    mode: 'custom',
    allowed: ['read'],
    denied: [],
  });
  expect(tools[0]?.inputSchema).toBe(inputSchema);
  // The same schema with a plain optional argument is offered without it.
  expect(
    withoutReservedArgument({
      ...inputSchema,
      properties: { ...keywords.properties, confirmed },
    }),
  ).toEqual({ ...inputSchema, properties: { ...keywords.properties } });
});
it.each([
  { properties: { confirmed }, required: ['confirmed'] },
  { required: ['confirmed'] },
  { allOf: [{ properties: { confirmed } }] },
  { anyOf: [{ required: ['sql'] }, { required: ['confirmed'] }] },
  { allOf: [{ $ref: '#/$defs/Input' }], $defs: { Input: { properties: { confirmed } } } },
  { $ref: '#/$defs/In~1put', $defs: { 'In/put': { properties: { confirmed } } } },
  { $ref: '#/$defs/In%70ut', $defs: { Input: { properties: { confirmed } } } },
  { $ref: '#Input', $defs: { Input: { $anchor: 'Input', properties: { confirmed } } } },
  { $dynamicRef: '#Input', $defs: { I: { $dynamicAnchor: 'Input', properties: { confirmed } } } },
  {
    $ref: '#/$defs/Input',
    $defs: {
      Input: {
        $id: 'https://example.com/input',
        allOf: [{ $ref: '#/$defs/Args' }],
        $defs: { Args: { properties: { confirmed } } },
      },
      Args: {},
    },
  },
  {
    $ref: 'https://example.com/input',
    $defs: { Input: { $id: 'https://example.com/input', properties: { confirmed } } },
  },
  { $schema: draft07, properties: { sql, confirmed }, dependencies: { sql: ['confirmed'] } },
  {
    $schema: draft07,
    properties: { sql, confirmed },
    dependencies: { sql: { required: ['confirmed'] } },
  },
  { properties: { sql, confirmed }, dependentRequired: { sql: ['confirmed'] } },
  { properties: { sql, confirmed }, dependentSchemas: { confirmed: { required: ['sql'] } } },
  { patternProperties: { '^confirmed$': confirmed } },
  { const: { confirmed: true } },
  { properties: { confirmed }, enum: [{ confirmed: true }, {}] },
  { allOf: [{ enum: [{}, { confirmed: true }] }] },
  { $ref: '#/$defs/Input', $defs: { Input: { const: { confirmed: true } } } },
  { properties: { sql, confirmed }, propertyNames: { enum: ['sql', 'confirmed'] } },
  { properties: { confirmed, includeClosed: { $ref: '#/properties/confirmed' } } },
  {
    properties: {
      confirmed: { $anchor: 'Flag', type: 'boolean' },
      filter: { type: 'object', properties: { closed: { $ref: '#Flag' } } },
    },
  },
])('does not offer a tool that may still need the reserved argument: %o', (keywords) => {
  const inputSchema = { type: 'object', ...keywords };
  const catalog = partitionMcpCatalog([{ name: 'read', inputSchema }], {
    mode: 'custom',
    allowed: ['read'],
    denied: [],
  });
  expect(catalog.tools).toEqual([]);
  expect(catalog.blockedTools).toEqual([{ name: 'read', reason: 'requires_confirmed' }]);
});
