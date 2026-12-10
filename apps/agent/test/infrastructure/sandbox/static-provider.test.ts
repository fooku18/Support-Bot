/**
 * The `static` provider's lifecycle against the real daemon in process (its
 * fake dockerd and Docker CLI): suspend stops every process and every
 * workload container, replaces the sentinel and keeps the volume, so the next acquire
 * resumes with the checkout as it was; close and the live runner's reset
 * also remove those containers, unused volumes and networks, every
 * checkout, every provided git dependency with its URL rewrites, the media
 * and the stored Compose overrides.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SENTINEL_CONTAINER } from '../../../../sandbox/src/protocol.js';
import {
  call,
  cleanupHarnesses,
  harness,
  SENTINEL_ID,
  TOKEN,
} from '../../../../sandbox/test/helpers.js';
import { runSandboxReset } from '../../../src/bootstrap/sandbox-reset.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';
import type { SandboxProvider } from '../../../src/infrastructure/sandbox/provider.js';
import { StaticSandboxProvider } from '../../../src/infrastructure/sandbox/static-provider.js';

const WS1 = 'a'.repeat(64);
const WS2 = 'b'.repeat(64);

const dirs: string[] = [];
afterEach(async () => {
  await cleanupHarnesses();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fixture(seed?: (h: ReturnType<typeof harness>) => void) {
  const h = harness();
  seed?.(h);
  const daemon = await h.start();
  const url = `http://127.0.0.1:${daemon.port}/`;
  const logs: string[] = [];
  const provider = new StaticSandboxProvider({
    url,
    token: TOKEN,
    readyTimeoutSeconds: 30,
    log: { info: (m) => logs.push(m), warn: () => {}, error: () => {} },
    pollMs: 20,
  });
  const client = new DaemonClient(url, TOKEN, { pollMs: 20 });
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'static-tree-'));
  dirs.push(tree);
  fs.writeFileSync(path.join(tree, 'README.md'), 'readme\n');
  const uploaded = await client.uploadTree('group__app', tree);
  // A background process and a Compose-like container next to the sentinel.
  const processId = await client.startProcess({ command: 'sleep 30' });
  expect(h.cli('pull', 'app:1').code).toBe(0);
  expect(h.cli('run', '--detach', '--name', 'app', 'app:1').code).toBe(0);
  const containers = () =>
    Object.fromEntries(h.engine().containers.map((c) => [c.name ?? c.id, c.running]));
  return { h, daemon, provider, client, logs, processId, uploaded, containers };
}

describe('static provider lifecycle', () => {
  it('keeps the provider contract: one daemon, the same token, suspend, resume and close', async () => {
    const { provider } = await fixture();
    await provider.reconcile();
    const first = await provider.acquire(WS1);
    expect(await new DaemonClient(first.endpoint, first.token).health()).toMatchObject({
      protocol: 5,
    });
    expect(first).toMatchObject({ resumed: false, adopted: false, podName: null, claimUid: null });
    await provider.suspend(WS1);
    const second = await provider.acquire(WS1);
    expect(second.token).toBe(first.token);
    await provider.close(WS1);
    await provider.sweep();
  });

  it('suspend stops every process and container but the sentinel and keeps the volume', async () => {
    const f = await fixture();
    await f.provider.acquire(WS1);
    expect(f.containers()).toEqual({ [SENTINEL_CONTAINER]: true, app: true });
    await f.provider.suspend(WS1);
    expect((await f.client.processStatus(f.processId)).running).toBe(false);
    expect(f.containers()).toEqual({ [SENTINEL_CONTAINER]: true, app: false });
    // The checkout is untouched: the next acquire's digest compare skips the upload.
    const report = await f.client.workspace();
    expect(report.checkouts).toEqual({ group__app: { digest: f.uploaded.digest } });
    expect(f.logs.at(-1)).toBe(
      `static sandbox suspended workspace=${WS1.slice(0, 16)} processes=1 containers=1`,
    );
    // Its holder resumes once; a workspace that never held the sandbox does not.
    expect((await f.provider.acquire(WS1)).resumed).toBe(true);
    expect((await f.provider.acquire(WS1)).resumed).toBe(false);
    expect((await f.provider.acquire(WS2)).resumed).toBe(false);
    // A second suspend with nothing running stops nothing.
    await f.provider.suspend(WS2);
    expect(f.logs.at(-1)).toBe(
      `static sandbox suspended workspace=${WS2.slice(0, 16)} processes=0 containers=0`,
    );
    expect((await f.provider.acquire(WS1)).resumed).toBe(true);
  });

  it('cleans up workloads with the sentinel name and only restores the shipped image', async () => {
    const workload = 'a1'.repeat(32);
    const image = `sha256:${'b2'.repeat(32)}`;
    const f = await fixture((h) => {
      h.damage((engine) => {
        engine.images.push({
          id: image,
          tags: ['support-agent/sentinel:1'],
          labels: { 'support-agent/sentinel': '1' },
        });
        engine.containers.push({
          id: workload,
          name: SENTINEL_CONTAINER,
          image,
          restart: 'unless-stopped',
          running: true,
          userStopped: false,
        });
      });
    });
    const original = f.h.engine().containers.find((c) => c.image === SENTINEL_ID)!.id;
    expect(f.h.engine().containers.find((c) => c.id === workload)?.running).toBe(true);
    await f.provider.suspend(WS1);
    expect(f.h.engine().containers.find((c) => c.id === workload)).toMatchObject({
      name: SENTINEL_CONTAINER,
      running: false,
    });
    expect(f.h.engine().containers.some((c) => c.id === original)).toBe(false);
    expect(f.h.engine().containers.filter((c) => c.running)).toEqual([
      expect.objectContaining({ image: SENTINEL_ID }),
    ]);
    await f.provider.reset();
    expect(f.h.engine().containers).toEqual([
      expect.objectContaining({ name: SENTINEL_CONTAINER, image: SENTINEL_ID, running: true }),
    ]);
  });

  it('reset (and close) empties the sandbox: processes, containers, volumes, networks, checkouts', async () => {
    const f = await fixture();
    await f.provider.acquire(WS1);
    await f.provider.suspend(WS1);
    expect(await f.provider.reset()).toEqual({
      processes: 0,
      containers: 1,
      checkouts: 1,
      gitDependencies: 0,
      media: 0,
      composeOverrides: 0,
    });
    expect(f.containers()).toEqual({ [SENTINEL_CONTAINER]: true });
    expect((await f.client.workspace()).checkouts).toEqual({});
    expect(fs.existsSync(path.join(f.h.workspace, 'group__app'))).toBe(false);
    expect(fs.readFileSync(path.join(f.h.record, 'prunes.log'), 'utf8')).toBe(
      'volume prune --all --force\nnetwork prune --force\n',
    );
    // After a reset nothing resumes: the next step uploads from the mirror.
    expect((await f.provider.acquire(WS1)).resumed).toBe(false);
    await f.client.startProcess({ command: 'sleep 30' });
    await f.provider.close(WS1);
    expect(f.logs.at(-1)).toBe(
      `static sandbox closed workspace=${WS1.slice(0, 16)} processes=1 containers=0 checkouts=0 gitDependencies=0 media=0 composeOverrides=0`,
    );
    // Images stay as a cache.
    expect(f.h.engine().images.some((image) => image.tags.includes('app:1'))).toBe(true);
  });

  it('uses the daemon Docker configuration and socket for every lifecycle command', async () => {
    const f = await fixture();
    const config = await f.client.exec({
      command: `printf '%s' '{"currentContext":"task-selected"}' > "$DOCKER_CONFIG/config.json"`,
      timeoutMs: 5_000,
    });
    expect(config.exitCode).toBe(0);
    expect(
      (await call(f.daemon, 'POST', '/v1/docker/cleanup/reset', { token: 'wrong' })).status,
    ).toBe(401);
    await f.provider.suspend(WS1);
    expect((await f.provider.reset()).containers).toBe(1);
    const cliCalls = fs
      .readFileSync(path.join(f.h.record, 'cli-args.log'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { args: string[]; socketPath: string; dockerConfig: string },
      );
    // The cleanup's own listings (`ps --quiet`), its stop/rm/prunes, and the
    // sentinel's creates (`--read-only`): the sentinel's repair may list too,
    // but never with `--quiet`.
    const lifecycleCalls = cliCalls.filter(
      ({ args }) =>
        (args[0] === 'ps' && args.includes('--quiet')) ||
        ['stop', 'rm', 'volume', 'network'].includes(args[0] ?? '') ||
        (args[0] === 'create' && args.includes('--read-only')),
    );
    expect(lifecycleCalls.map(({ args }) => args[0])).toEqual([
      // The daemon's start creates the sentinel.
      'create',
      // Suspend: list running, stop them all, list all, remove the old
      // sentinel by ID, verify nothing runs, create a fresh sentinel.
      'ps',
      'stop',
      'ps',
      'rm',
      'ps',
      'create',
      // Reset: list all, remove them all, prune, verify none is left, a fresh sentinel.
      'ps',
      'rm',
      'volume',
      'network',
      'ps',
      'create',
    ]);
    for (const invocation of lifecycleCalls) {
      expect(invocation).toMatchObject({
        socketPath: path.join(f.h.root, 'docker.sock'),
        dockerConfig: path.join(f.h.workspace, '.sandbox', 'docker-cli'),
      });
    }
  });

  it('propagates a cleanup failure without reporting a suspend', async () => {
    const f = await fixture();
    const binary = path.join(f.h.root, 'real-docker');
    fs.renameSync(binary, `${binary}.disabled`);
    try {
      await expect(f.provider.suspend(WS1)).rejects.toMatchObject({
        code: 'docker-cleanup',
        message: expect.stringContaining('docker ps failed'),
      });
      expect(f.containers()).toEqual({ [SENTINEL_CONTAINER]: true, app: true });
      expect(f.logs).toEqual([]);
    } finally {
      fs.renameSync(`${binary}.disabled`, binary);
    }
  });

  it("reset removes the provided git dependencies and the media: the next scenario can't clone an earlier one's dependency", async () => {
    const f = await fixture();
    // A one-commit repository as a git bundle, provided as an earlier scenario would.
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'static-dep-'));
    dirs.push(source);
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: source,
        env: {
          PATH: process.env.PATH ?? '',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
    git('init', '--quiet', '--initial-branch=main');
    fs.writeFileSync(path.join(source, 'README.md'), 'the dependency\n');
    git('add', 'README.md');
    git('commit', '--quiet', '-m', 'initial');
    const bundle = path.join(source, 'dep.bundle');
    git('bundle', 'create', bundle, '--all');
    await f.client.provideGitDependency('git.example.org', 'group/dep', bundle);
    const shot = await f.client.screenshot({ url: 'http://localhost:3000/' });
    // Only local clones are allowed: an unrewritten URL fails at once, never reaching a network.
    const clone = (dir: string) =>
      f.client.exec({
        command: `git clone --quiet https://git.example.org/group/dep.git ${dir} && cat ${dir}/README.md`,
        cwd: '.tmp',
        env: { GIT_ALLOW_PROTOCOL: 'file' },
        timeoutMs: 30_000,
      });
    const first = await clone('first');
    expect([first.exitCode, first.output]).toEqual([0, 'the dependency\n']);

    expect(await f.provider.reset()).toEqual({
      processes: 1,
      containers: 1,
      checkouts: 1,
      gitDependencies: 1,
      media: 1,
      composeOverrides: 0,
    });
    const second = await clone('second');
    expect(second.exitCode).not.toBe(0);
    expect(second.output).toMatch(/transport 'https' not allowed/);
    expect(fs.readdirSync(path.join(f.h.workspace, '.git-deps'))).toEqual(['gitconfig']);
    expect(fs.readdirSync(path.join(f.h.workspace, '.media'))).toEqual([]);
    await expect(f.client.media(shot.name)).rejects.toMatchObject({ status: 404 });
  });

  // The overrides live outside the checkouts, so removing those doesn't remove them.
  it("suspend keeps the stored Compose overrides; reset and close remove them, so a scenario can't read an earlier one's", async () => {
    const f = await fixture();
    const dir = path.join(f.h.workspace, '.sandbox', 'compose-overrides');
    const yaml = 'services:\n  web:\n    extra_hosts: ["api:127.0.0.1"]\n';
    const stored = await f.client.storeComposeOverride('group__app-0123abcd', yaml);
    await f.provider.acquire(WS1);
    await f.provider.suspend(WS1);
    expect(fs.readFileSync(stored, 'utf8')).toBe(yaml);
    expect((await f.provider.acquire(WS1)).resumed).toBe(true);
    expect(await f.provider.reset()).toMatchObject({ composeOverrides: 1 });
    expect(fs.existsSync(stored)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
    // The close does the same; the directory stays the daemon's for the next store.
    await f.client.storeComposeOverride('group__app-0123abcd', yaml);
    await f.client.storeComposeOverride('other-89abcdef', yaml);
    await f.provider.close(WS1);
    expect(f.logs.at(-1)).toMatch(/ composeOverrides=2$/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o755);
    expect(await f.client.storeComposeOverride('next-01234567', yaml)).toBe(
      path.join(dir, 'next-01234567.yml'),
    );
  });

  it('a daemon that does not answer fails the suspend (a cancel then only logs it)', async () => {
    const unreachable = new StaticSandboxProvider({
      url: 'http://127.0.0.1:1/',
      token: TOKEN,
      readyTimeoutSeconds: 30,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    await expect(unreachable.suspend(WS1)).rejects.toThrow();
  });

  it('neither retention nor the task-completion sweep closes the shared sandbox', async () => {
    const f = await fixture();
    await f.provider.acquire(WS1);
    // No workspace holds a sandbox of its own, so the sweep checks none.
    const provider: SandboxProvider = f.provider;
    expect(provider.openWorkspaces()).toEqual([]);
    expect(await provider.closeUnlessBusy(WS1, 'retention', () => false)).toBe(true);
    expect(await provider.closeUnlessBusy(WS1, 'task-complete', () => false)).toBe(true);
    expect(f.containers()).toEqual({ [SENTINEL_CONTAINER]: true, app: true });
    expect(Object.keys((await f.client.workspace()).checkouts)).toEqual(['group__app']);
  });
});

describe('sandbox-reset.mjs', () => {
  const env = (url: string, provider = 'static') => ({
    SUPPORT_AGENT_INSTANCE: 'instance-a',
    SANDBOX_PROVIDER: provider,
    SANDBOX_STATIC_URL: url,
    SANDBOX_STATIC_TOKEN: TOKEN,
  });
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (t: string) => out.push(t), err: (l: string) => err.push(l) } };
  };

  it('resets the static sandbox and prints the counts, never the token', async () => {
    const f = await fixture();
    const o = io();
    expect(await runSandboxReset(env(f.client.endpoint), o.io)).toBe(0);
    expect(o.out.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        reset: true,
        processes: 1,
        containers: 1,
        checkouts: 1,
        gitDependencies: 0,
        media: 0,
        composeOverrides: 0,
      },
    ]);
    expect([...o.out, ...o.err].join('\n')).not.toContain(TOKEN);
    expect((await f.client.workspace()).checkouts).toEqual({});
  });

  it('refuses every other provider and a missing token; a failed reset exits 1', async () => {
    const o = io();
    expect(await runSandboxReset(env('http://sandbox:8080', 'kubernetes-pods'), o.io)).toBe(2);
    const withoutToken: Record<string, string> = { ...env('http://sandbox:8080') };
    delete withoutToken.SANDBOX_STATIC_TOKEN;
    expect(await runSandboxReset(withoutToken, o.io)).toBe(2);
    expect(o.err).toHaveLength(2);
    expect(o.err.every((line) => line.startsWith('sandbox-reset: refused:'))).toBe(true);
    const failed = io();
    const code = await runSandboxReset(env('http://sandbox:8080'), failed.io, {
      reset: async () => {
        throw new Error('the static sandbox is not ready: down');
      },
    });
    expect(code).toBe(1);
    expect(failed.err).toEqual(['sandbox-reset: failed: the static sandbox is not ready: down']);
  });
});
