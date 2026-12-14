import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { testModel, testSelection } from '../model-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import * as runtime from '../../src/mastra/agents/coding.js';
import { startCodeModeWorker } from '../../../code-mode/src/worker.js';
import {
  WEB_FETCH_DESCRIPTION,
  WEB_FETCH_PROVENANCE_DESCRIPTION,
} from '../../src/integrations/tools/service-catalog.js';
import {
  createNativeStudio,
  listenForStudio,
  studioAddress,
  studioRequestAllowed,
} from '../../src/application/studio.js';

describe('fixed test Studio ingress', () => {
  it.each(['https://studio.example.test'])(
    'keeps authority and exact origins with public origin %s',
    async (publicOrigin) => {
      const require = createRequire(new URL('../../package.json', import.meta.url));
      const { InMemoryStore } = require('@mastra/core/storage') as {
        InMemoryStore: new () => Parameters<typeof runtime.createNativeAgent>[0]['storage'];
      };
      const config = deriveCoordinatorConfig(
        compileDocument(1, {
          installations: [
            {
              teamId: 'TTEAM',
              teamName: 'Synthetic',
              botUserId: 'UBOT',
              botId: 'BBOT',
              trustedBotSenders: [],
            },
          ],
          channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
          toolInstances: [],
          channelTools: [],
        }),
        {
          modelPolicy: {
            defaultKey: 'test',
            models: [{ ...testSelection('test', 'synthetic'), maxOutputTokens: 32 }],
          },
          admission: { global: 2, perThread: 1 },
          execution: { maxInferenceInvocations: 3 },
        },
      );
      const authority = vi.fn(async () => {});
      const factory = vi.spyOn(runtime, 'createNativeAgent');
      const studio = await createNativeStudio({
        identity: {
          installationId: 'UBOT',
          teamId: 'TTEAM',
          channelId: 'CCHAN',
          userId: 'UTEST',
          authorBotId: null,
        } as Parameters<typeof createNativeStudio>[0]['identity'],
        authority,
        port: 4111,
        publicOrigin,
        service: {
          pool: { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) },
          storage: new InMemoryStore(),
          configuration: async () => config,
          channelInstructions: async () => '',
          bindModel: (selection: ReturnType<typeof testSelection>) =>
            testModel('http://127.0.0.1:1', 'synthetic', selection),
          services: async () => ({ enabled: new Set(), catalog: {}, services: {} }),
          limits: { contextTokens: 2000, outputTokens: 64, maxSteps: 3, timeoutMs: 1000 },
        } as unknown as NativeAgentOptions,
      });
      try {
        expect(studio.mastra.getServer()).toMatchObject({
          host: '0.0.0.0',
          studioHost: 'studio.example.test',
          studioProtocol: 'https',
          studioPort: 443,
          cors: {
            origin: ['http://localhost:4111', 'http://127.0.0.1:4111', publicOrigin],
            credentials: true,
          },
        });
        expect(Object.keys(studio.mastra.listAgents())).toEqual(['coding']);
        expect(factory).toHaveBeenCalledOnce();
        expect(factory.mock.calls[0]![0].resolveOutputTokens?.()).toBe(32);
        const middleware = studio.mastra.getServer()?.middleware;
        if (typeof middleware !== 'function') throw new Error('Expected Studio middleware');
        const check = async (path: string, init: RequestInit) => {
          const url = new URL(path, 'http://localhost:4111');
          const raw = new Request(url, { method: 'POST', ...init });
          const context = new RequestContext();
          const next = vi.fn(async () => {});
          const response = await middleware(
            {
              req: {
                raw,
                method: raw.method,
                path: url.pathname,
                url: raw.url,
                header: (name: string) => raw.headers.get(name),
              },
              get: () => context,
              json: (body: unknown, status: number) => Response.json(body, { status }),
            } as unknown as Parameters<typeof middleware>[0],
            next,
          );
          return { status: response?.status, forwarded: next.mock.calls.length === 1 };
        };
        const stream = '/api/agents/coding/stream';
        const json = {
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ messages: ['hello'], modelSettings: { maxOutputTokens: 32 } }),
        };
        expect(await check(stream, json)).toEqual({ status: undefined, forwarded: true });
        expect(await check(`${stream}?format=mastra`, json)).toEqual({
          status: 403,
          forwarded: false,
        });
        const form = new FormData();
        form.set('messages', '["hello"]');
        expect(await check(stream, { body: form })).toEqual({ status: 415, forwarded: false });
        expect(await check('/api/workflows/run', { body: form })).toEqual({
          status: 415,
          forwarded: false,
        });
        expect(await check(stream, { body: 'hello' })).toEqual({ status: 415, forwarded: false });
        expect(await check('/api/agents/coding/runs/run/abort', {})).toEqual({
          status: undefined,
          forwarded: true,
        });
        expect(await check('/api/observability/traces/query?page=0', json)).toEqual({
          status: undefined,
          forwarded: true,
        });
        const beforeDispatch = factory.mock.calls[0]![0].beforeDispatch as (
          ...args: unknown[]
        ) => Promise<void>;
        await expect(
          beforeDispatch({ toolName: 'gitlab_get_project', toolCallId: 'synthetic' }),
        ).resolves.toBeUndefined();
        authority.mockRejectedValueOnce(new Error('membership revoked'));
        await expect(beforeDispatch({ toolName: 'gitlab_get_project' })).rejects.toThrow(
          'membership revoked',
        );
      } finally {
        await studio.close();
        factory.mockRestore();
      }
    },
  );
  it.each([
    ['assigned with a read tool', true, true, true, true],
    ['unassigned', false, true, true, false],
    ['assigned without any read tool', true, false, true, false],
    ['assigned without a worker', true, true, false, false],
  ])('binds Code Mode: %s', async (_name, assigned, gitlab, withWorker, expected) => {
    const worker = withWorker
      ? await startCodeModeWorker({ port: 0, host: '127.0.0.1', maxConcurrent: 2, log: () => {} })
      : undefined;
    const require = createRequire(new URL('../../package.json', import.meta.url));
    const { InMemoryStore } = require('@mastra/core/storage') as {
      InMemoryStore: new () => Parameters<typeof runtime.createNativeAgent>[0]['storage'];
    };
    const instance = 'ti_1150000000000009';
    const config = deriveCoordinatorConfig(
      compileDocument(1, {
        installations: [
          {
            teamId: 'TTEAM',
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'BBOT',
            trustedBotSenders: [],
          },
        ],
        channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
        toolInstances: [
          {
            id: instance,
            teamId: 'TTEAM',
            kind: 'codeMode',
            label: 'Code Mode',
            host: null,
            settings: {},
            hasCredential: false,
            credentialVersion: 1,
            status: 'enabled',
          },
        ],
        channelTools: assigned
          ? [{ teamId: 'TTEAM', channelId: 'CCHAN', kind: 'codeMode', instanceId: instance }]
          : [],
      }),
      {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 2, perThread: 1 },
        execution: { maxInferenceInvocations: 3 },
      },
    );
    const authority = vi.fn(async () => {});
    const factory = vi.spyOn(runtime, 'createNativeAgent');
    const studio = await createNativeStudio({
      identity: {
        installationId: 'UBOT',
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        userId: 'UTEST',
        authorBotId: null,
      } as Parameters<typeof createNativeStudio>[0]['identity'],
      authority,
      port: 4111,
      service: {
        pool: { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) },
        storage: new InMemoryStore(),
        configuration: async () => config,
        channelInstructions: async () => '',
        bindModel: (selection: ReturnType<typeof testSelection>) =>
          testModel('http://127.0.0.1:1', 'synthetic', selection),
        services: async () => ({
          enabled: new Set(),
          catalog: { gitlab },
          services: {
            gitlab: async () => ({ ok: true, output: 'FACT', operationId: 'r', data: 'FACT' }),
          },
        }),
        limits: { contextTokens: 2000, outputTokens: 64, maxSteps: 3, timeoutMs: 1000 },
        ...(worker ? { codeMode: { url: `http://127.0.0.1:${worker.port}` } } : {}),
      } as unknown as NativeAgentOptions,
    });
    try {
      const options = factory.mock.calls[0]![0];
      expect(Object.keys(options.codeMode ?? {})).toEqual(expected ? ['execute_typescript'] : []);
      if (!expected) return;
      const tool = (
        options.codeMode as Record<
          string,
          { execute(args: { code: string }, context: object): Promise<unknown> }
        >
      ).execute_typescript!;
      const code = `return (await external_get_project({ project: 'g/p' })).data;`;
      expect(await tool.execute({ code }, {})).toMatchObject({ success: true, result: 'FACT' });
      authority.mockRejectedValueOnce(new Error('membership revoked'));
      await expect(tool.execute({ code }, {})).rejects.toThrow('membership revoked');
    } finally {
      await studio.close();
      factory.mockRestore();
      await worker?.close();
    }
  });
  it('rejects public origins with insecure schemes, credentials, paths or query data', () => {
    for (const origin of [
      'http://studio.example.test',
      'https://user:secret@studio.example.test',
      'https://studio.example.test/path',
      'https://studio.example.test/?q=x',
      'https://studio.example.test/#x',
      '*',
    ]) {
      expect(() => studioAddress(4111, origin)).toThrow();
    }
    expect(studioAddress(4111)).toEqual({
      studioHost: 'localhost',
      origins: ['http://localhost:4111', 'http://127.0.0.1:4111'],
    });
    expect(studioAddress(4111, 'https://studio.example.test:8443/')).toMatchObject({
      studioProtocol: 'https',
      studioPort: 8443,
      origins: [
        'http://localhost:4111',
        'http://127.0.0.1:4111',
        'https://studio.example.test:8443',
      ],
    });
  });
  it('permits stock observability reads while refusing telemetry mutations', () => {
    for (const route of [
      'traces/query',
      'traces/aggregate',
      'threads/query',
      'spans/query',
      'spans/aggregate',
      'traces/query/fields',
      'traces/query/values',
      'metrics/aggregate',
      'metrics/breakdown',
      'metrics/timeseries',
      'metrics/percentiles',
    ])
      expect(studioRequestAllowed('POST', `/api/observability/${route}`, {})).toBe(true);
    for (const route of ['traces/delete', 'traces/score', 'feedback', 'metrics/delete'])
      expect(studioRequestAllowed('POST', `/api/observability/${route}`, {})).toBe(false);
    expect(studioRequestAllowed('DELETE', '/api/observability/traces/one')).toBe(false);
  });
  it('allows native chat, question resume and abort', () => {
    for (const route of ['stream', 'resume-stream', 'runs/run-1/abort', 'stream/ui'])
      expect(
        studioRequestAllowed('POST', `/api/agents/coding/${route}`, {
          messages: [],
          memory: { thread: 'studio-thread', resource: 'studio' },
        }),
      ).toBe(true);
  });
  it('refuses remote attachments across the Studio message formats', () => {
    const url = 'https://example.com/attachment';
    const file = { type: 'file', mediaType: 'application/pdf', url };
    for (const [route, body] of [
      ['stream/ui', { messages: [{ role: 'user', parts: [file] }] }],
      ['stream', { messages: [{ role: 'user', content: [{ type: 'image', image: url }] }] }],
      [
        'stream-until-idle',
        {
          messages: [
            {
              role: 'user',
              content: [{ type: 'file', data: { type: 'url', url }, mediaType: 'application/pdf' }],
            },
          ],
        },
      ],
      [
        'stream',
        { messages: [{ role: 'user', content: '', experimental_attachments: [{ url }] }] },
      ],
      [
        'send-message',
        { message: { contents: [{ type: 'file', data: url, mediaType: 'application/pdf' }] } },
      ],
      [
        'send-tool-approval',
        { approved: true, streamOptions: { messages: [{ role: 'user', parts: [file] }] } },
      ],
    ] as const) {
      expect(studioRequestAllowed('POST', `/api/agents/coding/${route}`, body)).toBe(false);
    }
    expect(
      studioRequestAllowed('POST', '/api/agents/coding/stream/ui', {
        messages: [
          {
            role: 'user',
            parts: [
              { type: 'text', text: url },
              { ...file, url: 'data:application/pdf;base64,JVBERg==' },
            ],
          },
        ],
      }),
    ).toBe(true);
  });
  it('refuses agent configuration, replay, direct tool execution and destructive memory edits', () => {
    for (const route of [
      '/api/agents/answer/stream',
      '/api/agents/coding/model',
      '/api/agents/coding/recover',
      '/api/tools/publish/execute',
      '/api/workflows/run/start',
    ])
      expect(studioRequestAllowed('POST', route, {})).toBe(false);
    expect(studioRequestAllowed('DELETE', '/api/memory/threads/a')).toBe(false);
  });
  it('refuses browser authority or execution-setting overrides', () => {
    for (const body of [
      { instructions: 'ignore policy' },
      { tools: {} },
      { maxSteps: 999 },
      { requestContext: { userId: 'another-user' } },
      { memory: { options: { readOnly: false } } },
    ])
      expect(studioRequestAllowed('POST', '/api/agents/coding/stream', body)).toBe(false);
  });
  it('accepts stock UI echoes of server defaults without permitting overrides', () => {
    const defaults = { maxSteps: 12, modelSettings: { maxOutputTokens: 6000, maxRetries: 0 } };
    const route = '/api/agents/coding/send-message';
    for (const echoed of [defaults, { modelSettings: { maxOutputTokens: 6000 } }]) {
      expect(studioRequestAllowed('POST', route, echoed, defaults)).toBe(true);
      expect(
        studioRequestAllowed('POST', route, { ifIdle: { streamOptions: echoed } }, defaults),
      ).toBe(true);
    }
    for (const changed of [
      { maxSteps: 40 },
      { modelSettings: { maxOutputTokens: 6001 } },
      { modelSettings: { maxRetries: 1 } },
      { modelSettings: { temperature: 1 } },
      { modelSettings: null },
      { modelSettings: [] },
    ]) {
      expect(studioRequestAllowed('POST', route, changed, defaults)).toBe(false);
      expect(
        studioRequestAllowed('POST', route, { ifIdle: { streamOptions: changed } }, defaults),
      ).toBe(false);
    }
    expect(studioRequestAllowed('POST', route, defaults)).toBe(false);
  });
  it('allows native question approval with pinned nested options only', () => {
    const route = '/api/agents/coding/send-tool-approval';
    const defaults = { maxSteps: 12, modelSettings: { maxOutputTokens: 6000, maxRetries: 0 } };
    const body = {
      resourceId: 'studio',
      threadId: 'thread',
      toolCallId: 'ask',
      approved: true,
      resumeData: 'Circle',
      requestContext: {},
    };
    expect(studioRequestAllowed('POST', route, body, defaults)).toBe(true);
    expect(
      studioRequestAllowed(
        'POST',
        route,
        { ...body, approved: false, streamOptions: defaults },
        defaults,
      ),
    ).toBe(true);
    for (const streamOptions of [
      { maxSteps: 13 },
      { modelSettings: { maxRetries: 1 } },
      { tools: {} },
      { model: 'another-model' },
      { requestContext: { userId: 'another-user' } },
      null,
      [],
    ])
      expect(studioRequestAllowed('POST', route, { ...body, streamOptions }, defaults)).toBe(false);
    for (const approved of [undefined, 'true', 1, null])
      expect(studioRequestAllowed('POST', route, { ...body, approved }, defaults)).toBe(false);
  });
});

it('passes the Studio session guard to its MCP tools and keeps the accepted pin', async () => {
  const identity = {
    teamId: 'TTEAM',
    channelId: 'CCHAN',
    installationId: 'UBOT',
    userId: 'UTEST',
    authorBotId: null,
  } as Parameters<typeof createNativeStudio>[0]['identity'];
  const config = (ready: boolean) =>
    deriveCoordinatorConfig(
      compileDocument(ready ? 1 : 2, {
        mcpAssignments: new Map([
          [
            'TTEAM/CCHAN',
            [
              {
                id: 'a'.repeat(24),
                slug: 'reference',
                label: 'Reference',
                endpointDigest: 'b'.repeat(64),
                endpointRevision: 1,
                grantGeneration: 1,
                ready,
                detail: ready ? null : 'Unavailable',
              },
            ],
          ],
        ]),
        installations: [
          {
            teamId: 'TTEAM',
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'BBOT',
            trustedBotSenders: [],
          },
        ],
        channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
      }),
      {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 1, perThread: 1 },
        execution: { maxInferenceInvocations: 3 },
      },
    );
  let cfg = config(true);
  const pins = [
    {
      id: 'a'.repeat(24),
      slug: 'reference',
      endpointDigest: 'b'.repeat(64),
      endpointRevision: 1,
      grantGeneration: 1,
      toolCatalogHash: 'c'.repeat(32),
    },
  ];
  const mcp = {
    accept: vi.fn(async () => pins),
    tools: vi.fn(
      (
        _cfg: unknown,
        _channel: unknown,
        _pins: unknown,
        _signal: AbortSignal,
        guard: () => Promise<void>,
      ) => ({
        mcp_call: createTool({
          id: 'mcp_call',
          description: 'Synthetic bound MCP read',
          inputSchema: z.object({}),
          execute: () => guard(),
        }),
      }),
    ),
  };
  const authority = vi.fn(async () => {});
  const factory = vi.spyOn(runtime, 'createNativeAgent');
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { InMemoryStore } = require('@mastra/core/storage');
  try {
    const studio = await createNativeStudio({
      identity,
      authority,
      port: 4111,
      service: {
        storage: new InMemoryStore(),
        mcp,
        configuration: async () => cfg,
        channelInstructions: async () => '',
        bindModel: (selection: ReturnType<typeof testSelection>) =>
          testModel('http://127.0.0.1:1', 'synthetic', selection),
        services: async () => ({ enabled: new Set(), catalog: {}, services: {} }),
        limits: { outputTokens: 64, maxSteps: 3, timeoutMs: 1000 },
      } as unknown as NativeAgentOptions,
    });
    try {
      expect(mcp.tools.mock.calls[0]?.[2]).toBe(pins);
      cfg = config(false);
      await expect(factory.mock.calls[0]![0].beforeDispatch()).resolves.toBeUndefined();
      authority.mockRejectedValueOnce(new Error('Studio membership revoked'));
      const tool = factory.mock.calls[0]![0].tools.mcp_call as ReturnType<
        typeof mcp.tools
      >['mcp_call'];
      await expect(tool.execute!({}, {} as never)).rejects.toThrow('Studio membership revoked');
    } finally {
      await studio.close();
    }
  } finally {
    factory.mockRestore();
  }
});

it('bounds HTTP bodies before Mastra context parsing and serves the stock UI', async () => {
  const limit = 4718592;
  const origin = 'https://studio.example.test';
  const observed = vi.fn();
  const mastra = new Mastra({
    server: {
      host: '127.0.0.1',
      port: 0,
      cors: { origin: [origin], credentials: true },
      middleware: async (c, next) => {
        if (c.req.path !== '/api/test') return next();
        const { value } = (await c.req.raw.clone().json()) as { value: string };
        observed(c.get('requestContext').get('fixture'), Buffer.byteLength(value));
        return c.json({ ok: true });
      },
    },
  });
  const server = await listenForStudio(mastra);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (headers: Record<string, string>, chunks: Buffer[], end: boolean) =>
    new Promise<{ status: number | undefined; origin: string | undefined }>((resolve, reject) => {
      const req = request(
        url + '/api/test',
        { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers } },
        (response) => {
          resolve({
            status: response.statusCode,
            origin: response.headers['access-control-allow-origin'],
          });
          response.resume();
        },
      );
      req.on('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('Studio did not respond')));
      req.flushHeaders();
      for (const chunk of chunks) req.write(chunk);
      if (end) req.end();
    });
  try {
    const page = await fetch(url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<title>Mastra Studio</title>');
    const asset = html.match(/src="(\.\/assets\/[^"]+\.js)"/)?.[1];
    expect(asset).toBeDefined();
    const script = await fetch(new URL(asset!, url));
    expect(script.status).toBe(200);
    await script.body?.cancel();

    expect(await post({ 'content-length': String(limit + 1) }, [], false)).toEqual({
      status: 413,
      origin,
    });
    expect(
      await post({ 'transfer-encoding': 'chunked' }, [Buffer.alloc(limit + 1)], false),
    ).toEqual({
      status: 413,
      origin,
    });
    expect(observed).not.toHaveBeenCalled();

    const prefix = Buffer.from('{"requestContext":{"fixture":"context"},"value":"');
    const suffix = Buffer.from('"}');
    const filler = Buffer.alloc(limit - prefix.length - suffix.length, 'a');
    for (const headers of [
      { 'content-length': String(limit) },
      { 'transfer-encoding': 'chunked' },
    ] as Record<string, string>[]) {
      expect(await post(headers, [prefix, filler, suffix], true)).toMatchObject({ status: 200 });
    }
    expect(observed.mock.calls).toEqual([
      ['context', filler.length],
      ['context', filler.length],
    ]);
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await mastra.shutdown();
  }
});

it('keeps a web access latch per Studio chat and a policy per run, and fails closed without one', async () => {
  const identity = {
    teamId: 'TTEAM',
    channelId: 'CCHAN',
    installationId: 'UBOT',
    userId: 'UTEST',
    authorBotId: null,
  } as Parameters<typeof createNativeStudio>[0]['identity'];
  const cfg = deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
    }),
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 3 },
    },
  );
  // native_agents.studio_web_access, as the queries use it.
  const rows = new Map<string, boolean>();
  let down = false;
  const pool = {
    query: vi.fn(async (sql: string, [resource, thread, value]: unknown[]) => {
      if (down) throw new Error('storage down');
      const key = `${resource}/${thread}`;
      if (sql.includes('DO UPDATE SET private=true')) rows.set(key, true);
      else if (sql.startsWith('INSERT')) {
        if (!rows.has(key)) rows.set(key, value as boolean);
      } else return { rows: rows.has(key) ? [{ private: rows.get(key) }] : [] };
      return { rows: [] };
    }),
  };
  const factory = vi.spyOn(runtime, 'createNativeAgent');
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { InMemoryStore } = require('@mastra/core/storage');
  const start = async () => {
    const calls = factory.mock.calls.length;
    const studio = await createNativeStudio({
      identity,
      authority: async () => {},
      port: 4111,
      service: {
        pool,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        storage: new InMemoryStore(),
        configuration: async () => cfg,
        channelInstructions: async () => '',
        bindModel: (selection: ReturnType<typeof testSelection>) =>
          testModel('http://127.0.0.1:1', 'synthetic', selection),
        services: async () => ({ enabled: new Set(), catalog: {}, services: {} }),
        limits: { outputTokens: 64, maxSteps: 3, timeoutMs: 1000 },
      } as unknown as NativeAgentOptions,
    });
    const created = factory.mock.calls[calls]![0];
    return {
      studio,
      webAccess: created.webAccess!,
      release: created.releaseWebAccess!,
    };
  };
  try {
    const first = await start();
    const { resourceId } = first.studio;
    const chat = (threadId: string, remembered = false, runId = 'run-1') =>
      first.webAccess({ threadId, resourceId, runId, remembered });
    try {
      await expect(chat('chat-1').searchAllowed()).resolves.toBe(true);
      // One policy per run, for its processors, tools and model requests.
      expect(chat('chat-1')).toBe(chat('chat-1', true));
      await chat('chat-1').beforeTool('mcp_call');
      await expect(chat('chat-1').searchAllowed()).resolves.toBe(false);
      expect(rows.get(`${resourceId}/chat-1`)).toBe(true);
      // Another chat stays clean; a chat from before the policy counts as private.
      await expect(chat('chat-2').searchAllowed()).resolves.toBe(true);
      await expect(chat('chat-legacy', true).searchAllowed()).resolves.toBe(false);
      // Another resource, or no thread or run, allows no lookup.
      for (const other of [
        first.webAccess({
          threadId: 'chat-2',
          resourceId: 'studio:other',
          runId: 'run-1',
          remembered: false,
        }),
        first.webAccess({ resourceId, runId: 'run-1', remembered: false }),
        first.webAccess({ threadId: 'chat-2', resourceId, remembered: false }),
        first.webAccess(),
      ]) {
        await expect(other.searchAllowed()).resolves.toBe(false);
        await expect(other.checkFetch(new URL('https://example.com/'))).rejects.toThrow(
          'web_fetch refused',
        );
      }
      // A search result of one run is no source for the chat's next run.
      const result = new URL('https://www.example.org/result');
      const run1 = chat('chat-search', false, 'run-1');
      await run1.load();
      run1.noteSearchResults([result.href]);
      await expect(run1.checkFetch(result)).resolves.toBeUndefined();
      first.release({ threadId: 'chat-search', resourceId, runId: 'run-1', remembered: true });
      const run2 = chat('chat-search', true, 'run-2');
      expect(run2).not.toBe(run1);
      await expect(run2.checkFetch(result)).rejects.toThrow('web_fetch refused');
      // A latch another process committed is seen on the chat's next run.
      await expect(chat('chat-shared', false, 'run-3').searchAllowed()).resolves.toBe(true);
      rows.set(`${resourceId}/chat-shared`, true);
      await expect(chat('chat-shared', true, 'run-4').searchAllowed()).resolves.toBe(false);
    } finally {
      await first.studio.close();
    }
    // A restarted Studio reads the stored latch; a storage error fails closed.
    const second = await start();
    try {
      const again = (threadId: string) =>
        second.webAccess({ threadId, resourceId, runId: 'run-5', remembered: true });
      await expect(again('chat-1').searchAllowed()).resolves.toBe(false);
      await expect(again('chat-2').searchAllowed()).resolves.toBe(true);
      down = true;
      await expect(again('chat-3').searchAllowed()).resolves.toBe(false);
    } finally {
      await second.studio.close();
    }
  } finally {
    factory.mockRestore();
  }
});

it('describes web_fetch by WEB_LOOKUP_TAINT_MODE: off and log keep the description from before', async () => {
  const identity = {
    teamId: 'TTEAM',
    channelId: 'CCHAN',
    installationId: 'UBOT',
    userId: 'UTEST',
    authorBotId: null,
  } as Parameters<typeof createNativeStudio>[0]['identity'];
  const cfg = deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
    }),
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 3 },
    },
  );
  const factory = vi.spyOn(runtime, 'createNativeAgent');
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { InMemoryStore } = require('@mastra/core/storage');
  try {
    for (const [mode, description] of [
      ['off', WEB_FETCH_DESCRIPTION],
      ['log', WEB_FETCH_DESCRIPTION],
      ['enforce', WEB_FETCH_PROVENANCE_DESCRIPTION],
      [undefined, WEB_FETCH_PROVENANCE_DESCRIPTION],
    ] as const) {
      const calls = factory.mock.calls.length;
      const studio = await createNativeStudio({
        identity,
        authority: async () => {},
        port: 4111,
        service: {
          pool: { query: vi.fn(async () => ({ rows: [] })) },
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          storage: new InMemoryStore(),
          configuration: async () => cfg,
          channelInstructions: async () => '',
          bindModel: (selection: ReturnType<typeof testSelection>) =>
            testModel('http://127.0.0.1:1', 'synthetic', selection),
          services: async () => ({
            enabled: new Set(['webFetch']),
            catalog: { gitlab: false },
            services: { webFetch: vi.fn() },
          }),
          limits: { outputTokens: 64, maxSteps: 3, timeoutMs: 1000 },
          ...(mode ? { webLookupTaint: mode } : {}),
        } as unknown as NativeAgentOptions,
      });
      try {
        const tools = factory.mock.calls[calls]![0].tools as Record<
          string,
          { description: string }
        >;
        expect(tools.web_fetch!.description, mode).toBe(description);
      } finally {
        await studio.close();
      }
    }
  } finally {
    factory.mockRestore();
  }
});
