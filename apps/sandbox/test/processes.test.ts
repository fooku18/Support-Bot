import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DockerResetStatus, ProcessStatus } from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  eventually,
  harness,
  run,
  waitProcess,
  type Harness,
} from './helpers.js';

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

async function fileText(file: string): Promise<string> {
  await eventually(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\n'));
  return fs.readFileSync(file, 'utf8');
}

const stubbornChild = (file: string) =>
  `(trap '' TERM; echo $BASHPID > ${file}; sleep 30) & until [ -s ${file} ]; do sleep 0.01; done; exit 0`;

/** Starts a leader that leaves a TERM-ignoring child behind and exits 0; waits for that exit. */
async function leaveChild(h: Harness, daemon: Parameters<typeof call>[0]) {
  const started = await call(daemon, 'POST', '/v1/processes', {
    json: { command: stubbornChild('child') },
  });
  const id = (started.body as { id: string }).id;
  const child = Number(await fileText(path.join(h.workspace, 'child')));
  const leader = h.lines.find((line) => line.event === 'process-started' && line.id === id)
    ?.pid as number;
  await eventually(() => !alive(leader));
  // Longer than the output drain after an exit: only the group keeps the command running.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(alive(child)).toBe(true);
  expect(((await call(daemon, 'GET', `/v1/processes/${id}`)).body as ProcessStatus).running).toBe(
    true,
  );
  return { id, child };
}

describe('processes', () => {
  it('start, poll with offsets, and report the exit', async () => {
    const daemon = await harness().start();
    const started = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'echo first; sleep 0.3; echo second >&2; exit 7' },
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

  it('end the group a leader leaves behind when it exits, by the deadline', async () => {
    const h = harness();
    const daemon = await h.start();
    const done = await run(daemon, {
      command: 'sleep 30 & echo $! > child; echo leader done',
      timeoutMs: 5_000,
    });
    // The leader's exit ends the command: its leftover got TERM and is gone.
    expect(done.status).toMatchObject({
      running: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
    });
    expect(done.output).toBe('leader done\n');
    expect(alive(Number(fs.readFileSync(path.join(h.workspace, 'child'), 'utf8')))).toBe(false);
    expect(h.lines.find((line) => line.event === 'process-ended')).toMatchObject({
      exitCode: 0,
      leftovers: true,
    });

    // One that ignores TERM gets KILL after the grace period (300 ms in tests).
    const stubborn = await run(daemon, {
      command: stubbornChild('stubborn'),
      timeoutMs: 5_000,
    });
    expect(stubborn.status).toMatchObject({ running: false, exitCode: 0, timedOut: false });
    expect(alive(Number(fs.readFileSync(path.join(h.workspace, 'stubborn'), 'utf8')))).toBe(false);

    // A command without leftovers ends as before.
    expect(h.lines.filter((line) => line.event === 'process-ended')).toHaveLength(2);
    await run(daemon, { command: 'true' });
    expect(h.lines.filter((line) => line.event === 'process-ended').at(-1)).toMatchObject({
      leftovers: false,
    });
  });

  it('a Docker reset after a leader exit leaves no member of its group alive', async () => {
    const h = harness();
    // A long grace: the reset comes while the leftover still ignores its TERM.
    const daemon = await h.start({ killGraceMs: 3_000 });
    const { id, child } = await leaveChild(h, daemon);
    expect((await call(daemon, 'POST', '/v1/docker/reset')).status).toBe(200);
    await eventually(async () => {
      const status = (await call(daemon, 'GET', '/v1/docker/reset')).body as DockerResetStatus;
      return !status.running;
    }, 15_000);
    expect(alive(child)).toBe(false);
    expect((await call(daemon, 'GET', `/v1/processes/${id}`)).body).toMatchObject({
      running: false,
      exitCode: 0,
    });
    const events = h.events();
    expect(events.indexOf('process-ended')).toBeLessThan(events.indexOf('docker-reset-requested'));
  });

  it('the shutdown after a leader exit leaves no member of its group alive', async () => {
    const h = harness();
    const daemon = await h.start({ killGraceMs: 3_000 });
    const { child } = await leaveChild(h, daemon);
    await daemon.shutdown();
    expect(alive(child)).toBe(false);
  });

  it('stop a process group on DELETE', async () => {
    const h = harness();
    const daemon = await h.start();
    const started = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'sleep 30 & echo $! > child; wait' },
    });
    const id = (started.body as { id: string }).id;
    const child = Number(await fileText(path.join(h.workspace, 'child')));
    const stopped = await call(daemon, 'DELETE', `/v1/processes/${id}`);
    expect(stopped.body).toMatchObject({ running: false, signal: 'SIGTERM', timedOut: false });
    for (let i = 0; i < 50 && alive(child); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive(child)).toBe(false);
  });

  it('stop every running process group on DELETE /v1/processes and count them', async () => {
    const h = harness();
    const daemon = await h.start();
    const done = (await run(daemon, { command: 'true' })).status;
    expect(done.running).toBe(false);
    const ids: string[] = [];
    for (const name of ['one', 'two']) {
      const started = await call(daemon, 'POST', '/v1/processes', {
        json: { command: `sleep 30 & echo $! > ${name}; wait` },
      });
      ids.push((started.body as { id: string }).id);
    }
    const children = await Promise.all(
      ['one', 'two'].map(async (name) => Number(await fileText(path.join(h.workspace, name)))),
    );
    const stopped = await call(daemon, 'DELETE', '/v1/processes');
    expect(stopped).toMatchObject({ status: 200, body: { stopped: 2 } });
    for (const id of ids) {
      const status = (await call(daemon, 'GET', `/v1/processes/${id}`)).body as ProcessStatus;
      expect(status).toMatchObject({ running: false, signal: 'SIGTERM' });
    }
    await eventually(() => children.every((child) => !alive(child)));
    // Nothing runs any more: a second call stops nothing, and new commands still start.
    expect((await call(daemon, 'DELETE', '/v1/processes')).body).toEqual({ stopped: 0 });
    expect((await run(daemon, { command: 'echo again' })).output).toBe('again\n');
  });

  it('run with the fixed environment: proxy in both spellings, never the token', async () => {
    const h = harness();
    const daemon = await h.start({ settings: { proxy: PROXY, goPrivate: '*.example.test' } });
    const { output } = await run(daemon, { command: 'env', env: { EXTRA: 'value' } });
    const env = envOf(output);
    expect(env.SANDBOX_TOKEN).toBeUndefined();
    expect(output).not.toContain('token-in-the-daemon-environment');
    expect(env).toMatchObject({
      GOPRIVATE: '*.example.test',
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

  it('pass request variables named like object properties, __proto__ too', async () => {
    const daemon = await harness().start();
    const env = { ['__proto__']: 'proto-value', constructor: 'ctor-value' };
    expect(Object.hasOwn(env, '__proto__')).toBe(true);
    const { output } = await run(daemon, { command: 'env', env });
    const seen = envOf(output);
    expect(Object.hasOwn(seen, '__proto__') && seen.__proto__).toBe('proto-value');
    expect(Object.hasOwn(seen, 'constructor') && seen.constructor).toBe('ctor-value');
  });

  it('leave the proxy out for one command with noProxy', async () => {
    const daemon = await harness().start({
      settings: { proxy: PROXY, goPrivate: '*.example.test' },
    });
    const direct = envOf((await run(daemon, { command: 'env', noProxy: true })).output);
    expect(direct.GOPRIVATE).toBe('*.example.test');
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

  it('omits GOPRIVATE when neither deployment nor request sets it', async () => {
    const daemon = await harness().start();
    expect(envOf((await run(daemon, { command: 'env' })).output)).not.toHaveProperty('GOPRIVATE');
  });

  it.each([
    [undefined, 'shared.test,request.test'],
    ['deployment.test,shared.test', 'deployment.test,shared.test,request.test'],
  ])('merges request patterns with deployment GOPRIVATE %s', async (goPrivate, expected) => {
    const daemon = await harness().start({ settings: { goPrivate } });
    const { output } = await run(daemon, {
      command: 'env',
      env: { GOPRIVATE: 'shared.test,request.test,shared.test' },
    });
    expect(envOf(output).GOPRIVATE).toBe(expected);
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
