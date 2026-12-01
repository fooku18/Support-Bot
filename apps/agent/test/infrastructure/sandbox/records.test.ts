/**
 * The lease record `workspaces/<id>/sandbox.json` and the per-workspace
 * lifecycle lock (handover section 8b, "Serialization").
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  newRecord,
  SandboxRecordStore,
  WorkspaceLocks,
  workspace16,
} from '../../../src/infrastructure/sandbox/records.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';
import {
  markWorkspaceUsed,
  sweepWorkspaces,
} from '../../../src/infrastructure/storage/workspace-retention.js';

const ID = 'ab'.repeat(32);
let root: string;
let store: SandboxRecordStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-records-'));
  store = new SandboxRecordStore(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const record = () =>
  newRecord(ID, 'instance-a', { podName: 'sandbox-abab', claimName: 'sandbox-ws-abab' });

describe('record store', () => {
  it('writes the record privately and atomically under the workspace directory', () => {
    store.write({ ...record(), state: 'hot', token: 'secret-token' });
    const file = path.join(workspacePaths(root, ID).root, 'sandbox.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['sandbox.json']);
    expect(store.read(ID)).toMatchObject({ state: 'hot', token: 'secret-token', intent: null });
    expect(workspace16(ID)).toBe('abababababababab');
  });

  it('returns null without a record and refuses an unreadable one', () => {
    expect(store.read(ID)).toBeNull();
    const file = path.join(workspacePaths(root, ID).root, 'sandbox.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');
    expect(() => store.read(ID)).toThrow();
    expect(store.list()).toEqual({ records: [], unreadable: [ID], complete: false });
    expect(() => store.read('../escape')).toThrow('invalid workspace id');
  });

  it.each(['EACCES', 'EIO'])(
    'throws when the workspaces directory cannot be listed (%s)',
    (code) => {
      store.write(record());
      const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        throw Object.assign(new Error(`${code}: synthetic`), { code });
      });
      try {
        expect(() => store.list()).toThrow(code);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('is empty but not complete without a workspaces directory, and throws without the store itself', () => {
    expect(store.list()).toEqual({ records: [], unreadable: [], complete: false });
    expect(store.complete()).toBe(false);
    expect(() => new SandboxRecordStore(path.join(root, 'unmounted')).list()).toThrow('ENOENT');
  });

  it('is complete only with the inventory marker, which the listing and retention pass over (B1-R2-01)', async () => {
    fs.mkdirSync(path.join(root, 'workspaces'));
    // An empty directory (an unmounted volume's mountpoint looks the same) is not complete.
    expect(store.list()).toEqual({ records: [], unreadable: [], complete: false });
    store.write(record());
    expect(store.list().complete).toBe(false);
    store.markComplete(Date.UTC(2026, 10, 30));
    expect(store.complete()).toBe(true);
    expect(store.list()).toMatchObject({ records: [{ workspaceId: ID }], complete: true });
    expect(fs.readdirSync(path.join(root, 'workspaces')).sort()).toEqual(['.inventory', ID]);
    markWorkspaceUsed(workspacePaths(root, ID), Date.UTC(2026, 10, 1));
    const removed = await sweepWorkspaces({
      storageDir: root,
      ttlDays: 7,
      active: () => false,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: Date.UTC(2026, 11, 30),
    });
    expect(removed).toEqual([ID]);
    expect(store.complete()).toBe(true);
  });

  it('cannot tell completeness when the marker cannot be inspected', () => {
    store.markComplete(Date.UTC(2026, 10, 30));
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: synthetic'), { code: 'EIO' });
    });
    try {
      expect(() => store.complete()).toThrow('EIO');
    } finally {
      spy.mockRestore();
    }
  });

  it('lists every workspace with a record and skips other directories', () => {
    const other = 'cd'.repeat(32);
    store.write(record());
    store.write({ ...record(), workspaceId: other });
    fs.mkdirSync(path.join(root, 'workspaces', '.removing-x'));
    fs.mkdirSync(path.join(root, 'workspaces', 'ef'.repeat(32)));
    expect(
      store
        .list()
        .records.map((r) => r.workspaceId)
        .sort(),
    ).toEqual([ID, other]);
  });

  it('is what retention reads: hot, suspended or an intent keeps the workspace, closed does not', async () => {
    const log = { info: () => {}, warn: () => {}, error: () => {} };
    const sweep = () =>
      sweepWorkspaces({
        storageDir: root,
        ttlDays: 7,
        active: () => false,
        log,
        now: Date.UTC(2026, 11, 30),
      });
    markWorkspaceUsed(workspacePaths(root, ID), Date.UTC(2026, 10, 1));
    for (const kept of [
      { state: 'hot' as const },
      { state: 'suspended' as const },
      { state: 'closed' as const, intent: 'closing' as const },
    ]) {
      store.write({ ...record(), ...kept });
      expect(await sweep()).toEqual([]);
    }
    store.write({ ...record(), state: 'closed' });
    expect(await sweep()).toEqual([ID]);
  });
});

describe('workspace lock', () => {
  it('serializes holders of one workspace and leaves others free', async () => {
    const locks = new WorkspaceLocks();
    const order: string[] = [];
    const first = await locks.lock('a');
    const second = locks.lock('a').then((release) => {
      order.push('second');
      return release;
    });
    const other = await locks.lock('b');
    order.push('other');
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['other']);
    first();
    (await second)();
    other();
    expect(order).toEqual(['other', 'second']);
  });

  it('try-lock skips a busy workspace and succeeds once it is free', async () => {
    const locks = new WorkspaceLocks();
    const release = await locks.lock('a');
    expect(locks.tryLock('a')).toBeNull();
    release();
    release(); // idempotent
    const held = locks.tryLock('a');
    expect(held).not.toBeNull();
    expect(locks.tryLock('a')).toBeNull();
    held!();
    expect(locks.tryLock('a')).not.toBeNull();
  });
});
