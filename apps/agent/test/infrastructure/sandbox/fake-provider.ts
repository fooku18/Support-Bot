/**
 * The in-process sandbox provider for T0–T2 tests of code that uses a
 * provider (B2's tools, sandbox-check): the lifecycle's states without a
 * cluster. It hands out one daemon endpoint (a test may switch it, e.g. to
 * a fresh daemon for a lost claim) and records every call. The workspace
 * report is fixed, or with `'live'` the daemon's own once it has settled,
 * as the real providers wait for it. Test code only, so it is not a
 * `SANDBOX_PROVIDER` value.
 */
import {
  DaemonClient,
  workspaceSettled,
  type HealthResponse,
  type WorkspaceReport,
} from '../../../src/infrastructure/sandbox/daemon-client.js';
import {
  SandboxError,
  type SandboxFailure,
  type SandboxHandle,
  type SandboxLease,
  type SandboxLoss,
  type SandboxProvider,
  type SweepCloseReason,
} from '../../../src/infrastructure/sandbox/provider.js';

type State = 'hot' | 'suspended' | 'closed';

export class FakeSandboxProvider implements SandboxProvider {
  readonly kind = 'fake' as const;
  readonly states = new Map<string, State>();
  readonly calls: string[] = [];
  private readonly claims = new Map<string, number>();
  private generation = 0;
  private failure: { kind: SandboxFailure; message: string } | null = null;
  private loss: SandboxLoss | null = null;

  constructor(
    public daemon: {
      endpoint: string;
      token: string;
      health: HealthResponse;
      workspace: WorkspaceReport | 'live';
    },
  ) {}

  /** The next acquire fails with this lifecycle error. */
  failNextAcquire(kind: SandboxFailure, message = `fake ${kind}`) {
    this.failure = { kind, message };
  }

  /** The claim was lost: the next acquire creates a new one and reports the loss once. */
  loseClaim(workspaceId: string, loss: SandboxLoss) {
    this.states.set(workspaceId, 'closed');
    this.loss = loss;
  }

  private async report(): Promise<WorkspaceReport> {
    if (this.daemon.workspace !== 'live') return this.daemon.workspace;
    const client = new DaemonClient(this.daemon.endpoint, this.daemon.token);
    for (;;) {
      const report = await client.workspace();
      if (workspaceSettled(report)) return report;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle> {
    signal?.throwIfAborted();
    this.calls.push(`acquire ${workspaceId}`);
    if (this.failure) {
      const { kind, message } = this.failure;
      this.failure = null;
      throw new SandboxError(kind, message);
    }
    const state = this.states.get(workspaceId);
    const resumed = state === 'suspended';
    const adopted = state === 'hot';
    if (!this.claims.has(workspaceId) || state === 'closed')
      this.claims.set(workspaceId, ++this.generation);
    if (!adopted) this.generation += 1;
    this.states.set(workspaceId, 'hot');
    const ws16 = workspaceId.slice(0, 16);
    const loss = this.loss;
    this.loss = null;
    return {
      workspaceId,
      endpoint: this.daemon.endpoint,
      token: this.daemon.token,
      podName: `sandbox-${ws16}`,
      podUid: `fake-pod-${this.generation}`,
      claimName: `sandbox-ws-${ws16}`,
      claimUid: `fake-claim-${this.claims.get(workspaceId)}`,
      nodeName: 'fake-node',
      health: this.daemon.health,
      workspace: await this.report(),
      resumed,
      adopted,
      readyMs: 0,
      loss,
    };
  }

  /** Workspaces whose lease a run holds now (the lifecycle lock). */
  readonly leased = new Set<string>();

  async lease(workspaceId: string, signal?: AbortSignal): Promise<SandboxLease> {
    signal?.throwIfAborted();
    this.calls.push(`lease ${workspaceId}`);
    this.leased.add(workspaceId);
    let held = true;
    return {
      acquire: (acquireSignal) => this.acquire(workspaceId, acquireSignal),
      release: () => {
        if (!held) return;
        held = false;
        this.leased.delete(workspaceId);
        this.calls.push(`release ${workspaceId}`);
      },
    };
  }

  async closeUnlessBusy(
    workspaceId: string,
    reason: SweepCloseReason,
    busy: () => boolean,
  ): Promise<boolean> {
    this.calls.push(`${reason}-close ${workspaceId}`);
    if (this.leased.has(workspaceId) || busy()) return false;
    if (this.states.has(workspaceId)) this.states.set(workspaceId, 'closed');
    return true;
  }

  async suspendUnlessBusy(workspaceId: string, busy: () => boolean): Promise<boolean> {
    this.calls.push(`pipeline-wait-suspend ${workspaceId}`);
    if (this.leased.has(workspaceId) || busy()) return false;
    if (this.states.get(workspaceId) === 'hot') this.states.set(workspaceId, 'suspended');
    return true;
  }

  openWorkspaces(): string[] {
    return [...this.states]
      .filter(([, state]) => state !== 'closed')
      .map(([workspaceId]) => workspaceId);
  }

  async suspend(workspaceId: string): Promise<void> {
    this.calls.push(`suspend ${workspaceId}`);
    if (this.states.get(workspaceId) === 'hot') this.states.set(workspaceId, 'suspended');
  }

  async close(workspaceId: string): Promise<void> {
    this.calls.push(`close ${workspaceId}`);
    if (this.states.has(workspaceId)) this.states.set(workspaceId, 'closed');
  }

  async reconcile(): Promise<void> {
    this.calls.push('reconcile');
  }

  async sweep(): Promise<void> {
    this.calls.push('sweep');
  }
}
