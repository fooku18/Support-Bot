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
 * the outcome's error name, the call count and the duration.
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
  CODE_MODE_MAX_FRAME_BYTES,
  CODE_MODE_MAX_IN_FLIGHT,
  CODE_MODE_MAX_QUEUED,
  CODE_MODE_RUN_PATH,
  CodeModeProtocolError,
  frameBytes,
  outputLimitOutcome,
  parseAgentFrame,
  type CallFrame,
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

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** The line Mastra's log collector appends when it drops logs past its cap. */
const LOG_TRUNCATION_MARKER = '[code mode logs truncated]';

class StoppedError extends Error {
  override name = 'AbortError';
  constructor() {
    super('Code Mode run stopped');
  }
}

/** One script on one connection. Settles once its isolate is gone: when the
 * script ended, or when the connection closed before a script started. */
function serveRun(
  socket: WebSocket,
  startTimeoutMs: number,
  log: (line: string) => void,
): Promise<void> {
  const controller = new AbortController();
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const queued: Array<{ send(): void; reject(error: Error): void }> = [];
  let start: StartFrame | undefined;
  let seq = 0;
  let execution: Promise<void> | undefined;
  let ended!: () => void;
  const settled = new Promise<void>((resolve) => (ended = resolve));

  const send = (frame: WorkerFrame) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  };
  const stop = () => {
    if (!controller.signal.aborted) controller.abort(new StoppedError());
    for (const entry of [...pending.values(), ...queued.splice(0)])
      entry.reject(new StoppedError());
    pending.clear();
  };
  const refuse = (reason: string) => {
    send({ type: 'refused', reason });
    socket.close(1008, reason);
    stop();
  };
  const startTimer = setTimeout(() => refuse('start_timeout'), startTimeoutMs);

  const drain = () => {
    while (pending.size < CODE_MODE_MAX_IN_FLIGHT && queued.length > 0) queued.shift()!.send();
  };

  /** The isolate's host dispatch: one `call` frame per `external_*` call. */
  const dispatch = (tool: string, args: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new StoppedError());
      const entry = {
        reject,
        send() {
          const frame: CallFrame = { type: 'call', id: callId(start!.run, seq + 1), tool, args };
          if (frameBytes(frame) > CODE_MODE_MAX_FRAME_BYTES)
            return reject(
              Object.assign(
                new Error(
                  `the arguments of one call may hold at most ${CODE_MODE_MAX_FRAME_BYTES} bytes`,
                ),
                { name: 'RangeError' },
              ),
            );
          seq += 1;
          pending.set(frame.id, { resolve, reject });
          send(frame);
        },
      };
      if (pending.size < CODE_MODE_MAX_IN_FLIGHT) entry.send();
      else if (queued.length < CODE_MODE_MAX_QUEUED) queued.push(entry);
      else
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
        program: frame.program,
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
    // Logs the worker cut at its own cap exceed the output bound on their own.
    const cut =
      logCap < (limits.maxLogBytes ?? Infinity) && outcome.logs?.at(-1) === LOG_TRUNCATION_MARKER;
    const bounded = cut
      ? outputLimitOutcome(limits.maxOutputBytes)
      : boundOutcome(outcome, limits.maxOutputBytes);
    log(
      `code-mode run=${frame.run.slice(0, 8)} outcome=${bounded.success ? 'success' : (bounded.error?.name ?? 'Error')} calls=${seq} ms=${Date.now() - began}${controller.signal.aborted ? ' stopped' : ''}`,
    );
    if (controller.signal.aborted) return;
    send({ type: 'done', outcome: bounded });
    socket.close(1000, 'done');
  };

  socket.on('message', (data, isBinary) => {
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
        execution = execute(frame).finally(ended);
        return;
      case 'result': {
        const call = start && pending.get(frame.id);
        if (!call) return refuse('unknown_call_id');
        pending.delete(frame.id);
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
        socket.close(1000, frame.type);
        stop();
        return;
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

export async function startCodeModeWorker(options: CodeModeWorkerOptions): Promise<CodeModeWorker> {
  const log = options.log ?? ((line: string) => console.log(line));
  const startTimeoutMs = options.startTimeoutMs ?? CODE_MODE_CONNECT_TIMEOUT_MS;
  let active = 0;
  let closing = false;
  const runs = new Set<Promise<void>>();
  const sockets = new Set<WebSocket>();

  const server = http.createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://worker').pathname;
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
    const path = new URL(request.url ?? '/', 'http://worker').pathname;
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
