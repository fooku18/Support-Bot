/**
 * The agent's daemon client against the real daemon (`apps/sandbox`, with
 * its test harness's fake dockerd) and, for the protocol's edge cases, a raw
 * stub server: tree upload, start-then-poll with offsets, `noProxy`, ports,
 * NDJSON keep-alives and final lines, and the idle bound on every call.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTreeManifest, manifestDigest } from '../../../../tree-transfer/src/transfer.js';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses, harness, TOKEN } from '../../../../sandbox/test/helpers.js';
import { DaemonClient, DaemonError } from '../../../src/infrastructure/sandbox/daemon-client.js';

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function daemon(settings: Parameters<ReturnType<typeof harness>['start']>[0] = {}) {
  const started = await harness().start(settings);
  return new DaemonClient(`http://127.0.0.1:${started.port}/`, TOKEN, { pollMs: 50 });
}

function tree(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-client-tree-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

async function stub(handler: http.RequestListener) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

describe('against the daemon', () => {
  it('authenticates every call and names the refusal', async () => {
    const client = await daemon();
    expect((await client.health()).protocol).toBe(1);
    const wrong = new DaemonClient(client.endpoint, 'x'.repeat(40));
    const error = await wrong.health().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).status).toBe(401);
  });

  it('uploads a tree, reports its digest and an edited file as changed', async () => {
    const client = await daemon();
    const dir = tree({ 'README.md': 'check\n', 'src/index.js': 'console.log(1);\n' });
    const result = await client.uploadTree('demo', dir);
    expect(result).toMatchObject({ files: 2, removed: 0 });
    expect(result.digest).toBe(manifestDigest(buildTreeManifest(dir, SANDBOX_TREE_POLICY)));
    const edit = await client.exec({
      command: 'printf "edited\\n" >> README.md',
      cwd: 'demo',
      timeoutMs: 10_000,
    });
    expect(edit.exitCode).toBe(0);
    const changes = await client.changes('demo');
    expect(changes.complete).toBe(true);
    expect(changes.files.map((f) => f.path)).toEqual(['README.md']);
    const report = await client.workspace();
    expect(report.checkouts.demo?.digest).not.toBe(result.digest);
  });

  it('reads the changes of a walk slower than its idle bound, kept alive by NDJSON lines', async () => {
    const started = await harness().start(); // keep-alive lines every 50 ms
    const client = new DaemonClient(`http://127.0.0.1:${started.port}/`, TOKEN, {
      pollMs: 50,
      idleMs: 300,
    });
    await client.uploadTree('demo', tree({ 'README.md': 'check\n' }));
    const edit = await client.exec({
      command: 'printf "edited\\n" >> README.md',
      cwd: 'demo',
      timeoutMs: 10_000,
    });
    expect(edit.exitCode).toBe(0);
    // The walk and the content read each wait 700 ms on the edited file: no byte of a
    // plain JSON answer would come within the 300 ms idle bound.
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target, ...rest) => {
      if (String(target).endsWith(`${path.sep}demo${path.sep}README.md`)) {
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    const changes = await client.changes('demo');
    expect(changes.complete).toBe(true);
    expect(changes.files).toEqual([
      {
        kind: 'file',
        path: 'README.md',
        mode: '100644',
        contentB64: Buffer.from('check\nedited\n').toString('base64'),
      },
    ]);
  });

  it('runs a command to its end, reading the output with offsets past one poll', async () => {
    const client = await daemon();
    const result = await client.exec({
      command: 'head -c 600000 /dev/zero | tr "\\0" a; echo; exit 3',
      timeoutMs: 20_000,
    });
    expect(result.exitCode).toBe(3);
    expect(result.output).toBe(`${'a'.repeat(600_000)}\n`);
    expect(result.outputTruncated).toBe(false);
  });

  it('removes the proxy variables for a noProxy command only', async () => {
    const client = await daemon({
      settings: { proxy: { http: null, https: 'http://proxy.example.com:3128', no: null } },
    });
    const show = 'echo "[$HTTPS_PROXY][$https_proxy][$NODE_USE_ENV_PROXY]"';
    const proxied = await client.exec({ command: show, timeoutMs: 5000 });
    expect(proxied.output.trim()).toBe(
      '[http://proxy.example.com:3128][http://proxy.example.com:3128][1]',
    );
    const direct = await client.exec({ command: show, timeoutMs: 5000, noProxy: true });
    expect(direct.output.trim()).toBe('[][][]');
  });

  it('stops the command when the caller aborts', async () => {
    const client = await daemon();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('interrupted')), 300);
    const id = await new Promise<string>((resolve, reject) => {
      const original = client.startProcess.bind(client);
      client.startProcess = async (request, signal) => {
        const started = await original(request, signal);
        resolve(started);
        return started;
      };
      client.exec({ command: 'sleep 30', timeoutMs: 60_000 }, controller.signal).catch(reject);
    });
    for (let i = 0; i < 100; i++) {
      if (!(await client.processStatus(id)).running) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect((await client.processStatus(id)).running).toBe(false);
  });

  it('waits for a port, and gives up on a closed one', async () => {
    const client = await daemon();
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const id = await client.startProcess({
      command: `node -e 'require("node:http").createServer((q,s)=>s.end("ok")).listen(${port}, "127.0.0.1", () => console.log("listening"))'`,
    });
    try {
      expect(await client.waitForPort(port, 10_000)).toBe(true);
      expect((await client.processStatus(id)).output).toContain('listening');
    } finally {
      const stopped = await client.stopProcess(id);
      expect(stopped.running).toBe(false);
    }
    expect(await client.waitForPort(1, 200)).toBe(false);
  });

  it('takes a screenshot over NDJSON past keep-alive lines', async () => {
    const client = await daemon();
    const shot = await client.screenshot({ url: 'http://127.0.0.1:1/' });
    expect(Buffer.from(shot.pngB64, 'base64').toString()).toBe('png of http://127.0.0.1:1/');
  });
});

describe('protocol edges', () => {
  it('ends a request that stays silent past the idle bound', async () => {
    const url = await stub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.flushHeaders();
    });
    const client = new DaemonClient(url, 'token', { idleMs: 200 });
    await expect(client.screenshot({ url: 'http://127.0.0.1/' })).rejects.toThrow(
      /unreachable: no data for 200 ms/,
    );
  });

  it('keeps an NDJSON call alive through keep-alives and reports a final error line', async () => {
    const url = await stub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        if (n < 8) return void res.write('{}\n');
        clearInterval(timer);
        res.end('{"error":{"code":"browser-failed","message":"no page"}}\n');
      }, 50);
    });
    const client = new DaemonClient(url, 'token', { idleMs: 200 });
    const error = await client.screenshot({ url: 'http://127.0.0.1/' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).code).toBe('browser-failed');
  });

  it('decodes a multibyte path split across two chunks exactly (B1-R4-01)', async () => {
    const line = Buffer.from(
      `${JSON.stringify({ result: { files: [], deleted: ['café.txt'], complete: true, omitted: [], reason: null } })}\n`,
    );
    // Split inside the two bytes of "é".
    const cut = line.indexOf(Buffer.from('é')) + 1;
    const url = await stub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(line.subarray(0, cut));
      setTimeout(() => res.end(line.subarray(cut)), 50);
    });
    const client = new DaemonClient(url, 'token', { idleMs: 1000 });
    const changes = await client.changes('repo');
    expect(changes.deleted).toEqual(['café.txt']);
    expect(changes.complete).toBe(true);
  });

  it('refuses a stream that ends without a final line', async () => {
    const url = await stub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{}\n');
    });
    await expect(new DaemonClient(url, 'token').screenshot({ url: 'http://x/' })).rejects.toThrow(
      'without a result',
    );
  });

  it('keeps only the last 4 MiB of a long command’s output, still advancing the offset', async () => {
    const MiB = 1024 ** 2;
    // The 4 MiB window starts inside the two-byte "é" that ends the first piece.
    const pieces = ['a'.repeat(2 * MiB - 1) + 'é', 'b'.repeat(2 * MiB), 'c'.repeat(2 * MiB - 1)];
    const offsets: number[] = [];
    let polls = 0;
    let nextOffset = 0;
    const url = await stub((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST') return void res.end('{"id":"p1"}');
      offsets.push(Number(new URL(req.url ?? '', 'http://x').searchParams.get('offset')));
      const output = pieces[polls] ?? '';
      polls += 1;
      nextOffset += Buffer.byteLength(output);
      res.end(
        JSON.stringify({
          id: 'p1',
          running: polls <= pieces.length,
          exitCode: polls <= pieces.length ? null : 0,
          signal: null,
          timedOut: false,
          output,
          nextOffset,
          outputTruncated: false,
        }),
      );
    });
    const result = await new DaemonClient(url, 'token', { pollMs: 5 }).exec({
      command: 'noisy',
      timeoutMs: 60_000,
    });
    expect(offsets).toEqual([0, 2 * MiB + 1, 4 * MiB + 1, 6 * MiB]);
    expect(result.exitCode).toBe(0);
    expect(result.outputTruncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBe(4 * MiB - 1);
    expect(result.output === pieces[1]! + pieces[2]!).toBe(true);
  });

  it('names the error code of a plain JSON refusal', async () => {
    const url = await stub((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"invalid-env","message":"env name not allowed: SANDBOX_X"}}');
    });
    const error = await new DaemonClient(url, 'token')
      .startProcess({ command: 'true' })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 400, code: 'invalid-env' });
  });
});
