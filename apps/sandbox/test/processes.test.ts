import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessStatus } from '../src/protocol.js';
import { call, cleanupHarnesses, harness, run, waitProcess } from './helpers.js';

const PROXY = {
  http: 'http://proxy.example.com:3128',
  https: 'http://proxy.example.com:3128',
  no: '.svc,.cluster.local,localhost,127.0.0.1',
};

beforeEach(() => {
  // The daemon's own token must never reach a command, even if it were still in its environment.
  process.env.SANDBOX_TOKEN = 'token-in-the-daemon-environment-0123456789';
});
afterEach(async () => {
  delete process.env.SANDBOX_TOKEN;
  await cleanupHarnesses();
});

function envOf(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

function alive(pid: number): boolean {
  try {
    // A killed process may linger as a zombie until it is reaped.
    return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2]?.startsWith('Z');
  } catch {
    return false;
  }
}

describe('processes', () => {
  it('start, poll with offsets, and report the exit', async () => {
    const daemon = await harness().start();
    const started = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'echo first; sleep 0.3; echo second; exit 7' },
    });
    expect(started.status).toBe(200);
    const id = (started.body as { id: string }).id;
    const early = (await call(daemon, 'GET', `/v1/processes/${id}`)).body as ProcessStatus;
    expect(early.running).toBe(true);
    expect(early.exitCode).toBeNull();
    const done = await waitProcess(daemon, id);
    expect(done.output).toBe('first\nsecond\n');
    expect(done.status).toMatchObject({
      running: false,
      exitCode: 7,
      signal: null,
      timedOut: false,
    });
    const tail = (await call(daemon, 'GET', `/v1/processes/${id}?offset=6`)).body as ProcessStatus;
    expect(tail).toMatchObject({ output: 'second\n', nextOffset: 13, outputTruncated: false });
    expect((await call(daemon, 'GET', '/v1/processes/p-unknown')).status).toBe(404);
    expect((await call(daemon, 'GET', `/v1/processes/${id}?offset=-1`)).status).toBe(400);
  });

  it('kill the whole process group on timeout, grandchildren included', async () => {
    const h = harness();
    const daemon = await h.start();
    const done = await run(daemon, {
      command: "trap '' TERM; (trap '' TERM; sleep 30) & echo $! > grandchild; sleep 30",
      timeoutMs: 300,
    });
    expect(done.status).toMatchObject({ running: false, timedOut: true, exitCode: null });
    const grandchild = Number(fs.readFileSync(path.join(h.workspace, 'grandchild'), 'utf8'));
    // TERM is ignored by both; KILL follows after the grace period (300 ms in tests).
    for (let i = 0; i < 50 && alive(grandchild); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive(grandchild)).toBe(false);
  });

  it('stop a process group on DELETE', async () => {
    const h = harness();
    const daemon = await h.start();
    const started = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'sleep 30 & echo $! > child; wait' },
    });
    const id = (started.body as { id: string }).id;
    const childFile = path.join(h.workspace, 'child');
    for (let i = 0; i < 100 && !fs.existsSync(childFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stopped = await call(daemon, 'DELETE', `/v1/processes/${id}`);
    expect(stopped.body).toMatchObject({ running: false, signal: 'SIGTERM', timedOut: false });
    const child = Number(fs.readFileSync(childFile, 'utf8'));
    for (let i = 0; i < 50 && alive(child); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive(child)).toBe(false);
  });

  it('run with the fixed environment: proxy in both spellings, never the token', async () => {
    const h = harness();
    const daemon = await h.start({ settings: { proxy: PROXY } });
    const { output } = await run(daemon, { command: 'env', env: { EXTRA: 'value' } });
    const env = envOf(output);
    expect(env.SANDBOX_TOKEN).toBeUndefined();
    expect(output).not.toContain('token-in-the-daemon-environment');
    expect(env).toMatchObject({
      HTTP_PROXY: PROXY.http,
      http_proxy: PROXY.http,
      HTTPS_PROXY: PROXY.https,
      https_proxy: PROXY.https,
      NO_PROXY: PROXY.no,
      no_proxy: PROXY.no,
      NODE_USE_ENV_PROXY: '1',
      HOME: path.join(h.workspace, '.home'),
      TMPDIR: path.join(h.workspace, '.tmp'),
      LANG: 'C.UTF-8',
      GIT_CONFIG_GLOBAL: path.join(h.workspace, '.git-deps', 'gitconfig'),
      DOCKER_CONFIG: path.join(h.workspace, '.home', '.docker'),
      EXTRA: 'value',
    });
  });

  it('leave the proxy out for one command with noProxy', async () => {
    const daemon = await harness().start({ settings: { proxy: PROXY } });
    const direct = envOf((await run(daemon, { command: 'env', noProxy: true })).output);
    for (const name of [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'NO_PROXY',
      'no_proxy',
      'NODE_USE_ENV_PROXY',
    ]) {
      expect(direct[name], name).toBeUndefined();
    }
    const next = envOf((await run(daemon, { command: 'env' })).output);
    expect(next.HTTPS_PROXY).toBe(PROXY.https);
  });

  it('never get a terminal', async () => {
    const daemon = await harness().start();
    const { output } = await run(daemon, {
      command: 'for fd in 0 1 2; do if [ -t $fd ]; then echo "tty $fd"; fi; done; tty; true',
    });
    expect(output).not.toMatch(/tty \d/);
    expect(output).toContain('not a tty');
  });

  it('refuse invalid requests', async () => {
    const h = harness();
    const daemon = await h.start();
    const refusals: Array<[unknown, string]> = [
      [{ command: '' }, 'invalid-command'],
      [{ command: 'true', timeoutMs: -1 }, 'invalid-timeout'],
      [{ command: 'true', env: { SANDBOX_TOKEN: 'x' } }, 'invalid-env'],
      [{ command: 'true', env: { PATH: '/tmp' } }, 'invalid-env'],
      [{ command: 'true', env: { https_proxy: 'http://elsewhere' } }, 'invalid-env'],
      [{ command: 'true', env: { 'BAD-NAME': 'x' } }, 'invalid-env'],
      [{ command: 'true', cwd: '/etc' }, 'invalid-cwd'],
      [{ command: 'true', cwd: '../..' }, 'invalid-cwd'],
      [{ command: 'true', cwd: 'missing' }, 'invalid-cwd'],
      [{ command: 'true', noProxy: 'yes' }, 'invalid-request'],
    ];
    for (const [body, code] of refusals) {
      const reply = await call(daemon, 'POST', '/v1/processes', { json: body });
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect((reply.body as { error: { code: string } }).error.code).toBe(code);
    }
    fs.symlinkSync('/etc', path.join(h.workspace, 'etc-link'));
    const linked = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'true', cwd: 'etc-link' },
    });
    expect(linked.status).toBe(400);
    fs.mkdirSync(path.join(h.workspace, 'sub'));
    const { output } = await run(daemon, { command: 'pwd', cwd: 'sub' });
    expect(output.trim()).toBe(fs.realpathSync(path.join(h.workspace, 'sub')));
  });

  it('bound the retained output and never split a character', async () => {
    const daemon = await harness().start();
    // 5 MiB of output: more than the 4 MiB retained window.
    const done = await run(daemon, {
      command: "head -c 5242880 /dev/zero | tr '\\0' 'x'; printf 'é%.0s' $(seq 1 200000)",
    });
    const id = done.status.id as string;
    const fromStart = (await call(daemon, 'GET', `/v1/processes/${id}?offset=0`)).body;
    // 5 MiB of x and 200,000 two-byte characters; the poll starts at the window and reads 256 KiB.
    const total = 5 * 1024 * 1024 + 400_000;
    expect(fromStart).toMatchObject({
      outputTruncated: true,
      nextOffset: total - 4 * 1024 * 1024 + 256 * 1024,
    });
    expect(done.output.endsWith('é'.repeat(1000))).toBe(true);
    expect(done.output).not.toContain('�');
  });
});
