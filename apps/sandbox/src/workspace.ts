import fs from 'node:fs';
import type { Checkouts } from './checkouts.js';
import type { DigestCache } from './digest-cache.js';
import type { DockerReport } from './docker/supervisor.js';
import { errorMessage, type Logger } from './log.js';
import type { WorkspaceReport } from './protocol.js';

/**
 * How long a request waits for a digest walk before it answers with
 * `digestsPending: true`; the agent's status requests give up after 10 s.
 */
const REFRESH_WAIT_MS = 5_000;
/** A walk no request received is served to the next request within this long. */
const UNCLAIMED_MAX_AGE_MS = 60_000;

/** Per checkout slug (any name, `__proto__` too: never a plain object's key). */
type Digests = ReadonlyMap<string, string | null>;

/** One completed walk over every checkout. */
interface WalkResult {
  /** `Checkouts.generation` when the walk started. */
  generation: number;
  digests: Digests;
  at: number;
  /** A request has been answered with it. */
  claimed: boolean;
}

interface Walk {
  generation: number;
  done: Promise<WalkResult>;
}

/**
 * `GET /v1/workspace`. After a start over an existing claim the digests are
 * computed once in the background (filling the hash cache) while the daemon
 * already answers; until then every digest is null and `digestsPending`
 * true. Afterwards each request gets a walk over the current tree (the hash
 * cache makes an unchanged file a `stat`), but never waits long for it: one
 * walk runs at a time and concurrent requests share it; a request it keeps
 * longer than `REFRESH_WAIT_MS` answers `digestsPending: true` with null
 * digests, and the walk's result goes to the next request (within
 * `UNCLAIMED_MAX_AGE_MS`, and only if no upload ended since the walk
 * started). The background pass's result is served the same way, so the
 * agent's first poll after it never walks again. A walk that fails (the
 * checkouts can't be listed) fails the requests waiting for it (500
 * `internal`); the next request starts a fresh walk.
 */
export class WorkspaceReporter {
  private initial = true;
  private running: Walk | null = null;
  private latest: WalkResult | null = null;
  private readonly waitMs: number;

  constructor(
    private readonly deps: {
      root: string;
      checkouts: Pick<Checkouts, 'list' | 'digest' | 'generation'>;
      cache: Pick<DigestCache, 'takeCounts'>;
      docker: () => DockerReport;
      log: Logger;
      /** Default `REFRESH_WAIT_MS`. */
      waitMs?: number;
    },
  ) {
    this.waitMs = deps.waitMs ?? REFRESH_WAIT_MS;
  }

  /**
   * The background pass after listening; never throws. A failed pass (the
   * checkouts can't be listed) is logged and leaves the digests to the next
   * request's own walk, so `digestsPending` stays true only until a walk
   * succeeds.
   */
  async computeDigests(): Promise<void> {
    const started = Date.now();
    try {
      const result = await this.refresh();
      this.initial = false;
      this.deps.log('digests-ready', {
        checkouts: result.digests.size,
        ms: Date.now() - started,
        ...this.deps.cache.takeCounts(),
      });
    } catch (err) {
      this.initial = false;
      this.deps.log('digests-failed', { ms: Date.now() - started, error: errorMessage(err) });
    }
  }

  private async digest(slug: string): Promise<string | null> {
    try {
      return await this.deps.checkouts.digest(slug);
    } catch (err) {
      this.deps.log('digest-failed', { slug, error: errorMessage(err) });
      return null;
    }
  }

  private async collect(): Promise<Digests> {
    const digests = new Map<string, string | null>();
    for (const slug of this.deps.checkouts.list()) digests.set(slug, await this.digest(slug));
    return digests;
  }

  /**
   * Starts a walk over every checkout as the running one. It rejects only
   * when the checkouts can't be listed; it stops being the running walk
   * either way, so the next request walks again.
   */
  private startWalk(generation: number): Walk {
    const walk: Walk = {
      generation,
      // A `then` callback always runs later, so `running` is set before it is cleared.
      done: this.collect().then(
        (digests) => {
          if (this.running === walk) this.running = null;
          const result: WalkResult = { generation, digests, at: Date.now(), claimed: false };
          this.latest = result;
          return result;
        },
        (err: unknown) => {
          if (this.running === walk) this.running = null;
          throw err;
        },
      ),
    };
    this.running = walk;
    return walk;
  }

  /**
   * A walk of the current generation: one that started after the last
   * upload ended. The running walk is waited for (so at most one walk ever
   * runs); a result an upload superseded, also while it was awaited, starts
   * another.
   */
  private async refresh(): Promise<WalkResult> {
    for (;;) {
      const walk = this.running ?? this.startWalk(this.deps.checkouts.generation);
      const result = await walk.done;
      if (result.generation === this.deps.checkouts.generation) return result;
    }
  }

  /**
   * The digests for one request, or null when no walk of the current
   * generation ends within the wait.
   */
  private async current(): Promise<Digests | null> {
    const latest = this.latest;
    if (
      latest !== null &&
      !latest.claimed &&
      latest.generation === this.deps.checkouts.generation &&
      Date.now() - latest.at <= UNCLAIMED_MAX_AGE_MS
    ) {
      latest.claimed = true;
      return latest.digests;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.waitMs);
    });
    try {
      for (;;) {
        const result = await Promise.race([this.refresh(), late]);
        if (result === null) return null;
        // An upload may have ended between the walk's end and this turn.
        if (result.generation !== this.deps.checkouts.generation) continue;
        result.claimed = true;
        return result.digests;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async report(): Promise<WorkspaceReport> {
    const stat = await fs.promises.statfs(this.deps.root);
    const digests = this.initial ? null : await this.current();
    // Own keys for every slug, `__proto__` included (an assignment would set the prototype).
    const checkouts: WorkspaceReport['checkouts'] = Object.fromEntries(
      digests === null
        ? this.deps.checkouts.list().map((slug) => [slug, { digest: null }])
        : [...digests].map(([slug, digest]) => [slug, { digest }]),
    );
    return {
      freeBytes: Number(stat.bavail) * Number(stat.bsize),
      ...this.deps.docker(),
      digestsPending: digests === null,
      checkouts,
    };
  }
}
