import { testModel, testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { CONTINUATION_PROMPT } from '../../src/domain/continuation.js';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}, 60000);

type Reply = { text: string; tool?: boolean; hang?: boolean };
type Block = { type: string; text?: string; id?: string; tool_use_id?: string };
type ModelRequest = { messages: Array<{ role: string; content: string | Block[] }> };
const blocksOf = (content: string | Block[]): Block[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content;

async function harness(replies: Reply[]) {
  const requests: ModelRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const n = requests.length;
    const reply = replies[Math.min(n, replies.length) - 1]!;
    if (reply.hang) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `m${n}`,
        role: 'assistant',
        type: 'message',
        model: 'fixture',
        content: [],
        usage: { input_tokens: 9, output_tokens: 0 },
      },
    });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
    send('content_block_stop', { index: 0 });
    if (reply.tool) {
      send('content_block_start', {
        index: 1,
        content_block: { type: 'tool_use', id: `toolu_${n}`, name: 'work', input: {} },
      });
      send('content_block_delta', {
        index: 1,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify({ step: n }) },
      });
      send('content_block_stop', { index: 1 });
    }
    send('message_delta', {
      delta: { stop_reason: reply.tool ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 40 },
    });
    send('message_stop', {});
    res.end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const storage = new InMemoryStore();
  const toolCalls: number[] = [];
  let hangTool: ((step: number) => boolean) | undefined;
  const work = createTool({
    id: 'work',
    description: 'Does one unit of work.',
    inputSchema: z.object({ step: z.number() }),
    execute: async (_input, ctx) => {
      toolCalls.push(toolCalls.length + 1);
      const step = toolCalls.length;
      if (hangTool?.(step))
        await new Promise((_, reject) =>
          ctx.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      return { done: step };
    },
  });
  const runtime = () =>
    createNativeRuntime({
      storage,
      instructions: 'trusted instructions',
      model: testModel(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        'fixture-token',
        testSelection('test', 'fixture'),
      ),
      tools: {},
      direct: { work },
      beforeDispatch: async () => {},
      contextTokens: 100000,
      outputTokens: 64,
      maxSteps: 20,
      timeoutMs: 600000,
    });
  return { requests, runtime, toolCalls, setHang: (f: (s: number) => boolean) => (hangTool = f) };
}

function shape(request: ModelRequest) {
  return request.messages.map((m) => ({
    role: m.role,
    blocks: blocksOf(m.content).map((b) =>
      b.type === 'text'
        ? `text:${b.text}`
        : b.type === 'tool_use'
          ? `use:${b.id}`
          : b.type === 'tool_result'
            ? `result:${b.tool_use_id}`
            : b.type,
    ),
  }));
}

function anthropicValid(request: ModelRequest) {
  const msgs = request.messages;
  for (let i = 0; i < msgs.length; i++) {
    const uses = blocksOf(msgs[i]!.content).filter((b) => b.type === 'tool_use');
    const results = blocksOf(msgs[i + 1]?.content ?? '').map((b) => b.tool_use_id);
    for (const use of uses)
      if (!results.includes(use.id))
        return `tool_use ${use.id} has no tool_result in the next message`;
  }
  return null;
}

async function cutRun(cutIn: 'tool' | 'model' | 'first' | 'start', how: 'abort' | 'crash') {
  const h = await harness([
    ...(cutIn === 'first' || cutIn === 'start'
      ? []
      : [
          { text: 'Step one.', tool: true },
          { text: 'Step two.', tool: true },
        ]),
    ...(cutIn === 'start'
      ? []
      : [cutIn === 'tool' ? { text: 'Step three.', tool: true } : { text: '', hang: true }]),
    { text: 'Continued answer.' },
  ]);
  if (cutIn === 'tool') h.setHang((s) => s === 3);
  const options = {
    memory: { thread: 'cut-thread', resource: 'cut-workspace' },
    closeOnSuspend: true,
    savePerStep: true,
  };
  const first = h.runtime();
  const controller = new AbortController();
  const segment = await first.agent.stream('Do the task.', {
    ...options,
    abortSignal: controller.signal,
  });
  const waitFor =
    cutIn === 'tool'
      ? () => h.toolCalls.length >= 3
      : () => cutIn === 'start' || h.requests.length >= (cutIn === 'first' ? 1 : 3);
  const consumed = runNativeSegment(segment).catch((e) => ({ error: String(e) }));
  const t0 = Date.now();
  while (!waitFor() && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 20));
  if (how === 'abort') {
    controller.abort();
    await segment.abort('Simulated shutdown');
    await consumed;
    await first.mastra.shutdown().catch(() => {});
  }

  const before = h.requests.length;
  const second = h.runtime();
  const out = await runNativeSegment(await second.agent.stream(CONTINUATION_PROMPT, options));
  await second.mastra.shutdown();
  const resumed = h.requests[before]!;
  return { text: out.text, resumed: shape(resumed), invalid: anthropicValid(resumed) };
}

it.each([
  ['tool', 'abort'],
  ['model', 'abort'],
  ['tool', 'crash'],
  ['model', 'crash'],
] as const)(
  'a continuation after a cut during a %s call by %s sees the completed steps in a valid request',
  async (cutIn, how) => {
    const r = await cutRun(cutIn, how);
    expect(r.invalid).toBeNull();
    const blocks = r.resumed.flatMap((m) => m.blocks);
    for (const id of ['toolu_1', 'toolu_2']) {
      expect(blocks).toContain(`use:${id}`);
      expect(blocks).toContain(`result:${id}`);
    }
    expect(blocks.at(-1)).toBe(`text:${CONTINUATION_PROMPT}`);
    expect(r.text).toBe('Continued answer.');
  },
  60000,
);

it.each([
  ['start', 'abort'],
  ['first', 'abort'],
  ['first', 'crash'],
] as const)(
  'a continuation after a cut at the %s of the first model call by %s still sees the request',
  async (cutIn, how) => {
    const r = await cutRun(cutIn, how);
    expect(r.invalid).toBeNull();
    expect(r.resumed.flatMap((m) => m.blocks)).toEqual([
      'text:Do the task.',
      `text:${CONTINUATION_PROMPT}`,
    ]);
  },
  60000,
);
