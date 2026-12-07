import { testModel, testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import {
  resolveCurrentSpan,
  SpanType,
  TracingEventType,
  type AnyExportedSpan,
  type TracingEvent,
} from '@mastra/core/observability';
import { Observability } from '@mastra/observability';
import { z } from 'zod';
import { createNativeAgent, NATIVE_AGENT_ID } from '../../src/mastra/agents/coding.js';
import { runNativeSegment } from '../../src/mastra/runtime/segment.js';

// The pinned Mastra's tracing of a failed durable run, as the trace log
// exporter relies on it (plans/segment-failure-diagnostics.md, the spike).
// A Mastra upgrade that changes it fails here first.

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

class TraceRefusal extends Error {
  override name = 'TraceRefusal';
}
class TraceToolError extends Error {
  override name = 'TraceToolError';
}
class TraceStepError extends Error {
  override name = 'TraceStepError';
}

type Reply = 'text' | 'stream-error' | { tool: string };

async function scriptedModel(replies: Reply[]) {
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    requests++;
    const reply = replies[Math.min(requests, replies.length) - 1]!;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: `fixture-${requests}`,
        role: 'assistant',
        type: 'message',
        model: 'fixture',
        content: [],
        usage: { input_tokens: 9, output_tokens: 0 },
      },
    });
    if (reply === 'stream-error') {
      send('error', { error: { type: 'overloaded_error', message: 'Overloaded' } });
      res.end();
      return;
    }
    if (reply === 'text') {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } });
    } else {
      send('content_block_start', {
        index: 0,
        content_block: { type: 'tool_use', id: `toolu_${requests}`, name: reply.tool, input: {} },
      });
      send('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      });
    }
    send('content_block_stop', { index: 0 });
    send('message_delta', {
      delta: { stop_reason: reply === 'text' ? 'end_turn' : 'tool_use' },
      usage: { output_tokens: 4 },
    });
    send('message_stop', {});
    res.end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** One traced durable run. `refuseAt` refuses the nth authority check: 1 is the
 * tool catalog of step 1, 2 its provider dispatch, 3 the hook before the tool. */
async function traced(replies: Reply[], options: { refuseAt?: number; failStep?: number } = {}) {
  const events: TracingEvent[] = [];
  const recorder = {
    name: 'recorder',
    exportTracingEvent: async (event: TracingEvent) => {
      events.push(event);
    },
    flush: async () => {},
    shutdown: async () => {},
  };
  const current: Array<string | undefined> = [];
  let checks = 0;
  const agent = createNativeAgent({
    storage: new InMemoryStore(),
    instructions: 'trusted instructions',
    model: testModel(await scriptedModel(replies), 'fixture-token', testSelection('t', 'fixture')),
    tools: {},
    coding: {
      tools: {
        probe: createTool({
          id: 'probe',
          description: 'Probe.',
          inputSchema: z.object({}),
          execute: async () => {
            const span = resolveCurrentSpan();
            current.push(span?.type === SpanType.TOOL_CALL ? span.id : undefined);
            return 'ok';
          },
        }),
        failing: createTool({
          id: 'failing',
          description: 'Fails.',
          inputSchema: z.object({}),
          execute: async () => {
            throw new TraceToolError('tool failed');
          },
        }),
      },
    },
    beforeDispatch: async () => {
      if (++checks === options.refuseAt) throw new TraceRefusal('refused');
    },
    contextTokens: 100000,
    outputTokens: 64,
    maxSteps: 4,
    timeoutMs: 600000,
  });
  const mastra = new Mastra({
    agents: { [NATIVE_AGENT_ID]: agent },
    storage: new InMemoryStore(),
    logger: false,
    observability: new Observability({
      configs: {
        default: { serviceName: 'trace', exporters: [recorder], includeInternalSpans: true },
      },
    }),
    recovery: { durableAgents: 'off', workflows: 'off' },
  });
  let failure: unknown;
  let runId = '';
  try {
    const segment = await agent.stream('Question', {
      closeOnSuspend: true,
      maxSteps: 4,
      modelSettings: { maxRetries: 0 },
      toolCallConcurrency: 1,
      prepareStep: ({ stepNumber }) => {
        if (stepNumber === options.failStep) throw new TraceStepError('step failed');
        return undefined;
      },
    });
    runId = segment.runId;
    await runNativeSegment(segment);
  } catch (error) {
    failure = error;
  } finally {
    await mastra.shutdown();
  }
  const spans = (type: TracingEventType) =>
    events.filter((e) => e.type === type).map((e) => e.exportedSpan);
  const ended = spans(TracingEventType.SPAN_ENDED);
  return {
    ended,
    started: spans(TracingEventType.SPAN_STARTED),
    failed: ended.filter((s) => s.errorInfo),
    failure,
    runId,
    current,
  };
}

function expectThrownAt(span: AnyExportedSpan | undefined, name: string) {
  expect(span?.errorInfo?.name).toBe(name);
  expect(span?.errorInfo?.stack?.split('\n')[1]).toContain('tracing-failures.test.ts');
}

it('keeps a refusal at provider dispatch with its class and stack on the model step', async () => {
  const r = await traced(['text'], { refuseAt: 2 });
  expect((r.failure as Error).name).toBe('TraceRefusal');
  expectThrownAt(
    r.failed.find((s) => s.type === SpanType.MODEL_STEP),
    'TraceRefusal',
  );
});

it('records no failed span for a refusal in the tool hook: the tool does not run and the run goes on', async () => {
  const r = await traced([{ tool: 'probe' }, 'text'], { refuseAt: 3 });
  expect(r.failure).toBeUndefined();
  expect(r.current).toEqual([]);
  expect(r.failed).toEqual([]);
  expect(r.ended.filter((s) => s.type === SpanType.TOOL_CALL)).toEqual([]);
});

it('keeps a thrown tool error with its class and stack on the tool call span', async () => {
  const r = await traced([{ tool: 'failing' }, 'text']);
  expect(r.failure).toBeUndefined();
  const tool = r.failed.find((s) => s.type === SpanType.TOOL_CALL);
  expect(tool?.entityId).toBe('failing');
  expectThrownAt(tool, 'TraceToolError');
});

it('fails the model step on a provider stream error, as a plain Error built by Mastra', async () => {
  const r = await traced(['stream-error']);
  expect((r.failure as Error).name).toBe('Error');
  const step = r.failed.find((s) => s.type === SpanType.MODEL_STEP);
  expect(step?.errorInfo?.name).toBe('Error');
  expect(step?.errorInfo?.stack?.split('\n')[1]).toContain('node_modules/@mastra/core/');
});

it('keeps an error thrown in a durable step outside the tool and the model call', async () => {
  const r = await traced([{ tool: 'probe' }, 'text'], { failStep: 1 });
  expect((r.failure as Error).name).toBe('TraceStepError');
  const step = r.failed.find((s) => s.type === SpanType.PROCESSOR_RUN);
  expect(step?.entityId).toBe('prepare-step');
  expectThrownAt(step, 'TraceStepError');
});

it('starts tool spans, puts the run ID on every span and resolves the tool span inside a tool', async () => {
  const r = await traced([{ tool: 'probe' }, 'text']);
  expect(r.failure).toBeUndefined();
  const tool = r.ended.find((s) => s.type === SpanType.TOOL_CALL)!;
  expect(r.started.find((s) => s.id === tool.id)?.metadata?.runId).toBe(r.runId);
  expect(r.current).toEqual([tool.id]);
  const exported = r.ended.filter((s) => !s.isInternal);
  expect(new Set(exported.map((s) => s.metadata?.runId))).toEqual(new Set([r.runId]));
  expect(r.ended.every((s) => typeof s.metadata?.runId === 'string')).toBe(true);
  expect(new Set(exported.map((s) => s.type))).toEqual(
    new Set([
      SpanType.AGENT_RUN,
      SpanType.MODEL_GENERATION,
      SpanType.MODEL_STEP,
      SpanType.MODEL_INFERENCE,
      SpanType.MODEL_CHUNK,
      SpanType.TOOL_CALL,
      SpanType.PROCESSOR_RUN,
      SpanType.MEMORY_OPERATION,
    ]),
  );
});
