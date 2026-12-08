/**
 * The agent's daemon client against the real daemon (`apps/sandbox`, with
 * its test harness's fake dockerd) and, for the protocol's edge cases, a raw
 * stub server: tree upload, start-then-poll with offsets, `noProxy`, ports,
 * NDJSON keep-alives and final lines, and the idle bound on every call.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTreeManifest, manifestDigest } from '../../../../tree-transfer/src/transfer.js';
import {
  SANDBOX_PROTOCOL,
  SANDBOX_FILE_MAX_BYTES,
  SANDBOX_GIT_BUNDLE_MAX_BYTES,
  SANDBOX_TREE_POLICY,
} from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses, harness, TOKEN } from '../../../../sandbox/test/helpers.js';
import {
  DaemonClient,
  DaemonError,
  daemonRefused,
} from '../../../src/infrastructure/sandbox/daemon-client.js';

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
    const { version } = JSON.parse(
      fs.readFileSync(new URL('../../../../sandbox/package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(await client.health()).toEqual({
      protocol: SANDBOX_PROTOCOL,
      version,
      revision: 'rev-test',
    });
    const wrong = new DaemonClient(client.endpoint, 'x'.repeat(40));
    for (const call of [() => wrong.health(), () => wrong.workspace()]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DaemonError);
      expect((error as DaemonError).status).toBe(401);
    }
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

  it('takes a screenshot over NDJSON past keep-alive lines and fetches its media copy', async () => {
    const client = await daemon();
    const shot = await client.screenshot({ url: 'http://127.0.0.1:1/' });
    expect(Buffer.from(shot.pngB64, 'base64').toString()).toBe('png of http://127.0.0.1:1/');
    expect(await client.media(shot.name)).toEqual({
      content: Buffer.from('png of http://127.0.0.1:1/'),
      contentType: 'image/png',
    });
  });

  it('records a video into the media directory and names a refused one by its code', async () => {
    const client = await daemon();
    const video = await client.video({ url: 'http://127.0.0.1:1/', seconds: 3 });
    expect(video).toMatchObject({
      name: expect.stringMatching(/^video-.*\.mp4$/),
      durationMs: 3000,
    });
    expect((await client.media(video.name)).contentType).toBe('video/mp4');
    const huge = await client.video({ url: 'http://127.0.0.1:1/huge', seconds: 1 }).catch((e) => e);
    expect(huge).toMatchObject({ status: 200, code: 'too-large' });
    const invalid = await client.video({ url: 'http://127.0.0.1:1/', seconds: 99 }).catch((e) => e);
    expect(invalid).toMatchObject({ status: 400, code: 'invalid-video' });
    const missing = await client.media('video-20260101T000000Z-00000000.mp4').catch((e) => e);
    expect(missing).toMatchObject({ status: 404, code: 'no-such-media' });
  });
});

describe('git dependencies through the client', () => {
  /** A bundle of a one-commit repository. */
  function bundle(): string {
    const repo = tree({ 'README.md': 'the api\n' });
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env });
    git('init', '--quiet', '--initial-branch=main');
    git('add', 'README.md');
    git('commit', '--quiet', '-m', 'initial');
    const file = path.join(tree({}), 'api.bundle');
    git('bundle', 'create', file, '--all');
    return file;
  }

  it('provides a bundle under its host and nested path, and names a refused path', async () => {
    const client = await daemon();
    const result = await client.provideGitDependency(
      'gitlab.example.com',
      'group/sub/api',
      bundle(),
    );
    expect(result.repository).toMatch(/\/\.git-deps\/gitlab\.example\.com\/group\/sub\/api\.git$/);
    expect(result.urls).toEqual([
      'git@gitlab.example.com:group/sub/api.git',
      'ssh://git@gitlab.example.com/group/sub/api.git',
      'https://gitlab.example.com/group/sub/api.git',
    ]);
    // `..` is refused before URL resolution could collapse it; `%2e%2e` by the daemon.
    for (const project of ['group/../x', 'group//x', 'group/%2e%2e/x']) {
      const refused = await Promise.resolve()
        .then(() => client.provideGitDependency('gitlab.example.com', project, bundle()))
        .catch((e: unknown) => e);
      expect(refused, project).toBeInstanceOf(DaemonError);
      expect((refused as DaemonError).status, project).toBe(400);
    }
  });

  it('refuses a bundle above the bound before sending it', async () => {
    const client = await daemon();
    const file = path.join(tree({}), 'big.bundle');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, SANDBOX_GIT_BUNDLE_MAX_BYTES + 1);
    const error = await Promise.resolve()
      .then(() => client.provideGitDependency('gitlab.example.com', 'group/api', file))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).code).toBe('too-large');
  });
});

describe('the file API through the client', () => {
  async function checkout() {
    const client = await daemon();
    await client.uploadTree('demo', tree({ 'README.md': 'hello\n', 'src/a.ts': 'const a = 1;\n' }));
    return client;
  }

  it('writes, reads binary-safe, states, lists, moves, copies and removes', async () => {
    const client = await checkout();
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i));
    const written = await client.writeFile('demo/bin/data.bin', bytes);
    expect(written).toMatchObject({ type: 'file', size: 256, mode: 0o644 });
    const read = await client.readFile('demo/bin/data.bin');
    expect(read).toEqual({ content: bytes, mtimeMs: written.mtimeMs });
    expect(await client.stat('demo/bin/data.bin')).toEqual(written);
    // An edit: read, change, write back with the mtime it was read at.
    const edited = await client.writeFile('demo/README.md', 'hello, world\n', {
      expectedMtimeMs: (await client.readFile('demo/README.md')).mtimeMs,
    });
    expect(edited.size).toBe(13);
    expect(
      await client.writeFile('demo/README.md', 'x', { expectedMtimeMs: 1 }).catch((e) => e),
    ).toMatchObject({ status: 409, code: 'stale' });
    await client.writeFile('demo/log.txt', 'a', { append: true });
    await client.writeFile('demo/log.txt', 'b', { append: true });
    expect((await client.readFile('demo/log.txt')).content.toString()).toBe('ab');

    expect((await client.listFiles('')).map((entry) => entry.path)).toEqual(['demo']);
    expect(
      (await client.listFiles('demo', { depth: 2, skip: ['bin'] })).map((entry) => entry.path),
    ).toEqual(['README.md', 'log.txt', 'src', 'src/a.ts']);
    await client.mkdir({ path: 'demo/docs/api' });
    await client.move({ from: 'demo/log.txt', to: 'demo/docs/log.txt' });
    await client.copy({ from: 'demo/src', to: 'demo/src2', recursive: true });
    expect((await client.readFile('demo/src2/a.ts')).content.toString()).toBe('const a = 1;\n');
    await client.remove({ path: 'demo/src2', directory: true, recursive: true });
    await client.remove({ path: 'demo/docs/log.txt', directory: false });
    expect(await client.stat('demo/src2').catch((e) => e)).toMatchObject({
      status: 404,
      code: 'no-such-path',
    });
    const found = await client.grep({ pattern: 'const (\\w+)', path: 'demo' });
    expect(found).toEqual({
      files: [{ path: 'src/a.ts', matches: [{ line: 1, column: 0, text: 'const a = 1;' }] }],
      incomplete: null,
      scanned: 3,
    });
  });

  it('maps refusals to the protocol codes, NDJSON ones too, and bounds a write before sending', async () => {
    const client = await checkout();
    const codes = async (call: Promise<unknown>) =>
      call.then(
        () => null,
        (error: DaemonError) => [error.status, error.code],
      );
    expect(await codes(client.readFile('demo/../x'))).toEqual([400, 'invalid-path']);
    expect(await codes(client.readFile('.sandbox/checkouts/demo'))).toEqual([403, 'refused']);
    expect(await codes(client.readFile('demo/.git/config'))).toEqual([403, 'refused']);
    expect(await codes(client.readFile('demo/src'))).toEqual([409, 'is-a-directory']);
    expect(await codes(client.listFiles('demo/README.md'))).toEqual([409, 'not-a-directory']);
    expect(await codes(client.writeFile('demo/README.md', 'x', { overwrite: false }))).toEqual([
      409,
      'exists',
    ]);
    expect(await codes(client.remove({ path: 'demo/src', directory: true }))).toEqual([
      200,
      'not-empty',
    ]);
    expect(await codes(client.copy({ from: 'demo/nope', to: 'demo/x' }))).toEqual([
      200,
      'no-such-path',
    ]);
    expect(await codes(client.grep({ pattern: '(', path: 'demo' }))).toEqual([
      400,
      'invalid-pattern',
    ]);
    const request = vi.spyOn(http, 'request');
    expect(
      await codes(client.writeFile('demo/big.bin', Buffer.alloc(SANDBOX_FILE_MAX_BYTES + 1))),
    ).toEqual([413, 'too-large']);
    expect(request).not.toHaveBeenCalled();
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
      `${JSON.stringify({ result: { files: [], deleted: ['café.txt'], complete: true, omitted: [], reason: null, digest: 'a'.repeat(64) } })}\n`,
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

  it('tells the daemon’s own refusal from a transport, gateway or protocol failure', async () => {
    const answers: Record<string, (res: http.ServerResponse) => void> = {
      'an NDJSON stream that ends without a final line': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{}\n{}\n');
      },
      'a final line cut short (no newline)': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{}\n{"result":{"ok":true,"reason":null}}');
      },
      'a malformed final line': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{}\n{"result":{"ok":tr\n');
      },
      'a malformed line before the final one': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('[]\n{"result":{"ok":true,"reason":null}}\n');
      },
      'two final lines': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(
          '{"result":{"ok":false,"reason":"store-suspect"}}\n{"result":{"ok":true,"reason":null}}\n',
        );
      },
      'an error line without the protocol’s code': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{"error":"docker-unavailable"}\n');
      },
      'a result of the wrong shape': (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{"result":{"ok":"yes"}}\n');
      },
      'a gateway’s 502 without the daemon’s body': (res) => {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('upstream connect error or disconnect/reset before headers');
      },
      'a gateway’s 504 with an HTML page': (res) => {
        res.writeHead(504, { 'content-type': 'text/html' });
        res.end('<html><body>Gateway Timeout</body></html>');
      },
      'a 503 whose JSON is not the protocol’s error body': (res) => {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"message":"no healthy upstream"}');
      },
    };
    for (const [what, answer] of Object.entries(answers)) {
      const url = await stub((_req, res) => answer(res));
      const error = await new DaemonClient(url, 'token').dockerCheck().catch((e: unknown) => e);
      expect(error, what).toBeInstanceOf(DaemonError);
      expect((error as DaemonError).kind, what).toBe('protocol');
      expect((error as DaemonError).code, what).toBeNull();
      expect(daemonRefused(error), what).toBe(false);
    }
    // The daemon's own answers: a JSON error body before the stream, or the final line.
    const refusals: Array<[number, string, string]> = [
      [503, 'application/json', '{"error":{"code":"docker-reset","message":"a reset runs"}}'],
      [
        200,
        'application/x-ndjson',
        '{}\n{"error":{"code":"docker-unavailable","message":"down"}}\n',
      ],
    ];
    for (const [status, type, body] of refusals) {
      const url = await stub((_req, res) => {
        res.writeHead(status, { 'content-type': type });
        res.end(body);
      });
      const error = await new DaemonClient(url, 'token').dockerCheck().catch((e: unknown) => e);
      expect(error, body).toMatchObject({ kind: 'refusal', status });
      expect(daemonRefused(error, 'docker-reset', 'docker-unavailable'), body).toBe(true);
      expect(daemonRefused(error, 'stopping'), body).toBe(false);
    }
    // No answer at all.
    const closed = await stub((req) => req.socket.destroy());
    expect(
      await new DaemonClient(closed, 'token').dockerCheck().catch((e: unknown) => e),
    ).toMatchObject({ kind: 'unreachable', status: 0 });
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
