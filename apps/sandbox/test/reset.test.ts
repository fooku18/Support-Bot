import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Daemon } from '../src/daemon.js';
import { asideRoots, nodeResetFs, type ResetFs, type ResetRecord } from '../src/docker/reset.js';
import { DockerResetFailedError } from '../src/docker/store.js';
import { SENTINEL_CONTAINER, SENTINEL_IMAGE, type WorkspaceReport } from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  eventually,
  harness,
  run,
  upload,
  writeTree,
  type FakeImage,
  type Harness,
} from './helpers.js';

afterEach(cleanupHarnesses);

const APP: FakeImage = { id: `sha256:${'a1'.repeat(32)}`, tags: ['app:dev'], labels: null };
const CORRUPT = 'failed to start containerd: failed to open meta.db: invalid database';

const dockerRoot = (h: Harness) => path.join(h.workspace, 'docker');
const recordFile = (h: Harness) => path.join(h.workspace, '.sandbox', 'docker-reset.json');
const readRecordFile = (h: Harness) =>
  JSON.parse(fs.readFileSync(recordFile(h), 'utf8')) as ResetRecord;
const initialized = (h: Harness) =>
  fs.existsSync(path.join(h.workspace, '.sandbox', 'docker-initialized'));
const count = (h: Harness, event: string) => h.events().filter((name) => name === event).length;

async function workspace(daemon: Daemon): Promise<WorkspaceReport> {
  return (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
}

/** What the agent waits for before its first step (`workspaceSettled`). */
async function settled(daemon: Daemon): Promise<WorkspaceReport> {
  let report = await workspace(daemon);
  await eventually(async () => {
    report = await workspace(daemon);
    return report.dockerReset === null || report.dockerReset.phase === 'deleteFailed';
  });
  return report;
}

function sentinelRunning(h: Harness): boolean {
  const engine = h.engine();
  return (
    engine.images.some((image) => image.tags.includes(SENTINEL_IMAGE)) &&
    engine.containers.some((c) => c.name === SENTINEL_CONTAINER && c.running)
  );
}

/** A new claim started once and stopped cleanly: initialized, with a named volume. */
async function initializedRoot(h: Harness, images: FakeImage[] = []): Promise<string> {
  h.damage((engine) => engine.images.push(...images.map((image) => ({ ...image }))));
  const daemon = await h.start();
  await daemon.shutdown();
  const volume = path.join(dockerRoot(h), 'volumes', 'node_modules', '_data', 'kept');
  fs.mkdirSync(path.dirname(volume), { recursive: true });
  fs.writeFileSync(volume, 'dependencies');
  return volume;
}

/** The volume's file inside the current data root. */
const volumeFile = (h: Harness) =>
  path.join(dockerRoot(h), 'volumes', 'node_modules', '_data', 'kept');

/** Every dockerd start fails on this root (a damaged store); a fresh root doesn't. */
function corruptRoot(h: Harness, message = CORRUPT): void {
  fs.writeFileSync(path.join(dockerRoot(h), 'fake-start-error'), message);
}

/** Fails the given dockerd starts (counted over the harness) with a message. */
function failStarts(h: Harness, starts: Record<number, string>): void {
  fs.writeFileSync(path.join(h.record, 'fail-starts.json'), JSON.stringify(starts));
}

function withRename(rename: ResetFs['rename'], remove = nodeResetFs.remove): ResetFs {
  return { rename, remove };
}

describe('data-root reset at start', () => {
  it('a corrupted data root is reset once, never twice in a row, and the moved-aside copy is gone before the first step', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const daemon = await h.start();
    const events = h.events();
    expect(events.indexOf('docker-reset-done')).toBeLessThan(events.lastIndexOf('listening'));
    const report = await settled(daemon);
    expect(report).toMatchObject({
      dockerStateReset: true,
      dockerReset: null,
      volumesReset: false,
      dockerStoreSuspect: false,
    });
    // The aside root was deleted before the agent's first step could run.
    expect(asideRoots(dockerRoot(h))).toEqual([]);
    expect(fs.existsSync(recordFile(h))).toBe(false);
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    expect(sentinelRunning(h)).toBe(true);
    // The sentinel load after the reset wrote docker-initialized again.
    expect(initialized(h)).toBe(true);
    expect((await run(daemon, { command: 'echo ok' })).output).toBe('ok\n');

    // An unclean stop afterwards: the fresh root is checked and passes; no second reset.
    await daemon.shutdown();
    h.unclean();
    const next = await h.start();
    expect(count(h, 'docker-reset-requested')).toBe(1);
    expect(h.lines.filter((line) => line.event === 'docker-check').at(-1)).toMatchObject({
      ok: true,
    });
    expect((await workspace(next)).dockerStateReset).toBe(false);
  });

  it('a reset whose fresh dockerd fails too is not retried in that start: it exits with docker-reset-failed', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    // Start 2 fails on the damaged root, start 3 (the fresh root) on a containerd timeout.
    failStarts(h, { 3: 'failed to start containerd: timeout waiting for containerd to start' });
    const error = await h.start().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DockerResetFailedError);
    expect(h.starts()).toHaveLength(3);
    expect(count(h, 'docker-reset-requested')).toBe(1);
    expect(count(h, 'listening')).toBe(1);
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(
      /^docker-reset-failed: dockerd failed on the fresh root: .*containerd/,
    );
    // An unrelated start failure leaves the kept volumes in place (not refused).
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    expect(readRecordFile(h)).toMatchObject({ phase: 'requested', volumesRefused: false });

    // The next start runs it before listening, from where it stopped: no second rename.
    const daemon = await h.start();
    const events = h.events();
    expect(events.lastIndexOf('docker-reset-done')).toBeLessThan(events.lastIndexOf('listening'));
    expect(count(h, 'docker-root-moved')).toBe(1);
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: false });
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    expect(asideRoots(dockerRoot(h))).toEqual([]);
  });

  it('a reset with a busy mount and a leftover containerd under the root still moves it', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const root = dockerRoot(h);
    const overlay = path.join(root, 'overlay2', 'abc', 'merged');
    const shm = path.join(root, 'containers', 'c1', 'mounts', 'shm');
    fs.writeFileSync(
      h.mountInfo,
      [
        `36 35 98:0 / ${h.workspace} rw - ext4 /dev/sdb rw`,
        `37 36 0:50 / ${overlay} rw - overlay overlay rw`,
        `38 36 0:51 / ${shm} rw - tmpfs shm rw`,
        `39 36 0:52 / ${root}.other rw - tmpfs x rw`,
        '',
      ].join('\n'),
    );
    // A containerd a killed dockerd left behind, holding files under the root.
    const binDir = path.join(h.root, 'bin');
    fs.mkdirSync(binDir);
    fs.symlinkSync('/bin/sleep', path.join(binDir, h.leftoverName));
    const leftover = spawn(path.join(binDir, h.leftoverName), ['60'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => leftover.on('exit', resolve));
    // Like the kernel: the rename fails while a mount under the root or the leftover is there.
    const alive = (pid: number) => {
      try {
        return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return false;
      }
    };
    const rename: ResetFs['rename'] = async (from, to) => {
      const busy = fs.readFileSync(h.mountInfo, 'utf8').includes(`${root}/`);
      if (from === root && (busy || alive(leftover.pid as number))) {
        throw Object.assign(new Error(`EBUSY: resource busy, rename '${from}'`), { code: 'EBUSY' });
      }
      await fs.promises.rename(from, to);
    };
    const daemon = await h.start({ docker: { resetFs: withRename(rename) } });
    await exited;
    expect(leftover.signalCode).toBe('SIGKILL');
    // Deepest first; nothing outside the root.
    expect(fs.readFileSync(path.join(h.record, 'umount.log'), 'utf8').split('\n')).toEqual([
      `-l ${shm}`,
      `-l ${overlay}`,
      '',
    ]);
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true });
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
  });

  it('a failed move exits with docker-reset-failed in the termination message and keeps the requested record', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const failing = withRename(async () => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    await expect(h.start({ docker: { resetFs: failing } })).rejects.toThrow(DockerResetFailedError);
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(
      /^docker-reset-failed: the rename of .*docker failed: EBUSY/,
    );
    expect(readRecordFile(h)).toMatchObject({ phase: 'requested' });
    expect(initialized(h)).toBe(false);
    // Only the first (initializing) start listened.
    expect(count(h, 'listening')).toBe(1);

    // A rename that "succeeds" but moved nothing (the spike's silent mv) is caught too.
    fs.rmSync(h.terminationLog);
    const silent = withRename(async () => undefined);
    await expect(h.start({ docker: { resetFs: silent } })).rejects.toThrow(/still in place/);
    expect(fs.readFileSync(h.terminationLog, 'utf8')).toMatch(/^docker-reset-failed: /);

    // A failed reset keeps the requested record and the next start runs it before listening.
    const daemon = await h.start();
    const events = h.events();
    expect(events.lastIndexOf('docker-reset-resumed')).toBeLessThan(
      events.lastIndexOf('docker-reset-done'),
    );
    expect(events.lastIndexOf('docker-reset-done')).toBeLessThan(events.lastIndexOf('listening'));
    expect(count(h, 'docker-reset-requested')).toBe(1);
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true });
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
  });

  it('after an unclean stop a store with a listed image whose create fails twice with a snapshot error is reset, keeping the volume', async () => {
    const h = harness();
    await initializedRoot(h, [{ ...APP, fault: 'snapshot' }]);
    h.unclean();
    const daemon = await h.start();
    expect(h.lines.find((line) => line.event === 'docker-reset-requested')?.reason).toBe(
      `integrity check failed: image:${APP.id}`,
    );
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: false });
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    // The fresh store has the sentinel only; the damaged image is gone with the old root.
    expect(h.engine().images.map((image) => image.tags)).toEqual([[SENTINEL_IMAGE]]);
  });

  it('a fresh root that refuses the kept volumes falls back to volumesReset: true', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    // The kept volume store itself is what the fresh dockerd refuses.
    fs.writeFileSync(path.join(dockerRoot(h), 'volumes', 'fake-refuse'), '');
    const daemon = await h.start();
    expect(h.events()).toContain('docker-volumes-refused');
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: true });
    expect(fs.existsSync(volumeFile(h))).toBe(false);
    // The refused volumes went back under the aside root and were deleted with it.
    expect(asideRoots(dockerRoot(h))).toEqual([]);
  });

  it('a failing volumes move is detected and reported as volumesReset: true', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const rename: ResetFs['rename'] = async (from, to) => {
      if (path.basename(from) === 'volumes') throw new Error('EXDEV: cross-device link');
      await fs.promises.rename(from, to);
    };
    const daemon = await h.start({ docker: { resetFs: withRename(rename) } });
    expect(h.events()).toContain('docker-volumes-not-kept');
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: true });
    expect(fs.existsSync(volumeFile(h))).toBe(false);
  });

  it('a requested record with refused volumes completes from where it stopped and never renames again', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    fs.writeFileSync(path.join(dockerRoot(h), 'volumes', 'fake-refuse'), '');
    // Start 2: damaged root; 3: refuses the volumes; 4: after the fallback, fails.
    failStarts(h, { 4: 'failed to start containerd: timeout waiting for containerd to start' });
    await expect(h.start()).rejects.toThrow(DockerResetFailedError);
    const record = readRecordFile(h);
    expect(record).toMatchObject({ phase: 'requested', volumesRefused: true });
    expect(fs.existsSync(path.join(record.aside, 'volumes', 'node_modules'))).toBe(true);

    const daemon = await h.start();
    expect(count(h, 'docker-root-moved')).toBe(1);
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: true });
    expect(fs.existsSync(volumeFile(h))).toBe(false);
    expect(asideRoots(dockerRoot(h))).toEqual([]);
  });

  it('a full volume is reported, not reset', async () => {
    for (const [message, reason] of [
      ['failed to start daemon: mkdir /workspace/docker/tmp: no space left on device', 'ENOSPC'],
      ['failed to start daemon: open /workspace/docker/x: read-only file system', 'mount'],
    ]) {
      const h = harness();
      await initializedRoot(h);
      corruptRoot(h, message);
      await expect(h.start()).rejects.toThrow(message as string);
      expect(h.lines.find((line) => line.event === 'dockerd-start-failed-without-reset')).toEqual({
        event: 'dockerd-start-failed-without-reset',
        reason,
      });
      expect(h.events()).not.toContain('docker-reset-requested');
      expect(fs.existsSync(recordFile(h))).toBe(false);
      expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
      expect(initialized(h)).toBe(true);
    }
  });
});

describe('kills and the delete', () => {
  it('a kill right after the rename is finished by the next start, without a second reset', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const root = dockerRoot(h);
    let renamed!: () => void;
    const afterRename = new Promise<void>((resolve) => (renamed = resolve));
    // The rename happens, then the daemon "dies": nothing after it runs.
    const killing = withRename(async (from, to) => {
      await fs.promises.rename(from, to);
      if (from === root) {
        renamed();
        await new Promise(() => undefined);
      }
    });
    void h.start({ docker: { resetFs: killing } });
    await afterRename;
    expect(readRecordFile(h)).toMatchObject({ phase: 'requested' });
    expect(initialized(h)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);

    const daemon = await h.start();
    expect(h.lines.find((line) => line.event === 'docker-reset-resumed')).toMatchObject({
      phase: 'requested',
    });
    expect(count(h, 'docker-reset-requested')).toBe(1);
    expect(count(h, 'docker-root-moved')).toBe(0);
    expect(await settled(daemon)).toMatchObject({ dockerStateReset: true, volumesReset: false });
    // The fresh root verified: dockerd runs on it with the sentinel and the kept volume.
    expect(h.starts().at(-1)?.dataRootEntries).toEqual(['volumes']);
    expect(sentinelRunning(h)).toBe(true);
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    expect(asideRoots(root)).toEqual([]);
    // docker-initialized was deleted with the requested record: the next unclean start checks
    // the fresh root, which passes.
    await daemon.shutdown();
    h.unclean();
    await h.start();
    expect(count(h, 'docker-reset-requested')).toBe(1);
  });

  it('a kill during the delete is finished by the next start; commands wait for the delete', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    writeTree(path.join(h.root, 'src'), { 'a.txt': 'a' });
    let deleting!: () => void;
    const inDelete = new Promise<void>((resolve) => (deleting = resolve));
    const stuck: ResetFs = {
      rename: nodeResetFs.rename,
      remove: async (target) => {
        fs.rmSync(path.join(target, 'fake-start-error'), { force: true });
        deleting();
        await new Promise(() => undefined);
      },
    };
    const first = await h.start({ docker: { resetFs: stuck } });
    await inDelete;
    expect((await workspace(first)).dockerReset).toEqual({ phase: 'deleting', asideBytes: 0 });
    const refused = await call(first, 'POST', '/v1/processes', { json: { command: 'true' } });
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: { code: 'docker-reset' } });
    // Uploads don't need Docker and go on.
    expect((await upload(first, 'app', path.join(h.root, 'src'))).status).toBe(200);
    // The pod dies in the middle of the delete.
    await first.shutdown();
    h.unclean();
    const [aside] = asideRoots(dockerRoot(h));
    expect(aside).toBeDefined();

    const daemon = await h.start();
    expect(await settled(daemon)).toMatchObject({ dockerReset: null, dockerStateReset: false });
    expect(fs.existsSync(aside as string)).toBe(false);
    expect(fs.existsSync(recordFile(h))).toBe(false);
    expect(count(h, 'docker-reset-requested')).toBe(1);
    expect(fs.readFileSync(volumeFile(h), 'utf8')).toBe('dependencies');
    expect((await run(daemon, { command: 'echo ok' })).output).toBe('ok\n');
  });

  it('a delete that keeps failing ends in deleteFailed with its bytes, ends the wait, and is retried by the next start', async () => {
    const h = harness();
    await initializedRoot(h);
    corruptRoot(h);
    const failing: ResetFs = {
      rename: nodeResetFs.rename,
      remove: async () => {
        throw new Error('EBUSY: resource busy');
      },
    };
    const first = await h.start({ docker: { resetFs: failing } });
    const report = await settled(first);
    expect(report.dockerReset?.phase).toBe('deleteFailed');
    expect(report.dockerReset?.asideBytes).toBeGreaterThan(0);
    // The first try and three retries.
    expect(count(h, 'docker-aside-delete-error')).toBe(4);
    // A failed delete is no failed reset: the fresh root works and commands run.
    expect((await run(first, { command: 'echo ok' })).output).toBe('ok\n');
    await first.shutdown();

    const daemon = await h.start();
    expect(await settled(daemon)).toMatchObject({ dockerReset: null });
    expect(asideRoots(dockerRoot(h))).toEqual([]);
    expect(count(h, 'docker-reset-requested')).toBe(1);
  });

  it('a stray docker.aside-* is deleted, and no checkout may take such a name', async () => {
    const h = harness();
    await initializedRoot(h);
    const stray = `${dockerRoot(h)}.aside-20260101T000000-abcdef`;
    fs.mkdirSync(path.join(stray, 'image'), { recursive: true });
    fs.writeFileSync(path.join(stray, 'image', 'layer'), 'old');
    const daemon = await h.start();
    await eventually(() => !fs.existsSync(stray));
    expect((await workspace(daemon)).dockerReset).toBeNull();
    writeTree(path.join(h.root, 'src'), { 'a.txt': 'a' });
    expect((await upload(daemon, 'docker.aside-x', path.join(h.root, 'src'))).status).toBe(400);
  });

  it('a reset record that exists but cannot be read fails the start, never resets or is forgotten', async () => {
    const h = harness();
    await initializedRoot(h);
    const record = recordFile(h);
    fs.writeFileSync(record, '{}');
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      target: fs.PathOrFileDescriptor,
      options: { encoding: BufferEncoding },
    ) => {
      if (target === record) {
        throw Object.assign(new Error(`EIO: i/o error, open '${record}'`), { code: 'EIO' });
      }
      return read(target, options);
    }) as typeof fs.readFileSync);
    try {
      await expect(h.start()).rejects.toThrow(/EIO/);
    } finally {
      vi.restoreAllMocks();
    }
    expect(count(h, 'docker-reset-requested')).toBe(0);
    expect(fs.readFileSync(record, 'utf8')).toBe('{}');
  });
});
