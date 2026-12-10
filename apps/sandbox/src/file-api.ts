import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { RequestError } from './errors.js';
import { Dir, DIR_FLAGS, Pacer, removeContents } from './files.js';
import { grepInWorker, GrepTimeout } from './grep.js';
import type { RunAs } from './identity.js';
import { reservedName } from './layout.js';
import {
  SANDBOX_COPY_MAX_BYTES,
  SANDBOX_COPY_MAX_DEPTH,
  SANDBOX_COPY_MAX_ENTRIES,
  SANDBOX_FILE_MAX_BYTES,
  SANDBOX_FILE_MAX_PATH_BYTES,
  SANDBOX_GREP_MAX_CONTEXT_LINES,
  SANDBOX_GREP_MAX_FILE_BYTES,
  SANDBOX_GREP_MAX_FILES,
  SANDBOX_GREP_MAX_MATCHES,
  SANDBOX_GREP_MAX_PATTERN,
  SANDBOX_LIST_MAX_DEPTH,
  SANDBOX_LIST_MAX_ENTRIES,
  type CopyRequest,
  type FileInfo,
  type FileType,
  type GrepRequest,
  type GrepResult,
  type ListEntry,
  type ListResult,
  type MkdirRequest,
  type MoveRequest,
  type RemoveRequest,
  type WriteOptions,
} from './protocol.js';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
/** A file to read: never through a link, never blocking on a FIFO. */
const READ_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
/** A new temporary file: created here, never through a link. */
const TEMP_FLAGS = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;
/** Linux's `O_PATH` (x86-64 and arm64), which `fs.constants` doesn't export. */
const O_PATH = 0o10000000;
const CHUNK = 1024 * 1024;

/** A grep stops by itself after `soft` ms and its worker is ended after `hard` ms. */
const GREP_LIMITS_MS = { soft: 30_000, hard: 60_000 };

const SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/;

export const invalidPath = (message: string) => new RequestError(400, 'invalid-path', message);
const refused = (message: string) => new RequestError(403, 'refused', message);
const noSuchPath = (where: string) =>
  new RequestError(404, 'no-such-path', `no such file or directory: ${where}`);
const exists = (where: string) => new RequestError(409, 'exists', `${where} already exists`);
const notADirectory = (where: string) =>
  new RequestError(409, 'not-a-directory', `${where} is not a directory`);
const isADirectory = (where: string) =>
  new RequestError(409, 'is-a-directory', `${where} is a directory`);
export const tooLarge = (message: string) => new RequestError(413, 'too-large', message);

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** A file system error of an operation on `where`, as the protocol's error. */
function mapped(err: unknown, where: string): unknown {
  switch (code(err)) {
    case 'ENOENT':
      return noSuchPath(where);
    case 'EEXIST':
      return exists(where);
    case 'ENOTDIR':
      return notADirectory(where);
    case 'EISDIR':
      return isADirectory(where);
    case 'ENOTEMPTY':
      return new RequestError(409, 'not-empty', `${where} is not empty`);
    case 'ELOOP':
      return refused(`${where} goes through a symbolic link`);
    case 'EINVAL':
      return invalidPath(`${where}: invalid operation (into its own subtree?)`);
    case 'ENOSPC':
      return new RequestError(507, 'no-space', 'the workspace volume is full');
    case 'EACCES':
    case 'EPERM':
      return new RequestError(403, 'permission-denied', `permission denied: ${where}`);
    default:
      return err;
  }
}

/** Runs `work`, turning a file system error into the protocol's error for `where`. */
function fsCall<T>(where: string, work: () => T): T {
  try {
    return work();
  } catch (err) {
    throw mapped(err, where);
  }
}

/** A parsed request path: `/workspace/<slug>/<parts…>`. */
export interface FilePath {
  /** As requested. */
  raw: string;
  slug: string;
  /** Components below the checkout; empty for the checkout directory itself. */
  parts: string[];
}

/**
 * A request path (README "File API"): null is `/workspace` itself. Syntax
 * errors are `invalid-path`; anything that can't lie in a checkout (a
 * reserved or non-checkout top-level name, a `.git` component) is `refused`.
 */
export function parseFilePath(raw: unknown, what = 'path'): FilePath | null {
  if (typeof raw !== 'string') throw invalidPath(`${what} must be a string`);
  if (Buffer.byteLength(raw) > SANDBOX_FILE_MAX_PATH_BYTES) {
    throw invalidPath(`${what} exceeds ${SANDBOX_FILE_MAX_PATH_BYTES} bytes`);
  }
  if (raw === '') return null;
  const shown = raw.slice(0, 200);
  if (raw.includes('\0') || raw.includes('\\')) {
    throw invalidPath(`${what} contains a NUL or a backslash: ${shown}`);
  }
  if (raw.startsWith('/')) throw invalidPath(`${what} must be relative to /workspace: ${shown}`);
  const [slug = '', ...parts] = raw.split('/');
  for (const part of [slug, ...parts]) {
    if (part === '' || part === '.' || part === '..') {
      throw invalidPath(`${what} has an empty, . or .. component: ${shown}`);
    }
    if (Buffer.byteLength(part) > 255) throw invalidPath(`a name in ${what} exceeds 255 bytes`);
  }
  if (reservedName(slug) || !SLUG_RE.test(slug)) {
    throw refused(`${shown} is not inside a checkout`);
  }
  if ([slug, ...parts].some((part) => part.toLowerCase() === '.git')) {
    throw refused(`${shown}: git control data is not part of the file API`);
  }
  return { raw, slug, parts };
}

/** The mode a written file gets: a replaced one keeps its permission bits, a new one 0644. */
function permissionBits(stat: fs.Stats | null): number {
  return stat === null ? 0o644 : stat.mode & 0o777;
}

/**
 * The file API on the checkouts (protocol 2; README "File API"). Every
 * operation reaches its target by opening one directory component after the
 * other below the checkout with `O_NOFOLLOW` and acting on names relative to
 * the last one (`/proc/self/fd/<fd>/<name>`), so no parent component is
 * ever a link, also when a command swaps one concurrently. Reads resolve
 * links first and then walk the resolved path the same way.
 */
export class WorkspaceFiles {
  private readonly root: string;

  constructor(
    private readonly deps: {
      /** `/workspace`. */
      root: string;
      runAs: RunAs;
      /** Whether `slug` is an uploaded checkout. */
      hasCheckout: (slug: string) => boolean;
      /** Checkout slugs for a listing of `/workspace`. */
      checkouts: () => string[];
      /** Tests shorten them. */
      grepLimitsMs?: { soft: number; hard: number };
    },
  ) {
    this.root = fs.realpathSync(deps.root);
  }

  // --- walking ---------------------------------------------------------------

  /** Opens the checkout directory (a real directory, never a link). */
  private openCheckout(slug: string): Dir {
    if (!this.deps.hasCheckout(slug)) throw noSuchPath(slug);
    const root = fs.openSync(this.root, O_RDONLY | O_DIRECTORY);
    try {
      return this.openChild(new Dir(root, ''), slug);
    } finally {
      fs.closeSync(root);
    }
  }

  /** Opens `name` below `parent` as a directory; a link is `refused`, a file `not-a-directory`. */
  private openChild(parent: Dir, name: string): Dir {
    const rel = parent.childRel(name);
    try {
      return new Dir(fs.openSync(parent.child(name), DIR_FLAGS), rel);
    } catch (err) {
      if (code(err) === 'ENOTDIR' || code(err) === 'ELOOP') {
        // O_DIRECTORY | O_NOFOLLOW gives ENOTDIR for a link: say which it is.
        const stat = fsCall(rel, () => fs.lstatSync(parent.child(name)));
        if (stat.isSymbolicLink()) throw refused(`${rel} is a symbolic link`);
        throw notADirectory(rel);
      }
      throw mapped(err, rel);
    }
  }

  /**
   * Opens the directory `parts` below the checkout, never through a link.
   * With `create`, missing directories are made (0755, the command account).
   */
  private openDir(slug: string, parts: string[], create: boolean): Dir {
    let dir = this.openCheckout(slug);
    try {
      for (const name of parts) {
        let next: Dir;
        try {
          next = this.openChild(dir, name);
        } catch (err) {
          if (!create || !(err instanceof RequestError) || err.code !== 'no-such-path') throw err;
          this.makeDirectory(dir, name, 0o755);
          next = this.openChild(dir, name);
        }
        dir.close();
        dir = next;
      }
      return dir;
    } catch (err) {
      dir.close();
      throw err;
    }
  }

  /**
   * Creates `name` below `dir` (an existing one is fine), owned by the
   * command account. A command may replace the new name before its mode and
   * owner are set, so they are set through a descriptor of what is there,
   * opened like every walked directory: a link or a file in its place is
   * refused, never followed.
   */
  private makeDirectory(dir: Dir, name: string, mode: number): void {
    try {
      fs.mkdirSync(dir.child(name), { mode });
    } catch (err) {
      if (code(err) === 'EEXIST') return;
      throw mapped(err, dir.childRel(name));
    }
    const made = this.openChild(dir, name);
    try {
      fs.fchmodSync(made.fd, mode);
      const { runAs } = this.deps;
      if (runAs !== null) fs.fchownSync(made.fd, runAs.uid, runAs.gid);
    } finally {
      made.close();
    }
  }

  /**
   * Hands the link `name` below `dir`, just made, to the command account
   * through an `O_PATH` descriptor of the link itself: whatever a command
   * put in its place (a hard link to another file) is refused.
   */
  private ownLink(dir: Dir, name: string): void {
    const { runAs } = this.deps;
    if (runAs === null) return;
    const where = dir.childRel(name);
    const fd = fsCall(where, () => fs.openSync(dir.child(name), O_PATH | O_NOFOLLOW));
    try {
      if (!fs.fstatSync(fd).isSymbolicLink()) throw refused(`${where} changed while it was copied`);
      // The descriptor's /proc entry leads to the link itself, never to its target.
      fs.chownSync(`/proc/self/fd/${fd}`, runAs.uid, runAs.gid);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** The parent directory of a path that will be changed, and its last name. */
  private parentOf(target: FilePath, create: boolean): { dir: Dir; name: string } {
    const name = target.parts.at(-1);
    if (name === undefined) throw refused(`${target.slug} is the checkout itself`);
    return { dir: this.openDir(target.slug, target.parts.slice(0, -1), create), name };
  }

  /**
   * The path with every link resolved, as components below its checkout;
   * refused unless it resolves inside the same checkout and outside `.git`.
   */
  private resolve(target: FilePath): string[] {
    const checkout = path.join(this.root, target.slug);
    let real: string;
    try {
      real = fs.realpathSync(path.join(checkout, ...target.parts));
    } catch (err) {
      if (code(err) === 'ENOTDIR') throw noSuchPath(target.raw);
      throw mapped(err, target.raw);
    }
    if (real === checkout) return [];
    if (!real.startsWith(`${checkout}/`)) {
      throw refused(`${target.raw} resolves outside its checkout`);
    }
    const parts = real.slice(checkout.length + 1).split('/');
    if (parts.some((part) => part.toLowerCase() === '.git')) {
      throw refused(`${target.raw} resolves into git control data`);
    }
    return parts;
  }

  /**
   * The parent of the resolved path, its last name and its lstat (never a
   * link: one put there since the resolution is refused).
   */
  private resolved(target: FilePath): {
    dir: Dir;
    name: string;
    stat: fs.Stats;
    parts: string[];
  } {
    const parts = this.resolve(target);
    const name = parts.at(-1);
    if (name === undefined) {
      // The checkout directory: a Dir of its parent would be /workspace itself.
      const dir = this.openCheckout(target.slug);
      try {
        const stat = fs.fstatSync(dir.fd);
        return { dir: this.openCheckoutParent(), name: target.slug, stat, parts };
      } finally {
        dir.close();
      }
    }
    const dir = this.openDir(target.slug, parts.slice(0, -1), false);
    try {
      const stat = fsCall(dir.childRel(name), () => fs.lstatSync(dir.child(name)));
      if (stat.isSymbolicLink()) throw refused(`${target.raw} changed while it was resolved`);
      return { dir, name, stat, parts };
    } catch (err) {
      dir.close();
      throw err;
    }
  }

  private openCheckoutParent(): Dir {
    return new Dir(fs.openSync(this.root, O_RDONLY | O_DIRECTORY), '');
  }

  // --- reads -------------------------------------------------------------------

  private info(raw: string, rel: string, stat: fs.Stats, link: string | null): FileInfo {
    return {
      path: raw,
      name: path.posix.basename(raw),
      type: fileType(stat),
      size: stat.isDirectory() ? 0 : stat.size,
      mtimeMs: Math.trunc(stat.mtimeMs),
      birthtimeMs: Math.trunc(stat.birthtimeMs),
      mode: stat.mode & 0o777,
      symlinkTarget: link,
      realPath: rel,
    };
  }

  /** `GET /v1/files/stat`. */
  stat(raw: unknown): FileInfo {
    const target = parseFilePath(raw);
    if (target === null) {
      const stat = fs.statSync(this.root);
      return { ...this.info('', '', stat, null), name: '' };
    }
    const { dir, stat, parts } = this.resolved(target);
    try {
      return this.info(target.raw, [target.slug, ...parts].join('/'), stat, this.linkText(target));
    } finally {
      dir.close();
    }
  }

  /** The text of the requested path's last component when it is a link (its parents resolved). */
  private linkText(target: FilePath): string | null {
    if (target.parts.length === 0) return null;
    const full = path.join(this.root, target.slug, ...target.parts);
    try {
      return fs.lstatSync(full).isSymbolicLink() ? fs.readlinkSync(full) : null;
    } catch {
      return null;
    }
  }

  /** `GET /v1/files/content`: a regular file's bytes (bounded) and its mtime. */
  read(raw: unknown): { content: Buffer; mtimeMs: number } {
    const target = parseFilePath(raw);
    if (target === null) throw isADirectory('/workspace');
    const { dir, name, stat } = this.resolved(target);
    try {
      if (stat.isDirectory()) throw isADirectory(target.raw);
      if (!stat.isFile()) throw refused(`${target.raw} is not a regular file`);
      if (stat.size > SANDBOX_FILE_MAX_BYTES) {
        throw tooLarge(`${target.raw} has ${stat.size} bytes, more than ${SANDBOX_FILE_MAX_BYTES}`);
      }
      const fd = fsCall(target.raw, () => fs.openSync(dir.child(name), READ_FLAGS));
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) {
          throw refused(`${target.raw} changed while it was opened`);
        }
        const content = readBounded(fd, SANDBOX_FILE_MAX_BYTES, target.raw);
        return { content, mtimeMs: Math.trunc(fs.fstatSync(fd).mtimeMs) };
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      dir.close();
    }
  }

  /** `GET /v1/files/list`. */
  async list(
    raw: unknown,
    options: { depth: number; hidden: boolean; gitignores: boolean; skip: string[] },
  ): Promise<ListResult> {
    if (options.depth < 1 || options.depth > SANDBOX_LIST_MAX_DEPTH) {
      throw invalidPath(`depth must be 1–${SANDBOX_LIST_MAX_DEPTH}`);
    }
    const target = parseFilePath(raw);
    if (target === null) {
      return {
        entries: this.deps
          .checkouts()
          .map((slug) => ({ path: slug, name: slug, type: 'directory' })),
      };
    }
    const { dir: parent, name, stat, parts } = this.resolved(target);
    let dir: Dir;
    try {
      if (!stat.isDirectory()) throw notADirectory(target.raw);
      dir = parts.length === 0 ? this.openCheckout(target.slug) : this.openChild(parent, name);
    } finally {
      parent.close();
    }
    const entries: ListEntry[] = [];
    const checkout = path.join(this.root, target.slug);
    const pacer = new Pacer();
    const walk = async (current: Dir, prefix: string, depth: number): Promise<void> => {
      for (const entryName of names(current)) {
        await pacer.step();
        if (entryName.toLowerCase() === '.git') continue;
        const hiddenName = entryName.startsWith('.');
        if (hiddenName && !options.hidden && !(options.gitignores && entryName === '.gitignore')) {
          continue;
        }
        let entryStat: fs.Stats;
        try {
          entryStat = fs.lstatSync(current.child(entryName));
        } catch {
          continue; // gone since the readdir
        }
        if (entryStat.isDirectory() && options.skip.includes(entryName)) continue;
        const entryPath = prefix === '' ? entryName : `${prefix}/${entryName}`;
        const entry: ListEntry = { path: entryPath, name: entryName, type: fileType(entryStat) };
        if (entryStat.isFile()) entry.size = entryStat.size;
        if (entryStat.isSymbolicLink()) {
          entry.isSymlink = true;
          entry.type = 'file';
          try {
            entry.symlinkTarget = fs.readlinkSync(current.child(entryName));
            const real = fs.realpathSync(path.join(this.root, current.rel, entryName));
            const inside =
              real.startsWith(`${checkout}/`) &&
              !real
                .slice(checkout.length + 1)
                .split('/')
                .some((part) => part.toLowerCase() === '.git');
            if (inside && fs.statSync(real).isDirectory()) entry.type = 'directory';
          } catch {
            // dangling or unreadable: a file that can't be opened
          }
        }
        entries.push(entry);
        if (entries.length > SANDBOX_LIST_MAX_ENTRIES) {
          throw tooLarge(`more than ${SANDBOX_LIST_MAX_ENTRIES} entries; list less deep`);
        }
        if (entryStat.isDirectory() && depth < options.depth) {
          let child: Dir;
          try {
            child = this.openChild(current, entryName);
          } catch {
            continue; // replaced since the lstat: never followed
          }
          try {
            await walk(child, entryPath, depth + 1);
          } finally {
            child.close();
          }
        }
      }
    };
    try {
      await walk(dir, '', 1);
    } finally {
      dir.close();
    }
    return { entries };
  }

  /** `POST /v1/files/grep`: the search runs in a worker over descriptors opened here. */
  async grep(request: GrepRequest): Promise<GrepResult> {
    const target = parseFilePath(request.path);
    if (target === null) throw refused('search inside a checkout');
    const flags = request.caseSensitive === false ? 'i' : '';
    const limits = this.deps.grepLimitsMs ?? GREP_LIMITS_MS;
    const { dir, name, stat, parts } = this.resolved(target);
    let root: Dir | null = null;
    try {
      if (stat.isDirectory()) {
        root = parts.length === 0 ? this.openCheckout(target.slug) : this.openChild(dir, name);
      }
      const job = {
        base: (root ?? dir).proc,
        file: root === null ? name : null,
        pattern: request.pattern,
        flags,
        includeHidden: request.includeHidden ?? false,
        maxCountPerFile: request.maxCountPerFile ?? Number.MAX_SAFE_INTEGER,
        maxTotalMatches: Math.min(
          request.maxTotalMatches ?? SANDBOX_GREP_MAX_MATCHES,
          SANDBOX_GREP_MAX_MATCHES,
        ),
        contextLines: request.contextLines ?? 0,
        skip: request.skipDirectoryNames ?? [],
        maxFiles: SANDBOX_GREP_MAX_FILES,
        maxFileBytes: SANDBOX_GREP_MAX_FILE_BYTES,
        deadline: Date.now() + limits.soft,
      };
      return await grepInWorker(job, limits.hard);
    } catch (err) {
      if (err instanceof GrepTimeout) throw new RequestError(504, 'grep-timeout', err.message);
      throw err;
    } finally {
      root?.close();
      dir.close();
    }
  }

  // --- writes ------------------------------------------------------------------

  /**
   * Writes `name` below `dir` atomically: `fill` writes a temporary file in
   * the same directory (the command account's, `mode`), which is then
   * renamed over the target, or hard-linked to it when nothing may be
   * replaced (EEXIST if something appeared).
   */
  private async place(
    dir: Dir,
    name: string,
    mode: number,
    replace: boolean,
    fill: (fd: number) => Promise<void>,
  ): Promise<void> {
    const temp = dir.child(`.sandbox-write-${randomBytes(8).toString('hex')}`);
    const where = dir.childRel(name);
    const fd = fsCall(where, () => fs.openSync(temp, TEMP_FLAGS, 0o600));
    try {
      try {
        await fill(fd);
        const { runAs } = this.deps;
        if (runAs !== null) fs.fchownSync(fd, runAs.uid, runAs.gid);
        fs.fchmodSync(fd, mode);
      } finally {
        fs.closeSync(fd);
      }
      if (replace) fs.renameSync(temp, dir.child(name));
      else fs.linkSync(temp, dir.child(name));
    } catch (err) {
      throw mapped(err, where);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  /** `PUT /v1/files/content`. */
  async write(raw: unknown, body: Buffer, options: WriteOptions): Promise<FileInfo> {
    const target = parseFilePath(raw);
    if (target === null) throw refused('/workspace itself is not a file');
    const { overwrite = true, parents = true, append = false, expectedMtimeMs } = options;
    const { dir, name } = this.parentOf(target, parents);
    try {
      const current = lstatOrNull(dir, name);
      if (current?.isSymbolicLink()) {
        throw refused(`${target.raw} is a symbolic link; write its target instead`);
      }
      if (current?.isDirectory()) throw isADirectory(target.raw);
      if (current !== null && !current.isFile()) {
        throw refused(`${target.raw} is not a regular file`);
      }
      if (current !== null && !overwrite && !append) throw exists(target.raw);
      if (
        current !== null &&
        expectedMtimeMs !== undefined &&
        Math.trunc(current.mtimeMs) !== expectedMtimeMs
      ) {
        throw new RequestError(
          409,
          'stale',
          `${target.raw} changed: mtime ${Math.trunc(current.mtimeMs)}, expected ${expectedMtimeMs}`,
        );
      }
      let content = body;
      if (append && current !== null) {
        if (current.size + body.length > SANDBOX_FILE_MAX_BYTES) {
          throw tooLarge(`${target.raw} would exceed ${SANDBOX_FILE_MAX_BYTES} bytes`);
        }
        const fd = fsCall(target.raw, () => fs.openSync(dir.child(name), READ_FLAGS));
        try {
          if (fs.fstatSync(fd).ino !== current.ino) {
            throw refused(`${target.raw} changed while it was appended to`);
          }
          content = Buffer.concat([
            readBounded(fd, SANDBOX_FILE_MAX_BYTES - body.length, target.raw),
            body,
          ]);
        } finally {
          fs.closeSync(fd);
        }
      }
      await this.place(dir, name, permissionBits(current), overwrite || append, async (fd) =>
        writeAll(fd, content),
      );
      const written = fsCall(target.raw, () => fs.lstatSync(dir.child(name)));
      return this.info(target.raw, target.raw, written, null);
    } finally {
      dir.close();
    }
  }

  /** `POST /v1/files/mkdir`. */
  mkdir(request: MkdirRequest): void {
    const target = parseFilePath(request.path);
    if (target === null) return;
    const recursive = request.recursive ?? true;
    if (target.parts.length === 0) {
      this.openCheckout(target.slug).close();
      return;
    }
    const { dir, name } = this.parentOf(target, recursive);
    try {
      const current = lstatOrNull(dir, name);
      if (current?.isSymbolicLink()) throw refused(`${target.raw} is a symbolic link`);
      if (current !== null && !current.isDirectory()) throw exists(target.raw);
      if (current === null) this.makeDirectory(dir, name, 0o755);
    } finally {
      dir.close();
    }
  }

  /** `POST /v1/files/remove`. */
  async remove(request: RemoveRequest): Promise<void> {
    const target = parseFilePath(request.path);
    if (target === null) throw refused('/workspace itself cannot be removed');
    let parent: { dir: Dir; name: string };
    try {
      parent = this.parentOf(target, false);
    } catch (err) {
      if (request.force === true && err instanceof RequestError && err.code === 'no-such-path') {
        return;
      }
      throw err;
    }
    const { dir, name } = parent;
    try {
      const current = lstatOrNull(dir, name);
      if (current === null) {
        if (request.force === true) return;
        throw noSuchPath(target.raw);
      }
      if (!request.directory) {
        if (current.isDirectory()) throw isADirectory(target.raw);
        fsCall(target.raw, () => fs.unlinkSync(dir.child(name)));
        return;
      }
      if (!current.isDirectory()) throw notADirectory(target.raw);
      if (request.recursive === true) {
        const child = this.openChild(dir, name);
        try {
          await removeContents(child, new Pacer(), mapped);
        } finally {
          child.close();
        }
      }
      fsCall(target.raw, () => fs.rmdirSync(dir.child(name)));
    } finally {
      dir.close();
    }
  }

  /** `POST /v1/files/move`. */
  move(request: MoveRequest): void {
    const from = parseFilePath(request.from, 'from');
    const to = parseFilePath(request.to, 'to');
    if (from === null || to === null) throw refused('/workspace itself cannot be moved');
    if (to.raw === from.raw) return;
    if (to.raw.startsWith(`${from.raw}/`)) throw invalidPath(`${to.raw} is inside ${from.raw}`);
    const source = this.parentOf(from, false);
    try {
      const stat = lstatOrNull(source.dir, source.name);
      if (stat === null) throw noSuchPath(from.raw);
      const dest = this.parentOf(to, true);
      try {
        const existing = lstatOrNull(dest.dir, dest.name);
        if (existing?.isSymbolicLink() && !stat.isSymbolicLink()) {
          throw refused(`${to.raw} is a symbolic link`);
        }
        const overwrite = request.overwrite ?? true;
        if (existing !== null && !overwrite) throw exists(to.raw);
        const fromName = source.dir.child(source.name);
        const toName = dest.dir.child(dest.name);
        if (!overwrite && !stat.isDirectory()) {
          // Atomic no-replace: a hard link fails with EEXIST if the target appeared.
          fsCall(to.raw, () => fs.linkSync(fromName, toName));
          fsCall(from.raw, () => fs.unlinkSync(fromName));
        } else {
          fsCall(to.raw, () => fs.renameSync(fromName, toName));
        }
      } finally {
        dest.dir.close();
      }
    } finally {
      source.dir.close();
    }
  }

  /** `POST /v1/files/copy`. */
  async copy(request: CopyRequest, signal?: AbortSignal): Promise<void> {
    const budget = new CopyBudget(signal);
    budget.checkCancelled();
    const from = parseFilePath(request.from, 'from');
    const to = parseFilePath(request.to, 'to');
    if (from === null || to === null) throw refused('/workspace itself cannot be copied');
    const overwrite = request.overwrite ?? true;
    const source = this.resolved(from);
    try {
      const realFrom = [from.slug, ...source.parts].join('/');
      if (to.raw === realFrom || to.raw.startsWith(`${realFrom}/`)) {
        throw invalidPath(`${to.raw} is ${from.raw} or inside it`);
      }
      if (!source.stat.isDirectory()) {
        if (!source.stat.isFile()) throw refused(`${from.raw} is not a regular file`);
        if (source.stat.size > SANDBOX_COPY_MAX_BYTES) {
          throw tooLarge(`${from.raw} exceeds ${SANDBOX_COPY_MAX_BYTES} bytes`);
        }
        const dest = this.parentOf(to, true);
        try {
          await this.copyFile(source.dir, source.name, dest.dir, dest.name, {
            overwrite,
            strict: true,
            budget,
          });
        } finally {
          dest.dir.close();
        }
        return;
      }
      if (request.recursive !== true) throw isADirectory(from.raw);
      const tree =
        source.parts.length === 0
          ? this.openCheckout(from.slug)
          : this.openChild(source.dir, source.name);
      try {
        await measure(tree, new CopyBudget(signal));
        budget.checkCancelled();
        const dest = this.parentOf(to, true);
        try {
          const existing = lstatOrNull(dest.dir, dest.name);
          if (existing?.isSymbolicLink()) throw refused(`${to.raw} is a symbolic link`);
          if (existing !== null && !existing.isDirectory()) throw notADirectory(to.raw);
          if (existing === null) {
            this.makeDirectory(dest.dir, dest.name, source.stat.mode & 0o777);
          }
          const target = this.openChild(dest.dir, dest.name);
          try {
            await this.copyTree(tree, target, overwrite, budget, {
              sources: new Set(),
              destinations: new Set(),
            });
          } finally {
            target.close();
          }
        } finally {
          dest.dir.close();
        }
      } finally {
        tree.close();
      }
    } finally {
      source.dir.close();
    }
  }

  /** Copies one regular file's content (atomically, with its permission bits). */
  private async copyFile(
    from: Dir,
    fromName: string,
    to: Dir,
    toName: string,
    options: { overwrite: boolean; strict: boolean; budget: CopyBudget },
  ): Promise<void> {
    const where = to.childRel(toName);
    const existing = lstatOrNull(to, toName);
    if (existing?.isSymbolicLink()) throw refused(`${where} is a symbolic link`);
    if (existing?.isDirectory()) throw isADirectory(where);
    if (existing !== null && !options.overwrite) {
      if (options.strict) throw exists(where);
      return;
    }
    const source = from.childRel(fromName);
    const fd = fsCall(source, () => fs.openSync(from.child(fromName), READ_FLAGS));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw refused(`${source} is not a regular file`);
      await this.place(to, toName, stat.mode & 0o777, options.overwrite, async (out) => {
        const buffer = Buffer.alloc(CHUNK);
        for (;;) {
          await options.budget.step();
          const read = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) return;
          options.budget.addBytes(read);
          writeAll(out, buffer.subarray(0, read));
        }
      });
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Copies a directory's entries (links as links, never followed). */
  private async copyTree(
    from: Dir,
    to: Dir,
    overwrite: boolean,
    budget: CopyBudget,
    identities: { sources: Set<string>; destinations: Set<string> },
    depth = 0,
  ): Promise<void> {
    const sourceId = directoryIdentity(from);
    const targetId = directoryIdentity(to);
    if (
      sourceId === targetId ||
      identities.destinations.has(sourceId) ||
      identities.sources.has(targetId)
    ) {
      throw refused('source and destination directories overlap during copy');
    }
    identities.sources.add(sourceId);
    identities.destinations.add(targetId);
    for (const name of await budget.names(from)) {
      await budget.step();
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(from.child(name));
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        const existing = lstatOrNull(to, name);
        if (existing !== null) {
          if (!overwrite) continue;
          if (existing.isDirectory()) throw isADirectory(to.childRel(name));
          fsCall(to.childRel(name), () => fs.unlinkSync(to.child(name)));
        }
        const text = fs.readlinkSync(from.child(name));
        fsCall(to.childRel(name), () => fs.symlinkSync(text, to.child(name)));
        this.ownLink(to, name);
      } else if (stat.isDirectory()) {
        checkCopyDepth(depth + 1);
        const source = this.openChild(from, name);
        try {
          // Check the opened directory before creating anything for this entry.
          if (identities.destinations.has(directoryIdentity(source))) {
            throw refused('source and destination directories overlap during copy');
          }
          const existing = lstatOrNull(to, name);
          if (existing !== null && !existing.isDirectory()) {
            if (existing.isSymbolicLink()) throw refused(`${to.childRel(name)} is a symbolic link`);
            throw notADirectory(to.childRel(name));
          }
          if (existing === null) this.makeDirectory(to, name, stat.mode & 0o777);
          const target = this.openChild(to, name);
          try {
            await this.copyTree(source, target, overwrite, budget, identities, depth + 1);
          } finally {
            target.close();
          }
        } finally {
          source.close();
        }
      } else if (stat.isFile()) {
        await this.copyFile(from, name, to, name, { overwrite, strict: false, budget });
      }
    }
  }
}

/** A grep request, checked before its NDJSON answer starts (an invalid one is a plain 400). */
export function validateGrep(body: unknown): GrepRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'invalid-request', 'the body must be a JSON object');
  }
  const request = body as Partial<Record<keyof GrepRequest, unknown>>;
  const fail = (message: string) => new RequestError(400, 'invalid-request', message);
  if (
    typeof request.pattern !== 'string' ||
    request.pattern === '' ||
    request.pattern.length > SANDBOX_GREP_MAX_PATTERN
  ) {
    throw new RequestError(
      400,
      'invalid-pattern',
      `pattern must be 1–${SANDBOX_GREP_MAX_PATTERN} characters`,
    );
  }
  for (const key of ['caseSensitive', 'includeHidden'] as const) {
    if (request[key] !== undefined && typeof request[key] !== 'boolean') {
      throw fail(`${key} must be a boolean`);
    }
  }
  const count = (key: 'maxCountPerFile' | 'maxTotalMatches' | 'contextLines', max: number) => {
    const value = request[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
      throw fail(`${key} must be an integer of 0–${max}`);
    }
  };
  count('maxCountPerFile', Number.MAX_SAFE_INTEGER);
  count('maxTotalMatches', Number.MAX_SAFE_INTEGER);
  count('contextLines', SANDBOX_GREP_MAX_CONTEXT_LINES);
  const skip = request.skipDirectoryNames;
  if (
    skip !== undefined &&
    (!Array.isArray(skip) ||
      skip.length > 100 ||
      !skip.every((name) => typeof name === 'string' && name.length <= 255))
  ) {
    throw fail('skipDirectoryNames must be at most 100 names');
  }
  try {
    // Compiling never runs the pattern; only the worker does.
    new RegExp(request.pattern, request.caseSensitive === false ? 'i' : '');
  } catch (err) {
    throw new RequestError(400, 'invalid-pattern', (err as Error).message.slice(0, 300));
  }
  return request as GrepRequest;
}

function fileType(stat: fs.Stats): FileType {
  if (stat.isDirectory()) return 'directory';
  return stat.isFile() ? 'file' : 'other';
}

function lstatOrNull(dir: Dir, name: string): fs.Stats | null {
  try {
    return fs.lstatSync(dir.child(name));
  } catch (err) {
    if (code(err) === 'ENOENT') return null;
    throw mapped(err, dir.childRel(name));
  }
}

/** The names in a directory, sorted; names that aren't valid UTF-8 can't be addressed and are left out. */
function names(dir: Dir): string[] {
  return fs
    .readdirSync(dir.proc, { encoding: 'buffer' })
    .map((name) => name.toString('utf8'))
    .filter((name) => !name.includes('�'))
    .sort();
}

function writeAll(fd: number, content: Buffer): void {
  let written = 0;
  while (written < content.length) {
    written += fs.writeSync(fd, content, written, content.length - written);
  }
}

/** Reads at most `max` bytes from `fd`; one more is `too-large`. */
function readBounded(fd: number, max: number, where: string): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const buffer = Buffer.alloc(Math.min(CHUNK, max + 1 - total));
    if (buffer.length === 0) throw tooLarge(`${where} exceeds ${max} bytes`);
    const read = fs.readSync(fd, buffer, 0, buffer.length, null);
    if (read === 0) break;
    chunks.push(buffer.subarray(0, read));
    total += read;
    if (total > max) throw tooLarge(`${where} exceeds ${max} bytes`);
  }
  return Buffer.concat(chunks);
}

/** The exact device and inode of an open directory, even if it is renamed. */
function directoryIdentity(dir: Dir): string {
  const { dev, ino } = fs.fstatSync(dir.fd, { bigint: true });
  return `${dev}:${ino}`;
}

function checkCopyDepth(depth: number): void {
  if (depth > SANDBOX_COPY_MAX_DEPTH) {
    throw tooLarge(`the copy exceeds ${SANDBOX_COPY_MAX_DEPTH} nested directories`);
  }
}

/** A separate budget for each pass: the preflight cannot bound a changing tree. */
class CopyBudget {
  private readonly pacer = new Pacer();
  private entries = 0;
  private bytes = 0;

  constructor(private readonly signal?: AbortSignal) {}

  checkCancelled(): void {
    if (this.signal?.aborted)
      throw new RequestError(499, 'copy-cancelled', 'the copy was cancelled');
  }

  async step(): Promise<void> {
    await this.pacer.step();
    this.checkCancelled();
  }

  addBytes(bytes: number): void {
    this.bytes += bytes;
    if (this.bytes > SANDBOX_COPY_MAX_BYTES) {
      throw tooLarge(`the copy exceeds ${SANDBOX_COPY_MAX_BYTES} bytes`);
    }
  }

  /** Bound the name snapshot before sorting, even if this directory grew after preflight. */
  async names(dir: Dir): Promise<string[]> {
    this.checkCancelled();
    const entries = fsCall(dir.rel, () => fs.opendirSync(dir.proc));
    const names: string[] = [];
    try {
      for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
        await this.step();
        const name = entry.name;
        if (name.toLowerCase() === '.git') continue;
        if (++this.entries > SANDBOX_COPY_MAX_ENTRIES) {
          throw tooLarge(`the copy exceeds ${SANDBOX_COPY_MAX_ENTRIES} entries`);
        }
        if (!name.includes('�')) names.push(name);
      }
      return names.sort();
    } finally {
      entries.closeSync();
    }
  }
}

/** Counts a directory tree against the copy bounds, never through a link. */
async function measure(dir: Dir, budget: CopyBudget, depth = 0): Promise<void> {
  for (const name of await budget.names(dir)) {
    await budget.step();
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir.child(name));
    } catch {
      continue;
    }
    if (stat.isFile()) budget.addBytes(stat.size);
    if (stat.isDirectory()) {
      checkCopyDepth(depth + 1);
      let child: Dir;
      try {
        child = new Dir(fs.openSync(dir.child(name), DIR_FLAGS), dir.childRel(name));
      } catch {
        continue;
      }
      try {
        await measure(child, budget, depth + 1);
      } finally {
        child.close();
      }
    }
  }
}
