/**
 * The `static` provider: one fixed daemon (`SANDBOX_STATIC_URL`, token
 * `SANDBOX_STATIC_TOKEN`), for the Compose test instance and T3. It has no
 * objects to create or delete: acquire checks the daemon's health and
 * protocol and waits for its start work, like the Kubernetes provider.
 *
 * Every workspace shares the one sandbox, so the lifecycle acts on all of it:
 * - **suspend** stops every process and keeps the volume, as a deleted pod
 *   on a kept claim does: the daemon's commands (`DELETE /v1/processes`) and
 *   every workload container (`POST /v1/docker/cleanup/suspend`; the daemon
 *   matches containers by ID and replaces its sentinel). Files, images, named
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
import { SANDBOX_PROTOCOL } from '../../../../sandbox/src/protocol.js';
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

export class StaticSandboxProvider implements SandboxProvider {
  readonly kind = 'static' as const;
  private readonly clock: Clock;
  /** Workspaces that acquired since the last suspend or close. */
  private readonly holders = new Set<string>();
  /** Workspaces whose next acquire resumes after a suspend. */
  private readonly suspended = new Set<string>();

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
    const resumed = this.suspended.delete(workspaceId);
    this.holders.add(workspaceId);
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

  /** No workspace holds a sandbox of its own. */
  openWorkspaces(): string[] {
    return [];
  }

  /** Stops every process and every workload container; the volume stays. */
  async suspend(workspaceId: string): Promise<void> {
    const daemon = this.client();
    const processes = await daemon.stopAllProcesses();
    const containers = await daemon.dockerCleanup('suspend');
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
    const containers = await daemon.dockerCleanup('reset', signal);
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
