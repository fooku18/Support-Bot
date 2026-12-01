/**
 * The lifecycle's pure decisions (handover section 8b), kept apart from the
 * Kubernetes I/O so each rule can be read and tested on its own:
 *
 * - `reconcileRow`: record × pod × claim → which row of the reconcile table
 *   applies (an intent takes precedence over the stable state; rows in order);
 * - `classifyReadyTimeout`: what a pod that never became Ready lost
 *   (`scheduleTimeout`, `startFailure`, `podLost`, `claimLost`);
 * - `countResetFailure`: a `docker-reset-failed` pod counted once per UID.
 */
import type { Claim, KubeEvent, ObjectMeta, Pod } from './kube-client.js';
import type { SandboxRecord } from './records.js';
import { LABEL_OWNER, LABEL_SANDBOX, LABEL_WORKSPACE, SANDBOX_CONTAINER } from './templates.js';

export type PodPhase = 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Unknown';

export interface PodView {
  name: string;
  uid: string;
  phase: PodPhase;
  terminating: boolean;
  /** The `sandbox` container started (running now or terminated since). */
  started: boolean;
  ready: boolean;
  nodeName: string | null;
  ip: string | null;
  /** Termination message of the `sandbox` container. */
  terminationMessage: string | null;
  /** Waiting reasons of the containers (e.g. `ImagePullBackOff`). */
  waitingReasons: string[];
  /** The pod's own status reason (e.g. `Evicted`, `OutOfcpu`). */
  statusReason: string | null;
}

export interface ClaimView {
  name: string;
  uid: string;
  terminating: boolean;
  bound: boolean;
  volumeName: string | null;
  selectedNode: string | null;
}

const PHASES: readonly PodPhase[] = ['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown'];

export function podView(pod: Pod): PodView {
  const status = pod.status ?? {};
  const phase = PHASES.find((p) => p === status.phase) ?? 'Pending';
  const statuses = status.containerStatuses ?? [];
  const sandbox = statuses.find((s) => s.name === SANDBOX_CONTAINER);
  const terminated = sandbox?.state?.terminated ?? sandbox?.lastState?.terminated;
  return {
    name: pod.metadata.name,
    uid: pod.metadata.uid,
    phase,
    terminating: Boolean(pod.metadata.deletionTimestamp),
    started: Boolean(sandbox?.state?.running || terminated),
    ready:
      phase === 'Running' &&
      (status.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
    nodeName: pod.spec?.nodeName || null,
    ip: status.podIP || null,
    terminationMessage: terminated?.message ?? null,
    waitingReasons: statuses
      .map((s) => s.state?.waiting?.reason)
      .filter((r): r is string => typeof r === 'string'),
    statusReason: status.reason ?? null,
  };
}

export function claimView(claim: Claim): ClaimView {
  return {
    name: claim.metadata.name,
    uid: claim.metadata.uid,
    terminating: Boolean(claim.metadata.deletionTimestamp),
    bound: claim.status?.phase === 'Bound',
    volumeName: claim.spec?.volumeName || null,
    selectedNode: claim.metadata.annotations?.['volume.kubernetes.io/selected-node'] ?? null,
  };
}

/** Identity rule: the owner and workspace labels equal the record's. */
export function ownedBy(metadata: ObjectMeta, owner: string, workspace16: string): boolean {
  const labels = metadata.labels ?? {};
  return (
    labels[LABEL_SANDBOX] === 'true' &&
    labels[LABEL_OWNER] === owner &&
    labels[LABEL_WORKSPACE] === workspace16
  );
}

export const podIsLive = (pod: PodView) => pod.phase === 'Pending' || pod.phase === 'Running';

/**
 * Rows of the reconcile table. Terminating objects were already waited for
 * (a terminating claim pod first), so `pod` and `claim` are live objects or
 * absent. `strayPod` is not a table row: a suspended record without intent
 * whose pod runs (nothing creates one); its pod is deleted.
 */
export type ReconcileRow =
  | 'closing'
  | 'suspending'
  | 'acquiringWithoutClaim'
  | 'claimLost'
  | 'acquiringWithClaim'
  | 'adopt'
  | 'deadPod'
  | 'hotWithoutPod'
  | 'reap'
  | 'strayPod'
  | 'steady';

export function reconcileRow(
  record: SandboxRecord | null,
  pod: PodView | null,
  claim: ClaimView | null,
): ReconcileRow {
  const state = record?.state ?? 'none';
  const intent = record?.intent ?? null;
  const settled = state === 'none' || state === 'closed';
  if (intent === 'closing') return 'closing';
  if (intent === 'suspending' && claim) return 'suspending';
  if (settled && intent === 'acquiring' && !claim) return 'acquiringWithoutClaim';
  if (!settled && !claim) return 'claimLost';
  if (intent === 'acquiring' && claim && (!pod || !podIsLive(pod))) return 'acquiringWithClaim';
  if ((state === 'hot' || intent === 'acquiring') && claim && pod && podIsLive(pod)) return 'adopt';
  if (!settled && claim && pod && !podIsLive(pod)) return 'deadPod';
  if (state === 'hot' && claim && !pod) return 'hotWithoutPod';
  if (settled && (pod || claim)) return 'reap';
  if (state === 'suspended' && pod) return 'strayPod';
  return 'steady';
}

export type LossCause = 'scheduleTimeout' | 'startFailure' | 'podLost' | 'claimLost';

export interface ReadyTimeout {
  pod: PodView;
  claim: ClaimView;
  /** The claim was created by this acquire (it never held data). */
  claimNew: boolean;
  /** Events of this pod's UID only. */
  events: KubeEvent[];
}

const VOLUME_EVENTS = new Set(['FailedAttachVolume', 'FailedMount']);

/**
 * A `FailedAttachVolume`, or a `FailedMount` naming the `workspace` volume or
 * the claim's volume. A mount failure of another volume (e.g. a missing
 * Secret) is a start failure: a rebuild elsewhere would hit it too.
 */
function workspaceVolumeEvent(event: KubeEvent, claim: ClaimView): boolean {
  if (!VOLUME_EVENTS.has(event.reason ?? '')) return false;
  if (event.reason === 'FailedAttachVolume') return true;
  const message = event.message ?? '';
  return (
    /\bworkspace\b/.test(message) ||
    (claim.volumeName !== null && message.includes(claim.volumeName)) ||
    message.includes(claim.name)
  );
}

function eventSummary(events: KubeEvent[]): string {
  const lines = events
    .filter((e) => e.type !== 'Normal')
    .slice(-3)
    .map((e) => `${e.reason ?? 'event'}: ${(e.message ?? '').slice(0, 200)}`);
  return lines.length > 0 ? `; events: ${lines.join(' | ')}` : '';
}

/**
 * Why a pod didn't become Ready within the timeout. The split is container
 * start, not scheduling: only scheduling and workspace-volume causes count
 * toward a close; a volume event wins over an image-pull failure.
 */
export function classifyReadyTimeout(input: ReadyTimeout): {
  cause: LossCause;
  /** The claim may have held data (only for `claimLost`). */
  dataLost: boolean;
  detail: string;
} {
  const { pod, claim, events } = input;
  const summary = eventSummary(events);
  if (pod.started)
    return {
      cause: 'podLost',
      dataLost: false,
      detail: `the sandbox daemon did not pass /v1/health within the timeout${summary}`,
    };
  if (input.claimNew && !claim.bound && pod.nodeName === null)
    return {
      cause: 'claimLost',
      dataLost: false,
      detail: `the new claim ${claim.name} stayed Pending and the pod never scheduled${summary}`,
    };
  const place = claim.selectedNode ?? pod.nodeName;
  const where = place ? ` (node ${place})` : '';
  if (events.some((e) => workspaceVolumeEvent(e, claim)))
    return {
      cause: 'scheduleTimeout',
      dataLost: false,
      detail: `the workspace volume did not attach or mount${where}${summary}`,
    };
  // The pod's current state decides: once a node is assigned, an earlier
  // `FailedScheduling` is history (e.g. before a scale-up), and a container
  // still waiting there (an image pull, a runtime error) is a start failure.
  if (pod.nodeName === null)
    return {
      cause: 'scheduleTimeout',
      dataLost: false,
      detail: `the pod was not scheduled${where}${summary}`,
    };
  const reasons = [...new Set(pod.waitingReasons)].join(', ');
  return {
    cause: 'startFailure',
    dataLost: false,
    detail: `the sandbox container did not start${reasons ? ` (${reasons})` : ''}${summary}`,
  };
}

/** Kubelet admission refusals: the container never ran; another node may take it. */
const ADMISSION_REASONS = new Set([
  'OutOfcpu',
  'OutOfmemory',
  'OutOfpods',
  'OutOfephemeral-storage',
  'NodeAffinity',
  'NodeAffinityOrNodeSelector',
  'UnexpectedAdmissionError',
  'NodeShutdown',
]);

/** A pod that failed before its container started, for a reason worth one recreate. */
export function transientStartFailure(pod: PodView): boolean {
  return pod.phase === 'Failed' && !pod.started && ADMISSION_REASONS.has(pod.statusReason ?? '');
}

export const DOCKER_RESET_FAILED = 'docker-reset-failed';

/**
 * Counts a `docker-reset-failed` termination once per pod UID. The second
 * consecutive one sets intent `closing` in the same update, so a restart in
 * between still closes. Returns null when there is nothing to count.
 */
export function countResetFailure(
  record: SandboxRecord,
  pod: PodView,
  now: number,
): SandboxRecord | null {
  if (pod.phase !== 'Failed' || !pod.terminationMessage?.startsWith(DOCKER_RESET_FAILED))
    return null;
  if (record.lastCountedPodUid === pod.uid) return null;
  const failures = record.dockerResetFailures + 1;
  return {
    ...record,
    dockerResetFailures: failures,
    lastCountedPodUid: pod.uid,
    ...(failures >= 2
      ? {
          intent: 'closing' as const,
          intentAt: now,
          loss: { cause: 'dockerResetFailed' as const, dataLost: true },
        }
      : {}),
  };
}
