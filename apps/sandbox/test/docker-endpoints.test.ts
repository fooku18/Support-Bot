import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Daemon } from '../src/daemon.js';
import { asideRoots, nodeResetFs, type ResetFs } from '../src/docker/reset.js';
import {
  SENTINEL_CONTAINER,
  SENTINEL_IMAGE,
  type DockerCheckResult,
  type DockerResetStatus,
  type WorkspaceReport,
} from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  eventually,
  finalLine,
  harness,
  run,
  waitProcess,
  type FakeImage,
  type Harness,
} from './helpers.js';

afterEach(cleanupHarnesses);

const APP: FakeImage = { id: `sha256:${'a1'.repeat(32)}`, tags: ['app:dev'], labels: null };
const CONTENT_STORE_ERROR =
  'failed to prepare sha256:ab: snapshot sha256:cd does not exist: not found';

const count = (h: Harness, event: string) => h.events().filter((name) => name === event).length;
const volumeFile = (h: Harness) =>
  path.join(h.workspace, 'docker', 'volumes', 'node_modules', '_data', 'kept');

async function workspace(daemon: Daemon): Promise<WorkspaceReport> {
  return (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
}

async function check(daemon: Daemon): Promise<DockerCheckResult> {
  const reply = await call(daemon, 'POST', '/v1/docker/check');
  expect(reply.status).toBe(200);
  const line = finalLine(reply);
  if (line.error !== undefined) throw new Error(JSON.stringify(line.error));
  return line.result as DockerCheckResult;
}

async function reset(daemon: Daemon): Promise<DockerResetStatus> {
  const started = await call(daemon, 'POST', '/v1/docker/reset');
  expect(started.status).toBe(200);
  expect(started.body).toEqual({ id: expect.stringMatching(/^r-[0-9a-f]{16}$/) });
  let status!: DockerResetStatus;
  await eventually(async () => {
    status = (await call(daemon, 'GET', '/v1/docker/reset')).body as DockerResetStatus;
    return !status.running;
  }, 10_000);
  return status;
}

/** A new claim started once (with a named volume) and stopped cleanly. */
async function initializedRoot(h: Harness, images: FakeImage[] = []): Promise<void> {
  h.damage((engine) => engine.images.push(...images.map((image) => ({ ...image }))));
  const daemon = await h.start();
  await daemon.shutdown();
  fs.mkdirSync(path.dirname(volumeFile(h)), { recursive: true });
  fs.writeFileSync(volumeFile(h), 'dependencies');
}

function sentinelRunning(h: Harness): boolean {
  const engine = h.engine();
  return (
    engine.images.some((image) => image.tags.includes(SENTINEL_IMAGE)) &&
    engine.containers.some((c) => c.name === SENTINEL_CONTAINER && c.running)
  );
}

describe('POST /v1/docker/check', () => {
  it('POST /v1/docker/check with a healthy store does not reset', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP }));
    const daemon = await h.start();
    expect(await check(daemon)).toEqual({ ok: true, reason: null });
    // Every listed image was created and removed by ID; the sentinel saved.
    const creates = h.cliCalls().filter((entry) => entry.args[0] === 'create');
    expect(creates.map((entry) => entry.args.at(-1)).sort()).toEqual(
      [APP.id, h.engine().images.find((i) => i.tags.includes(SENTINEL_IMAGE))?.id].sort(),
    );
    expect(h.cliCalls().some((entry) => entry.args[0] === 'save')).toBe(true);
    expect(await workspace(daemon)).toMatchObject({ dockerStateReset: false, dockerReset: null });
    expect(h.events()).not.toContain('docker-reset-requested');
  });

  it('names a full volume ENOSPC and a broken mount mount, and resets nothing', async () => {
    for (const [fault, reason] of [
      ['enospc', 'ENOSPC'],
      ['mount', 'mount'],
    ] as const) {
      const h = harness();
      h.damage((engine) => engine.images.push({ ...APP, fault }));
      const daemon = await h.start();
      expect(await check(daemon)).toEqual({ ok: false, reason });
      expect(h.events()).not.toContain('docker-reset-requested');
      expect((await workspace(daemon)).dockerStateReset).toBe(false);
    }
  });

  it('names the failing image, and leaves the reset to the agent', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP, fault: 'snapshot' }));
    const daemon = await h.start();
    expect(await check(daemon)).toEqual({ ok: false, reason: `image:${APP.id}` });
    expect(h.events()).not.toContain('docker-reset-requested');
  });

  it('an unreachable Docker API is a 503, not a failed check', async () => {
    const h = harness();
    const daemon = await h.start();
    // dockerd died under the daemon.
    process.kill(h.starts()[0]?.pid as number, 'SIGKILL');
    await eventually(() => h.cli('image', 'ls').code !== 0);
    const line = finalLine(await call(daemon, 'POST', '/v1/docker/check'));
    expect(line.error).toMatchObject({ code: 'docker-unavailable' });
    expect(line.result).toBeUndefined();
  });
});

describe('the suspect store and POST /v1/docker/reset', () => {
  it('the truncated-meta.db and the prune-then-crash stores: the check fails on store-suspect, one reset follows, the volume keeps its contents', async () => {
    const damages: Record<string, (h: Harness) => void> = {
      // dockerd starts "healthy" with no images at all.
      'truncated meta.db': (h) =>
        h.damage((engine) => {
          engine.images = [];
        }),
      // The sentinel stopped and pruned, then a crash before the watch restored it.
      'prune then crash': (h) => {
        h.damage((engine) => {
          engine.images = [];
          engine.containers = engine.containers.filter((c) => c.name !== SENTINEL_CONTAINER);
        });
        h.unclean();
      },
    };
    for (const [name, damage] of Object.entries(damages)) {
      const h = harness();
      await initializedRoot(h, [APP]);
      damage(h);
      const daemon = await h.start();
      expect(await workspace(daemon), name).toMatchObject({
        dockerStoreSuspect: true,
        dockerStateReset: false,
      });
      const failing = await run(daemon, { command: 'echo "tests failed"; exit 1' });
      expect(failing.status.exitCode).toBe(1);
      const printing = await run(daemon, { command: `echo "${CONTENT_STORE_ERROR}"` });
      expect(printing.status.exitCode).toBe(0);
      expect(await workspace(daemon), name).toMatchObject({
        dockerStoreSuspect: true,
        dockerStateReset: false,
      });
      expect(h.starts(), name).toHaveLength(2);
      expect(fs.readFileSync(volumeFile(h), 'utf8'), name).toBe('dependencies');
      // The first build fails with the content-store error; the agent asks for a check.
      expect(await check(daemon)).toEqual({ ok: false, reason: 'store-suspect' });
      expect(await reset(daemon)).toEqual({ running: false, ok: true, error: null });
      expect(await workspace(daemon)).toMatchObject({
        dockerStoreSuspect: false,
        dockerStateReset: true,
        volumesReset: false,
        dockerReset: null,
      });
      expect(fs.readFileSync(volumeFile(h), 'utf8'), name).toBe('dependencies');
      expect(fs.existsSync(path.join(h.workspace, '.sandbox', 'store-suspect'))).toBe(false);
      expect(asideRoots(path.join(h.workspace, 'docker'))).toEqual([]);
      expect(sentinelRunning(h)).toBe(true);
      // At most once: a later failing command's check passes now, so the agent resets no more.
      expect(await check(daemon)).toEqual({ ok: true, reason: null });
      expect(count(h, 'docker-reset-requested')).toBe(1);
    }
  });

  it('a store whose images were all lost while running and then stopped cleanly is reset on its first failing build', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP }));
    const first = await h.start();
    h.cli('x-lose-images');
    await first.shutdown();
    const daemon = await h.start();
    expect(await workspace(daemon)).toMatchObject({
      dockerStoreSuspect: true,
      dockerStateReset: false,
    });
    // A passing command printing the error text resets nothing (output is never read) ...
    const passing = await run(daemon, { command: `echo "${CONTENT_STORE_ERROR}"` });
    expect(passing.status.exitCode).toBe(0);
    expect(count(h, 'docker-reset-requested')).toBe(0);
    // ... the failing build makes the agent check, and reset.
    expect(await check(daemon)).toEqual({ ok: false, reason: 'store-suspect' });
    expect(await reset(daemon)).toMatchObject({ ok: true });
    expect(await workspace(daemon)).toMatchObject({
      dockerStoreSuspect: false,
      dockerStateReset: true,
    });
  });

  it('POST /v1/docker/reset is start-then-poll, stops running processes first and refuses commands until it ends', async () => {
    const h = harness();
    await initializedRoot(h);
    let releaseDelete!: () => void;
    const deleteReleased = new Promise<void>((resolve) => (releaseDelete = resolve));
    const slowDelete: ResetFs = {
      rename: nodeResetFs.rename,
      remove: async (target) => {
        await deleteReleased;
        await nodeResetFs.remove(target);
      },
    };
    const daemon = await h.start({ docker: { resetFs: slowDelete } });
    expect(await call(daemon, 'GET', '/v1/docker/reset')).toMatchObject({
      body: { running: false, ok: null, error: null },
    });
    const sleeper = await call(daemon, 'POST', '/v1/processes', {
      json: { command: 'sleep 30' },
    });
    const sleeperId = (sleeper.body as { id: string }).id;

    const started = Date.now();
    const reply = await call(daemon, 'POST', '/v1/docker/reset');
    expect(reply.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);
    // The running command is stopped first.
    const ended = await waitProcess(daemon, sleeperId);
    expect(ended.status).toMatchObject({ running: false, signal: 'SIGTERM' });
    const events = h.events();
    expect(events.indexOf('process-ended')).toBeLessThan(events.indexOf('docker-reset-requested'));

    // Until it ends: commands and checks are refused, a second reset conflicts.
    await eventually(async () => (await workspace(daemon)).dockerReset?.phase === 'deleting');
    expect((await call(daemon, 'GET', '/v1/docker/reset')).body).toMatchObject({ running: true });
    const refused = await call(daemon, 'POST', '/v1/processes', { json: { command: 'true' } });
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: { code: 'docker-reset' } });
    const checkRefused = await call(daemon, 'POST', '/v1/docker/check');
    expect(checkRefused.status).toBe(503);
    expect((await call(daemon, 'POST', '/v1/docker/reset')).status).toBe(409);

    releaseDelete();
    let status!: DockerResetStatus;
    await eventually(async () => {
      status = (await call(daemon, 'GET', '/v1/docker/reset')).body as DockerResetStatus;
      return !status.running;
    });
    expect(status).toEqual({ running: false, ok: true, error: null });
    expect(await workspace(daemon)).toMatchObject({ dockerReset: null, dockerStateReset: true });
    expect((await run(daemon, { command: 'echo ok' })).output).toBe('ok\n');
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
  });

  it('the watch reconnects after the dockerd restart of a reset: a removed sentinel is still restored', async () => {
    const h = harness();
    const daemon = await h.start();
    expect(await reset(daemon)).toMatchObject({ ok: true });
    expect(h.starts()).toHaveLength(2);
    h.cli('rm', '-f', SENTINEL_CONTAINER);
    await eventually(() => sentinelRunning(h));
  });

  it('a reset that fails while listening exits the daemon with docker-reset-failed, and the next start runs it before listening', async () => {
    const h = harness();
    await initializedRoot(h);
    const failing: ResetFs = {
      rename: async () => {
        throw new Error('EBUSY: resource busy');
      },
      remove: nodeResetFs.remove,
    };
    const daemon = await h.start({ docker: { resetFs: failing } });
    await call(daemon, 'POST', '/v1/docker/reset');
    const error = await daemon.fatal;
    expect(error.message).toMatch(/^docker-reset-failed: the rename of .* failed: EBUSY/);
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(/^docker-reset-failed: /);
    expect(daemon.server.listening).toBe(false);
    // Not a clean stop: dockerd was not stopped by the shutdown.
    expect(fs.existsSync(path.join(h.workspace, '.sandbox', 'clean-stop'))).toBe(false);

    const next = await h.start();
    const events = h.events();
    expect(events.lastIndexOf('docker-reset-done')).toBeLessThan(events.lastIndexOf('listening'));
    expect(await workspace(next)).toMatchObject({ dockerStateReset: true });
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
  });
});
