import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installShutdown } from '../src/daemon.js';
import { commandIdentity } from '../src/identity.js';
import { SANDBOX_PROTOCOL } from '../src/protocol.js';
import { KEEP_ALIVE_TIMEOUT_MS } from '../src/server.js';
import { SettingsError, loadSettings } from '../src/settings.js';
import packageJson from '../package.json' with { type: 'json' };
import { TOKEN, call, cleanupHarnesses, finalLine, harness, ndjsonLines, run } from './helpers.js';

afterEach(cleanupHarnesses);

function rawRequest(
  port: number,
  options: http.RequestOptions,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

describe('settings', () => {
  it('requires a token of at least 32 characters and reads both proxy spellings', () => {
    expect(() => loadSettings({ SANDBOX_TOKEN: 'short' })).toThrow(SettingsError);
    const settings = loadSettings({
      SANDBOX_TOKEN: TOKEN,
      SANDBOX_REVISION: 'abc',
      https_proxy: 'http://proxy.example.com:3128',
      HTTP_PROXY: 'http://proxy.example.com:3128',
      no_proxy: '.svc,localhost',
    });
    expect(settings).toMatchObject({
      workspace: '/workspace',
      port: 8080,
      revision: 'abc',
      proxy: {
        http: 'http://proxy.example.com:3128',
        https: 'http://proxy.example.com:3128',
        no: '.svc,localhost',
      },
    });
    expect(() => loadSettings({ SANDBOX_TOKEN: TOKEN, SANDBOX_PORT: '80a' })).toThrow(
      SettingsError,
    );
  });

  // Running commands as uid 1000 needs root; the image contract test (B1-3) proves the switch.
  it('drops commands to uid/gid 1000 only when the daemon runs as root', () => {
    expect(commandIdentity(0)).toEqual({ uid: 1000, gid: 1000 });
    expect(commandIdentity(1000)).toBeNull();
    expect(commandIdentity(4242)).toBeNull();
  });
});

describe('server', () => {
  it('authenticates every endpoint, health included', async () => {
    const daemon = await harness().start();
    for (const route of ['/v1/health', '/v1/workspace', '/v1/nothing']) {
      expect((await call(daemon, 'GET', route, { token: null })).status).toBe(401);
      expect((await call(daemon, 'GET', route, { token: `${TOKEN}x` })).status).toBe(401);
    }
    const refused = await call(daemon, 'GET', '/v1/health', { token: 'x' });
    expect(refused.body).toEqual({
      error: { code: 'unauthorized', message: 'missing or wrong bearer token' },
    });
    expect((await call(daemon, 'GET', '/v1/nothing')).status).toBe(404);
    expect((await call(daemon, 'POST', '/v1/health')).status).toBe(405);
  });

  it('reports protocol, version and revision', async () => {
    const daemon = await harness().start();
    const reply = await call(daemon, 'GET', '/v1/health');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      protocol: SANDBOX_PROTOCOL,
      version: packageJson.version,
      revision: 'rev-test',
    });
  });

  it('ignores sidecar headers', async () => {
    const daemon = await harness().start();
    const reply = await rawRequest(daemon.port, {
      path: '/v1/health',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-envoy-peer-metadata': 'ChgKDkFQUF9DT05UQUlORVJTEgYaBHRydWU=',
        'x-envoy-peer-metadata-id': 'sidecar~10.0.0.1~agent.ns~ns.svc.cluster.local',
        'x-envoy-attempt-count': '1',
      },
    });
    expect(reply.status).toBe(200);
  });

  it('keeps idle connections 310 s, above the headers timeout of Envoy reuse', async () => {
    const daemon = await harness().start();
    expect(KEEP_ALIVE_TIMEOUT_MS).toBe(310_000);
    expect(daemon.server.keepAliveTimeout).toBe(310_000);
    expect(daemon.server.headersTimeout).toBeGreaterThan(310_000);
    expect(daemon.server.requestTimeout).toBe(0);
  });

  it('survives connections that reset, also in the middle of a request', async () => {
    const daemon = await harness().start();
    for (const prefix of ['', 'PUT /v1/checkouts/a/tree HTTP/1.1\r\nHost: x\r\n']) {
      await new Promise<void>((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port: daemon.port }, () => {
          if (prefix !== '') socket.write(prefix);
          socket.resetAndDestroy();
        });
        socket.on('close', () => resolve());
        socket.on('error', () => undefined);
      });
    }
    // An upload whose connection resets after part of its body.
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: daemon.port }, () => {
        socket.write(
          `PUT /v1/checkouts/a/tree HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\n` +
            'Content-Type: application/x-support-agent-tree-v2\r\nContent-Length: 100000\r\n\r\n{"vers',
          () => setTimeout(() => socket.resetAndDestroy(), 100),
        );
      });
      socket.on('close', () => resolve());
      socket.on('error', () => undefined);
    });
    expect((await call(daemon, 'GET', '/v1/health')).status).toBe(200);
  });

  it('streams NDJSON keep-alives while a long call works, then one final line', async () => {
    const daemon = await harness().start();
    const reply = await call(daemon, 'POST', '/v1/screenshot', {
      json: { url: 'http://localhost:3000/' },
    });
    expect(reply.status).toBe(200);
    const lines = ndjsonLines(reply);
    // The fake browser takes 300 ms; the interval is 50 ms in tests (15 s in production).
    expect(lines.filter((line) => JSON.stringify(line) === '{}').length).toBeGreaterThanOrEqual(3);
    expect(finalLine(reply)).toEqual({
      result: {
        pngB64: Buffer.from('png of http://localhost:3000/').toString('base64'),
        consoleErrors: [],
        name: expect.stringMatching(/^screenshot-\d{8}T\d{6}Z-[0-9a-f]{8}\.png$/),
      },
    });
    const refused = await call(daemon, 'POST', '/v1/screenshot', { json: { url: 'file:///etc' } });
    expect(refused.status).toBe(400);
  });

  it('answers whether a local port accepts connections', async () => {
    const daemon = await harness().start();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    expect((await call(daemon, 'GET', `/v1/ports/${port}`)).body).toEqual({ open: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect((await call(daemon, 'GET', `/v1/ports/${port}`)).body).toEqual({ open: false });
    expect((await call(daemon, 'GET', '/v1/ports/70000')).status).toBe(400);
  });
});

describe('start and stop', () => {
  it('listens only after dockerd answers', async () => {
    const h = harness('slow');
    const daemon = await h.start();
    const events = h.lines.map((line) => line.event);
    expect(events.indexOf('dockerd-ready')).toBeGreaterThan(-1);
    expect(events.indexOf('dockerd-ready')).toBeLessThan(events.indexOf('listening'));
    expect(fs.existsSync(path.join(h.record, 'ready-1'))).toBe(true);
    expect((await call(daemon, 'GET', '/v1/health')).status).toBe(200);
  });

  it('never listens when dockerd does not become ready', async () => {
    const h = harness('never-ready');
    await expect(
      h.start({
        docker: {
          binary: path.join(h.root, 'dockerd'),
          ipBinary: path.join(h.root, 'ip'),
          socketPath: path.join(h.root, 'docker.sock'),
          readyTimeoutMs: 500,
          stopTimeoutMs: 500,
        },
      }),
    ).rejects.toThrow(/not ready within 500 ms/);
    expect(h.lines.map((line) => line.event)).not.toContain('listening');
  });

  it('SIGTERM stops commands, then dockerd, then writes the clean-stop marker', async () => {
    const h = harness();
    const daemon = await h.start();
    const marker = path.join(h.workspace, '.sandbox', 'clean-stop');
    expect(fs.existsSync(marker)).toBe(false);
    const started = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'echo $$ > pid; exec sleep 30' },
    });
    const id = (started.body as { id: string }).id;
    const pidFile = path.join(h.workspace, 'pid');
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));

    const signals = new (await import('node:events')).EventEmitter();
    const exited = new Promise<number>((resolve) =>
      installShutdown(daemon, signals, resolve, () => undefined),
    );
    signals.emit('SIGTERM');
    expect(await exited).toBe(0);

    expect(() => process.kill(pid, 0)).toThrow();
    expect(fs.readFileSync(path.join(h.record, 'stopped-1'), 'utf8')).toBe('SIGTERM');
    expect(fs.existsSync(marker)).toBe(true);
    const events = h.lines.map((line) => line.event);
    expect(events.indexOf(`process-ended`)).toBeLessThan(events.indexOf('dockerd-stopped'));
    expect(h.lines.find((line) => line.event === 'process-ended')).toMatchObject({ id });

    // The next start removes the marker and knows the previous stop was clean.
    await h.start();
    expect(fs.existsSync(marker)).toBe(false);
    expect(
      h.lines.filter((line) => line.event === 'workspace-prepared').map((l) => l.previousStop),
    ).toEqual(['new', 'clean']);
  });

  it('prepares the workspace: .tmp emptied on every start, .home and .git-deps kept', async () => {
    const h = harness();
    const first = await h.start();
    fs.writeFileSync(path.join(h.workspace, '.tmp', 'left-over'), 'x');
    fs.writeFileSync(path.join(h.workspace, '.home', '.bashrc'), '# kept');
    expect(fs.readFileSync(path.join(h.workspace, '.git-deps', 'gitconfig'), 'utf8')).not.toMatch(
      /\[url/,
    );
    await first.shutdown();
    await h.start();
    expect(fs.readdirSync(path.join(h.workspace, '.tmp'))).toEqual([]);
    expect(fs.existsSync(path.join(h.workspace, '.home', '.bashrc'))).toBe(true);
    const previous = h.lines.filter((line) => line.event === 'workspace-prepared');
    expect(previous.map((line) => line.previousStop)).toEqual(['new', 'clean']);
  });

  // The pod template may mount the claim's `.tmp` at `/tmp`; deleting and
  // re-creating `.tmp` would leave that mount on a deleted directory.
  it('empties .tmp in place: same directory, links inside removed but not followed', async () => {
    const h = harness();
    const first = await h.start();
    const tmp = path.join(h.workspace, '.tmp');
    const outside = path.join(path.dirname(h.workspace), 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    fs.mkdirSync(path.join(tmp, 'nested', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'nested', 'deeper', 'file'), 'x');
    fs.symlinkSync(outside, path.join(tmp, 'link'));
    await first.shutdown();
    const inode = fs.lstatSync(tmp).ino;
    // A second view of the directory that, like a mount, outlives a rename
    // of the path: an open descriptor and a process sitting in it.
    const fd = fs.openSync(tmp, 'r');
    const resident = spawn('sh', ['-c', 'read _ && echo resident > probe'], {
      cwd: tmp,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    try {
      await h.start();
      expect(fs.lstatSync(tmp).ino).toBe(inode);
      expect(fs.fstatSync(fd).nlink).toBeGreaterThan(0);
      expect(fs.readdirSync(tmp)).toEqual([]);
      expect(fs.readFileSync(path.join(outside, 'kept'), 'utf8')).toBe('x');
      resident.stdin.end('\n');
      expect(await once(resident, 'exit')).toEqual([0, null]);
      expect(fs.readFileSync(path.join(tmp, 'probe'), 'utf8')).toBe('resident\n');
    } finally {
      fs.closeSync(fd);
      resident.kill();
    }
  });

  it('gives an emptied .tmp mode 0755 back, so commands can write to it again', async () => {
    const h = harness();
    const first = await h.start();
    const tmp = path.join(h.workspace, '.tmp');
    fs.writeFileSync(path.join(tmp, 'old'), 'x');
    // The command account owns .tmp and may lock it.
    expect((await run(first, { command: `chmod 0555 "$TMPDIR"` })).status).toMatchObject({
      exitCode: 0,
    });
    try {
      await first.shutdown();
      const inode = fs.lstatSync(tmp).ino;
      const second = await h.start();
      expect(fs.lstatSync(tmp).ino).toBe(inode);
      expect(fs.lstatSync(tmp).mode & 0o7777).toBe(0o755);
      expect(fs.readdirSync(tmp)).toEqual([]);
      const done = await run(second, { command: 'mktemp' });
      expect(done.status).toMatchObject({ exitCode: 0 });
      expect(done.output.trim().startsWith(`${tmp}/`)).toBe(true);
    } finally {
      // A regression must fail only this test, not the teardown's removal too.
      fs.chmodSync(tmp, fs.lstatSync(tmp).mode | 0o200);
    }
  });

  it('empties entries whose names are not valid UTF-8', async () => {
    const h = harness();
    const first = await h.start();
    const tmp = path.join(h.workspace, '.tmp');
    const staging = path.join(h.workspace, '.sandbox', 'staging');
    const raw = Buffer.from([0xff]);
    for (const dir of [tmp, staging]) {
      fs.writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), raw]), 'x');
      fs.mkdirSync(Buffer.concat([Buffer.from(`${dir}/d`), raw]));
      expect(fs.readdirSync(dir, { encoding: 'buffer' })).toHaveLength(2);
    }
    await first.shutdown();
    await h.start();
    expect(fs.readdirSync(tmp, { encoding: 'buffer' })).toEqual([]);
    expect(fs.readdirSync(staging, { encoding: 'buffer' })).toEqual([]);
  });

  it('replaces a non-directory .tmp without following it', async () => {
    const h = harness();
    const first = await h.start();
    const tmp = path.join(h.workspace, '.tmp');
    const outside = path.join(path.dirname(h.workspace), 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    await first.shutdown();
    fs.rmSync(tmp, { recursive: true });
    fs.symlinkSync(outside, tmp);
    const second = await h.start();
    expect(fs.lstatSync(tmp).isDirectory()).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(['kept']);
    await second.shutdown();
    fs.rmSync(tmp, { recursive: true });
    fs.writeFileSync(tmp, 'a file');
    await h.start();
    expect(fs.lstatSync(tmp).isDirectory()).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('records an unclean stop when the marker is missing', async () => {
    const h = harness();
    await h.start();
    // No shutdown: the process "died". The next start sees no marker.
    await h.start();
    expect(h.lines.filter((line) => line.event === 'workspace-prepared').at(-1)).toMatchObject({
      previousStop: 'unclean',
    });
  });

  it('runs commands through bash -c and reports their exit', async () => {
    const daemon = await harness().start();
    const done = await run(daemon, { command: 'echo out; echo err >&2; exit 3' });
    expect(done.output).toContain('out\n');
    expect(done.output).toContain('err\n');
    expect(done.status).toMatchObject({
      running: false,
      exitCode: 3,
      signal: null,
      timedOut: false,
    });
  });
});
