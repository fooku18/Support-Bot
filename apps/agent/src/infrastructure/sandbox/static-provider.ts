/**
 * The `static` provider: one fixed daemon (`SANDBOX_STATIC_URL`, token
 * `SANDBOX_STATIC_TOKEN`), for the Compose test instance and T3 in B2. It has
 * no objects to create or delete: acquire checks the daemon's health and
 * protocol and waits for its start work, like the Kubernetes provider. The
 * daemon has no "stop everything" endpoint in this protocol, so suspend and
 * close leave it running and say so in the log.
 */
import { SANDBOX_PROTOCOL } from '../../../../sandbox/src/protocol.js';
import type { StageLogger } from '../logger.js';
import { systemClock, type Clock } from './clock.js';
import { DaemonClient, DaemonError, workspaceSettled } from './daemon-client.js';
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

export class StaticSandboxProvider implements SandboxProvider {
  readonly kind = 'static' as const;
  private readonly clock: Clock;

  constructor(private readonly options: StaticProviderOptions) {
    this.clock = options.clock ?? systemClock;
  }

  async acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle> {
    const startedAt = this.clock.now();
    const deadline = startedAt + this.options.readyTimeoutSeconds * 1000;
    const daemon = new DaemonClient(this.options.url, this.options.token);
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
            resumed: false,
            adopted: false,
            readyMs: this.clock.now() - startedAt,
            loss: null,
          };
        last = 'start work pending';
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        if (error instanceof DaemonError && error.status === 401)
          throw new SandboxError('unavailable', 'the static sandbox refused SANDBOX_STATIC_TOKEN');
        last = (error as Error).message;
      }
      if (this.clock.now() >= deadline)
        throw new SandboxError('unavailable', `the static sandbox is not ready: ${last}`);
      await this.clock.sleep(this.options.pollMs ?? 2000, signal);
    }
  }

  /** One fixed daemon has no lifecycle to hold: the lease only acquires. */
  async lease(workspaceId: string): Promise<SandboxLease> {
    return { acquire: (signal) => this.acquire(workspaceId, signal), release: () => {} };
  }

  /** Nothing of a static sandbox belongs to one workspace. */
  async closeForRetention(): Promise<boolean> {
    return true;
  }

  async suspend(): Promise<void> {
    this.options.log.info('static sandbox: suspend keeps the daemon and its volume as they are');
  }

  async close(): Promise<void> {
    this.options.log.info('static sandbox: close keeps the daemon and its volume as they are');
  }

  async reconcile(): Promise<void> {}

  async sweep(): Promise<void> {}
}
