import { createRequire } from 'node:module';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import { createWebAccess } from '../../src/application/web-access.js';
import type { ModelBinding } from '../../src/integrations/providers/access.js';
import type { ModelRoute } from '../../src/contracts/model-catalog.js';
import { searchCall, searchResult, text } from './provider-search-fixture.js';

/**
 * A model that calls `web_search` although the request does not offer it, as
 * after the web access latch (KAU-433). The synthetic Claude applies the
 * documented rules of the Messages API that decide whether the run goes on:
 * - Claude 4.6 and later refuse a request that ends on the assistant's message
 *   (https://platform.claude.com/docs/en/api/errors#prefill-not-supported).
 * - Each tool_use has its tool_result in the next message
 *   (https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls).
 * - A hosted block has an `srvtoolu_` ID
 *   (https://platform.claude.com/docs/en/api/messages/create).
 * It also refuses hosted search blocks without the tool, as the code expects.
 */
const require = createRequire(new URL('../../package.json', import.meta.url));
const { InMemoryStore } = require('@mastra/core/storage') as {
  InMemoryStore: new () => Parameters<typeof createNativeRuntime>[0]['storage'];
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

type Block = Record<string, unknown> & { type: string };
type Body = {
  messages: { role: string; content: Block[] }[];
  tools?: { name: string; type?: string }[];
};
const PREFILL =
  'This model does not support assistant message prefill. The conversation must end with a user message.';
const UNAVAILABLE =
  'Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest.';
const HOSTED = /^(server_tool_use|web_search_tool_result)$/;

const offersSearch = (body: Body) =>
  (body.tools ?? []).some((t) => t.name === 'web_search' || t.type?.startsWith('web_search'));

function refusal(body: Body): string | undefined {
  const { messages } = body;
  if (messages.at(-1)?.role === 'assistant') return PREFILL;
  for (const [index, { content }] of messages.entries()) {
    const hosted = content.filter((b) => HOSTED.test(b.type));
    if (hosted.length && !offersSearch(body))
      return `messages.${index}: hosted search block without the tool`;
    if (hosted.some((b) => !/^srvtoolu_[a-zA-Z0-9_]+$/.test(String(b.id ?? b.tool_use_id))))
      return `messages.${index}: hosted search block without a hosted ID`;
    const answered = (messages[index + 1]?.content ?? []).map((b) => b.tool_use_id);
    if (content.some((b) => b.type === 'tool_use' && !answered.includes(b.id)))
      return `messages.${index}: tool_use without tool_result`;
  }
  return undefined;
}

function claudeStream(blocks: Block[]) {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
  ];
  blocks.forEach((block, index) => {
    const { type } = block;
    const start =
      type === 'text'
        ? { type, text: '' }
        : type === 'thinking'
          ? { type, thinking: '', signature: '' }
          : type.endsWith('tool_use')
            ? { ...block, input: {} }
            : block;
    const deltas =
      type === 'text'
        ? [{ type: 'text_delta', text: block.text }]
        : type === 'thinking'
          ? [
              { type: 'thinking_delta', thinking: block.thinking },
              { type: 'signature_delta', signature: 'synthetic-signature' },
            ]
          : type.endsWith('tool_use')
            ? [{ type: 'input_json_delta', partial_json: JSON.stringify(block.input) }]
            : [];
    events.push({ type: 'content_block_start', index, content_block: start });
    for (const delta of deltas) events.push({ type: 'content_block_delta', index, delta });
    events.push({ type: 'content_block_stop', index });
  });
  const stop_reason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  events.push(
    { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  );
  return new Response(
    events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

const toolUse = (id: string, name: string, input: object = {}): Block => ({
  type: 'tool_use',
  id,
  name,
  input,
});
const LOCKED = toolUse('toolu_locked', 'web_search', { query: 'SYNTHETIC_QUERY' });
const READ = toolUse('toolu_read', 'gitlab_get_file');
const thinking: Block = { type: 'thinking', thinking: 'A synthetic thought.' };
const HOSTED_SEARCH = [
  searchCall('srvtoolu_1'),
  searchResult(undefined, 'srvtoolu_1'),
  text('RFC 2606.'),
];
const lockedPair = [
  {
    role: 'assistant',
    content: expect.arrayContaining([expect.objectContaining(LOCKED)]),
  },
  {
    role: 'user',
    content: expect.arrayContaining([
      {
        type: 'tool_result',
        tool_use_id: LOCKED.id,
        content: UNAVAILABLE,
        is_error: true,
      },
    ]),
  },
];

const VERTEX = {
  connection: 'vertex',
  baseURL: 'https://gateway.example.com/publishers',
  apiKey: 'synthetic',
  authMode: 'bearer',
} as const;
const ACCESS: Record<ModelRoute, ModelBinding['access']> = {
  anthropic: { connection: 'anthropic', apiKey: 'synthetic' },
  openai: { connection: 'openai', apiKey: 'synthetic' },
  'vertex-claude': VERTEX,
  'vertex-gemini': VERTEX,
};
const memory = { thread: 'locked-thread', resource: 'locked-resource' };

/** One conversation: each turn is a new run with its own policy over one stored latch. */
function conversation(
  route: ModelRoute,
  fetchImpl: (body: never) => Response,
  {
    search = true,
    studio = false,
    contextTokens = 12000,
    read = 'PRIVATE_FACT_433',
    otherTools = 0,
  } = {},
) {
  const settings = { search, latched: false };
  const storage = new InMemoryStore();
  const start = () => {
    const model: ModelBinding = {
      selection: {
        key: 'fixture',
        route,
        model: 'fixture-model',
        connection: 'fixture',
        webSearch: route !== 'vertex-gemini',
        contextTokens: 64000,
      },
      access: ACCESS[route],
      fetchImpl: async (_input, init) => fetchImpl(JSON.parse(String(init?.body)) as never),
    };
    const policy = createWebAccess({
      mode: 'enforce',
      log: { info() {}, warn() {}, error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: settings.latched, humanUrls: [] }),
        latch: async () => {
          settings.latched = true;
        },
        rememberUrls: async () => {},
      },
    });
    const runtime = createNativeRuntime({
      storage,
      model,
      ...(studio ? { modelForRun: () => model } : {}),
      instructions: nativeInstructions({ maxSteps: 4, timeoutMs: 120000 }),
      tools: {},
      direct: {
        gitlab_get_file: createTool({
          id: 'gitlab_get_file',
          description: 'Synthetic private read',
          inputSchema: z.object({}),
          execute: async () => read,
        }),
        ...Object.fromEntries(
          Array.from({ length: otherTools }, (_, index) => {
            const id = `synthetic_tool_with_a_long_name_that_the_error_lists_${index}`;
            return [id, createTool({ id, description: '', execute: async () => '' })];
          }),
        ),
      },
      beforeDispatch: async () => {},
      ...(settings.search ? { webSearch: { authorize: async () => {} } } : {}),
      webAccess: () => policy,
      contextTokens,
      outputTokens: 1000,
      maxSteps: 4,
      timeoutMs: 600000,
    });
    cleanup.push(() => runtime.mastra.shutdown());
    return runtime.agent;
  };
  return {
    settings,
    ask: async (prompt: string) =>
      runNativeSegment(await start().stream(prompt, { memory, closeOnSuspend: true })),
    resume: async (runId: string, answer: string, toolCallId: string) =>
      runNativeSegment(
        await start().resume(runId, answer, { memory, toolCallId, closeOnSuspend: true }),
      ),
  };
}

/** A Claude conversation whose responses are scripted in order. */
function claude(
  script: Block[][],
  route: 'anthropic' | 'vertex-claude' = 'anthropic',
  options?: Parameters<typeof conversation>[2],
) {
  const requests: Body[] = [];
  const refused: string[] = [];
  const c = conversation(
    route,
    (body: Body) => {
      requests.push(body);
      const message = refusal(body);
      if (message) {
        refused.push(message);
        return Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message } },
          { status: 400 },
        );
      }
      const next = script.shift();
      if (!next) throw new Error('unscripted request');
      return claudeStream(next);
    },
    options,
  );
  return { ...c, requests, refused };
}

/** The lock: no request offers hosted search or carries its blocks. */
function expectLocked(requests: Body[]) {
  expect(requests.length).toBeGreaterThan(0);
  for (const body of requests) {
    expect(offersSearch(body)).toBe(false);
    expect(body.messages.flatMap((m) => m.content).filter((b) => HOSTED.test(b.type))).toEqual([]);
  }
}

const shapes: [string, Block[]][] = [
  ['text before it', [text('Let me search again.'), LOCKED]],
  ['thinking before it', [thinking, LOCKED]],
  ['thinking and text before it', [thinking, text('Let me search again.'), LOCKED]],
  ['nothing before it', [LOCKED]],
  ['a private read after it', [LOCKED, toolUse('toolu_read_2', 'gitlab_get_file')]],
  ['a private read before it', [toolUse('toolu_read_2', 'gitlab_get_file'), LOCKED]],
];

it.each([
  ...shapes.map(([shape, call]) => ({ route: 'anthropic' as const, shape, call, studio: false })),
  ...shapes.map(([shape, call]) => ({
    route: 'vertex-claude' as const,
    shape,
    call,
    studio: false,
  })),
  {
    route: 'anthropic' as const,
    shape: 'text before it, in Studio',
    call: shapes[0]![1],
    studio: true,
  },
])(
  'answers after a locked web_search call with $shape ($route)',
  async ({ route, call, studio }) => {
    const c = claude(
      [
        HOSTED_SEARCH,
        [READ],
        [text('The ID is 42.')],
        call,
        [text('42. No web search here.')],
        [text('A later answer.')],
      ],
      route,
      { studio },
    );
    await c.ask('Search RFC 2606.');
    expect(offersSearch(c.requests[0]!)).toBe(true);
    expect((await c.ask('Read the project ID.')).text).toBe('The ID is 42.');
    const result = await c.ask('Search the web again.').catch((error: unknown) => error);
    expect(c.refused).toEqual([]);
    expect(result).toMatchObject({ uncertain: false, text: '42. No web search here.' });
    // The model reads its call and one fixed error.
    expect(c.requests).toHaveLength(5);
    expect(c.requests[4]!.messages.slice(-2)).toEqual(lockedPair);
    // The stored call breaks no later turn.
    expect((await c.ask('A later question.')).text).toBe('A later answer.');
    expect(c.refused).toEqual([]);
    // The step after the private read is the first one behind the lock.
    expectLocked(c.requests.slice(2));
  },
);

it('answers after a locked web_search call in a resumed run', async () => {
  const c = claude([
    [READ],
    [toolUse('toolu_ask', 'ask_user', { question: 'Which one?' })],
    [text('Let me search.'), LOCKED],
    [text('No web search here.')],
  ]);
  const asked = await c.ask('Read the file, then search.');
  expect(asked.suspended).toMatchObject({ toolCallId: 'toolu_ask' });
  const resumed = await c.resume(asked.runId, 'The first.', 'toolu_ask').catch((e: unknown) => e);
  expect(c.refused).toEqual([]);
  expect(resumed).toMatchObject({ uncertain: false, text: 'No web search here.' });
  expect(c.requests.at(-1)!.messages.slice(-2)).toEqual(lockedPair);
  expectLocked(c.requests.slice(1));
});

it('answers after a web_search call without a search assignment', async () => {
  const c = claude([[text('Let me search.'), LOCKED], [text('No web search here.')]], 'anthropic', {
    search: false,
  });
  const result = await c.ask('Search the web.').catch((error: unknown) => error);
  expect(c.refused).toEqual([]);
  expect(result).toMatchObject({ uncertain: false, text: 'No web search here.' });
  expect(c.settings.latched).toBe(false);
  expect(c.requests[1]!.messages.slice(-2)).toEqual(lockedPair);
  expectLocked(c.requests);
});

// Without a search assignment Mastra puts the error in a tool message, which the
// context budget could shrink to a receipt; with one it stays in the assistant's.
// The budgets step from no room to room for everything. Mastra's error lists all
// tools, so some budgets have room for it only once it shrinks.
const BUDGETS = Array.from({ length: 14 }, (_, index) => 3000 + index * 250);

async function underBudgets(
  script: Block[][],
  options: Parameters<typeof conversation>[2],
  latch = false,
) {
  const runs = [];
  for (const contextTokens of BUDGETS) {
    const c = claude(structuredClone(script), 'anthropic', {
      otherTools: 30,
      contextTokens,
      ...options,
    });
    const ask = () =>
      c.ask('Search the web.').then(
        () => undefined,
        (error: unknown) => error,
      );
    let error = await ask();
    if (latch) {
      c.settings.latched = true;
      error = await ask();
    }
    runs.push({ ...c, error });
  }
  return runs;
}

it('keeps the error of the latest step under any context budget', async () => {
  const runs = await underBudgets(
    [[text('Let me search.'), LOCKED], [text('No web search here.')]],
    { search: false },
  );
  expect(runs.flatMap((r) => r.refused)).toEqual([]);
  const sent = runs.filter((r) => r.requests.length > 1);
  // Some budgets leave no room for the second request, the others send it whole.
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThan(runs.length);
  for (const run of sent) {
    expect(run.error).toBeUndefined();
    expect(run.requests[1]!.messages.slice(-2)).toEqual(lockedPair);
  }
});

it('keeps the error of an older step whose other results shrink', async () => {
  const runs = await underBudgets(
    [
      [text('Let me search.'), LOCKED, READ],
      [toolUse('toolu_read_2', 'gitlab_get_file')],
      [text('No web search here.')],
    ],
    { search: false, read: 'x'.repeat(3000) },
  );
  expect(runs.flatMap((r) => r.refused)).toEqual([]);
  const shrunk = runs
    .flatMap((r) => r.requests.slice(2))
    .map((body) => body.messages.flatMap((m) => m.content))
    .filter((blocks) =>
      blocks.some((b) => b.tool_use_id === READ.id && String(b.content).includes('left out')),
    );
  expect(shrunk.length).toBeGreaterThan(0);
  for (const blocks of shrunk) {
    expect(blocks).toContainEqual(expect.objectContaining(LOCKED));
    expect(blocks).toContainEqual(
      expect.objectContaining({ tool_use_id: LOCKED.id, content: UNAVAILABLE, is_error: true }),
    );
  }
});

it('removes a hosted search behind the lock under any context budget', async () => {
  const runs = await underBudgets(
    [[...HOSTED_SEARCH, text('x'.repeat(3000))], [text('Answer.')]],
    {},
    true,
  );
  expect(runs.flatMap((r) => r.refused)).toEqual([]);
  const later = runs.flatMap((r) => r.requests.filter((body) => !offersSearch(body)));
  expect(later.length).toBeGreaterThan(0);
  expect(JSON.stringify(later.map((body) => body.messages))).not.toMatch(/web_search|srvtoolu_/);
  expectLocked(later);
});

it.each([
  { stored: 'without an assignment', latched: false },
  { stored: 'behind the lock', latched: true },
])('leaves a failed call $stored out once search is offered', async ({ latched }) => {
  const c = claude([
    [text('Let me search.'), LOCKED],
    [text('No web search here.')],
    HOSTED_SEARCH,
    [text('A later answer.')],
  ]);
  Object.assign(c.settings, { search: latched, latched });
  await c.ask('Search the web.');
  // As after an assignment, or a switch of the policy's mode.
  Object.assign(c.settings, { search: true, latched: false });
  expect((await c.ask('Search the web now.')).text).toBe('RFC 2606.');
  expect((await c.ask('And now?')).text).toBe('A later answer.');
  expect(c.refused).toEqual([]);
  const [offered, later] = c.requests.slice(2);
  expect(offersSearch(offered!)).toBe(true);
  expect(JSON.stringify(offered!.messages)).not.toMatch(/web_search|SYNTHETIC_QUERY/);
  // The search that did run stays, without the failed call.
  expect(JSON.stringify(later!.messages)).toContain('srvtoolu_1');
  expect(JSON.stringify(later!.messages)).not.toContain('SYNTHETIC_QUERY');
});

it.each([
  {
    search: 'failed',
    blocks: [
      searchCall('srvtoolu_1'),
      searchResult(
        { type: 'web_search_tool_result_error', error_code: 'unavailable' },
        'srvtoolu_1',
      ),
      text('The search failed.'),
    ],
  },
  { search: 'was interrupted', blocks: [text('Searching.'), searchCall('srvtoolu_1')] },
])('still removes a hosted search that $search behind the lock', async ({ blocks }) => {
  const c = claude([blocks, [text('Answer.')]]);
  await c.ask('Search RFC 2606.');
  c.settings.latched = true;
  expect((await c.ask('A later question.')).text).toBe('Answer.');
  expect(c.refused).toEqual([]);
  expect(JSON.stringify(c.requests[1]!.messages)).not.toMatch(/web_search|srvtoolu_|toolu_/);
  expectLocked(c.requests.slice(1));
});

function eventStream(events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

it('keeps a locked web_search call and its error as a pair on the OpenAI route', async () => {
  const requests: { input: Record<string, unknown>[]; tools?: { type: string }[] }[] = [];
  const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'synthetic', summary: [] };
  const call = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'web_search',
    arguments: JSON.stringify(LOCKED.input),
  };
  const message = { type: 'message', id: 'msg_1' };
  const c = conversation('openai', (body: (typeof requests)[number]) => {
    requests.push(body);
    const items =
      requests.length === 1
        ? [
            { type: 'response.output_item.added', output_index: 0, item: reasoning },
            { type: 'response.output_item.done', output_index: 0, item: reasoning },
            {
              type: 'response.output_item.added',
              output_index: 1,
              item: { ...call, arguments: '' },
            },
            {
              type: 'response.function_call_arguments.delta',
              output_index: 1,
              item_id: call.id,
              delta: call.arguments,
            },
            {
              type: 'response.output_item.done',
              output_index: 1,
              item: { ...call, status: 'completed' },
            },
          ]
        : [
            { type: 'response.output_item.added', output_index: 0, item: message },
            {
              type: 'response.output_text.delta',
              output_index: 0,
              item_id: message.id,
              delta: 'No web search here.',
            },
            { type: 'response.output_item.done', output_index: 0, item: message },
          ];
    return eventStream([
      {
        type: 'response.created',
        response: { id: 'resp_1', model: 'fixture-model', created_at: 1795000000 },
      },
      ...items,
      { type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 9 } } },
    ]);
  });
  c.settings.latched = true;
  expect((await c.ask('Search the web.')).text).toBe('No web search here.');
  expect(requests).toHaveLength(2);
  expect(requests[1]!.input.slice(-3)).toEqual([
    expect.objectContaining({ type: 'reasoning', id: 'rs_1' }),
    expect.objectContaining({ type: 'function_call', call_id: 'call_1', name: 'web_search' }),
    expect.objectContaining({
      type: 'function_call_output',
      call_id: 'call_1',
      output: expect.stringContaining(UNAVAILABLE),
    }),
  ]);
  for (const { tools } of requests)
    expect(tools?.filter((tool) => tool.type !== 'function')).toEqual([]);
});

it('keeps an unavailable web_search call and its error as a pair on the Gemini route', async () => {
  const requests: { contents: { role: string; parts: Record<string, unknown>[] }[] }[] = [];
  const c = conversation(
    'vertex-gemini',
    (body: (typeof requests)[number]) => {
      requests.push(body);
      const parts =
        requests.length === 1
          ? [
              { text: 'Let me search.' },
              { functionCall: { name: 'web_search', args: LOCKED.input } },
            ]
          : [{ text: 'No web search here.' }];
      return eventStream([
        {
          candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 9, totalTokenCount: 18 },
        },
      ]);
    },
    { search: false },
  );
  expect((await c.ask('Search the web.')).text).toBe('No web search here.');
  expect(requests).toHaveLength(2);
  const [model, user] = requests[1]!.contents.slice(-2);
  expect(model!.parts.at(-1)).toMatchObject({ functionCall: { name: 'web_search' } });
  expect(user!.parts).toEqual([
    {
      functionResponse: expect.objectContaining({
        name: 'web_search',
        response: expect.objectContaining({ error: UNAVAILABLE }),
      }),
    },
  ]);
});
