import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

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
/**
 * A file whose ctime is this close to the moment its read began is never
 * cached ("racily clean", as git calls it): a write in the same timestamp
 * tick (coarse kernel clocks, 1 s on some network file systems) would leave
 * size, mtime and ctime unchanged and its hash would hide the edit.
 */
const RACY_MS = 2_000;

function versionOf(stat: fs.BigIntStats): FileVersion {
  return { size: String(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) };
}

export function sameVersion(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * SHA-256 per file, keyed by path, size, mtime and ctime, persisted on the
 * claim (`/workspace/.sandbox/digest-cache`). A resume over an unchanged
 * tree stats each file instead of re-reading it (the uncached digest of two
 * checkouts took 46–83 s on gVisor). Every entry comes from one read whose
 * descriptor's stat was the same before and after (`EntryReader`), and
 * never from a file changed within `RACY_MS` of that read: any later write
 * changes the ctime, so a cached hash is never reused for changed content.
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
    private readonly racyMs: number,
  ) {}

  /** Loads the cache; a missing or unreadable file starts empty. */
  static load(file: string, options: { racyMs?: number } = {}): DigestCache {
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
    return new DigestCache(file, entries, options.racyMs ?? RACY_MS);
  }

  /** The cached hash of the file version `stat`, or null. */
  lookup(key: string, stat: fs.BigIntStats): string | null {
    const cached = this.entries.get(key);
    const version = versionOf(stat);
    if (
      cached === undefined ||
      cached.size !== version.size ||
      cached.mtime !== version.mtime ||
      cached.ctime !== version.ctime
    ) {
      return null;
    }
    this.reused += 1;
    return cached.sha256;
  }

  /**
   * Records the hash of a verified read: `stat` is the descriptor's stat,
   * the same before and after the read, which began at `readStartedMs`
   * (wall clock). A racily clean file is counted but not cached.
   */
  record(key: string, stat: fs.BigIntStats, sha256: string, readStartedMs: number): void {
    this.hashed += 1;
    if (stat.ctimeNs >= BigInt(Math.floor(readStartedMs - this.racyMs)) * 1_000_000n) {
      if (this.entries.delete(key)) this.dirty = true;
      return;
    }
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
