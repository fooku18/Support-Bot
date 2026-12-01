/**
 * The in-process sandbox provider for T0–T2 tests of code that uses a
 * provider (B2's tools, sandbox-check): the lifecycle's states without a
 * cluster. It hands out one fixed daemon endpoint and records every call.
 * Test code only, so it is not a `SANDBOX_PROVIDER` value.
 */
import type {
  HealthResponse,
  WorkspaceReport,
} from '../../../src/infrastructure/sandbox/daemon-client.js';
import {
  SandboxError,
  type SandboxFailure,
  type SandboxHandle,
  type SandboxProvider,
} from '../../../src/infrastructure/sandbox/provider.js';

type State = 'hot' | 'suspended' | 'closed';

export class FakeSandboxProvider implements SandboxProvider {
  readonly kind = 'fake' as const;
  readonly states = new Map<string, State>();
  readonly calls: string[] = [];
  private readonly claims = new Map<string, number>();
  private generation = 0;
  private failure: { kind: SandboxFailure; message: string } | null = null;

  constructor(
    private readonly daemon: {
      endpoint: string;
      token: string;
      health: HealthResponse;
      workspace: WorkspaceReport;
    },
  ) {}

  /** The next acquire fails with this lifecycle error. */
  failNextAcquire(kind: SandboxFailure, message = `fake ${kind}`) {
    this.failure = { kind, message };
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
      workspace: this.daemon.workspace,
      resumed,
      adopted,
      readyMs: 0,
      loss: null,
    };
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
