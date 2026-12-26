import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JWT } from 'google-auth-library';
import { ProxyAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONTEXT_TOKENS, parseModelCatalog } from '../../../src/contracts/model-catalog.js';
import {
  loadModelProviders,
  type ModelBinding,
} from '../../../src/integrations/providers/access.js';
import { guardedModelFetch } from '../../../src/integrations/providers/transport.js';
import { createAnswerModel } from '../../../src/mastra/runtime/model.js';
import { testSelection } from '../../model-fixture.js';

const sleep = vi.hoisted(() => vi.fn(async (_ms: number, ..._rest: unknown[]) => undefined));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));

const options = { nativeDocuments: false, timeoutMs: 5000 };
const prompt = [
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'Synthetic input' }] },
];
const tool = {
  type: 'function' as const,
  name: 'lookup',
  description: 'Read a fixture',
  inputSchema: {
    type: 'object' as const,
    properties: { value: { type: 'string' as const } },
    required: ['value'],
  },
};

describe('provider catalog', () => {
  const entry = { key: 'primary', route: 'vertex-claude', model: 'claude-sonnet@20250514' };
  it('validates IDs and defaults, and rejects ambiguous configuration', () => {
    expect(parseModelCatalog(JSON.stringify([entry]), 'primary')).toEqual({
      defaultKey: 'primary',
      models: [{ ...entry, webSearch: false, contextTokens: DEFAULT_CONTEXT_TOKENS }],
    });
    expect(
      parseModelCatalog(JSON.stringify([{ ...entry, contextTokens: 150_000 }]), 'primary')
        .models[0],
    ).toMatchObject({ contextTokens: 150_000 });
    expect(
      parseModelCatalog(JSON.stringify([{ ...entry, label: 'Claude Sonnet 5.5' }]), 'primary')
        .models[0],
    ).toMatchObject({ key: 'primary', label: 'Claude Sonnet 5.5' });
    for (const catalog of [
      [entry, entry],
      [{ ...entry, route: 'gateway' }],
      [{ ...entry, model: '../traversal' }],
      [{ ...entry, model: 'https://example.test/model' }],
      [{ ...entry, model: '' }],
      [{ ...entry, key: 'default' }],
      [{ ...entry, baseURL: 'https://example.test' }],
      [{ ...entry, route: 'vertex-gemini', model: 'gemini-test', webSearch: true }],
      [{ ...entry, webSearch: 'true' }],
      [{ ...entry, contextTokens: 7_999 }],
      [{ ...entry, contextTokens: 1_000_001 }],
      [{ ...entry, contextTokens: 64_000.5 }],
      [{ ...entry, contextTokens: '64000' }],
      [{ ...entry, label: '' }],
      [{ ...entry, label: ' Claude' }],
      [{ ...entry, label: 5 }],
      [{ ...entry, label: '*Claude*' }],
      [{ ...entry, label: 'Claude\nSonnet' }],
      [{ ...entry, label: 'C'.repeat(49) }],
    ])
      expect(() => parseModelCatalog(JSON.stringify(catalog), 'primary')).toThrow('MODEL_CATALOG');
    expect(() => parseModelCatalog(JSON.stringify([entry]), 'absent')).toThrow('MODEL_DEFAULT_KEY');
  });

  it.each(['anthropic', 'openai'])(
    'binds direct %s keys and refuses ambiguous sources',
    (route) => {
      const name = 'NATIVE_' + route.toUpperCase() + '_API_KEY';
      const env = {
        MODEL_CATALOG: JSON.stringify([{ key: 'primary', route, model: 'fixture' }]),
        MODEL_DEFAULT_KEY: 'primary',
        [name]: 'synthetic-key',
      };
      const providers = loadModelProviders(env);
      expect(providers.bind(providers.modelPolicy.models[0]!).access).toEqual({
        connection: route,
        baseURL: `https://api.${route}.com/v1`,
        apiKey: 'synthetic-key',
      });
      expect(() => loadModelProviders({ ...env, [name + '_FILE']: '/synthetic/key' })).toThrow(
        'only one',
      );
    },
  );

  it('requires active credentials and projects the catalog without reading them in stub mode', () => {
    const env = {
      MODEL_CATALOG: JSON.stringify([entry]),
      MODEL_DEFAULT_KEY: 'primary',
      NATIVE_VERTEX_PROJECT: 'fixture-project',
      NATIVE_VERTEX_LOCATION: 'global',
    };
    expect(() => loadModelProviders(env)).toThrow('NATIVE_VERTEX_CREDENTIALS_FILE');
    const { modelPolicy, bind } = loadModelProviders({ ...env, NATIVE_MODEL_STUB: '1' });
    const selection = modelPolicy.models[0]!;
    expect(selection).toEqual({
      ...entry,
      route: 'anthropic',
      webSearch: false,
      connection: 'synthetic-messages',
      contextTokens: DEFAULT_CONTEXT_TOKENS,
    });
    expect(bind(selection).access).toMatchObject({ origin: 'http://model-stub:9877' });
    expect(() => bind({ ...selection, model: 'another' })).toThrow('model binding refused');
  });
});

it('sends a stateless Responses request and renders a URL annotation from the provider', async () => {
  const source = 'https://example.test/source';
  const response = {
    id: 'resp_fixture',
    model: 'gpt-5',
    created_at: 1795000000,
    status: 'completed',
    usage: { input_tokens: 7, output_tokens: 3 },
    output: [
      {
        type: 'web_search_call',
        id: 'ws_1',
        status: 'completed',
        action: { type: 'search', query: 'fixture', sources: [{ type: 'url', url: source }] },
      },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: 'Read the source.',
            annotations: [
              { type: 'url_citation', start_index: 9, end_index: 15, url: source, title: 'Source' },
            ],
          },
        ],
      },
    ],
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const authorizeSearch = vi.fn();
  const model = createAnswerModel(
    {
      selection: {
        key: 'gpt',
        route: 'openai',
        model: 'gpt-5',
        connection: 'openai',
        webSearch: true,
        contextTokens: 64000,
      },
      access: { connection: 'openai', apiKey: 'synthetic-openai' },
      async fetchImpl(input, init) {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return Response.json(response);
      },
    },
    { ...options, authorizeSearch },
  );
  const result = await model.doGenerate({
    prompt,
    tools: [
      tool,
      {
        type: 'provider',
        id: 'openai.web_search',
        name: 'web_search',
        args: { externalWebAccess: true },
      },
    ],
  });
  expect(calls).toMatchObject([
    {
      url: 'https://api.openai.com/v1/responses',
      body: {
        store: false,
        max_tool_calls: 1,
        include: expect.arrayContaining([
          'reasoning.encrypted_content',
          'web_search_call.action.sources',
        ]),
        tools: expect.arrayContaining([
          expect.objectContaining({ type: 'function', name: 'lookup' }),
          { type: 'web_search', external_web_access: true },
        ]),
      },
    },
  ]);
  expect(authorizeSearch).toHaveBeenCalledTimes(1);
  expect(result.content).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'text',
        text: 'Read the [source](https://example.test/source).',
      }),
      expect.objectContaining({ type: 'tool-result', toolName: 'web_search' }),
    ]),
  );
});

const { privateKey: VERTEX_PRIVATE_KEY } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function writeVertexFixture(directory: string) {
  const file = join(directory, 'vertex');
  writeFileSync(
    file,
    JSON.stringify({
      type: 'service_account',
      client_email: 'fixture@test-project.iam.gserviceaccount.com',
      private_key: VERTEX_PRIVATE_KEY.export({ format: 'pem', type: 'pkcs8' }),
      private_key_id: 'a'.repeat(40),
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  );
  return file;
}

it('sends unpaired surrogates as U+FFFD and keeps valid pairs', async () => {
  const bodies: string[] = [];
  const model = createAnswerModel(
    {
      selection: testSelection('claude', 'claude-fixture'),
      access: { connection: 'anthropic', apiKey: 'synthetic-anthropic' },
      async fetchImpl(_input, init) {
        bodies.push(String(init?.body));
        return Response.json({
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 7, output_tokens: 3 },
        });
      },
    },
    options,
  );
  await model.doGenerate({
    prompt: [
      { role: 'user', content: [{ type: 'text', text: '\udd10 first, then 🔐' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'lookup',
            output: {
              type: 'json',
              value: { rows: [{ ['cut \ud83d']: 'cut inside an emoji \ud83d' }] },
            },
          },
        ],
      },
    ],
    tools: [tool],
  });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toMatch(/\\ud[89a-f]/i);
  const messages = JSON.parse(bodies[0]!).messages;
  expect(messages[0].content[0].text).toBe('� first, then 🔐');
  expect(JSON.parse(messages[2].content[0].content)).toEqual({
    rows: [{ ['cut �']: 'cut inside an emoji �' }],
  });
});

it('uses one explicit Vertex service account for both wire formats and refreshes its token', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'support-model-fixture-'));
  try {
    const file = writeVertexFixture(directory);
    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      authorization: string | null;
    }> = [];
    let exchanges = 0;
    const fixtures = [
      { key: 'claude', model: 'claude-sonnet@20250514', route: 'vertex-claude' },
      { key: 'gemini', model: 'gemini-2.5-pro', route: 'vertex-gemini' },
    ];
    const providers = loadModelProviders(
      {
        MODEL_CATALOG: JSON.stringify(fixtures),
        MODEL_DEFAULT_KEY: 'claude',
        NATIVE_VERTEX_PROJECT: 'fixture-project',
        NATIVE_VERTEX_LOCATION: 'europe-west1',
        NATIVE_VERTEX_CREDENTIALS: readFileSync(file, 'utf8'),
      },
      async (input, init) => {
        expect(init?.redirect).toBe('error');
        const url = String(input);
        if (url === 'https://oauth2.googleapis.com/token') {
          exchanges++;
          expect(String(init?.body)).toContain('grant_type=');
          return Response.json({
            token_type: 'Bearer',
            access_token: `fixture-${exchanges}`,
            expires_in: 1,
          });
        }
        calls.push({
          url,
          body: JSON.parse(String(init?.body)),
          authorization: new Headers(init?.headers).get('authorization'),
        });
        if (url.endsWith(':rawPredict'))
          return Response.json({
            id: 'msg_fixture',
            type: 'message',
            model: 'claude-sonnet',
            role: 'assistant',
            content: [{ type: 'text', text: 'Claude synthetic' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 7, output_tokens: 3 },
          });
        return Response.json({
          candidates: [
            {
              content: { parts: [{ text: 'Gemini synthetic' }], role: 'model' },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
        });
      },
    );
    for (const selection of providers.modelPolicy.models) {
      const model = createAnswerModel(providers.bind(selection), options);
      const result = await model.doGenerate({ prompt, tools: [tool] });
      expect(result.content).toEqual([
        expect.objectContaining({ type: 'text', text: expect.stringMatching(/synthetic$/) }),
      ]);
    }
    expect(exchanges).toBe(2);
    expect(calls).toMatchObject([
      {
        url: 'https://europe-west1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/europe-west1/publishers/anthropic/models/claude-sonnet@20250514:rawPredict',
        authorization: 'Bearer fixture-1',
        body: {
          anthropic_version: 'vertex-2023-10-16',
          tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
        },
      },
      {
        url: 'https://europe-west1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/europe-west1/publishers/google/models/gemini-2.5-pro:generateContent',
        authorization: 'Bearer fixture-2',
        body: { tools: [{ functionDeclarations: [{ name: 'lookup' }] }] },
      },
    ]);
    expect(calls[0]?.body).not.toHaveProperty('model');
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('does not retry failed OAuth and cancels only the caller waiting for a shared refresh', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'support-model-fixture-'));
  try {
    const file = writeVertexFixture(directory);
    let signalReady!: (signal: AbortSignal) => void;
    let sendToken!: (response: Response) => void;
    const tokenStarted = new Promise<AbortSignal>((resolve) => {
      signalReady = resolve;
    });
    const tokenResponse = new Promise<Response>((resolve) => {
      sendToken = resolve;
    });
    let exchanges = 0;
    let dispatches = 0;
    const providers = loadModelProviders(
      {
        MODEL_CATALOG: JSON.stringify([
          { key: 'gemini', model: 'gemini-2.5-pro', route: 'vertex-gemini' },
        ]),
        MODEL_DEFAULT_KEY: 'gemini',
        NATIVE_VERTEX_PROJECT: 'fixture-project',
        NATIVE_VERTEX_LOCATION: 'global',
        NATIVE_VERTEX_CREDENTIALS_FILE: file,
      },
      async (input, init) => {
        if (String(input) === 'https://oauth2.googleapis.com/token') {
          exchanges++;
          if (exchanges === 1) return new Response(null, { status: 503 });
          signalReady(init!.signal!);
          return tokenResponse;
        }
        dispatches++;
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-shared');
        return Response.json({
          candidates: [
            {
              content: { parts: [{ text: 'Still running' }], role: 'model' },
              finishReason: 'STOP',
            },
          ],
        });
      },
    );
    const model = createAnswerModel(providers.bind(providers.modelPolicy.models[0]!), options);
    await expect(model.doGenerate({ prompt })).rejects.toThrow('provider_auth');
    expect(exchanges).toBe(1);
    expect(dispatches).toBe(0);
    const cancelled = new AbortController();
    const first = expect(
      model.doGenerate({ prompt, abortSignal: cancelled.signal }),
    ).rejects.toThrow('timeout');
    const refreshSignal = await tokenStarted;
    const second = model.doGenerate({ prompt });
    cancelled.abort();
    await first;
    expect(refreshSignal.aborted).toBe(false);
    expect(dispatches).toBe(0);
    sendToken(
      Response.json({ access_token: 'fixture-shared', token_type: 'Bearer', expires_in: 3600 }),
    );
    await expect(second).resolves.toMatchObject({
      content: [expect.objectContaining({ text: 'Still running' })],
    });
    expect(exchanges).toBe(2);
    expect(dispatches).toBe(1);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('accounts once for success, failure and cancellation and refuses unexpected dispatches first', async () => {
  const selection = testSelection('claude', 'claude-fixture', true);
  const recordRequest = vi.fn();
  const recordStep = vi.fn();
  const beforeDispatch = vi.fn();
  const authorizeSearch = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>();
  const binding: ModelBinding = {
    selection,
    access: { connection: 'anthropic', apiKey: 'synthetic-anthropic' },
    fetchImpl,
    accounting: {
      sink: { recordRequest, recordStep },
      run: {
        instance: 'fixture',
        teamId: 'TTEAM',
        channelId: 'CTEST',
        rootTs: '1716234567.1',
        requesterUserId: 'UOWNER',
        runId: 'fixture-run',
        runSeq: 1,
        attempt: 1,
        model: selection,
        mode: 'answer',
      },
    },
  };
  const endpoint = 'https://api.anthropic.com/v1/messages';
  const dispatch = guardedModelFetch({
    ...options,
    binding,
    endpoint: (url) => url.href === endpoint,
    beforeDispatch,
    authorizeSearch,
  });
  const body = JSON.stringify({
    model: selection.model,
    tools: [{ type: 'web_search_20250305', max_uses: 1 }],
  });
  await expect(
    dispatch('https://elsewhere.test/v1/messages', { method: 'POST', body }),
  ).rejects.toThrow();
  authorizeSearch.mockRejectedValueOnce(new Error('revoked'));
  await expect(dispatch(endpoint, { method: 'POST', body })).rejects.toThrow('revoked');
  expect(fetchImpl).not.toHaveBeenCalled();
  fetchImpl.mockResolvedValueOnce(Response.json({ usage: { input_tokens: 7, output_tokens: 3 } }));
  await (await dispatch(endpoint, { method: 'POST', body })).json();
  fetchImpl.mockResolvedValueOnce(new Response('private provider detail', { status: 500 }));
  await expect(dispatch(endpoint, { method: 'POST', body })).rejects.toThrow(
    'Model provider request failed',
  );
  const abort = new AbortController();
  fetchImpl.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"message":{"usage":{"input_tokens":7}}}\n\n'),
          );
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  );
  const stream = await dispatch(endpoint, { method: 'POST', body, signal: abort.signal });
  const reader = stream.body!.getReader();
  await reader.read();
  abort.abort();
  await reader.cancel();
  // One completed response and one interrupted after usage; neither the
  // rejected local call nor the HTTP refusal consumed a billed step.
  expect(recordStep.mock.calls.map(([, usd]) => usd)).toEqual([null, null]);
  expect(fetchImpl.mock.calls.map(([, init]) => init?.redirect)).toEqual([
    'error',
    'error',
    'error',
  ]);
  expect(recordRequest.mock.calls.map(([, observation]) => observation)).toMatchObject([
    { status: 200, outcome: 'completed', inputTokens: 7, outputTokens: 3 },
    { status: 500, outcome: 'failed' },
    { status: 200, outcome: 'interrupted' },
  ]);
});

describe('failures before an answer', () => {
  const endpoint = 'https://api.anthropic.com/v1/messages';
  const socketClosed = (code = 'UND_ERR_SOCKET') =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed https://private.test/detail'), { code }),
    });
  function setup(timeoutMs = options.timeoutMs, searchAllowed?: () => boolean) {
    const selection = testSelection('claude', 'claude-fixture', true);
    const recordRequest = vi.fn();
    const beforeDispatch = vi.fn();
    const authorizeSearch = vi.fn();
    const warn = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>();
    const dispatch = guardedModelFetch({
      ...options,
      timeoutMs,
      endpoint: (url) => url.href === endpoint,
      beforeDispatch,
      authorizeSearch,
      ...(searchAllowed ? { searchAllowed } : {}),
      log: { info: vi.fn(), warn, error: vi.fn() },
      binding: {
        selection,
        access: { connection: 'anthropic', apiKey: 'synthetic-anthropic' },
        fetchImpl,
        accounting: {
          sink: { recordRequest },
          run: {
            instance: 'fixture',
            teamId: 'TTEAM',
            channelId: 'CTEST',
            rootTs: '1716234567.1',
            requesterUserId: 'UOWNER',
            runId: 'fixture-run',
            runSeq: 1,
            attempt: 1,
            model: selection,
            mode: 'answer',
          },
        },
      },
    });
    const body = JSON.stringify({
      model: selection.model,
      tools: [{ type: 'web_search_20250305', max_uses: 1 }],
    });
    const send = (signal?: AbortSignal) =>
      dispatch(endpoint, { method: 'POST', body, ...(signal ? { signal } : {}) });
    const rows = () => recordRequest.mock.calls.map(([, observation]) => observation);
    return { fetchImpl, beforeDispatch, authorizeSearch, warn, send, rows };
  }

  it('refuses hosted search once the conversation is private, on every dispatch and retry', async () => {
    let allowed = false;
    const latched = setup(options.timeoutMs, () => allowed);
    await expect(latched.send()).rejects.toThrow();
    expect(latched.fetchImpl).not.toHaveBeenCalled();
    expect(latched.warn.mock.calls.map(([line]) => line)).toEqual([
      'model search refused run_id=fixture-run attempt=1 reason=web_lookup_taint',
    ]);
    // The latch set while the first dispatch was refused applies to its retry.
    allowed = true;
    const retried = setup(options.timeoutMs, () => allowed);
    retried.fetchImpl.mockImplementationOnce(async () => {
      allowed = false;
      return new Response('busy', { status: 503 });
    });
    await expect(retried.send()).rejects.toThrow();
    expect(retried.fetchImpl).toHaveBeenCalledOnce();
    expect(retried.warn.mock.calls.at(-1)![0]).toBe(
      'model search refused run_id=fixture-run attempt=2 reason=web_lookup_taint',
    );
    // And to a reconnect.
    allowed = true;
    const reconnected = setup(options.timeoutMs, () => allowed);
    reconnected.fetchImpl.mockImplementationOnce(async () => {
      allowed = false;
      throw socketClosed();
    });
    await expect(reconnected.send()).rejects.toThrow();
    expect(reconnected.fetchImpl).toHaveBeenCalledOnce();
  });

  it('reconnects once, re-authorizes the dispatch and accounts both attempts', async () => {
    const { fetchImpl, beforeDispatch, authorizeSearch, warn, send, rows } = setup();
    fetchImpl
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValueOnce(Response.json({ usage: { input_tokens: 7, output_tokens: 3 } }));
    await (await send()).json();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(beforeDispatch).toHaveBeenCalledTimes(2);
    expect(authorizeSearch).toHaveBeenCalledTimes(2);
    expect(rows()).toMatchObject([
      { status: 0, outcome: 'failed' },
      { status: 200, outcome: 'completed', inputTokens: 7, outputTokens: 3 },
    ]);
    expect(warn).toHaveBeenCalledOnce();
    const line = warn.mock.calls[0]![0] as string;
    expect(line).toMatch(
      /^model dispatch failed run_id=fixture-run attempt=1 status=0 error=TypeError code=UND_ERR_SOCKET elapsed_ms=\d+ reconnect=true$/,
    );
    expect(line).not.toContain('private.test');
  });

  it('rides out a burst of resets and gives up after three reconnects', async () => {
    const burst = setup();
    burst.fetchImpl
      .mockRejectedValueOnce(socketClosed('ECONNRESET'))
      .mockRejectedValueOnce(socketClosed('ECONNRESET'))
      .mockRejectedValueOnce(socketClosed('ECONNRESET'))
      .mockResolvedValueOnce(Response.json({ usage: { input_tokens: 7, output_tokens: 3 } }));
    sleep.mockClear();
    await (await burst.send()).json();
    expect(burst.fetchImpl).toHaveBeenCalledTimes(4);
    expect(burst.beforeDispatch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 1000, 3000]);

    const first = setup();
    for (let i = 0; i < 4; i++) first.fetchImpl.mockRejectedValueOnce(socketClosed('ECONNRESET'));
    sleep.mockClear();
    await expect(first.send()).rejects.toThrow('Model provider request failed');
    expect(first.fetchImpl).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(first.warn.mock.calls[2]![0]).toContain('attempt=3 status=0');
    expect(first.warn.mock.calls[2]![0]).toContain('reconnect=true');
    expect(first.warn.mock.calls[3]![0]).toContain('attempt=4 status=0');
    expect(first.warn.mock.calls[3]![0]).toContain('reconnect=false');
  });

  it('times out when the deadline passes during re-authorization', async () => {
    const late = setup(20);
    late.fetchImpl.mockRejectedValueOnce(socketClosed());
    late.beforeDispatch
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await expect(late.send()).rejects.toThrow('Model inference timed out');
    expect(late.fetchImpl).toHaveBeenCalledOnce();
    expect(late.rows()).toHaveLength(1);
  });

  it('does not reconnect unknown failures', async () => {
    const second = setup();
    second.fetchImpl.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(second.send()).rejects.toThrow('Model provider request failed');
    expect(second.fetchImpl).toHaveBeenCalledOnce();
    expect(second.warn.mock.calls[0]![0]).toContain('code=unknown');
    expect(second.warn.mock.calls[0]![0]).toContain('reconnect=false');
  });

  const refused = (status: number, retryAfter?: string) =>
    new Response('private provider detail', {
      status,
      ...(retryAfter === undefined ? {} : { headers: { 'retry-after': retryAfter } }),
    });
  const answered = () => Response.json({ usage: { input_tokens: 7, output_tokens: 3 } });
  // A proxy in front of the provider answered itself: no content type, no body.
  const proxyNotFound = () => new Response(null, { status: 404 });
  // The provider's own 404, such as an unknown model.
  const providerNotFound = (type = 'application/json') =>
    new Response('{"error":{"type":"not_found_error"}}', {
      status: 404,
      headers: { 'content-type': type },
    });

  it.each([
    { status: 429, response: () => refused(429) },
    { status: 502, response: () => refused(502) },
    { status: 503, response: () => refused(503) },
    { status: 404, response: proxyNotFound },
  ])(
    'retries a $status, re-authorizes the dispatch and accounts both attempts',
    async ({ status, response }) => {
      const http = setup();
      http.fetchImpl.mockResolvedValueOnce(response()).mockResolvedValueOnce(answered());
      sleep.mockClear();
      await (await http.send()).json();
      expect(http.fetchImpl).toHaveBeenCalledTimes(2);
      expect(http.beforeDispatch).toHaveBeenCalledTimes(2);
      expect(http.authorizeSearch).toHaveBeenCalledTimes(2);
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000]);
      expect(http.rows()).toMatchObject([
        { status, outcome: 'failed' },
        { status: 200, outcome: 'completed', inputTokens: 7, outputTokens: 3 },
      ]);
      const line = http.warn.mock.calls[0]![0] as string;
      expect(line).toMatch(
        new RegExp(`attempt=1 status=${status} redirected=false elapsed_ms=\\d+ retry_in_ms=2000$`),
      );
      expect(line).not.toContain('private');
    },
  );

  it('gives up after three more dispatches, shared with the reconnects', async () => {
    const http = setup();
    http.fetchImpl.mockImplementation(async () => refused(429));
    sleep.mockClear();
    await expect(http.send()).rejects.toThrow('Model provider request failed');
    expect(http.fetchImpl).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 5000, 15_000]);
    expect(http.warn.mock.calls[3]![0]).toContain('attempt=4 status=429');
    expect(http.warn.mock.calls[3]![0]).toContain('retry_in_ms=none');

    const mixed = setup();
    mixed.fetchImpl
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValueOnce(refused(503))
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValueOnce(refused(503));
    sleep.mockClear();
    await expect(mixed.send()).rejects.toThrow('Model provider request failed');
    expect(mixed.fetchImpl).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 5000, 3000]);
  });

  it('retries a 404 without a JSON body like a 503 and fails it as transient', async () => {
    const http = setup();
    http.fetchImpl.mockImplementation(async () => proxyNotFound());
    sleep.mockClear();
    await expect(http.send()).rejects.toThrow('Model provider request failed');
    expect(http.fetchImpl).toHaveBeenCalledTimes(4);
    expect(http.beforeDispatch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 5000, 15_000]);
    expect(http.rows()).toMatchObject(Array(4).fill({ status: 404, outcome: 'failed' }));
    expect(http.warn.mock.calls[0]![0]).toContain('attempt=1 status=404');
    expect(http.warn.mock.calls[0]![0]).toContain('retry_in_ms=2000');
    expect(http.warn.mock.calls[3]![0]).toContain('attempt=4 status=404');
    expect(http.warn.mock.calls[3]![0]).toContain('retry_in_ms=none');

    // A text or HTML page is a proxy's answer too.
    const page = setup();
    page.fetchImpl
      .mockResolvedValueOnce(refused(404))
      .mockResolvedValueOnce(
        new Response('<html>not found</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(answered());
    await (await page.send()).json();
    expect(page.fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('fails a 404 with a JSON body at once as an unavailable model', async () => {
    for (const type of [
      'application/json',
      'application/json; charset=utf-8',
      'application/problem+json',
    ]) {
      const http = setup();
      http.fetchImpl.mockResolvedValueOnce(providerNotFound(type));
      await expect(http.send()).rejects.toThrow('Configured model is unavailable');
      expect(http.fetchImpl).toHaveBeenCalledOnce();
      expect(http.warn.mock.calls[0]![0]).toContain('retry_in_ms=none');
    }
  });

  it.each([400, 401, 404, 408, 500, 504])('does not retry a %i', async (status) => {
    const http = setup();
    http.fetchImpl.mockResolvedValueOnce(status === 404 ? providerNotFound() : refused(status));
    await expect(http.send()).rejects.toThrow();
    expect(http.fetchImpl).toHaveBeenCalledOnce();
    expect(http.warn.mock.calls[0]![0]).toContain('retry_in_ms=none');
  });

  it('follows Retry-After up to 30 seconds', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z'), toFake: ['Date'] });
    try {
      for (const [header, wait] of [
        ['30', 30_000],
        ['Thu, 01 Jan 2026 00:00:20 GMT', 20_000],
        // Shorter than the own delay, in the past or unreadable: the own delay.
        ['0', 2000],
        ['Wed, 31 Dec 2025 23:59:00 GMT', 2000],
        ['soon', 2000],
      ] as const) {
        const http = setup();
        http.fetchImpl
          .mockResolvedValueOnce(refused(429, header))
          .mockResolvedValueOnce(answered());
        sleep.mockClear();
        await (await http.send()).json();
        expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([wait]);
      }
      for (const header of ['31', 'Thu, 01 Jan 2026 00:01:00 GMT']) {
        const http = setup();
        http.fetchImpl.mockResolvedValueOnce(refused(429, header));
        await expect(http.send()).rejects.toThrow('Model provider request failed');
        expect(http.fetchImpl).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts no retry later than two minutes after the first dispatch', async () => {
    const clock = vi.spyOn(performance, 'now');
    try {
      let now = 0;
      clock.mockImplementation(() => now);
      const slow = (ms: number) => async () => {
        now += ms;
        return refused(429);
      };
      const http = setup();
      http.fetchImpl.mockImplementationOnce(slow(95_000)).mockImplementationOnce(slow(21_000));
      await expect(http.send()).rejects.toThrow('Model provider request failed');
      // 95 s + 2 s is inside the window, 116 s + 5 s is not.
      expect(http.fetchImpl).toHaveBeenCalledTimes(2);

      // A proxy's 404 past the window fails as transient too.
      now = 0;
      const proxied = setup();
      const slowNotFound = (ms: number) => async () => {
        now += ms;
        return proxyNotFound();
      };
      proxied.fetchImpl
        .mockImplementationOnce(slowNotFound(95_000))
        .mockImplementationOnce(slowNotFound(21_000));
      await expect(proxied.send()).rejects.toThrow('Model provider request failed');
      expect(proxied.fetchImpl).toHaveBeenCalledTimes(2);

      // The window starts at the first dispatch, after its authority check.
      now = 0;
      const authorized = setup();
      authorized.beforeDispatch.mockImplementationOnce(() => {
        now += 20_000;
      });
      authorized.fetchImpl.mockImplementationOnce(slow(99_000)).mockResolvedValueOnce(answered());
      await (await authorized.send()).json();
      expect(authorized.fetchImpl).toHaveBeenCalledTimes(2);

      // A slow authority check after the wait can't carry a retry past it.
      now = 0;
      const late = setup();
      late.beforeDispatch.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
        now += 121_000;
      });
      late.fetchImpl.mockResolvedValueOnce(refused(429));
      await expect(late.send()).rejects.toThrow('Model provider request failed');
      expect(late.fetchImpl).toHaveBeenCalledOnce();
      expect(late.warn.mock.calls.at(-1)![0]).toContain('model retry window passed');

      // Neither can a reconnect after a refusal; one without a refusal has no window.
      const dropped = (ms: number) => async () => {
        now += ms;
        throw socketClosed();
      };
      now = 0;
      const mixed = setup();
      mixed.fetchImpl.mockResolvedValueOnce(refused(503)).mockImplementationOnce(dropped(121_000));
      await expect(mixed.send()).rejects.toThrow('Model provider request failed');
      expect(mixed.fetchImpl).toHaveBeenCalledTimes(2);
      now = 0;
      const reconnected = setup();
      reconnected.fetchImpl
        .mockImplementationOnce(dropped(121_000))
        .mockResolvedValueOnce(answered());
      await (await reconnected.send()).json();
      expect(reconnected.fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('stops retrying when the run is cancelled or its authority is revoked', async () => {
    const cancelled = setup();
    cancelled.fetchImpl.mockResolvedValueOnce(refused(503));
    sleep.mockRejectedValueOnce(new Error('aborted'));
    await expect(cancelled.send()).rejects.toThrow('Model inference timed out');
    expect(cancelled.fetchImpl).toHaveBeenCalledOnce();

    for (const failure of [
      () => Promise.reject(socketClosed()),
      () => Promise.resolve(refused(429)),
    ]) {
      const revoked = setup();
      revoked.fetchImpl.mockImplementationOnce(failure);
      revoked.beforeDispatch
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('revoked'));
      await expect(revoked.send()).rejects.toThrow('revoked');
      expect(revoked.fetchImpl).toHaveBeenCalledOnce();
    }
  });

  describe('through an egress proxy', () => {
    const cleanup: (() => unknown)[] = [];
    afterEach(async () => {
      for (const step of cleanup.splice(0).reverse()) await step();
    });
    const listen = async (server: Server) => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanup.push(() => new Promise((resolve) => server.close(resolve)));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const refuse = (status: number) => (socket: Socket) =>
      void socket.end(`HTTP/1.1 ${status} Synthetic\r\nContent-Length: 0\r\n\r\n`);

    /**
     * The dispatches of `setup()` through a real `ProxyAgent` and local proxy
     * to a local model server. `onConnect` gets each CONNECT's socket and
     * number, and returns 'tunnel' to open the tunnel instead of answering.
     */
    async function proxied(
      onConnect: (socket: Socket, count: number) => unknown,
      timeoutMs = options.timeoutMs,
    ) {
      const upstream = vi.fn();
      const model = await listen(
        createServer((_request, response) => {
          upstream();
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ usage: { input_tokens: 7, output_tokens: 3 } }));
        }),
      );
      const targets: string[] = [];
      const proxyServer = createServer();
      proxyServer.on('connect', (request, socket: Socket) => {
        targets.push(request.url!);
        cleanup.push(() => socket.destroy());
        socket.on('error', () => {});
        if (onConnect(socket, targets.length) !== 'tunnel') return;
        const target = connect(Number(new URL(model).port), '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 OK\r\n\r\n');
          target.pipe(socket).pipe(target);
        });
        cleanup.push(() => target.destroy());
        target.on('error', () => {});
      });
      // An `http:` target gets a CONNECT only with `proxyTunnel`.
      const dispatcher = new ProxyAgent({ uri: await listen(proxyServer), proxyTunnel: true });
      cleanup.push(() => dispatcher.destroy());
      const run = setup(timeoutMs);
      run.fetchImpl.mockImplementation((_url, init) =>
        fetch(model, { ...init, dispatcher } as RequestInit),
      );
      sleep.mockClear();
      return { ...run, targets, upstream, model };
    }
    const waits = () => sleep.mock.calls.map(([ms]) => ms);

    it.each([502, 503, 504])(
      'retries a CONNECT refused with %i three times and fails it as transient',
      async (status) => {
        const run = await proxied(refuse(status));
        await expect(run.send()).rejects.toThrow('transient:');
        expect(run.targets).toEqual(Array(4).fill(new URL(run.model).host));
        expect(run.upstream).not.toHaveBeenCalled();
        expect(waits()).toEqual([2000, 5000, 15_000]);
        expect(run.beforeDispatch).toHaveBeenCalledTimes(4);
        expect(run.authorizeSearch).toHaveBeenCalledTimes(4);
        expect(run.rows()).toMatchObject(Array(4).fill({ status: 0, outcome: 'failed' }));
        const lines = run.warn.mock.calls.map(([line]) => line as string);
        expect(lines).toHaveLength(4);
        lines.forEach((line, index) =>
          expect(line).toMatch(
            new RegExp(
              `^model dispatch failed run_id=fixture-run attempt=${index + 1} status=0 error=TypeError code=UND_ERR_ABORTED connect_status=${status} elapsed_ms=\\d+ reconnect=${index < 3}$`,
            ),
          ),
        );
      },
    );

    it('answers after one refused CONNECT and accounts both attempts', async () => {
      const run = await proxied((socket, count) => (count === 1 ? refuse(502)(socket) : 'tunnel'));
      await (await run.send()).json();
      expect(run.targets).toHaveLength(2);
      expect(run.upstream).toHaveBeenCalledOnce();
      expect(waits()).toEqual([2000]);
      expect(run.beforeDispatch).toHaveBeenCalledTimes(2);
      expect(run.authorizeSearch).toHaveBeenCalledTimes(2);
      expect(run.rows()).toMatchObject([
        { status: 0, outcome: 'failed' },
        { status: 200, outcome: 'completed', inputTokens: 7, outputTokens: 3 },
      ]);
    });

    it.each([403, 407])('fails a CONNECT refused with %i at once', async (status) => {
      const run = await proxied(refuse(status));
      await expect(run.send()).rejects.toThrow('transient:');
      expect(run.targets).toHaveLength(1);
      expect(waits()).toEqual([]);
      expect(run.warn).toHaveBeenCalledOnce();
      expect(run.warn.mock.calls[0]![0]).toMatch(
        new RegExp(
          `^model dispatch failed run_id=fixture-run attempt=1 status=0 error=TypeError code=UND_ERR_ABORTED connect_status=${status} elapsed_ms=\\d+ reconnect=false$`,
        ),
      );
    });

    it('retries a proxy that closes the connection without an answer', async () => {
      const run = await proxied((socket) => void socket.end());
      await expect(run.send()).rejects.toThrow('transient:');
      expect(run.targets).toHaveLength(4);
      expect(waits()).toEqual([250, 1000, 3000]);
      expect(run.beforeDispatch).toHaveBeenCalledTimes(4);
      expect(run.authorizeSearch).toHaveBeenCalledTimes(4);
      const line = run.warn.mock.calls[0]![0] as string;
      expect(line).toContain('code=UND_ERR_PRX_CONN elapsed_ms=');
      expect(line).toContain('reconnect=true');
    });

    it('checks authority and the search grant again before each retry', async () => {
      for (const revoke of ['beforeDispatch', 'authorizeSearch'] as const) {
        const run = await proxied(refuse(502));
        run[revoke].mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'));
        await expect(run.send()).rejects.toThrow('revoked');
        expect(run.targets).toHaveLength(1);
      }
    });

    it('starts no retry of a refused CONNECT later than two minutes after the first', async () => {
      const clock = vi.spyOn(performance, 'now');
      try {
        let now = 0;
        clock.mockImplementation(() => now);
        const slowly = (ms: number) => (socket: Socket) => {
          now += ms;
          refuse(502)(socket);
        };
        // 118 s + 2 s is inside the window, one millisecond more is not.
        const inside = await proxied((socket, count) =>
          count === 1 ? slowly(118_000)(socket) : 'tunnel',
        );
        await (await inside.send()).json();
        expect(inside.targets).toHaveLength(2);

        now = 0;
        const late = await proxied(slowly(118_001));
        await expect(late.send()).rejects.toThrow('transient:');
        expect(late.targets).toHaveLength(1);
        expect(waits()).toEqual([]);
        expect(late.beforeDispatch).toHaveBeenCalledOnce();
        expect(late.authorizeSearch).toHaveBeenCalledOnce();
        expect(late.warn).toHaveBeenCalledOnce();
        expect(late.warn.mock.calls[0]![0]).toMatch(/connect_status=502 .*reconnect=false$/);

        // A slow authority check after the wait can't carry the retry past it.
        now = 0;
        const slowCheck = await proxied(refuse(502));
        slowCheck.beforeDispatch.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
          now += 121_000;
        });
        await expect(slowCheck.send()).rejects.toThrow('transient:');
        expect(slowCheck.targets).toHaveLength(1);
        expect(slowCheck.warn.mock.calls.at(-1)![0]).toContain('model retry window passed');
      } finally {
        clock.mockRestore();
      }
    });

    it('does not retry a canceled or timed-out request', async () => {
      const during = new AbortController();
      const canceled = await proxied((socket) => {
        during.abort();
        refuse(502)(socket);
      });
      await expect(canceled.send(during.signal)).rejects.toThrow('timeout:');
      expect(canceled.targets).toHaveLength(1);
      expect(waits()).toEqual([]);

      const waiting = await proxied(refuse(502));
      sleep.mockRejectedValueOnce(new Error('aborted'));
      await expect(waiting.send()).rejects.toThrow('timeout:');
      expect(waiting.targets).toHaveLength(1);

      // The proxy never answers, so the request's own deadline ends it.
      const expired = await proxied(() => undefined, 100);
      await expect(expired.send()).rejects.toThrow('timeout:');
      expect(expired.targets).toHaveLength(1);
      expect(waits()).toEqual([]);
    });
  });
});

it('refuses unsupported hosted tools and missing search caps before dispatch', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const base = { ...options, endpoint: () => true, authorizeSearch: vi.fn() };
  const anthropic = guardedModelFetch({
    ...base,
    binding: {
      selection: testSelection('claude', 'claude-fixture', true),
      access: { connection: 'anthropic', apiKey: 'synthetic-anthropic' },
      fetchImpl,
    },
  });
  const openai = guardedModelFetch({
    ...base,
    binding: {
      selection: {
        key: 'gpt',
        route: 'openai',
        model: 'gpt-5',
        connection: 'openai',
        webSearch: true,
        contextTokens: 64000,
      },
      access: { connection: 'openai', apiKey: 'synthetic-openai' },
      fetchImpl,
    },
  });
  const gemini = guardedModelFetch({
    ...base,
    binding: {
      selection: {
        key: 'gemini',
        route: 'vertex-gemini',
        model: 'gemini-test',
        connection: 'vertex-fixture',
        webSearch: false,
        contextTokens: 64000,
      },
      access: {
        connection: 'vertex',
        project: 'fixture-project',
        location: 'global',
        host: 'aiplatform.googleapis.com',
        authClient: new JWT(),
      },
      fetchImpl,
    },
  });
  for (const [dispatch, body] of [
    [anthropic, { model: 'claude-fixture', tools: [{ type: 'web_search_20250305' }] }],
    [anthropic, { model: 'claude-fixture', tools: [{ type: 'web_fetch_20250910' }] }],
    [openai, { model: 'gpt-5', store: false, tools: [{ type: 'web_search' }] }],
    [
      openai,
      { model: 'gpt-5', store: false, max_tool_calls: 1, tools: [{ type: 'code_interpreter' }] },
    ],
    [gemini, { tools: [{ googleSearch: {} }] }],
    [gemini, { tools: [{ functionDeclarations: [], urlContext: {} }] }],
  ] as const)
    await expect(
      dispatch('https://fixture.test', { method: 'POST', body: JSON.stringify(body) }),
    ).rejects.toThrow('authorization_denied');
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('renders one provider annotation in the streamed GPT answer and records that link', async () => {
  const url = 'https://example.org/A_(B_(C))';
  const link = `[Source](${url})`;
  const text = `Read (${link}).`;
  const item = { type: 'message', id: 'msg_fixture' };
  const citations: string[] = [];
  const streamedEvents = [
    {
      type: 'response.created',
      response: { id: 'resp_stream', model: 'gpt-5', created_at: 1795000000 },
    },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, delta: text },
    {
      type: 'response.output_text.annotation.added',
      annotation: {
        type: 'url_citation',
        url,
        title: 'Source',
        start_index: 7,
        end_index: 13,
      },
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 10 } } },
  ];
  const model = createAnswerModel(
    {
      selection: {
        key: 'gpt',
        route: 'openai',
        model: 'gpt-5',
        connection: 'openai',
        webSearch: true,
        contextTokens: 64000,
      },
      access: { connection: 'openai', apiKey: 'synthetic-openai' },
      onCitation: (markdown) => citations.push(markdown),
      fetchImpl: async () =>
        new Response(streamedEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    },
    { ...options, authorizeSearch: async () => {} },
  );
  const result = await model.doStream({
    prompt,
    tools: [{ type: 'provider', id: 'openai.web_search', name: 'web_search', args: {} }],
  });
  const reader = result.stream.getReader();
  const output: string[] = [];
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    if (part.value.type === 'text-delta') output.push(part.value.delta);
  }
  expect(output.join('')).toBe(text);
  expect(citations).toEqual([link]);
});
