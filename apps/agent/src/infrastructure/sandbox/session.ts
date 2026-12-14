/**
 * The sandbox of one run in one thread workspace: the provider's handle, the
 * daemon client, the mirror of every checkout and the remote executor of
 * the checkouts' commands. The sandbox tools use one session per run, and only
 * after the plan was confirmed.
 *
 * - `ensure` acquires (resume or create; the provider waits until the
 *   daemon settled) and compares each mirror checkout's digest with the
 *   sandbox's: equal is used as is, anything else is uploaded from the
 *   mirror (the upload removes extra transferable files and keeps
 *   git-ignored ones). A claim that was lost or replaced recreates every
 *   checkout from the mirror; the session then says what was lost.
 * - `syncMirror` applies the sandbox's changes to the mirror after every
 *   mutating step (`CheckoutMirror`); commands sync every checkout
 *   themselves.
 * - Uploads, file calls and syncs of a workspace run one at a time: the
 *   daemon's file API is not serialized with uploads of the same checkout.
 *   Commands run outside that lock (a dev server or a long check must not
 *   hold up file reads); their sync takes it.
 * - A daemon that stops answering (status 0) makes the session unready: the
 *   next step acquires again, which resumes a lost pod on its claim.
 * - The run holds the workspace's lifecycle lock through the provider's
 *   lease (`hold`, at the latest at its first acquire) until `release` at
 *   its end; the sandbox stays hot then, for the idle sweep.
 * - Broken Docker store: a failing command whose own output shows the
 *   content-store signature makes the next step check Docker's store first, and
 *   a check that names a reason a reset repairs resets it, at most once per
 *   run. Both are kept against the durable run ID (`session-state.ts`), so a
 *   question's resume or an agent restart neither forgets a pending check nor
 *   allows a second reset.
 * - A dedicated sandbox (`kubernetes-pods`) holds this workspace's recorded
 *   checkouts only. One it reports without a record (the records were lost
 *   or damaged) can't be re-authorized, so the session is refused before
 *   anything of it reaches the model, and the sandbox is left as it is.
 * - Before its first acquire the session initializes the workspace's record
 *   files (`initializeSandboxWorkspace`; the run's binding has done it
 *   already), and refuses a workspace that was used but lacks one.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveCurrentSpan,
  SpanType,
  type AIBaseAttributes,
  type AnySpan,
} from '@mastra/core/observability';
import { TransferError } from '../../../../tree-transfer/src/transfer.js';
import {
  CheckoutError,
  CheckoutManager,
  createCheckoutRecords,
  readCheckouts,
  type CheckoutManagerOptions,
  type CheckoutRecord,
  type CommandExecutor,
  type CommandOutcome,
  type VerificationReplacement,
} from '../../domain/publication/checkouts.js';
import { createGitDependencyRecords } from '../../domain/sandbox/git-dependencies.js';
import { CheckoutMirror, MirrorRefusal } from '../../domain/sandbox/mirror.js';
import {
  missingRecordsRefusal,
  missingSandboxRecords,
  sandboxWorkspaceEstablished,
} from '../../domain/sandbox/workspace-records.js';
import type { StageLogger } from '../logger.js';
import type { WorkspacePaths } from '../../domain/sandbox/workspace-paths.js';
import {
  DaemonClient,
  DaemonError,
  daemonRefused,
  workspaceSettled,
  type ChangesResponse,
  type WorkspaceReport,
} from './daemon-client.js';
import type { DockerCheckResult } from '../../../../sandbox/src/protocol.js';
import {
  claimLossDelivered,
  createSessionState,
  dockerNoticeDelivered,
  pendingClaimLoss,
  readRunStoreState,
  recordClaimLoss,
  recordDockerNotice,
  updateRunStoreState,
} from './session-state.js';
import {
  SandboxError,
  type SandboxHandle,
  type SandboxLease,
  type SandboxProvider,
} from './provider.js';

/** How long a sync waits for the daemon's digest of a checkout. */
const DIGEST_WAIT_MS = 120_000;
/** A command's poll ends this long after its kill timer at the latest. */
const COMMAND_GRACE_MS = 30_000;

/** A sandbox step that could not run; the message says why and what to do. */
export class SandboxSessionError extends Error {
  constructor(
    readonly kind: 'busy' | 'unreachable' | 'upload' | 'mirror' | 'budget' | 'refused',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxSessionError';
  }
}

export interface SandboxSessionOptions {
  workspaceId: string;
  /**
   * The durable run ID: a question's resume builds a new session for the
   * same run, which keeps its broken Docker store state (`session-state.ts`).
   */
  runId: string;
  /** The thread workspace `workspaces/<id>`: the mirror and its records. */
  paths: WorkspacePaths;
  provider: SandboxProvider;
  /** CI repair also checks the shared test sandbox for unrecorded checkouts. */
  requireRecordedCheckouts?: boolean;
  /** The clone settings; the session adds the paths, the executor and the signal. */
  checkouts: Omit<CheckoutManagerOptions, 'paths' | 'workspaceId' | 'executor' | 'signal'>;
  /** `SANDBOX_COMMAND_TIMEOUT_MS`: the bound of `exec` (not of `verify`). */
  commandTimeoutMs: number;
  log: StageLogger;
  /** The run's signal; every daemon call ends with it. */
  signal?: AbortSignal;
  /** How often commands and digests are polled (tests). */
  pollMs?: number;
  /** Called right before an acquire starts (the run's status line). */
  onAcquire?(): void;
  /** Called after a checkout reconciles with its accepted mirror digest (never counts as an edit). */
  onCheckoutSeeded?(slug: string, digest: string): void;
  /** Called after `syncLocked` accepts one or more checkout digests from the sandbox. */
  onSync?(digests: Record<string, string>): void;
}

export interface SyncResult {
  /** The accepted mirror digest per synced checkout. */
  digests: Record<string, string>;
  /** Why a checkout's changes were not mirrored (its mirror is the last accepted one). */
  refused: Record<string, string>;
}

/** The claim the mirror was last uploaded to (`workspaces/<id>/mirror/claim.json`). */
interface ClaimState {
  claimUid: string | null;
}

/**
 * Sandbox mode's start in a workspace (`workspace-records.ts`): until it is
 * established, its record files are created empty (create-only), so a
 * record file missing later is a loss. A no-op on an established workspace.
 */
export function initializeSandboxWorkspace(paths: WorkspacePaths): void {
  if (sandboxWorkspaceEstablished(paths)) return;
  createCheckoutRecords(paths);
  createGitDependencyRecords(paths);
  createSessionState(paths);
}

const locks = new Map<string, Promise<unknown>>();

/** Runs `work` alone for `key` within this process. */
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(work);
  const settled = current.catch(() => {});
  locks.set(key, settled);
  try {
    return await current;
  } finally {
    if (locks.get(key) === settled) locks.delete(key);
  }
}

/**
 * Runs `work` while no upload, file call or sync of this workspace's
 * sandbox runs: what the mirror holds can't change meanwhile (publication's
 * capture).
 */
export function withMirrorLock<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
  return serialized(workspaceId, work);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${bytes} bytes`;
}

/**
 * A notice for the next tool result; `podUid` marks the Docker notice of that
 * pod, `lossClaimUid` the loss notice owed for that claim.
 */
interface Notice {
  text: string;
  podUid?: string;
  lossClaimUid?: string | null;
}

/**
 * What a start of the sandbox changed, for the next tool result. The Docker
 * notices (a lost sandbox's, which names the Docker state, a state reset, an
 * old root that could not be deleted) are left out once a tool result has
 * carried this pod's (`dockerDelivered`), also for a run that adopts it after
 * an agent restart; without a pod UID (the static provider) they always count.
 */
function startNotices(
  handle: SandboxHandle,
  lost: string | null,
  dockerDelivered: boolean,
): Notice[] {
  const notices: Notice[] = [];
  const docker = (text: string, extra: Partial<Notice> = {}) =>
    notices.push(
      handle.podUid === null ? { text, ...extra } : { text, podUid: handle.podUid, ...extra },
    );
  if (lost !== null)
    docker(
      `This is a new sandbox: the previous one is gone (${lost}), and its checkouts were restored from the mirror. Gone with it: git-ignored setup files (such as .env files, node_modules and build output), the Docker state (images, containers, volumes and build cache) and the provided git dependencies (/workspace/.git-deps; run provide_git_dependency again). Run the repositories' setup again.`,
      { lossClaimUid: handle.claimUid },
    );
  else if (handle.resumed)
    notices.push({
      text: 'The sandbox was resumed: files, node_modules, Docker images and volumes are kept, but running processes and dev servers are gone. Check what runs (docker ps, the dev servers’ ports) before setting up again.',
    });
  const report = handle.workspace;
  if (dockerDelivered) return notices;
  if (lost === null) {
    if (report.dockerStateReset)
      docker(
        `The sandbox's Docker state was reset: Docker's images, containers and build cache are gone${report.volumesReset ? ', and so are its named volumes' : ' (named volumes are kept)'}. Run the setup that builds or pulls them again.`,
      );
    else if (report.volumesReset)
      docker("The sandbox's Docker named volumes were lost. Run the setup that fills them again.");
  }
  if (report.dockerReset?.phase === 'deleteFailed')
    docker(
      `The sandbox's old Docker data (${formatBytes(report.dockerReset.asideBytes)}) could not be deleted and still takes space on its volume.`,
    );
  return notices;
}

/**
 * The content-store signature in a failing command's own output
 * (`content digest … not found`, `parent snapshot … not found`, `failed to
 * get reader from content store`).
 */
const CONTENT_STORE_SIGNATURE =
  /content digest .{1,300}? not found|parent snapshot .{1,300}? not found|failed to get reader from content store/i;

/** Whether a failing command's own output shows the content-store signature. */
export function hasContentStoreSignature(output: string): boolean {
  return CONTENT_STORE_SIGNATURE.test(output);
}

/** At least the longest signature match: what a scan of paged output carries into the next page. */
export const CONTENT_STORE_SIGNATURE_SPAN = 400;

/** Check reasons a data-root reset repairs; a full volume or a broken mount it does not. */
const RESETTABLE = /^(?:store-suspect|image:\S+)$/;

/**
 * The protocol's refusals of `POST /v1/docker/check` that answer it for good:
 * a data-root reset is in flight (503 `docker-reset`: the store is being
 * replaced) or Docker's API doesn't answer (`docker-unavailable`, the final
 * line). Any other refusal (`stopping`, `unauthorized`, `internal`) leaves
 * the check owed.
 */
const CHECK_REFUSALS = ['docker-reset', 'docker-unavailable'];

export class SandboxSession {
  /** The clone, command and verification half; its commands run in this sandbox. */
  readonly checkouts: CheckoutManager;
  private client: DaemonClient | null = null;
  /** The run's hold on the lifecycle lock, from `hold` (or its first acquire) to `release`. */
  private lease: Promise<SandboxLease> | null = null;
  /** The hold once taken, so `release` gives it back at once. */
  private held: SandboxLease | null = null;
  private released = false;
  private notices: Notice[] = [];
  /** The pod of the current start (null for the static provider). */
  private podUid: string | null = null;
  /** Why this workspace's sandbox can't be used; every step is refused with it. */
  private refusal: string | null = null;

  constructor(private readonly options: SandboxSessionOptions) {
    this.checkouts = new CheckoutManager({
      ...options.checkouts,
      paths: options.paths,
      workspaceId: options.workspaceId,
      signal: options.signal,
      executor: this.executor(),
    });
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    return serialized(this.options.workspaceId, work);
  }

  private records(): CheckoutRecord[] {
    return readCheckouts(this.options.paths);
  }

  /** Whether this run has the sandbox started (hot): its changes sync to the mirror. */
  get started(): boolean {
    return this.client !== null;
  }

  /** Whether `slug` is one of this workspace's mirror checkouts. */
  isCheckout(slug: string): boolean {
    return this.records().some((record) => record.slug === slug);
  }

  private mirror(slug: string): CheckoutMirror {
    return new CheckoutMirror({
      slug,
      dir: path.join(this.options.paths.checkouts, slug),
      stateDir: path.join(this.options.paths.root, 'mirror', slug),
    });
  }

  private get claimFile() {
    return path.join(this.options.paths.root, 'mirror', 'claim.json');
  }

  private readClaim(): ClaimState {
    try {
      return JSON.parse(fs.readFileSync(this.claimFile, 'utf8')) as ClaimState;
    } catch {
      return { claimUid: null };
    }
  }

  private writeClaim(state: ClaimState): void {
    fs.mkdirSync(path.dirname(this.claimFile), { recursive: true });
    const temp = `${this.claimFile}.writing`;
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temp, this.claimFile);
  }

  /**
   * Notices for the next tool result (a loss, a resume, a Docker reset); each
   * once. Taking a pod's Docker notice records its delivery for that pod.
   */
  takeNotices(): string[] {
    const taken = this.notices.splice(0);
    const delivered = taken.findLast((notice) => notice.podUid !== undefined)?.podUid;
    if (delivered !== undefined) recordDockerNotice(this.options.paths, delivered);
    for (const notice of taken)
      if (notice.lossClaimUid !== undefined)
        claimLossDelivered(this.options.paths, notice.lossClaimUid);
    return taken.map((notice) => notice.text);
  }

  private notice(text: string): void {
    this.notices.push({ text });
  }

  /** Acquires the sandbox and brings its checkouts to the mirror; a no-op while ready. */
  ensure(): Promise<void> {
    return this.serialized(async () => {
      await this.readyLocked();
    });
  }

  /**
   * Takes the run's hold on the sandbox (the lifecycle lock) without
   * acquiring it: from now until `release` no sweeper suspends or closes it.
   */
  hold(): Promise<SandboxLease> {
    if (this.released) return Promise.reject(new Error('the run has ended'));
    this.lease ??= this.options.provider.lease(this.options.workspaceId, this.options.signal).then(
      (lease) => {
        // The run ended while it waited for the lock: give it back at once.
        if (this.released) {
          lease.release();
          throw new Error('the run has ended');
        }
        this.held = lease;
        return lease;
      },
      (error: unknown) => {
        this.lease = null;
        throw error;
      },
    );
    return this.lease;
  }

  /**
   * Ends the run's hold on the sandbox (the lifecycle lock): the sandbox
   * stays as it is (hot until the idle sweep suspends it). The run calls
   * this once it has stopped; the session takes no step after it.
   */
  release(): void {
    this.released = true;
    this.client = null;
    this.held?.release();
    this.held = null;
  }

  /**
   * A failed command's own output (non-zero exit of `exec`, `verify`,
   * `compose_up`, or a background process's logs) is scanned for the
   * content-store signature; a match makes the next sandbox step check the
   * store first (the agent does it, never the model). Output of a command that
   * succeeded never counts, and neither does the daemon's `dockerStoreSuspect`.
   * After this run's one reset a match is only reported.
   */
  reportFailedCommand(output: string): void {
    if (hasContentStoreSignature(output)) this.reportContentStoreSignature();
  }

  /** A failed command's own output showed the signature (scanned by the caller, e.g. page by page). */
  reportContentStoreSignature(): void {
    if (this.storeState().resetDone) {
      this.notice(
        "The failed command's output again shows a broken Docker content store, but Docker's store was already reset in this run (at most once per run). Report the failure instead of resetting again.",
      );
      return;
    }
    this.updateStoreState({ checkPending: true });
  }

  /** The broken Docker store state of this run, kept against its durable run ID. */
  private storeState() {
    return readRunStoreState(this.options.paths, this.options.runId);
  }

  private updateStoreState(change: Parameters<typeof updateRunStoreState>[2]): void {
    updateRunStoreState(this.options.paths, this.options.runId, change);
  }

  private async readyLocked(): Promise<DaemonClient> {
    const client = await this.startedLocked();
    if (this.storeState().checkPending) await this.checkStoreLocked(client);
    return client;
  }

  /**
   * `POST /v1/docker/check`; only a failure that names a reason a reset
   * repairs (`store-suspect`, `image:<id>`) leads to `POST /v1/docker/reset`
   * (start-then-poll, then the settled workspace report). A reset that fails
   * ends the daemon (`docker-reset-failed`): this step fails, and the next
   * one resumes the sandbox on its volume.
   *
   * The pending check is consumed only by an explicit answer of the daemon:
   * its verdict, one of `CHECK_REFUSALS` in its own error body, or the
   * reset's start (in the same write that uses up the run's reset).
   * Anything else leaves it pending: no answer, an abort, a gateway's status
   * without the daemon's body, a stream without a final line, a malformed
   * line or result, or another refusal. The step then fails and the session
   * forgets the sandbox, so the next step acquires again and checks first.
   */
  private async checkStoreLocked(client: DaemonClient): Promise<void> {
    const signal = this.options.signal;
    let check: DockerCheckResult;
    try {
      check = await client.dockerCheck(signal);
    } catch (error) {
      if (daemonRefused(error, ...CHECK_REFUSALS)) {
        this.updateStoreState({ checkPending: false });
        this.notice(
          `A failed command's output named a broken Docker content store, but the store check could not run (${error.message}).`,
        );
        return;
      }
      if (!(error instanceof DaemonError) || signal?.aborted) throw error;
      if (error.status === 0) throw this.wrapUnreachable(error);
      // An answer, but not the daemon's verdict or refusal: forget this sandbox like a silent one.
      this.client = null;
      throw new SandboxSessionError(
        'unreachable',
        `Docker's store check, owed after a failed command, got no answer from the sandbox's daemon (${error.message}). It runs first at the next sandbox step, which starts or resumes the sandbox again; repeat this step then.`,
      );
    }
    if (check.ok) {
      this.updateStoreState({ checkPending: false });
      this.notice(
        "A failed command's output named a broken Docker content store, but Docker's store check passed: the store is intact, and the failure is the command's own.",
      );
      return;
    }
    const reason = check.reason ?? 'unknown';
    if (!RESETTABLE.test(reason)) {
      this.updateStoreState({ checkPending: false });
      this.notice(
        reason === 'ENOSPC'
          ? "Docker's store check failed: the sandbox's volume is full (ENOSPC). Free space: docker system prune -af, remove build leftovers, then check freeBytes."
          : `Docker's store check failed (${reason}); a reset does not repair that. Report it.`,
      );
      return;
    }
    // Recorded before the reset starts: a crash during it still used the run's one reset,
    // and the pod's report then names a reset no tool result has carried yet.
    this.updateStoreState({ checkPending: false, resetDone: true });
    recordDockerNotice(this.options.paths, null);
    this.options.log.warn(
      `sandbox docker store reset workspace=${this.options.workspaceId.slice(0, 16)} reason=${reason}`,
    );
    let failure: string | null = null;
    try {
      const status = await client.dockerReset(signal);
      if (status.ok !== true) failure = status.error ?? 'the reset failed';
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!(error instanceof DaemonError)) throw error;
      failure = error.message;
    }
    if (failure !== null) {
      // The daemon ends with `docker-reset-failed`; the next step resumes the sandbox.
      this.client = null;
      throw new SandboxSessionError(
        'unreachable',
        `Docker's content store was broken (${reason}) and its reset failed (${failure}). The sandbox restarts: the next sandbox step resumes it on its volume; repeat this step then.`,
      );
    }
    let report: WorkspaceReport;
    try {
      report = await this.settledReport(client);
    } catch (error) {
      throw this.wrapUnreachable(error);
    }
    const text = `Docker's content store was broken (${reason}) and has been reset: Docker's images, containers and build cache are gone${report.volumesReset ? ', and so are its named volumes' : ' (named volumes are kept)'}. Run the setup that builds or pulls them again (installs, builds, compose_up) before you retry.`;
    this.notices.push(this.podUid === null ? { text } : { text, podUid: this.podUid });
  }

  /** The workspace report once the daemon's start or reset work has settled. */
  private async settledReport(client: DaemonClient): Promise<WorkspaceReport> {
    for (;;) {
      const report = await client.workspace(this.options.signal);
      if (workspaceSettled(report)) return report;
      await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
    }
  }

  private async startedLocked(): Promise<DaemonClient> {
    if (this.client !== null) return this.client;
    if (this.refusal !== null) throw new SandboxSessionError('refused', this.refusal);
    initializeSandboxWorkspace(this.options.paths);
    const missing = missingRecordsRefusal(missingSandboxRecords(this.options.paths));
    if (missing !== null) {
      this.refusal = missing;
      throw new SandboxSessionError('refused', missing);
    }
    const records = this.records();
    for (const record of records) this.mirror(record.slug).recover();
    let handle: SandboxHandle;
    let span: AnySpan | undefined;
    try {
      const lease = await this.hold();
      this.options.onAcquire?.();
      span = resolveCurrentSpan()?.createChildSpan({
        type: SpanType.GENERIC,
        name: 'sandbox.acquire',
        entityId: 'sandbox.acquire',
      });
      handle = await lease.acquire(this.options.signal);
      span?.end({ attributes: { readyMs: handle.readyMs } as AIBaseAttributes });
    } catch (error) {
      span?.error({
        error: error as Error,
        attributes: (error instanceof SandboxError ? { kind: error.kind } : {}) as AIBaseAttributes,
      });
      if (error instanceof SandboxError && error.kind === 'busy')
        throw new SandboxSessionError(
          'busy',
          `The sandbox is busy: ${error.message}. Another run in this thread holds it (or every sandbox slot is taken); try again once that run has finished.`,
        );
      throw error;
    }
    this.refuseUnrecorded(handle, records);
    const client = new DaemonClient(handle.endpoint, handle.token, { pollMs: this.options.pollMs });
    const previous = this.readClaim();
    let lost: string | null = null;
    if (handle.loss !== null) lost = handle.loss.dataLost ? handle.loss.cause : null;
    else if (previous.claimUid !== null && handle.claimUid !== previous.claimUid)
      lost = 'it was closed or its volume was lost';
    // Kept until a tool result carries it: claim.json names the new claim below, and the
    // provider reports a loss once, so after an agent restart only this record knows of it.
    if (lost !== null)
      recordClaimLoss(this.options.paths, { claimUid: handle.claimUid, cause: lost });
    else lost = pendingClaimLoss(this.options.paths, handle.claimUid);
    // The git dependencies' records stay (`git-dependencies.ts`): files built from them may
    // live on in the mirror, which the new claim gets back.
    const restored: string[] = [];
    try {
      for (const record of records) {
        const reported = handle.workspace.checkouts[record.slug]?.digest ?? null;
        if (await this.reconcile(client, record, reported)) restored.push(record.slug);
        const seeded = this.mirror(record.slug).acceptedDigest();
        if (seeded !== null) this.options.onCheckoutSeeded?.(record.slug, seeded);
      }
    } catch (error) {
      throw this.wrapUnreachable(error);
    }
    this.writeClaim({ claimUid: handle.claimUid });
    this.podUid = handle.podUid;
    const delivered =
      handle.podUid !== null && dockerNoticeDelivered(this.options.paths, handle.podUid);
    this.notices.push(...startNotices(handle, lost, delivered));
    // Without a loss, a re-upload replaced work the mirror never accepted.
    const replaced = restored.filter((slug) => lost === null && slug in handle.workspace.checkouts);
    if (replaced.length > 0)
      this.notice(
        `The sandbox's working copy of ${replaced.join(', ')} differed from the mirror and was replaced by it: changes the mirror never accepted are gone, git-ignored files were kept.`,
      );
    this.options.log.info(
      `sandbox ready workspace=${this.options.workspaceId.slice(0, 16)} resumed=${handle.resumed} adopted=${handle.adopted} uploaded=${restored.length}/${records.length}${lost ? ` lost=${lost}` : ''}`,
    );
    this.client = client;
    return client;
  }

  /**
   * A dedicated sandbox may hold only checkouts this workspace recorded: the
   * run re-authorized exactly those (`sandbox.ts`). A checkout it reports
   * without a record (`checkouts.json` deleted or rolled back) has no origin
   * to check, and its files, git-ignored ones and what was built from them
   * included, can't be told apart from the rest of the workspace, so the
   * whole session is refused, before any upload, read or command; nothing is
   * removed (the user starts a new thread, as for a revoked checkout).
   * The mirror needs no such check here: the session uploads recorded
   * checkouts only, and a clone removes an unrecorded directory of its slug
   * before it clones.
   *
   * Outside CI repair the `static` provider is skipped: its one sandbox is shared by every
   * thread of the test instance, so it holds other threads' checkouts by
   * design, and it isolates no thread from another anyway (its reset between
   * scenarios removes every checkout).
   */
  private refuseUnrecorded(handle: SandboxHandle, records: CheckoutRecord[]): void {
    if (this.options.provider.kind === 'static' && !this.options.requireRecordedCheckouts) return;
    const recorded = new Set(records.map((record) => record.slug));
    const unrecorded = Object.keys(handle.workspace.checkouts).filter(
      (slug) => !recorded.has(slug),
    );
    if (unrecorded.length === 0) return;
    this.options.log.warn(
      `sandbox refused workspace=${this.options.workspaceId.slice(0, 16)} unrecorded checkouts=${unrecorded.join(',').slice(0, 500)}`,
    );
    // The slugs name projects the current access may not read: only their number is told.
    this.refusal = `Refused: the sandbox holds ${unrecorded.length === 1 ? 'a checkout' : `${unrecorded.length} checkouts`} this thread has no record of (its checkout records were lost or damaged), so its origin can't be checked and this thread's workspace can't be used. Tell the user; a new thread starts from scratch.`;
    throw new SandboxSessionError('refused', this.refusal);
  }

  /**
   * Uploads a checkout from the mirror unless the sandbox reports the
   * mirror's digest (and the mirror has an upload base); true if uploaded.
   */
  private async reconcile(
    client: DaemonClient,
    record: CheckoutRecord,
    reported: string | null,
  ): Promise<boolean> {
    const mirror = this.mirror(record.slug);
    if (
      reported !== null &&
      mirror.acceptedDigest() !== null &&
      (await mirror.digest()) === reported
    )
      return false;
    await this.upload(client, record);
    return true;
  }

  private async upload(client: DaemonClient, record: CheckoutRecord): Promise<void> {
    const mirror = this.mirror(record.slug);
    const dir = path.join(this.options.paths.checkouts, record.slug);
    // No base while the upload runs: an interrupted one is uploaded again.
    mirror.invalidate();
    let uploaded: string;
    try {
      uploaded = (await client.uploadTree(record.slug, dir, this.options.signal)).digest;
    } catch (error) {
      this.unreachable(error);
      if (error instanceof TransferError)
        throw new SandboxSessionError(
          'upload',
          `${record.project} cannot be uploaded to the sandbox: ${error.message}`,
        );
      throw error;
    }
    if ((await mirror.digest()) !== uploaded)
      throw new SandboxSessionError(
        'upload',
        `the mirror of ${record.project} changed while it was uploaded; run the step again`,
      );
    mirror.rebaseline(uploaded);
  }

  /** Forgets the sandbox when its daemon stopped answering, so the next step acquires again. */
  private unreachable(error: unknown): void {
    if (error instanceof DaemonError && error.status === 0) {
      this.client = null;
    }
  }

  private wrapUnreachable(error: unknown): unknown {
    if (!(error instanceof DaemonError) || error.status !== 0) return error;
    this.unreachable(error);
    if (this.options.signal?.aborted) return error;
    return new SandboxSessionError(
      'unreachable',
      `The sandbox stopped answering (${error.message}). The next sandbox step starts or resumes it again; repeat this step then.`,
    );
  }

  /**
   * Clones a project into the mirror (`CheckoutManager.clone`) and uploads it
   * to the sandbox unless the sandbox already holds exactly the mirror.
   */
  async cloneRecord(
    project: unknown,
    ref?: unknown,
  ): Promise<{ outcome: CommandOutcome; record: CheckoutRecord }> {
    // A ref the existing checkout's base refuses is refused before a cold sandbox starts.
    await this.checkouts.refuseOtherBase(project, ref);
    // Acquired first, so the sandbox's checkouts are compared with the records before this
    // clone adds one: a new record must never make an unrecorded checkout of its slug count.
    await this.ensure();
    const { outcome, record } = await this.checkouts.cloneRecord(project, ref);
    await this.serialized(async () => {
      const client = await this.readyLocked();
      let report: WorkspaceReport;
      try {
        report = await client.workspace(this.options.signal);
      } catch (error) {
        throw this.wrapUnreachable(error);
      }
      const reported = report.digestsPending
        ? null
        : (report.checkouts[record.slug]?.digest ?? null);
      try {
        await this.reconcile(client, record, reported);
      } catch (error) {
        throw this.wrapUnreachable(error);
      }
      const seeded = this.mirror(record.slug).acceptedDigest();
      if (seeded !== null) this.options.onCheckoutSeeded?.(record.slug, seeded);
    });
    return { outcome, record };
  }

  /**
   * A call of the daemon's file API (the remote filesystem), serialized
   * with uploads and syncs of this workspace.
   */
  files<T>(work: (client: DaemonClient, signal?: AbortSignal) => Promise<T>): Promise<T> {
    return this.serialized(async () => {
      const client = await this.readyLocked();
      try {
        return await work(client, this.options.signal);
      } catch (error) {
        throw this.wrapUnreachable(error);
      }
    });
  }

  /**
   * Any other daemon call (start, poll and stop a background process, a
   * port, a screenshot): ready first, not serialized. A tool that stops a
   * process calls `syncMirror` afterwards.
   */
  async daemon<T>(work: (client: DaemonClient, signal?: AbortSignal) => Promise<T>): Promise<T> {
    const client = await this.serialized(() => this.readyLocked());
    try {
      return await work(client, this.options.signal);
    } catch (error) {
      throw this.wrapUnreachable(error);
    }
  }

  /**
   * Applies the sandbox's changes of these checkouts (default: all) to the
   * mirror. Throws `SandboxSessionError` (kind `mirror`) naming every
   * checkout whose change set was refused; those keep their last accepted
   * mirror, the others are synced.
   */
  async syncMirror(
    slugs?: string[],
    options: { singleWalk?: boolean } = {},
  ): Promise<Record<string, string>> {
    const result = await this.serialized(async () => this.syncLocked(slugs, options.singleWalk));
    const refused = Object.values(result.refused);
    if (refused.length > 0) throw new SandboxSessionError('mirror', refused.join('\n'));
    return result.digests;
  }

  private async syncLocked(slugs?: string[], singleWalk = false): Promise<SyncResult> {
    const client = await this.readyLocked();
    const wanted = slugs === undefined ? null : new Set(slugs);
    const result: SyncResult = { digests: {}, refused: {} };
    for (const record of this.records()) {
      if (wanted !== null && !wanted.has(record.slug)) continue;
      try {
        result.digests[record.slug] = await this.syncCheckout(client, record.slug, singleWalk);
      } catch (error) {
        if (!(error instanceof MirrorRefusal)) throw this.wrapUnreachable(error);
        this.options.log.warn(
          `sandbox mirror refused slug=${record.slug} kind=${error.kind}: ${error.message.slice(0, 300)}`,
        );
        result.refused[record.slug] = error.message;
      }
    }
    if (Object.keys(result.digests).length > 0) this.options.onSync?.(result.digests);
    return result;
  }

  /** One checkout's sync; a mismatch (files changed while read) is tried once more. */
  private async syncCheckout(
    client: DaemonClient,
    slug: string,
    singleWalk: boolean,
  ): Promise<string> {
    const mirror = this.mirror(slug);
    for (let attempt = 1; ; attempt += 1) {
      let changes: ChangesResponse;
      try {
        changes = await client.changes(slug, this.options.signal);
      } catch (error) {
        if (error instanceof DaemonError && error.kind === 'invalid')
          throw new MirrorRefusal(
            'invalid',
            `The sandbox's changes to ${slug} were not mirrored: ${error.message}. Nothing was applied; the mirror keeps its last accepted state. Undo that change in the sandbox and run the step again.`,
          );
        if (daemonRefused(error, 'no-checkout')) {
          // The next step acquires again, which uploads the checkout from the mirror.
          this.client = null;
          throw new MirrorRefusal(
            'mismatch',
            `The sandbox no longer has the checkout ${slug}; the next sandbox step uploads it from the mirror.`,
          );
        }
        throw error;
      }
      const digest =
        singleWalk || !changes.complete
          ? (changes.digest ?? '')
          : await this.daemonDigest(client, slug);
      try {
        return (await mirror.apply(changes, digest)).digest;
      } catch (error) {
        if (!(error instanceof MirrorRefusal) || error.kind !== 'mismatch' || attempt >= 2)
          throw error;
      }
    }
  }

  /** The daemon's digest of a checkout's working tree, once it is computed. */
  private async daemonDigest(client: DaemonClient, slug: string): Promise<string> {
    const deadline = Date.now() + DIGEST_WAIT_MS;
    for (;;) {
      const report = await client.workspace(this.options.signal);
      const digest = report.checkouts[slug]?.digest ?? null;
      if (digest !== null && !report.digestsPending) return digest;
      if (!report.digestsPending && !(slug in report.checkouts))
        throw new MirrorRefusal(
          'mismatch',
          `The sandbox no longer has the checkout ${slug}; the next sandbox start uploads it from the mirror.`,
        );
      if (Date.now() >= deadline)
        throw new MirrorRefusal(
          'mismatch',
          `The sandbox did not report the digest of ${slug} (a file it can't read?); the mirror keeps its last accepted state.`,
        );
      await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
    }
  }

  /** Runs a command, bounded by `SANDBOX_COMMAND_TIMEOUT_MS`; not recorded. */
  exec(args: {
    project?: unknown;
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<CommandOutcome> {
    const limit = this.options.commandTimeoutMs;
    const timeoutMs = Math.max(1, Math.min(args.timeoutMs ?? limit, limit));
    return this.checkouts.exec({ ...args, timeoutMs });
  }

  /**
   * Runs a declared check and records it against the mirror's digest. It is
   * bounded by `deadlineAt` (the run budget's end), not by
   * `SANDBOX_COMMAND_TIMEOUT_MS`: a repository's full check may run longer.
   */
  verify(args: {
    project?: unknown;
    command: string;
    cwd?: string;
    /** Epoch milliseconds: the command is killed then. */
    deadlineAt: number;
    replaces?: VerificationReplacement;
    preexisting?: { reason: string };
  }): Promise<CommandOutcome> {
    const timeoutMs = args.deadlineAt - Date.now();
    if (timeoutMs < 1000)
      return Promise.reject(
        new SandboxSessionError(
          'budget',
          'the run has no time left for verify; report what was verified so far',
        ),
      );
    return this.checkouts.verify({
      project: args.project,
      command: args.command,
      cwd: args.cwd,
      replaces: args.replaces,
      preexisting: args.preexisting,
      timeoutMs,
    });
  }

  /** The commands of `CheckoutManager` run here: in the sandbox, then a sync of every checkout. */
  private executor(): CommandExecutor {
    return {
      run: async ({ record, command, cwd, timeoutMs, beforeStart, onResult }) => {
        const client = await this.serialized(() => this.readyLocked());
        const signal = AbortSignal.any(
          [this.options.signal, AbortSignal.timeout(timeoutMs + COMMAND_GRACE_MS)].filter(
            (entry): entry is AbortSignal => entry !== undefined,
          ),
        );
        const started = Date.now();
        let exec;
        try {
          exec = await client.exec(
            { command, cwd: cwd === undefined ? record.slug : `${record.slug}/${cwd}`, timeoutMs },
            signal,
            beforeStart,
          );
        } catch (error) {
          if (daemonRefused(error, 'invalid-cwd'))
            throw new CheckoutError(
              `cwd "${String(cwd).slice(0, 120)}" is not a directory of ${record.project} in the sandbox; cwd is relative to its checkout ${record.slug}/. This refusal did not count as a tool call.`,
              { uncounted: true },
            );
          // The daemon's own refusal to start it (`docker-reset`, `stopping`); a gateway's 503
          // says nothing of whether it started.
          if (daemonRefused(error) && error.status === 503)
            return {
              result: {
                status: 'not_run',
                exitCode: null,
                durationMs: 0,
                output: error.message,
                truncated: false,
              },
              digest: await this.mirror(record.slug).digest(),
              refused: null,
              notes: '',
              synced: { digests: {}, refused: {} },
            };
          throw this.wrapUnreachable(error);
        }
        const result = {
          status: exec.timedOut
            ? ('timed_out' as const)
            : exec.exitCode === null
              ? ('failed' as const)
              : ('completed' as const),
          exitCode: exec.exitCode,
          durationMs: Date.now() - started,
          output:
            exec.signal !== null && !exec.timedOut
              ? `${exec.output}\n[killed by ${exec.signal}]`
              : exec.output,
          truncated: exec.outputTruncated,
        };
        onResult?.(result);
        // A command may change any checkout (`cd ../other`): all of them are synced.
        const synced = await this.serialized(() => this.syncLocked());
        const notes = Object.entries(synced.refused)
          .filter(([slug]) => slug !== record.slug)
          .map(([slug, reason]) => `\n[changes to ${slug} not mirrored: ${reason}]`)
          .join('');
        return {
          result,
          synced,
          digest: synced.digests[record.slug] ?? (await this.mirror(record.slug).digest()),
          refused: synced.refused[record.slug] ?? null,
          notes,
        };
      },
      digest: (record) => this.mirror(record.slug).digest(),
    };
  }
}
