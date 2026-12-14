import { randomBytes } from 'node:crypto';
import {
  createCodeMode,
  type CodeModeToolResult,
  type CodeModeTransport,
  type Tool,
} from '@mastra/core/tools';
import type { ToolsInput } from '@mastra/core/agent';
import WebSocket from 'ws';
import {
  boundOutcome,
  callId,
  CODE_MODE_BUSY_STATUS,
  CODE_MODE_CONNECT_TIMEOUT_MS,
  CODE_MODE_DEADLINE_GRACE_MS,
  CODE_MODE_MAX_FRAME_BYTES,
  CODE_MODE_MAX_IN_FLIGHT,
  CODE_MODE_PROTOCOL,
  CODE_MODE_RUN_PATH,
  CodeModeProtocolError,
  frameBytes,
  parseWorkerFrame,
  type AgentFrame,
  type CallFrame,
  type ResultFrame,
} from '../../../../code-mode/src/protocol.js';

/** Bounds of one `execute_typescript` run. The `code-mode` worker runs the
 * script in a fresh V8 isolate; a timer there disposes the isolate at the
 * timeout, and the agent stops waiting shortly after. */
export const CODE_MODE_LIMITS = {
  timeoutMs: 15_000,
  memoryLimitMb: 64,
  /** Read calls of one script; a direct call costs a model step instead. */
  maxReads: 50,
  /** Serialized result and logs that enter the conversation. */
  maxOutputBytes: 48_000,
} as const;

export const CODE_MODE_READ_SHAPE =
  'Every external_* function resolves to { ok: true, data, warnings? } with the parsed JSON response, or to { ok, output } with the text of a non-JSON response or of a failed read (ok false, output says why). warnings, when present, says the data is partial (for example a full page: read the next page). A read that is refused or cannot run rejects instead; use Promise.allSettled to keep the other results of a batch.';

export function codeModeReadResult(value: unknown): unknown {
  const result = (value as { result?: unknown } | null)?.result as
    { ok?: unknown; output?: unknown; data?: unknown; warnings?: unknown } | undefined;
  if (typeof result?.ok !== 'boolean') return value;
  if (result.ok && result.data !== undefined)
    return Array.isArray(result.warnings) && result.warnings.length > 0
      ? { ok: true, data: result.data, warnings: result.warnings }
      : { ok: true, data: result.data };
  if (typeof result.output !== 'string') return value;
  if (!result.ok) return { ok: false, output: result.output };
  try {
    return { ok: true, data: JSON.parse(result.output) as unknown };
  } catch {
    return { ok: true, output: result.output };
  }
}

type CodeModeLimits = Record<keyof typeof CODE_MODE_LIMITS, number>;

/** The `code-mode` worker (`CODE_MODE_URL`). Without one, Code Mode is off. */
export interface CodeModeWorker {
  /** The worker's http(s) origin, for example `http://code-mode:9885`. */
  url: string;
  /** Operator log line for a worker that is unavailable or breaks the protocol. */
  log?: (line: string) => void;
  /** Connect timeout (default 3 s); shorter only in tests. */
  connectTimeoutMs?: number;
}

type TransportRun = Parameters<CodeModeTransport['run']>[0];

const failure = (name: string, message: string): CodeModeToolResult => ({
  success: false,
  error: { name, message },
});

/** The WebSocket URL of a run on `worker`. */
function runUrl(worker: CodeModeWorker) {
  const url = new URL(CODE_MODE_RUN_PATH, worker.url);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

/** Opens a run's connection, or says why the worker cannot take it. */
function connect(
  worker: CodeModeWorker,
  signal: AbortSignal | undefined,
): Promise<WebSocket | { unavailable: string }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(runUrl(worker), {
      maxPayload: CODE_MODE_MAX_FRAME_BYTES,
      perMessageDeflate: false,
      followRedirects: false,
    });
    let settled = false;
    const settle = (value: WebSocket | { unavailable: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (!(value instanceof WebSocket)) {
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.terminate();
      }
      resolve(value);
    };
    const aborted = () => settle({ unavailable: 'aborted' });
    const timer = setTimeout(
      () => settle({ unavailable: 'connect_timeout' }),
      worker.connectTimeoutMs ?? CODE_MODE_CONNECT_TIMEOUT_MS,
    );
    signal?.addEventListener('abort', aborted, { once: true });
    socket.once('open', () => settle(socket));
    socket.once('unexpected-response', (_request, response) =>
      settle({
        unavailable: response.statusCode === CODE_MODE_BUSY_STATUS ? 'busy' : 'refused',
      }),
    );
    socket.once('error', () => settle({ unavailable: 'unreachable' }));
  });
}

/**
 * Code Mode over the `code-mode` worker: one WebSocket per script. The agent
 * keeps the catalog, input validation, authorization per call, the read
 * budget and the output bound; the worker only runs the isolate. A call whose
 * ID is not the next one of this run (another run's, a repeated or a forged
 * ID) ends the script, as does any other protocol violation.
 */
class RemoteCodeModeTransport implements CodeModeTransport {
  readonly requiresSandbox = false;

  constructor(
    private readonly worker: CodeModeWorker,
    private readonly limits: CodeModeLimits,
    private readonly authorize: () => Promise<void>,
  ) {}

  async run(options: TransportRun): Promise<CodeModeToolResult> {
    const { abortSignal: signal } = options;
    const log = (line: string) => this.worker.log?.(line);
    if (signal?.aborted) return failure('AbortError', 'Code Mode execution aborted');
    const connection = await connect(this.worker, signal);
    if (!(connection instanceof WebSocket)) {
      if (connection.unavailable === 'aborted')
        return failure('AbortError', 'Code Mode execution aborted');
      log(`code mode unavailable reason=${connection.unavailable}`);
      return failure(
        'CodeModeUnavailable',
        `Code Mode is unavailable right now (${connection.unavailable === 'busy' ? 'every script slot is in use' : 'the script worker cannot be reached'}); call the read tools directly instead.`,
      );
    }
    return this.execute(connection, options, log);
  }

  private execute(
    socket: WebSocket,
    options: TransportRun,
    log: (line: string) => void,
  ): Promise<CodeModeToolResult> {
    const { maxReads, maxOutputBytes, memoryLimitMb } = this.limits;
    const { abortSignal: signal, toolIds } = options;
    const run = randomBytes(16).toString('hex');
    const allowed = new Set(toolIds);
    let next = 1;
    let inFlight = 0;
    let reads = 0;
    const send = (frame: AgentFrame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: CodeModeToolResult, cancel = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal?.removeEventListener('abort', aborted);
        if (cancel) send({ type: 'cancel' });
        socket.close(1000);
        resolve(outcome);
      };
      const violation = (reason: string) => {
        log(`code mode protocol violation reason=${reason}`);
        send({ type: 'refused', reason });
        finish(
          failure(
            'CodeModeProtocolError',
            `the Code Mode worker broke the protocol (${reason}); the script was stopped`,
          ),
        );
        socket.terminate();
      };
      const aborted = () => finish(failure('AbortError', 'Code Mode execution aborted'), true);
      signal?.addEventListener('abort', aborted, { once: true });
      // The worker's isolate stops at the timeout; this ends a run whose
      // worker does not answer in time.
      const deadline = setTimeout(
        () =>
          finish(
            failure('TimeoutError', `Code Mode execution timed out after ${options.timeout}ms`),
            true,
          ),
        options.timeout + CODE_MODE_DEADLINE_GRACE_MS,
      );

      const answer = async (frame: CallFrame): Promise<ResultFrame> => {
        const { id, tool, args } = frame;
        const started = Date.now();
        try {
          if (!allowed.has(tool))
            throw Object.assign(new Error(`Tool "${tool}" is not available in Code Mode`), {
              name: 'NotAllowedError',
            });
          reads += 1;
          if (reads > maxReads) throw new Error(`a script may make at most ${maxReads} read calls`);
          try {
            options.onExternalCall?.(tool, args);
          } catch {
            // Tracing only.
          }
          // The Code Mode assignment is checked on every call; each read
          // also authorizes its own service.
          await this.authorize();
          const reply = await options.dispatch(tool, args);
          const value =
            tool === 'mcp_describe_tools' ? { ok: true, data: reply } : codeModeReadResult(reply);
          options.onExternalResult?.(tool, Date.now() - started);
          const result: ResultFrame = { type: 'result', id, ok: true, value };
          if (frameBytes(result) <= CODE_MODE_MAX_FRAME_BYTES) return result;
          throw Object.assign(
            new Error(
              `a read result may hold at most ${CODE_MODE_MAX_FRAME_BYTES} bytes; read less`,
            ),
            { name: 'OutputLimitError' },
          );
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          try {
            options.onExternalResult?.(tool, Date.now() - started, err);
          } catch {
            // Tracing only.
          }
          return {
            type: 'result',
            id,
            ok: false,
            error: { name: err.name, message: err.message.slice(0, 4000) },
          };
        }
      };

      socket.on('message', (data, isBinary) => {
        if (settled) return;
        if (isBinary) return violation('binary_frame');
        let frame;
        try {
          frame = parseWorkerFrame(String(data));
        } catch (error) {
          return violation(
            error instanceof CodeModeProtocolError ? error.reason : 'malformed_frame',
          );
        }
        switch (frame.type) {
          case 'done':
            // A script may return before a call it did not await is answered.
            return finish(boundOutcome(frame.outcome, maxOutputBytes));
          case 'refused':
            log(`code mode worker refused reason=${frame.reason}`);
            return finish(
              failure('CodeModeUnavailable', 'the Code Mode worker refused the script'),
            );
          case 'call': {
            if (frame.id !== callId(run, next)) {
              const [prefix, n] = frame.id.split(':');
              return violation(
                prefix !== run
                  ? 'foreign_call_id'
                  : Number(n) < next
                    ? 'repeated_call_id'
                    : 'unexpected_call_id',
              );
            }
            next += 1;
            inFlight += 1;
            if (inFlight > CODE_MODE_MAX_IN_FLIGHT) return violation('too_many_calls_in_flight');
            void answer(frame).then((result) => {
              inFlight -= 1;
              if (!settled) send(result);
            });
            return;
          }
        }
      });
      socket.on('close', () =>
        finish(
          failure(
            'CodeModeUnavailable',
            'the Code Mode worker closed the connection before the script finished',
          ),
        ),
      );
      socket.on('error', () => socket.terminate());
      send({
        type: 'start',
        protocol: CODE_MODE_PROTOCOL,
        run,
        program: options.program,
        tools: [...toolIds],
        limits: {
          timeoutMs: options.timeout,
          memoryLimitMb,
          maxOutputBytes,
          ...(options.maxLogBytes !== undefined ? { maxLogBytes: options.maxLogBytes } : {}),
          ...(options.maxLogLines !== undefined ? { maxLogLines: options.maxLogLines } : {}),
        },
      });
    });
  }
}

/** Mastra Code Mode over the given read tools, run by the `code-mode` worker
 * in a fresh V8 isolate. The script gets no filesystem, network, process,
 * timer or module access; its only capabilities are the `external_*`
 * functions of `reads`, answered here. `authorize` checks the Code Mode
 * assignment before a script starts and before each of its calls; each read
 * also authorizes its own service. */
export function createNativeCodeMode(
  reads: ToolsInput,
  authorize: () => Promise<void>,
  worker: CodeModeWorker,
  limits: CodeModeLimits = CODE_MODE_LIMITS,
) {
  const code = createCodeMode(
    { tools: reads, timeout: limits.timeoutMs },
    new RemoteCodeModeTransport(worker, limits, authorize),
  );
  const tool = code.tool as Tool;
  const execute = tool.execute!;
  tool.execute = async (args, context) => {
    await authorize();
    return execute(args, context);
  };
  // Load the generated signatures with the tool instead of the system prompt.
  tool.description += `\n\n${code.instructions}\n\n${CODE_MODE_READ_SHAPE}`;
  return tool;
}

/**
 * Reads a script never gets: `web_fetch`, so a script cannot build URLs
 * from what it read and send them out (in every `WEB_LOOKUP_TAINT_MODE`).
 */
const CODE_MODE_EXCLUDED = new Set(['web_fetch']);

/** The reads Code Mode may call: `reads` without the excluded ones. */
export function codeModeReads(reads: ToolsInput): ToolsInput {
  return Object.fromEntries(
    Object.entries(reads).filter(([name]) => !CODE_MODE_EXCLUDED.has(name)),
  );
}

/**
 * The Code Mode tool, keyed for the agent's discovery catalog; undefined
 * without a worker (`CODE_MODE_URL`) or when no read is left for a script
 * once the excluded ones are removed.
 */
export function nativeCodeModeTools(
  reads: ToolsInput,
  authorize: () => Promise<void>,
  worker: CodeModeWorker | undefined,
) {
  if (!worker) return undefined;
  const scripted = codeModeReads(reads);
  if (Object.keys(scripted).length === 0) return undefined;
  const tool = createNativeCodeMode(scripted, authorize, worker);
  return { [tool.id]: tool };
}
