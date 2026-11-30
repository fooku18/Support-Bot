import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import {
  TREE_TRANSFER_VERSION,
  TransferError,
  canonicalManifestJson,
  decodeTreeStream,
  manifestDigest,
  validateLinkTarget,
  validateRelativePath,
  validateWorkChanges,
  type TreeManifest,
  type TreeManifestEntry,
  type WorkChangedEntry,
} from '../../tree-transfer/src/transfer.js';
import type { DigestCache } from './digest-cache.js';
import { RequestError } from './errors.js';
import { writeChunk, type Git } from './git.js';
import { ownPath, type RunAs } from './identity.js';
import { reservedName, type Layout } from './layout.js';
import type { Logger } from './log.js';
import {
  SANDBOX_CHANGE_BOUNDS,
  SANDBOX_TREE_POLICY,
  type ChangesResponse,
  type UploadResult,
} from './protocol.js';

const SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/;
const COMPLETE_FRAME_BYTES = Buffer.byteLength('{"complete":true}\n');
/** The branch each upload commits to; its tree is the uploaded tree. */
const UPLOAD_REF = 'refs/heads/main';
const MAX_OMITTED = 50;

/** A checkout name: one plain path component, never a reserved name. */
export function validateSlug(raw: string): string {
  if (!SLUG_RE.test(raw) || reservedName(raw)) {
    throw new RequestError(400, 'invalid-slug', 'invalid checkout name');
  }
  return raw;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Whether a walk error means the path is gone (or is no longer what it was:
 * a link where a file was), as opposed to a file that could not be read.
 */
function goneError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EINVAL';
}

/** A transferable path that exists but could not be read (`EIO`, `EACCES`, …). */
class UnreadablePath extends Error {
  constructor(
    readonly entryPath: string,
    err: unknown,
  ) {
    super(`could not read ${entryPath}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
}

/** The lstat of `full`, null when it is gone; any other failure is `UnreadablePath`. */
function lstatOrGone(full: string, entryPath: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(full, { bigint: true });
  } catch (err) {
    if (goneError(err)) return null;
    throw new UnreadablePath(entryPath, err);
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** C-style quoting for a fast-import path (manifest paths hold no NUL or backslash). */
function quotePath(entryPath: string): string {
  return `"${entryPath.replace(/["\n]/g, (c) => (c === '\n' ? '\\n' : '\\"'))}"`;
}

/** Counts a stream's bytes and the length of its first line (the manifest). */
function counted(input: AsyncIterable<Uint8Array>): {
  stream: AsyncIterable<Uint8Array>;
  total: () => number;
  firstLine: () => number | null;
} {
  let total = 0;
  let firstLine: number | null = null;
  return {
    stream: (async function* () {
      for await (const chunk of input) {
        if (firstLine === null) {
          const newline = Buffer.from(chunk).indexOf(0x0a);
          if (newline >= 0) firstLine = total + newline + 1;
        }
        total += chunk.length;
        yield chunk;
      }
    })(),
    total: () => total,
    firstLine: () => firstLine,
  };
}

/**
 * The checkouts under `/workspace/<slug>`. Each is a git repository of its
 * own at `/workspace/<slug>/.git` (remote-less, owned by the command
 * account): every upload is committed to `main` and becomes the index, so
 * repository tooling sees a normal repository (`git status`, `git diff`,
 * `rev-parse HEAD`) and the repository's own `.gitignore` decides what is
 * ignored. The transfer never carries `.git`, so the directory never
 * collides with an upload. Transferable files are those of
 * `git ls-files --cached --others --exclude-standard`, as they are on disk.
 * The last upload's manifest is daemon state
 * (`/workspace/.sandbox/checkouts/<slug>.json`): the base of `changes` and
 * the root label of the digest.
 */
export class Checkouts {
  private readonly locks = new Map<string, Promise<unknown>>();
  private applied = 0;

  constructor(
    private readonly deps: {
      layout: Layout;
      runAs: RunAs;
      git: Git;
      cache: DigestCache;
      log: Logger;
    },
  ) {}

  /** Slugs with an upload whose directory still exists. */
  list(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.deps.layout.checkoutState);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter(
        (slug) =>
          SLUG_RE.test(slug) &&
          lstatOrNull(path.join(this.deps.layout.root, slug))?.isDirectory() === true,
      )
      .sort();
  }

  /**
   * Counts the uploads that have changed or may have changed a checkout; a
   * digest walk that started before the count moved is out of date.
   */
  get generation(): number {
    return this.applied;
  }

  /** Runs `work` alone for `slug` (uploads, digests and changes never interleave). */
  private withLock<T>(slug: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(slug) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.locks.set(slug, settled);
    void settled.then(() => {
      if (this.locks.get(slug) === settled) this.locks.delete(slug);
    });
    return next;
  }

  /** The checkout directory, null when absent; a link or file there is refused. */
  private directory(slug: string): string | null {
    const dir = path.join(this.deps.layout.root, slug);
    const stat = lstatOrNull(dir);
    if (stat === null) return null;
    if (!stat.isDirectory()) {
      throw new RequestError(409, 'not-a-directory', `the checkout ${slug} is not a directory`);
    }
    return dir;
  }

  private statePath(slug: string): string {
    return path.join(this.deps.layout.checkoutState, `${slug}.json`);
  }

  private readState(slug: string): TreeManifest | null {
    try {
      return JSON.parse(fs.readFileSync(this.statePath(slug), 'utf8')) as TreeManifest;
    } catch {
      return null;
    }
  }

  /**
   * Decodes a tree-v2 stream into staging (every byte verified), then
   * replaces the checkout's transferable files with it in place, so running
   * processes and bind mounts keep their directory. Nothing in the checkout
   * changes until the whole stream has arrived and been verified.
   */
  async upload(slug: string, body: AsyncIterable<Uint8Array>): Promise<UploadResult> {
    this.directory(slug);
    const staging = await fs.promises.mkdtemp(path.join(this.deps.layout.staging, 'upload-'));
    const tree = path.join(staging, 'tree');
    try {
      const input = counted(body);
      const decoded = await decodeTreeStream(input.stream, tree, SANDBOX_TREE_POLICY);
      // The decoder ignores bytes that share a chunk with the completion frame.
      const expected = (input.firstLine() ?? 0) + decoded.bytesReceived + COMPLETE_FRAME_BYTES;
      if (input.total() !== expected) {
        throw new TransferError('bytes after the completion frame');
      }
      return await this.withLock(slug, async () => {
        try {
          return await this.apply(slug, tree, decoded.manifest);
        } finally {
          this.applied += 1;
        }
      });
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  private async apply(slug: string, tree: string, manifest: TreeManifest): Promise<UploadResult> {
    const { runAs, git } = this.deps;
    let dir = this.directory(slug);
    if (dir === null) {
      dir = path.join(this.deps.layout.root, slug);
      fs.mkdirSync(dir, { mode: 0o755 });
      ownPath(dir, runAs);
    }
    await this.ensureRepository(dir);
    const before = await this.transferable(dir);
    const digest = manifestDigest(manifest);
    // Commit first: if git refuses, the checkout is still untouched.
    await this.commit(dir, tree, manifest, digest);
    const incoming = new Set(manifest.files.map((entry) => entry.path));
    let removed = 0;
    for (const entryPath of before) {
      if (!incoming.has(entryPath) && this.remove(dir, entryPath)) removed += 1;
    }
    for (const entry of manifest.files) this.place(dir, tree, entry);
    await git.run(['symbolic-ref', 'HEAD', UPLOAD_REF], { cwd: dir });
    await git.run(['read-tree', UPLOAD_REF], { cwd: dir });
    for (const entry of manifest.files) {
      if (entry.kind !== 'file') continue;
      const stat = fs.lstatSync(path.join(dir, entry.path), { bigint: true });
      this.deps.cache.remember(`${slug}/${entry.path}`, stat, entry.sha256);
    }
    await this.deps.cache.save();
    const temp = `${this.statePath(slug)}.${randomBytes(6).toString('hex')}`;
    fs.writeFileSync(temp, canonicalManifestJson(manifest), { mode: 0o644, flag: 'wx' });
    fs.renameSync(temp, this.statePath(slug));
    // In the foreground: a detached gc would outlive the request.
    await git
      .run(['-c', 'gc.autoDetach=false', 'gc', '--auto', '--quiet'], { cwd: dir })
      .catch((err: unknown) => {
        this.deps.log('git-gc-failed', { slug, error: String(err) });
      });
    this.deps.log('checkout-uploaded', {
      slug,
      files: manifest.files.length,
      bytes: manifest.totalBytes,
      removed,
    });
    return { digest, files: manifest.files.length, bytes: manifest.totalBytes, removed };
  }

  /** A real `.git` directory (anything else there is replaced by a fresh repository). */
  private async ensureRepository(dir: string): Promise<void> {
    const dotGit = path.join(dir, '.git');
    const stat = lstatOrNull(dotGit);
    if (stat?.isDirectory() === true) return;
    if (stat !== null) fs.rmSync(dotGit, { recursive: true, force: true });
    await this.deps.git.run(['init', '--quiet', `--initial-branch=main`], { cwd: dir });
  }

  /** Commits the staged tree to `main` with `git fast-import` (one pack, no loose objects). */
  private async commit(
    dir: string,
    tree: string,
    manifest: TreeManifest,
    digest: string,
  ): Promise<void> {
    const { git } = this.deps;
    const parent = await git
      .run(['rev-parse', '--quiet', '--verify', `${UPLOAD_REF}^{commit}`], { cwd: dir })
      .then((out) => out.toString('utf8').trim())
      .catch(() => '');
    const message = `sandbox upload ${digest}\n`;
    await git.feed(['fast-import', '--quiet'], { cwd: dir }, async (stdin: Writable) => {
      const when = Math.floor(Date.now() / 1000);
      await writeChunk(
        stdin,
        `commit ${UPLOAD_REF}\ncommitter sandbox <sandbox@sandbox.invalid> ${when} +0000\n` +
          `data ${Buffer.byteLength(message)}\n${message}` +
          (parent === '' ? '' : `from ${parent}\n`) +
          'deleteall\n',
      );
      for (const entry of manifest.files) {
        await writeChunk(stdin, `M ${entry.mode} inline ${quotePath(entry.path)}\n`);
        if (entry.kind === 'symlink') {
          const target = Buffer.from(entry.target, 'utf8');
          await writeChunk(stdin, `data ${target.length}\n`);
          await writeChunk(stdin, target);
          await writeChunk(stdin, '\n');
          continue;
        }
        await writeChunk(stdin, `data ${entry.size}\n`);
        const handle = await fs.promises.open(path.join(tree, entry.path), 'r');
        try {
          const buffer = Buffer.alloc(256 * 1024);
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            await writeChunk(stdin, Buffer.from(buffer.subarray(0, bytesRead)));
          }
        } finally {
          await handle.close();
        }
        await writeChunk(stdin, '\n');
      }
      await writeChunk(stdin, '\ndone\n');
    });
  }

  /** Makes every parent of `entryPath` a real directory (anything else in the way goes). */
  private realParents(dir: string, entryPath: string): void {
    const parts = entryPath.split('/');
    let current = dir;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const stat = lstatOrNull(current);
      if (stat?.isDirectory() === true) continue;
      if (stat !== null) fs.rmSync(current, { force: true });
      fs.mkdirSync(current, { mode: 0o755 });
      ownPath(current, this.deps.runAs);
    }
  }

  private place(dir: string, tree: string, entry: TreeManifestEntry): void {
    const staged = path.join(tree, entry.path);
    if (entry.kind === 'file') fs.chmodSync(staged, entry.mode === '100755' ? 0o755 : 0o644);
    ownPath(staged, this.deps.runAs);
    this.realParents(dir, entry.path);
    const target = path.join(dir, entry.path);
    if (lstatOrNull(target)?.isDirectory() === true) {
      fs.rmSync(target, { recursive: true, force: true });
    }
    fs.renameSync(staged, target);
  }

  /** Removes one transferable file or link and the directories it leaves empty. */
  private remove(dir: string, entryPath: string): boolean {
    let stat: fs.BigIntStats | null;
    try {
      stat = this.entryStat(dir, entryPath, new Map());
    } catch (err) {
      if (err instanceof UnreadablePath) return false;
      throw err;
    }
    if (stat === null) return false;
    fs.rmSync(path.join(dir, entryPath), { force: true });
    let parent = path.dirname(entryPath);
    while (parent !== '.') {
      try {
        fs.rmdirSync(path.join(dir, parent));
      } catch {
        break;
      }
      parent = path.dirname(parent);
    }
    return true;
  }

  /**
   * The lstat of a transferable path whose parents are all real directories
   * (never through a link), when it is a regular file or a link; null when it
   * is gone or something else. A path (or parent) that exists but can't be
   * stat'ed throws `UnreadablePath`: it is never taken for a deletion.
   */
  private entryStat(
    dir: string,
    entryPath: string,
    realDirs: Map<string, boolean>,
  ): fs.BigIntStats | null {
    const parts = entryPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      let real = realDirs.get(parent);
      if (real === undefined) {
        real = lstatOrGone(path.join(dir, parent), entryPath)?.isDirectory() === true;
        realDirs.set(parent, real);
      }
      if (!real) return null;
    }
    const stat = lstatOrGone(path.join(dir, entryPath), entryPath);
    return stat !== null && (stat.isFile() || stat.isSymbolicLink()) ? stat : null;
  }

  /** `git ls-files --cached --others --exclude-standard`: the transferable paths. */
  private async transferable(dir: string): Promise<string[]> {
    const out = await this.deps.git.run(
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: dir },
    );
    const paths = new Set<string>();
    for (const entryPath of out.toString('utf8').split('\0')) {
      // A trailing slash is a nested repository, which is never transferred.
      if (entryPath !== '' && !entryPath.endsWith('/')) paths.add(entryPath);
    }
    return [...paths];
  }

  /**
   * The transferable files as they are on disk now (hashes through the
   * cache), and the ones that exist but could not be read: those are neither
   * entries nor gone.
   */
  private async current(
    slug: string,
    dir: string,
  ): Promise<{ entries: TreeManifestEntry[]; unreadable: UnreadablePath[] }> {
    const { cache } = this.deps;
    const entries: TreeManifestEntry[] = [];
    const unreadable: UnreadablePath[] = [];
    const seen = new Set<string>();
    const realDirs = new Map<string, boolean>();
    for (const entryPath of await this.transferable(dir)) {
      const key = `${slug}/${entryPath}`;
      let stat: fs.BigIntStats | null;
      try {
        stat = this.entryStat(dir, entryPath, realDirs);
      } catch (err) {
        if (!(err instanceof UnreadablePath)) throw err;
        seen.add(key); // its cached hash stays for when it can be read again
        unreadable.push(err);
        continue;
      }
      if (stat === null) continue;
      const full = path.join(dir, entryPath);
      if (stat.isSymbolicLink()) {
        let target: Buffer;
        try {
          target = fs.readlinkSync(full, { encoding: 'buffer' });
        } catch (err) {
          if (!goneError(err)) unreadable.push(new UnreadablePath(entryPath, err));
          continue; // otherwise removed or replaced while walking
        }
        entries.push({
          kind: 'symlink',
          path: entryPath,
          mode: '120000',
          target: target.toString('utf8'),
          size: target.length,
          sha256: sha256(target),
        });
        continue;
      }
      seen.add(key);
      let hash: string;
      try {
        hash = await cache.hash(key, full, stat);
      } catch (err) {
        if (!goneError(err)) unreadable.push(new UnreadablePath(entryPath, err));
        continue; // otherwise removed or replaced by a link while walking
      }
      entries.push({
        kind: 'file',
        path: entryPath,
        mode: (Number(stat.mode) & 0o111) !== 0 ? '100755' : '100644',
        size: Number(stat.size),
        sha256: hash,
      });
    }
    cache.prune(`${slug}/`, seen);
    await cache.save();
    return { entries, unreadable };
  }

  /**
   * The tree digest of the current working tree: `manifestDigest` over every
   * transferable file as it is on disk (not the index), with the last
   * upload's root label. Equal to the upload's digest until something
   * changes. Throws when a file exists but can't be read: a digest without
   * it would be wrong, so the checkout's digest is unknown (null) then.
   */
  digest(slug: string): Promise<string> {
    return this.withLock(slug, async () => {
      const { dir, base } = this.existing(slug);
      const { entries: files, unreadable } = await this.current(slug, dir);
      if (unreadable[0] !== undefined) throw unreadable[0];
      return manifestDigest({
        version: TREE_TRANSFER_VERSION,
        root: base.root,
        files,
        totalBytes: files.reduce((sum, entry) => sum + entry.size, 0),
      });
    });
  }

  private existing(slug: string): { dir: string; base: TreeManifest } {
    const dir = this.directory(slug);
    const base = this.readState(slug);
    if (dir === null || base === null) {
      throw new RequestError(404, 'no-checkout', `no uploaded checkout ${slug}`);
    }
    return { dir, base };
  }

  /**
   * The transferable files that differ from the last upload, within the
   * change bounds. A file that exists but can't be read makes the answer
   * incomplete (naming it): it is neither a change nor a deletion.
   */
  changes(slug: string): Promise<ChangesResponse> {
    return this.withLock(slug, async () => {
      const { dir, base } = this.existing(slug);
      const before = new Map(base.files.map((entry) => [entry.path, entry]));
      const { entries: current, unreadable } = await this.current(slug, dir);
      const changed = current.filter((entry) => {
        const old = before.get(entry.path);
        return (
          old === undefined ||
          old.kind !== entry.kind ||
          old.mode !== entry.mode ||
          old.sha256 !== entry.sha256
        );
      });
      const present = new Set(current.map((entry) => entry.path));
      const deleted = base.files
        .map((entry) => entry.path)
        .filter((entryPath) => !present.has(entryPath));
      const incomplete = (reason: string): ChangesResponse => ({
        files: [],
        deleted: [],
        complete: false,
        omitted: [...unreadable.map((err) => err.entryPath), ...changed.map((entry) => entry.path)]
          .slice(0, MAX_OMITTED)
          .map((entryPath) => entryPath.slice(0, 1024)),
        reason: reason.slice(0, 1000),
      });
      if (unreadable[0] !== undefined) {
        const more = unreadable.length > 1 ? ` (and ${unreadable.length - 1} more)` : '';
        return incomplete(`${unreadable[0].message}${more}`);
      }
      const bounds = SANDBOX_CHANGE_BOUNDS;
      if (changed.length > bounds.maxFiles) {
        return incomplete(`${changed.length} changed files exceed the bound (${bounds.maxFiles})`);
      }
      let total = 0;
      const files: WorkChangedEntry[] = [];
      try {
        for (const entry of changed) {
          validateRelativePath(entry.path);
          if (entry.kind === 'symlink') {
            const target = validateLinkTarget(entry.target, entry.path);
            files.push({ kind: 'symlink', path: entry.path, mode: '120000', target });
            continue;
          }
          total += entry.size;
          if (entry.size > bounds.maxFileBytes || total > bounds.maxTotalBytes) {
            return incomplete(`changed files exceed the size bounds at ${entry.path}`);
          }
          let content: Buffer;
          try {
            content = fs.readFileSync(path.join(dir, entry.path), {
              flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
            });
          } catch (err) {
            return incomplete(new UnreadablePath(entry.path, err).message);
          }
          files.push({
            kind: 'file',
            path: entry.path,
            mode: entry.mode,
            contentB64: content.toString('base64'),
          });
        }
        return validateWorkChanges(
          { files, deleted, complete: true, omitted: [], reason: null },
          bounds,
        );
      } catch (err) {
        if (err instanceof TransferError) return incomplete(err.message);
        throw err;
      }
    });
  }
}
