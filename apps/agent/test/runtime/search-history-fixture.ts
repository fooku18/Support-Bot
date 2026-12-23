import { createRequire } from 'node:module';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import { createWebAccess, type WebLookupTaintMode } from '../../src/application/web-access.js';
import type { ModelBinding } from '../../src/integrations/providers/access.js';
import type { ModelRoute } from '../../src/contracts/model-catalog.js';

/**
 * A scripted conversation as in `locked-web-search.test.ts`, for what stays of
 * an earlier hosted search. It also streams citations, reads a person's links,
 * asks the real policy before `web_fetch` reads, and can change the route, the
 * policy's mode and the latch between turns.
 */
const require = createRequire(new URL('../../package.json', import.meta.url));
const { InMemoryStore } = require('@mastra/core/storage') as {
  InMemoryStore: new () => Parameters<typeof createNativeRuntime>[0]['storage'];
};
const cleanup: Array<() => Promise<void>> = [];
export const close = async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
};

export type Block = Record<string, unknown> & { type: string };
export type Body = {
  messages: { role: string; content: Block[] }[];
  tools?: { name: string; type?: string }[];
};
const PREFILL =
  'This model does not support assistant message prefill. The conversation must end with a user message.';
const HOSTED = /^(server_tool_use|web_search_tool_result)$/;

export const offersSearch = (body: Body) =>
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

export function claudeStream(blocks: Block[]) {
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
        ? [
            { type: 'text_delta', text: block.text },
            ...((block.citations ?? []) as object[]).map((citation) => ({
              type: 'citations_delta',
              citation,
            })),
          ]
        : type === 'thinking'
          ? [
              { type: 'thinking_delta', thinking: block.thinking },
              { type: 'signature_delta', signature: block.signature ?? 'synthetic-signature' },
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

export const toolUse = (id: string, name: string, input: object = {}): Block => ({
  type: 'tool_use',
  id,
  name,
  input,
});
export const LOCKED = toolUse('toolu_locked', 'web_search', { query: 'SYNTHETIC_QUERY' });
export const READ = toolUse('toolu_read', 'gitlab_get_file');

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

/** One conversation: each turn is a new run with its own policy over one stored state. */
export function conversation(route: ModelRoute, fetchImpl: (body: never) => Response) {
  const settings = {
    route,
    mode: 'enforce' as WebLookupTaintMode,
    search: true,
    latched: false,
    latchFails: false,
    contextTokens: 30000,
    /** What the private read returns. */
    read: 'PRIVATE_FACT_452',
    humanUrls: new Set<string>(),
    /** What the person writes during the run's first page read; the next step delivers it. */
    whileReading: '',
    /** What happened, in order: the committed latch, private reads and page reads. */
    events: [] as string[],
  };
  const storage = new InMemoryStore();
  const corrections: string[] = [];
  const start = () => {
    const model: ModelBinding = {
      selection: {
        key: 'fixture',
        route: settings.route,
        model: 'fixture-model',
        connection: 'fixture',
        webSearch: settings.route !== 'vertex-gemini',
        contextTokens: 64000,
      },
      access: ACCESS[settings.route],
      fetchImpl: async (_input, init) => fetchImpl(JSON.parse(String(init?.body)) as never),
    };
    const policy = createWebAccess({
      mode: settings.mode,
      log: { info() {}, warn() {}, error() {} },
      runId: () => 'run-synthetic',
      store: {
        load: async () => ({ latched: settings.latched, humanUrls: settings.humanUrls }),
        latch: async () => {
          if (settings.latchFails) throw new Error('storage down');
          settings.latched = true;
          settings.events.push('latch');
        },
        rememberUrls: async (keys) => keys.forEach((key) => settings.humanUrls.add(key)),
      },
    });
    const runtime = createNativeRuntime({
      storage,
      model,
      instructions: nativeInstructions({ maxSteps: 6, timeoutMs: 120000 }),
      tools: {},
      direct: {
        gitlab_get_file: createTool({
          id: 'gitlab_get_file',
          description: 'Synthetic private read',
          inputSchema: z.object({}),
          execute: async () => {
            settings.events.push('private read');
            return settings.read;
          },
        }),
        web_fetch: createTool({
          id: 'web_fetch',
          description: 'Synthetic public page read',
          inputSchema: z.object({ url: z.string() }),
          execute: async ({ url }) => {
            if (settings.whileReading) corrections.push(settings.whileReading);
            settings.whileReading = '';
            await policy.checkFetch(new URL(url));
            settings.events.push(`fetch ${url}`);
            return 'PUBLIC_PAGE_452';
          },
        }),
      },
      beforeDispatch: async () => {},
      corrections: async () => corrections.splice(0),
      ...(settings.search ? { webSearch: { authorize: async () => {} } } : {}),
      webAccess: () => policy,
      webLinksFromUserMessages: true,
      contextTokens: settings.contextTokens,
      outputTokens: 1000,
      maxSteps: 6,
      timeoutMs: 600000,
    });
    cleanup.push(() => runtime.mastra.shutdown());
    return runtime.agent;
  };
  return {
    settings,
    storage,
    ask: async (prompt: string) =>
      runNativeSegment(await start().stream(prompt, { memory, closeOnSuspend: true })),
    resume: async (runId: string, answer: string, toolCallId: string) =>
      runNativeSegment(
        await start().resume(runId, answer, { memory, toolCallId, closeOnSuspend: true }),
      ),
  };
}

/** A Claude conversation whose responses are scripted in order. */
export function claude(script: Block[][], route: 'anthropic' | 'vertex-claude' = 'anthropic') {
  const requests: Body[] = [];
  const refused: string[] = [];
  const c = conversation(route, (body: Body) => {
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
  });
  return { ...c, requests, refused };
}
