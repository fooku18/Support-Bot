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
  ndjsonLines,
  rawStatus,
  swapBefore,
  swapBeforeListing,
  treeOf,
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

describe('checkout removal', () => {
  it('removes the directory and its upload state; the checkout is gone from the report and the file API', async () => {
    const h = harness();
    const daemon = await h.start();
    const dir = source(h.root);
    expect((await upload(daemon, 'group__demo', dir)).status).toBe(200);
    const checkout = path.join(h.workspace, 'group__demo');
    // What commands leave: an ignored directory and a file outside the transfer.
    fs.mkdirSync(path.join(checkout, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'node_modules/pkg/index.js'), 'x');
    const removed = await call(daemon, 'DELETE', '/v1/checkouts/group__demo');
    expect(removed.status).toBe(200);
    expect(finalLine(removed).result).toEqual({ removed: true });
    expect(fs.existsSync(checkout)).toBe(false);
    expect((await workspace(daemon)).checkouts).toEqual({});
    const read = await call(daemon, 'GET', '/v1/files/stat?path=group__demo/package.json');
    expect(read.status).toBe(404);
    expect(h.events()).toContain('checkout-removed');
    // Nothing left: a second removal removes nothing; an upload starts it again.
    expect(finalLine(await call(daemon, 'DELETE', '/v1/checkouts/group__demo')).result).toEqual({
      removed: false,
    });
    expect((await upload(daemon, 'group__demo', dir)).status).toBe(200);
    expect(Object.keys((await workspace(daemon)).checkouts)).toEqual(['group__demo']);
  });

  it('refuses reserved names and removes a link at the checkout’s place, never its target', async () => {
    const h = harness();
    const daemon = await h.start();
    for (const slug of ['.sandbox', '.home', 'docker', 'a%2Fb']) {
      const reply = await call(daemon, 'DELETE', `/v1/checkouts/${slug}`);
      expect(reply.status, slug).toBe(400);
    }
    expect(fs.existsSync(path.join(h.workspace, '.sandbox'))).toBe(true);
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept.txt'), 'kept');
    fs.symlinkSync(outside, path.join(h.workspace, 'linked'));
    const reply = await call(daemon, 'DELETE', '/v1/checkouts/linked');
    expect(finalLine(reply).result).toEqual({ removed: true });
    expect(fs.existsSync(path.join(h.workspace, 'linked'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'kept.txt'), 'utf8')).toBe('kept');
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
    // No racily-clean window: the files are seconds old at most.
    const first = await h.start({ digestRacyMs: 0 });
    await upload(first, 'demo', source(h.root));
    await upload(first, 'other', source(h.root, 'other', { 'a.txt': 'a\n', 'b.txt': 'b\n' }));
    const uploaded = await workspace(first);
    await first.shutdown();

    fs.appendFileSync(path.join(h.workspace, 'demo', 'docs/readme.md'), 'changed\n');
    const second = await h.start({ digestRacyMs: 0 });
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
  it('refuses staged acceptance recordings and preserves tracked scratch files', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(
      daemon,
      'demo',
      source(h.root, 'src-tree', { '.acceptance/original.txt': 'original' }),
    );
    const checkout = path.join(h.workspace, 'demo');
    writeTree(checkout, { '.acceptance/after.webm': 'recording' });
    git(checkout, 'add', '-f', '.acceptance/after.webm');
    const refused = { complete: false, files: [], deleted: [] };
    expect((await changesReply(daemon)).result).toMatchObject(refused);
    git(checkout, 'reset', '--', '.acceptance/after.webm');
    expect((await changesReply(daemon)).result).toMatchObject({
      complete: true,
      files: [],
      deleted: [],
    });
    fs.unlinkSync(path.join(checkout, '.acceptance/original.txt'));
    expect((await changesReply(daemon)).result).toMatchObject(refused);
  });

  it('returns the transferable changes since the last upload', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const checkout = path.join(h.workspace, 'demo');
    const none = await changesReply(daemon);
    expect(none.result).toEqual({
      files: [],
      deleted: [],
      complete: true,
      omitted: [],
      reason: null,
      digest: (await workspace(daemon)).checkouts.demo?.digest,
    });

    fs.writeFileSync(path.join(checkout, 'src/index.ts'), 'export const answer = 43;\n');
    fs.rmSync(path.join(checkout, 'docs/readme.md'));
    fs.writeFileSync(path.join(checkout, 'tool.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync('tool.sh', path.join(checkout, 'tool-link'));
    writeTree(checkout, { '.env': 'ignored\n' });
    // An acceptance flow's recording in the root's scratch directory never
    // transfers; the same name deeper in the tree does.
    writeTree(checkout, { '.acceptance/after.webm': 'video\n', 'src/.acceptance/x': 'x\n' });
    const changes = await changesOf(daemon);
    const report = await workspace(daemon);
    expect(report.digestsPending).toBe(false);
    expect(changes.digest).toBe(report.checkouts.demo?.digest);
    expect(changes.deleted).toEqual(['docs/readme.md']);
    expect(changes.files.map((entry) => entry.path).sort()).toEqual([
      'src/.acceptance/x',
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
    expect((await changesReply(daemon, 'missing')).error?.code).toBe('no-checkout');
  });

  it('keeps the connection alive while a slow walk and read run, then sends the result', async () => {
    const h = harness();
    const daemon = await h.start(); // keep-alive lines every 50 ms
    await upload(daemon, 'demo', source(h.root));
    const edited = path.join(h.workspace, 'demo', 'src/index.ts');
    fs.writeFileSync(edited, 'export const answer = 43;\n');
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target, ...rest) => {
      if (pinnedLeaf(target, edited)) await new Promise((resolve) => setTimeout(resolve, 300));
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    const reply = await call(daemon, 'GET', '/v1/checkouts/demo/changes');
    const lines = ndjsonLines(reply);
    expect(lines.slice(0, -1).length).toBeGreaterThan(2);
    expect(lines.slice(0, -1).every((line) => JSON.stringify(line) === '{}')).toBe(true);
    const changes = validateWorkChanges(finalLine(reply).result, SANDBOX_CHANGE_BOUNDS);
    expect(changes.files.map((entry) => entry.path)).toEqual(['src/index.ts']);
  });

  it('comes back incomplete, with a reason, when a change cannot be returned', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    fs.symlinkSync('/etc/passwd', path.join(h.workspace, 'demo', 'absolute'));
    const changes = await changesOf(daemon);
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
      if (pinnedLeaf(target, broken)) throw eio('lstat');
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    const changes = await changesOf(daemon);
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
      if (pinnedLeaf(target, broken)) return Promise.reject(eio('open'));
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    expect(await changesOf(daemon)).toMatchObject({
      complete: false,
      deleted: [],
      reason: 'could not read src/index.ts: EIO',
    });
    expect((await workspace(daemon)).checkouts).toEqual({ demo: { digest: null } });
    vi.restoreAllMocks();
    const readable = await changesOf(daemon);
    expect(readable).toMatchObject({ complete: true, deleted: [] });
    expect(readable.files.map((entry) => entry.path)).toEqual(['src/index.ts']);
  });
});

const readDescriptorLink = fs.readlinkSync;

/** Matches a leaf accessed through a pinned parent without resolving the leaf itself. */
function pinnedLeaf(target: unknown, expected: string): boolean {
  if (typeof target !== 'string' || path.basename(target) !== path.basename(expected)) {
    return false;
  }
  const parent = path.dirname(target);
  return (
    /^\/proc\/self\/fd\/\d+$/.test(parent) && readDescriptorLink(parent) === path.dirname(expected)
  );
}

/** An error as the file system raises it. */
function fsError(code: string, call: string, target: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${call} '${target}'`), { code });
}

/** The final line of `slug`'s changes answer (NDJSON). */
async function changesReply(daemon: Parameters<typeof call>[0], slug = 'demo') {
  const reply = await call(daemon, 'GET', `/v1/checkouts/${slug}/changes`);
  expect(reply.status).toBe(200);
  return finalLine(reply);
}

/** The changes of `slug`, validated as the agent validates them. */
async function changesOf(daemon: Parameters<typeof call>[0], slug = 'demo') {
  return validateWorkChanges((await changesReply(daemon, slug)).result, SANDBOX_CHANGE_BOUNDS);
}

/** The digest the mirror computes for `files` (the transfer module's own walk). */
function mirrorDigest(root: string, name: string, files: Parameters<typeof writeTree>[1]) {
  return manifestDigest(buildTreeManifest(source(root, name, files), SANDBOX_TREE_POLICY));
}

describe('a walk racing a writer', () => {
  it('reads a link replaced by a file between its lstat and readlink as that file, never as gone', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const link = path.join(h.workspace, 'demo', 'link-to-src');
    const readlink = fs.readlinkSync;
    let swapped = 0;
    vi.spyOn(fs, 'readlinkSync').mockImplementation(((target, options) => {
      if (pinnedLeaf(target, link) && swapped === 0) {
        swapped += 1;
        fs.rmSync(link);
        fs.writeFileSync(link, 'now a file\n');
      }
      return readlink(target, options as fs.BufferEncodingOption);
    }) as typeof fs.readlinkSync);
    const changes = await changesOf(daemon);
    expect(swapped).toBe(1);
    expect(changes).toMatchObject({ complete: true, deleted: [] });
    expect(changes.files).toEqual([
      {
        kind: 'file',
        path: 'link-to-src',
        mode: '100644',
        contentB64: Buffer.from('now a file\n').toString('base64'),
      },
    ]);
    vi.restoreAllMocks();
    expect((await workspace(daemon)).checkouts.demo?.digest).toBe(
      mirrorDigest(h.root, 'expected', { ...SOURCE, 'link-to-src': 'now a file\n' }),
    );
  });

  it('reads a file replaced by a link between its lstat and open as that link, never as gone', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const file = path.join(h.workspace, 'demo', 'src/index.ts');
    fs.writeFileSync(file, 'export const answer = 43;\n'); // no cached hash applies
    const open = fs.promises.open;
    let swapped = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(((target, ...rest) => {
      if (pinnedLeaf(target, file) && swapped === 0) {
        swapped += 1;
        fs.rmSync(file);
        fs.symlinkSync('util/strings.ts', file);
      }
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    const changes = await changesOf(daemon);
    expect(swapped).toBe(1);
    expect(changes).toMatchObject({ complete: true, deleted: [] });
    expect(changes.files).toEqual([
      { kind: 'symlink', path: 'src/index.ts', mode: '120000', target: 'util/strings.ts' },
    ]);
    vi.restoreAllMocks();
    expect((await workspace(daemon)).checkouts.demo?.digest).toBe(
      mirrorDigest(h.root, 'expected', { ...SOURCE, 'src/index.ts': { link: 'util/strings.ts' } }),
    );
  });

  it('comes back incomplete, never with a deletion, when a path keeps changing type', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const file = path.join(h.workspace, 'demo', 'src/index.ts');
    fs.writeFileSync(file, 'export const answer = 43;\n');
    const open = fs.promises.open;
    let attempts = 0;
    // Every open finds a link where the lstat found a file.
    vi.spyOn(fs.promises, 'open').mockImplementation(((target, ...rest) => {
      if (!pinnedLeaf(target, file)) return open(target, ...rest);
      attempts += 1;
      return Promise.reject(fsError('ELOOP', 'open', file));
    }) as typeof fs.promises.open);
    const changes = await changesOf(daemon);
    expect(changes).toMatchObject({
      complete: false,
      deleted: [],
      reason: 'could not read src/index.ts: changed while reading',
    });
    expect(attempts).toBe(3);
    expect((await workspace(daemon)).checkouts).toEqual({ demo: { digest: null } });
  });

  it('never blocks on a FIFO put in place of a file between its lstat and open', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const file = path.join(h.workspace, 'demo', 'docs/readme.md');
    fs.writeFileSync(file, '# Changed\n');
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(((target, ...rest) => {
      if (pinnedLeaf(target, file) && fs.lstatSync(file).isFile()) {
        fs.rmSync(file);
        execFileSync('mkfifo', [file]);
      }
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    // A FIFO is nothing transferable: the file is gone.
    const changes = await changesOf(daemon);
    expect(changes).toMatchObject({ complete: true, files: [], deleted: ['docs/readme.md'] });
  });
});

describe('the hash cache', () => {
  it('never takes the upload manifest for a file a command rewrote after placement', async () => {
    const h = harness();
    const daemon = await h.start({ digestRacyMs: 0 });
    const target = path.join(h.workspace, 'demo', 'src/index.ts');
    const rename = fs.renameSync;
    // A formatter rewrites the file (same size) right after the upload placed it
    // (by its name in its pinned parent, `/proc/self/fd/<fd>/index.ts`).
    vi.spyOn(fs, 'renameSync').mockImplementation(((from, to) => {
      rename(from, to);
      if (String(to).endsWith('/index.ts')) fs.writeFileSync(target, 'export const answer = 99;\n');
    }) as typeof fs.renameSync);
    const uploaded = finalLine(await upload(daemon, 'demo', source(h.root))).result as UploadResult;
    vi.restoreAllMocks();
    const expected = mirrorDigest(h.root, 'expected', {
      ...SOURCE,
      'src/index.ts': 'export const answer = 99;\n',
    });
    expect(expected).not.toBe(uploaded.digest);
    // The first walk and the cached walks after it see the rewritten file.
    for (let i = 0; i < 3; i += 1) {
      expect((await workspace(daemon)).checkouts.demo?.digest).toBe(expected);
    }
    const changes = await changesOf(daemon);
    expect(changes.files.map((entry) => entry.path)).toEqual(['src/index.ts']);
  });

  it('never caches a file changed within the racily-clean window of its read', async () => {
    const h = harness();
    const first = await h.start(); // the default window (2 s)
    await upload(first, 'demo', source(h.root));
    await workspace(first);
    await first.shutdown();
    const second = await h.start();
    await second.digests;
    // Every file was written moments ago: none of them was cached, all are read again.
    expect(h.lines.filter((line) => line.event === 'digests-ready').at(-1)).toMatchObject({
      hashed: 5,
      reused: 0,
    });
  });
});

describe('changed file contents', () => {
  it('come back incomplete, reading at most one byte past the size, when a file grows past the bounds while it is read', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const file = path.join(h.workspace, 'demo', 'src/index.ts');
    const edited = 'export const answer = 43;\n';
    fs.writeFileSync(file, edited);
    const open = fs.promises.open;
    let opens = 0;
    let bytesRead = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target, ...rest) => {
      const handle = await open(target, ...rest);
      // The first open hashes it for the walk; the second reads the content.
      if (!pinnedLeaf(target, file) || (opens += 1) !== 2) return handle;
      const read = handle.read.bind(handle) as (
        ...args: unknown[]
      ) => Promise<fs.promises.FileReadResult<Buffer>>;
      Object.assign(handle, {
        read: async (...args: unknown[]) => {
          if (bytesRead === 0) {
            // A build writes far beyond the bounds while the daemon reads.
            fs.appendFileSync(file, Buffer.alloc(SANDBOX_CHANGE_BOUNDS.maxFileBytes, 0x61));
          }
          const result = await read(...args);
          bytesRead += result.bytesRead;
          return result;
        },
      });
      return handle;
    }) as typeof fs.promises.open);
    const changes = await changesOf(daemon);
    expect(changes).toMatchObject({
      complete: false,
      files: [],
      deleted: [],
      reason: 'changed files exceed the size bounds at src/index.ts',
    });
    expect(bytesRead).toBeLessThanOrEqual(Buffer.byteLength(edited) + 1);
  });

  it('come back incomplete when a file changed between the walk and the read', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const file = path.join(h.workspace, 'demo', 'src/index.ts');
    fs.writeFileSync(file, 'export const answer = 43;\n');
    const open = fs.promises.open;
    let opens = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(((target, ...rest) => {
      if (pinnedLeaf(target, file) && (opens += 1) === 2) {
        fs.writeFileSync(file, 'export const answer = 44;\n');
      }
      return open(target, ...rest);
    }) as typeof fs.promises.open);
    expect(await changesOf(daemon)).toMatchObject({
      complete: false,
      files: [],
      deleted: [],
      reason: 'could not read src/index.ts: changed while reading',
    });
  });
});

/** The source tree without `docs/readme.md`: an upload of it removes that file. */
function withoutReadme(): Parameters<typeof writeTree>[1] {
  return Object.fromEntries(Object.entries(SOURCE).filter(([name]) => name !== 'docs/readme.md'));
}

describe('uploads over a file that cannot be inspected', () => {
  it('fail before anything changes, keeping the previous upload as the base', async () => {
    const h = harness();
    const daemon = await h.start();
    const first = finalLine(await upload(daemon, 'demo', source(h.root))).result as UploadResult;
    const checkout = path.join(h.workspace, 'demo');
    const head = git(checkout, 'rev-parse', 'main');
    const obsolete = path.join(checkout, 'docs/readme.md');
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      if (pinnedLeaf(target, obsolete)) throw fsError('EIO', 'lstat', obsolete);
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    const rest = withoutReadme();
    const reply = await upload(
      daemon,
      'demo',
      source(h.root, 'v2', { ...rest, 'new.txt': 'new\n' }),
    );
    expect(finalLine(reply)).toEqual({
      error: { code: 'unreadable-path', message: 'could not read docs/readme.md: EIO' },
    });
    vi.restoreAllMocks();
    // Untouched: the file, main, the index and the base of changes.
    expect(fs.readFileSync(obsolete, 'utf8')).toBe(SOURCE['docs/readme.md']);
    expect(fs.existsSync(path.join(checkout, 'new.txt'))).toBe(false);
    expect(git(checkout, 'rev-parse', 'main')).toBe(head);
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(await changesOf(daemon)).toMatchObject({ complete: true, files: [], deleted: [] });
    expect((await workspace(daemon)).checkouts.demo?.digest).toBe(first.digest);
  });

  it('fail when the file becomes uninspectable during the replacement, putting main back', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const checkout = path.join(h.workspace, 'demo');
    const head = git(checkout, 'rev-parse', 'main');
    const obsolete = path.join(checkout, 'docs/readme.md');
    const lstat = fs.lstatSync;
    // The check before the commit passes; the removal's own inspection fails.
    let inspections = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      if (pinnedLeaf(target, obsolete) && (inspections += 1) === 2) {
        throw fsError('EIO', 'lstat', obsolete);
      }
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    const rest = withoutReadme();
    const reply = await upload(daemon, 'demo', source(h.root, 'v2', rest));
    expect(finalLine(reply).error?.code).toBe('unreadable-path');
    vi.restoreAllMocks();
    expect(git(checkout, 'rev-parse', 'main')).toBe(head);
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(await changesOf(daemon)).toMatchObject({ complete: true, files: [], deleted: [] });
    expect(h.events()).toContain('upload-failed');
  });
});

describe('a long walk', () => {
  it('gives the event loop a turn between the cached files it stats', async () => {
    const h = harness();
    const daemon = await h.start({ digestRacyMs: 0 });
    const generated = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`gen/f${i}.txt`, `${i}\n`]),
    );
    await upload(daemon, 'demo', source(h.root, 'src-tree', { ...SOURCE, ...generated }));
    expect(await changesOf(daemon)).toMatchObject({ complete: true, files: [], deleted: [] });

    let turns = 0;
    let counting = true;
    const tick = () => {
      turns += 1;
      if (counting) setImmediate(tick);
    };
    setImmediate(tick);
    let clock = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
    const lstat = fs.lstatSync;
    const turnsAtStat: number[] = [];
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      const name = path.basename(String(target));
      if (
        /^f\d+\.txt$/.test(name) &&
        pinnedLeaf(target, path.join(h.workspace, 'demo/gen', name))
      ) {
        turnsAtStat.push(turns);
      }
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    try {
      expect(await changesOf(daemon)).toMatchObject({ complete: true, files: [], deleted: [] });
    } finally {
      counting = false;
    }
    expect(turnsAtStat.length).toBeGreaterThanOrEqual(200);
    expect(new Set(turnsAtStat).size).toBeGreaterThan(100);
  });
});

describe("a walk's pinned parents", () => {
  it('opens a parent its files share once per walk', async () => {
    const h = harness();
    const daemon = await h.start({ digestRacyMs: 0 });
    const generated = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`gen/deep/f${i}.txt`, `${i}\n`]),
    );
    await upload(daemon, 'demo', source(h.root, 'src-tree', { ...SOURCE, ...generated }));
    await workspace(daemon);
    const openSync = fs.openSync;
    let opened = 0;
    vi.spyOn(fs, 'openSync').mockImplementation(((target, ...rest) => {
      if (pinnedLeaf(target, path.join(h.workspace, 'demo/gen/deep'))) opened += 1;
      return openSync(target, ...rest);
    }) as typeof fs.openSync);
    expect(await changesOf(daemon)).toMatchObject({ complete: true, files: [], deleted: [] });
    expect(opened).toBe(1);
  });

  async function swapSrcDuringWalk(replace: (src: string, root: string) => void) {
    const h = harness();
    const daemon = await h.start({ digestRacyMs: 0 });
    await upload(daemon, 'demo', source(h.root));
    await workspace(daemon);
    const checkout = path.join(h.workspace, 'demo');
    const lstat = fs.lstatSync;
    let swapped = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      const result = lstat(target, options);
      if (pinnedLeaf(target, path.join(checkout, 'src/index.ts')) && swapped === 0) {
        swapped += 1;
        fs.rmSync(path.join(checkout, 'src'), { recursive: true });
        replace(path.join(checkout, 'src'), h.root);
      }
      return result;
    }) as typeof fs.lstatSync);
    const changes = await changesOf(daemon);
    expect(swapped).toBe(1);
    return { changes };
  }

  it('resolves again from the checkout when a parent it pinned is replaced during the walk', async () => {
    const { changes } = await swapSrcDuringWalk((src) =>
      writeTree(src, { 'index.ts': 'export const answer = 42;\n', 'util/strings.ts': 'new\n' }),
    );
    expect(changes).toMatchObject({ complete: true, deleted: [] });
    expect(changes.files).toEqual([
      {
        kind: 'file',
        path: 'src/util/strings.ts',
        mode: '100644',
        contentB64: Buffer.from('new\n').toString('base64'),
      },
    ]);
  });

  it('never follows a parent a command replaces by a link during the walk', async () => {
    const { changes } = await swapSrcDuringWalk((src, root) => {
      const outside = path.join(root, 'outside');
      writeTree(outside, { 'index.ts': 'secret\n', 'util/strings.ts': 'secret\n' });
      fs.symlinkSync(outside, src);
    });
    expect(changes).toMatchObject({ complete: true, files: [], deleted: ['src/util/strings.ts'] });
  });

  it('leaves no descriptor open after its walks', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    await workspace(daemon);
    const open = () =>
      fs.readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readDescriptorLink(`/proc/self/fd/${fd}`).startsWith(h.workspace);
        } catch {
          return false;
        }
      }).length;
    const before = open();
    fs.writeFileSync(path.join(h.workspace, 'demo', 'src/util/strings.ts'), 'changed\n');
    await changesOf(daemon);
    await workspace(daemon);
    const smaller = Object.fromEntries(
      Object.entries(SOURCE).filter(([name]) => name !== 'docs/readme.md'),
    );
    await upload(daemon, 'demo', source(h.root, 'src-tree-2', smaller));
    expect(fs.existsSync(path.join(h.workspace, 'demo', 'docs/readme.md'))).toBe(false);
    expect(open()).toBe(before);
  });
});

describe('checkout names', () => {
  it('keep __proto__ and constructor as own keys in uploads, pending and completed reports', async () => {
    const h = harness();
    const first = await h.start({ digestRacyMs: 0 });
    const digests: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const slug of ['__proto__', 'constructor']) {
      const reply = await upload(first, slug, source(h.root, `src-${slug}`));
      digests[slug] = (finalLine(reply).result as UploadResult).digest;
    }
    const keys = (report: WorkspaceReport) => Object.keys(report.checkouts).sort();
    const done = await call(first, 'GET', '/v1/workspace');
    expect(done.text).toContain(`"__proto__":{"digest":"${digests.__proto__}"}`);
    const report = done.body as WorkspaceReport;
    expect(keys(report)).toEqual(['__proto__', 'constructor']);
    expect(Object.hasOwn(report.checkouts, '__proto__')).toBe(true);
    expect(report.checkouts.__proto__).toEqual({ digest: digests.__proto__ });
    expect(report.checkouts.constructor).toEqual({ digest: digests.constructor });
    fs.writeFileSync(path.join(h.workspace, '__proto__', 'added.txt'), 'added\n');
    expect((await changesOf(first, '__proto__')).files.map((entry) => entry.path)).toEqual([
      'added.txt',
    ]);
    await first.shutdown();

    const second = await h.start({ digestRacyMs: 0 });
    const pending = await call(second, 'GET', '/v1/workspace');
    expect(pending.text).toContain('"__proto__":{"digest":null}');
    expect(keys(pending.body as WorkspaceReport)).toEqual(['__proto__', 'constructor']);
    await second.digests;
    const after = (await workspace(second)).checkouts;
    expect(Object.hasOwn(after, '__proto__')).toBe(true);
    expect(after.__proto__?.digest).not.toBe(digests.__proto__);
    expect(after.constructor).toEqual({ digest: digests.constructor });
  });
});

describe('a checkout that cannot be inspected', () => {
  it('stays in the report with an unknown digest, never dropped', async () => {
    const h = harness();
    const daemon = await h.start();
    await upload(daemon, 'demo', source(h.root));
    const dir = path.join(h.workspace, 'demo');
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target, options) => {
      if (target === dir) throw fsError('EIO', 'lstat', dir);
      return lstat(target, options);
    }) as typeof fs.lstatSync);
    const report = await workspace(daemon);
    expect(report.checkouts).toEqual({ demo: { digest: null } });
    expect(report.digestsPending).toBe(false);
    expect((await changesReply(daemon)).error?.code).toBe('internal');
  });
});

describe('a checkout listing that fails once', () => {
  /** Fails the next listing of the upload state directory with `EIO`; returns the failure count. */
  function failListingOnce(h: ReturnType<typeof harness>): () => number {
    const stateDir = path.join(h.workspace, '.sandbox', 'checkouts');
    const readdir = fs.readdirSync;
    let failures = 0;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target, options) => {
      if (target === stateDir && failures === 0) {
        failures += 1;
        throw fsError('EIO', 'scandir', stateDir);
      }
      return Reflect.apply(readdir, fs, [target, options]) as unknown;
    }) as typeof fs.readdirSync);
    return () => failures;
  }

  const edited = { ...SOURCE, 'docs/readme.md': '# Demo\nedited\n' };

  it('at the start: the background pass is logged as failed and the next request walks', async () => {
    const h = harness();
    const first = await h.start({ digestRacyMs: 0 });
    await upload(first, 'demo', source(h.root));
    await first.shutdown();
    fs.writeFileSync(path.join(h.workspace, 'demo', 'docs/readme.md'), edited['docs/readme.md']);

    const failures = failListingOnce(h);
    const second = await h.start({ digestRacyMs: 0 });
    await second.digests; // settles, never rejects
    expect(failures()).toBe(1);
    expect(h.lines.find((line) => line.event === 'digests-failed')).toMatchObject({
      error: expect.stringContaining('EIO') as unknown,
    });
    const report = await workspace(second);
    expect(report.digestsPending).toBe(false);
    expect(report.checkouts).toEqual({ demo: { digest: mirrorDigest(h.root, 'v2', edited) } });
  });

  it('after the start: fails that request only, and the next request walks again', async () => {
    const h = harness();
    const daemon = await h.start({ digestRacyMs: 0 });
    await upload(daemon, 'demo', source(h.root));
    await daemon.digests;
    expect((await workspace(daemon)).digestsPending).toBe(false);

    const failures = failListingOnce(h);
    const failed = await call(daemon, 'GET', '/v1/workspace');
    expect(failed.status).toBe(500);
    expect(failures()).toBe(1);
    fs.writeFileSync(path.join(h.workspace, 'demo', 'docs/readme.md'), edited['docs/readme.md']);
    const reply = await call(daemon, 'GET', '/v1/workspace');
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      digestsPending: false,
      checkouts: { demo: { digest: mirrorDigest(h.root, 'v2', edited) } },
    });
  });
});

describe('an upload whose checkout a command changes during the removal', () => {
  it('never removes through a parent replaced by a link between two removals', async () => {
    const h = harness();
    const daemon = await h.start();
    const files = { 'keep.txt': 'keep\n', 'a/one': 'one\n', 'a/two': 'two\n' };
    await upload(daemon, 'demo', source(h.root, 'v1', files));
    const checkout = path.join(h.workspace, 'demo');
    const head = git(checkout, 'rev-parse', 'main');
    const stateDir = path.join(h.workspace, '.sandbox', 'checkouts');
    const state = () =>
      fs.readdirSync(stateDir).map((name) => fs.readFileSync(path.join(stateDir, name), 'utf8'));
    const baseline = state();
    // A directory outside the checkout with a file of the same name.
    const outside = path.join(h.root, 'outside');
    writeTree(outside, { two: 'outside\n' });
    let swapped = 0;
    // A build replaces `a` with a link to `outside` right after the first removal.
    for (const name of ['rmSync', 'unlinkSync'] as const) {
      const original = fs[name] as (...args: unknown[]) => void;
      vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        original(...args);
        if (String(args[0]).endsWith('/one') && swapped === 0) {
          swapped += 1;
          fs.renameSync(path.join(checkout, 'a'), path.join(h.root, 'moved-a'));
          fs.symlinkSync(outside, path.join(checkout, 'a'));
        }
      }) as never);
    }
    const reply = await upload(daemon, 'demo', source(h.root, 'v2', { 'keep.txt': 'keep\n' }));
    vi.restoreAllMocks();
    expect(swapped).toBe(1);
    expect(finalLine(reply)).toEqual({
      error: { code: 'unsafe-path', message: 'a parent of a/two changed during the upload' },
    });
    // The linked file survives; main and the upload state are the previous upload's.
    expect(fs.readFileSync(path.join(outside, 'two'), 'utf8')).toBe('outside\n');
    expect(git(checkout, 'rev-parse', 'main')).toBe(head);
    expect(state()).toEqual(baseline);
  });

  it('never rolls back in a repository that replaced the checkout during a first upload', async () => {
    const h = harness();
    const daemon = await h.start();
    const checkout = path.join(h.workspace, 'demo');
    const chmod = fs.chmodSync;
    let replacedHead = '';
    // A build replaces the whole checkout with another repository right
    // before the first file is placed.
    vi.spyOn(fs, 'chmodSync').mockImplementation(((target, mode) => {
      chmod(target, mode);
      if (replacedHead === '' && fs.existsSync(path.join(checkout, '.git'))) {
        fs.renameSync(checkout, path.join(h.root, 'moved-demo'));
        fs.mkdirSync(checkout);
        git(checkout, 'init', '-q', '-b', 'main');
        fs.writeFileSync(path.join(checkout, 'other.txt'), 'other\n');
        git(checkout, 'add', 'other.txt');
        git(
          checkout,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.com',
          'commit',
          '-qm',
          'other',
        );
        replacedHead = git(checkout, 'rev-parse', 'main');
      }
    }) as typeof fs.chmodSync);
    const reply = await upload(daemon, 'demo', source(h.root, 'v1', { 'a.txt': 'a\n' }));
    vi.restoreAllMocks();
    expect(replacedHead).not.toBe('');
    expect((finalLine(reply) as { error?: { code: string } }).error?.code).toBe('unsafe-path');
    // The replacement repository keeps its ref; the rollback was skipped.
    expect(git(checkout, 'rev-parse', 'main')).toBe(replacedHead);
    expect(h.lines.some((line) => line.event === 'upload-restore-skipped')).toBe(true);
  });
});

describe('an upload whose repository a command replaces', () => {
  it("never rolls back in a .git that replaced the upload's own", async () => {
    const h = harness();
    const daemon = await h.start();
    const checkout = path.join(h.workspace, 'demo');
    const chmod = fs.chmodSync;
    let replacedHead = '';
    // After the commit, a build moves the checkout's .git away and creates
    // another repository in its place (same checkout directory); then a
    // placement fails.
    vi.spyOn(fs, 'chmodSync').mockImplementation(((target, mode) => {
      chmod(target, mode);
      if (replacedHead !== '') return;
      fs.renameSync(path.join(checkout, '.git'), path.join(h.root, 'moved-git'));
      git(checkout, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(checkout, 'other.txt'), 'other\n');
      git(checkout, 'add', 'other.txt');
      git(
        checkout,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'commit',
        '-qm',
        'other',
      );
      replacedHead = git(checkout, 'rev-parse', 'main');
      throw Object.assign(new Error('EIO: i/o error, chmod'), { code: 'EIO' });
    }) as typeof fs.chmodSync);
    const reply = await upload(daemon, 'demo', source(h.root, 'v1', { 'a.txt': 'a\n' }));
    vi.restoreAllMocks();
    expect(replacedHead).not.toBe('');
    expect((finalLine(reply) as { error?: { code: string } }).error?.code).toBe('internal');
    // The other repository keeps its main; the rollback was skipped.
    expect(git(checkout, 'rev-parse', 'main')).toBe(replacedHead);
    expect(h.lines).toContainEqual(
      expect.objectContaining({ event: 'upload-restore-skipped', slug: 'demo' }),
    );
  });
});

describe('an upload whose intermediate directory a command swaps for a link', () => {
  /**
   * A checkout uploaded from `v1` and a directory outside it holding
   * `outside`; `linkAway` is the command: it moves the checkout's `a` to
   * `moved-a` (inside the checkout) and puts a link to the outside
   * directory in its place.
   */
  async function racing(v1: Parameters<typeof writeTree>[1], outside: Record<string, string>) {
    const h = harness();
    const daemon = await h.start();
    expect(finalLine(await upload(daemon, 'demo', source(h.root, 'v1', v1))).result).toBeDefined();
    const checkout = path.join(h.workspace, 'demo');
    const elsewhere = path.join(h.root, 'outside');
    writeTree(elsewhere, outside);
    const linkAway = () => {
      fs.renameSync(path.join(checkout, 'a'), path.join(checkout, 'moved-a'));
      fs.symlinkSync(elsewhere, path.join(checkout, 'a'));
    };
    return { h, daemon, checkout, elsewhere, before: treeOf(elsewhere), linkAway };
  }

  const named = (name: string) => (target: string) => path.basename(target) === name;

  it('places a file in the parent it opened when a parent becomes a link right before the rename', async () => {
    const { h, daemon, checkout, elsewhere, before, linkAway } = await racing(
      { 'keep.txt': 'keep\n', 'a/b/old.txt': 'old\n' },
      { 'b/mine.txt': 'mine\n' },
    );
    const swapped = swapBefore([['renameSync', 1]], named('new.txt'), linkAway);
    const reply = await upload(
      daemon,
      'demo',
      source(h.root, 'v2', {
        'keep.txt': 'keep\n',
        'a/b/old.txt': 'old\n',
        'a/b/new.txt': 'new\n',
      }),
    );
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    // It went into the directory the upload had opened, which the command moved.
    expect(finalLine(reply).result).toBeDefined();
    expect(fs.readFileSync(path.join(checkout, 'moved-a/b/new.txt'), 'utf8')).toBe('new\n');
  });

  it('removes a directory in the way through the parent it opened when a parent becomes a link', async () => {
    const { h, daemon, checkout, elsewhere, before, linkAway } = await racing(
      { '.gitignore': '*.log\n', 'keep.txt': 'keep\n', 'a/b/x/inner.txt': 'inner\n' },
      { 'b/x/precious.txt': 'precious\n' },
    );
    // A build left an ignored file, so `a/b/x` is still a directory when the file replaces it.
    fs.writeFileSync(path.join(checkout, 'a/b/x/build.log'), 'log\n');
    const swapped = swapBefore(
      [
        ['rmSync', 0],
        ['unlinkSync', 0],
      ],
      named('x'),
      linkAway,
    );
    const reply = await upload(
      daemon,
      'demo',
      source(h.root, 'v2', { '.gitignore': '*.log\n', 'keep.txt': 'keep\n', 'a/b/x': 'file\n' }),
    );
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply).result).toBeDefined();
    expect(fs.readFileSync(path.join(checkout, 'moved-a/b/x'), 'utf8')).toBe('file\n');
  });

  it('removes an obsolete file through the parent it opened when a parent becomes a link', async () => {
    const { h, daemon, checkout, elsewhere, before, linkAway } = await racing(
      { 'keep.txt': 'keep\n', 'a/b/old.txt': 'old\n' },
      { 'b/old.txt': 'precious\n' },
    );
    const swapped = swapBefore(
      [
        ['rmSync', 0],
        ['unlinkSync', 0],
      ],
      named('old.txt'),
      linkAway,
    );
    const reply = await upload(daemon, 'demo', source(h.root, 'v2', { 'keep.txt': 'keep\n' }));
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply).result).toMatchObject({ removed: 1 });
    // The emptied directories went from the moved tree; the link stays.
    expect(fs.readdirSync(path.join(checkout, 'moved-a'))).toEqual([]);
    expect(fs.lstatSync(path.join(checkout, 'a')).isSymbolicLink()).toBe(true);
  });

  it('removes an emptied directory through the parent it opened when that parent becomes a link', async () => {
    const { h, daemon, checkout, elsewhere, linkAway } = await racing(
      { 'keep.txt': 'keep\n', 'a/b/old.txt': 'old\n' },
      { 'other.txt': 'other\n' },
    );
    fs.mkdirSync(path.join(elsewhere, 'b'));
    const before = treeOf(elsewhere);
    const swapped = swapBefore([['rmdirSync', 0]], named('b'), linkAway);
    const reply = await upload(daemon, 'demo', source(h.root, 'v2', { 'keep.txt': 'keep\n' }));
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply).result).toMatchObject({ removed: 1 });
    expect(fs.readdirSync(path.join(checkout, 'moved-a'))).toEqual([]);
  });

  it('DELETE /v1/checkouts/<slug> never lists or removes through a directory swapped for a link', async () => {
    const { daemon, checkout, elsewhere, before, linkAway } = await racing(
      { 'keep.txt': 'keep\n', 'a/b/old.txt': 'old\n' },
      { 'victim.txt': 'precious\n', 'b/old.txt': 'precious\n' },
    );
    // The command swaps `a` right before the removal lists it.
    const hook = swapBeforeListing(path.join(checkout, 'a'), linkAway);
    let reply: Awaited<ReturnType<typeof call>>;
    try {
      reply = await call(daemon, 'DELETE', '/v1/checkouts/demo');
    } finally {
      hook.restore();
    }
    expect(hook.swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply)).toEqual({ result: { removed: true } });
    expect(fs.existsSync(checkout)).toBe(false);
  });
});

describe('the longest checkout name', () => {
  it('uploads, reports and answers changes for a 255-character slug, and refuses 256', async () => {
    const h = harness();
    const daemon = await h.start();
    const slug = `s${'x'.repeat(254)}`;
    const first = source(h.root);
    const reply = await upload(daemon, slug, first);
    const result = finalLine(reply).result as UploadResult;
    expect(result).toMatchObject({ files: 6, removed: 0 });
    // A second upload replaces the state written by the first.
    const again = await upload(daemon, slug, source(h.root, 'v2', withoutReadme()));
    expect(finalLine(again).result).toMatchObject({ files: 5, removed: 1 });
    fs.writeFileSync(path.join(h.workspace, slug, 'added.txt'), 'added\n');
    expect((await changesOf(daemon, slug)).files.map((entry) => entry.path)).toEqual(['added.txt']);
    const report = await workspace(daemon);
    expect(Object.keys(report.checkouts)).toEqual([slug]);
    expect(typeof report.checkouts[slug]?.digest).toBe('string');

    const tooLong = await upload(daemon, `${slug}x`, first);
    expect(tooLong.status).toBe(400);
    expect((tooLong.body as { error: { code: string } }).error.code).toBe('invalid-slug');
  });
});
