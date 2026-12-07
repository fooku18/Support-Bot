import { afterEach, expect, it, vi } from 'vitest';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { InternalSpans, SpanType } from '@mastra/core/observability';
import { createNativeDiagnostics } from '../src/mastra/observability.js';
import { createPrivateDiagnostics } from '../src/mastra/studio-observability.js';
import { CoordinatorError } from '../src/application/errors.js';

const marker = 'PRIVATE_SPAN_LOG_207';
const runId = '00000000-0000-4000-8000-000000000207';
const appFrame = '    at execute (file:///app/apps/agent/dist/native/main.mjs:1200:19)';
const moduleFrame =
  '    at runTool (file:///app/node_modules/@mastra/core/dist/run-registry-Bx06ZIN_.js:77652:39)';
const forged = `    at ${marker} (file:///app/apps/agent/dist/native/main.mjs:1:1)`;

afterEach(() => vi.restoreAllMocks());

/** An error as thrown in the bundle: a multi-line message with a forged frame. */
function thrown(error: Error) {
  error.stack = [
    `${error.name}: ${error.message}`,
    appFrame,
    `    at ${marker} (C:/dev/${marker}.ts:1:1)`,
    '    at async Promise.all (index 0)',
    moduleFrame,
  ].join('\n');
  return error;
}

function lines(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls.map(([line]) => {
    const match = /\[native-trace\] (span\.(?:started|ended)) (\{.*\})$/.exec(String(line));
    expect(match, String(line)).not.toBeNull();
    return { event: match![1]!, fields: JSON.parse(match![2]!) as Record<string, unknown> };
  });
}

async function traceRun(diagnostics: ReturnType<typeof createNativeDiagnostics>) {
  const instance = diagnostics.observability.getDefaultInstance()!;
  const run = instance.startSpan({
    type: SpanType.AGENT_RUN,
    name: marker,
    entityId: 'coding',
    input: { prompt: marker },
    metadata: { runId, secret: marker },
  });
  const step = run.createChildSpan({
    type: SpanType.MODEL_STEP,
    name: marker,
    input: [{ role: 'user', content: marker }],
    attributes: { usage: { inputTokens: 10, outputTokens: 5 } },
  });
  const tool = step.createChildSpan({
    type: SpanType.TOOL_CALL,
    name: marker,
    entityId: 'read_file',
    input: { path: marker },
    attributes: { toolDescription: marker },
  });
  const acquire = tool.createChildSpan({
    type: SpanType.GENERIC,
    name: 'sandbox.acquire',
    entityId: 'sandbox.acquire',
  });
  acquire.end({ attributes: { readyMs: 1234, note: marker } as never });
  const framework = tool.createChildSpan({
    type: SpanType.GENERIC,
    name: 'agent:prepare-tools',
    entityId: 'agent:prepare-tools',
  });
  framework.end();
  const failedFramework = tool.createChildSpan({
    type: SpanType.GENERIC,
    name: 'agent:prepare-tools',
    entityId: 'agent:prepare-tools',
  });
  failedFramework.error({
    error: new Error('prepare'),
    attributes: { kind: 'frameworkKind', readyMs: 7 } as never,
  });
  tool.end({ output: { content: marker } });
  const remote = step.createChildSpan({
    type: SpanType.TOOL_CALL,
    name: marker,
    entityId: `${marker} remote/tool`,
  });
  remote.error({
    error: thrown(
      new MastraError({
        id: 'TRACE_TEST_FAILED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        text: `first ${marker}\n${forged}`,
        details: { url: `https://${marker}.internal.test` },
      }),
    ),
  });
  const internal = step.createChildSpan({
    type: SpanType.WORKFLOW_STEP,
    name: marker,
    entityId: 'durable-llm-mapping',
    tracingPolicy: { internal: InternalSpans.ALL },
  });
  internal.end();
  const hidden = step.createChildSpan({
    type: SpanType.WORKFLOW_STEP,
    name: marker,
    entityId: 'durable-tool-call',
    tracingPolicy: { internal: InternalSpans.ALL },
  });
  hidden.error({ error: thrown(new CoordinatorError(409, 'service_binding_revoked')) });
  const refused = step.createChildSpan({
    type: SpanType.TOOL_CALL,
    name: marker,
    entityId: 'exec',
  });
  refused.error({ error: thrown(new CoordinatorError(409, `Not a code ${marker}`)) });
  step.end({ output: { text: marker } });
  const generation = run.createChildSpan({ type: SpanType.MODEL_GENERATION, name: marker });
  generation.end();
  run.error({ error: thrown(new Error(marker)) });
  await diagnostics.observability.flush();
  return { run, step, tool, acquire, framework, failedFramework, remote, hidden, refused };
}

it('logs allowlisted span lines: no input, arguments, results, error details or messages', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const diagnostics = createNativeDiagnostics();
  try {
    const spans = await traceRun(diagnostics);
    const bytes = JSON.stringify(log.mock.calls);
    expect(bytes).not.toContain(marker);
    expect(bytes).not.toContain('internal.test');
    expect(bytes).not.toContain('Not a code');
    const written = lines(log);
    const ended = (id: string) =>
      written.find((l) => l.event === 'span.ended' && l.fields.spanId === id)?.fields;

    expect(written.filter((l) => l.event === 'span.started').map((l) => l.fields)).toEqual([
      {
        traceId: spans.run.traceId,
        spanId: spans.tool.id,
        parentSpanId: spans.step.id,
        runId,
        type: 'tool_call',
        entity: 'read_file',
      },
      {
        traceId: spans.run.traceId,
        spanId: spans.acquire.id,
        parentSpanId: spans.tool.id,
        runId,
        type: 'generic',
        entity: 'sandbox.acquire',
      },
      expect.objectContaining({ spanId: spans.remote.id, type: 'tool_call' }),
      expect.objectContaining({ spanId: spans.refused.id, entity: 'exec' }),
    ]);
    expect(written.find((l) => l.fields.spanId === spans.remote.id)?.fields).not.toHaveProperty(
      'entity',
    );
    expect(written.some((l) => l.fields.spanId === spans.framework.id)).toBe(false);
    expect(ended(spans.failedFramework.id)).toMatchObject({ type: 'generic' });
    expect(ended(spans.failedFramework.id)).not.toHaveProperty('kind');
    expect(ended(spans.failedFramework.id)).not.toHaveProperty('readyMs');

    expect(ended(spans.acquire.id)).toEqual({
      traceId: spans.run.traceId,
      spanId: spans.acquire.id,
      parentSpanId: spans.tool.id,
      runId,
      type: 'generic',
      entity: 'sandbox.acquire',
      durationMs: expect.any(Number),
      readyMs: 1234,
    });
    expect(ended(spans.tool.id)).toMatchObject({ type: 'tool_call', entity: 'read_file' });
    expect(ended(spans.step.id)).toMatchObject({ type: 'model_step', runId });
    expect(ended(spans.remote.id)?.error).toEqual({
      name: 'Error',
      id: 'TRACE_TEST_FAILED',
      frames: [appFrame.trim().slice(3), moduleFrame.trim().slice(3)],
    });
    expect(ended(spans.hidden.id)).toMatchObject({
      type: 'workflow_step',
      entity: 'durable-tool-call',
      error: { name: 'CoordinatorError', code: 'service_binding_revoked' },
    });
    expect(ended(spans.refused.id)?.error).toEqual({
      name: 'CoordinatorError',
      frames: [appFrame.trim().slice(3), moduleFrame.trim().slice(3)],
    });
    expect(ended(spans.run.id)).toMatchObject({ type: 'agent_run', entity: 'coding' });
    expect(ended(spans.run.id)?.error).toEqual({ name: 'Error' });

    expect(written.filter((l) => l.event === 'span.ended').map((l) => l.fields.type)).not.toContain(
      'model_generation',
    );
    expect(written.filter((l) => l.fields.entity === 'durable-llm-mapping')).toEqual([]);
  } finally {
    await diagnostics.observability.shutdown();
  }
});

it('logs the same lines from the private diagnostics, without internal spans', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const diagnostics = createPrivateDiagnostics([], { source: 'slack' });
  try {
    const spans = await traceRun(diagnostics);
    expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
    const written = lines(log);
    expect(
      written.find((l) => l.event === 'span.ended' && l.fields.spanId === spans.acquire.id)?.fields,
    ).toMatchObject({
      type: 'generic',
      readyMs: 1234,
    });
    expect(written.filter((l) => l.fields.spanId === spans.hidden.id)).toEqual([]);
  } finally {
    await diagnostics.observability.shutdown();
  }
});
