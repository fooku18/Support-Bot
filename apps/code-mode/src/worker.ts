/**
 * The Code Mode worker: `GET /healthz` and the WebSocket `GET /v1/run`. Each
 * connection runs one script in a fresh isolated-vm isolate (Mastra's
 * transport), sends each `external_*` call to the agent as a `call` frame and
 * resolves it with the agent's `result`. A close, a `cancel` or a protocol
 * violation aborts the script, which disposes its isolate. At most
 * `maxConcurrent` connections hold a slot; the worker refuses more at the
 * upgrade (HTTP 503) and keeps no queue.
 *
 * The worker logs no program, argument or result: only the run's short ID,
 * the outcome's error class (a fixed name, never the script's own), the call
 * count and the duration.
 */
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { IsolatedVmCodeModeTransport } from '@mastra/isolated-vm';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  boundOutcome,
  callId,
  CODE_MODE_BUSY_STATUS,
  CODE_MODE_CONNECT_TIMEOUT_MS,
  CODE_MODE_HEALTH_PATH,
  CODE_MODE_MAX_DEPTH,
  CODE_MODE_MAX_FRAME_BYTES,
  CODE_MODE_MAX_HELD_CALL_BYTES,
  CODE_MODE_MAX_IN_FLIGHT,
  CODE_MODE_MAX_QUEUED,
  CODE_MODE_RUN_PATH,
  CodeModeProtocolError,
  encodeFrame,
  loggedErrorName,
  outputLimitOutcome,
  outputShapeOutcome,
  parseAgentFrame,
  type CodeModeOutcome,
  type StartFrame,
  type WorkerFrame,
} from './protocol.js';

export interface CodeModeWorkerOptions {
  port: number;
  host?: string;
  maxConcurrent: number;
  log?: (line: string) => void;
  /** How long a connection may wait before its `start` (default 3 s). */
  startTimeoutMs?: number;
}

export interface CodeModeWorker {
  /** The bound port (useful with `port: 0`). */
  readonly port: number;
  /** Connections holding a slot right now. */
  active(): number;
  /** Stops accepting, waits up to `graceMs` for running scripts, then ends them. */
  close(graceMs?: number): Promise<void>;
}

/** How long a closing connection may wait for the agent's close frame, and a
 * refused upgrade for its response to be written. */
const CLOSE_GRACE_MS = 1000;

/** Answers a refused upgrade and destroys the socket once the answer is out
 * (or after `CLOSE_GRACE_MS` if it stalls): a client that never closes its
 * side must not hold the socket, or `close()`, open. */
function rejectUpgrade(socket: Duplex, status: number, text: string) {
  if (!socket.writable) return void socket.destroy();
  const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref();
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
    clearTimeout(timer);
    socket.destroy();
  });
}

/** The line Mastra's log collector appends when it drops logs past its cap. */
const LOG_TRUNCATION_MARKER = '[code mode logs truncated]';
/** Prefixes a script's log line that is the marker or starts with this byte. */
const LOG_ESCAPE = '\u0001';

/**
 * Runs first in the script's function body, on the program's first line so
 * line numbers stay. It replaces the isolate's console with one that formats a
 * line as Mastra's does and escapes a line that is the truncation marker or
 * starts with `LOG_ESCAPE`. Mastra's console stays in the closure, out of the
 * script's reach, so an unescaped marker can only be the collector's own: the
 * explicit truncation flag. Escaping adds a byte to a line the collector
 * counts; the line's JSON in the output costs more than that, so a cut at the
 * worker's cap still means the output bound is exceeded.
 *
 * The shim shares the script's scope, so it names no binding of its own: it
 * reaches the global object through `this` (an arrow function's `this` is the
 * script's, which no declaration can shadow) and takes what it calls as
 * arguments. A script may then declare `Object`, `globalThis` or `console`.
 */
const CONSOLE_SHIM = `this.console=((s,S,F,c,m,e)=>{const j=(v)=>{try{return s(v)}catch{return S(v)}};const f=(...a)=>{const t=a.map((v)=>typeof v==='string'?v:j(v)).join(' ');c.log(t===m||t.startsWith(e)?e+t:t)};return F({log:f,info:f,warn:f,error:f})})(this.JSON.stringify,this.String,this.Object.freeze,this.console,${JSON.stringify(LOG_TRUNCATION_MARKER)},${JSON.stringify(LOG_ESCAPE)});`;

/** Mastra's message for a program that does not compile: its positions are
 * esbuild's, `<stdin>:<line>:<column>:` of its wrapper, whose line 2 starts
 * with the shim. */
const COMPILE_ERROR = /^Transform failed with /;

/** A compile error's message with first-line columns of the program itself. */
function programPositions(message: string) {
  if (!COMPILE_ERROR.test(message)) return message;
  return message.replace(/<stdin>:2:(\d+):/g, (whole, column: string) =>
    Number(column) >= CONSOLE_SHIM.length
      ? `<stdin>:2:${Number(column) - CONSOLE_SHIM.length}:`
      : whole,
  );
}

/** The script's own log lines, and whether the collector cut them. */
function scriptLogs(logs: string[] | undefined) {
  const truncated = logs?.at(-1) === LOG_TRUNCATION_MARKER;
  return {
    truncated,
    logs: logs?.map((line) => (line.startsWith(LOG_ESCAPE) ? line.slice(1) : line)),
  };
}

class StoppedError extends Error {
  override name = 'AbortError';
  constructor() {
    super('Code Mode run stopped');
  }
}

const callError = (message: string) => Object.assign(new Error(message), { name: 'RangeError' });

type Call = { bytes: number; resolve(value: unknown): void; reject(error: Error): void };

/** One script on one connection. Settles once its isolate is gone: when the
 * script ended, or when the connection closed before a script started. No
 * exception from a frame leaves its handler: a frame that breaks the
 * contract, or one this run cannot encode, ends the run instead. */
function serveRun(
  socket: WebSocket,
  startTimeoutMs: number,
  log: (line: string) => void,
): Promise<void> {
  const controller = new AbortController();
  const pending = new Map<string, Call>();
  const queued: Array<Call & { text(id: string): string }> = [];
  /** Bytes of the call frames queued or in flight (`CODE_MODE_MAX_HELD_CALL_BYTES`). */
  let held = 0;
  let start: StartFrame | undefined;
  let seq = 0;
  let execution: Promise<void> | undefined;
  let ended!: () => void;
  const settled = new Promise<void>((resolve) => (ended = resolve));

  const sendText = (text: string) => {
    if (socket.readyState === socket.OPEN) socket.send(text);
  };
  /** Closes the connection, and drops it if the agent does not answer the
   * close in time, so a refused or idle connection frees its slot at once. */
  const hangUp = (code: number, reason: string) => {
    socket.close(code, reason);
    setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
  };
  const stop = () => {
    if (!controller.signal.aborted) controller.abort(new StoppedError());
    for (const entry of [...pending.values(), ...queued.splice(0)])
      entry.reject(new StoppedError());
    pending.clear();
    held = 0;
  };
  const refuse = (reason: string) => {
    sendText(JSON.stringify({ type: 'refused', reason } satisfies WorkerFrame));
    hangUp(1008, reason);
    stop();
  };
  const startTimer = setTimeout(() => refuse('start_timeout'), startTimeoutMs);

  const send = (entry: Call & { text(id: string): string }) => {
    seq += 1;
    const id = callId(start!.run, seq);
    pending.set(id, entry);
    sendText(entry.text(id));
  };
  const drain = () => {
    while (pending.size < CODE_MODE_MAX_IN_FLIGHT && queued.length > 0) send(queued.shift()!);
  };

  /** The isolate's host dispatch: one `call` frame per `external_*` call. The
   * call is encoded and measured here, before it is sent or queued, so a call
   * that is too large, too deep or no JSON fails at once inside the script. */
  const dispatch = (tool: string, args: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new StoppedError());
      let argsText: string;
      try {
        // The arguments sit one level below the call frame.
        argsText = encodeFrame(args ?? null, CODE_MODE_MAX_DEPTH - 1);
      } catch {
        return reject(
          callError(
            `the arguments of one call must be JSON nested at most ${CODE_MODE_MAX_DEPTH - 1} levels deep`,
          ),
        );
      }
      const toolText = JSON.stringify(tool);
      const text = (id: string) =>
        `{"type":"call","id":${JSON.stringify(id)},"tool":${toolText},"args":${argsText}}`;
      // The longest ID this run can have.
      const bytes = Buffer.byteLength(text(callId(start!.run, Number.MAX_SAFE_INTEGER)));
      if (bytes > CODE_MODE_MAX_FRAME_BYTES)
        return reject(
          callError(
            `the arguments of one call may hold at most ${CODE_MODE_MAX_FRAME_BYTES} bytes`,
          ),
        );
      if (held + bytes > CODE_MODE_MAX_HELD_CALL_BYTES)
        return reject(
          callError(
            `the calls a script waits on may hold at most ${CODE_MODE_MAX_HELD_CALL_BYTES} bytes of arguments at once`,
          ),
        );
      const entry = { bytes, resolve, reject, text };
      if (pending.size < CODE_MODE_MAX_IN_FLIGHT) {
        held += bytes;
        send(entry);
      } else if (queued.length < CODE_MODE_MAX_QUEUED) {
        held += bytes;
        queued.push(entry);
      } else
        reject(
          new Error(
            `a script may wait on at most ${CODE_MODE_MAX_IN_FLIGHT + CODE_MODE_MAX_QUEUED} calls at once`,
          ),
        );
    });

  const execute = async (frame: StartFrame) => {
    const began = Date.now();
    const { limits } = frame;
    // Logs past the output bound fail the script anyway; keep no more.
    const logCap = limits.maxOutputBytes + 1;
    let outcome: CodeModeOutcome;
    try {
      outcome = await new IsolatedVmCodeModeTransport({ memoryLimitMb: limits.memoryLimitMb }).run({
        program: CONSOLE_SHIM + frame.program,
        toolIds: frame.tools,
        dispatch,
        timeout: limits.timeoutMs,
        abortSignal: controller.signal,
        maxLogBytes: Math.min(limits.maxLogBytes ?? Infinity, logCap),
        ...(limits.maxLogLines !== undefined ? { maxLogLines: limits.maxLogLines } : {}),
      });
    } catch {
      outcome = {
        success: false,
        error: {
          name: 'CodeModeWorkerError',
          message: 'the Code Mode worker could not run the script',
        },
      };
    }
    if (!outcome.success && outcome.error?.name === 'SyntaxError')
      outcome = {
        ...outcome,
        error: { ...outcome.error, message: programPositions(outcome.error.message) },
      };
    const { truncated, logs } = scriptLogs(outcome.logs);
    if (logs) outcome = { ...outcome, logs };
    // Logs the worker cut at its own cap exceed the output bound on their own.
    const cut = truncated && logCap < (limits.maxLogBytes ?? Infinity);
    let bounded: CodeModeOutcome;
    try {
      bounded = cut
        ? outputLimitOutcome(limits.maxOutputBytes)
        : boundOutcome(outcome, limits.maxOutputBytes);
    } catch {
      // A result nested too deeply for a frame.
      bounded = outputShapeOutcome();
    }
    log(
      `code-mode run=${frame.run.slice(0, 8)} outcome=${bounded.success ? 'success' : loggedErrorName(bounded.error?.name)} calls=${seq} ms=${Date.now() - began}${controller.signal.aborted ? ' stopped' : ''}`,
    );
    if (controller.signal.aborted) return;
    sendText(encodeFrame({ type: 'done', outcome: bounded } satisfies WorkerFrame));
    hangUp(1000, 'done');
  };

  const receive = (data: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) return refuse('binary_frame');
    let frame;
    try {
      frame = parseAgentFrame(data.toString());
    } catch (error) {
      return refuse(error instanceof CodeModeProtocolError ? error.reason : 'malformed_frame');
    }
    switch (frame.type) {
      case 'start':
        if (start) return refuse('repeated_start');
        clearTimeout(startTimer);
        start = frame;
        execution = execute(frame)
          .catch(() => refuse('internal_error'))
          .finally(ended);
        return;
      case 'result': {
        const call = start && pending.get(frame.id);
        if (!call) return refuse('unknown_call_id');
        pending.delete(frame.id);
        held -= call.bytes;
        drain();
        if (frame.ok) call.resolve(frame.value);
        else
          call.reject(
            Object.assign(new Error(frame.error.message), { name: frame.error.name ?? 'Error' }),
          );
        return;
      }
      case 'cancel':
      case 'refused':
        hangUp(1000, frame.type);
        stop();
        return;
    }
  };
  socket.on('message', (data, isBinary) => {
    try {
      receive(data, isBinary);
    } catch {
      refuse('internal_error');
    }
  });
  // An oversize frame (1009) or a broken connection closes the socket too.
  socket.on('error', () => socket.terminate());
  socket.once('close', () => {
    clearTimeout(startTimer);
    stop();
    if (!execution) ended();
  });
  return settled;
}

/** The path of a request target, or undefined when it is no valid URL path. */
function requestPath(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? '/', 'http://worker').pathname;
  } catch {
    return undefined;
  }
}

export async function startCodeModeWorker(options: CodeModeWorkerOptions): Promise<CodeModeWorker> {
  const log = options.log ?? ((line: string) => console.log(line));
  const startTimeoutMs = options.startTimeoutMs ?? CODE_MODE_CONNECT_TIMEOUT_MS;
  let active = 0;
  let closing = false;
  const runs = new Set<Promise<void>>();
  const sockets = new Set<WebSocket>();

  const server = http.createServer((request, response) => {
    const path = requestPath(request.url);
    if (path === undefined) {
      response.writeHead(400).end();
      return;
    }
    if (request.method === 'GET' && path === CODE_MODE_HEALTH_PATH) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          status: closing ? 'closing' : 'ok',
          active,
          capacity: options.maxConcurrent,
          rssBytes: process.memoryUsage.rss(),
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: CODE_MODE_MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });

  server.on('upgrade', (request, socket, head) => {
    const path = requestPath(request.url);
    if (path === undefined) return rejectUpgrade(socket, 400, 'Bad Request');
    if (request.method !== 'GET' || path !== CODE_MODE_RUN_PATH)
      return rejectUpgrade(socket, 404, 'Not Found');
    if (closing || active >= options.maxConcurrent) {
      log(`code-mode refused reason=${closing ? 'closing' : 'busy'} active=${active}`);
      return rejectUpgrade(socket, CODE_MODE_BUSY_STATUS, 'Service Unavailable');
    }
    // The slot is held until the script's isolate is disposed (or, without
    // a script, until the connection is gone).
    active += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active -= 1;
    };
    // A failed handshake never reaches the callback.
    socket.once('close', release);
    wss.handleUpgrade(request, socket, head, (ws) => {
      socket.off('close', release);
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      const run = serveRun(ws, startTimeoutMs, log).finally(() => {
        runs.delete(run);
        release();
      });
      runs.add(run);
    });
  });
  server.on('clientError', (_error, socket) => rejectUpgrade(socket, 400, 'Bad Request'));

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    port,
    active: () => active,
    async close(graceMs = 20_000) {
      closing = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      const settled = Promise.allSettled([...runs]);
      const timer = new Promise<'timeout'>((resolve) =>
        setTimeout(resolve, graceMs, 'timeout').unref(),
      );
      if ((await Promise.race([settled, timer])) === 'timeout')
        for (const ws of sockets) ws.terminate();
      await settled;
      for (const ws of sockets) ws.terminate();
      server.closeAllConnections();
      wss.close();
      await closed;
    },
  };
}
