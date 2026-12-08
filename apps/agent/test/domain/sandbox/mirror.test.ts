/**
 * The mirror against the real daemon (`apps/sandbox` in process, with its
 * harness's fake dockerd): the change sets and digests are the daemon's own,
 * the edits are made in the sandbox's checkout. Refusals the daemon never
 * produces (traversal, `.git`, a link out of the checkout, a bound) are
 * hand-made change sets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses, harness, TOKEN, writeTree } from '../../../../sandbox/test/helpers.js';
import { checkoutDigest } from '../../../src/domain/publication/checkouts.js';
import { CheckoutMirror, MirrorRefusal } from '../../../src/domain/sandbox/mirror.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';

const SLUG = 'group__app';
const roots: string[] = [];

afterEach(async () => {
  await cleanupHarnesses();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** Every file below `dir` (not `.git`) with its content or link target. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.name === '.git') continue;
      const full = path.join(dir, child);
      if (entry.isSymbolicLink()) out[child] = `-> ${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) walk(child);
      else
        out[child] =
          `${(fs.statSync(full).mode & 0o111) !== 0 ? 'x ' : ''}${fs.readFileSync(full, 'utf8')}`;
    }
  };
  walk('');
  return out;
}

const BASE: Record<string, string | { link: string }> = {
  'README.md': 'readme\n',
  'src/index.js': 'console.log(1);\n',
  'src/util.js': 'export {};\n',
  'docs/guide.md': 'guide\n',
  'docs/link.md': { link: 'guide.md' },
  '.gitignore': '.env\nnode_modules/\n',
};

async function setup(options: { onStep?: (step: number) => void } = {}) {
  const h = harness();
  const daemon = await h.start();
  const client = new DaemonClient(`http://127.0.0.1:${daemon.port}/`, TOKEN, { pollMs: 20 });
  const root = tempDir('mirror-');
  const dir = path.join(root, 'checkouts', SLUG);
  writeTree(dir, BASE);
  writeTree(dir, { '.git/HEAD': 'ref: refs/heads/main\n' });
  const stateDir = path.join(root, 'mirror', SLUG);
  const mirror = new CheckoutMirror({ slug: SLUG, dir, stateDir, onStep: options.onStep });
  const uploaded = await client.uploadTree(SLUG, dir);
  mirror.rebaseline(uploaded.digest);
  const sandbox = path.join(h.workspace, SLUG);
  const daemonDigest = async () => {
    for (;;) {
      const report = await client.workspace();
      const digest = report.checkouts[SLUG]?.digest;
      if (!report.digestsPending && typeof digest === 'string') return digest;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  /** One sync: the daemon's change set and digest, applied to the mirror. */
  const sync = async () => {
    const changes = await client.changes(SLUG);
    return mirror.apply(changes, changes.complete ? await daemonDigest() : 'none');
  };
  return { h, client, root, dir, stateDir, mirror, sandbox, sync, daemonDigest, uploaded };
}

describe('the checkout mirror', () => {
  it('applies the sandbox changes as one batch and matches the same edit made locally', async () => {
    const { dir, sandbox, sync, mirror, daemonDigest } = await setup();
    // The same edits in a local copy of the base give the expected digest.
    const local = tempDir('mirror-local-');
    writeTree(local, BASE);
    const edit = (root: string) => {
      fs.writeFileSync(path.join(root, 'README.md'), 'readme, edited\n');
      fs.rmSync(path.join(root, 'src/util.js'));
      writeTree(root, { 'src/new/deep.js': 'new\n', 'bin/run.sh': '#!/bin/sh\n' });
      fs.chmodSync(path.join(root, 'bin/run.sh'), 0o755);
      fs.symlinkSync('../docs/guide.md', path.join(root, 'src/guide.md'));
    };
    edit(sandbox);
    edit(local);
    writeTree(sandbox, { '.env': 'SECRET=1\n', 'node_modules/x/index.js': 'x\n' });
    const result = await sync();
    expect(result.changed).toBe(5);
    expect(result.digest).toBe(await checkoutDigest(local, SANDBOX_TREE_POLICY));
    expect(result.digest).toBe(await daemonDigest());
    expect(snapshot(dir)).toEqual(snapshot(local));
    // Ignored files never reach the mirror; the clone's .git is untouched.
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect(mirror.acceptedDigest()).toBe(result.digest);
    // A sync without new changes changes nothing.
    expect(await sync()).toEqual({ digest: result.digest, changed: 0 });
  });

  it('restores the upload base when the sandbox puts a file back', async () => {
    const { dir, sandbox, sync, client, uploaded } = await setup();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'changed\n');
    fs.rmSync(path.join(sandbox, 'docs/guide.md'));
    writeTree(sandbox, { 'added.txt': 'added\n' });
    await sync();
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('changed\n');
    // The daemon's index is the upload: git puts the files back.
    const restore = await client.exec({
      command: 'git checkout -- README.md docs/guide.md && rm added.txt',
      cwd: SLUG,
      timeoutMs: 10_000,
    });
    expect(restore.exitCode).toBe(0);
    const result = await sync();
    expect(result.digest).toBe(uploaded.digest);
    const base = tempDir('mirror-base-');
    writeTree(base, BASE);
    expect(snapshot(dir)).toEqual(snapshot(base));
  });

  it('refuses an incomplete change set and leaves the mirror as it was', async () => {
    const { dir, sandbox, sync, mirror } = await setup();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'first\n');
    const first = await sync();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'second\n');
    fs.writeFileSync(path.join(sandbox, 'huge.bin'), Buffer.alloc(17 * 1024 ** 2, 1));
    const refused = await sync().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MirrorRefusal);
    expect((refused as MirrorRefusal).kind).toBe('incomplete');
    expect((refused as Error).message).toMatch(
      /changes to group__app were not mirrored: .*huge\.bin.*Nothing was applied; the mirror keeps its last accepted state/,
    );
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('first\n');
    expect(await mirror.digest()).toBe(first.digest);
    expect(mirror.acceptedDigest()).toBe(first.digest);
  });

  it('refuses traversal, .git, a link out of the checkout and an exceeded bound, applying nothing', async () => {
    const { dir, sandbox, sync, mirror, daemonDigest } = await setup();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'accepted\n');
    const accepted = await sync();
    const before = snapshot(dir);
    const good = {
      kind: 'file',
      path: 'README.md',
      mode: '100644',
      contentB64: Buffer.from('never\n').toString('base64'),
    };
    const set = (files: unknown[], deleted: string[] = []) => ({
      files: [good, ...files],
      deleted,
      complete: true,
      omitted: [],
      reason: null,
      digest: 'f'.repeat(64),
    });
    const file = (p: string) => ({ ...good, path: p });
    const link = (p: string, target: string) => ({
      kind: 'symlink',
      path: p,
      mode: '120000',
      target,
    });
    const digest = await daemonDigest();
    const cases: Array<[string, unknown, RegExp]> = [
      ['traversal', set([file('../outside.txt')]), /path traversal/],
      ['an absolute path', set([file('/etc/passwd')]), /absolute paths/],
      ['.git', set([file('.git/config')]), /Git control data/],
      ['.git in another case', set([file('src/.GIT/hooks/x')]), /Git control data/],
      ['a deleted .git path', set([], ['.git/HEAD']), /Git control data/],
      ['a link out of the checkout', set([link('escape', '../../outside')]), /outside the tree/],
      ['a link into .git', set([link('peek', '.git')]), /outside the tree/],
      ['an absolute link', set([link('abs', '/etc')]), /absolute symbolic link/],
      [
        'a file below a link',
        set([link('lib', 'src'), file('lib/x.js')]),
        /conflicting changed entries/,
      ],
      [
        'a file below a mirror file',
        set([file('docs/guide.md/x')]),
        /docs\/guide\.md is a file in the mirror, not a directory/,
      ],
      [
        'a file below a mirror link',
        set([file('docs/link.md/x')]),
        /docs\/link\.md is a symlink in the mirror, not a directory/,
      ],
      [
        'a file below a link of the batch',
        set([link('doc', 'docs'), file('doc/x')]),
        /conflicting/,
      ],
      [
        'too many files',
        set(Array.from({ length: 2001 }, (_, i) => file(`many/${i}.txt`))),
        /file-count bound/,
      ],
      [
        'a file over the bound',
        set([
          {
            ...good,
            path: 'big.bin',
            contentB64: Buffer.alloc(16 * 1024 ** 2 + 3).toString('base64'),
          },
        ]),
        /per-file bound/,
      ],
      ['an unknown field', { ...set([]), extra: 1 }, /unexpected fields/],
    ];
    for (const [name, changes, reason] of cases) {
      const refused = await mirror.apply(changes, digest).catch((error: unknown) => error);
      expect(refused, name).toBeInstanceOf(MirrorRefusal);
      expect((refused as MirrorRefusal).kind, name).toBe('invalid');
      expect((refused as Error).message, name).toMatch(reason);
      expect(snapshot(dir), name).toEqual(before);
      expect(mirror.acceptedDigest(), name).toBe(accepted.digest);
    }
    expect(fs.existsSync(path.join(dir, '..', 'outside.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'many'))).toBe(false);
  });

  it('refuses a change set whose result differs from the daemon digest', async () => {
    const { dir, sandbox, mirror, client } = await setup();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'edited\n');
    const changes = await client.changes(SLUG);
    const before = snapshot(dir);
    const refused = await mirror.apply(changes, 'f'.repeat(64)).catch((error: unknown) => error);
    expect((refused as MirrorRefusal).kind).toBe('mismatch');
    expect((refused as Error).message).toMatch(/did not match the sandbox/);
    expect(snapshot(dir)).toEqual(before);
    expect(fs.existsSync(path.join(path.dirname(dir), '..', 'mirror', SLUG, 'batch'))).toBe(false);
  });

  it('leaves the last accepted mirror after a crash at any step, and after a failed one', async () => {
    let crashAt = 0;
    let crashCopy: string | null = null;
    let root = '';
    const ctx = await setup({
      onStep: (step) => {
        if (step !== crashAt) return;
        // The disk as a crash at this step leaves it, then the process "dies".
        crashCopy = tempDir('mirror-crash-');
        fs.cpSync(root, crashCopy, { recursive: true, verbatimSymlinks: true });
        throw new Error('simulated crash');
      },
    });
    root = ctx.root;
    fs.writeFileSync(path.join(ctx.sandbox, 'README.md'), 'accepted\n');
    const accepted = await ctx.sync();
    const acceptedTree = snapshot(ctx.dir);
    // A batch with every kind of operation.
    fs.writeFileSync(path.join(ctx.sandbox, 'README.md'), 'next\n');
    fs.rmSync(path.join(ctx.sandbox, 'src'), { recursive: true });
    writeTree(ctx.sandbox, { 'src/new.js': 'new\n' });
    fs.rmSync(path.join(ctx.sandbox, 'docs/guide.md'));
    writeTree(ctx.sandbox, { 'docs/guide.md/inner.md': 'now a directory\n' });
    fs.symlinkSync('src/new.js', path.join(ctx.sandbox, 'link.js'));
    let steps: number;
    for (crashAt = 1; ; crashAt += 1) {
      crashCopy = null;
      const refused = await ctx.sync().catch((error: unknown) => error);
      if (crashCopy === null) {
        // No step left to crash at: the batch went through.
        expect(refused).toMatchObject({ changed: 7 });
        steps = crashAt - 1;
        break;
      }
      // In process: rolled back at once.
      expect(refused, `step ${crashAt}`).toBeInstanceOf(MirrorRefusal);
      expect(snapshot(ctx.dir), `step ${crashAt}`).toEqual(acceptedTree);
      expect(ctx.mirror.acceptedDigest()).toBe(accepted.digest);
      // After a restart: the crashed disk recovers to the same.
      const copy = crashCopy as string;
      const restarted = new CheckoutMirror({
        slug: SLUG,
        dir: path.join(copy, 'checkouts', SLUG),
        stateDir: path.join(copy, 'mirror', SLUG),
      });
      expect(await restarted.digest(), `step ${crashAt}`).toBe(accepted.digest);
      expect(snapshot(path.join(copy, 'checkouts', SLUG)), `step ${crashAt}`).toEqual(acceptedTree);
      expect(fs.existsSync(path.join(copy, 'mirror', SLUG, 'batch'))).toBe(false);
    }
    expect(steps).toBeGreaterThan(8);
    expect(snapshot(ctx.dir)).toEqual({
      '.gitignore': '.env\nnode_modules/\n',
      'README.md': 'next\n',
      'docs/guide.md/inner.md': 'now a directory\n',
      'docs/link.md': '-> guide.md',
      'link.js': '-> src/new.js',
      'src/new.js': 'new\n',
    });
  });

  it('recovers a batch whose state was committed by keeping it', async () => {
    let root = '';
    let copy: string | null = null;
    const ctx = await setup();
    root = ctx.root;
    fs.writeFileSync(path.join(ctx.sandbox, 'README.md'), 'committed\n');
    const changes = await ctx.client.changes(SLUG);
    const digest = await ctx.daemonDigest();
    // Crash after the commit point: the batch directory is still there.
    const rm = fs.rmSync;
    const spy = (target: fs.PathLike, options?: fs.RmOptions) => {
      if (String(target).endsWith(`${SLUG}/batch`) && copy === null) {
        copy = tempDir('mirror-committed-');
        fs.cpSync(root, copy, { recursive: true, verbatimSymlinks: true });
      }
      return rm(target, options);
    };
    fs.rmSync = spy as typeof fs.rmSync;
    try {
      await ctx.mirror.apply(changes, digest);
    } finally {
      fs.rmSync = rm;
    }
    expect(copy).not.toBeNull();
    const crashed = copy as unknown as string;
    expect(fs.existsSync(path.join(crashed, 'mirror', SLUG, 'batch', 'journal.json'))).toBe(true);
    const restarted = new CheckoutMirror({
      slug: SLUG,
      dir: path.join(crashed, 'checkouts', SLUG),
      stateDir: path.join(crashed, 'mirror', SLUG),
    });
    expect(await restarted.digest()).toBe(digest);
    expect(fs.readFileSync(path.join(crashed, 'checkouts', SLUG, 'README.md'), 'utf8')).toBe(
      'committed\n',
    );
  });

  it('refuses every sync without an upload base, until it is rebaselined', async () => {
    const { mirror, sandbox, sync, uploaded } = await setup();
    mirror.invalidate();
    fs.writeFileSync(path.join(sandbox, 'README.md'), 'edited\n');
    await expect(sync()).rejects.toMatchObject({ kind: 'base' });
    expect(mirror.acceptedDigest()).toBeNull();
    mirror.rebaseline(uploaded.digest);
    await expect(sync()).resolves.toMatchObject({ changed: 1 });
  });
});
