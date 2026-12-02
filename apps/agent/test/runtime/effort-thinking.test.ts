import { testModel, testSelection } from '../model-fixture.js';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryStore } from '@mastra/core/storage';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';

type Request = {
  thinking?: unknown;
  output_config?: unknown;
  messages: Array<{ role: string; content: unknown }>;
};

function stream(step: 'think-and-call' | 'think-and-ask' | 'answer') {
  const events: string[] = [];
  const send = (type: string, data: object) =>
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      model: 'synthetic',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  if (step !== 'answer') {
    send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } });
    send('content_block_delta', {
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'I should look this up.' },
    });
    send('content_block_delta', {
      index: 0,
      delta: { type: 'signature_delta', signature: 'SIGNED-THINKING' },
    });
    send('content_block_stop', { index: 0 });
    send('content_block_start', {
      index: 1,
      content_block: {
        type: 'tool_use',
        id: 'toolu_1',
        name: step === 'think-and-ask' ? 'ask_user' : 'search_tools',
        input: {},
      },
    });
    send('content_block_delta', {
      index: 1,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(
          step === 'think-and-ask' ? { question: 'Which release?' } : { query: 'release' },
        ),
      },
    });
    send('content_block_stop', { index: 1 });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } });
    send('content_block_stop', { index: 0 });
  }
  send('message_delta', {
    delta: { stop_reason: step === 'answer' ? 'end_turn' : 'tool_use', stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  send('message_stop', {});
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('sends the signed thinking block back before the tool call of the next step', async () => {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)) as Request);
    return stream(requests.length === 1 ? 'think-and-call' : 'answer');
  });
  const runtime = createNativeRuntime({
    storage: new InMemoryStore({ id: randomUUID() }),
    instructions: 'TRUSTED instructions',
    model: testModel('http://127.0.0.1:9999', 'synthetic', {
      ...testSelection('test', 'claude-5.5-sonnet'),
      effort: 'high',
    }),
    tools: {},
    beforeDispatch: async () => {},
    contextTokens: 100_000,
    outputTokens: 6000,
    maxSteps: 4,
    timeoutMs: 600000,
  });
  try {
    const out = await runNativeSegment(
      await runtime.agent.stream('Look this up', { closeOnSuspend: true, maxSteps: 4 }),
    );
    expect(out.text).toBe('Done.');
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ output_config: { effort: 'high' } });
    const assistant = requests[1]!.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toMatchObject([
      { type: 'thinking', thinking: 'I should look this up.', signature: 'SIGNED-THINKING' },
      { type: 'tool_use', name: 'search_tools' },
    ]);
  } finally {
    await runtime.mastra.shutdown();
  }
});

it('replays the signed thinking block before the ask_user call after a cold resume', async () => {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)) as Request);
    return stream(requests.length === 1 ? 'think-and-ask' : 'answer');
  });
  const options = {
    storage: new InMemoryStore({ id: randomUUID() }),
    instructions: 'TRUSTED instructions',
    model: testModel('http://127.0.0.1:9999', 'synthetic', {
      ...testSelection('test', 'claude-5.5-sonnet'),
      effort: 'high' as const,
    }),
    tools: {},
    beforeDispatch: async () => {},
    contextTokens: 100_000,
    outputTokens: 6000,
    maxSteps: 4,
    timeoutMs: 600000,
  };
  const first = createNativeRuntime(options);
  const second = createNativeRuntime(options);
  try {
    const memory = { thread: 'effort-thread', resource: 'effort-workspace' };
    const started = await runNativeSegment(
      await first.agent.stream('Look this up', { memory, closeOnSuspend: true }),
    );
    expect(started.suspended).toMatchObject({ toolCallId: 'toolu_1' });
    const resumed = await runNativeSegment(
      await second.agent.resume(started.runId, 'v2', {
        memory,
        toolCallId: 'toolu_1',
        closeOnSuspend: true,
      }),
    );
    expect(resumed.text).toBe('Done.');
    expect(requests).toHaveLength(2);
    const assistant = requests[1]!.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toMatchObject([
      { type: 'thinking', signature: 'SIGNED-THINKING' },
      { type: 'tool_use', name: 'ask_user' },
    ]);
  } finally {
    await first.mastra.shutdown();
    await second.mastra.shutdown();
  }
});
