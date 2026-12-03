/**
 * The `static` provider: one fixed daemon (`SANDBOX_STATIC_URL`, token
 * `SANDBOX_STATIC_TOKEN`), for the Compose test instance and T3. It has no
 * objects to create or delete: acquire checks the daemon's health and
 * protocol and waits for its start work, like the Kubernetes provider.
 *
 * Every workspace shares the one sandbox, so the lifecycle acts on all of it:
 * - **suspend** stops every process and keeps the volume, as a deleted pod
 *   on a kept claim does: the daemon's commands (`DELETE /v1/processes`) and
 *   every container but the sentinel (`docker stop`). Files, images, named
 *   volumes, the checkouts and the stored Compose overrides stay, so the
 *   next acquire's digest compare skips the upload. That acquire reports
 *   `resumed` for every workspace that held the sandbox before the suspend.
 * - **close** (and `reset`, between test scenarios) also removes those
 *   containers, unused named volumes and networks, every checkout, every
 *   provided git dependency with its URL rewrites, the media and the stored
 *   Compose overrides; images and the build cache stay as a cache. A closed
 *   workspace's next step uploads its checkouts from the mirror again, and a
 *   scenario never clones an earlier scenario's dependency or sees its
 *   screenshots or generated overrides.
 * - Retention never closes it: one old thread must not wipe the sandbox of
 *   the thread that runs now. There is no idle sweep; a cancel suspends.
 */
import { SANDBOX_PROTOCOL, SENTINEL_CONTAINER } from '../../../../sandbox/src/protocol.js';
import type { StageLogger } from '../logger.js';
import { systemClock, type Clock } from './clock.js';
import {
  DaemonClient,
  daemonRefused,
  workspaceSettled,
  type HealthResponse,
  type WorkspaceReport,
} from './daemon-client.js';
import type { SandboxHandle, SandboxLease, SandboxProvider } from './provider.js';
import { SandboxError } from './provider.js';

export interface StaticProviderOptions {
  url: string;
  token: string;
  readyTimeoutSeconds: number;
  log: StageLogger;
  clock?: Clock;
  pollMs?: number;
}

/** What a reset (or a close) removed. */
export interface StaticResetReport {
  processes: number;
  containers: number;
  checkouts: number;
  gitDependencies: number;
  media: number;
  composeOverrides: number;
}

/** Bound of the Docker commands of a suspend or a reset. */
const DOCKER_COMMAND_TIMEOUT_MS = 180_000;

/** IDs of every container but the sentinel (`-a`: also the stopped ones). */
const otherContainers = (all: boolean) =>
  `docker ps ${all ? '-a ' : ''}--no-trunc --format '{{.ID}} {{.Names}}' | awk '$2 != "${SENTINEL_CONTAINER}" { print $1 }'`;

/** Counts the IDs in `$ids`; prints `containers=<n>` last. */
const COUNT = 'n=0; for id in $ids; do n=$((n + 1)); done';

/** The suspend's Docker part: every container but the sentinel stops; nothing is removed. */
export const STATIC_SUSPEND_SCRIPT = `set -euo pipefail
ids=$(${otherContainers(false)})
${COUNT}
if [ "$n" -gt 0 ]; then docker stop $ids > /dev/null; fi
echo "containers=$n"`;

/** The close's Docker part: those containers go, then unused named volumes and networks. */
export const STATIC_RESET_SCRIPT = `set -euo pipefail
ids=$(${otherContainers(true)})
${COUNT}
if [ "$n" -gt 0 ]; then docker rm --force $ids > /dev/null; fi
docker volume prune --all --force > /dev/null
docker network prune --force > /dev/null
echo "containers=$n"`;

export class StaticSandboxProvider implements SandboxProvider {
  readonly kind = 'static' as const;
  private readonly clock: Clock;
  /** Workspaces that acquired since the last suspend or close. */
  private readonly holders = new Set<string>();
  /** Workspaces whose next acquire resumes after a suspend. */
  private readonly suspended = new Set<string>();
  /** The pipeline wait's suspend and every acquisition, one at a time. */
  private exclusive: Promise<unknown> = Promise.resolve();

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.exclusive.then(work, work);
    this.exclusive = run.catch(() => {});
    return run;
  }

  constructor(private readonly options: StaticProviderOptions) {
    this.clock = options.clock ?? systemClock;
  }

  private client(): DaemonClient {
    return new DaemonClient(this.options.url, this.options.token);
  }

  /** Polls until the daemon answers with the agent's protocol and its start work settled. */
  private async ready(
    signal?: AbortSignal,
  ): Promise<{ health: HealthResponse; workspace: WorkspaceReport; readyMs: number }> {
    const startedAt = this.clock.now();
    const deadline = startedAt + this.options.readyTimeoutSeconds * 1000;
    const daemon = this.client();
    let last: string;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const health = await daemon.health();
        if (health.protocol !== SANDBOX_PROTOCOL)
          throw new SandboxError(
            'protocolMismatch',
            `sandbox protocol ${health.protocol} does not match the agent's protocol ${SANDBOX_PROTOCOL}`,
          );
        const workspace = await daemon.workspace();
        if (workspaceSettled(workspace))
          return { health, workspace, readyMs: this.clock.now() - startedAt };
        last = 'start work pending';
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        if (daemonRefused(error, 'unauthorized'))
          throw new SandboxError('unavailable', 'the static sandbox refused SANDBOX_STATIC_TOKEN');
        last = (error as Error).message;
      }
      if (this.clock.now() >= deadline)
        throw new SandboxError('unavailable', `the static sandbox is not ready: ${last}`);
      await this.clock.sleep(this.options.pollMs ?? 2000, signal);
    }
  }

  async acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle> {
    const { health, workspace, readyMs } = await this.ready(signal);
    // Never inside a pipeline wait's suspend: it would stop this workspace's work.
    const resumed = await this.serialized(async () => {
      const was = this.suspended.delete(workspaceId);
      this.holders.add(workspaceId);
      return was;
    });
    return {
      workspaceId,
      endpoint: this.options.url,
      token: this.options.token,
      podName: null,
      podUid: null,
      claimName: null,
      claimUid: null,
      nodeName: null,
      health,
      workspace,
      resumed,
      adopted: false,
      readyMs,
      loss: null,
    };
  }

  /** One fixed daemon has no lifecycle to hold: the lease only acquires. */
  async lease(workspaceId: string): Promise<SandboxLease> {
    return { acquire: (signal) => this.acquire(workspaceId, signal), release: () => {} };
  }

  /** Nothing of a static sandbox belongs to one workspace: a sweeper's close changes nothing. */
  async closeUnlessBusy(): Promise<boolean> {
    return true;
  }

  /**
   * Phase C's pipeline wait: the shared sandbox is suspended (processes and
   * containers stopped) only while no other workspace has used it since its
   * last suspend, so another thread's work is never stopped. Otherwise it
   * stays as it is (a static sandbox has no idle sweep). An acquisition
   * waits for a suspend in progress.
   */
  async suspendUnlessBusy(workspaceId: string, busy: () => boolean): Promise<boolean> {
    // Serialized with acquisitions: no workspace takes the sandbox between
    // the check and the end of the suspend.
    return this.serialized(async () => {
      if (busy() || [...this.holders].some((holder) => holder !== workspaceId)) return false;
      if (!this.holders.has(workspaceId)) return true;
      await this.suspend(workspaceId);
      return true;
    });
  }

  /** No workspace holds a sandbox of its own. */
  openWorkspaces(): string[] {
    return [];
  }

  /** Runs a fixed script in the sandbox; its last line is `containers=<n>`. */
  private async docker(daemon: DaemonClient, script: string, what: string): Promise<number> {
    const result = await daemon.exec({ command: script, timeoutMs: DOCKER_COMMAND_TIMEOUT_MS });
    const count = /containers=(\d+)\s*$/.exec(result.output);
    if (result.exitCode !== 0 || count === null)
      throw new SandboxError(
        'unavailable',
        `the static sandbox's ${what} failed: ${result.timedOut ? 'timed out' : `exit ${result.exitCode ?? result.signal}`}: ${result.output.trim().slice(-300)}`,
      );
    return Number(count[1]);
  }

  /** Stops every process and every container but the sentinel; the volume stays. */
  async suspend(workspaceId: string): Promise<void> {
    const daemon = this.client();
    const processes = await daemon.stopAllProcesses();
    const containers = await this.docker(daemon, STATIC_SUSPEND_SCRIPT, 'suspend');
    for (const holder of [...this.holders, workspaceId]) this.suspended.add(holder);
    this.holders.clear();
    this.options.log.info(
      `static sandbox suspended workspace=${workspaceId.slice(0, 16)} processes=${processes} containers=${containers}`,
    );
  }

  /** The reset of the whole sandbox; see the header. */
  async close(workspaceId: string): Promise<void> {
    const report = await this.reset();
    this.options.log.info(
      `static sandbox closed workspace=${workspaceId.slice(0, 16)} processes=${report.processes} containers=${report.containers} checkouts=${report.checkouts} gitDependencies=${report.gitDependencies} media=${report.media} composeOverrides=${report.composeOverrides}`,
    );
  }

  /**
   * Back to an empty sandbox (images and the build cache kept): the live
   * runner's reset between scenarios (`sandbox-reset.mjs`) and the close.
   * Waits for the daemon first, so it works right after the sandbox started.
   */
  async reset(signal?: AbortSignal): Promise<StaticResetReport> {
    await this.ready(signal);
    const daemon = this.client();
    const processes = await daemon.stopAllProcesses();
    const containers = await this.docker(daemon, STATIC_RESET_SCRIPT, 'reset');
    let checkouts = 0;
    for (const slug of Object.keys((await daemon.workspace(signal)).checkouts))
      if (await daemon.removeCheckout(slug, signal)) checkouts += 1;
    const gitDependencies = await daemon.removeGitDependencies(signal);
    const media = await daemon.removeMedia(signal);
    const composeOverrides = await daemon.removeComposeOverrides(signal);
    this.holders.clear();
    this.suspended.clear();
    return { processes, containers, checkouts, gitDependencies, media, composeOverrides };
  }

  async reconcile(): Promise<void> {}

  async sweep(): Promise<void> {}
}
