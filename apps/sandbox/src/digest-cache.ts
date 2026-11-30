import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/** Stat fields that identify one version of a file (nanoseconds as strings). */
interface FileVersion {
  size: string;
  mtime: string;
  ctime: string;
}

interface CacheEntry extends FileVersion {
  sha256: string;
}

const CACHE_VERSION = 1;
const READ_CHUNK = 256 * 1024;
const NOFOLLOW_READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

function versionOf(stat: fs.BigIntStats): FileVersion {
  return { size: String(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) };
}

function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return a.size === b.size && a.mtime === b.mtime && a.ctime === b.ctime;
}

/**
 * SHA-256 per file, keyed by path, size, mtime and ctime, persisted on the
 * claim (`/workspace/.sandbox/digest-cache`). A resume over an unchanged
 * tree stats each file instead of re-reading it (the uncached digest of two
 * checkouts took 46–83 s on gVisor). Any write to a file changes its ctime,
 * so a cached hash is never reused for changed content.
 */
export class DigestCache {
  /** Files read and hashed since the last `takeCounts`. */
  private hashed = 0;
  /** Files whose cached hash was reused since the last `takeCounts`. */
  private reused = 0;
  private dirty = false;

  private constructor(
    private readonly file: string,
    private readonly entries: Map<string, CacheEntry>,
  ) {}

  /** Loads the cache; a missing or unreadable file starts empty. */
  static load(file: string): DigestCache {
    const entries = new Map<string, CacheEntry>();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        version?: unknown;
        entries?: Record<string, CacheEntry>;
      };
      if (parsed.version === CACHE_VERSION && parsed.entries !== undefined) {
        for (const [key, entry] of Object.entries(parsed.entries)) entries.set(key, entry);
      }
    } catch {
      // No cache yet, or a damaged one: every file is hashed once more.
    }
    return new DigestCache(file, entries);
  }

  /** The hash of `full` (a regular file whose lstat is `stat`), from the cache or read. */
  async hash(key: string, full: string, stat: fs.BigIntStats): Promise<string> {
    const version = versionOf(stat);
    const cached = this.entries.get(key);
    if (cached !== undefined && sameVersion(cached, version)) {
      this.reused += 1;
      return cached.sha256;
    }
    const handle = await fs.promises.open(full, NOFOLLOW_READ);
    let sha256: string;
    let after: fs.BigIntStats;
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(READ_CHUNK);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
      }
      sha256 = hash.digest('hex');
      after = await handle.stat({ bigint: true });
    } finally {
      await handle.close();
    }
    this.hashed += 1;
    // A file written while it was read is not cached: the next request reads it again.
    if (sameVersion(versionOf(after), version)) this.remember(key, stat, sha256);
    return sha256;
  }

  /** Records a hash the daemon already verified (an uploaded file). */
  remember(key: string, stat: fs.BigIntStats, sha256: string): void {
    this.entries.set(key, { ...versionOf(stat), sha256 });
    this.dirty = true;
  }

  /** Drops the entries below `prefix` that a full walk did not see. */
  prune(prefix: string, seen: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix) && !seen.has(key)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
  }

  takeCounts(): { hashed: number; reused: number } {
    const counts = { hashed: this.hashed, reused: this.reused };
    this.hashed = 0;
    this.reused = 0;
    return counts;
  }

  /** Writes the cache if it changed (temporary file, then rename). */
  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const temp = path.join(
      path.dirname(this.file),
      `.digest-cache-${randomBytes(6).toString('hex')}`,
    );
    const body = JSON.stringify({
      version: CACHE_VERSION,
      entries: Object.fromEntries(this.entries),
    });
    await fs.promises.writeFile(temp, body, { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(temp, this.file);
  }
}
