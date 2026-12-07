import { testModel, testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { InMemoryStore } from '@mastra/core/storage';
import { createNativeRuntime } from '../../src/mastra/runtime/agent.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';
import { answerSteps } from '../../src/mastra/agents/shared.js';

// A staging run: a sandbox coding run used all 80 steps.
// The forced last step (no tools) returned only a reasoning block, and the
// delivered answer was every step's narration joined without separators.

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

type Reply = { text?: string; tool?: boolean; ask?: boolean; cut?: boolean };

/** A scripted Anthropic Messages stream: one reply per request, the last repeats. */
async function scriptedModel(replies: Reply[]) {
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const reply = replies[Math.min(requests.length, replies.length) - 1]!;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `fixture-${requests.length}`,
        role: 'assistant',
        type: 'message',
        model: 'fixture',
        content: [],
        usage: { input_tokens: 9, output_tokens: 0 },
      },
    });
    let index = 0;
    if (reply.text === undefined) {
      // Reasoning only, cut off before its signature, as stored on staging.
      send('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } });
      send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: 'Hmm.' } });
      send('content_block_stop', { index });
      index++;
    } else {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: reply.text } });
      send('content_block_stop', { index });
      index++;
    }
    if (reply.tool || reply.ask) {
      send('content_block_start', {
        index,
        content_block: {
          type: 'tool_use',
          id: `toolu_${requests.length}`,
          name: reply.ask ? 'ask_user' : 'search_tools',
          input: {},
        },
      });
      send('content_block_delta', {
        index,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify(reply.ask ? { question: 'Which?' } : { query: 'gitlab' }),
        },
      });
      send('content_block_stop', { index });
    }
    send('message_delta', {
      delta: {
        stop_reason: reply.cut ? 'max_tokens' : reply.tool || reply.ask ? 'tool_use' : 'end_turn',
      },
      usage: { output_tokens: 40 },
    });
    send('message_stop', {});
    res.end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const storage = new InMemoryStore();
  const runtime = (maxSteps: number) =>
    createNativeRuntime({
      storage,
      instructions: 'trusted instructions',
      model: testModel(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        'fixture-token',
        testSelection('test', 'fixture'),
      ),
      tools: {},
      beforeDispatch: async () => {},
      contextTokens: 100000,
      outputTokens: 64,
      maxSteps,
      timeoutMs: 600000,
    });
  return { requests, runtime };
}

const systemText = (request: Record<string, unknown>) => JSON.stringify(request.system ?? '');

it('never delivers joined step narration when the forced last step has no text', async () => {
  const { requests, runtime } = await scriptedModel([
    { text: 'Step one.', tool: true },
    { text: 'Step two.', tool: true },
    {}, // the forced last step: reasoning only
  ]);
  const native = runtime(3);
  const steps = answerSteps(Date.now() + 600000, 3);
  const out = await runNativeSegment(
    await native.agent.stream('Question', {
      closeOnSuspend: true,
      prepareStep: steps.prepareStep,
    }),
  );
  await native.mastra.shutdown();

  // The run reached maxSteps and its third request was the forced final step.
  expect(requests.length).toBeGreaterThanOrEqual(3);
  expect(systemText(requests[2]!)).toContain('This is the last step of this run');
  expect(steps.ending()).toEqual({ steps: 3, forced: 'step_limit' });

  // At 86c2690 this is 'Step one.Step two.' (segment.ts falls back to output.text).
  expect(out.text ?? '').not.toContain('Step one.Step two.');
  expect(out.text ?? '').not.toMatch(/^Step one\.|Step two\.$/);
  // No model text: the service answers with the no-answer notice instead.
  expect(out.text).toBeUndefined();
  expect(out.noAnswer).toBe(true);
});

it('never delivers step narration when the model ends with reasoning only before the cap', async () => {
  const { requests, runtime } = await scriptedModel([
    { text: 'Step one.', tool: true },
    {}, // the model's own last turn: reasoning only, no tool call, no text
  ]);
  const native = runtime(5);
  const out = await runNativeSegment(
    await native.agent.stream('Question', { closeOnSuspend: true }),
  );
  await native.mastra.shutdown();

  expect(requests.length).toBeGreaterThanOrEqual(2);
  expect(systemText(requests[1]!)).not.toContain('This is the last step of this run');

  // At 86c2690 this is 'Step one.', a narration line from an earlier step.
  expect(out.text ?? '').not.toBe('Step one.');
  expect(out.text).toBeUndefined();
  expect(out.noAnswer).toBe(true);
});

it('ends the segment with finishReason length when a step reaches the output limit', async () => {
  // Staging runs: Gemini 4 Neon
  // reached the 6,000-token output limit and the run stopped after that step.
  const { requests, runtime } = await scriptedModel([
    { text: 'Step one.', tool: true },
    { cut: true, text: 'Partial answer must stay hidden.' },
    { text: 'Never requested.' },
  ]);
  const native = runtime(2);
  const out = await runNativeSegment(
    await native.agent.stream('Question', { closeOnSuspend: true }),
  );
  await native.mastra.shutdown();

  expect(requests).toHaveLength(2);
  expect(out.finishReason).toBe('length');
  expect(out.uncertain).toBe(false);
  expect(out.text).toBeUndefined();
  expect(out.noAnswer).toBe(true);
});

it('counts the durable steps across a resume and delivers no narration from either segment', async () => {
  // As on staging: narration before the question, the resume, then the step
  // limit with a reasoning-only forced last step.
  const { requests, runtime } = await scriptedModel([
    { text: 'Before the question.', tool: true },
    { text: 'Asking.', ask: true },
    { text: 'After the answer.', tool: true },
    {}, // the forced last step: reasoning only
  ]);
  const memory = { thread: 'empty-final-thread', resource: 'empty-final-workspace' };
  const first = runtime(4);
  const started = await runNativeSegment(
    await first.agent.stream('Question', {
      memory,
      closeOnSuspend: true,
      prepareStep: answerSteps(Date.now() + 600000, 4).prepareStep,
    }),
  );
  await first.mastra.shutdown();
  expect(started.suspended).toMatchObject({ toolCallId: 'toolu_2' });

  const second = runtime(4);
  const steps = answerSteps(Date.now() + 600000, 4);
  const out = await runNativeSegment(
    await second.agent.resume(started.runId, 'Yes.', {
      memory,
      toolCallId: 'toolu_2',
      closeOnSuspend: true,
      prepareStep: steps.prepareStep,
    }),
  );
  await second.mastra.shutdown();

  expect(systemText(requests.at(-1)!)).toContain('This is the last step of this run');
  expect(steps.ending()).toEqual({ steps: 4, forced: 'step_limit' });
  for (const line of ['Before the question.', 'Asking.', 'After the answer.'])
    expect(out.text ?? '').not.toContain(line);
  expect(out.text).toBeUndefined();
  expect(out.noAnswer).toBe(true);
});

it.each([
  ['plan', 'another model carries it out'],
  ['route', "goes to the channel's planning model"],
] as const)(
  'counts a step forced by a %s hand-off as neither the deadline nor the step limit',
  async (kind, instruction) => {
    const { requests, runtime } = await scriptedModel([
      { text: 'Planning.', tool: true },
      {}, // the hand-off step: reasoning only
    ]);
    let handedOff: 'plan' | 'route' | null = null;
    const native = runtime(2);
    const steps = answerSteps(Date.now() + 600000, 2, () => handedOff);
    const out = await runNativeSegment(
      await native.agent.stream('Question', {
        closeOnSuspend: true,
        prepareStep: (args) => {
          // The request was handed off during the first step's tool call.
          if (args.stepNumber === 1) handedOff = kind;
          return steps.prepareStep(args);
        },
      }),
    );
    await native.mastra.shutdown();

    expect(systemText(requests[1]!)).toContain(instruction);
    expect(steps.ending()).toEqual({ steps: 2, forced: 'none' });
    expect(out.text).toBeUndefined();
    expect(out.noAnswer).toBe(true);
  },
);
