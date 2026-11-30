import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyFailure } from '../src/docker/integrity.js';
import type { WorkspaceReport } from '../src/protocol.js';
import { SENTINEL_CONTAINER, SENTINEL_IMAGE } from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  harness,
  run,
  SENTINEL_ID,
  type FakeImage,
  type Harness,
} from './helpers.js';

afterEach(cleanupHarnesses);

const APP: FakeImage = { id: `sha256:${'a1'.repeat(32)}`, tags: ['app:dev'], labels: null };
const DB: FakeImage = { id: `sha256:${'d2'.repeat(32)}`, tags: ['db:16'], labels: null };

/** A first start (new claim: sentinel loaded, root initialized) with these images in the store. */
async function initializedRoot(h: Harness, images: FakeImage[] = [APP, DB]): Promise<void> {
  h.damage((engine) => engine.images.push(...images.map((image) => ({ ...image }))));
  const daemon = await h.start();
  await daemon.shutdown();
}

function writeVolume(h: Harness): string {
  const file = path.join(h.workspace, 'docker', 'volumes', 'node_modules', '_data', 'kept');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'dependencies');
  return file;
}

function checks(h: Harness): Array<Record<string, unknown>> {
  return h.lines.filter((line) => line.event === 'docker-check');
}

const calls = (h: Harness, start: number, verb: string) =>
  h.cliCalls().filter((entry) => entry.start === start && entry.args[0] === verb);

const suspectMarker = (h: Harness) => path.join(h.workspace, '.sandbox', 'store-suspect');

async function report(h: Harness): Promise<WorkspaceReport> {
  const daemon = await h.start();
  return (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
}

describe('failure classification', () => {
  it('names content-store and snapshot errors, and never a full or broken volume as one', () => {
    for (const output of [
      'failed to prepare sha256:ab: snapshot sha256:cd does not exist: not found',
      'Error response from daemon: content digest sha256:ef: not found',
      'Error response from daemon: RWLayer of container 1a2b is unexpectedly nil',
      'failed to get layer sha256:12: layer does not exist',
      'failed to read blob sha256:34 from content store',
    ]) {
      expect(classifyFailure(output), output).toBe('store');
    }
    expect(classifyFailure('write /var/lib/docker/x: no space left on device')).toBe('ENOSPC');
    // A full volume wins even when the snapshot is named.
    expect(classifyFailure('snapshot sha256:1 does not exist: no space left on device')).toBe(
      'ENOSPC',
    );
    expect(classifyFailure('mkdir /workspace/docker/x: read-only file system')).toBe('mount');
    expect(classifyFailure('open /workspace/docker/x: input/output error')).toBe('mount');
    expect(classifyFailure('Error response from daemon: No such image: app:dev')).toBe('other');
    expect(classifyFailure('context deadline exceeded')).toBe('other');
  });
});

describe('integrity check at start', () => {
  it('the first start of a new claim runs no check and one dockerd start, and is not suspect', async () => {
    const h = harness();
    const daemon = await h.start();
    expect(h.starts()).toHaveLength(1);
    expect(checks(h)).toEqual([]);
    expect(calls(h, 1, 'create')).toEqual([]);
    expect(h.events()).not.toContain('docker-store-suspect');
    const body = (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
    expect(body).toMatchObject({ dockerStoreSuspect: false, dockerStateReset: false });
  });

  it('after an unclean stop of an initialized root the integrity check runs before the sentinel load', async () => {
    const h = harness();
    await initializedRoot(h);
    // The sentinel is gone too, so this start loads it again.
    h.damage((engine) => {
      engine.images = engine.images.filter((image) => image.id !== SENTINEL_ID);
      engine.containers = [];
    });
    h.unclean();
    await h.start();
    const second = h.cliCalls().filter((entry) => entry.start === 2);
    const lastCreate = second.findLastIndex((entry) => entry.args[0] === 'create');
    const load = second.findIndex((entry) => entry.args[0] === 'load');
    expect(lastCreate).toBeGreaterThan(-1);
    expect(lastCreate).toBeLessThan(load);
    // Every listed image by ID, with an explicit no-op command, removed again.
    expect(calls(h, 2, 'create').map((entry) => entry.args)).toEqual(
      [APP, DB].map((image) => [
        'create',
        '--pull',
        'never',
        '--network',
        'none',
        '--entrypoint',
        'true',
        image.id,
      ]),
    );
    expect(calls(h, 2, 'rm')).toHaveLength(2);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: true, reason: null })]);
    const events = h.events();
    expect(events.indexOf('docker-check')).toBeLessThan(events.lastIndexOf('sentinel-loaded'));
  });

  it('saves the listed sentinel to /dev/null and creates it too', async () => {
    const h = harness();
    await initializedRoot(h, []);
    h.unclean();
    await h.start();
    expect(calls(h, 2, 'save').map((entry) => entry.args)).toEqual([['save', SENTINEL_IMAGE]]);
    expect(calls(h, 2, 'create').map((entry) => entry.args.at(-1))).toEqual([SENTINEL_ID]);
  });

  it('after a clean stop the check is skipped', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'snapshot' }]);
    await h.start();
    expect(calls(h, 2, 'create')).toEqual([]);
    expect(checks(h)).toEqual([]);
  });

  it('a store after docker system prune -af with the sentinel container running passes', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP }, { ...DB }));
    const daemon = await h.start();
    h.cli('system', 'prune', '-af');
    expect(h.engine().images.map((image) => image.id)).toEqual([SENTINEL_ID]);
    await daemon.shutdown();
    h.unclean();
    const body = await report(h);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: true })]);
    expect(body.dockerStoreSuspect).toBe(false);
  });

  it('a store after a docker rmi of other images passes', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP }, { ...DB }));
    const daemon = await h.start();
    expect(h.cli('rmi', APP.id).code).toBe(0);
    await daemon.shutdown();
    h.unclean();
    const body = await report(h);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: true })]);
    expect(calls(h, 2, 'create').map((entry) => entry.args.at(-1))).toEqual([DB.id, SENTINEL_ID]);
    // A store that lost only some images is left to the positive-evidence check.
    expect(body.dockerStoreSuspect).toBe(false);
  });

  it('a create that fails once and then succeeds does not count', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'flaky' }]);
    h.unclean();
    await h.start();
    expect(calls(h, 2, 'create')).toHaveLength(3);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: true })]);
  });

  it('a listed image whose create fails twice with a snapshot error fails the check', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'snapshot' }]);
    h.unclean();
    await h.start().catch(() => undefined);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: false, reason: `image:${APP.id}` })]);
  });

  it('a sentinel whose blobs are missing fails the check', async () => {
    const h = harness();
    await initializedRoot(h, []);
    h.damage((engine) => {
      for (const image of engine.images) image.fault = 'content';
    });
    h.unclean();
    await h.start().catch(() => undefined);
    expect(checks(h)).toEqual([
      expect.objectContaining({ ok: false, reason: `image:${SENTINEL_ID}` }),
    ]);
  });

  it('an image removed between list and create (with a healthy named volume present) causes no reset', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'vanish' }, DB]);
    const volume = writeVolume(h);
    h.unclean();
    const body = await report(h);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: true })]);
    expect(h.events()).toContain('docker-check-image-gone');
    expect(body.dockerStateReset).toBe(false);
    expect(fs.readFileSync(volume, 'utf8')).toBe('dependencies');
  });

  it('a full volume fails the check as ENOSPC without a reset', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'enospc' }]);
    const volume = writeVolume(h);
    h.unclean();
    const body = await report(h);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: false, reason: 'ENOSPC' })]);
    // One attempt: a full volume needs no second look, and the check ends there.
    expect(calls(h, 2, 'create').map((entry) => entry.args.at(-1))).toEqual([APP.id]);
    expect(body.dockerStateReset).toBe(false);
    expect(fs.readFileSync(volume, 'utf8')).toBe('dependencies');
  });

  it('a mount error fails the check as mount without a reset', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'mount' }]);
    h.unclean();
    const body = await report(h);
    expect(checks(h)).toEqual([expect.objectContaining({ ok: false, reason: 'mount' })]);
    expect(body.dockerStateReset).toBe(false);
  });
});

describe('store suspect', () => {
  it('the truncated-meta.db store is not reset at start; it is marked suspect and the sentinel reloaded', async () => {
    for (const stop of ['clean', 'unclean'] as const) {
      const h = harness();
      await initializedRoot(h);
      // A truncated meta.db: dockerd starts "healthy" and lists no image at all.
      h.damage((engine) => {
        engine.images = [];
      });
      if (stop === 'unclean') h.unclean();
      const body = await report(h);
      expect(body).toMatchObject({ dockerStoreSuspect: true, dockerStateReset: false });
      expect(fs.existsSync(suspectMarker(h))).toBe(true);
      expect(h.events().filter((event) => event === 'sentinel-loaded')).toHaveLength(2);
      const events = h.events();
      expect(events.indexOf('docker-store-suspect')).toBeLessThan(
        events.lastIndexOf('sentinel-loaded'),
      );
      expect(h.engine().images.map((image) => image.id)).toEqual([SENTINEL_ID]);
    }
  });

  it('a stopped-then-pruned sentinel followed by an unclean stop before the restore causes no reset, keeps the volume, is suspect, and a later failing command never resets', async () => {
    const h = harness();
    await initializedRoot(h);
    const volume = writeVolume(h);
    // `docker stop` of the sentinel, `docker system prune -af`, then a crash before the watch restored it.
    h.damage((engine) => {
      engine.containers = engine.containers.filter((c) => c.name !== SENTINEL_CONTAINER);
      engine.images = [];
    });
    h.unclean();
    const daemon = await h.start();
    let body = (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
    expect(body).toMatchObject({ dockerStoreSuspect: true, dockerStateReset: false });
    expect(fs.readFileSync(volume, 'utf8')).toBe('dependencies');
    // A failing command whose output has no content-store error, and a passing one that
    // prints the error text: the daemon never scans output, so neither resets anything.
    const failing = await run(daemon, { command: 'echo "tests failed"; exit 1' });
    expect(failing.status.exitCode).toBe(1);
    const passing = await run(daemon, {
      command: 'echo "failed to prepare x: snapshot sha256:1 does not exist: not found"',
    });
    expect(passing.status.exitCode).toBe(0);
    body = (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
    expect(body).toMatchObject({ dockerStoreSuspect: true, dockerStateReset: false });
    expect(h.starts()).toHaveLength(2);
    expect(fs.readFileSync(volume, 'utf8')).toBe('dependencies');
  });

  it('only a reset removes the marker: a later start with the sentinel listed keeps it', async () => {
    const h = harness();
    await initializedRoot(h);
    h.damage((engine) => {
      engine.images = [];
    });
    const second = await h.start();
    await second.shutdown();
    // The sentinel is listed again now; the store is still suspect.
    expect(await report(h)).toMatchObject({ dockerStoreSuspect: true });
  });

  it('a store whose images were all lost while running and then stopped cleanly is marked suspect at the next start', async () => {
    const h = harness();
    h.damage((engine) => engine.images.push({ ...APP }));
    const daemon = await h.start();
    h.cli('x-lose-images');
    await daemon.shutdown();
    expect(await report(h)).toMatchObject({ dockerStoreSuspect: true, dockerStateReset: false });
  });
});
