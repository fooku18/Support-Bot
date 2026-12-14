import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  CODE_MODE_LIMITS,
  CODE_MODE_READ_SHAPE,
  codeModeReadResult,
  codeModeReceipts,
  createNativeCodeMode,
  type CodeModeWorker,
} from '../../src/mastra/tools/code-mode.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import type { BrokerToolResult } from '../../src/integrations/tools/runtime-client.js';
import {
  startCodeModeWorker,
  type CodeModeWorker as RunningWorker,
} from '../../../code-mode/src/worker.js';

type Outcome = {
  success: boolean;
  result?: unknown;
  logs?: string[];
  error?: { message: string; name?: string };
};

let worker: RunningWorker;
let workerUrl: string;
beforeAll(async () => {
  worker = await startCodeModeWorker({
    port: 0,
    host: '127.0.0.1',
    maxConcurrent: 8,
    log: () => {},
  });
  workerUrl = `http://127.0.0.1:${worker.port}`;
});
afterAll(() => worker.close(1000));

/** Real read tools over a synthetic GitLab broker, run by a real worker;
 * `assigned` is the channel's current assignment, checked by every read,
 * by the start of a script and by each of its calls. */
function setup(
  limits: Parameters<typeof createNativeCodeMode>[3] = CODE_MODE_LIMITS,
  target: Partial<CodeModeWorker> = {},
) {
  const state = {
    assigned: true,
    starts: 0,
    authorizations: 0,
    /** When set, each Code Mode authorization waits for it. */
    hold: undefined as Promise<void> | undefined,
  };
  const lines: string[] = [];
  const calls: Array<{ operation: unknown; args: unknown }> = [];
  const unavailable = async (): Promise<never> => {
    throw new Error('unavailable');
  };
  const gitlab = async (operation: unknown, args: unknown): Promise<BrokerToolResult> => {
    calls.push({ operation, args });
    const data =
      operation === 'get_project'
        ? { id: 7, path_with_namespace: 'g/p', default_branch: 'main' }
        : [{ name: 'main' }, { name: 'feature' }];
    return { ok: true, output: JSON.stringify(data), operationId: String(operation), data };
  };
  const reads = createReadServiceTools({
    enabled: new Set(),
    catalog: { gitlab: true, slackSearch: false },
    authorize: async (capability) => {
      if (capability !== 'gitlab' || !state.assigned) throw new Error('service_binding_revoked');
    },
    services: {
      gitlab,
      atlassian: unavailable,
      datadog: unavailable,
      datadogDescribe: unavailable,
      cloudflareGet: unavailable,
      cloudflareGraphql: unavailable,
      slackGetUser: unavailable,
      slackLookupUserByEmail: unavailable,
      slackSearchMessages: unavailable,
    },
  });
  const tool = createNativeCodeMode(
    reads,
    async () => {
      state.authorizations++;
      await state.hold;
      if (!state.assigned) throw new Error('service_binding_revoked');
    },
    { url: workerUrl, log: (line) => lines.push(line), ...target },
    limits,
  );
  const run = async (code: string, signal?: AbortSignal) =>
    (await tool.execute!({ code }, { abortSignal: signal } as never)) as unknown as Outcome;
  return { tool, run, state, calls, reads, lines };
}

/** A scripted stand-in for a broken or hostile worker. */
async function fakeWorker(script: (socket: WebSocket, start: { run: string }) => void) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  const received: unknown[] = [];
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const frame = JSON.parse(String(data)) as { type: string; run: string };
      received.push(frame);
      if (frame.type === 'start') script(socket, frame);
    });
  });
  const port = (wss.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('Code Mode through the worker', () => {
  it('gives a script one compact read result and states its shape', async () => {
    const reply = (result: Partial<BrokerToolResult>) => ({
      result: { operationId: 'r', ...result },
      content: [{ type: 'text', text: 'model copy' }],
    });
    expect(codeModeReadResult(reply({ ok: true, output: '{"a":1}' }))).toEqual({
      ok: true,
      data: { a: 1 },
    });
    expect(codeModeReadResult(reply({ ok: true, output: '[1]', data: { b: 2 } }))).toEqual({
      ok: true,
      data: { b: 2 },
    });
    expect(
      codeModeReadResult(
        reply({ ok: true, output: '[1]', data: [1], warnings: ['page 1 is full (1 rows)'] }),
      ),
    ).toEqual({ ok: true, data: [1], warnings: ['page 1 is full (1 rows)'] });
    expect(codeModeReadResult(reply({ ok: true, output: 'plain text' }))).toEqual({
      ok: true,
      output: 'plain text',
    });
    expect(
      codeModeReadResult(reply({ ok: false, output: '{"errors":["x"]}', data: { errors: ['x'] } })),
    ).toEqual({ ok: false, output: '{"errors":["x"]}' });
    expect(codeModeReadResult({ other: true })).toEqual({ other: true });
    const f = setup();
    expect(f.tool.description).toContain(CODE_MODE_READ_SHAPE);
    const out = await f.run(`return await external_get_project({ project: 'g/p' });`);
    expect(out).toMatchObject({
      success: true,
      result: { ok: true, data: { path_with_namespace: 'g/p' } },
    });
    expect(Object.keys(out.result as object)).toEqual(['ok', 'data']);
  });

  it('combines two read tools in one script and returns the result', async () => {
    const f = setup();
    expect(f.tool.id).toBe('execute_typescript');
    expect(f.tool.description).toContain('declare function external_get_project');
    expect(f.tool.description).toContain('declare function external_list_branches');
    expect(f.tool.description).not.toMatch(/external_(?:publish|create_|update_|delete_)/);
    const out = await f.run(`
      const branches = await external_list_branches({ project: 'g/p' });
      console.log('branches', branches.data.length);
      const project = await external_get_project({ project: 'g/p' });
      return { project: project.data.path_with_namespace,
        branches: branches.data.map((b: { name: string }) => b.name) };
    `);
    expect(out).toMatchObject({
      success: true,
      result: { project: 'g/p', branches: ['main', 'feature'] },
      logs: ['branches 2'],
    });
    expect(f.calls.map((c) => c.operation).sort()).toEqual(['get_project', 'list_branches']);
    // Once before the script and once per call.
    expect(f.state.authorizations).toBe(3);
  });

  it('gives the script no filesystem, network, process, timer or module access', async () => {
    const f = setup();
    const out = await f.run(`
      const probes: Record<string, string> = {};
      for (const name of ['require', 'process', 'fetch', 'XMLHttpRequest', 'WebSocket',
        'setTimeout', 'setInterval', 'Deno', 'Bun', 'std', 'os', 'module', 'Buffer',
        '__hostCall', '__hostLog'])
        probes[name] = typeof (globalThis as Record<string, unknown>)[name];
      const errors: Record<string, string> = {};
      const attempt = async (label: string, work: () => unknown) => {
        try { await work(); errors[label] = 'allowed'; }
        catch (e) { errors[label] = (e as Error).name; }
      };
      await attempt('import fs', () => import('node:fs'));
      await attempt('import std', () => import('std'));
      await attempt('require fs', () => (globalThis as any).require('fs'));
      await attempt('process.env', () => (globalThis as any).process.env);
      await attempt('fetch', () => (globalThis as any).fetch('http://127.0.0.1/'));
      return { probes, errors };
    `);
    expect(out.success).toBe(true);
    const { probes, errors } = out.result as {
      probes: Record<string, string>;
      errors: Record<string, string>;
    };
    expect(Object.entries(probes).filter(([, type]) => type !== 'undefined')).toEqual([]);
    expect(Object.entries(errors).filter(([, name]) => name === 'allowed')).toEqual([]);
  });

  it('refuses write tools and reads outside the allow-list', async () => {
    const f = setup();
    // The read catalog holds no GitLab writes; publication is a coding tool.
    expect(Object.keys(f.reads)).toContain('get_project');
    expect(Object.keys(f.reads)).not.toContain('create_merge_request');
    expect(Object.keys(f.reads)).not.toContain('publish');
    for (const name of ['publish', 'create_merge_request', 'jira_get_issue', 'web_fetch']) {
      const out = await f.run(`return await external_${name}({});`);
      expect(out, name).toMatchObject({
        success: false,
        error: { name: 'ReferenceError', message: expect.stringContaining(`external_${name}`) },
      });
    }
    expect(f.calls).toEqual([]);
  });

  it('refuses a script when the tool is no longer assigned', async () => {
    const f = setup();
    f.state.assigned = false;
    await expect(f.run(`return await external_get_project({ project: 'g/p' });`)).rejects.toThrow(
      'service_binding_revoked',
    );
    expect(f.calls).toEqual([]);
  });

  it('refuses a read revoked while the script runs', async () => {
    const f = setup();
    const read = f.reads.get_project!;
    const execute = read.execute!;
    read.execute = async (args, context) => {
      const result = await execute(args, context);
      f.state.assigned = false;
      return result;
    };
    const out = await f.run(`
      const project = await external_get_project({ project: 'g/p' });
      try { await external_list_branches({ project: 'g/p' }); return 'second read allowed'; }
      catch (e) { return { project: project.ok, refused: (e as Error).message }; }
    `);
    expect(out).toMatchObject({
      success: true,
      result: { project: true, refused: 'service_binding_revoked' },
    });
    expect(f.calls.map((c) => c.operation)).toEqual(['get_project']);
  });

  it('caps the read calls of one script; the next script starts fresh', async () => {
    const f = setup();
    const many = `
      const out = await Promise.allSettled(
        Array.from({ length: 60 }, () => external_get_project({ project: 'g/p' })));
      const refused = out.filter((o) => o.status === 'rejected');
      return { refused: refused.length, why: String((refused[0] as any).reason.message) };`;
    expect(await f.run(many)).toMatchObject({
      success: true,
      result: { refused: 10, why: 'a script may make at most 50 read calls' },
    });
    expect(f.calls).toHaveLength(50);
    expect(await f.run(`return (await external_get_project({ project: 'g/p' })).ok;`)).toEqual(
      expect.objectContaining({ success: true, result: true }),
    );
  });

  it('refuses a result or log output beyond the bound without returning any of it', async () => {
    const f = setup();
    expect(await f.run(`return 'x'.repeat(40_000).length;`)).toMatchObject({ result: 40_000 });
    for (const script of [
      `return 'x'.repeat(60_000);`,
      `for (let i = 0; i < 100; i++) console.log('x'.repeat(1_000)); return 1;`,
      `throw new Error('x'.repeat(60_000));`,
    ]) {
      const out = await f.run(script);
      expect(out).toMatchObject({ success: false, error: { name: 'OutputLimitError' } });
      expect(JSON.stringify(out).length).toBeLessThan(500);
    }
  });

  it('stops runaway recursion with the stack limit', async () => {
    const f = setup();
    const out = await f.run(`const down = (n: number): number => down(n + 1) + 1; return down(0);`);
    expect(out).toMatchObject({
      success: false,
      error: { name: 'RangeError', message: 'Maximum call stack size exceeded' },
    });
  });

  it('enforces the memory limit', async () => {
    const f = setup();
    const fits = await f.run(`return new Uint8Array(32 * 1024 * 1024).length;`);
    expect(fits).toMatchObject({ success: true, result: 32 * 1024 * 1024 });
    const large = await f.run(`return new Uint8Array(80 * 1024 * 1024).length;`);
    expect(large).toMatchObject({
      success: false,
      error: { name: 'RangeError', message: 'Array buffer allocation failed' },
    });
    // Array buffers count against the limit as a whole, not only one by one.
    const buffers = await f.run(`
      const held: Uint8Array[] = [];
      try { for (;;) held.push(new Uint8Array(1024 * 1024)); }
      catch (e) { return { count: held.length, error: (e as Error).message }; }
    `);
    expect(buffers).toMatchObject({
      success: true,
      result: { error: 'Array buffer allocation failed' },
    });
    expect((buffers.result as { count: number }).count).toBeLessThanOrEqual(
      CODE_MODE_LIMITS.memoryLimitMb,
    );
    const growing = await f.run(`
      const rows: Array<{ i: number }> = [];
      for (;;) rows.push({ i: rows.length });
    `);
    expect(growing).toMatchObject({
      success: false,
      error: { message: 'Isolate was disposed during execution due to memory limit' },
    });
    // The isolate is fresh for each script.
    expect(await f.run(`return 1 + 1;`)).toMatchObject({ success: true, result: 2 });
  });

  it('stops a synchronous infinite loop at the timeout without holding the event loop', async () => {
    const f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 300 });
    // A host timer keeps firing while the script loops: the isolate runs on
    // its own thread, not on the agent's event loop.
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const out = await f.run(`while (true) {}`).finally(() => clearInterval(timer));
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(out).toMatchObject({
      success: false,
      error: { name: 'TimeoutError', message: 'Code Mode execution timed out after 300ms' },
    });
  });
});

describe('Code Mode remote transport', () => {
  const read = `return (await external_get_project({ project: 'g/p' })).data.id;`;

  it('refuses invalid arguments in the agent before any service call', async () => {
    const f = setup();
    const out = await f.run(`
      try { await external_get_project({ ref: 'main' }); return 'allowed'; }
      catch (e) { return (e as Error).message; }`);
    expect(out.success).toBe(true);
    expect(String(out.result)).toMatch(/project/);
    expect(f.calls).toEqual([]);
  });

  it('is unavailable without a reachable worker, and the reads still work directly', async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const f = setup(CODE_MODE_LIMITS, { url: `http://127.0.0.1:${port}` });
    expect(await f.run(read)).toMatchObject({
      success: false,
      error: {
        name: 'CodeModeUnavailable',
        message: expect.stringContaining('read tools directly'),
      },
    });
    expect(f.lines).toEqual(['code mode unavailable reason=unreachable']);
    const direct = (await f.reads.get_project!.execute!({ project: 'g/p' }, {} as never)) as {
      result: { ok: boolean };
    };
    expect(direct.result.ok).toBe(true);
  });

  it('gives up on a worker that does not answer the upgrade within the connect timeout', async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const port = (silent.address() as net.AddressInfo).port;
    try {
      const f = setup(CODE_MODE_LIMITS, { url: `http://127.0.0.1:${port}`, connectTimeoutMs: 200 });
      const started = Date.now();
      expect(await f.run(read)).toMatchObject({ error: { name: 'CodeModeUnavailable' } });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(f.lines).toEqual(['code mode unavailable reason=connect_timeout']);
    } finally {
      silent.close();
    }
  });

  it('is unavailable while every slot is in use, and the slot frees when a script ends', async () => {
    const full = await startCodeModeWorker({
      port: 0,
      host: '127.0.0.1',
      maxConcurrent: 1,
      log: () => {},
    });
    try {
      const f = setup(
        { ...CODE_MODE_LIMITS, timeoutMs: 1000 },
        { url: `http://127.0.0.1:${full.port}` },
      );
      const holding = f.run(`while (true) {}`);
      await until(() => full.active() === 1);
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'CodeModeUnavailable', message: expect.stringContaining('slot') },
      });
      expect(f.lines).toContain('code mode unavailable reason=busy');
      expect(await holding).toMatchObject({ error: { name: 'TimeoutError' } });
      await until(() => full.active() === 0);
      expect(await f.run(read)).toMatchObject({ success: true, result: 7 });
    } finally {
      await full.close(1000);
    }
  });

  it('cancels the script on abort and frees its slot', async () => {
    const f = setup();
    const controller = new AbortController();
    const running = f.run(`while (true) {}`, controller.signal);
    await until(() => worker.active() === 1);
    controller.abort();
    expect(await running).toMatchObject({ success: false, error: { name: 'AbortError' } });
    await until(() => worker.active() === 0, 2000);
  });

  it('refuses a disallowed tool from the worker without a dispatch', async () => {
    const fake = await fakeWorker((socket, { run }) => {
      socket.send(JSON.stringify({ type: 'call', id: `${run}:1`, tool: 'publish', args: {} }));
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data));
        if (frame.type === 'result')
          socket.send(JSON.stringify({ type: 'done', outcome: { success: true, result: frame } }));
      });
    });
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      const out = await f.run(read);
      expect(out.result).toMatchObject({
        ok: false,
        error: { name: 'NotAllowedError', message: 'Tool "publish" is not available in Code Mode' },
      });
      expect(f.calls).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it('logs only a fixed code for what the worker sends', async () => {
    const fake = await fakeWorker((socket) =>
      socket.send(JSON.stringify({ type: 'refused', reason: 'LEAK-MARKER-7f3a' })),
    );
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({ error: { name: 'CodeModeUnavailable' } });
      expect(f.lines).toEqual(['code mode worker refused reason=unspecified']);
    } finally {
      await fake.close();
    }
  });

  it('ends the script on a call whose tool is no tool ID', async () => {
    const fake = await fakeWorker((socket, { run }) =>
      socket.send(
        JSON.stringify({ type: 'call', id: `${run}:1`, tool: 'LEAK MARKER-7f3a', args: {} }),
      ),
    );
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({ error: { name: 'CodeModeProtocolError' } });
      expect(f.lines).toEqual(['code mode protocol violation reason=malformed_call']);
      expect(f.calls).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it.each([
    ['a forged call ID', () => [`${'0'.repeat(32)}:1`], 'foreign_call_id'],
    ['a malformed call ID', () => ['1'], 'foreign_call_id'],
    ['a skipped call ID', (run: string) => [`${run}:2`], 'unexpected_call_id'],
    ['a repeated call ID', (run: string) => [`${run}:1`, `${run}:1`], 'repeated_call_id'],
  ])('ends the script on %s', async (_name, ids, reason) => {
    const fake = await fakeWorker((socket, { run }) => {
      for (const id of ids(run))
        socket.send(
          JSON.stringify({ type: 'call', id, tool: 'get_project', args: { project: 'g/p' } }),
        );
    });
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'CodeModeProtocolError', message: expect.stringContaining(reason) },
      });
      expect(f.lines).toEqual([`code mode protocol violation reason=${reason}`]);
      // A forged first call never reaches a service.
      if (reason !== 'repeated_call_id') expect(f.calls).toEqual([]);
      await until(() =>
        fake.received.some((frame) => (frame as { reason?: string }).reason === reason),
      );
    } finally {
      await fake.close();
    }
  });

  it("ends a script that sends another run's call ID", async () => {
    const runs: Array<{ socket: WebSocket; run: string }> = [];
    const fake = await fakeWorker((socket, { run }) => {
      runs.push({ socket, run });
      if (runs.length < 2) return;
      // The second connection replays the first run's call.
      socket.send(
        JSON.stringify({
          type: 'call',
          id: `${runs[0]!.run}:1`,
          tool: 'get_project',
          args: { project: 'g/p' },
        }),
      );
    });
    try {
      const f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 500 }, { url: fake.url });
      const first = f.run(read);
      await until(() => runs.length === 1);
      expect(await f.run(read)).toMatchObject({
        error: {
          name: 'CodeModeProtocolError',
          message: expect.stringContaining('foreign_call_id'),
        },
      });
      expect(f.calls).toEqual([]);
      expect(await first).toMatchObject({ error: { name: 'TimeoutError' } });
    } finally {
      await fake.close();
    }
  });

  it('stops waiting at its own deadline and cancels a worker that never finishes', async () => {
    const fake = await fakeWorker(() => {});
    try {
      const f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 100 }, { url: fake.url });
      const started = Date.now();
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'TimeoutError', message: 'Code Mode execution timed out after 100ms' },
      });
      expect(Date.now() - started).toBeLessThan(5000);
      await until(() =>
        fake.received.some((frame) => (frame as { type: string }).type === 'cancel'),
      );
    } finally {
      await fake.close();
    }
  });

  it('fails a script whose worker disconnects', async () => {
    const fake = await fakeWorker((socket) => socket.terminate());
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'CodeModeUnavailable', message: expect.stringContaining('closed') },
      });
    } finally {
      await fake.close();
    }
  });

  it('bounds the frames it accepts from the worker', async () => {
    const fake = await fakeWorker((socket) =>
      socket.send(
        JSON.stringify({
          type: 'done',
          outcome: { success: true, result: 'x'.repeat(3 * 1024 * 1024) },
        }),
      ),
    );
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({ success: false });
    } finally {
      await fake.close();
    }
  });

  const nested = (depth: number) => '{"1":'.repeat(depth) + '1' + '}'.repeat(depth);
  it.each([
    [
      'a deeply nested done frame',
      () => `{"type":"done","outcome":{"success":true,"result":${nested(5000)}}}`,
    ],
    [
      'a deeply nested call',
      (run: string) =>
        `{"type":"call","id":"${run}:1","tool":"get_project","args":${nested(5000)}}`,
    ],
    ['a done frame nested past the bound', () => `{"type":"done","outcome":${nested(70)}}`],
  ])('survives %s from the worker and runs the next script', async (_name, raw) => {
    const fake = await fakeWorker((socket, { run }) => socket.send(raw(run)));
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'CodeModeProtocolError', message: expect.stringContaining('too_deep') },
      });
      expect(f.lines).toEqual(['code mode protocol violation reason=too_deep']);
      expect(f.calls).toEqual([]);
      await until(() =>
        fake.received.some((frame) => (frame as { reason?: string }).reason === 'too_deep'),
      );
    } finally {
      await fake.close();
    }
    // The agent process is intact: the next script runs on the real worker.
    expect(await setup().run(read)).toMatchObject({ success: true, result: 7 });
  });

  it('answers a call that arrives after the script timeout without a read', async () => {
    const fake = await fakeWorker((socket, { run }) => {
      // Within the agent's grace for `done`, but after the 200 ms timeout.
      setTimeout(
        () =>
          socket.send(
            JSON.stringify({
              type: 'call',
              id: `${run}:1`,
              tool: 'get_project',
              args: { project: 'g/p' },
            }),
          ),
        400,
      );
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data));
        if (frame.type === 'result')
          socket.send(JSON.stringify({ type: 'done', outcome: { success: true, result: frame } }));
      });
    });
    try {
      const f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 200 }, { url: fake.url });
      const out = await f.run(read);
      expect(out.result).toMatchObject({
        ok: false,
        error: { name: 'TimeoutError', message: expect.stringContaining('200ms timeout') },
      });
      expect(f.calls).toEqual([]);
      // Only the script's own start was authorized.
      expect(f.state.authorizations).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it.each(['done', 'abort', 'deadline'] as const)(
    'reads nothing for a call authorized only after the script %s',
    async (end) => {
      const controller = new AbortController();
      let f!: ReturnType<typeof setup>;
      let release = () => {};
      const fake = await fakeWorker((socket, { run }) => {
        f.state.hold = new Promise<void>((resolve) => (release = resolve));
        socket.send(
          JSON.stringify({
            type: 'call',
            id: `${run}:1`,
            tool: 'get_project',
            args: { project: 'g/p' },
          }),
        );
        if (end === 'done')
          socket.send(JSON.stringify({ type: 'done', outcome: { success: true, result: 1 } }));
      });
      try {
        f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 200 }, { url: fake.url });
        const running = f.run(read, controller.signal);
        await until(() => f.state.authorizations === 2);
        if (end === 'done') expect(await running).toMatchObject({ success: true, result: 1 });
        if (end === 'abort') {
          controller.abort();
          expect(await running).toMatchObject({ error: { name: 'AbortError' } });
        }
        if (end === 'deadline') await new Promise((resolve) => setTimeout(resolve, 300));
        release();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(f.calls).toEqual([]);
        if (end === 'deadline')
          expect(await running).toMatchObject({ error: { name: 'TimeoutError' } });
      } finally {
        release();
        await fake.close();
      }
    },
  );

  it('fails at once when aborted between the open and the start', async () => {
    const fake = await fakeWorker(() => {});
    const controller = new AbortController();
    const emit = WebSocket.prototype.emit;
    // Abort right after the transport's open handler, before the run continues.
    WebSocket.prototype.emit = function (
      this: WebSocket,
      event: string | symbol,
      ...args: unknown[]
    ) {
      const result = emit.call(this, event, ...args);
      // Only the agent's client socket has a URL; the fake's server socket opens too.
      if (event === 'open' && this.url) controller.abort();
      return result;
    };
    try {
      const f = setup({ ...CODE_MODE_LIMITS, timeoutMs: 300 }, { url: fake.url });
      const started = Date.now();
      expect(await f.run(read, controller.signal)).toMatchObject({
        success: false,
        error: { name: 'AbortError' },
      });
      expect(Date.now() - started).toBeLessThan(1000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.received).toEqual([]);
    } finally {
      WebSocket.prototype.emit = emit;
      await fake.close();
    }
  });

  it('refuses a done outcome beyond the output bound even when the worker sends it', async () => {
    const fake = await fakeWorker((socket) =>
      socket.send(
        JSON.stringify({ type: 'done', outcome: { success: true, result: 'x'.repeat(60_000) } }),
      ),
    );
    try {
      const f = setup(CODE_MODE_LIMITS, { url: fake.url });
      expect(await f.run(read)).toMatchObject({
        success: false,
        error: { name: 'OutputLimitError' },
      });
    } finally {
      await fake.close();
    }
  });
});

it('measures callback overhead and the concurrency cap without credentials', async () => {
  const { probeCodeMode } = await import('../../src/bootstrap/code-mode-probe.js');
  const small = await startCodeModeWorker({
    port: 0,
    host: '127.0.0.1',
    maxConcurrent: 2,
    log: () => {},
  });
  try {
    const report = await probeCodeMode({
      url: `http://127.0.0.1:${small.port}`,
      callbacks: 20,
      holdMb: 8,
      holdMs: 300,
      expectCapacity: 2,
    });
    expect(report.pass).toBe(report.overhead.pass);
    expect(report.overhead).toMatchObject({ callbacks: 20, targetP95Ms: 25 });
    expect(report.overhead.p95Ms).toBeGreaterThanOrEqual(0);
    expect(report.concurrency).toMatchObject({
      pass: true,
      capacity: 2,
      expectedCapacity: 2,
      saturated: true,
      held: 2,
      extraRefused: true,
      extraRefusal: 'code mode unavailable reason=busy',
    });
    expect(report.concurrency.peakRssMiB).toBeGreaterThan(0);
    expect(report.log).toEqual(['code mode unavailable reason=busy']);
  } finally {
    await small.close(1000);
  }
});

it('lets the probe hold up to the isolate memory limit per script', async () => {
  const { probeOptions } = await import('../../src/bootstrap/code-mode-probe.js');
  const env = { CODE_MODE_URL: 'http://code-mode:9885' };
  expect(probeOptions(['--hold-mb', String(CODE_MODE_LIMITS.memoryLimitMb)], env)).toMatchObject({
    url: 'http://code-mode:9885',
    holdMb: CODE_MODE_LIMITS.memoryLimitMb,
  });
  expect(probeOptions([], env).holdMb).toBe(48);
  expect(() =>
    probeOptions(['--hold-mb', String(CODE_MODE_LIMITS.memoryLimitMb + 1)], env),
  ).toThrow('usage');
  expect(() => probeOptions([], {})).toThrow('CODE_MODE_URL required');
});

it('fails the concurrency check when the worker advertises another capacity', async () => {
  const { probeCodeMode } = await import('../../src/bootstrap/code-mode-probe.js');
  const small = await startCodeModeWorker({
    port: 0,
    host: '127.0.0.1',
    maxConcurrent: 2,
    log: () => {},
  });
  try {
    const report = await probeCodeMode({
      url: `http://127.0.0.1:${small.port}`,
      callbacks: 5,
      holdMb: 8,
      holdMs: 300,
      expectCapacity: 8,
    });
    expect(report.pass).toBe(false);
    expect(report.concurrency).toMatchObject({
      pass: false,
      capacity: 2,
      expectedCapacity: 8,
      extraRefused: true,
    });
  } finally {
    await small.close(1000);
  }
});

it('counts only a busy refusal of the extra script, not a dropped connection', async () => {
  const { probeCodeMode } = await import('../../src/bootstrap/code-mode-probe.js');
  // A stand-in worker with one slot that drops the extra connection instead
  // of answering 503, and whose health reads sometimes time out.
  let active = 0;
  let healthReads = 0;
  const server = http.createServer((request, response) => {
    if (++healthReads % 3 === 0) return; // never answered: the probe's read times out
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', active, capacity: 1, rssBytes: 1 }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    if (active > 0) return socket.destroy();
    active = 1;
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as { type: string; program?: string };
        if (frame.type !== 'start') return;
        const holding = frame.program!.includes('Uint8Array');
        setTimeout(
          () => {
            ws.send(
              JSON.stringify({
                type: 'done',
                outcome: { success: true, result: holding ? 8 * 1024 * 1024 : [0, 0, 0] },
              }),
            );
            ws.close();
            active = 0;
          },
          holding ? 1500 : 0,
        );
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const report = await probeCodeMode({
      url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
      callbacks: 3,
      holdMb: 8,
      holdMs: 300,
      expectCapacity: 1,
    });
    expect(report.concurrency).toMatchObject({
      pass: false,
      capacity: 1,
      saturated: true,
      held: 1,
      extraRefused: false,
      extraRefusal: 'code mode unavailable reason=unreachable',
    });
  } finally {
    server.closeAllConnections();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('records a hashed receipt for each successful script, never its program or result', () => {
  const call = (id: string, toolName = 'execute_typescript') => ({
    payload: { toolName, toolCallId: id, args: { code: 'return SECRET_PROGRAM;' } },
  });
  const result = (
    id: string,
    value: unknown,
    isError = false,
    toolName = 'execute_typescript',
  ) => ({
    payload: { toolName, toolCallId: id, result: value, isError },
  });
  const steps = [
    {
      toolCalls: [call('a'), call('b'), call('c'), call('d', 'get_project')],
      toolResults: [
        result('a', { success: true, result: 'SECRET_RESULT' }),
        result('b', { success: false, error: { message: 'x' } }),
        result('c', { success: true }, true),
        result('d', { success: true }, false, 'get_project'),
      ],
    },
    { toolCalls: [call('e')], toolResults: [] },
  ] as unknown as Parameters<typeof codeModeReceipts>[0];
  const receipts = codeModeReceipts(steps);
  expect(receipts).toEqual([{ id: createHash('sha256').update('a').digest('hex'), reads: [] }]);
  expect(JSON.stringify(receipts)).not.toMatch(/SECRET/);
});

it('records the tool IDs of the reads a script completed in its receipt, never their data', async () => {
  const f = setup();
  f.reads.list_branches!.execute = async () => {
    throw new Error('service_binding_revoked');
  };
  const execute = (code: string, toolCallId: string) =>
    f.tool.execute!({ code }, { agent: { toolCallId } } as never) as unknown as Promise<Outcome>;
  // A completed read is recorded; a read that fails or is never made is not.
  expect(
    await execute(
      `const p = await external_get_project({ project: 'SECRET/p' });
      const failed = await Promise.allSettled([external_list_branches({ project: 'g/p' })]);
      return [p.data.path_with_namespace, failed[0].status];`,
      'call-reads',
    ),
  ).toMatchObject({ success: true, result: ['g/p', 'rejected'] });
  expect(await execute(`return 'KAN-1';`, 'call-none')).toMatchObject({ success: true });
  const step = (id: string) => ({
    toolCalls: [{ payload: { toolName: 'execute_typescript', toolCallId: id, args: {} } }],
    toolResults: [
      {
        payload: {
          toolName: 'execute_typescript',
          toolCallId: id,
          result: { success: true },
          isError: false,
        },
      },
    ],
  });
  const receipts = codeModeReceipts([
    step('call-reads'),
    step('call-none'),
  ] as unknown as Parameters<typeof codeModeReceipts>[0]);
  expect(receipts).toEqual([
    { id: createHash('sha256').update('call-reads').digest('hex'), reads: ['get_project'] },
    { id: createHash('sha256').update('call-none').digest('hex'), reads: [] },
  ]);
  expect(JSON.stringify(receipts)).not.toMatch(/SECRET|g\/p/);
});
