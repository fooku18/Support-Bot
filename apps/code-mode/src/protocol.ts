/**
 * The Code Mode wire contract between the agent (client) and the `code-mode`
 * worker (server). One WebSocket per script, opened by the agent:
 *
 *   agent  → worker  `start`   once, first: the program, its tool IDs, limits
 *   worker → agent   `call`    an `external_*` call of the script
 *   agent  → worker  `result`  the answer to one `call`
 *   agent  → worker  `cancel`  stop the script; the worker disposes the isolate
 *   worker → agent   `done`    the script's outcome; the worker then closes
 *   either → other   `refused` a protocol violation; the sender then closes
 *
 * Every frame is one JSON text message of at most `CODE_MODE_MAX_FRAME_BYTES`
 * whose objects and arrays nest at most `CODE_MODE_MAX_DEPTH` levels; a
 * `result` frame holds at most `CODE_MODE_MAX_RESULT_BYTES`. Each side checks
 * what it receives with `parse*Frame` and encodes what it sends with
 * `encodeFrame`, which refuses a value it cannot serialize within these
 * bounds instead of throwing out of a handler.
 * A call ID is `<run>:<n>`: `run` is the agent's random ID of this script
 * (from `start`), `n` counts from 1 without gaps. The agent refuses any other
 * ID, so a call of another run or connection, a repeated or a forged ID ends
 * the script. The worker refuses a `result` for an ID that is not pending on
 * its own connection.
 *
 * This module has no dependencies: the agent imports it by relative path.
 */

export const CODE_MODE_PROTOCOL = 1;
export const CODE_MODE_RUN_PATH = '/v1/run';
export const CODE_MODE_HEALTH_PATH = '/healthz';
export const CODE_MODE_DEFAULT_PORT = 9885;
export const CODE_MODE_DEFAULT_MAX_CONCURRENT = 8;
/** Largest frame either side accepts (WebSocket `maxPayload`). */
export const CODE_MODE_MAX_FRAME_BYTES = 2 * 1024 * 1024;
/** Largest `result` frame: one read's answer to the script. */
export const CODE_MODE_MAX_RESULT_BYTES = 512 * 1024;
/** Deepest nesting of objects and arrays in a frame, the frame itself counted. */
export const CODE_MODE_MAX_DEPTH = 64;
/** Calls of one script the worker sends before it has their results. */
export const CODE_MODE_MAX_IN_FLIGHT = 16;
/** Calls of one script the worker holds back once 16 are in flight. */
export const CODE_MODE_MAX_QUEUED = 64;
/** Call frames one script may have queued or in flight at once, in bytes. */
export const CODE_MODE_MAX_HELD_CALL_BYTES = 4 * 1024 * 1024;
/** The agent's connect timeout, and the worker's wait for `start`. */
export const CODE_MODE_CONNECT_TIMEOUT_MS = 3000;
/** How long past the script timeout the agent waits for `done`. */
export const CODE_MODE_DEADLINE_GRACE_MS = 2000;
/** The worker's ceilings: a `start` may ask for less, never for more. */
export const CODE_MODE_WORKER_LIMITS = {
  timeoutMs: 15_000,
  memoryLimitMb: 64,
  maxOutputBytes: 48_000,
} as const;
/** HTTP status of an upgrade the worker refuses because every slot is taken. */
export const CODE_MODE_BUSY_STATUS = 503;

const RUN_ID = /^[0-9a-f]{32}$/;
const TOOL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TOOLS = 512;

export interface CodeModeRunLimits {
  timeoutMs: number;
  memoryLimitMb: number;
  maxOutputBytes: number;
  maxLogBytes?: number;
  maxLogLines?: number;
}

export interface CodeModeOutcome {
  success: boolean;
  result?: unknown;
  logs?: string[];
  error?: { message: string; name?: string; line?: number };
}

export interface CodeModeError {
  name?: string;
  message: string;
}

export type StartFrame = {
  type: 'start';
  protocol: number;
  run: string;
  program: string;
  tools: string[];
  limits: CodeModeRunLimits;
};
export type ResultFrame =
  | { type: 'result'; id: string; ok: true; value?: unknown }
  | { type: 'result'; id: string; ok: false; error: CodeModeError };
export type CancelFrame = { type: 'cancel' };
export type CallFrame = { type: 'call'; id: string; tool: string; args: unknown };
export type DoneFrame = { type: 'done'; outcome: CodeModeOutcome };
export type RefusedFrame = { type: 'refused'; reason: string };

export type AgentFrame = StartFrame | ResultFrame | CancelFrame | RefusedFrame;
export type WorkerFrame = CallFrame | DoneFrame | RefusedFrame;

/** A frame that breaks the contract; `reason` is a fixed code, never input. */
export class CodeModeProtocolError extends Error {
  override name = 'CodeModeProtocolError';
  constructor(readonly reason: string) {
    super(`Code Mode protocol violation: ${reason}`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const bounded = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

/**
 * Whether `value` nests objects and arrays at most `max` levels deep. It walks
 * iteratively (no recursion to overflow) and gives up past one node per two
 * frame bytes, which no frame within the size bound can hold, so a shared or
 * cyclic object graph ends the walk as well.
 */
export function withinDepth(value: unknown, max = CODE_MODE_MAX_DEPTH): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  let budget = CODE_MODE_MAX_FRAME_BYTES / 2;
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (typeof node !== 'object' || node === null) continue;
    if (depth > max || --budget < 0) return false;
    for (const child of Array.isArray(node) ? node : Object.values(node))
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
  }
  return true;
}

/**
 * The JSON text of `frame` (or of a value `CODE_MODE_MAX_DEPTH - maxDepth`
 * levels below a frame's top). Throws a `CodeModeProtocolError` (`too_deep` or
 * `unserializable`), never a `RangeError` or `TypeError`, when the frame
 * nests too deeply or JSON cannot represent it.
 */
export function encodeFrame(frame: unknown, maxDepth = CODE_MODE_MAX_DEPTH): string {
  if (!withinDepth(frame, maxDepth)) throw new CodeModeProtocolError('too_deep');
  let text: string | undefined;
  try {
    text = JSON.stringify(frame);
  } catch {
    throw new CodeModeProtocolError('unserializable');
  }
  if (typeof text !== 'string') throw new CodeModeProtocolError('unserializable');
  return text;
}

function decode(data: string): Record<string, unknown> {
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    throw new CodeModeProtocolError('malformed_frame');
  }
  if (!isRecord(frame) || typeof frame.type !== 'string')
    throw new CodeModeProtocolError('malformed_frame');
  if (!withinDepth(frame)) throw new CodeModeProtocolError('too_deep');
  return frame;
}

function error(value: unknown): CodeModeError {
  if (!isRecord(value) || typeof value.message !== 'string')
    throw new CodeModeProtocolError('malformed_result');
  return {
    message: value.message,
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
  };
}

/** Every `refused` reason either side sends. A received reason outside this
 * set reads as `unspecified`, so a log line never carries the peer's text. */
const REFUSAL_REASONS = new Set([
  'binary_frame',
  'foreign_call_id',
  'internal_error',
  'limits_out_of_range',
  'malformed_call',
  'malformed_done',
  'malformed_frame',
  'malformed_result',
  'malformed_start',
  'repeated_call_id',
  'repeated_start',
  'result_too_large',
  'start_timeout',
  'too_deep',
  'too_many_calls_in_flight',
  'unexpected_call_id',
  'unhandled_frame',
  'unknown_call_id',
  'unknown_frame',
  'unserializable',
  'unsupported_protocol',
]);

const refusal = (reason: unknown) =>
  typeof reason === 'string' && REFUSAL_REASONS.has(reason) ? reason : 'unspecified';

/** Error names a log line may carry: a script chooses the name of what it
 * throws, so any other name is logged as `Error`. */
const LOGGED_ERROR_NAMES = new Set([
  'AbortError',
  'CodeModeProtocolError',
  'CodeModeUnavailable',
  'CodeModeWorkerError',
  'Error',
  'MemoryLimitError',
  'NotAllowedError',
  'OutputLimitError',
  'ProtocolError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TimeoutError',
  'TypeError',
]);

/** The fixed class of an outcome's error name, for a log line. */
export const loggedErrorName = (name: unknown): string =>
  typeof name === 'string' && LOGGED_ERROR_NAMES.has(name) ? name : 'Error';

/** Parses a frame the worker received from the agent. */
export function parseAgentFrame(data: string): AgentFrame {
  const frame = decode(data);
  switch (frame.type) {
    case 'start': {
      if (frame.protocol !== CODE_MODE_PROTOCOL)
        throw new CodeModeProtocolError('unsupported_protocol');
      const { run, program, tools, limits } = frame;
      if (typeof run !== 'string' || !RUN_ID.test(run))
        throw new CodeModeProtocolError('malformed_start');
      if (typeof program !== 'string') throw new CodeModeProtocolError('malformed_start');
      if (
        !Array.isArray(tools) ||
        tools.length > MAX_TOOLS ||
        !tools.every((tool) => typeof tool === 'string' && TOOL_ID.test(tool)) ||
        new Set(tools).size !== tools.length
      )
        throw new CodeModeProtocolError('malformed_start');
      if (!isRecord(limits)) throw new CodeModeProtocolError('malformed_start');
      const { timeoutMs, memoryLimitMb, maxOutputBytes, maxLogBytes, maxLogLines } = limits;
      const ceiling = CODE_MODE_WORKER_LIMITS;
      if (
        !bounded(timeoutMs, ceiling.timeoutMs) ||
        timeoutMs < 1 ||
        !bounded(memoryLimitMb, ceiling.memoryLimitMb) ||
        memoryLimitMb < 8 ||
        !bounded(maxOutputBytes, ceiling.maxOutputBytes) ||
        (maxLogBytes !== undefined && !bounded(maxLogBytes, CODE_MODE_MAX_FRAME_BYTES)) ||
        (maxLogLines !== undefined && !bounded(maxLogLines, CODE_MODE_MAX_FRAME_BYTES))
      )
        throw new CodeModeProtocolError('limits_out_of_range');
      return {
        type: 'start',
        protocol: CODE_MODE_PROTOCOL,
        run,
        program,
        tools: tools as string[],
        limits: {
          timeoutMs,
          memoryLimitMb,
          maxOutputBytes,
          ...(maxLogBytes !== undefined ? { maxLogBytes: maxLogBytes as number } : {}),
          ...(maxLogLines !== undefined ? { maxLogLines: maxLogLines as number } : {}),
        },
      };
    }
    case 'result': {
      if (typeof frame.id !== 'string') throw new CodeModeProtocolError('malformed_result');
      if (Buffer.byteLength(data) > CODE_MODE_MAX_RESULT_BYTES)
        throw new CodeModeProtocolError('result_too_large');
      if (frame.ok === true) return { type: 'result', id: frame.id, ok: true, value: frame.value };
      if (frame.ok === false)
        return { type: 'result', id: frame.id, ok: false, error: error(frame.error) };
      throw new CodeModeProtocolError('malformed_result');
    }
    case 'cancel':
      return { type: 'cancel' };
    case 'refused':
      return { type: 'refused', reason: refusal(frame.reason) };
    default:
      throw new CodeModeProtocolError('unknown_frame');
  }
}

/** Parses a frame the agent received from the worker. */
export function parseWorkerFrame(data: string): WorkerFrame {
  const frame = decode(data);
  switch (frame.type) {
    case 'call':
      if (
        typeof frame.id !== 'string' ||
        frame.id.length > 64 ||
        typeof frame.tool !== 'string' ||
        !TOOL_ID.test(frame.tool)
      )
        throw new CodeModeProtocolError('malformed_call');
      return { type: 'call', id: frame.id, tool: frame.tool, args: frame.args };
    case 'done': {
      const outcome = frame.outcome;
      if (!isRecord(outcome) || typeof outcome.success !== 'boolean')
        throw new CodeModeProtocolError('malformed_done');
      if (
        outcome.logs !== undefined &&
        !(Array.isArray(outcome.logs) && outcome.logs.every((line) => typeof line === 'string'))
      )
        throw new CodeModeProtocolError('malformed_done');
      return {
        type: 'done',
        outcome: {
          success: outcome.success,
          ...('result' in outcome ? { result: outcome.result } : {}),
          ...(outcome.logs !== undefined ? { logs: outcome.logs as string[] } : {}),
          ...(outcome.error !== undefined ? { error: error(outcome.error) } : {}),
        },
      };
    }
    case 'refused':
      return { type: 'refused', reason: refusal(frame.reason) };
    default:
      throw new CodeModeProtocolError('unknown_frame');
  }
}

/** The ID of call `n` of run `run`. */
export const callId = (run: string, n: number) => `${run}:${n}`;

/** Serialized size of a frame in bytes; throws as `encodeFrame` does. */
export const frameBytes = (frame: unknown) => Buffer.byteLength(encodeFrame(frame));

/** The outcome a script gets when its result and logs exceed the output bound. */
export function outputLimitOutcome(maxOutputBytes: number): CodeModeOutcome {
  return {
    success: false,
    error: {
      name: 'OutputLimitError',
      message: `the script's result and logs exceed ${maxOutputBytes} bytes; return only the data needed`,
    },
  };
}

/** The outcome a script gets when its result nests too deeply or is no JSON. */
export function outputShapeOutcome(): CodeModeOutcome {
  return {
    success: false,
    error: {
      name: 'OutputLimitError',
      message: `the script's result nests deeper than ${CODE_MODE_MAX_DEPTH - 2} levels or cannot be serialized; return flatter data`,
    },
  };
}

const DONE_ENVELOPE_BYTES = Buffer.byteLength('{"type":"done","outcome":}');

/**
 * `outcome`, or the output limit refusal when it is larger than allowed.
 * Throws a `CodeModeProtocolError` when its `done` frame cannot be encoded
 * (see `encodeFrame`).
 */
export function boundOutcome(outcome: CodeModeOutcome, maxOutputBytes: number): CodeModeOutcome {
  return frameBytes({ type: 'done', outcome }) - DONE_ENVELOPE_BYTES <= maxOutputBytes
    ? outcome
    : outputLimitOutcome(maxOutputBytes);
}
