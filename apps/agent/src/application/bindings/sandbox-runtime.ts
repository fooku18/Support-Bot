/**
 * The agent process's sandbox lifecycle in sandbox mode (handover section
 * 8b): one provider for the process, reconciled before coding runs use it,
 * swept periodically (idle TTL, park TTL, parked limit, stale intents and,
 * with publication, the task-completion sweep), the suspend after a user's
 * cancel and retention's close. Readiness failures
 * (no service account, missing RBAC, an unreachable API) make the sandbox
 * tools refuse with the logged reason; they never stop the agent, and the
 * next periodic pass tries again.
 */
import type { StageLogger } from '../../infrastructure/logger.js';
import type { AccessCheck } from '../../infrastructure/sandbox/kube-client.js';
import type { SandboxProvider } from '../../infrastructure/sandbox/provider.js';

type LifecycleProvider = SandboxProvider & { deniedAccess?(): Promise<AccessCheck[]> };

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

export class SandboxRuntime {
  private current: LifecycleProvider | null = null;
  private problem: string | null = 'the sandbox lifecycle has not started yet';
  private passing: Promise<void> | null = null;

  constructor(
    private readonly options: {
      /** Builds the provider (it may throw: no service account, for example). */
      provider: () => LifecycleProvider;
      /** `SANDBOX_COMMAND_TIMEOUT_MS`: the bound of `exec`. */
      commandTimeoutMs: number;
      log: StageLogger;
    },
  ) {}

  get commandTimeoutMs(): number {
    return this.options.commandTimeoutMs;
  }

  /** The provider once the lifecycle is ready, else null (see `unavailable`). */
  get provider(): SandboxProvider | null {
    return this.problem === null ? this.current : null;
  }

  /** Why the sandbox tools refuse now, or null when they may run. */
  unavailable(): string | null {
    return this.problem;
  }

  /**
   * Startup, before coding runs use the sandbox: the provider's access
   * check (Kubernetes RBAC) and the reconcile pass (adopt, finish
   * interrupted transitions, reap own orphans). Never throws.
   */
  async start(): Promise<void> {
    try {
      this.current ??= this.options.provider();
      const denied = (await this.current.deniedAccess?.()) ?? [];
      if (denied.length > 0)
        throw new Error(
          `the service account may not ${denied.map((d) => `${d.verb} ${d.resource}`).join(', ')}`,
        );
      await this.current.reconcile();
      this.problem = null;
      this.options.log.info(`sandbox lifecycle ready provider=${this.current.kind}`);
    } catch (error) {
      this.problem = `the sandbox is unavailable: ${message(error)}`;
      this.options.log.warn(`sandbox lifecycle unavailable reason=${message(error)}`);
    }
  }

  /**
   * The periodic pass: a failed start is tried again; else the provider's
   * sweep, then `after` with the ready provider (the task-completion sweep).
   * `after` never runs in a pass that retried a start; `unavailable` runs
   * instead when the retried start failed again (the pipeline watch's pass,
   * which needs no provider). One pass at a time; a call while one runs
   * joins it.
   */
  pass(
    after?: (provider: SandboxProvider) => Promise<void>,
    unavailable?: () => Promise<void>,
  ): Promise<void> {
    this.passing ??= (async () => {
      try {
        if (this.problem !== null) {
          await this.start();
          if (this.problem !== null) await unavailable?.();
          return;
        }
        const provider = this.current;
        if (provider === null) return;
        try {
          await provider.sweep();
        } catch (error) {
          this.options.log.warn(`sandbox sweep failed reason=${message(error)}`);
        }
        await after?.(provider);
      } catch (error) {
        this.options.log.warn(`sandbox sweep failed reason=${message(error)}`);
      } finally {
        this.passing = null;
      }
    })();
    return this.passing;
  }

  /**
   * Decision 85: a user's cancel suspends the thread's sandbox (pod deleted,
   * claim kept), after the cancelled run has stopped; a "try again" resumes
   * it warm. A suspend the parked limit defers is left to the idle sweep.
   */
  async afterCancel(workspaceId: string): Promise<void> {
    const provider = this.provider;
    if (provider === null) return;
    try {
      await provider.suspend(workspaceId);
    } catch (error) {
      this.options.log.warn(
        `sandbox suspend after cancel failed workspace=${workspaceId.slice(0, 16)} reason=${message(error)}`,
      );
    }
  }

  /**
   * Phase C (section 8b): the sandbox is suspended while its merge request's
   * pipeline runs. A sweeper's suspend: a busy workspace or a full parked
   * limit leaves it hot for the idle sweep.
   */
  async suspendForPipeline(workspaceId: string, busy: () => boolean): Promise<void> {
    const provider = this.provider;
    if (provider === null) return;
    try {
      await provider.suspendUnlessBusy(workspaceId, busy);
    } catch (error) {
      this.options.log.warn(
        `sandbox pipeline-wait suspend failed workspace=${workspaceId.slice(0, 16)} reason=${message(error)}`,
      );
    }
  }

  /**
   * Retention: the workspace's sandbox is closed before its directory goes
   * (`busy`: a run is registered for it, checked again under the lock).
   */
  async closeForRetention(workspaceId: string, busy: () => boolean): Promise<boolean> {
    const provider = this.provider;
    if (provider === null) return false;
    return provider.closeUnlessBusy(workspaceId, 'retention', busy);
  }
}
