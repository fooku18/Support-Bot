import { once } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startCodeModeWorker, type CodeModeWorker } from '../src/worker.js';
import {
  CODE_MODE_MAX_HELD_CALL_BYTES,
  CODE_MODE_MAX_IN_FLIGHT,
  CODE_MODE_PROTOCOL,
  CODE_MODE_WORKER_LIMITS,
} from '../src/protocol.js';

const RUN = 'a'.repeat(32);
const workers: CodeModeWorker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.close(500)));
});

async function worker(maxConcurrent = 8, startTimeoutMs?: number) {
  const lines: string[] = [];
  const started = await startCodeModeWorker({
    port: 0,
    host: '127.0.0.1',
    maxConcurrent,
    log: (line) => lines.push(line),
    ...(startTimeoutMs ? { startTimeoutMs } : {}),
  });
  workers.push(started);
  return { worker: started, lines, base: `127.0.0.1:${started.port}` };
}

type Frame = { type: string; id?: string; tool?: string; args?: unknown; [key: string]: unknown };

/** A raw protocol client: every frame it receives, and how its socket closed. */
async function client(base: string) {
  const socket = new WebSocket(`ws://${base}/v1/run`);
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  socket.on('message', (data) => {
    frames.push(JSON.parse(String(data)) as Frame);
    for (const wake of waiters.splice(0)) wake();
  });
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
  await once(socket, 'open');
  const next = async (type: string, index = 0): Promise<Frame> => {
    for (;;) {
      const found = frames.filter((frame) => frame.type === type)[index];
      if (found) return found;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const send = (frame: unknown) => socket.send(JSON.stringify(frame));
  const start = (program: string, overrides: Record<string, unknown> = {}) =>
    send({
      type: 'start',
      protocol: CODE_MODE_PROTOCOL,
      run: RUN,
      program,
      tools: ['read'],
      limits: { timeoutMs: 5000, memoryLimitMb: 64, maxOutputBytes: 48_000 },
      ...overrides,
    });
  return { socket, frames, next, send, start, closed };
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('code-mode worker', () => {
  it('answers health with its slots and refuses unknown paths', async () => {
    const { base } = await worker(3);
    const health = await fetch(`http://${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', active: 0, capacity: 3 });
    expect((await fetch(`http://${base}/v1/other`)).status).toBe(404);
    const socket = new WebSocket(`ws://${base}/v2/run`);
    const [, response] = await once(socket, 'unexpected-response');
    expect(response.statusCode).toBe(404);
  });

  it('runs a script whose calls the agent answers, with sequential call IDs', async () => {
    const { base, lines } = await worker();
    const c = await client(base);
    c.start(`const a = await external_read({ n: 1 }); const b = await external_read({ n: 2 });
      console.log('sum'); return a.n + b.n;`);
    for (const n of [1, 2]) {
      const call = await c.next('call', n - 1);
      expect(call).toEqual({ type: 'call', id: `${RUN}:${n}`, tool: 'read', args: { n } });
      c.send({ type: 'result', id: call.id, ok: true, value: { n: n * 10 } });
    }
    expect(await c.next('done')).toEqual({
      type: 'done',
      outcome: { success: true, result: 30, logs: ['sum'] },
    });
    expect(await c.closed).toBe(1000);
    // The log line holds no program, argument or result.
    expect(lines).toEqual([
      expect.stringMatching(/^code-mode run=aaaaaaaa outcome=success calls=2 ms=\d+$/),
    ]);
  });

  it('logs a fixed error class, never the name a script throws', async () => {
    const { base, lines } = await worker();
    const c = await client(base);
    c.start(`const r = await external_read({});
      throw { name: 'LEAK-' + JSON.stringify(r), message: 'x' };`);
    const call = await c.next('call');
    c.send({ type: 'result', id: call.id, ok: true, value: { secret: 'MARKER-7f3a' } });
    // The agent gets the script's own error; the worker's log does not.
    expect((await c.next('done')).outcome).toMatchObject({
      success: false,
      error: { name: 'LEAK-{"secret":"MARKER-7f3a"}' },
    });
    const known = await client(base);
    known.start(`throw Object.assign(new Error('MARKER-7f3a'), { name: 'TimeoutError' });`);
    await known.next('done');
    expect(lines).toEqual([
      expect.stringMatching(/^code-mode run=aaaaaaaa outcome=Error calls=1 ms=\d+$/),
      expect.stringMatching(/^code-mode run=aaaaaaaa outcome=TimeoutError calls=0 ms=\d+$/),
    ]);
    expect(lines.join('\n')).not.toMatch(/MARKER|LEAK|secret/);
  });

  it('keeps a log line that reads like the truncation marker', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`console.log('\\u0001x', 2); console.log('[code mode logs truncated]'); return 1;`);
    expect((await c.next('done')).outcome).toEqual({
      success: true,
      result: 1,
      logs: ['\u0001x 2', '[code mode logs truncated]'],
    });
  });

  it('lets a script bind the names the console shim uses', async () => {
    const { base } = await worker();
    for (const [program, result] of [
      [`const Object = { n: 1 }; return Object.n;`, 1],
      [`const globalThis = { n: 2 }; return globalThis.n;`, 2],
      [`const console = { n: 3 }; return console.n;`, 3],
      [`const JSON = 4, String = 5; console.log({ a: 1 }, 'b'); return JSON + String;`, 9],
    ] as const) {
      const c = await client(base);
      c.start(program);
      expect((await c.next('done')).outcome).toMatchObject({ success: true, result });
    }
  });

  it('reports a syntax error at the column of the program itself', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`return 1 +;`);
    const { outcome } = await c.next('done');
    expect(outcome).toMatchObject({ success: false, error: { name: 'SyntaxError' } });
    // The program's first line is line 2 of Mastra's wrapper.
    expect((outcome as { error: { message: string } }).error.message).toContain(':2:10:');
  });

  it('drops a refused upgrade whose client never closes its side', async () => {
    const { worker: w, base } = await worker();
    const [host, port] = base.split(':');
    // A client that keeps its side open after the worker's FIN.
    const raw = net.connect({ port: Number(port), host: host!, allowHalfOpen: true });
    await once(raw, 'connect');
    raw.write(
      'GET /v2/run HTTP/1.1\r\nHost: worker\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    let response = '';
    raw.on('data', (chunk) => (response += chunk));
    try {
      await until(() => response.includes('\r\n\r\n'));
      expect(response).toMatch(/^HTTP\/1\.1 404 /);
      // The worker closes the socket itself; `close` finishes within its grace.
      const began = Date.now();
      const done = await Promise.race([
        w.close(500).then(() => 'closed'),
        new Promise((resolve) => setTimeout(resolve, 3000, 'hung')),
      ]);
      expect(done).toBe('closed');
      expect(Date.now() - began).toBeLessThan(1500);
    } finally {
      raw.destroy();
    }
  });

  it('rejects a call the agent refuses inside the script', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`try { await external_read({}); } catch (e) { return [e.name, e.message]; }`);
    const call = await c.next('call');
    c.send({
      type: 'result',
      id: call.id,
      ok: false,
      error: { name: 'NotAllowedError', message: 'no' },
    });
    expect((await c.next('done')).outcome).toEqual({
      success: true,
      result: ['NotAllowedError', 'no'],
      logs: [],
    });
  });

  it('gives each script a fresh isolate', async () => {
    const { base } = await worker();
    for (const expected of ['undefined', 'undefined']) {
      const c = await client(base);
      c.start(
        `const seen = typeof (globalThis as any).leak; (globalThis as any).leak = 1; return seen;`,
      );
      expect((await c.next('done')).outcome).toMatchObject({ success: true, result: expected });
    }
  });

  it('enforces the timeout, the memory limit and the output bound itself', async () => {
    const { base } = await worker();
    const timed = await client(base);
    timed.start(`while (true) {}`, {
      limits: { timeoutMs: 300, memoryLimitMb: 64, maxOutputBytes: 48_000 },
    });
    expect((await timed.next('done')).outcome).toMatchObject({
      success: false,
      error: { name: 'TimeoutError', message: 'Code Mode execution timed out after 300ms' },
    });
    const memory = await client(base);
    memory.start(`return new Uint8Array(80 * 1024 * 1024).length;`);
    expect((await memory.next('done')).outcome).toMatchObject({
      error: { message: 'Array buffer allocation failed' },
    });
    for (const program of [
      `return 'x'.repeat(60_000);`,
      `for (let i = 0; i < 100; i++) console.log('x'.repeat(1_000)); return 1;`,
      `console.log('x'.repeat(100_000)); return 1;`,
    ]) {
      const big = await client(base);
      big.start(program);
      expect((await big.next('done')).outcome, program).toMatchObject({
        success: false,
        error: { name: 'OutputLimitError' },
      });
    }
  });

  it.each([
    ['an unsupported protocol', { protocol: 2 }, 'unsupported_protocol'],
    [
      'a timeout above 15 s',
      { limits: { timeoutMs: 60_000, memoryLimitMb: 64, maxOutputBytes: 1 } },
      'limits_out_of_range',
    ],
    [
      'more than 64 MiB',
      { limits: { timeoutMs: 1000, memoryLimitMb: 512, maxOutputBytes: 1 } },
      'limits_out_of_range',
    ],
    [
      'a larger output bound',
      { limits: { timeoutMs: 1000, memoryLimitMb: 64, maxOutputBytes: 1e6 } },
      'limits_out_of_range',
    ],
    ['a malformed run ID', { run: 'x' }, 'malformed_start'],
    ['repeated tools', { tools: ['read', 'read'] }, 'malformed_start'],
  ])('refuses a start with %s', async (_name, overrides, reason) => {
    const { base } = await worker();
    const c = await client(base);
    c.start('return 1;', overrides);
    expect(await c.next('refused')).toEqual({ type: 'refused', reason });
    expect(await c.closed).toBe(1008);
    expect(CODE_MODE_WORKER_LIMITS.timeoutMs).toBe(15_000);
  });

  it('refuses a connection that sends no start in time', async () => {
    const { base, worker: w } = await worker(8, 100);
    const c = await client(base);
    expect(await c.next('refused')).toEqual({ type: 'refused', reason: 'start_timeout' });
    await c.closed;
    await until(() => w.active() === 0);
  });

  it.each([
    ['an unknown call ID', (id: string) => [`${id}0`], 'unknown_call_id'],
    ['a repeated call ID', (id: string) => [id, id], 'unknown_call_id'],
  ])('ends the script and disposes its isolate on %s', async (_name, ids, reason) => {
    const { base, worker: w } = await worker();
    const c = await client(base);
    c.start(`await external_read({}); await external_read({}); while (true) {}`);
    const call = await c.next('call');
    for (const id of ids(call.id!)) c.send({ type: 'result', id, ok: true, value: 1 });
    expect(await c.next('refused')).toEqual({ type: 'refused', reason });
    expect(await c.closed).toBe(1008);
    await until(() => w.active() === 0);
  });

  it("refuses a result for another connection's call", async () => {
    const { base, worker: w } = await worker();
    const a = await client(base);
    const b = await client(base);
    a.start(`return await external_read({});`);
    b.start(`return await external_read({});`, { run: 'b'.repeat(32) });
    const call = await a.next('call');
    b.send({ type: 'result', id: call.id, ok: true, value: 'stolen' });
    expect(await b.next('refused')).toEqual({ type: 'refused', reason: 'unknown_call_id' });
    a.send({ type: 'result', id: call.id, ok: true, value: 'own' });
    expect((await a.next('done')).outcome).toMatchObject({ success: true, result: 'own' });
    await until(() => w.active() === 0);
  });

  it.each([
    ['a malformed frame', 'not json', 'malformed_frame'],
    ['an unknown frame', JSON.stringify({ type: 'exec' }), 'unknown_frame'],
    [
      'a result before start',
      JSON.stringify({ type: 'result', id: `${RUN}:1`, ok: true }),
      'unknown_call_id',
    ],
  ])('refuses %s', async (_name, raw, reason) => {
    const { base } = await worker();
    const c = await client(base);
    c.socket.send(raw);
    expect(await c.next('refused')).toEqual({ type: 'refused', reason });
  });

  it('refuses a repeated start and a binary frame', async () => {
    const { base } = await worker();
    const repeated = await client(base);
    repeated.start(`return await external_read({});`);
    await repeated.next('call');
    repeated.start('return 1;');
    expect(await repeated.next('refused')).toEqual({ type: 'refused', reason: 'repeated_start' });
    const binary = await client(base);
    binary.socket.send(Buffer.from('{}'));
    expect(await binary.next('refused')).toEqual({ type: 'refused', reason: 'binary_frame' });
  });

  it('closes a connection that sends a frame above 2 MiB', async () => {
    const { base, worker: w } = await worker();
    const c = await client(base);
    c.socket.send('x'.repeat(2 * 1024 * 1024 + 1));
    expect(await c.closed).toBe(1009);
    await until(() => w.active() === 0);
  });

  it('keeps at most 16 calls in flight and refuses calls past the queue', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`
      const out = await Promise.allSettled(Array.from({ length: 100 }, (_, n) => external_read({ n })));
      return out.filter((o) => o.status === 'rejected').map((o) => (o as any).reason.message)[0] + '|' +
        out.filter((o) => o.status === 'rejected').length;`);
    await c.next('call', CODE_MODE_MAX_IN_FLIGHT - 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(c.frames.filter((f) => f.type === 'call')).toHaveLength(CODE_MODE_MAX_IN_FLIGHT);
    // Each answer lets one queued call through.
    let answered = 0;
    while (answered < 80) {
      const call = await c.next('call', answered);
      c.send({ type: 'result', id: call.id, ok: true, value: answered });
      answered++;
    }
    expect((await c.next('done')).outcome).toMatchObject({
      success: true,
      result: 'a script may wait on at most 80 calls at once|20',
    });
    expect(c.frames.filter((f) => f.type === 'call').map((f) => f.id)).toEqual(
      Array.from({ length: 80 }, (_, n) => `${RUN}:${n + 1}`),
    );
  });

  it('stops the script on cancel or disconnect and frees its slot', async () => {
    const { base, worker: w, lines } = await worker(1);
    for (const end of ['cancel', 'disconnect'] as const) {
      const c = await client(base);
      c.start(`while (true) {}`, {
        limits: { timeoutMs: 15_000, memoryLimitMb: 64, maxOutputBytes: 1000 },
      });
      await until(() => w.active() === 1);
      const started = Date.now();
      if (end === 'cancel') c.send({ type: 'cancel' });
      else c.socket.terminate();
      await until(() => w.active() === 0, 3000);
      expect(Date.now() - started).toBeLessThan(3000);
    }
    expect(lines.filter((line) => line.includes(' stopped'))).toHaveLength(2);
  });

  it('refuses a script beyond the cap at once, without a queue', async () => {
    const { base, worker: w, lines } = await worker(2);
    const running = await Promise.all([client(base), client(base)]);
    for (const c of running) c.start(`while (true) {}`);
    const extra = new WebSocket(`ws://${base}/v1/run`);
    const [, response] = await once(extra, 'unexpected-response');
    expect(response.statusCode).toBe(503);
    expect(lines).toContain('code-mode refused reason=busy active=2');
    expect(await (await fetch(`http://${base}/healthz`)).json()).toMatchObject({
      active: 2,
      capacity: 2,
    });
    running[0]!.send({ type: 'cancel' });
    await until(() => w.active() === 1);
    const next = await client(base);
    next.start('return 1;');
    expect((await next.next('done')).outcome).toMatchObject({ success: true, result: 1 });
    running[1]!.send({ type: 'cancel' });
  });

  it('fails a result nested too deeply for a frame and keeps serving', async () => {
    const { base, worker: w } = await worker();
    // Integer keys take V8's recursive JSON path, which overflows the host stack.
    for (const depth of [100, 5000]) {
      const c = await client(base);
      c.start(`let v: any = 1; for (let i = 0; i < ${depth}; i++) v = { 1: v }; return v;`);
      expect((await c.next('done')).outcome, String(depth)).toMatchObject({
        success: false,
        error: { name: 'OutputLimitError', message: expect.stringContaining('nests deeper') },
      });
    }
    await until(() => w.active() === 0);
    const c = await client(base);
    c.start('return 1;');
    expect((await c.next('done')).outcome).toMatchObject({ success: true, result: 1 });
  });

  it('refuses a call too large for a frame at once, even while 16 are in flight', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`
      const waiting = Array.from({ length: ${CODE_MODE_MAX_IN_FLIGHT} }, (_, n) => external_read({ n }));
      try { await external_read({ s: 'x'.repeat(3 * 1024 * 1024) }); return 'sent'; }
      catch (e) { return [(e as Error).name, (e as Error).message]; }`);
    // No result is sent: the large call fails without waiting for a slot.
    expect((await c.next('done')).outcome).toMatchObject({
      success: true,
      result: ['RangeError', 'the arguments of one call may hold at most 2097152 bytes'],
    });
    expect(c.frames.filter((f) => f.type === 'call')).toHaveLength(CODE_MODE_MAX_IN_FLIGHT);
  });

  it('refuses a call that nests too deeply and keeps serving the run', async () => {
    const { base } = await worker();
    const c = await client(base);
    c.start(`
      const waiting = Array.from({ length: ${CODE_MODE_MAX_IN_FLIGHT} }, (_, n) => external_read({ n }));
      let deep: any = 1; for (let i = 0; i < 5000; i++) deep = { 1: deep };
      const refused = await external_read(deep).then(() => 'sent', (e) => (e as Error).message);
      await Promise.all(waiting);
      return [refused, await external_read({ last: true })];`);
    // Answering lets queued calls through; a deep one must not be among them.
    for (let n = 0; n <= CODE_MODE_MAX_IN_FLIGHT; n++) {
      const call = await c.next('call', n);
      c.send({ type: 'result', id: call.id, ok: true, value: n });
    }
    expect((await c.next('done')).outcome).toMatchObject({
      success: true,
      result: [expect.stringContaining('must be JSON nested at most 63 levels'), 16],
    });
    expect(c.frames.filter((f) => f.type === 'call').at(-1)?.args).toEqual({ last: true });
  });

  it('bounds the bytes of queued calls per run and releases them as calls are answered', async () => {
    const { base } = await worker();
    const c = await client(base);
    const mib = 1024 * 1024;
    c.start(`
      const small = Array.from({ length: ${CODE_MODE_MAX_IN_FLIGHT} }, (_, n) => external_read({ n }));
      const large = Array.from({ length: 4 }, () =>
        external_read({ s: 'x'.repeat(${mib}) }).then(() => 'ok', (e) => (e as Error).message));
      const early = await large[3];
      await Promise.all(small);
      const first = await Promise.all(large);
      const again = await external_read({ s: 'x'.repeat(${mib}) }).then(() => 'ok', (e) => (e as Error).message);
      return { early, first, again };`);
    // Answer every call as it arrives; the fourth large call never arrives.
    let answered = 0;
    const answering = (async () => {
      for (;;) {
        const call = await c.next('call', answered);
        c.send({ type: 'result', id: call.id, ok: true, value: null });
        answered++;
      }
    })();
    void answering;
    const budget = `the calls a script waits on may hold at most ${4 * mib} bytes of arguments at once`;
    expect((await c.next('done')).outcome).toMatchObject({
      success: true,
      result: { early: budget, first: ['ok', 'ok', 'ok', budget], again: 'ok' },
    });
    expect(c.frames.filter((f) => f.type === 'call')).toHaveLength(CODE_MODE_MAX_IN_FLIGHT + 4);
    expect(CODE_MODE_MAX_HELD_CALL_BYTES).toBe(4 * mib);
  });

  it('refuses a result frame above the result bound or nested too deeply', async () => {
    const { base, worker: w } = await worker();
    for (const [value, reason] of [
      ['x'.repeat(600 * 1024), 'result_too_large'],
      [JSON.parse('{"a":'.repeat(80) + '1' + '}'.repeat(80)), 'too_deep'],
    ] as const) {
      const c = await client(base);
      c.start(`return await external_read({});`);
      const call = await c.next('call');
      c.send({ type: 'result', id: call.id, ok: true, value });
      expect(await c.next('refused')).toEqual({ type: 'refused', reason });
    }
    await until(() => w.active() === 0);
  });

  it('answers 400 to a malformed request target and keeps serving', async () => {
    const { base, worker: w } = await worker();
    const [host, port] = base.split(':') as [string, string];
    const raw = (request: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(port), host, () => socket.write(request));
        let text = '';
        socket.on('data', (chunk) => {
          text += String(chunk);
          if (text.includes('\r\n')) {
            resolve(text.split('\r\n')[0]!);
            socket.destroy();
          }
        });
        socket.on('error', reject);
      });
    for (const target of ['//', '//[', 'http://[']) {
      expect(await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`)).toBe(
        'HTTP/1.1 400 Bad Request',
      );
      expect(
        await raw(
          `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        ),
      ).toBe('HTTP/1.1 400 Bad Request');
    }
    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect(w.active()).toBe(0);
  });

  it('frees the slot of a connection that never answers the close of a refusal', async () => {
    const { base, worker: w } = await worker(1, 100);
    const [host, port] = base.split(':') as [string, string];
    // A raw client that completes the handshake, then never reads or closes.
    const socket = net.connect(Number(port), host, () =>
      socket.write(
        'GET /v1/run HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      ),
    );
    socket.on('error', () => {});
    try {
      await until(() => w.active() === 1);
      const refused = Date.now();
      // The start timeout refuses it after 100 ms; the slot is free about 1 s later.
      await until(() => w.active() === 0, 3000);
      expect(Date.now() - refused).toBeLessThan(2500);
      const c = await client(base);
      c.start('return 1;');
      expect((await c.next('done')).outcome).toMatchObject({ success: true, result: 1 });
    } finally {
      socket.destroy();
    }
  });
});
