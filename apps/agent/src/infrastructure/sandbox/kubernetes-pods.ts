/**
 * The `kubernetes-pods` provider: one claim `sandbox-ws-<workspace16>` and one
 * pod `sandbox-<workspace16>` per workspace, created from the deployment's
 * templates, with the lease record `workspaces/<id>/sandbox.json` as the
 * agent's memory across restarts.
 *
 * Every transition persists its intent before its first mutation and clears
 * it after its last. The reconcile table (`decisions.ts`) runs on start,
 * before each acquire and for stale intents, so an interrupted transition is
 * finished by whoever looks next. Deletes carry the recorded UID, and every
 * wait for an object to go is bounded by `SANDBOX_READY_TIMEOUT_SECONDS`
 * (then one grace-period-0 delete for a pod; still there, the operation fails
 * and keeps its intent for the sweeper).
 */
import { randomBytes } from 'node:crypto';
import { SANDBOX_PORT, SANDBOX_PROTOCOL } from '../../../../sandbox/src/protocol.js';
import type { StageLogger } from '../logger.js';
import { systemClock, type Clock } from './clock.js';
import { DaemonClient, daemonRefused, workspaceSettled } from './daemon-client.js';
import type { HealthResponse, WorkspaceReport } from './daemon-client.js';
import type { AdmissionTarget } from './admission-check.js';
import {
  claimView,
  classifyReadyTimeout,
  countResetFailure,
  DOCKER_RESET_FAILED,
  ownedBy,
  podIsLive,
  podView,
  reconcileRow,
  transientStartFailure,
  type ClaimView,
  type PodView,
} from './decisions.js';
import { KubeApiError, SANDBOX_ACCESS, type AccessCheck, type KubeClient } from './kube-client.js';
import type {
  SandboxHandle,
  SandboxLease,
  SandboxLimits,
  SandboxProvider,
  SweepCloseReason,
} from './provider.js';
import { SandboxError } from './provider.js';
import {
  newRecord,
  workspace16,
  WorkspaceLocks,
  type RecordInventory,
  type SandboxLoss,
  type SandboxRecord,
  type SandboxRecordStore,
} from './records.js';
import {
  ANNOTATION_LAST_USED,
  claimName,
  LABEL_OWNER,
  LABEL_SANDBOX,
  LABEL_WORKSPACE,
  podName,
  renderClaim,
  renderPod,
  type SandboxTemplates,
} from './templates.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface KubernetesPodsOptions {
  owner: string;
  image: string;
  templates: SandboxTemplates;
  limits: SandboxLimits;
  kube: KubeClient;
  records: SandboxRecordStore;
  log: StageLogger;
  clock?: Clock;
  locks?: WorkspaceLocks;
  /** The agent's source commit; a different daemon revision is only logged. */
  agentRevision?: string | null;
  /** Daemon base URL of a pod; default `http://<pod IP>:8080/`. */
  daemonEndpoint?: (pod: PodView) => string;
  /** Poll interval of the waits. */
  pollMs?: number;
  /** How long a pod may take to go after its grace-period-0 delete. */
  forceWaitMs?: number;
  /**
   * Whether a pipeline watch holds the workspace (its records are files, so the
   * answer holds across a restart). The idle sweep and the start's reconcile
   * never suspend such a sandbox, and the park TTL and the parked limit never
   * close it, checked again under the workspace's lock. While it is hot, every
   * sweep counts it as used, so its idle TTL starts when the last watch of the
   * workspace ends.
   */
  watched?: (workspaceId: string) => boolean;
}

/** What `sandbox-check` inspects between steps. */
export interface SandboxObjects {
  pod: { name: string; uid: string; phase: string; nodeName: string | null } | null;
  claim: { name: string; uid: string; bound: boolean; terminating: boolean } | null;
}

type ReadyOutcome =
  | { ok: true; pod: PodView; health: HealthResponse; workspace: WorkspaceReport }
  | { ok: false; kind: 'transient' | 'unauthorized' | 'aborted'; pod: PodView; detail: string }
  | { ok: false; kind: 'protocolMismatch'; pod: PodView; detail: string }
  | {
      ok: false;
      kind: 'claimLost' | 'scheduleTimeout' | 'startFailure' | 'podLost';
      pod: PodView | null;
      dataLost: boolean;
      detail: string;
    };

/** The claim is gone or terminating: the acquire goes on as `claimLost`. */
class ClaimGone extends Error {}

const transient = (error: unknown) =>
  !(error instanceof SandboxError) &&
  (!(error instanceof KubeApiError) || error.status >= 500 || error.status === 429);

export class KubernetesPodsProvider implements SandboxProvider {
  readonly kind = 'kubernetes-pods' as const;
  private readonly clock: Clock;
  readonly locks: WorkspaceLocks;
  private readonly pollMs: number;
  private readonly forceWaitMs: number;
  /**
   * Running slots taken in this process: the pod names of acquires between
   * their capacity check and their end. The cluster's pod list can't show a
   * pod that another acquire is about to create, so admission counts both.
   */
  private readonly starting = new Set<string>();
  /**
   * Pods this process created, by name, with the sequence number of the
   * create's answer. A pod list sent before that answer may miss the pod,
   * so admission counts it until a list sent after the answer (which shows
   * it, or proves it gone) takes over. This lets an acquire give up its
   * reservation when it ends without a gap.
   */
  private readonly created = new Map<string, number>();
  private sequence = 0;
  /** The tail of the running admissions (list, count, reserve), one at a time. */
  private admission: Promise<void> = Promise.resolve();
  /**
   * Parked slots taken in this process: workspaces suspending now, each with
   * a promise that settles when its suspend ended and the slot was released.
   */
  private readonly parking = new Map<string, Promise<void>>();

  /**
   * A watched workspace's sandbox is never suspended or closed by a sweeper
   * (an unreadable record counts).
   */
  private watched(workspaceId: string): boolean {
    try {
      return this.options.watched?.(workspaceId) ?? false;
    } catch {
      return true;
    }
  }

  constructor(private readonly options: KubernetesPodsOptions) {
    this.clock = options.clock ?? systemClock;
    this.locks = options.locks ?? new WorkspaceLocks();
    this.pollMs = options.pollMs ?? 2000;
    this.forceWaitMs = options.forceWaitMs ?? 30_000;
  }

  private get kube() {
    return this.options.kube;
  }

  private get timeoutMs() {
    return this.options.limits.readyTimeoutSeconds * 1000;
  }

  private get ownerLabels() {
    return { [LABEL_SANDBOX]: 'true', [LABEL_OWNER]: this.options.owner };
  }

  private identity(record: SandboxRecord) {
    return { owner: record.owner, workspace16: workspace16(record.workspaceId) };
  }

  private load(workspaceId: string): SandboxRecord {
    const ws = workspace16(workspaceId);
    return (
      this.options.records.read(workspaceId) ??
      newRecord(workspaceId, this.options.owner, { podName: podName(ws), claimName: claimName(ws) })
    );
  }

  /**
   * The record a lifecycle mutation starts from. A record written under
   * another owner (the instance owner changed while the store persisted) is
   * refused before anything is touched: its pod and claim are checked
   * against that owner, so acting on it would act on the other owner's
   * objects.
   */
  private loadOwn(workspaceId: string): SandboxRecord {
    const record = this.load(workspaceId);
    if (record.owner !== this.options.owner)
      throw new SandboxError(
        'foreign',
        `the sandbox record of workspace ${workspace16(workspaceId)} belongs to another owner; its pod and claim are never used or deleted`,
      );
    return record;
  }

  private save(record: SandboxRecord, patch: Partial<SandboxRecord> = {}): SandboxRecord {
    return this.options.records.write({ ...record, ...patch });
  }

  private endpoint(pod: PodView): string {
    if (this.options.daemonEndpoint) return this.options.daemonEndpoint(pod);
    const ip = pod.ip ?? '';
    return `http://${ip.includes(':') ? `[${ip}]` : ip}:${SANDBOX_PORT}/`;
  }

  // ---- public API ---------------------------------------------------------

  async acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle> {
    const release = await this.locks.lock(workspaceId);
    try {
      return await this.acquireLocked(workspaceId, signal);
    } finally {
      // A pod this acquire created now counts itself in the pod list.
      this.starting.delete(podName(workspace16(workspaceId)));
      release();
    }
  }

  async lease(workspaceId: string, signal?: AbortSignal): Promise<SandboxLease> {
    this.loadOwn(workspaceId);
    const release = await this.locks.lock(workspaceId, signal);
    let held = true;
    return {
      acquire: async (acquireSignal) => {
        if (!held) throw new SandboxError('busy', 'the run no longer holds its sandbox');
        try {
          return await this.acquireLocked(workspaceId, acquireSignal);
        } finally {
          this.starting.delete(podName(workspace16(workspaceId)));
        }
      },
      release: () => {
        if (!held) return;
        held = false;
        try {
          // The idle TTL counts from the run's end, not from its acquire.
          const record = this.options.records.read(workspaceId);
          if (record && record.owner === this.options.owner && record.state === 'hot')
            this.save(record, { lastStepAt: this.clock.now() });
        } catch (error) {
          this.options.log.warn(
            `sandbox last step not recorded workspace=${workspace16(workspaceId)} error=${(error as Error).message}`,
          );
        } finally {
          release();
        }
      },
    };
  }

  async closeUnlessBusy(
    workspaceId: string,
    reason: SweepCloseReason,
    busy: () => boolean,
  ): Promise<boolean> {
    const release = this.locks.tryLock(workspaceId);
    if (!release) return false;
    try {
      if (busy()) return false;
      // Under the lock: a run or another sweeper may have changed it.
      const record = this.options.records.read(workspaceId);
      if (record === null) return true;
      if (record.owner !== this.options.owner) return false;
      if (record.state === 'closed' && record.intent === null) return true;
      this.options.log.info(`sandbox close workspace=${workspace16(workspaceId)} reason=${reason}`);
      const closed = await this.closeLocked(record, null);
      return closed.state === 'closed' && closed.intent === null;
    } catch (error) {
      this.options.log.warn(
        `sandbox close failed workspace=${workspace16(workspaceId)} reason=${reason} error=${(error as Error).message}`,
      );
      return false;
    } finally {
      release();
    }
  }

  openWorkspaces(): string[] {
    return this.options.records
      .list()
      .records.filter(
        (r) => r.owner === this.options.owner && (r.state === 'hot' || r.state === 'suspended'),
      )
      .map((r) => r.workspaceId);
  }

  async suspend(workspaceId: string): Promise<void> {
    this.loadOwn(workspaceId);
    const release = await this.locks.lock(workspaceId);
    let releaseSlot: (() => void) | null = null;
    try {
      if (this.loadOwn(workspaceId).state === 'hot') {
        // Waits as long as a pod may take to go: a busy parked sandbox is
        // usually being resumed or closed, which frees its slot.
        releaseSlot = await this.makeParkedRoom(workspaceId, this.timeoutMs);
        if (!releaseSlot) {
          const detail = `the parked limit (${this.options.limits.maxParked}) is reached and no parked sandbox can be closed now; the sandbox stays hot until the idle sweep suspends it`;
          this.options.log.warn(
            `sandbox suspend deferred workspace=${workspace16(workspaceId)}: ${detail}`,
          );
          throw new SandboxError('busy', detail);
        }
      }
      await this.suspendLocked(workspaceId);
    } finally {
      // The lock first: a suspend waiting for this slot may close this
      // workspace as the least recently used, which needs its lock.
      release();
      releaseSlot?.();
    }
  }

  async close(workspaceId: string): Promise<void> {
    const release = await this.locks.lock(workspaceId);
    try {
      await this.closeLocked(this.loadOwn(workspaceId), null);
    } finally {
      release();
    }
  }

  /** The `SelfSubjectAccessReview` readiness check; returns what is missing. */
  deniedAccess(): Promise<AccessCheck[]> {
    return this.kube.deniedAccess(SANDBOX_ACCESS);
  }

  /**
   * `sandbox-check`'s admission step: a workspace's pod and claim rendered as
   * an acquire renders them (with a throwaway token), created only as dry runs.
   */
  admissionTarget(): AdmissionTarget {
    return {
      render: (ws16) => {
        const identity = { owner: this.options.owner, workspace16: ws16 };
        const namespace = this.kube.namespace;
        return {
          pod: renderPod(this.options.templates, {
            namespace,
            identity,
            image: this.options.image,
            token: randomBytes(32).toString('hex'),
          }),
          claim: renderClaim(this.options.templates, {
            namespace,
            identity,
            lastUsed: this.isoNow(),
          }),
        };
      },
      dryRun: async (kind, body) => {
        if (kind === 'pod') await this.kube.createPod(body, { dryRun: true });
        else await this.kube.createClaim(body, { dryRun: true });
      },
      exists: async (kind, name) =>
        (kind === 'pod' ? await this.kube.getPod(name) : await this.kube.getClaim(name)) !== null,
    };
  }

  /** The workspace's own pod and claim as they are now. */
  async describe(workspaceId: string): Promise<SandboxObjects> {
    const record = this.load(workspaceId);
    const ws = workspace16(workspaceId);
    const [pod, claim] = await Promise.all([
      this.kube.getPod(record.podName),
      this.kube.getClaim(record.claimName),
    ]);
    const ownPod = pod && ownedBy(pod.metadata, record.owner, ws) ? podView(pod) : null;
    const ownClaim = claim && ownedBy(claim.metadata, record.owner, ws) ? claimView(claim) : null;
    return {
      pod: ownPod && {
        name: ownPod.name,
        uid: ownPod.uid,
        phase: ownPod.phase,
        nodeName: ownPod.nodeName,
      },
      claim: ownClaim && {
        name: ownClaim.name,
        uid: ownClaim.uid,
        bound: ownClaim.bound,
        terminating: ownClaim.terminating,
      },
    };
  }

  /**
   * On start: runs the reconcile table for every own record (adopt, finish
   * transitions, suspend unwatched hot pods past the idle TTL), then reaps own-owner
   * objects whose workspace has no record. A workspace whose record can't be
   * read or reconciled is never reaped, and a record store that can't be
   * listed at all ends the pass before anything is touched.
   *
   * Reaping needs a complete inventory (the store's marker): a store that
   * lacks it gets it only while the cluster holds no object of this owner (a
   * new deployment). Without it and with own objects (an unmounted or
   * replaced store), nothing without a record is deleted.
   */
  async reconcile(): Promise<void> {
    let inventory: RecordInventory;
    try {
      inventory = this.options.records.list();
    } catch (error) {
      this.options.log.error(
        `sandbox reconcile skipped: the record store could not be listed error=${(error as Error).message}`,
      );
      throw error;
    }
    const [pods, claims] = await Promise.all([
      this.kube.listPods(this.ownerLabels),
      this.kube.listClaims(this.ownerLabels),
    ]);
    if (!inventory.complete && pods.length === 0 && claims.length === 0) {
      this.options.records.markComplete(this.clock.now());
      this.options.log.info(`sandbox record inventory started store=${this.options.records.root}`);
    } else if (!inventory.complete) {
      this.options.log.error(
        `sandbox reap stopped: the record store ${this.options.records.root} has no inventory marker, but the cluster holds ${pods.length} pods and ${claims.length} claims of owner ${this.options.owner}; nothing without a record is deleted. Check that the store is mounted and is this instance's store.`,
      );
    }
    for (const listed of inventory.records) {
      if (listed.owner !== this.options.owner) continue;
      const release = this.locks.tryLock(listed.workspaceId);
      if (!release) continue;
      try {
        // Under the lock: an acquire may have changed it since the listing.
        const record = this.options.records.read(listed.workspaceId);
        if (record?.owner === this.options.owner) await this.reconcileRecord(record, 'start');
      } catch (error) {
        this.options.log.warn(
          `sandbox reconcile failed workspace=${workspace16(listed.workspaceId)} error=${(error as Error).message}`,
        );
      } finally {
        release();
      }
    }
    // Own objects of a workspace without a record: pods first, so the claim
    // protection lets the claims go.
    const orphans = [
      ...pods.map((object) => ({ kind: 'pod' as const, object })),
      ...claims.map((object) => ({ kind: 'claim' as const, object })),
    ];
    for (const { kind, object } of orphans) {
      const { name, uid } = object.metadata;
      // Looked up again right before the delete: an acquire writes its record
      // before it creates anything, so a sandbox started since the listing
      // (also one the object list above already shows) is never taken for an
      // orphan. Synchronous up to the delete request.
      if (!this.orphaned(object.metadata.labels?.[LABEL_WORKSPACE] ?? '')) continue;
      this.options.log.info(`sandbox reap ${kind}=${name}`);
      try {
        if (kind === 'pod') await this.kube.deletePod(name, uid);
        else await this.kube.deleteClaim(name, uid);
      } catch (error) {
        this.options.log.warn(
          `sandbox reap failed ${kind}=${name} error=${(error as Error).message}`,
        );
      }
    }
  }

  /** No record names the workspace in a complete inventory; any doubt keeps the object. */
  private orphaned(ws16: string): boolean {
    let inventory: RecordInventory;
    try {
      inventory = this.options.records.list();
    } catch {
      return false;
    }
    if (!inventory.complete) return false;
    return ![...inventory.records.map((r) => r.workspaceId), ...inventory.unreadable].some(
      (id) => workspace16(id) === ws16,
    );
  }

  async sweep(): Promise<void> {
    await this.reconcileStale();
    await this.holdWatched();
    await this.sweepIdle();
    await this.sweepParkTtl();
    await this.enforceParkedLimit();
  }

  /** Each own record that passes `due` under its try-lock, re-read under the lock. */
  private async forEachDue(
    due: (record: SandboxRecord) => boolean,
    action: (record: SandboxRecord) => Promise<void>,
  ): Promise<void> {
    for (const candidate of this.options.records.list().records) {
      if (candidate.owner !== this.options.owner || !due(candidate)) continue;
      const release = this.locks.tryLock(candidate.workspaceId);
      if (!release) continue;
      try {
        const record = this.options.records.read(candidate.workspaceId);
        if (record && record.owner === this.options.owner && due(record)) await action(record);
      } catch (error) {
        this.options.log.warn(
          `sandbox sweep failed workspace=${workspace16(candidate.workspaceId)} error=${(error as Error).message}`,
        );
      } finally {
        release();
      }
    }
  }

  /** Records whose intent is older than the ready timeout: finish the transition. */
  reconcileStale(): Promise<void> {
    return this.forEachDue(
      (r) => r.intent !== null && (r.intentAt ?? 0) + this.timeoutMs <= this.clock.now(),
      async (r) => {
        await this.reconcileRecord(r, 'sweep');
      },
    );
  }

  watchEnded(workspaceId: string): void {
    const release = this.locks.tryLock(workspaceId);
    if (!release) return;
    try {
      const record = this.options.records.read(workspaceId);
      if (record?.owner === this.options.owner && record.state === 'hot')
        this.save(record, { lastStepAt: this.clock.now() });
    } finally {
      release();
    }
  }

  /**
   * A hot sandbox whose workspace a pipeline watch holds counts as used now:
   * it stays hot while its merge requests' pipelines run or wait for a fix,
   * and its idle TTL starts when the workspace's last watch ends.
   */
  holdWatched(): Promise<void> {
    return this.forEachDue(
      (r) => r.state === 'hot' && r.intent === null && this.watched(r.workspaceId),
      async (r) => {
        this.save(r, { lastStepAt: this.clock.now() });
      },
    );
  }

  /**
   * Hot sandboxes without a step for `SANDBOX_IDLE_TTL_SECONDS` are
   * suspended, the longest idle first; one a pipeline watch holds is not.
   * Each is locked and checked again (still idle and unwatched; a run holds
   * the lock) before anything is closed to make room for it; without room
   * it stays hot until a later sweep.
   */
  async sweepIdle(): Promise<void> {
    const idle = (r: SandboxRecord) =>
      r.owner === this.options.owner &&
      r.state === 'hot' &&
      r.intent === null &&
      (r.lastStepAt ?? 0) + this.options.limits.idleTtlSeconds * 1000 <= this.clock.now() &&
      !this.watched(r.workspaceId);
    const candidates = this.options.records
      .list()
      .records.filter(idle)
      .sort((a, b) => (a.lastStepAt ?? 0) - (b.lastStepAt ?? 0));
    for (const candidate of candidates) {
      const release = this.locks.tryLock(candidate.workspaceId);
      if (!release) continue;
      let releaseSlot: (() => void) | null = null;
      try {
        const record = this.options.records.read(candidate.workspaceId);
        if (!record || !idle(record)) continue;
        releaseSlot = await this.makeParkedRoom(record.workspaceId, 0);
        if (!releaseSlot) {
          this.options.log.info(
            `sandbox idle suspend deferred workspace=${workspace16(record.workspaceId)}: the parked limit is reached`,
          );
          continue;
        }
        await this.suspendLocked(record.workspaceId);
      } catch (error) {
        this.options.log.warn(
          `sandbox sweep failed workspace=${workspace16(candidate.workspaceId)} error=${(error as Error).message}`,
        );
      } finally {
        release();
        releaseSlot?.();
      }
    }
  }

  /**
   * Suspended sandboxes past `SANDBOX_PARK_TTL_DAYS` are closed. A record
   * without `suspendedAt` (none is written so) is never taken for expired.
   */
  sweepParkTtl(): Promise<void> {
    return this.forEachDue(
      (r) =>
        r.state === 'suspended' &&
        r.intent === null &&
        r.suspendedAt !== null &&
        r.suspendedAt + this.options.limits.parkTtlDays * DAY_MS <= this.clock.now() &&
        !this.watched(r.workspaceId),
      async (r) => {
        await this.closeLocked(r, null);
      },
    );
  }

  /** Keeps the suspended claims within `SANDBOX_MAX_PARKED` (least recently used closed first). */
  async enforceParkedLimit(): Promise<void> {
    await this.makeParkedRoom(undefined, 0);
  }

  /**
   * The parked claims of this owner other than `except`'s: suspended records
   * (also while being closed, until the claim is gone), and suspends a
   * restart interrupted. A resume in flight keeps its parked slot until it
   * succeeds (the record turns hot) or its claim is gone: a failed resume
   * leaves the claim parked.
   */
  private parkedClaims(except: string | undefined): SandboxRecord[] {
    return this.options.records
      .list()
      .records.filter(
        (r) =>
          r.owner === this.options.owner &&
          r.workspaceId !== except &&
          (r.state === 'suspended' || r.intent === 'suspending'),
      );
  }

  /**
   * Keeps the parked claims plus the suspends in flight in this process
   * within `SANDBOX_MAX_PARKED`. With `making`, makes room for that
   * workspace's own suspend and reserves its slot, returning the release;
   * without, only closes the excess. The reservation is taken only once the
   * count, after the closes actually done, leaves room, and in the same
   * synchronous step as that count.
   *
   * While over the limit it closes the least recently used parked sandbox (one
   * that is busy is passed over; while another close of a parked sandbox runs,
   * nothing more is closed, as that close frees a slot), waits for other
   * suspends in flight (they end parked, so closable), and else looks again
   * every poll until `waitMs` passed. Every wait ends by that deadline: with
   * `waitMs = 0` (the idle sweep) nothing is waited for. Null: no room.
   */
  private async makeParkedRoom(
    making: string | undefined,
    waitMs: number,
  ): Promise<(() => void) | null> {
    const limit = this.options.limits.maxParked - (making === undefined ? 0 : 1);
    const deadline = this.clock.now() + waitMs;
    const tried = new Set<string>();
    const lastUse = (r: SandboxRecord) => r.lastStepAt ?? r.suspendedAt ?? 0;
    for (;;) {
      const own = making === undefined ? undefined : this.parking.get(making);
      if (own) {
        // Another suspend of the same workspace holds its slot: wait for it.
        if (!(await this.waitWithin(own, deadline))) return null;
        continue;
      }
      const parked = this.parkedClaims(making);
      const inFlight = [...this.parking].filter(([id]) => id !== making);
      const count = new Set([...parked.map((r) => r.workspaceId), ...inFlight.map(([id]) => id)])
        .size;
      if (count <= limit) {
        if (making === undefined) return null;
        let done!: () => void;
        const slot = new Promise<void>((resolve) => (done = resolve));
        this.parking.set(making, slot);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          // Deleted before it settles, so a waiter that wakes sees it gone.
          if (this.parking.get(making) === slot) this.parking.delete(making);
          done();
        };
      }
      const closing = parked.some((r) => r.intent === 'closing' && this.locks.held(r.workspaceId));
      const victim = closing
        ? undefined
        : parked
            .filter(
              (r) =>
                r.state === 'suspended' &&
                r.intent === null &&
                !this.parking.has(r.workspaceId) &&
                !this.locks.held(r.workspaceId) &&
                !tried.has(r.workspaceId) &&
                !this.watched(r.workspaceId),
            )
            .sort((a, b) => lastUse(a) - lastUse(b))[0];
      if (victim) {
        tried.add(victim.workspaceId);
        await this.forEachDue(
          (r) =>
            r.workspaceId === victim.workspaceId &&
            r.state === 'suspended' &&
            r.intent === null &&
            !this.watched(r.workspaceId),
          async (r) => {
            this.options.log.info(
              `sandbox parked limit closes workspace=${workspace16(r.workspaceId)}`,
            );
            await this.closeLocked(r, null);
          },
        );
        continue;
      }
      if (making !== undefined && inFlight.length > 0) {
        if (!(await this.waitWithin(Promise.race(inFlight.map(([, done]) => done)), deadline)))
          return null;
        continue;
      }
      if (making === undefined || !(await this.waitWithin(null, deadline))) return null;
      tried.clear();
    }
  }

  /**
   * Waits until `event` settles, one poll interval or `deadline`, whichever
   * comes first. False, without waiting, once the deadline has passed.
   */
  private async waitWithin(event: Promise<void> | null, deadline: number): Promise<boolean> {
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) return false;
    const stop = new AbortController();
    const pause = this.clock
      .sleep(Math.min(this.pollMs, remaining), stop.signal)
      .catch(() => undefined);
    try {
      await (event ? Promise.race([event, pause]) : pause);
    } finally {
      stop.abort();
    }
    return true;
  }

  // ---- transitions (lock held) ---------------------------------------------

  private async suspendLocked(workspaceId: string): Promise<void> {
    const record = this.loadOwn(workspaceId);
    if (record.state !== 'hot' && record.intent === null) return;
    await this.reconcileRecord(
      this.save(record, { intent: 'suspending', intentAt: this.clock.now() }),
      'sweep',
    );
  }

  private async closeLocked(record: SandboxRecord, loss: SandboxLoss | null) {
    return (
      await this.reconcileRecord(
        this.save(record, {
          intent: 'closing',
          intentAt: this.clock.now(),
          loss: loss ?? record.loss,
        }),
        'sweep',
      )
    ).record;
  }

  private async markSuspended(record: SandboxRecord): Promise<SandboxRecord> {
    await this.touchAfterSuspend(record);
    return this.save(record, {
      state: 'suspended',
      intent: null,
      intentAt: null,
      podUid: null,
      suspendedAt: record.suspendedAt ?? this.clock.now(),
    });
  }

  private markClosed(record: SandboxRecord): SandboxRecord {
    return this.save(record, {
      state: 'closed',
      intent: null,
      intentAt: null,
      podUid: null,
      claimUid: null,
      token: null,
      suspendedAt: null,
      scheduleTimeouts: 0,
      dockerResetFailures: 0,
      lastCountedPodUid: null,
      claimUsed: false,
    });
  }

  /**
   * The last-used merge patch, conditional on the recorded claim UID: the
   * API server refuses a patch whose `metadata.uid` differs from the
   * object's (the field is immutable), so a replacement under the same name
   * is never touched. No resource version: the backstop's delete carries
   * the claim's UID and resource version, so an update that lands first
   * wins; when the delete landed first, this UID still answers 404 or a
   * terminating claim, outcomes the loss handling covers; and an unrelated
   * status update (binding, resize) must not fail an acquire.
   */
  private lastUsedPatch(claimUid: string) {
    return {
      metadata: { uid: claimUid, annotations: { [ANNOTATION_LAST_USED]: this.isoNow() } },
    };
  }

  /** The suspend's last-used update; a failure is only logged (backstop: 7 days). */
  private async touchAfterSuspend(record: SandboxRecord) {
    if (record.claimUid === null) {
      this.options.log.warn(`sandbox last-used update skipped claim=${record.claimName} no UID`);
      return;
    }
    try {
      await this.kube.patchClaim(record.claimName, this.lastUsedPatch(record.claimUid));
    } catch (error) {
      this.options.log.warn(
        `sandbox last-used update failed claim=${record.claimName} error=${(error as Error).message}`,
      );
    }
  }

  private isoNow() {
    return new Date(this.clock.now()).toISOString();
  }

  // ---- observation and waits -------------------------------------------------

  private async waitPodGone(name: string, uid: string): Promise<void> {
    const gone = async () => {
      const pod = await this.kube.getPod(name);
      return pod === null || pod.metadata.uid !== uid;
    };
    const deadline = this.clock.now() + this.timeoutMs;
    while (!(await gone())) {
      if (this.clock.now() >= deadline) {
        this.options.log.warn(
          `sandbox pod ${name} still terminating; deleting with grace period 0`,
        );
        await this.kube.deletePod(name, uid, 0);
        const forced = this.clock.now() + this.forceWaitMs;
        while (!(await gone())) {
          if (this.clock.now() >= forced)
            throw new SandboxError('stuck', `pod ${name} is still there after a forced delete`);
          await this.clock.sleep(this.pollMs);
        }
        return;
      }
      await this.clock.sleep(this.pollMs);
    }
  }

  private async waitClaimGone(name: string, uid: string): Promise<void> {
    const deadline = this.clock.now() + this.timeoutMs;
    for (;;) {
      const claim = await this.kube.getClaim(name);
      if (claim === null || claim.metadata.uid !== uid) return;
      if (this.clock.now() >= deadline)
        throw new SandboxError('stuck', `claim ${name} is still there after the timeout`);
      await this.clock.sleep(this.pollMs);
    }
  }

  /** Counts a `docker-reset-failed` pod (once per UID) before anything deletes it. */
  private countFailure(record: SandboxRecord, pod: PodView | null): SandboxRecord {
    if (!pod) return record;
    const counted = countResetFailure(record, pod, this.clock.now());
    if (!counted) return record;
    this.options.log.warn(
      `sandbox docker reset failed workspace=${workspace16(record.workspaceId)} count=${counted.dockerResetFailures}`,
    );
    return this.save(counted);
  }

  private async deletePod(record: SandboxRecord, pod: PodView): Promise<SandboxRecord> {
    const counted = this.countFailure(record, pod);
    if ((await this.kube.deletePod(pod.name, pod.uid)) === 'deleting')
      await this.waitPodGone(pod.name, pod.uid);
    return counted;
  }

  private async deleteClaim(claim: ClaimView): Promise<void> {
    if ((await this.kube.deleteClaim(claim.name, claim.uid)) === 'deleting')
      await this.waitClaimGone(claim.name, claim.uid);
  }

  /**
   * The workspace's objects as the reconcile table sees them: foreign objects
   * (other owner or workspace) count as absent and are never touched; a claim
   * whose UID differs from the recorded one is a stray (ours is gone); a
   * terminating claim is let go pod first, a terminating pod waited for.
   */
  private async observe(record: SandboxRecord) {
    const ws = workspace16(record.workspaceId);
    const [podObject, claimObject] = await Promise.all([
      this.kube.getPod(record.podName),
      this.kube.getClaim(record.claimName),
    ]);
    let pod =
      podObject && ownedBy(podObject.metadata, record.owner, ws) ? podView(podObject) : null;
    let claim =
      claimObject && ownedBy(claimObject.metadata, record.owner, ws)
        ? claimView(claimObject)
        : null;
    let stray: ClaimView | null = null;
    if (claim && record.claimUid !== null && claim.uid !== record.claimUid) {
      stray = claim;
      claim = null;
    }
    if (claim?.terminating || stray?.terminating) {
      if (pod) record = await this.deletePod(record, pod);
      pod = null;
      const terminating = (claim ?? stray)!;
      await this.waitClaimGone(terminating.name, terminating.uid);
      if (claim) claim = null;
      else stray = null;
    }
    if (pod?.terminating) {
      record = this.countFailure(record, pod);
      await this.waitPodGone(pod.name, pod.uid);
      pod = null;
    }
    if (pod && !podIsLive(pod)) record = this.countFailure(record, pod);
    return { record, pod, claim, stray };
  }

  /**
   * One row of the reconcile table. In the `acquire` context a live pod is
   * returned for the caller's Ready wait instead of being adopted here.
   */
  private async reconcileRecord(
    initial: SandboxRecord,
    context: 'start' | 'sweep' | 'acquire',
  ): Promise<{ record: SandboxRecord; live: PodView | null }> {
    const observed = await this.observe(initial);
    let { record } = observed;
    const { pod, claim, stray } = observed;
    // A create that succeeded before its UID was saved: record what was found.
    const leased =
      record.state === 'hot' || record.state === 'suspended' || record.intent === 'acquiring';
    if (leased && claim && record.claimUid === null)
      record = this.save(record, { claimUid: claim.uid });
    if (leased && pod && podIsLive(pod) && record.podUid !== pod.uid)
      record = this.save(record, { podUid: pod.uid });
    const row = reconcileRow(record, pod, claim);
    const ws = workspace16(record.workspaceId);
    if (row !== 'steady')
      this.options.log.info(`sandbox reconcile workspace=${ws} row=${row} context=${context}`);
    switch (row) {
      case 'closing': {
        if (pod) record = await this.deletePod(record, pod);
        if (claim) await this.deleteClaim(claim);
        if (stray) await this.deleteClaim(stray);
        return { record: this.markClosed(record), live: null };
      }
      case 'suspending': {
        if (pod) record = await this.deletePod(record, pod);
        return { record: await this.markSuspended(record), live: null };
      }
      case 'acquiringWithoutClaim': {
        if (pod) record = await this.deletePod(record, pod);
        if (stray) await this.deleteClaim(stray);
        return {
          record: this.save(record, { intent: null, intentAt: null, podUid: null }),
          live: null,
        };
      }
      case 'claimLost': {
        if (pod) record = await this.deletePod(record, pod);
        if (stray) await this.deleteClaim(stray);
        const loss: SandboxLoss = {
          cause: 'claimLost',
          dataLost: record.claimUsed || record.state === 'hot',
        };
        return { record: this.markClosed(this.save(record, { loss })), live: null };
      }
      case 'acquiringWithClaim':
      case 'deadPod': {
        if (pod) record = await this.deletePod(record, pod);
        if (record.intent === 'closing') return this.reconcileRecord(record, context);
        return { record: await this.markSuspended(record), live: null };
      }
      case 'hotWithoutPod':
        return { record: await this.markSuspended(record), live: null };
      case 'adopt': {
        if (context === 'acquire') return { record, live: pod };
        const idle =
          (record.lastStepAt ?? 0) + this.options.limits.idleTtlSeconds * 1000 <=
            this.clock.now() && !this.watched(record.workspaceId);
        // Parked within the limit like any suspend; without room it is
        // adopted hot and the idle sweep tries again.
        const releaseSlot = idle ? await this.makeParkedRoom(record.workspaceId, 0) : null;
        if (releaseSlot) {
          try {
            record = this.save(record, { intent: 'suspending', intentAt: this.clock.now() });
            return await this.reconcileRecord(record, context);
          } finally {
            releaseSlot();
          }
        }
        if (idle)
          this.options.log.info(
            `sandbox idle suspend deferred workspace=${ws}: the parked limit is reached`,
          );
        if (pod!.ready) {
          try {
            await new DaemonClient(this.endpoint(pod!), record.token ?? '').health();
          } catch (error) {
            if (daemonRefused(error, 'unauthorized')) {
              record = await this.deletePod(record, pod!);
              return { record: await this.markSuspended(record), live: null };
            }
          }
        }
        return {
          record: this.save(record, {
            state: 'hot',
            intent: null,
            intentAt: null,
            podUid: pod!.uid,
            claimUid: claim!.uid,
          }),
          live: null,
        };
      }
      case 'reap': {
        // Own objects that no lease names. Before an acquire they must be
        // gone; on start the deletes are not waited for. Only a complete
        // inventory proves that no lease names them: without the marker a
        // missing record may be one on a store that isn't mounted.
        if (!this.options.records.complete()) {
          const detail = `own objects of workspace ${ws} have no lease, but the record store has no inventory marker; they are left alone`;
          this.options.log.error(`sandbox reap stopped: ${detail}`);
          throw new SandboxError('unavailable', detail);
        }
        for (const target of [pod, claim, stray]) {
          if (!target) continue;
          this.options.log.info(
            `sandbox reap ${'phase' in target ? 'pod' : 'claim'}=${target.name}`,
          );
          if (context !== 'acquire') {
            if ('phase' in target) await this.kube.deletePod(target.name, target.uid);
            else await this.kube.deleteClaim(target.name, target.uid);
          } else if ('phase' in target) await this.deletePod(record, target);
          else await this.deleteClaim(target);
        }
        if (record.intent !== null) record = this.save(record, { intent: null, intentAt: null });
        return { record, live: null };
      }
      case 'strayPod': {
        record = await this.deletePod(record, pod!);
        return { record: this.save(record, { podUid: null }), live: null };
      }
      case 'steady': {
        if (stray) {
          if (context === 'acquire') await this.deleteClaim(stray);
          else await this.kube.deleteClaim(stray.name, stray.uid);
        }
        if (record.intent !== null) record = this.save(record, { intent: null, intentAt: null });
        return { record, live: null };
      }
    }
  }

  // ---- acquire --------------------------------------------------------------

  /**
   * Takes a running slot for the workspace before its claim or pod is
   * created: live own pods, the other acquires between this check and their
   * end, and pods created here that the list may not show yet. Admissions
   * run one at a time across workspaces (the agent runs one replica), so a
   * list never overlaps another admission's count and reservation. `acquire`
   * releases the reservation when it ends; a pod it created is counted from
   * `created` until a later list shows it.
   */
  private async reserveRunning(record: SandboxRecord) {
    const previous = this.admission;
    let done!: () => void;
    this.admission = new Promise<void>((resolve) => (done = resolve));
    await previous;
    try {
      const listed = ++this.sequence;
      const pods = await this.kube.listPods(this.ownerLabels);
      const running = new Set(
        pods
          .map(podView)
          .filter((p) => podIsLive(p) && !p.terminating)
          .map((p) => p.name),
      );
      for (const [name, answered] of this.created) {
        if (answered < listed) this.created.delete(name);
        else running.add(name);
      }
      for (const name of this.starting) running.add(name);
      running.delete(record.podName);
      if (running.size >= this.options.limits.max)
        throw new SandboxError(
          'busy',
          `all ${this.options.limits.max} sandboxes are busy; try again when a task finishes`,
        );
      this.starting.add(record.podName);
    } finally {
      done();
    }
  }

  /** Creates the claim with its last-used annotation; a found own claim is used. */
  private async createClaim(record: SandboxRecord): Promise<ClaimView> {
    const body = renderClaim(this.options.templates, {
      namespace: this.kube.namespace,
      identity: this.identity(record),
      lastUsed: this.isoNow(),
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return claimView(await this.kube.createClaim(body));
      } catch (error) {
        if (error instanceof KubeApiError && error.status === 403)
          throw new SandboxError('claimRefused', `claim create refused: ${error.message}`);
        if (!(error instanceof KubeApiError) || error.status !== 409) throw error;
      }
      const existing = await this.kube.getClaim(record.claimName);
      if (!existing) continue;
      if (!ownedBy(existing.metadata, record.owner, workspace16(record.workspaceId)))
        throw this.foreign('claim', record.claimName);
      const view = claimView(existing);
      if (!view.terminating) return this.touchClaim(this.save(record, { claimUid: view.uid }));
      await this.waitClaimGone(view.name, view.uid);
    }
    throw new SandboxError('unavailable', `claim ${record.claimName} could not be created`);
  }

  /**
   * The acquire's last-used update: the first mutation on an existing claim,
   * before any pod create, and only on the recorded claim UID. 404, a
   * terminating claim or another claim under the name (the UID precondition
   * failed; that claim is left untouched) is `claimLost`; any other failure
   * ends the acquire before it mutated anything.
   */
  private async touchClaim(record: SandboxRecord): Promise<ClaimView> {
    const uid = record.claimUid;
    if (uid === null)
      throw new SandboxError('unavailable', `claim ${record.claimName} has no recorded UID`);
    let claim;
    try {
      claim = await this.kube.patchClaim(record.claimName, this.lastUsedPatch(uid));
    } catch (error) {
      if (error instanceof KubeApiError && error.status === 404) throw new ClaimGone();
      // The UID precondition failed (422, or 409): another claim holds the name now.
      if (error instanceof KubeApiError && (error.status === 409 || error.status === 422)) {
        const current = await this.kube.getClaim(record.claimName);
        if (current?.metadata.uid !== uid) throw new ClaimGone();
      }
      throw new SandboxError(
        'unavailable',
        `claim ${record.claimName} last-used update failed: ${(error as Error).message}`,
      );
    }
    if (!ownedBy(claim.metadata, record.owner, workspace16(record.workspaceId)))
      throw this.foreign('claim', record.claimName);
    const view = claimView(claim);
    if (view.uid !== uid) throw new ClaimGone();
    if (view.terminating) {
      await this.waitClaimGone(view.name, view.uid);
      throw new ClaimGone();
    }
    return view;
  }

  private foreign(kind: 'pod' | 'claim', name: string) {
    return new SandboxError(
      'foreign',
      `${kind} ${name} belongs to another owner or workspace; it is never used or deleted`,
    );
  }

  /** Creates the pod; a 409 on an own dead pod deletes and recreates it once. */
  private async createPod(record: SandboxRecord): Promise<{ record: SandboxRecord; pod: PodView }> {
    const body = renderPod(this.options.templates, {
      namespace: this.kube.namespace,
      identity: this.identity(record),
      image: this.options.image,
      token: record.token!,
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return { record, pod: podView(await this.kube.createPod(body)) };
      } catch (error) {
        if (!(error instanceof KubeApiError) || error.status !== 409) throw error;
      } finally {
        // Also after a failure: the pod may exist all the same.
        this.created.set(record.podName, ++this.sequence);
      }
      const existing = await this.kube.getPod(record.podName);
      if (!existing) continue;
      if (!ownedBy(existing.metadata, record.owner, workspace16(record.workspaceId)))
        throw this.foreign('pod', record.podName);
      const view = podView(existing);
      if (podIsLive(view) && !view.terminating) return { record, pod: view };
      if (view.terminating) await this.waitPodGone(view.name, view.uid);
      else record = await this.deletePod(record, view);
      if (record.intent === 'closing') return { record, pod: view };
    }
    throw new SandboxError('unavailable', `pod ${record.podName} could not be created`);
  }

  private async waitReady(
    record: SandboxRecord,
    initial: PodView,
    claimNew: boolean,
    signal: AbortSignal | undefined,
  ): Promise<ReadyOutcome> {
    let deadline = this.clock.now() + this.timeoutMs;
    let pod = initial;
    let started = pod.started;
    let health: HealthResponse | null = null;
    for (;;) {
      if (signal?.aborted) return { ok: false, kind: 'aborted', pod, detail: 'acquire cancelled' };
      const [podObject, claimObject] = await Promise.all([
        this.kube.getPod(record.podName),
        this.kube.getClaim(record.claimName),
      ]);
      if (!podObject || podObject.metadata.uid !== pod.uid)
        return {
          ok: false,
          kind: 'podLost',
          pod: null,
          dataLost: false,
          detail: `pod ${record.podName} was deleted`,
        };
      pod = podView(podObject);
      started ||= pod.started;
      const claimLost = (detail: string): ReadyOutcome => ({
        ok: false,
        kind: 'claimLost',
        pod,
        dataLost: !claimNew || started,
        detail,
      });
      if (!claimObject || claimObject.metadata.uid !== record.claimUid)
        return claimLost(`claim ${record.claimName} is gone`);
      const claim = claimView(claimObject);
      if (claim.terminating) return claimLost(`claim ${record.claimName} is being deleted`);
      if (!podIsLive(pod)) {
        if (transientStartFailure(pod))
          return { ok: false, kind: 'transient', pod, detail: pod.statusReason ?? 'Failed' };
        if (started || pod.terminationMessage || pod.phase === 'Unknown')
          return {
            ok: false,
            kind: 'podLost',
            pod,
            dataLost: false,
            detail: pod.terminationMessage?.startsWith(DOCKER_RESET_FAILED)
              ? `the sandbox stopped: ${pod.terminationMessage.slice(0, 300)}`
              : `pod ${pod.name} ${pod.phase === 'Unknown' ? 'is unreachable' : 'failed'}${pod.statusReason ? ` (${pod.statusReason})` : ''}`,
          };
        return {
          ok: false,
          kind: 'startFailure',
          pod,
          dataLost: false,
          detail: `pod ${pod.name} failed before its container started${pod.statusReason ? ` (${pod.statusReason})` : ''}`,
        };
      }
      if (pod.ready && pod.ip) {
        const daemon = new DaemonClient(this.endpoint(pod), record.token!);
        try {
          if (!health) {
            const answer = await daemon.health();
            if (answer.protocol !== SANDBOX_PROTOCOL)
              return {
                ok: false,
                kind: 'protocolMismatch',
                pod,
                detail: `sandbox protocol ${answer.protocol} does not match the agent's protocol ${SANDBOX_PROTOCOL}`,
              };
            const expected = this.options.agentRevision;
            if (expected && answer.revision !== expected)
              this.options.log.warn(
                `sandbox revision ${answer.revision.slice(0, 40)} differs from the agent's ${expected.slice(0, 40)}`,
              );
            health = answer;
            // The start work (digests, a Docker reset's delete) gets its own window.
            deadline = this.clock.now() + this.timeoutMs;
          }
          const report = await daemon.workspace();
          if (workspaceSettled(report)) return { ok: true, pod, health, workspace: report };
        } catch (error) {
          if (daemonRefused(error, 'unauthorized'))
            return { ok: false, kind: 'unauthorized', pod, detail: 'the daemon refused the token' };
        }
      }
      if (this.clock.now() >= deadline) {
        if (health)
          return {
            ok: false,
            kind: 'podLost',
            pod,
            dataLost: false,
            detail: 'the sandbox daemon did not finish its start work within the timeout',
          };
        const events = await this.kube.listEvents(pod.uid);
        const verdict = classifyReadyTimeout({ pod: { ...pod, started }, claim, claimNew, events });
        return {
          ok: false,
          kind: verdict.cause,
          pod,
          dataLost: verdict.dataLost,
          detail: verdict.detail,
        };
      }
      try {
        await this.clock.sleep(this.pollMs, signal);
      } catch {
        // Aborted: the loop reports it.
      }
    }
  }

  private handle(
    record: SandboxRecord,
    outcome: Extract<ReadyOutcome, { ok: true }>,
    details: { resumed: boolean; adopted: boolean; startedAt: number },
  ): SandboxHandle {
    const loss = record.loss;
    const hot = this.save(record, {
      state: 'hot',
      intent: null,
      intentAt: null,
      podUid: outcome.pod.uid,
      suspendedAt: null,
      lastStepAt: this.clock.now(),
      scheduleTimeouts: 0,
      dockerResetFailures: 0,
      claimUsed: true,
      loss: null,
    });
    return {
      workspaceId: hot.workspaceId,
      endpoint: this.endpoint(outcome.pod),
      token: hot.token!,
      podName: hot.podName,
      podUid: outcome.pod.uid,
      claimName: hot.claimName,
      claimUid: hot.claimUid,
      nodeName: outcome.pod.nodeName,
      health: outcome.health,
      workspace: outcome.workspace,
      resumed: details.resumed,
      adopted: details.adopted,
      readyMs: this.clock.now() - details.startedAt,
      loss,
    };
  }

  private async acquireLocked(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle> {
    const startedAt = this.clock.now();
    const reconciled = await this.reconcileRecord(this.loadOwn(workspaceId), 'acquire');
    let record = reconciled.record;
    let rebuilt = false;
    if (reconciled.live) {
      // A hot sandbox (or an interrupted acquire's live pod): adopt it.
      record = this.save(record, { lastStepAt: this.clock.now() });
      const outcome = await this.waitReady(record, reconciled.live, false, signal);
      if (outcome.ok)
        return this.handle(record, outcome, { resumed: false, adopted: true, startedAt });
      if (outcome.kind === 'unauthorized') {
        // Not our daemon token: replace the pod and resume on the claim.
        record = await this.markSuspended(await this.deletePod(record, outcome.pod));
      } else {
        // A pod that ran and then failed is terminal; the next step resumes.
        const next = await this.afterFailure(record, outcome, { recreated: true, rebuilt });
        record = next.record;
        if (next.then === 'throw') throw next.error;
        rebuilt = true;
      }
    }
    for (;;) {
      if (
        record.state === 'suspended' &&
        (record.dockerResetFailures >= 2 || record.scheduleTimeouts >= 2)
      ) {
        const cause = record.dockerResetFailures >= 2 ? 'dockerResetFailed' : 'scheduleTimeout';
        record = await this.closeLocked(record, { cause, dataLost: record.claimUsed });
      }
      await this.reserveRunning(record);
      record = this.save(record, {
        intent: 'acquiring',
        intentAt: this.clock.now(),
        token: record.token ?? randomBytes(32).toString('hex'),
        lastStepAt: this.clock.now(),
      });
      const claimNew = record.state !== 'suspended';
      let claim: ClaimView;
      try {
        claim = claimNew ? await this.createClaim(record) : await this.touchClaim(record);
      } catch (error) {
        if (error instanceof ClaimGone) {
          record = await this.closeLocked(record, {
            cause: 'claimLost',
            dataLost: record.claimUsed || record.state !== 'none',
          });
          if (rebuilt)
            throw new SandboxError('claimLost', `claim ${record.claimName} was lost twice`);
          rebuilt = true;
          continue;
        }
        // Nothing was mutated: the state and the recorded UIDs stay.
        this.save(record, { intent: null, intentAt: null });
        throw error;
      }
      record = this.save(record, { claimUid: claim.uid });
      let recreated = false;
      for (;;) {
        let pod: PodView;
        try {
          const created = await this.createPod(record);
          record = created.record;
          pod = created.pod;
        } catch (error) {
          if (transient(error) && !recreated) {
            this.options.log.warn(
              `sandbox pod create failed; recreating once: ${(error as Error).message}`,
            );
            recreated = true;
            continue;
          }
          // A kept claim is never left to the reaper.
          if (record.intent !== 'closing') await this.markSuspended(record);
          throw error;
        }
        if (record.intent === 'closing') {
          // The dead pod in the way was the second Docker reset failure.
          record = await this.closeLocked(record, record.loss);
          if (rebuilt) throw new SandboxError('podLost', `pod ${record.podName} failed again`);
          rebuilt = true;
          break;
        }
        record = this.save(record, { podUid: pod.uid });
        const outcome = await this.waitReady(record, pod, claimNew, signal);
        if (outcome.ok)
          return this.handle(record, outcome, { resumed: !claimNew, adopted: false, startedAt });
        const next = await this.afterFailure(record, outcome, { recreated, rebuilt });
        record = next.record;
        if (next.then === 'recreate') {
          recreated = true;
          continue;
        }
        if (next.then === 'rebuild') {
          rebuilt = true;
          break;
        }
        throw next.error;
      }
    }
  }

  /**
   * Ends a failed Ready wait by its outcome: the pod is deleted, a kept claim
   * leaves the record suspended, and a loss that closes (second schedule
   * timeout, second Docker reset failure, a lost claim that held data) is
   * rebuilt once within the same acquire.
   */
  private async afterFailure(
    initial: SandboxRecord,
    outcome: Exclude<ReadyOutcome, { ok: true }>,
    attempt: { recreated: boolean; rebuilt: boolean },
  ): Promise<{ record: SandboxRecord; then: 'recreate' | 'rebuild' | 'throw'; error: Error }> {
    let record = initial;
    const ws = workspace16(record.workspaceId);
    this.options.log.warn(`sandbox acquire failed workspace=${ws} cause=${outcome.kind}`);
    const rebuildOr = (error: SandboxError) => ({
      record,
      then: attempt.rebuilt ? ('throw' as const) : ('rebuild' as const),
      error,
    });
    if (outcome.pod?.started) record = this.save(record, { claimUsed: true });
    switch (outcome.kind) {
      case 'transient': {
        record = await this.deletePod(record, outcome.pod);
        if (!attempt.recreated)
          return { record, then: 'recreate', error: new Error(outcome.detail) };
        record = await this.markSuspended(record);
        return {
          record,
          then: 'throw',
          error: new SandboxError(
            'startFailure',
            `pod ${record.podName} failed twice before it started (${outcome.detail})`,
          ),
        };
      }
      case 'claimLost': {
        if (outcome.pod) record = await this.deletePod(record, outcome.pod);
        record = await this.closeLocked(record, { cause: 'claimLost', dataLost: outcome.dataLost });
        const error = new SandboxError('claimLost', outcome.detail);
        // A new claim that never bound held nothing; rebuilding would repeat it.
        return outcome.dataLost ? rebuildOr(error) : { record, then: 'throw', error };
      }
      case 'scheduleTimeout': {
        if (outcome.pod) record = await this.deletePod(record, outcome.pod);
        const timeouts = record.scheduleTimeouts + 1;
        const error = new SandboxError('scheduleTimeout', outcome.detail);
        if (timeouts >= 2) {
          record = await this.closeLocked(this.save(record, { scheduleTimeouts: timeouts }), {
            cause: 'scheduleTimeout',
            dataLost: record.claimUsed,
          });
          return rebuildOr(error);
        }
        record = await this.markSuspended(this.save(record, { scheduleTimeouts: timeouts }));
        return { record, then: 'throw', error };
      }
      case 'podLost': {
        if (outcome.pod) record = this.countFailure(record, outcome.pod);
        const error = new SandboxError('podLost', outcome.detail);
        if (record.intent === 'closing') {
          record = await this.closeLocked(record, record.loss);
          return rebuildOr(error);
        }
        if (outcome.pod) record = await this.deletePod(record, outcome.pod);
        record = await this.markSuspended(record);
        return { record, then: 'throw', error };
      }
      case 'startFailure':
      case 'protocolMismatch':
      case 'unauthorized':
      case 'aborted': {
        if (outcome.pod) record = await this.deletePod(record, outcome.pod);
        record = await this.markSuspended(record);
        const kind = outcome.kind === 'unauthorized' ? 'podLost' : outcome.kind;
        const error =
          kind === 'aborted'
            ? new SandboxError('unavailable', 'sandbox acquire cancelled')
            : new SandboxError(kind, outcome.detail);
        return { record, then: 'throw', error };
      }
    }
  }
}
