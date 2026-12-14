import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { sameVersion, type DigestCache } from './digest-cache.js';
import { absentError, errorCode, openChildDir, type Dir } from './files.js';

/**
 * Opens a regular file for reading: never through a link at the last
 * component, and never blocking (a FIFO put in its place would otherwise
 * block the open until a writer appears).
 */
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const READ_CHUNK = 256 * 1024;
/** Observations of one path that a concurrent writer may spoil before it counts as unreadable. */
const ATTEMPTS = 3;

/** A transferable path that exists but could not be read (`EIO`, `EACCES`, a writer, …). */
export class UnreadablePath extends Error {
  constructor(
    readonly entryPath: string,
    cause: unknown,
  ) {
    const reason =
      typeof cause === 'string' ? cause : ((cause as NodeJS.ErrnoException).code ?? String(cause));
    super(`could not read ${entryPath}: ${reason}`);
  }
}

/** A file larger than the bytes a caller may read. */
export class TooLarge extends Error {
  constructor(readonly entryPath: string) {
    super(`${entryPath} exceeds the size bound`);
  }
}

/**
 * Errors of a read that a concurrent change of the path explains: it was
 * removed (`ENOENT`, `ENOTDIR`), a link replaced the file (`ELOOP` from
 * `O_NOFOLLOW`) or a file replaced the link (`EINVAL` from `readlink`). The
 * path is inspected again; only its lstat may say it is gone.
 */
function raceError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return absentError(err) || code === 'ELOOP' || code === 'EINVAL';
}

/** One consistent view of a transferable path. */
export type Observation =
  | { kind: 'symlink'; target: Buffer }
  | {
      kind: 'file';
      executable: boolean;
      size: number;
      sha256: string;
      /** The bytes, when the caller asked for them. */
      content: Buffer | null;
    };

/** The outcome of one read attempt: null when a concurrent change spoiled it. */
type Attempt = Observation | null;

/**
 * Reads the transferable paths of one checkout directory for one walk.
 * Each attempt resolves the path below the pinned checkout, keeping the
 * parents the previous path pinned where they match (a retry, and a path
 * that looks gone through them, resolves from the checkout again), and uses
 * the same pinned parent to inspect and read the entry. A file is read through one
 * descriptor whose inode is the one its lstat found and whose stat is the
 * same before and after the read (at most its size plus one byte is read,
 * so a growing file is noticed at its first extra byte); a path whose type
 * or content changes in between is inspected again (`ATTEMPTS` times), then
 * reported as unreadable. A path is gone only when its lstat (or a
 * parent's) says it does not exist, or a parent is no real directory.
 */
export class EntryReader {
  private readonly names: string[] = [];
  private readonly dirs: Dir[] = [];

  constructor(
    private readonly root: Dir,
    private readonly cache: { store: DigestCache; prefix: string } | null,
  ) {}

  close(): void {
    this.release(0);
  }

  private release(depth: number): void {
    while (this.dirs.length > depth) {
      this.dirs.pop()?.close();
      this.names.pop();
    }
  }

  /** The lstat of `full`: null when it is gone; any other failure is `UnreadablePath`. */
  private lstat(full: string, entryPath: string): fs.BigIntStats | null {
    try {
      return fs.lstatSync(full, { bigint: true });
    } catch (err) {
      if (absentError(err)) return null;
      throw new UnreadablePath(entryPath, err);
    }
  }

  /** Pins each parent in turn. */
  private openParent(
    parts: string[],
    entryPath: string,
    fresh: boolean,
  ): { dir: Dir; reused: boolean } | null {
    let shared = 0;
    if (!fresh)
      while (shared < this.names.length && this.names[shared] === parts[shared]) shared += 1;
    this.release(shared);
    try {
      for (const part of parts.slice(shared)) {
        this.dirs.push(openChildDir(this.dirs.at(-1) ?? this.root, part));
        this.names.push(part);
      }
    } catch (err) {
      this.release(0);
      if (shared > 0) return this.openParent(parts, entryPath, true);
      if (absentError(err) || errorCode(err) === 'ELOOP') return null;
      throw new UnreadablePath(entryPath, err);
    }
    return { dir: this.dirs.at(-1) ?? this.root, reused: shared > 0 };
  }

  /** Git supplies relative paths; descriptor lookups must use single, literal names. */
  private split(entryPath: string): { parts: string[]; name: string } {
    const parts = entryPath.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) {
      throw new UnreadablePath(entryPath, 'invalid path component');
    }
    const name = parts.pop() ?? entryPath;
    return { parts, name };
  }

  /** Stats a file or link without following links in its parents. */
  stat(entryPath: string): fs.BigIntStats | null {
    const { parts, name } = this.split(entryPath);
    for (let fresh = false; ; fresh = true) {
      const parent = this.openParent(parts, entryPath, fresh);
      if (parent === null) return null;
      const stat = this.transferableStat(parent.dir.child(name), entryPath);
      if (stat !== null || !parent.reused) return stat;
    }
  }

  private transferableStat(full: string, entryPath: string): fs.BigIntStats | null {
    const stat = this.lstat(full, entryPath);
    return stat !== null && (stat.isFile() || stat.isSymbolicLink()) ? stat : null;
  }

  /**
   * The path as it is now: null when gone. A file's hash comes from the
   * cache when its lstat matches a cached version and no content is asked
   * for; `ceiling` asks for the content and refuses a file larger than it
   * (`TooLarge`).
   */
  async observe(entryPath: string, ceiling?: number): Promise<Observation | null> {
    const { parts, name } = this.split(entryPath);
    let fresh = false;
    for (let attempt = 0; attempt < ATTEMPTS;) {
      const parent = this.openParent(parts, entryPath, fresh);
      if (parent === null) return null;
      const full = parent.dir.child(name);
      const stat = this.transferableStat(full, entryPath);
      fresh = true;
      if (stat === null) {
        if (!parent.reused) return null;
        continue;
      }
      const result = stat.isSymbolicLink()
        ? this.readLink(full, entryPath)
        : await this.readFile(full, entryPath, stat, ceiling);
      if (result !== null) return result;
      attempt += 1;
    }
    throw new UnreadablePath(entryPath, 'changed while reading');
  }

  private readLink(full: string, entryPath: string): Attempt {
    try {
      return {
        kind: 'symlink',
        target: fs.readlinkSync(full, { encoding: 'buffer' }),
      };
    } catch (err) {
      if (raceError(err)) return null;
      throw new UnreadablePath(entryPath, err);
    }
  }

  private async readFile(
    full: string,
    entryPath: string,
    stat: fs.BigIntStats,
    ceiling: number | undefined,
  ): Promise<Attempt> {
    const key = this.cache === null ? null : `${this.cache.prefix}${entryPath}`;
    if (ceiling === undefined && key !== null) {
      const cached = this.cache?.store.lookup(key, stat) ?? null;
      if (cached !== null) {
        return {
          kind: 'file',
          executable: (Number(stat.mode) & 0o111) !== 0,
          size: Number(stat.size),
          sha256: cached,
          content: null,
        };
      }
    }
    const startedMs = Date.now();
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(full, READ_FLAGS);
    } catch (err) {
      if (raceError(err)) return null;
      throw new UnreadablePath(entryPath, err);
    }
    try {
      const before = await handle.stat({ bigint: true });
      // Replaced (or a FIFO, a directory) since the lstat: inspect it again.
      if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) return null;
      if (ceiling !== undefined && before.size > BigInt(ceiling)) throw new TooLarge(entryPath);
      const size = Number(before.size);
      const content = ceiling === undefined ? null : Buffer.alloc(size);
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, size + 1));
      let total = 0;
      for (;;) {
        // One byte past the size: a file that grew is noticed at its first extra byte.
        const want = Math.min(chunk.length, size + 1 - total);
        const { bytesRead } = await handle.read(chunk, 0, want, total);
        if (bytesRead === 0) break;
        if (total + bytesRead > size) return null;
        hash.update(chunk.subarray(0, bytesRead));
        content?.set(chunk.subarray(0, bytesRead), total);
        total += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (total !== size || !sameVersion(before, after)) return null;
      const sha256 = hash.digest('hex');
      if (ceiling === undefined && key !== null) {
        this.cache?.store.record(key, before, sha256, startedMs);
      }
      return {
        kind: 'file',
        executable: (Number(before.mode) & 0o111) !== 0,
        size,
        sha256,
        content,
      };
    } catch (err) {
      if (err instanceof TooLarge || err instanceof UnreadablePath) throw err;
      throw new UnreadablePath(entryPath, err);
    } finally {
      await handle.close();
    }
  }
}
