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

type Reply = { text: string; tool?: boolean };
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
  const work = createTool({
    id: 'work',
    description: 'Does one unit of work.',
    inputSchema: z.object({ step: z.number() }),
    execute: async (_input, ctx) => {
      toolCalls.push(toolCalls.length + 1);
      const step = toolCalls.length;
      if (step === 3)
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
  return { requests, runtime, toolCalls };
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

it.each(['abort', 'crash'] as const)(
  'a continuation after a cut during a tool call by %s sees the completed steps in a valid request',
  async (how) => {
    const h = await harness([
      { text: 'Step one.', tool: true },
      { text: 'Step two.', tool: true },
      { text: 'Step three.', tool: true },
      { text: 'Continued answer.' },
    ]);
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
    const consumed = runNativeSegment(segment).catch(() => undefined);
    const t0 = Date.now();
    while (h.toolCalls.length < 3 && Date.now() - t0 < 10000)
      await new Promise((r) => setTimeout(r, 20));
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
    expect(anthropicValid(resumed)).toBeNull();
    const blocks = resumed.messages.flatMap((m) => blocksOf(m.content));
    for (const id of ['toolu_1', 'toolu_2']) {
      expect(blocks.some((b) => b.type === 'tool_use' && b.id === id)).toBe(true);
      expect(blocks.some((b) => b.type === 'tool_result' && b.tool_use_id === id)).toBe(true);
    }
    expect(blocks.at(-1)).toMatchObject({ type: 'text', text: CONTINUATION_PROMPT });
    expect(out.text).toBe('Continued answer.');
  },
  60000,
);
