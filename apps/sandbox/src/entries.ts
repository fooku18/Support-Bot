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
 * Each attempt resolves the path below the pinned checkout and uses the
 * same pinned parent to inspect and read the entry. A file is read through one
 * descriptor whose inode is the one its lstat found and whose stat is the
 * same before and after the read (at most its size plus one byte is read,
 * so a growing file is noticed at its first extra byte); a path whose type
 * or content changes in between is inspected again (`ATTEMPTS` times), then
 * reported as unreadable. A path is gone only when its lstat (or a
 * parent's) says it does not exist, or a parent is no real directory.
 */
export class EntryReader {
  constructor(
    private readonly root: Dir,
    private readonly cache: { store: DigestCache; prefix: string } | null,
  ) {}

  /** The lstat of `full`: null when it is gone; any other failure is `UnreadablePath`. */
  private lstat(full: string, entryPath: string): fs.BigIntStats | null {
    try {
      return fs.lstatSync(full, { bigint: true });
    } catch (err) {
      if (absentError(err)) return null;
      throw new UnreadablePath(entryPath, err);
    }
  }

  /** Pins each parent in turn. Only the last descriptor is kept for the observation. */
  private openParent(parts: string[], entryPath: string): Dir | null {
    let parent = this.root;
    try {
      for (const part of parts) {
        const next = openChildDir(parent, part);
        if (parent !== this.root) parent.close();
        parent = next;
      }
      return parent;
    } catch (err) {
      if (parent !== this.root) parent.close();
      if (absentError(err) || errorCode(err) === 'ELOOP') return null;
      throw new UnreadablePath(entryPath, err);
    }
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
    const parent = this.openParent(parts, entryPath);
    if (parent === null) return null;
    try {
      return this.transferableStat(parent.child(name), entryPath);
    } finally {
      if (parent !== this.root) parent.close();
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
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const parent = this.openParent(parts, entryPath);
      if (parent === null) return null;
      try {
        const full = parent.child(name);
        const stat = this.transferableStat(full, entryPath);
        if (stat === null) return null;
        const result = stat.isSymbolicLink()
          ? this.readLink(full, entryPath)
          : await this.readFile(full, entryPath, stat, ceiling);
        if (result !== null) return result;
      } finally {
        if (parent !== this.root) parent.close();
      }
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
