/**
 * Retention of the coding store: idle workspaces go after the TTL; a running
 * thread, a sandbox that may still exist, an unresolved publication intent
 * and a pipeline watch keep theirs, also across a restart (files only).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  markWorkspaceUsed,
  sweepWorkspaces,
} from '../../src/infrastructure/storage/workspace-retention.js';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30);
let store: string;
const lines: string[] = [];
const log = { info: (l: string) => lines.push(l), warn: () => {}, error: () => {} };

const id = (n: number) => n.toString(16).padStart(64, '0');

function workspace(n: number, ageDays: number, extra?: (root: string) => void) {
  const paths = workspacePaths(store, id(n));
  fs.mkdirSync(path.join(paths.checkouts, 'group__app'), { recursive: true });
  fs.writeFileSync(path.join(paths.checkouts, 'group__app', 'README.md'), 'x');
  markWorkspaceUsed(paths, NOW - ageDays * DAY);
  extra?.(paths.root);
  return paths.root;
}

function json(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const sweep = (active: (id: string) => boolean = () => false, ttlDays = 7) =>
  sweepWorkspaces({ storageDir: store, ttlDays, active, log, now: NOW });

beforeEach(() => {
  store = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-'));
  lines.length = 0;
});
afterEach(() => fs.rmSync(store, { recursive: true, force: true }));

it('removes a workspace idle past the TTL and keeps a recent one', async () => {
  const old = workspace(1, 8);
  const recent = workspace(2, 6);
  expect(await sweep()).toEqual([id(1)]);
  expect(fs.existsSync(old)).toBe(false);
  expect(fs.existsSync(recent)).toBe(true);
  expect(lines).toEqual([`workspace removed id=${id(1).slice(0, 16)} idle_days=8`]);
  expect(fs.readdirSync(path.join(store, 'workspaces'))).toEqual([id(2)]);
});

it('expires interrupted handoff files after the recovery window even in a retained workspace', async () => {
  const dir = path.join(workspace(1, 0), 'route');
  const stale = path.join(dir, '11111111-1111-1111-1111-111111111111.json');
  const recent = path.join(dir, '22222222-2222-2222-2222-222222222222.json');
  for (const file of [stale, stale + '.123.tmp', recent]) {
    json(file, {});
    const at = new Date(file === recent ? NOW : NOW - DAY);
    fs.utimesSync(file, at, at);
  }
  await sweep();
  expect(fs.readdirSync(dir)).toEqual([path.basename(recent)]);
});

it('keeps the workspace of a running thread', async () => {
  const dir = workspace(1, 30);
  expect(await sweep((candidate) => candidate === id(1))).toEqual([]);
  expect(fs.existsSync(dir)).toBe(true);
});

it.each([
  ['a hot sandbox', (root: string) => json(path.join(root, 'sandbox.json'), { state: 'hot' })],
  [
    'a suspended sandbox',
    (root: string) => json(path.join(root, 'sandbox.json'), { state: 'suspended' }),
  ],
  [
    'an unfinished sandbox transition',
    (root: string) => json(path.join(root, 'sandbox.json'), { state: 'closed', intent: 'closing' }),
  ],
  [
    'an unresolved publication intent',
    (root: string) =>
      json(path.join(root, 'publication', 'group__app.json'), { state: 'push_outcome_uncertain' }),
  ],
  ['a pipeline watch', (root: string) => json(path.join(root, 'watch', 'group__app.json'), {})],
])('keeps an idle workspace with %s', async (_name, extra) => {
  const dir = workspace(1, 30, extra);
  expect(await sweep()).toEqual([]);
  expect(fs.existsSync(dir)).toBe(true);
});

it.each(['publication', 'watch'])(
  'keeps a workspace whose %s records cannot be read',
  async (name) => {
    // A file where the directory belongs makes readdir fail with ENOTDIR, an
    // error other than absence; an I/O error on the volume behaves the same.
    const dir = workspace(1, 30, (root) => fs.writeFileSync(path.join(root, name), 'x'));
    expect(await sweep()).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    expect(lines).toEqual([`workspace kept id=${id(1).slice(0, 16)} reason=unreadable`]);
  },
);

it('keeps a workspace whose sandbox record cannot be read', async () => {
  const dir = workspace(1, 30, (root) => fs.mkdirSync(path.join(root, 'sandbox.json')));
  expect(await sweep()).toEqual([]);
  expect(fs.existsSync(dir)).toBe(true);
});

it('removes a workspace whose records are all settled', async () => {
  const dir = workspace(1, 30, (root) => {
    json(path.join(root, 'sandbox.json'), { state: 'closed', intent: null });
    json(path.join(root, 'publication', 'group__app.json'), { state: 'completed' });
  });
  expect(await sweep()).toEqual([id(1)]);
  expect(fs.existsSync(dir)).toBe(false);
});

it('ignores foreign directories and finishes an interrupted removal', async () => {
  fs.mkdirSync(path.join(store, 'workspaces', 'not-a-workspace'), { recursive: true });
  fs.mkdirSync(path.join(store, 'workspaces', `.removing-${id(9)}-1`, 'checkouts'), {
    recursive: true,
  });
  expect(await sweep()).toEqual([]);
  expect(fs.readdirSync(path.join(store, 'workspaces'))).toEqual(['not-a-workspace']);
});

it('falls back to the directory time without a last-run record', async () => {
  const dir = workspace(1, 0);
  fs.rmSync(path.join(dir, 'last-run'));
  const old = (NOW - 30 * DAY) / 1000;
  fs.utimesSync(dir, old, old);
  expect(await sweep()).toEqual([id(1)]);
});

it('does nothing without a store', async () => {
  fs.rmSync(store, { recursive: true });
  expect(await sweep()).toEqual([]);
  fs.mkdirSync(store);
});

describe('with a sandbox provider (sandbox mode)', () => {
  const sandbox = (root: string, record: object) =>
    json(path.join(root, 'sandbox.json'), { intent: null, ...record });

  it('closes a suspended sandbox before it deletes the workspace, in that order', async () => {
    const dir = workspace(1, 30, (root) => sandbox(root, { state: 'suspended' }));
    const order: string[] = [];
    const removed = await sweepWorkspaces({
      storageDir: store,
      ttlDays: 7,
      active: () => false,
      log,
      now: NOW,
      closeSandbox: async (workspaceId) => {
        // The workspace still exists while the provider closes its sandbox.
        order.push(`close ${workspaceId === id(1)} exists=${fs.existsSync(dir)}`);
        sandbox(dir, { state: 'closed' });
        return true;
      },
    });
    order.push(`after exists=${fs.existsSync(dir)}`);
    expect(removed).toEqual([id(1)]);
    expect(order).toEqual(['close true exists=true', 'after exists=false']);
  });

  it('keeps a watched workspace without closing its sandbox: the next fix run needs it (C)', async () => {
    const dir = workspace(1, 30, (root) => {
      sandbox(root, { state: 'suspended' });
      json(path.join(root, 'watch', 'group__app.json'), {});
    });
    const closes: string[] = [];
    const removed = await sweepWorkspaces({
      storageDir: store,
      ttlDays: 7,
      active: () => false,
      log,
      now: NOW,
      closeSandbox: async (workspaceId) => {
        closes.push(workspaceId);
        return true;
      },
    });
    expect(removed).toEqual([]);
    expect(closes).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    expect(lines).toEqual([`workspace kept id=${id(1).slice(0, 16)} reason=watch`]);
  });

  const retain = (closes: string[]) =>
    sweepWorkspaces({
      storageDir: store,
      ttlDays: 7,
      active: () => false,
      log,
      now: NOW,
      closeSandbox: async (workspaceId) => {
        closes.push(workspaceId);
        sandbox(path.join(store, 'workspaces', workspaceId), { state: 'closed' });
        return true;
      },
    });

  it('keeps a workspace whose publication completed but whose watch is only pending (C-R3-04)', async () => {
    // A run that stopped after its confirmed push: the poller's recovery
    // turns the pending record into the watch, so its sandbox must stay.
    const dir = workspace(1, 30, (root) => {
      sandbox(root, { state: 'suspended' });
      json(path.join(root, 'publication', 'group__app.json'), { state: 'completed' });
      json(path.join(root, 'watch', 'group__app.pending'), { version: 1 });
    });
    const closes: string[] = [];
    expect(await retain(closes)).toEqual([]);
    expect(closes).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
    expect(lines).toEqual([`workspace kept id=${id(1).slice(0, 16)} reason=watch`]);
  });

  it.each(['group__app.json', 'group__app.pending'])(
    'a %s record older than a watch lives no longer keeps the workspace (C-R3-05)',
    async (name) => {
      // Say, a watch left behind when CODING_PUBLISH went back to off:
      // no poller removes it, so retention stops honouring it after 24 h.
      const dir = workspace(1, 30, (root) => {
        sandbox(root, { state: 'suspended' });
        const file = path.join(root, 'watch', name);
        json(file, {});
        const stale = new Date(NOW - DAY - 1000);
        fs.utimesSync(file, stale, stale);
      });
      const closes: string[] = [];
      expect(await retain(closes)).toEqual([id(1)]);
      expect(closes).toEqual([id(1)]);
      expect(fs.existsSync(dir)).toBe(false);
    },
  );

  it('keeps the workspace while the close is busy or unfinished', async () => {
    for (const outcome of ['busy', 'unfinished'] as const) {
      const dir = workspace(1, 30, (root) => sandbox(root, { state: 'suspended' }));
      const removed = await sweepWorkspaces({
        storageDir: store,
        ttlDays: 7,
        active: () => false,
        log,
        now: NOW,
        closeSandbox: async () => {
          if (outcome === 'busy') return false;
          // The claim's delete is still pending: the intent stays.
          sandbox(dir, { state: 'suspended', intent: 'closing' });
          return true;
        },
      });
      expect(removed).toEqual([]);
      expect(fs.existsSync(dir)).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a workspace whose thread started a run during the close', async () => {
    let running = false;
    const dir = workspace(1, 30, (root) => sandbox(root, { state: 'hot' }));
    const removed = await sweepWorkspaces({
      storageDir: store,
      ttlDays: 7,
      active: () => running,
      log,
      now: NOW,
      closeSandbox: async () => {
        sandbox(dir, { state: 'closed' });
        running = true;
        return true;
      },
    });
    expect(removed).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });
});
