import fs from 'node:fs';
import type { Checkouts } from './checkouts.js';
import type { DigestCache } from './digest-cache.js';
import type { DockerReport } from './docker/supervisor.js';
import { errorMessage, type Logger } from './log.js';
import type { WorkspaceReport } from './protocol.js';

/**
 * `GET /v1/workspace`. After a start over an existing claim the digests are
 * computed once in the background (filling the hash cache) while the daemon
 * already answers; until then every digest is null and `digestsPending`
 * true. Afterwards each request recomputes them over the current tree.
 */
export class WorkspaceReporter {
  private pending = true;

  constructor(
    private readonly deps: {
      root: string;
      checkouts: Checkouts;
      cache: DigestCache;
      docker: () => DockerReport;
      log: Logger;
    },
  ) {}

  /** The background pass after listening; never throws. */
  async computeDigests(): Promise<void> {
    const started = Date.now();
    const slugs = this.deps.checkouts.list();
    for (const slug of slugs) await this.digest(slug);
    this.pending = false;
    this.deps.log('digests-ready', {
      checkouts: slugs.length,
      ms: Date.now() - started,
      ...this.deps.cache.takeCounts(),
    });
  }

  private async digest(slug: string): Promise<string | null> {
    try {
      return await this.deps.checkouts.digest(slug);
    } catch (err) {
      this.deps.log('digest-failed', { slug, error: errorMessage(err) });
      return null;
    }
  }

  async report(): Promise<WorkspaceReport> {
    const stat = await fs.promises.statfs(this.deps.root);
    const checkouts: WorkspaceReport['checkouts'] = {};
    for (const slug of this.deps.checkouts.list()) {
      checkouts[slug] = { digest: this.pending ? null : await this.digest(slug) };
    }
    return {
      freeBytes: Number(stat.bavail) * Number(stat.bsize),
      ...this.deps.docker(),
      digestsPending: this.pending,
      checkouts,
    };
  }
}
