import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Daemon } from '../src/daemon.js';
import { nodeResetFs, type ResetFs } from '../src/docker/reset.js';
import {
  FILE_MEDIA_TYPE,
  FILE_MTIME_HEADER,
  SANDBOX_COPY_MAX_BYTES,
  SANDBOX_COPY_MAX_DEPTH,
  SANDBOX_FILE_MAX_BYTES,
  SANDBOX_LIST_MAX_ENTRIES,
  type FileInfo,
  type GrepResult,
  type ListResult,
  type WorkspaceReport,
} from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  eventually,
  finalLine,
  harness,
  TOKEN,
  upload,
  writeTree,
  type Harness,
  type Reply,
} from './helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

const q = (params: Record<string, string | number | boolean>) =>
  new URLSearchParams(
    Object.entries(params).map(([key, value]) => [
      key,
      typeof value === 'boolean' ? (value ? '1' : '0') : String(value),
    ]),
  ).toString();

/** A daemon with checkout `demo` uploaded from `files`. */
async function withCheckout(
  files: Record<string, string | { link: string }> = { 'README.md': 'hello\n' },
): Promise<{ h: Harness; daemon: Daemon; checkout: string }> {
  const h = harness();
  const daemon = await h.start();
  const source = path.join(h.root, 'source');
  writeTree(source, files);
  const reply = await upload(daemon, 'demo', source);
  expect(finalLine(reply).result).toBeDefined();
  return { h, daemon, checkout: path.join(h.workspace, 'demo') };
}

async function read(
  daemon: Daemon,
  filePath: string,
): Promise<{ status: number; bytes: Buffer; mtime: string | null; body: unknown }> {
  const response = await fetch(
    `http://127.0.0.1:${daemon.port}/v1/files/content?${q({ path: filePath })}`,
    { headers: { authorization: `Bearer ${TOKEN}` } },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  let body: unknown = null;
  if (response.status !== 200) body = JSON.parse(bytes.toString('utf8'));
  return { status: response.status, bytes, mtime: response.headers.get(FILE_MTIME_HEADER), body };
}

function write(
  daemon: Daemon,
  filePath: string,
  content: Buffer | string,
  options: Record<string, string | number | boolean> = {},
): Promise<Reply> {
  return call(daemon, 'PUT', `/v1/files/content?${q({ path: filePath, ...options })}`, {
    raw: Buffer.from(content),
    type: FILE_MEDIA_TYPE,
  });
}

const stat = (daemon: Daemon, filePath: string) =>
  call(daemon, 'GET', `/v1/files/stat?${q({ path: filePath })}`);
const list = (daemon: Daemon, params: Record<string, string | number | boolean>, skip = '') =>
  call(daemon, 'GET', `/v1/files/list?${q(params)}${skip}`);
const post = (daemon: Daemon, op: string, json: unknown) =>
  call(daemon, 'POST', `/v1/files/${op}`, { json });

function errorCode(reply: Reply): string | undefined {
  const body = reply.text.includes('\n') ? finalLine(reply) : (reply.body as object);
  return (body as { error?: { code: string } }).error?.code;
}

/** Everything in a directory tree except the checkout's own repository. */
function tree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((entry) => entry !== '.git' && !entry.startsWith('.git/'))
    .sort();
}

describe('the file API: content', () => {
  it('writes, reads back binary-safe, and states the file', async () => {
    const { daemon, checkout } = await withCheckout();
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const written = await write(daemon, 'demo/bin/data.bin', bytes);
    expect(written.status).toBe(200);
    const info = written.body as FileInfo;
    expect(info).toMatchObject({
      path: 'demo/bin/data.bin',
      name: 'data.bin',
      type: 'file',
      size: 256,
      mode: 0o644,
      symlinkTarget: null,
      realPath: 'demo/bin/data.bin',
    });
    expect(fs.readFileSync(path.join(checkout, 'bin/data.bin'))).toEqual(bytes);
    expect(fs.statSync(path.join(checkout, 'bin')).mode & 0o777).toBe(0o755);
    const back = await read(daemon, 'demo/bin/data.bin');
    expect(back.status).toBe(200);
    expect(back.bytes).toEqual(bytes);
    expect(back.mtime).toBe(String(info.mtimeMs));
    expect((await stat(daemon, 'demo/bin/data.bin')).body).toEqual(info);
    // No temporary file stays behind.
    expect(fs.readdirSync(path.join(checkout, 'bin'))).toEqual(['data.bin']);
  });

  it('replaces atomically, keeps the mode, honours overwrite, parents and expectedMtimeMs', async () => {
    const { daemon, checkout } = await withCheckout({ 'run.sh': 'echo 1\n' });
    fs.chmodSync(path.join(checkout, 'run.sh'), 0o755);
    const inode = fs.statSync(path.join(checkout, 'run.sh')).ino;
    const first = (await stat(daemon, 'demo/run.sh')).body as FileInfo;
    expect(first.mode).toBe(0o755);

    const stale = await write(daemon, 'demo/run.sh', 'echo 2\n', {
      expectedMtimeMs: first.mtimeMs - 1,
    });
    expect(stale.status).toBe(409);
    expect(errorCode(stale)).toBe('stale');
    const fresh = await write(daemon, 'demo/run.sh', 'echo 2\n', {
      expectedMtimeMs: first.mtimeMs,
    });
    expect(fresh.status).toBe(200);
    expect((fresh.body as FileInfo).mode).toBe(0o755);
    // A new inode: the content was renamed into place, never rewritten in place.
    expect(fs.statSync(path.join(checkout, 'run.sh')).ino).not.toBe(inode);
    expect(fs.readFileSync(path.join(checkout, 'run.sh'), 'utf8')).toBe('echo 2\n');

    const kept = await write(daemon, 'demo/run.sh', 'echo 3\n', { overwrite: false });
    expect(kept.status).toBe(409);
    expect(errorCode(kept)).toBe('exists');
    expect((await write(daemon, 'demo/new.txt', 'n', { overwrite: false })).status).toBe(200);

    const noParent = await write(daemon, 'demo/missing/x.txt', 'x', { parents: false });
    expect(noParent.status).toBe(404);
    expect(errorCode(noParent)).toBe('no-such-path');
    expect(fs.existsSync(path.join(checkout, 'missing'))).toBe(false);

    expect((await write(daemon, 'demo/log.txt', 'a\n', { append: true })).status).toBe(200);
    expect((await write(daemon, 'demo/log.txt', 'b\n', { append: true })).status).toBe(200);
    expect(fs.readFileSync(path.join(checkout, 'log.txt'), 'utf8')).toBe('a\nb\n');

    const onDir = await write(daemon, 'demo', 'x');
    expect(errorCode(onDir)).toBe('refused');
    fs.mkdirSync(path.join(checkout, 'dir'));
    expect(errorCode(await write(daemon, 'demo/dir', 'x'))).toBe('is-a-directory');
    expect(fs.readdirSync(checkout).filter((name) => name.startsWith('.sandbox-write'))).toEqual(
      [],
    );
  });

  it(`refuses a write and a read above ${SANDBOX_FILE_MAX_BYTES} bytes with 413`, async () => {
    const { daemon, checkout } = await withCheckout();
    const big = Buffer.alloc(SANDBOX_FILE_MAX_BYTES + 1, 0x61);
    const refused = await write(daemon, 'demo/big.txt', big);
    expect(refused.status).toBe(413);
    expect(errorCode(refused)).toBe('too-large');
    expect(fs.existsSync(path.join(checkout, 'big.txt'))).toBe(false);
    // Exactly the bound is fine.
    expect((await write(daemon, 'demo/max.txt', big.subarray(1))).status).toBe(200);
    fs.writeFileSync(path.join(checkout, 'big.txt'), big);
    const tooBig = await read(daemon, 'demo/big.txt');
    expect(tooBig.status).toBe(413);
    expect(tooBig.body).toMatchObject({ error: { code: 'too-large' } });
    const append = await write(daemon, 'demo/max.txt', 'x', { append: true });
    expect(errorCode(append)).toBe('too-large');
    // Only an octet-stream body is a file.
    const json = await call(daemon, 'PUT', `/v1/files/content?${q({ path: 'demo/j' })}`, {
      json: {},
    });
    expect(json.status).toBe(415);
  });
});

describe('the file API: paths', () => {
  it('refuses traversal, reserved names, git control data and anything outside a checkout', async () => {
    const { h, daemon } = await withCheckout();
    for (const bad of ['../x', 'demo/../x', '/etc/passwd', 'demo//x', 'demo/./x', 'demo\\x']) {
      const reply = await write(daemon, bad, 'x');
      expect([reply.status, errorCode(reply)], bad).toEqual([400, 'invalid-path']);
    }
    expect(errorCode(await stat(daemon, 'demo/a\u0000b'))).toBe('invalid-path');
    for (const reserved of [
      '.sandbox/checkouts/demo',
      '.media/x.png',
      '.home/.bashrc',
      '.tmp/x',
      '.git-deps/gitconfig',
      'docker/x',
      'docker.aside-1/x',
      '.hidden/x',
      'demo/.git/config',
      'demo/sub/.GIT/x',
    ]) {
      for (const reply of [await write(daemon, reserved, 'x'), await stat(daemon, reserved)]) {
        expect([reply.status, errorCode(reply)], reserved).toEqual([403, 'refused']);
      }
    }
    expect(fs.existsSync(path.join(h.workspace, '.media', 'x.png'))).toBe(false);
    const other = await write(daemon, 'other/x.txt', 'x');
    expect([other.status, errorCode(other)]).toEqual([404, 'no-such-path']);
    expect(fs.existsSync(path.join(h.workspace, 'other'))).toBe(false);
    // /workspace itself lists the checkouts only.
    fs.mkdirSync(path.join(h.workspace, 'not-uploaded'));
    expect((await list(daemon, { path: '' })).body).toEqual({
      entries: [{ path: 'demo', name: 'demo', type: 'directory' }],
    });
    expect((await stat(daemon, '')).body).toMatchObject({ type: 'directory', path: '' });
    // .git is never listed.
    const entries = ((await list(daemon, { path: 'demo' })).body as ListResult).entries;
    expect(entries.map((entry) => entry.name)).toEqual(['README.md']);
  });
});

describe('the file API: links', () => {
  /** A checkout with links inside and out, and an outside directory with a file. */
  async function linked() {
    const env = await withCheckout({
      'docs/guide.md': 'guide\n',
      'README.md': { link: 'docs/guide.md' },
      'docs-link': { link: 'docs' },
    });
    const outside = path.join(env.h.root, 'outside');
    writeTree(outside, { 'secret.txt': 'secret\n' });
    fs.symlinkSync(outside, path.join(env.checkout, 'out'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(env.checkout, 'secret-link'));
    fs.symlinkSync('.git/config', path.join(env.checkout, 'config-link'));
    fs.symlinkSync('nowhere', path.join(env.checkout, 'dangling'));
    return { ...env, outside };
  }

  it('reads and states a link only when it resolves inside the checkout', async () => {
    const { daemon } = await linked();
    const inside = await read(daemon, 'demo/README.md');
    expect(inside.bytes.toString()).toBe('guide\n');
    expect((await stat(daemon, 'demo/README.md')).body).toMatchObject({
      type: 'file',
      symlinkTarget: 'docs/guide.md',
      realPath: 'demo/docs/guide.md',
    });
    expect((await read(daemon, 'demo/docs-link/guide.md')).bytes.toString()).toBe('guide\n');
    for (const escape of ['demo/out/secret.txt', 'demo/secret-link', 'demo/config-link']) {
      const reply = await read(daemon, escape);
      expect([reply.status, reply.body], escape).toMatchObject([
        403,
        { error: { code: 'refused' } },
      ]);
      expect(errorCode(await stat(daemon, escape)), escape).toBe('refused');
    }
    expect(errorCode(await stat(daemon, 'demo/dangling'))).toBe('no-such-path');
  });

  it('lists links as links and never enters them', async () => {
    const { daemon } = await linked();
    const entries = ((await list(daemon, { path: 'demo', depth: 3 })).body as ListResult).entries;
    const byPath = Object.fromEntries(entries.map((entry) => [entry.path, entry]));
    expect(byPath['docs-link']).toEqual({
      path: 'docs-link',
      name: 'docs-link',
      type: 'directory',
      isSymlink: true,
      symlinkTarget: 'docs',
    });
    expect(byPath.out).toMatchObject({ type: 'file', isSymlink: true });
    expect(byPath['README.md']).toMatchObject({ type: 'file', isSymlink: true });
    expect(byPath['docs/guide.md']).toEqual({
      path: 'docs/guide.md',
      name: 'guide.md',
      type: 'file',
      size: 6,
    });
    expect(Object.keys(byPath).filter((key) => key.startsWith('out/'))).toEqual([]);
    expect(Object.keys(byPath).filter((key) => key.startsWith('docs-link/'))).toEqual([]);
    // A listing through a link inside the checkout lists its target.
    const viaLink = ((await list(daemon, { path: 'demo/docs-link' })).body as ListResult).entries;
    expect(viaLink.map((entry) => entry.path)).toEqual(['guide.md']);
    expect(errorCode(await list(daemon, { path: 'demo/out' }))).toBe('refused');
  });

  it('never writes, creates, deletes, moves or copies through a link', async () => {
    const { daemon, checkout, outside } = await linked();
    const before = tree(outside);
    const attempts: Array<[string, Promise<Reply>]> = [
      ['write via parent', write(daemon, 'demo/out/new.txt', 'x')],
      ['write via inside parent', write(daemon, 'demo/docs-link/new.txt', 'x')],
      ['write to a link', write(daemon, 'demo/secret-link', 'x')],
      ['write to an inside link', write(daemon, 'demo/README.md', 'x')],
      ['append to a link', write(daemon, 'demo/secret-link', 'x', { append: true })],
      ['mkdir via parent', post(daemon, 'mkdir', { path: 'demo/out/sub' })],
      ['mkdir on a link', post(daemon, 'mkdir', { path: 'demo/out' })],
      [
        'delete via parent',
        post(daemon, 'remove', { path: 'demo/out/secret.txt', directory: false }),
      ],
      [
        'rmdir via a link',
        post(daemon, 'remove', { path: 'demo/out', directory: true, recursive: true }),
      ],
      ['move via parent', post(daemon, 'move', { from: 'demo/out/secret.txt', to: 'demo/s.txt' })],
      [
        'move into a link',
        post(daemon, 'move', { from: 'demo/docs/guide.md', to: 'demo/out/g.md' }),
      ],
      [
        'copy into a link',
        post(daemon, 'copy', { from: 'demo/docs/guide.md', to: 'demo/out/g.md' }),
      ],
      [
        'copy from outside',
        post(daemon, 'copy', { from: 'demo/out/secret.txt', to: 'demo/s.txt' }),
      ],
    ];
    for (const [what, attempt] of attempts) {
      const reply = await attempt;
      expect(errorCode(reply), what).toMatch(/^(refused|not-a-directory)$/);
    }
    expect(tree(outside)).toEqual(before);
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret\n');
    expect(fs.readFileSync(path.join(checkout, 'docs/guide.md'), 'utf8')).toBe('guide\n');
    expect(fs.lstatSync(path.join(checkout, 'README.md')).isSymbolicLink()).toBe(true);
    // The link itself can be deleted and moved; its target stays.
    expect(
      finalLine(await post(daemon, 'remove', { path: 'demo/secret-link', directory: false })),
    ).toEqual({ result: {} });
    expect((await post(daemon, 'move', { from: 'demo/out', to: 'demo/out2' })).status).toBe(200);
    expect(fs.lstatSync(path.join(checkout, 'out2')).isSymbolicLink()).toBe(true);
    expect(tree(outside)).toEqual(before);
  });

  it('refuses a write whose parent becomes a link while it walks', async () => {
    const { h, daemon, checkout } = await withCheckout({ 'a/keep.txt': 'keep\n' });
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    const open = fs.openSync;
    let swapped = false;
    // A command swaps `a` for a link right before the daemon opens it.
    vi.spyOn(fs, 'openSync').mockImplementation(((target, flags, mode) => {
      if (!swapped && String(target).endsWith('/a') && Number(flags) & fs.constants.O_DIRECTORY) {
        swapped = true;
        fs.renameSync(path.join(checkout, 'a'), path.join(h.root, 'moved-a'));
        fs.symlinkSync(outside, path.join(checkout, 'a'));
      }
      return open(target, flags, mode);
    }) as typeof fs.openSync);
    const reply = await write(daemon, 'demo/a/new.txt', 'x');
    vi.restoreAllMocks();
    expect(swapped).toBe(true);
    expect(errorCode(reply)).toBe('refused');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each([
    ['mkdir', (daemon: Daemon) => post(daemon, 'mkdir', { path: 'demo/new' })],
    ['a write with parents', (daemon: Daemon) => write(daemon, 'demo/new/file.txt', 'x')],
    [
      'a recursive copy',
      (daemon: Daemon) => post(daemon, 'copy', { from: 'demo/a', to: 'demo/new', recursive: true }),
    ],
  ])(
    'refuses %s whose new directory becomes a link before its mode and owner are set',
    async (_what, request) => {
      const { h, daemon, checkout } = await withCheckout({ 'a/keep.txt': 'keep\n' });
      const outside = path.join(h.root, 'outside');
      fs.mkdirSync(outside);
      fs.chmodSync(outside, 0o700);
      const before = fs.statSync(outside);
      const mkdir = fs.mkdirSync;
      let swapped = false;
      // A command swaps the daemon's new directory for a link right after it is made.
      vi.spyOn(fs, 'mkdirSync').mockImplementation(((target, options) => {
        const made = mkdir(target, options);
        if (!swapped && String(target).endsWith('/new')) {
          swapped = true;
          fs.renameSync(path.join(checkout, 'new'), path.join(h.root, 'moved-new'));
          fs.symlinkSync(outside, path.join(checkout, 'new'));
        }
        return made;
      }) as typeof fs.mkdirSync);
      const reply = await request(daemon);
      vi.restoreAllMocks();
      expect(swapped).toBe(true);
      expect(errorCode(reply)).toBe('refused');
      const after = fs.statSync(outside);
      expect([after.mode & 0o7777, after.uid, after.gid]).toEqual([
        before.mode & 0o7777,
        before.uid,
        before.gid,
      ]);
      expect(fs.readdirSync(outside)).toEqual([]);
    },
  );

  it('hands a copied link to the command account, never what replaced it', async () => {
    const self = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    const h = harness();
    const daemon = await h.start({ runAs: self });
    const source = path.join(h.root, 'source');
    writeTree(source, { 'a/keep.txt': 'keep\n', 'a/link': { link: 'keep.txt' } });
    expect(finalLine(await upload(daemon, 'demo', source)).result).toBeDefined();
    const checkout = path.join(h.workspace, 'demo');
    expect(
      finalLine(await post(daemon, 'copy', { from: 'demo/a', to: 'demo/b', recursive: true })),
    ).toEqual({ result: {} });
    expect(fs.lstatSync(path.join(checkout, 'b/link')).isSymbolicLink()).toBe(true);

    const secret = path.join(h.root, 'secret.txt');
    fs.writeFileSync(secret, 'secret\n');
    const secretIno = fs.statSync(secret).ino;
    // The inode every chown by name reaches (a chown follows /proc/self/fd/N to the link itself).
    const owned: number[] = [];
    for (const name of ['chownSync', 'lchownSync'] as const) {
      const original = fs[name];
      vi.spyOn(fs, name).mockImplementation(((target, uid, gid) => {
        owned.push(fs.lstatSync(target).ino);
        original(target, uid, gid);
      }) as typeof original);
    }
    const symlink = fs.symlinkSync;
    let swapped = false;
    // A command swaps the new link for a hard link to another file right after it is made.
    vi.spyOn(fs, 'symlinkSync').mockImplementation(((text, target, type) => {
      symlink(text, target, type);
      if (!swapped && String(target).endsWith('/link')) {
        swapped = true;
        fs.unlinkSync(path.join(checkout, 'c/link'));
        fs.linkSync(secret, path.join(checkout, 'c/link'));
      }
    }) as typeof fs.symlinkSync);
    const reply = await post(daemon, 'copy', { from: 'demo/a', to: 'demo/c', recursive: true });
    vi.restoreAllMocks();
    expect(swapped).toBe(true);
    expect(errorCode(reply)).toBe('refused');
    expect(owned).not.toContain(secretIno);
  });
});

describe('the file API: directories', () => {
  it('lists with depth, hidden names, .gitignore files and skipped directories', async () => {
    const { daemon } = await withCheckout({
      '.gitignore': 'dist\n',
      '.env.example': 'X=1\n',
      'src/index.ts': 'x',
      'src/lib/util.ts': 'y',
      'src/.hidden/z': 'z',
      'node_modules/pkg/index.js': 'p',
    });
    const paths = async (params: Record<string, string | number | boolean>, skip = '') =>
      ((await list(daemon, { path: 'demo', ...params }, skip)).body as ListResult).entries.map(
        (entry) => entry.path,
      );
    expect(await paths({})).toEqual(['.env.example', '.gitignore', 'node_modules', 'src']);
    expect(await paths({ depth: 2, hidden: false })).toEqual([
      'node_modules',
      'node_modules/pkg',
      'src',
      'src/index.ts',
      'src/lib',
    ]);
    expect(
      await paths({ depth: 64, hidden: false, gitignores: true }, '&skip=node_modules'),
    ).toEqual(['.gitignore', 'src', 'src/index.ts', 'src/lib', 'src/lib/util.ts']);
    expect(errorCode(await list(daemon, { path: 'demo/README.md' }))).toBe('no-such-path');
    expect(errorCode(await list(daemon, { path: 'demo/src/index.ts' }))).toBe('not-a-directory');
    expect(errorCode(await list(daemon, { path: 'demo', depth: 0 }))).toBe('invalid-path');
  });

  it(`refuses a listing of more than ${SANDBOX_LIST_MAX_ENTRIES} entries with 413`, async () => {
    const { daemon, checkout } = await withCheckout();
    const many = path.join(checkout, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < SANDBOX_LIST_MAX_ENTRIES; i += 1)
      fs.writeFileSync(path.join(many, `${i}`), '');
    expect(((await list(daemon, { path: 'demo/many' })).body as ListResult).entries).toHaveLength(
      SANDBOX_LIST_MAX_ENTRIES,
    );
    const reply = await list(daemon, { path: 'demo', depth: 2 });
    expect([reply.status, errorCode(reply)]).toEqual([413, 'too-large']);
  });

  it('creates directories, owned and 0755, and refuses one over a file', async () => {
    const { daemon, checkout } = await withCheckout();
    expect((await post(daemon, 'mkdir', { path: 'demo/a/b/c' })).status).toBe(200);
    expect(fs.statSync(path.join(checkout, 'a/b/c')).mode & 0o777).toBe(0o755);
    expect((await post(daemon, 'mkdir', { path: 'demo/a/b/c' })).status).toBe(200);
    expect(errorCode(await post(daemon, 'mkdir', { path: 'demo/x/y', recursive: false }))).toBe(
      'no-such-path',
    );
    expect(errorCode(await post(daemon, 'mkdir', { path: 'demo/README.md' }))).toBe('exists');
    expect(errorCode(await post(daemon, 'mkdir', { path: 'demo/q', extra: 1 }))).toBe(
      'invalid-request',
    );
  });

  it('removes files and directories, recursively without following links', async () => {
    const { h, daemon, checkout } = await withCheckout({
      'a.txt': 'a',
      'dir/one.txt': '1',
      'dir/sub/two.txt': '2',
      'empty/.keep': '',
    });
    const outside = path.join(h.root, 'outside');
    writeTree(outside, { 'kept.txt': 'kept' });
    fs.symlinkSync(outside, path.join(checkout, 'dir/sub/link'));
    const remove = (json: Record<string, unknown>) => post(daemon, 'remove', json);

    expect(errorCode(await remove({ path: 'demo/dir', directory: false }))).toBe('is-a-directory');
    expect(errorCode(await remove({ path: 'demo/a.txt', directory: true }))).toBe(
      'not-a-directory',
    );
    expect(errorCode(await remove({ path: 'demo/dir', directory: true }))).toBe('not-empty');
    expect(errorCode(await remove({ path: 'demo/nope', directory: false }))).toBe('no-such-path');
    expect(finalLine(await remove({ path: 'demo/nope', directory: false, force: true }))).toEqual({
      result: {},
    });
    expect(
      finalLine(await remove({ path: 'demo/nope/deeper', directory: true, force: true })),
    ).toEqual({ result: {} });
    expect(errorCode(await remove({ path: 'demo', directory: true, recursive: true }))).toBe(
      'refused',
    );
    expect(finalLine(await remove({ path: 'demo/a.txt', directory: false }))).toEqual({
      result: {},
    });
    expect(finalLine(await remove({ path: 'demo/dir', directory: true, recursive: true }))).toEqual(
      { result: {} },
    );
    expect(fs.existsSync(path.join(checkout, 'dir'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'kept.txt'), 'utf8')).toBe('kept');
    fs.rmSync(path.join(checkout, 'empty/.keep'));
    expect(finalLine(await remove({ path: 'demo/empty', directory: true }))).toEqual({
      result: {},
    });
  });

  it('moves and renames, creating parents, never into its own subtree', async () => {
    const { daemon, checkout } = await withCheckout({ 'a.txt': 'a', 'b.txt': 'b', 'dir/x': 'x' });
    const move = (json: Record<string, unknown>) => post(daemon, 'move', json);
    expect((await move({ from: 'demo/a.txt', to: 'demo/new/place/a.txt' })).status).toBe(200);
    expect(fs.readFileSync(path.join(checkout, 'new/place/a.txt'), 'utf8')).toBe('a');
    expect(fs.existsSync(path.join(checkout, 'a.txt'))).toBe(false);
    expect(errorCode(await move({ from: 'demo/b.txt', to: 'demo/dir/x', overwrite: false }))).toBe(
      'exists',
    );
    expect((await move({ from: 'demo/b.txt', to: 'demo/dir/x' })).status).toBe(200);
    expect(fs.readFileSync(path.join(checkout, 'dir/x'), 'utf8')).toBe('b');
    expect(errorCode(await move({ from: 'demo/dir', to: 'demo/dir/inner' }))).toBe('invalid-path');
    expect(errorCode(await move({ from: 'demo/missing', to: 'demo/m' }))).toBe('no-such-path');
    expect(errorCode(await move({ from: 'demo', to: 'demo2' }))).toBe('refused');
  });

  it('copies files and trees within the bounds, links as links', async () => {
    const { daemon, checkout } = await withCheckout({
      'a.txt': 'a',
      'dir/x': 'x',
      'dir/sub/y': 'y',
    });
    fs.chmodSync(path.join(checkout, 'dir/x'), 0o755);
    fs.symlinkSync('../a.txt', path.join(checkout, 'dir/sub/link'));
    const copy = (json: Record<string, unknown>) => post(daemon, 'copy', json);
    expect(finalLine(await copy({ from: 'demo/a.txt', to: 'demo/b/a.txt' }))).toEqual({
      result: {},
    });
    expect(fs.readFileSync(path.join(checkout, 'b/a.txt'), 'utf8')).toBe('a');
    expect(
      errorCode(await copy({ from: 'demo/a.txt', to: 'demo/b/a.txt', overwrite: false })),
    ).toBe('exists');
    expect(errorCode(await copy({ from: 'demo/dir', to: 'demo/dir2' }))).toBe('is-a-directory');
    expect(finalLine(await copy({ from: 'demo/dir', to: 'demo/dir2', recursive: true }))).toEqual({
      result: {},
    });
    expect(tree(path.join(checkout, 'dir2'))).toEqual(['sub', 'sub/link', 'sub/y', 'x']);
    expect(fs.statSync(path.join(checkout, 'dir2/x')).mode & 0o777).toBe(0o755);
    expect(fs.readlinkSync(path.join(checkout, 'dir2/sub/link'))).toBe('../a.txt');
    expect(errorCode(await copy({ from: 'demo/dir', to: 'demo/dir/in', recursive: true }))).toBe(
      'invalid-path',
    );
  });

  it('rejects trees past the copy depth limit before creating the destination', async () => {
    const { daemon, checkout } = await withCheckout({ 'dir/keep.txt': 'keep' });
    const deepest = path.join(checkout, 'dir', ...Array<string>(SANDBOX_COPY_MAX_DEPTH).fill('d'));
    fs.mkdirSync(deepest, { recursive: true });
    fs.writeFileSync(path.join(deepest, 'leaf.txt'), 'leaf');
    const copy = (to: string) => post(daemon, 'copy', { from: 'demo/dir', to, recursive: true });
    expect(finalLine(await copy('demo/allowed'))).toEqual({ result: {} });
    expect(
      fs.readFileSync(path.join(deepest.replace('/dir/', '/allowed/'), 'leaf.txt'), 'utf8'),
    ).toBe('leaf');

    fs.mkdirSync(path.join(deepest, 'too-deep'));
    expect(errorCode(await copy('demo/rejected'))).toBe('too-large');
    expect(fs.existsSync(path.join(checkout, 'rejected'))).toBe(false);
  });

  it('checks the combined size of a tree before creating the destination', async () => {
    const { daemon, checkout } = await withCheckout({ 'dir/a': '', 'dir/b': '' });
    // Sparse files: exercise the logical byte limit without writing large fixtures.
    fs.truncateSync(path.join(checkout, 'dir/a'), SANDBOX_COPY_MAX_BYTES / 2);
    fs.truncateSync(path.join(checkout, 'dir/b'), SANDBOX_COPY_MAX_BYTES / 2 + 1);
    const reply = await post(daemon, 'copy', {
      from: 'demo/dir',
      to: 'demo/rejected',
      recursive: true,
    });
    expect(errorCode(reply)).toBe('too-large');
    expect(fs.existsSync(path.join(checkout, 'rejected'))).toBe(false);
  });
});

describe('the file API: grep', () => {
  const grep = async (daemon: Daemon, json: Record<string, unknown>) => {
    const reply = await post(daemon, 'grep', json);
    return { reply, line: finalLine(reply) };
  };

  it('finds the first match per line with columns and context, like the Mastra grep', async () => {
    const { daemon } = await withCheckout({
      'src/a.ts': 'const x = 1;\nconst Y = 2; const y = 3;\nend\n',
      'src/b.ts': 'nothing\n',
      'src/.hidden.ts': 'const z;\n',
      'node_modules/m/index.js': 'const m;\n',
      'bin.dat': 'const \u0000 binary\n',
    });
    const { line } = await grep(daemon, { pattern: 'const \\w', path: 'demo', contextLines: 1 });
    expect(line.result).toEqual({
      files: [
        {
          path: 'node_modules/m/index.js',
          matches: [{ line: 1, column: 0, text: 'const m;', before: [], after: [''] }],
        },
        {
          path: 'src/a.ts',
          matches: [
            {
              line: 1,
              column: 0,
              text: 'const x = 1;',
              before: [],
              after: ['const Y = 2; const y = 3;'],
            },
            {
              line: 2,
              column: 0,
              text: 'const Y = 2; const y = 3;',
              before: ['const x = 1;'],
              after: ['end'],
            },
          ],
        },
      ],
      incomplete: null,
      scanned: 4,
    } satisfies GrepResult);
    const narrowed = await grep(daemon, {
      pattern: 'y = \\d',
      path: 'demo',
      caseSensitive: false,
      includeHidden: true,
      skipDirectoryNames: ['node_modules'],
    });
    expect(narrowed.line.result).toMatchObject({
      files: [{ path: 'src/a.ts', matches: [{ line: 2, column: 6 }] }],
    });
    const single = await grep(daemon, { pattern: 'z', path: 'demo/src/.hidden.ts' });
    expect(single.line.result).toMatchObject({ files: [{ path: '', matches: [{ line: 1 }] }] });
    const capped = await grep(daemon, { pattern: 'const', path: 'demo', maxTotalMatches: 1 });
    expect(capped.line.result).toMatchObject({ incomplete: 'matches' });
    const invalid = await grep(daemon, { pattern: '(', path: 'demo' });
    expect([invalid.reply.status, errorCode(invalid.reply)]).toEqual([400, 'invalid-pattern']);
    expect(errorCode((await grep(daemon, { pattern: 'x', path: 'demo/out' })).reply)).toBe(
      'no-such-path',
    );
  });

  it('a pattern that backtracks without end never stalls the daemon and ends by the hard limit', async () => {
    const h = harness();
    const daemon = await h.start({ grepLimitsMs: { soft: 200, hard: 1500 } });
    const source = path.join(h.root, 'source');
    writeTree(source, { 'slow.txt': `${'a'.repeat(40)}!\n` });
    await upload(daemon, 'demo', source);
    const started = Date.now();
    const pending = grep(daemon, { pattern: '^(a+)+$', path: 'demo' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const healthStarted = Date.now();
    expect((await call(daemon, 'GET', '/v1/health')).status).toBe(200);
    expect(Date.now() - healthStarted).toBeLessThan(500);
    const { reply } = await pending;
    expect(errorCode(reply)).toBe('grep-timeout');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('the file API during a Docker data-root reset', () => {
  it('keeps working: it touches the checkouts only', async () => {
    const h = harness();
    // An initialized root, so the reset has something to move aside.
    await (await h.start()).shutdown();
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
    const source = path.join(h.root, 'source');
    writeTree(source, { 'README.md': 'hello\n' });
    await upload(daemon, 'demo', source);
    expect((await call(daemon, 'POST', '/v1/docker/reset')).status).toBe(200);
    await eventually(async () => {
      const report = (await call(daemon, 'GET', '/v1/workspace')).body as WorkspaceReport;
      return report.dockerReset?.phase === 'deleting';
    });
    // Commands are refused meanwhile; the file API is not.
    expect(
      (await call(daemon, 'POST', '/v1/processes', { json: { command: 'true' } })).status,
    ).toBe(503);
    expect((await write(daemon, 'demo/during.txt', 'during')).status).toBe(200);
    expect((await read(daemon, 'demo/during.txt')).bytes.toString()).toBe('during');
    expect((await list(daemon, { path: 'demo' })).status).toBe(200);
    expect(
      finalLine(await post(daemon, 'remove', { path: 'demo/during.txt', directory: false })),
    ).toEqual({ result: {} });
    releaseDelete();
  });
});
