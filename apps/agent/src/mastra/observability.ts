import { ConsoleLogger, LogLevel } from '@mastra/core/logger';
import {
  SPAN_OUTCOMES,
  SPAN_STOP_REASONS,
  SpanType,
  TracingEventType,
  type AnyExportedSpan,
  type ObservabilityExporter,
  type SpanErrorInfo,
  type TracingEvent,
} from '@mastra/core/observability';
import { Observability } from '@mastra/observability';
import { mastraErrorId, refusalCode } from '../application/errors.js';
import { createStageLogger } from '../infrastructure/logger.js';

const events = new Set([
  'native.step.ended',
  'native.segment.started',
  'native.segment.ended',
  'native.segment.failed',
]);
const outcomes = new Set<string>(SPAN_OUTCOMES);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const traceId = /^[a-f0-9]{32}$/i;
const spanId = /^[a-f0-9]{16}$/i;
const counts = new Set([
  'step',
  'cap',
  'toolCalls',
  'reasoningTokens',
  'durationMs',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'errorCount',
  'steps',
  'maxSteps',
]);
const flags = new Set(['noAnswer']);
const forcedAnswers = new Set(['none', 'step_limit', 'deadline']);
const finishReasons = [
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'tripwire',
  'suspended',
  'other',
] as const;
const finishReasonSet = new Set<string>(finishReasons);

/** A segment's finish reason as a fixed label (`other` for anything unknown). */
export function segmentFinishReason(reason: unknown): (typeof finishReasons)[number] {
  return typeof reason === 'string' && finishReasonSet.has(reason)
    ? (reason as (typeof finishReasons)[number])
    : 'other';
}

function safeField(key: string, value: unknown): boolean {
  if (counts.has(key)) return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (flags.has(key)) return typeof value === 'boolean';
  if (typeof value !== 'string') return false;
  if (key === 'runId') return uuid.test(value);
  if (key === 'traceId') return traceId.test(value);
  if (key === 'spanId') return spanId.test(value);
  if (key === 'forced') return forcedAnswers.has(value);
  if (key === 'finishReason') return finishReasonSet.has(value);
  return key === 'outcome' && outcomes.has(value);
}

/** ConsoleLogger filters fail open on exceptions. Validate data descriptors without reading getters. */
export function safeLogFields(
  message: string,
  fields: unknown,
  models: ReadonlySet<string>,
): boolean {
  try {
    if (!fields || typeof fields !== 'object' || Object.getPrototypeOf(fields) !== Object.prototype)
      return false;
    return Reflect.ownKeys(fields).every((key) => {
      const field = Object.getOwnPropertyDescriptor(fields, key);
      if (typeof key !== 'string' || !field || !('value' in field)) return false;
      return key === 'model'
        ? message === 'native.step.ended' && models.has(field.value)
        : safeField(key, field.value);
    });
  } catch {
    return false;
  }
}

export function safeLogFilter(
  models: ReadonlySet<string>,
): NonNullable<NonNullable<ConstructorParameters<typeof ConsoleLogger>[0]>['filter']> {
  return (record) => {
    try {
      return (
        record.component === undefined &&
        events.has(record.message) &&
        (record.args.length === 0 ||
          (record.args.length === 1 && safeLogFields(record.message, record.args[0], models)))
      );
    } catch {
      return false;
    }
  };
}

/** Exporter formatter covers start/update/end, including derived correlation fields.
 * This is deliberately a projection rather than a secret-name blacklist. It does
 * NOT sanitize native metrics or logs, which bypass customSpanFormatter. */
export function contentFreeSpan(span: AnyExportedSpan): AnyExportedSpan {
  const usage = span.attributes && 'usage' in span.attributes ? span.attributes.usage : undefined;
  const tokens = Object.fromEntries(
    Object.entries(usage ?? {}).filter(
      ([key, value]) =>
        ['inputTokens', 'outputTokens', 'totalTokens'].includes(key) && safeField(key, value),
    ),
  );
  return {
    id: spanId.test(span.id) ? span.id : '0000000000000000',
    traceId: traceId.test(span.traceId) ? span.traceId : '00000000000000000000000000000000',
    parentSpanId:
      span.parentSpanId && spanId.test(span.parentSpanId) ? span.parentSpanId : undefined,
    name: Object.values(SpanType).includes(span.type) ? span.type : SpanType.GENERIC,
    type: span.type,
    startTime: span.startTime,
    endTime: span.endTime,
    isEvent: span.isEvent,
    isRootSpan: span.isRootSpan,
    attributes: { usage: tokens },
    metadata: safeField('runId', span.metadata?.runId) ? { runId: span.metadata!.runId } : {},
    outcome: span.outcome && outcomes.has(span.outcome) ? span.outcome : undefined,
    stopReason:
      span.stopReason && Object.hasOwn(SPAN_STOP_REASONS, span.stopReason)
        ? span.stopReason
        : undefined,
    errorInfo: span.errorInfo ? { message: '[redacted]' } : undefined,
  };
}

const loggedTypes = new Set<string>([SpanType.AGENT_RUN, SpanType.MODEL_STEP, SpanType.TOOL_CALL]);
const appSpans = new Set(['sandbox.acquire']);
const isAppSpan = (span: AnyExportedSpan) =>
  span.type === SpanType.GENERIC && appSpans.has(span.entityId ?? '');
const entityId = /^[A-Za-z0-9_.:-]{1,64}$/;
const errorName = /^[A-Za-z_$][\w$]{0,63}$/;
const failureKind = /^[A-Za-z]{1,32}$/;
const frameLocation = String.raw`(?:file:///app/apps/agent/|(?:file://)?[\w./@-]*/node_modules/(?:@[\w.-]+/)?[\w.-]+/)[\w./-]+:\d+:\d+`;
const frame = new RegExp(
  String.raw`^ {4}at ([\w$.<>\[\] ]{1,120} \(${frameLocation}\)|${frameLocation})$`,
);

function stackFrames(info: SpanErrorInfo): string[] {
  const header = info.message ? `${info.name}: ${info.message}` : `${info.name}`;
  if (typeof info.stack !== 'string' || !info.stack.startsWith(`${header}\n`)) return [];
  return info.stack
    .slice(header.length + 1)
    .split('\n')
    .flatMap((line) => frame.exec(line)?.[1] ?? [])
    .slice(0, 5);
}

function spanError(span: AnyExportedSpan) {
  const info = span.errorInfo;
  if (!info) return undefined;
  const code = refusalCode(info);
  const id = mastraErrorId(info);
  const frames = span.type === SpanType.AGENT_RUN ? [] : stackFrames(info);
  return {
    name: typeof info.name === 'string' && errorName.test(info.name) ? info.name : 'unknown',
    ...(id ? { id } : {}),
    ...(code ? { code } : {}),
    ...(frames.length ? { frames } : {}),
  };
}

function spanIdentity(span: AnyExportedSpan, safe: AnyExportedSpan) {
  return {
    traceId: safe.traceId,
    spanId: safe.id,
    parentSpanId: safe.parentSpanId,
    runId: safe.metadata?.runId as string | undefined,
    type: safe.name,
    entity: span.entityId && entityId.test(span.entityId) ? span.entityId : undefined,
  };
}

function spanEnd(span: AnyExportedSpan) {
  const safe = contentFreeSpan(span);
  const attributes = (isAppSpan(span) ? span.attributes : undefined) as
    Record<string, unknown> | undefined;
  return {
    ...spanIdentity(span, safe),
    durationMs: safe.endTime
      ? Math.max(0, new Date(safe.endTime).getTime() - new Date(safe.startTime).getTime())
      : undefined,
    outcome: safe.outcome,
    stopReason: safe.stopReason,
    readyMs:
      typeof attributes?.readyMs === 'number' &&
      Number.isFinite(attributes.readyMs) &&
      attributes.readyMs >= 0
        ? attributes.readyMs
        : undefined,
    kind:
      typeof attributes?.kind === 'string' && failureKind.test(attributes.kind)
        ? attributes.kind
        : undefined,
    error: spanError(span),
  };
}

class LogSpanExporter implements ObservabilityExporter {
  readonly name = 'native-span-log';
  private readonly write = createStageLogger('native-trace').info;

  async exportTracingEvent(event: TracingEvent) {
    const span = event.exportedSpan;
    const app = isAppSpan(span);
    if (
      event.type === TracingEventType.SPAN_STARTED &&
      !span.isInternal &&
      (app || span.type === SpanType.TOOL_CALL)
    )
      this.write(`span.started ${JSON.stringify(spanIdentity(span, contentFreeSpan(span)))}`);
    const logged = !span.isInternal && (app || loggedTypes.has(span.type));
    if (event.type === TracingEventType.SPAN_ENDED && (logged || span.errorInfo))
      this.write(`span.ended ${JSON.stringify(spanEnd(span))}`);
  }
  async flush() {}
  async shutdown() {}
}

export const spanLog = new LogSpanExporter();

/** Default for isolated harnesses and explicitly disabled telemetry. Enabling
 * persistence uses createPrivateDiagnostics and the separate VNext domain. */
export function createNativeDiagnostics(models: string[] = []) {
  return {
    logger: new ConsoleLogger({
      name: 'native-answer',
      level: LogLevel.INFO,
      filter: safeLogFilter(new Set(models)),
    }),
    loggerOptions: { export: false, correlation: false },
    observability: new Observability({
      configs: {
        default: {
          serviceName: 'native-answer',
          exporters: [spanLog],
          includeInternalSpans: true,
          excludeSpanTypes: [SpanType.MODEL_CHUNK],
          serializationOptions: {
            maxDepth: 2,
            maxArrayLength: 4,
            maxObjectKeys: 16,
            maxStringLength: 4096,
          },
        },
      },
    }),
  };
}
