import { randomUUID } from 'node:crypto';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import type { ModelBinding } from '../../src/integrations/providers/access.js';

type Step = 'thinking' | 'truncatedWrite' | 'write' | 'ask' | 'answer';
function fixture(
  sequence: Step[],
  {
    retries = 2,
    maxSteps = 20,
    schemaText = '',
    contextTokens = 64_000,
    canRetryLength = (): boolean => true,
  } = {},
) {
  const requests: string[] = [];
  const writes: string[] = [];
  const storage = new InMemoryStore();
  const recordRequest = vi.fn();
  const recordStep = vi.fn();
  const stepEnded = vi.fn();
  const selection = {
    key: 'fixture',
    model: 'gemini-fixture',
    route: 'vertex-gemini',
    connection: 'vertex',
    webSearch: false,
    contextTokens: 64000,
  } as const;
  const model: ModelBinding = {
    selection,
    access: {
      connection: 'vertex',
      baseURL: 'https://fixture.invalid/publishers',
      apiKey: 'fixture',
      authMode: 'bearer',
    },
    rates: () => ({ input: 1, output: 1 }),
    accounting: {
      run: {
        instance: 'fixture',
        teamId: 'TTEST',
        channelId: 'CTEST',
        rootTs: '123.456',
        runSeq: 1,
        attempt: 1,
        requesterUserId: 'UOWNER',
        runId: randomUUID(),
        mode: 'answer',
        model: selection,
      },
      sink: { recordRequest, recordStep },
    },
    fetchImpl: async (_, init) => {
      requests.push(String(init?.body));
      const step = sequence[requests.length - 1];
      if (!step) throw new Error('unexpected provider request');
      const part =
        step === 'answer'
          ? { text: 'Finished.' }
          : step === 'thinking'
            ? { thought: true, text: 'Reasoning.' }
            : step === 'ask'
              ? { functionCall: { name: 'ask_user', args: { question: 'Which?' } } }
              : { functionCall: { name: 'write_file', args: { text: step } } };
      const packet = {
        candidates: [
          {
            content: { role: 'model', parts: [part] },
            finishReason: ['thinking', 'truncatedWrite'].includes(step) ? 'MAX_TOKENS' : 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 9,
          cachedContentTokenCount: 0,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 7,
          totalTokenCount: 19,
        },
      };
      return new Response(`data: ${JSON.stringify(packet)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };
  const runtime = () =>
    createNativeRuntime({
      storage,
      model,
      tools: {},
      instructions: 'fixture',
      coding: {
        tools: {
          write_file: createTool({
            id: 'write_file',
            description: 'fixture write',
            inputSchema: z.object({ text: z.string().describe(schemaText) }),
            execute: async ({ text }) => {
              writes.push(text);
              return 'ok';
            },
          }),
        },
      },
      beforeDispatch: async () => {},
      stepEnded,
      outputTokens: 64,
      contextTokens,
      timeoutMs: 600000,
      maxSteps,
      lengthRetries: retries,
      canRetryLength,
    });
  const start = async () => {
    const native = runtime();
    try {
      return await runNativeSegment(
        await native.agent.stream('Question', { maxSteps, maxProcessorRetries: retries }),
      );
    } finally {
      await native.mastra.shutdown();
    }
  };
  return { runtime, start, requests, writes, recordRequest, recordStep, stepEnded };
}

it('retries a thinking-only Vertex response, charges both attempts and counts thoughts', async () => {
  const f = fixture(['thinking', 'answer']);
  expect(await f.start()).toMatchObject({ text: 'Finished.', uncertain: false });
  expect(f.requests).toHaveLength(2);
  expect(f.requests[1]).toContain('64 tokens incl. reasoning');
  expect(f.recordStep.mock.calls.map(([, usd]) => usd)).toEqual([19, 19]);
  expect(f.recordRequest.mock.calls.map((c) => c[1].outputTokens)).toEqual([10, 10]);
  expect(f.stepEnded.mock.calls[0]?.[0]).toMatchObject({
    model: 'gemini-fixture',
    step: 0,
    cap: 64,
    finishReason: 'length',
    inputTokens: 9,
    outputTokens: 10,
    reasoningTokens: 7,
    toolCalls: 0,
  });
});

it.each([
  { retries: 0, maxSteps: 3, attempts: 1 },
  { retries: 2, maxSteps: 1, attempts: 1 },
  { retries: 1, maxSteps: 5, attempts: 2 },
])(
  'discards complete write arguments with $retries retries and $maxSteps steps',
  async ({ retries, maxSteps, attempts }) => {
    const f = fixture(Array<Step>(attempts).fill('truncatedWrite'), { retries, maxSteps });
    expect(await f.start()).toMatchObject({
      noAnswer: true,
      uncertain: false,
      cause: 'length',
      lengthRetries: attempts - 1,
    });
    expect(f.writes).toEqual([]);
    expect(f.requests).toHaveLength(attempts);
    expect(f.recordStep).toHaveBeenCalledTimes(attempts);
  },
);

it('preserves successful writes and bounds separated retries across cold suspension', async () => {
  const f = fixture(
    [
      'truncatedWrite',
      'write',
      'thinking',
      'ask',
      'thinking',
      'write',
      'thinking',
      'write',
      'truncatedWrite',
    ],
    { retries: 1 },
  );
  const memory = { thread: 'thread', resource: 'fixture' };
  const opts = { memory, closeOnSuspend: true, maxProcessorRetries: 1 };
  const first = f.runtime();
  const started = await runNativeSegment(await first.agent.stream('Question', opts));
  await first.mastra.shutdown();
  expect(started.suspended).toMatchObject({ toolName: 'ask_user' });
  const next = f.runtime();
  try {
    const result = await runNativeSegment(
      await next.agent.resume(started.runId, 'Yes', {
        ...opts,
        toolCallId: (started.suspended as { toolCallId: string }).toolCallId,
      }),
    );
    expect(result).toMatchObject({
      uncertain: false,
      cause: 'length',
      lengthRetries: 4,
      retryLimit: 'total_retries',
    });
    expect(f.writes).toEqual(['write', 'write', 'write']);
    expect(f.requests).toHaveLength(9);
    expect(f.recordStep).toHaveBeenCalledTimes(9);
  } finally {
    await next.mastra.shutdown();
  }
});

it('honors the time and hand-off reserve before requesting another attempt', async () => {
  const f = fixture(['thinking'], { canRetryLength: () => false });
  expect(await f.start()).toMatchObject({ cause: 'length', uncertain: false });
  expect(f.requests).toHaveLength(1);
});

it('reserves the active tool schema before the first durable provider request', async () => {
  const f = fixture(['answer'], { schemaText: 'x'.repeat(30_000), contextTokens: 8000 });
  expect(await f.start()).toMatchObject({ uncertain: true });
  expect(f.requests).toHaveLength(0);
});
