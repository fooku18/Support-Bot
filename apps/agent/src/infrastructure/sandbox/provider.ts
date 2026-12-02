/**
 * The sandbox provider contract (plan "Sandbox provider and lifecycle"):
 * acquire = resume or create, suspend = pod deleted and claim kept, close =
 * pod then claim deleted, reconcile = adopt, finish transitions and reap own
 * orphans. Implementations: `kubernetes-pods` (v1), `static` (one fixed
 * daemon) and an in-process fake in the tests.
 */
import type { HealthResponse, WorkspaceReport } from './daemon-client.js';
import type { SandboxLoss } from './records.js';

export type { SandboxLoss };

/** Handover section 8, row Sandbox settings. */
export interface SandboxLimits {
  /** `SANDBOX_MAX`: running pods per owner. */
  max: number;
  /** `SANDBOX_MAX_PARKED`: suspended claims per owner. */
  maxParked: number;
  idleTtlSeconds: number;
  parkTtlDays: number;
  readyTimeoutSeconds: number;
  commandTimeoutMs: number;
}

export interface SandboxHandle {
  workspaceId: string;
  /** Daemon base URL. */
  endpoint: string;
  /** Bearer token for every daemon request. */
  token: string;
  /** Null for the static provider. */
  podName: string | null;
  podUid: string | null;
  claimName: string | null;
  claimUid: string | null;
  /** The pod's node, captured while it exists. */
  nodeName: string | null;
  health: HealthResponse;
  /** The workspace report after the start work settled (digests, Docker reset). */
  workspace: WorkspaceReport;
  /** A new pod on a claim that existed before this acquire. */
  resumed: boolean;
  /** A running pod taken over as is (restart, hot sandbox). */
  adopted: boolean;
  /** Milliseconds from the acquire call to a settled daemon. */
  readyMs: number;
  /** An earlier loss that closed the sandbox; reported once, by this acquire. */
  loss: SandboxLoss | null;
}

/**
 * A run's hold on its workspace's lifecycle lock (section 8b
 * "Serialization"): taken at the run's first sandbox step and kept until the
 * run ends, so no sweeper suspends or closes the sandbox under the run.
 */
export interface SandboxLease {
  /** Resume or create under the held lock; waits until Ready, healthy and settled. */
  acquire(signal?: AbortSignal): Promise<SandboxHandle>;
  /** Ends the hold; a hot sandbox counts as used now, so its idle TTL starts at the run's end. */
  release(): void;
}

export interface SandboxProvider {
  readonly kind: 'kubernetes-pods' | 'static' | 'fake';
  /** Resume or create; waits until Ready, healthy and settled. */
  acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle>;
  /** Waits for the workspace's lifecycle lock (or the signal) and holds it for a run. */
  lease(workspaceId: string, signal?: AbortSignal): Promise<SandboxLease>;
  /** Pod deleted (waits until gone), claim kept. */
  suspend(workspaceId: string): Promise<void>;
  /** Pod, then claim deleted; waits until both are gone. */
  close(workspaceId: string): Promise<void>;
  /** On start: adopt, finish interrupted transitions, reap own orphans. */
  reconcile(): Promise<void>;
  /** The periodic pass: idle TTL, park TTL, parked limit, stale intents. */
  sweep(): Promise<void>;
  /**
   * Workspace retention's close (try-lock: false when busy): closes a
   * sandbox the workspace still holds. True once nothing of it is left
   * (closed, or there was none); a close that could not finish keeps its
   * intent and answers false.
   */
  closeForRetention(workspaceId: string): Promise<boolean>;
}

export type SandboxFailure =
  | 'busy'
  | 'claimRefused'
  | 'foreign'
  | 'claimLost'
  | 'scheduleTimeout'
  | 'startFailure'
  | 'podLost'
  | 'protocolMismatch'
  | 'stuck'
  | 'unavailable';

/** A lifecycle failure; the message is safe to show (names, reasons, no token). */
export class SandboxError extends Error {
  constructor(
    readonly kind: SandboxFailure,
    message: string,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}
