import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTreeManifest,
  manifestDigest,
  validateWorkChanges,
} from '../../tree-transfer/src/transfer.js';
import {
  SANDBOX_CHANGE_BOUNDS,
  SANDBOX_TREE_POLICY,
  TREE_MEDIA_TYPE,
  type UploadResult,
  type WorkspaceReport,
} from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  encodeTree,
  finalLine,
  harness,
  rawStatus,
  upload,
  writeTree,
} from './helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

const SOURCE = {
  '.gitignore': '.env\nnode_modules/\ndist/\n',
  'package.json': '{"name":"demo"}\n',
  'src/index.ts': 'export const answer = 42;\n',
  'src/util/strings.ts': 'export const hello = "hi";\n',
  'docs/readme.md': '# Demo\n',
  'link-to-src': { link: 'src/index.ts' },
};

function source(root: string, name = 'src-tree', files: Parameters<typeof writeTree>[1] = SOURCE) {
  const dir = path.join(root, name);
  writeTree(dir, files);
  return dir;
}

async function workspace(daemon: Parameters<typeof call>[0]): Promise<WorkspaceReport> {
  return (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).toString('utf8');
}

describe('checkout uploads', () => {
  it('round-trips a tree and reports its digest', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = source(h.root);
    const reply = await upload(daemon, 'group__demo', dir);
    expect(reply.status).toBe(200);
    const result = finalLine(reply).result as UploadResult;
    const expected = manifestDigest(buildTreeManifest(dir, SANDBOX_TREE_POLICY));
    expect(result).toMatchObject({ digest: expected, files: 6, removed: 0 });

    const checkout = path.join(h.workspace, 'group__demo');
    expect(fs.readFileSync(path.join(checkout, 'src/util/strings.ts'), 'utf8')).toBe(
      SOURCE['src/util/strings.ts'],
    );
    expect(fs.readlinkSync(path.join(checkout, 'link-to-src'))).toBe('src/index.ts');
    expect(fs.statSync(path.join(checkout, 'package.json')).mode & 0o777).toBe(0o644);
    // The checkout is a repository whose HEAD is the upload and whose worktree is clean.
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(git(checkout, 'log', '--format=%s')).toBe(`sandbox upload ${expected}\n`);

    const report = await workspace(daemon);
    expect(report.checkouts).toEqual({ group__demo: { digest: expected } });
    expect(report.digestsPending).toBe(false);
  });

  it('reports the workspace shape', async () => {
    const daemon = await harness().start();
    const report = await workspace(daemon);
    expect(report).toEqual({
      freeBytes: expect.any(Number),
      networkStateReset: false,
      dockerStateReset: false,
      dockerReset: null,
      volumesReset: false,
      dockerStoreSuspect: false,
      digestsPending: false,
      checkouts: {},
    });
    expect(report.freeBytes).toBeGreaterThan(0);
  });

  it('replaces the transferable files exactly and keeps ignored ones', async () => {
    const h = harness();
    const daemon = await h.start();
    const first = source(h.root, 'v1', {
      ...SOURCE,
      'src/old.ts': 'old\n',
      'old-dir/nested/file.txt': 'gone\n',
    });
    await upload(daemon, 'demo', first);
    const checkout = path.join(h.workspace, 'demo');
    writeTree(checkout, {
      '.env': 'SECRET=1\n',
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
      'scratch.txt': 'an extra transferable file\n',
    });
    const second = source(h.root, 'v2', { ...SOURCE, 'src/new.ts': 'new\n' });
    const reply = await upload(daemon, 'demo', second);
    const result = finalLine(reply).result as UploadResult;
    // src/old.ts, old-dir/nested/file.txt and scratch.txt were transferable and are gone.
    expect(result.removed).toBe(3);
    expect(fs.existsSync(path.join(checkout, 'src/old.ts'))).toBe(false);
    expect(fs.existsSync(path.join(checkout, 'scratch.txt'))).toBe(false);
    expect(fs.existsSync(path.join(checkout, 'old-dir'))).toBe(false);
    expect(fs.readFileSync(path.join(checkout, 'src/new.ts'), 'utf8')).toBe('new\n');
    expect(fs.readFileSync(path.join(checkout, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(fs.existsSync(path.join(checkout, 'node_modules/pkg/index.js'))).toBe(true);
    const report = await workspace(daemon);
    expect(report.checkouts.demo?.digest).toBe(result.digest);
  });

  it('refuses traversal, reserved names and links as checkout names', async () => {
    const h = harness();
    const daemon = await h.start();
    const { bytes } = await encodeTree(source(h.root));
    for (const slug of ['.sandbox', '.home', '.tmp', '.git-deps', 'docker', 'a%2Fb']) {
      const reply = await call(daemon, 'PUT', `/v1/checkouts/${slug}/tree`, {
        raw: bytes,
        type: TREE_MEDIA_TYPE,
      });
      expect(reply.status, slug).toBe(400);
      expect((reply.body as { error: { code: string } }).error.code).toBe('invalid-slug');
    }
    // Dot segments, as a client could send them unnormalized (fetch would resolve them).
    for (const slug of ['.', '..', '%2e%2e', '.%2E']) {
      const route = `/v1/checkouts/${slug}/tree`;
      expect(await rawStatus(daemon, 'PUT', route, bytes, TREE_MEDIA_TYPE), slug).toBe(400);
    }
    // A link at the checkout's place is never written through.
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(h.workspace, 'linked'));
    const linked = await call(daemon, 'PUT', '/v1/checkouts/linked/tree', {
      raw: bytes,
      type: TREE_MEDIA_TYPE,
    });
    expect(finalLine(linked).error?.code).toBe('not-a-directory');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('refuses a tree with a link that leaves it, and leaves the checkout untouched', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const before = (await workspace(daemon)).checkouts.demo?.digest;
    const bad = source(h.root, 'bad', { 'a.txt': 'a\n', escape: { link: '../../etc/passwd' } });
    // buildTreeManifest refuses it, so craft the stream by hand.
    const target = '../../etc/passwd';
    const sha = (await import('node:crypto')).createHash('sha256').update(target).digest('hex');
    const aSha = (await import('node:crypto')).createHash('sha256').update('a\n').digest('hex');
    const manifest = {
      version: 2,
      root: 'checkout',
      totalBytes: 2 + target.length,
      files: [
        { kind: 'file', path: 'a.txt', mode: '100644', size: 2, sha256: aSha },
        {
          kind: 'symlink',
          path: 'escape',
          mode: '120000',
          target,
          size: target.length,
          sha256: sha,
        },
      ],
    };
    const stream = Buffer.from(`${JSON.stringify(manifest)}\na\n{"complete":true}\n`);
    const reply = await call(daemon, 'PUT', '/v1/checkouts/demo/tree', {
      raw: stream,
      type: TREE_MEDIA_TYPE,
    });
    expect(finalLine(reply).error?.code).toBe('invalid-tree');
    expect(fs.existsSync(path.join(h.workspace, 'demo', 'a.txt'))).toBe(false);
    expect((await workspace(daemon)).checkouts.demo?.digest).toBe(before);
    expect(fs.readdirSync(bad).sort()).toEqual(['a.txt', 'escape']);
  });

  it('refuses bytes after the completion frame, even in the same chunk', async () => {
    const h = harness();
    const daemon = await h.start();
    const { bytes } = await encodeTree(source(h.root));
    const reply = await call(daemon, 'PUT', '/v1/checkouts/demo/tree', {
      raw: Buffer.concat([bytes, Buffer.from('extra')]),
      type: TREE_MEDIA_TYPE,
    });
    expect(finalLine(reply).error).toEqual({
      code: 'invalid-tree',
      message: 'bytes after the completion frame',
    });
    expect(fs.existsSync(path.join(h.workspace, 'demo', 'package.json'))).toBe(false);
    expect((await workspace(daemon)).checkouts).toEqual({});
  });

  it('never applies a truncated or corrupted upload', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const checkout = path.join(h.workspace, 'demo');
    const { bytes } = await encodeTree(
      source(h.root, 'v2', { ...SOURCE, 'package.json': '{"name":"changed"}\n' }),
    );
    const truncated = await call(daemon, 'PUT', '/v1/checkouts/demo/tree', {
      raw: bytes.subarray(0, bytes.length - 30),
      type: TREE_MEDIA_TYPE,
    });
    expect(finalLine(truncated).error?.code).toBe('invalid-tree');
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.indexOf('{"name":"changed"}') + 3] = 0x41;
    const bad = await call(daemon, 'PUT', '/v1/checkouts/demo/tree', {
      raw: corrupted,
      type: TREE_MEDIA_TYPE,
    });
    expect(finalLine(bad).error?.code).toBe('invalid-tree');
    expect(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8')).toBe(
      SOURCE['package.json'],
    );
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
    expect(
      (await call(daemon, 'PUT', '/v1/checkouts/demo/tree', { raw: bytes, type: 'text/plain' }))
        .status,
    ).toBe(415);
  });
});

describe('tree digests', () => {
  it('change when a tracked file changes on disk with an unchanged index, and when an unignored file is added', async () => {
    const h = harness();
    const daemon = await h.start();
    const uploaded = (
      finalLine(await upload(daemon, 'demo', source(h.root))).result as UploadResult
    ).digest;
    const checkout = path.join(h.workspace, 'demo');
    const digest = async () => (await workspace(daemon)).checkouts.demo?.digest;
    expect(await digest()).toBe(uploaded);

    // An interrupted edit: the working tree changes, the index does not.
    const index = fs.readFileSync(path.join(checkout, '.git', 'index'));
    fs.writeFileSync(path.join(checkout, 'src/index.ts'), 'export const answer = 43;\n');
    const edited = await digest();
    expect(edited).not.toBe(uploaded);
    expect(fs.readFileSync(path.join(checkout, '.git', 'index')).equals(index)).toBe(true);

    // Ignored files change nothing; an unignored new file does.
    writeTree(checkout, { '.env': 'X=1\n', 'dist/out.js': 'built\n' });
    expect(await digest()).toBe(edited);
    writeTree(checkout, { 'src/added.ts': 'added\n' });
    const added = await digest();
    expect(added).not.toBe(edited);

    // Back to the uploaded content: the uploaded digest again.
    fs.writeFileSync(path.join(checkout, 'src/index.ts'), SOURCE['src/index.ts']);
    fs.rmSync(path.join(checkout, 'src/added.ts'));
    expect(await digest()).toBe(uploaded);
  });

  it('are computed in the background after a start over an existing workspace, reusing the hash cache', async () => {
    const h = harness();
    const first = await h.start();
    await upload(first, 'demo', source(h.root));
    await upload(first, 'other', source(h.root, 'other', { 'a.txt': 'a\n', 'b.txt': 'b\n' }));
    const uploaded = await workspace(first);
    await first.shutdown();

    fs.appendFileSync(path.join(h.workspace, 'demo', 'docs/readme.md'), 'changed\n');
    const second = await h.start();
    const during = await workspace(second);
    expect(during.digestsPending).toBe(true);
    expect(during.checkouts).toEqual({ demo: { digest: null }, other: { digest: null } });
    await second.digests;
    const after = await workspace(second);
    expect(after.digestsPending).toBe(false);
    expect(after.checkouts.other).toEqual(uploaded.checkouts.other);
    expect(after.checkouts.demo?.digest).not.toBe(uploaded.checkouts.demo?.digest);
    // Seven regular files were uploaded across both checkouts (the link is no file):
    // only the changed one was read again.
    expect(h.lines.filter((line) => line.event === 'digests-ready').at(-1)).toMatchObject({
      checkouts: 2,
      hashed: 1,
      reused: 6,
    });
    expect(fs.existsSync(path.join(h.workspace, '.sandbox', 'digest-cache'))).toBe(true);
  });
});

describe('changes', () => {
  it('returns the transferable changes since the last upload', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const checkout = path.join(h.workspace, 'demo');
    const none = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    expect(none.body).toEqual({
      files: [],
      deleted: [],
      complete: true,
      omitted: [],
      reason: null,
    });

    fs.writeFileSync(path.join(checkout, 'src/index.ts'), 'export const answer = 43;\n');
    fs.rmSync(path.join(checkout, 'docs/readme.md'));
    fs.writeFileSync(path.join(checkout, 'tool.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync('tool.sh', path.join(checkout, 'tool-link'));
    writeTree(checkout, { '.env': 'ignored\n' });
    const reply = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    const changes = validateWorkChanges(reply.body, SANDBOX_CHANGE_BOUNDS);
    expect(changes.deleted).toEqual(['docs/readme.md']);
    expect(changes.files.map((entry) => entry.path).sort()).toEqual([
      'src/index.ts',
      'tool-link',
      'tool.sh',
    ]);
    expect(changes.files.find((entry) => entry.path === 'tool.sh')).toMatchObject({
      kind: 'file',
      mode: '100755',
      contentB64: Buffer.from('#!/bin/sh\n').toString('base64'),
    });
    expect(changes.files.find((entry) => entry.path === 'tool-link')).toEqual({
      kind: 'symlink',
      path: 'tool-link',
      mode: '120000',
      target: 'tool.sh',
    });
    expect((await call(daemon, 'GET', '/v1/checkouts/missing/changes')).status).toBe(404);
  });

  it('comes back incomplete, with a reason, when a change cannot be returned', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    fs.symlinkSync('/etc/passwd', path.join(h.workspace, 'demo', 'absolute'));
    const reply = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    const changes = validateWorkChanges(reply.body, SANDBOX_CHANGE_BOUNDS);
    expect(changes).toMatchObject({ complete: false, files: [], deleted: [] });
    expect(changes.reason).toMatch(/absolute symbolic link/);
  });

  it('come back incomplete, never with a deletion, and the digest unknown, when a tracked file exists but cannot be read', async () => {
    const h = harness();
    const daemon = await h.start();
    const uploaded = finalLine(await upload(daemon, 'demo', source(h.root))).result as UploadResult;
    const checkout = path.join(h.workspace, 'demo');
    const broken = path.join(checkout, 'src/index.ts');
    const eio = (call: string) =>
      Object.assign(new Error(`EIO: i/o error, ${call} '${broken}'`), { code: 'EIO' });

    // The lstat fails (a damaged disk), the file is still there.
    const lstat = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      if (target === broken) throw eio('lstat');
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    const reply = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    const changes = validateWorkChanges(reply.body, SANDBOX_CHANGE_BOUNDS);
    expect(changes).toMatchObject({ complete: false, files: [], deleted: [] });
    expect(changes.reason).toBe('could not read src/index.ts: EIO');
    expect(changes.omitted).toEqual(['src/index.ts']);
    const report = await workspace(daemon);
    expect(report.digestsPending).toBe(false);
    expect(report.checkouts).toEqual({ demo: { digest: null } });
    expect(h.lines.filter((line) => line.event === 'digest-failed').at(-1)).toMatchObject({
      slug: 'demo',
      error: 'could not read src/index.ts: EIO',
    });
    spy.mockRestore();
    expect((await workspace(daemon)).checkouts.demo?.digest).toBe(uploaded.digest);

    // The content can't be read (an edited file, so its cached hash doesn't apply).
    fs.writeFileSync(broken, 'export const answer = 43;\n');
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(((target, ...rest) => {
      if (target === broken) return Promise.reject(eio('open'));
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    const unread = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    expect(validateWorkChanges(unread.body, SANDBOX_CHANGE_BOUNDS)).toMatchObject({
      complete: false,
      deleted: [],
      reason: 'could not read src/index.ts: EIO',
    });
    expect((await workspace(daemon)).checkouts).toEqual({ demo: { digest: null } });
    vi.restoreAllMocks();
    const readable = validateWorkChanges(
      (await call(daemon, 'GET', '/v1/checkouts/demo/changes')).body,
      SANDBOX_CHANGE_BOUNDS,
    );
    expect(readable).toMatchObject({ complete: true, deleted: [] });
    expect(readable.files.map((entry) => entry.path)).toEqual(['src/index.ts']);
  });
});
