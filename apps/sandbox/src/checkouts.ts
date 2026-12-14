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
import { EntryReader, TooLarge, UnreadablePath, type Observation } from './entries.js';
import { RequestError } from './errors.js';
import {
  absentError,
  Dir,
  errorCode,
  lstatIfPresent,
  openChildDir,
  openDir,
  Pacer,
  realChildDir,
  removeEntry,
} from './files.js';
import { GitError, writeChunk, type Git } from './git.js';
import { ownPath, type RunAs } from './identity.js';
import { reservedName, type Layout } from './layout.js';
import type { Logger } from './log.js';
import {
  SANDBOX_CHANGE_BOUNDS,
  SANDBOX_SCRATCH_DIR,
  SANDBOX_TREE_POLICY,
  type ChangesResponse,
  type RemoveCheckoutResult,
  type UploadResult,
} from './protocol.js';

/**
 * At most 255 characters, the file system's name limit: the checkout
 * directory and its upload state are both named exactly the slug.
 */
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

/**
 * The checkout directory an upload acts in: pinned by its descriptor (every
 * change and every git call goes through it) and its identity, to check that
 * its name still leads to it.
 */
interface CheckoutRoot {
  path: string;
  dir: Dir;
  dev: number;
  ino: number;
}

/** The repository directory (`<checkout>/.git`) an upload commits to, by identity. */
interface Repository {
  dev: number;
  ino: number;
}

/** The lstat of `target`; null when it does not exist; any other failure is `UnreadablePath`. */
function inspect(target: string, entryPath: string): fs.Stats | null {
  try {
    return lstatIfPresent(target);
  } catch (err) {
    throw new UnreadablePath(entryPath, err);
  }
}

function notADirectory(slug: string): RequestError {
  return new RequestError(409, 'not-a-directory', `the checkout ${slug} is not a directory`);
}

/** A link (`ELOOP`) or a file (`ENOTDIR`) where a directory was opened. */
function blocked(err: unknown): boolean {
  return errorCode(err) === 'ELOOP' || errorCode(err) === 'ENOTDIR';
}

function unsafePath(entryPath: string): RequestError {
  return new RequestError(409, 'unsafe-path', `a parent of ${entryPath} changed during the upload`);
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

const treeDigest = (root: string, files: TreeManifestEntry[]): string =>
  manifestDigest({
    version: TREE_TRANSFER_VERSION,
    root,
    files,
    totalBytes: files.reduce((sum, entry) => sum + entry.size, 0),
  });

/**
 * The checkouts under `/workspace/<slug>`. Each is a git repository of its
 * own at `/workspace/<slug>/.git` (remote-less, owned by the command
 * account): every upload is committed to `main` and becomes the index, so
 * repository tooling sees a normal repository (`git status`, `git diff`,
 * `rev-parse HEAD`) and the repository's own `.gitignore` decides what is
 * ignored (and untracked files in `SANDBOX_SCRATCH_DIR`). The transfer never carries `.git`, so the directory never
 * collides with an upload. Transferable files are those of
 * `git ls-files --cached --others --exclude-standard`, as they are on disk.
 * The last upload's manifest is daemon state
 * (`/workspace/.sandbox/checkouts/<slug>`, JSON): the base of `changes` and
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

  /**
   * Slugs with an upload whose directory still exists. A checkout whose
   * directory can't be inspected is listed (its digest then says it can't
   * be read), never dropped; a state directory that can't be read fails.
   */
  list(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.deps.layout.checkoutState);
    } catch (err) {
      if (absentError(err)) return [];
      throw err;
    }
    // A temporary state file starts with a dot, which no slug does.
    return names.filter((slug) => SLUG_RE.test(slug) && this.present(slug)).sort();
  }

  /**
   * Whether `slug` has an upload (its state file exists); the file API acts
   * only inside such a checkout and opens its directory itself.
   */
  has(slug: string): boolean {
    return SLUG_RE.test(slug) && lstatIfPresent(this.statePath(slug)) !== null;
  }

  /** Whether the checkout directory exists, or exists but can't be inspected. */
  private present(slug: string): boolean {
    try {
      return lstatIfPresent(path.join(this.deps.layout.root, slug))?.isDirectory() === true;
    } catch {
      return true;
    }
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
    const stat = lstatIfPresent(dir);
    if (stat === null) return null;
    if (!stat.isDirectory()) throw notADirectory(slug);
    return dir;
  }

  /**
   * Opens the checkout directory through a descriptor of `/workspace`,
   * making it (owned by the command account) when absent; a link or file
   * there is refused.
   */
  private openRoot(slug: string): CheckoutRoot {
    const workspace = openDir(this.deps.layout.root);
    let dir: Dir;
    try {
      dir = realChildDir(workspace, slug, this.deps.runAs, false);
    } catch (err) {
      if (blocked(err)) throw notADirectory(slug);
      throw err;
    } finally {
      workspace.close();
    }
    const { dev, ino } = fs.fstatSync(dir.fd);
    return { path: path.join(this.deps.layout.root, slug), dir, dev, ino };
  }

  private statePath(slug: string): string {
    return path.join(this.deps.layout.checkoutState, slug);
  }

  /** The last upload's manifest; null when there is none (a state that can't be read throws). */
  private readState(slug: string): TreeManifest | null {
    let text: string;
    try {
      text = fs.readFileSync(this.statePath(slug), 'utf8');
    } catch (err) {
      if (absentError(err)) return null;
      throw err;
    }
    return JSON.parse(text) as TreeManifest;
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
        } catch (err) {
          if (!(err instanceof UnreadablePath)) throw err;
          this.deps.log('upload-failed', { slug, error: err.message });
          throw new RequestError(500, 'unreadable-path', err.message);
        } finally {
          this.applied += 1;
        }
      });
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * `DELETE /v1/checkouts/<slug>`: removes the upload state first (the file
   * API and the report stop seeing the checkout at once), then the
   * directory, whatever a command left in it, through descriptors (a link
   * there or below it is removed, never followed). Runs alone for the slug,
   * like an upload.
   */
  async removeCheckout(slug: string): Promise<RemoveCheckoutResult> {
    return this.withLock(slug, async () => {
      try {
        const dir = path.join(this.deps.layout.root, slug);
        const removed =
          lstatIfPresent(this.statePath(slug)) !== null || lstatIfPresent(dir) !== null;
        await fs.promises.rm(this.statePath(slug), { force: true });
        const workspace = openDir(this.deps.layout.root);
        try {
          await removeEntry(workspace, slug, new Pacer());
        } finally {
          workspace.close();
        }
        this.deps.cache.prune(`${slug}/`, new Set());
        await this.deps.cache.save();
        this.deps.log('checkout-removed', { slug, removed });
        return { removed };
      } finally {
        this.applied += 1;
      }
    });
  }

  /**
   * Replaces the transferable files. A transferable file the upload would
   * remove that exists but can't be inspected fails the upload before
   * anything changes: it is never taken for gone. A failure after the
   * commit (such a file, or a write, failing in between) points `main` and
   * the index back at the previous upload and writes no new manifest, so the
   * previous upload stays the base of `changes`; the files are whatever the
   * failed replacement left, and the next upload replaces them.
   */
  private async apply(slug: string, tree: string, manifest: TreeManifest): Promise<UploadResult> {
    const root = this.openRoot(slug);
    try {
      return await this.applyIn(slug, root, tree, manifest);
    } finally {
      root.dir.close();
    }
  }

  /**
   * `apply` in the pinned checkout: git runs in it (`/proc/self/fd/<fd>` as
   * its working directory) and every removal and placement opens its parents
   * from it, so a command that moves or swaps a directory meanwhile never
   * redirects a change outside the checkout (README, "Unsafe paths").
   */
  private async applyIn(
    slug: string,
    root: CheckoutRoot,
    tree: string,
    manifest: TreeManifest,
  ): Promise<UploadResult> {
    const { git } = this.deps;
    const cwd = root.dir.proc;
    await this.ensureRepository(root);
    const dotGit = fs.lstatSync(root.dir.child('.git'));
    const repository: Repository = { dev: dotGit.dev, ino: dotGit.ino };
    const incoming = new Set(manifest.files.map((entry) => entry.path));
    const pacer = new Pacer();
    const reader = new EntryReader(root.dir, null);
    const obsolete: string[] = [];
    try {
      for (const entryPath of await this.transferable(cwd)) {
        await pacer.step();
        if (!incoming.has(entryPath) && reader.stat(entryPath) !== null) obsolete.push(entryPath);
      }
    } finally {
      reader.close();
    }
    const digest = manifestDigest(manifest);
    // Commit first: if git refuses, the checkout is still untouched.
    const parent = await this.commit(cwd, tree, manifest, digest);
    let indexReplaced = false;
    let removed = 0;
    try {
      for (const entryPath of obsolete) {
        await pacer.step();
        if (this.remove(root, entryPath)) removed += 1;
      }
      for (const entry of manifest.files) {
        await pacer.step();
        await this.place(root, tree, entry, pacer);
      }
      await git.run(['symbolic-ref', 'HEAD', UPLOAD_REF], { cwd });
      indexReplaced = true;
      await git.run(['read-tree', UPLOAD_REF], { cwd });
      // No hash is cached for the placed files: a command may already have
      // rewritten one. The next walk hashes them from what is on disk.
      // A fixed-length name: a slug may take the whole name limit.
      const temp = path.join(
        this.deps.layout.checkoutState,
        `.upload-${randomBytes(6).toString('hex')}`,
      );
      fs.writeFileSync(temp, canonicalManifestJson(manifest), { mode: 0o644, flag: 'wx' });
      fs.renameSync(temp, this.statePath(slug));
    } catch (err) {
      // Roll back only in the repository this upload started in: if the
      // checkout root or its .git was replaced meanwhile, git in the checkout
      // would act on another repository's refs, so the rollback is skipped.
      if (this.sameRepository(root, repository)) {
        await this.restoreMain(cwd, parent, indexReplaced).catch((restoreErr: unknown) => {
          this.deps.log('upload-restore-failed', { slug, error: String(restoreErr) });
        });
      } else this.deps.log('upload-restore-skipped', { slug, reason: 'checkout replaced' });
      throw err;
    }
    // In the foreground: a detached gc would outlive the request.
    await git
      .run(['-c', 'gc.autoDetach=false', 'gc', '--auto', '--quiet'], { cwd })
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

  /**
   * The checkout root is still the upload's directory and its `.git` still
   * the directory the upload committed to (same device and inode), not
   * another repository a command put in its place.
   */
  private sameRepository(root: CheckoutRoot, repository: Repository): boolean {
    try {
      this.checkRoot(root, '.git');
      const stat = fs.lstatSync(root.dir.child('.git'));
      return stat.isDirectory() && stat.dev === repository.dev && stat.ino === repository.ino;
    } catch {
      return false;
    }
  }

  /** Points `main` (and the index, if it was replaced) back at the previous upload. */
  private async restoreMain(cwd: string, parent: string, index: boolean): Promise<void> {
    const { git } = this.deps;
    if (parent === '') {
      await git.run(['update-ref', '-d', UPLOAD_REF], { cwd });
      if (index) await git.run(['read-tree', '--empty'], { cwd });
      return;
    }
    await git.run(['update-ref', UPLOAD_REF, parent], { cwd });
    if (index) await git.run(['read-tree', UPLOAD_REF], { cwd });
  }

  /** A real `.git` directory (anything else there is replaced by a fresh repository). */
  private async ensureRepository(root: CheckoutRoot): Promise<void> {
    const stat = lstatIfPresent(root.dir.child('.git'));
    if (stat?.isDirectory() === true) return;
    if (stat !== null) {
      this.checkRoot(root, '.git');
      await removeEntry(root.dir, '.git', new Pacer());
    }
    await this.deps.git.run(['init', '--quiet', `--initial-branch=main`], { cwd: root.dir.proc });
  }

  /**
   * Commits the staged tree to `main` with `git fast-import` (one pack, no
   * loose objects); resolves the previous `main` commit ('' when none).
   */
  private async commit(
    cwd: string,
    tree: string,
    manifest: TreeManifest,
    digest: string,
  ): Promise<string> {
    const { git } = this.deps;
    const parent = await git
      .run(['rev-parse', '--quiet', '--verify', `${UPLOAD_REF}^{commit}`], { cwd })
      .then((out) => out.toString('utf8').trim())
      .catch((err: unknown) => {
        // A deadline or other Git failure doesn't mean this is the first upload.
        if (err instanceof GitError && err.exitCode === 1) return '';
        throw err;
      });
    const message = `sandbox upload ${digest}\n`;
    await git.feed(['fast-import', '--quiet'], { cwd }, async (stdin: Writable) => {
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
    return parent;
  }

  /**
   * Opens every parent of `entryPath` below the pinned checkout, one after
   * the other with `O_DIRECTORY | O_NOFOLLOW` (README, "Unsafe paths"),
   * right before a removal: nothing is reused across operations. Null when a
   * parent is gone (nothing below it to act on). A parent that is a link or
   * file now fails the upload with `unsafe-path`; one that can't be opened
   * otherwise with `UnreadablePath`. The caller closes the directories.
   */
  private openParents(root: CheckoutRoot, parts: string[], entryPath: string): Dir[] | null {
    const chain: Dir[] = [];
    try {
      for (const part of parts) {
        try {
          chain.push(openChildDir(chain.at(-1) ?? root.dir, part));
        } catch (err) {
          if (errorCode(err) === 'ENOENT') {
            for (const dir of chain) dir.close();
            return null;
          }
          if (blocked(err)) throw unsafePath(entryPath);
          throw new UnreadablePath(entryPath, err);
        }
      }
      return chain;
    } catch (err) {
      for (const dir of chain) dir.close();
      throw err;
    }
  }

  /** The checkout's name still leads to the directory the upload started in. */
  private checkRoot(root: CheckoutRoot, entryPath: string): void {
    const stat = inspect(root.path, entryPath);
    if (stat?.isDirectory() !== true || stat.dev !== root.dev || stat.ino !== root.ino) {
      throw unsafePath(entryPath);
    }
  }

  /**
   * Opens every parent of `entryPath` below the pinned checkout as a real
   * directory, making a missing one and replacing a link or file in the way
   * (never what a link points to); one a command keeps swapping fails the
   * upload with `unsafe-path`. The caller closes the result unless it is the
   * checkout itself.
   */
  private realParents(root: CheckoutRoot, parts: string[], entryPath: string): Dir {
    let dir = root.dir;
    try {
      for (const part of parts) {
        const next = realChildDir(dir, part, this.deps.runAs, true);
        if (dir !== root.dir) dir.close();
        dir = next;
      }
      return dir;
    } catch (err) {
      if (dir !== root.dir) dir.close();
      if (blocked(err)) throw unsafePath(entryPath);
      throw err;
    }
  }

  /**
   * Moves one staged entry into place: by its name in its pinned parent, so
   * a parent a command swaps for a link meanwhile is never followed. A
   * directory in the way (holding files a build left) is removed through
   * descriptors first.
   */
  private async place(
    root: CheckoutRoot,
    tree: string,
    entry: TreeManifestEntry,
    pacer: Pacer,
  ): Promise<void> {
    const staged = path.join(tree, entry.path);
    if (entry.kind === 'file') fs.chmodSync(staged, entry.mode === '100755' ? 0o755 : 0o644);
    ownPath(staged, this.deps.runAs);
    this.checkRoot(root, entry.path);
    const parts = entry.path.split('/');
    const name = parts.pop() ?? entry.path;
    const parent = this.realParents(root, parts, entry.path);
    try {
      if (lstatIfPresent(parent.child(name))?.isDirectory() === true) {
        await removeEntry(parent, name, pacer);
      }
      fs.renameSync(staged, parent.child(name));
    } finally {
      if (parent !== root.dir) parent.close();
    }
  }

  /**
   * Removes one transferable file or link and the directories it leaves
   * empty, each by its name in its pinned parent. One that exists but can't
   * be inspected throws `UnreadablePath`. A parent that can't be removed
   * stays: an empty directory is nothing transferable.
   */
  private remove(root: CheckoutRoot, entryPath: string): boolean {
    this.checkRoot(root, entryPath);
    const parts = entryPath.split('/');
    const name = parts.pop() ?? entryPath;
    const chain = this.openParents(root, parts, entryPath);
    if (chain === null) return false;
    try {
      const parent = chain.at(-1) ?? root.dir;
      const stat = inspect(parent.child(name), entryPath);
      if (stat === null || !(stat.isFile() || stat.isSymbolicLink())) return false;
      try {
        fs.unlinkSync(parent.child(name));
      } catch (err) {
        if (!absentError(err)) throw err;
      }
      // Deepest first; a directory that isn't empty (or not one any more) stays.
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        try {
          fs.rmdirSync((chain[i - 1] ?? root.dir).child(parts[i] ?? ''));
        } catch {
          break;
        }
      }
      return true;
    } finally {
      for (const dir of chain) dir.close();
    }
  }

  /**
   * `git ls-files --cached --others --exclude-standard` in `cwd`: the
   * transferable paths. Untracked files in the root's scratch directory
   * (`SANDBOX_SCRATCH_DIR`) never are.
   */
  private async transferable(cwd: string): Promise<string[]> {
    const out = await this.deps.git.run(
      [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        `--exclude=/${SANDBOX_SCRATCH_DIR}/`,
        '-z',
      ],
      { cwd },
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
   * entries nor gone. The walk gives the event loop a turn every few
   * milliseconds, so a request's deadline fires on time however many cached
   * files it stats.
   */
  private async current(
    slug: string,
    dir: Dir,
  ): Promise<{ entries: TreeManifestEntry[]; unreadable: UnreadablePath[] }> {
    const { cache } = this.deps;
    const prefix = `${slug}/`;
    const reader = new EntryReader(dir, { store: cache, prefix });
    const pacer = new Pacer();
    const entries: TreeManifestEntry[] = [];
    const unreadable: UnreadablePath[] = [];
    const seen = new Set<string>();
    try {
      for (const entryPath of await this.transferable(dir.proc)) {
        await pacer.step();
        let observed: Observation | null;
        try {
          observed = await reader.observe(entryPath);
        } catch (err) {
          if (!(err instanceof UnreadablePath)) throw err;
          seen.add(`${prefix}${entryPath}`); // its cached hash stays for when it can be read again
          unreadable.push(err);
          continue;
        }
        if (observed === null) continue;
        if (observed.kind === 'symlink') {
          entries.push({
            kind: 'symlink',
            path: entryPath,
            mode: '120000',
            target: observed.target.toString('utf8'),
            size: observed.target.length,
            sha256: sha256(observed.target),
          });
          continue;
        }
        seen.add(`${prefix}${entryPath}`);
        entries.push({
          kind: 'file',
          path: entryPath,
          mode: observed.executable ? '100755' : '100644',
          size: observed.size,
          sha256: observed.sha256,
        });
      }
    } finally {
      reader.close();
    }
    cache.prune(prefix, seen);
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
    return this.withExisting(slug, async (dir, base) => {
      const { entries: files, unreadable } = await this.current(slug, dir);
      if (unreadable[0] !== undefined) throw unreadable[0];
      return treeDigest(base.root, files);
    });
  }

  /** Pins an uploaded checkout for the whole operation, including both changes passes. */
  private withExisting<T>(
    slug: string,
    work: (dir: Dir, base: TreeManifest) => Promise<T>,
  ): Promise<T> {
    return this.withLock(slug, async () => {
      const target = this.directory(slug);
      const base = this.readState(slug);
      const missing = () => new RequestError(404, 'no-checkout', `no uploaded checkout ${slug}`);
      if (target === null || base === null) throw missing();
      let dir: Dir;
      try {
        dir = openDir(target);
      } catch (err) {
        if (blocked(err)) throw notADirectory(slug);
        if (absentError(err)) throw missing();
        throw err;
      }
      try {
        return await work(dir, base);
      } finally {
        dir.close();
      }
    });
  }

  /**
   * The transferable files that differ from the last upload, within the
   * change bounds. A file that exists but can't be read makes the answer
   * incomplete (naming it): it is neither a change nor a deletion. A changed
   * file's content is read through one descriptor, never more than the bytes
   * the bounds still allow plus one; a file that grew past them, or whose
   * content is no longer what the walk hashed, makes the answer incomplete
   * too.
   */
  changes(slug: string): Promise<ChangesResponse> {
    return this.withExisting(slug, async (dir, base) => {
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
        digest: null,
      });
      const scratch = `${SANDBOX_SCRATCH_DIR}/`;
      if (
        changed.some((entry) => entry.path.startsWith(scratch)) ||
        deleted.some((name) => name.startsWith(scratch))
      )
        return incomplete(
          `indexed changes in ${scratch} cannot be transferred; keep recordings untracked and restore any modified tracked files there`,
        );
      if (unreadable[0] !== undefined) {
        const more = unreadable.length > 1 ? ` (and ${unreadable.length - 1} more)` : '';
        return incomplete(`${unreadable[0].message}${more}`);
      }
      const bounds = SANDBOX_CHANGE_BOUNDS;
      if (changed.length > bounds.maxFiles) {
        return incomplete(`${changed.length} changed files exceed the bound (${bounds.maxFiles})`);
      }
      const reader = new EntryReader(dir, null);
      const pacer = new Pacer();
      let total = 0;
      const files: WorkChangedEntry[] = [];
      try {
        for (const entry of changed) {
          await pacer.step();
          validateRelativePath(entry.path);
          if (entry.kind === 'symlink') {
            const target = validateLinkTarget(entry.target, entry.path);
            files.push({ kind: 'symlink', path: entry.path, mode: '120000', target });
            continue;
          }
          const exceeded = `changed files exceed the size bounds at ${entry.path}`;
          if (entry.size > bounds.maxFileBytes || total + entry.size > bounds.maxTotalBytes) {
            return incomplete(exceeded);
          }
          let observed: Observation | null;
          try {
            observed = await reader.observe(
              entry.path,
              Math.min(bounds.maxFileBytes, bounds.maxTotalBytes - total),
            );
          } catch (err) {
            if (err instanceof TooLarge) return incomplete(exceeded);
            if (err instanceof UnreadablePath) return incomplete(err.message);
            throw err;
          }
          if (
            observed?.kind !== 'file' ||
            observed.content === null ||
            observed.sha256 !== entry.sha256 ||
            (observed.executable ? '100755' : '100644') !== entry.mode
          ) {
            return incomplete(new UnreadablePath(entry.path, 'changed while reading').message);
          }
          total += observed.size;
          files.push({
            kind: 'file',
            path: entry.path,
            mode: entry.mode,
            contentB64: observed.content.toString('base64'),
          });
        }
        return validateWorkChanges(
          {
            files,
            deleted,
            complete: true,
            omitted: [],
            reason: null,
            digest: treeDigest(base.root, current),
          },
          bounds,
        );
      } catch (err) {
        if (err instanceof TransferError) return incomplete(err.message);
        throw err;
      } finally {
        reader.close();
      }
    });
  }
}
