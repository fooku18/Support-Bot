/**
 * The task-completion sweep (handover section 8b, decision 73): a
 * workspace's sandbox is closed once **all** of its task merge requests are
 * merged or closed and no run is active and no pipeline watch (phase C) is
 * left.
 *
 * - Which workspaces: those whose sandbox is hot or suspended (the
 *   provider's records) and that hold a publication intent
 *   (`publication/<slug>.json`, one per project and so one task MR each).
 *   The intent is the authoritative publication record: it is written
 *   before any remote write, keeps the task MR's IID and lives in the
 *   workspace next to the sandbox record. The receipts in
 *   `native_agents.publications` are per run and may still be
 *   `uncertain`; an intent without a recorded MR keeps the sandbox.
 * - The check: `get_merge_request` through the GitLab assignment the
 *   publication recorded (read only). Only `merged` or `closed` counts as
 *   done; anything else (open, locked, a read error, a 404, a missing or
 *   changed assignment) keeps the sandbox and is logged once for that pass.
 * - The cadence: a workspace is read at most once per
 *   `TASK_CHECK_INTERVAL_MS` and at most `TASK_CHECKS_PER_PASS` workspaces
 *   per pass. A done verdict is kept until the interval passes or the
 *   intents change, so a busy workspace is closed on a later pass without a
 *   second read. The end of a pipeline watch (`recheck`) drops the
 *   workspace's verdict, so the same pass reads it first.
 * - The close: the provider's try-lock close, which checks again under
 *   the lock that no run is active and that the intents are still the ones
 *   the verdict read (a run that published another project, or published
 *   again, while GitLab was read keeps the sandbox). The sweep never
 *   acquires a sandbox and only reads the intents.
 */
import { pruneRequirementPublications } from '../../domain/publication/requirements.js';
import { workspacePaths } from '../../infrastructure/storage/workspace-paths.js';
import type { StageLogger } from '../../infrastructure/logger.js';
import type { SandboxProvider } from '../../infrastructure/sandbox/provider.js';
import {
  validateGitlabOperation,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import {
  listIntents,
  type PublicationAssignment,
  type PublicationIntent,
} from '../../domain/publication/publisher.js';

/**
 * How often one workspace's task MRs are read. A merged MR's sandbox then
 * goes within about ten minutes, while a hot one is suspended by its idle
 * TTL anyway, so waiting costs at most a parked claim for minutes. At the
 * defaults (at most 5 hot + 5 parked sandboxes) this is about one read per
 * task MR per ten minutes.
 */
export const TASK_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/**
 * Workspaces read per pass (one pass a minute): the ten open sandboxes of
 * the defaults are all read within four passes, well inside the interval,
 * and one pass sends at most this many workspaces' reads.
 */
export const TASK_CHECKS_PER_PASS = 3;

/** A trusted GitLab read through the assignment a publication recorded. */
export type AssignedGitlab = (
  assignment: PublicationAssignment,
  host: string,
  operation: ValidatedGitlabArgs,
  beforeSend?: () => void,
) => Promise<GitlabNormalizedResult>;

interface Verdict {
  at: number;
  /** The intents read, so a new or changed publication is read again. */
  fingerprint: string;
  /** Why the sandbox stays, or null when every task MR is merged or closed. */
  keep: string | null;
}

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** The intents a verdict was made on: a new or changed publication changes it. */
function fingerprintOf(intents: Array<{ slug: string; intent: PublicationIntent | null }>): string {
  return JSON.stringify(
    intents.map(({ slug, intent }) => [slug, intent?.mrIid, intent?.updatedAtMs]),
  );
}

function recordedAssignment(intent: PublicationIntent): PublicationAssignment | null {
  const value = (intent as { assignment?: unknown }).assignment;
  if (value === null || typeof value !== 'object') return null;
  const { teamId, channelId, instanceId } = value as Record<string, unknown>;
  return [teamId, channelId, instanceId].every((part) => typeof part === 'string' && part !== '')
    ? ({ teamId, channelId, instanceId } as PublicationAssignment)
    : null;
}

export class TaskCompletionSweep {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly now: () => number;

  constructor(
    private readonly options: {
      /** The coding store (`NATIVE_CODING_STORE`). */
      storageDir: string;
      gitlab: AssignedGitlab;
      log: StageLogger;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * One pass with the ready provider; `active` reports a registered run of
   * the workspace. Never throws: a workspace that fails is logged and
   * skipped.
   */
  async pass(
    provider: SandboxProvider,
    active: (workspaceId: string) => boolean,
    watched: (workspaceId: string) => boolean = () => false,
  ): Promise<void> {
    // A run or a pipeline watch keeps the sandbox; both are checked again under the lock.
    const busy = (workspaceId: string) => active(workspaceId) || watched(workspaceId);
    let open: string[];
    try {
      open = provider.openWorkspaces();
    } catch (error) {
      this.options.log.warn(`task completion skipped reason=${message(error)}`);
      return;
    }
    for (const id of this.verdicts.keys()) if (!open.includes(id)) this.verdicts.delete(id);
    const now = this.now();
    let reads = 0;
    const order = [...open].sort(
      (a, b) => (this.verdicts.get(a)?.at ?? -1) - (this.verdicts.get(b)?.at ?? -1),
    );
    for (const workspaceId of order) {
      const ws16 = workspaceId.slice(0, 16);
      try {
        if (busy(workspaceId)) continue;
        const intents = listIntents(this.options.storageDir, workspaceId);
        if (intents.length === 0) continue;
        const fingerprint = fingerprintOf(intents);
        let verdict = this.verdicts.get(workspaceId);
        if (
          verdict === undefined ||
          verdict.fingerprint !== fingerprint ||
          now - verdict.at >= TASK_CHECK_INTERVAL_MS
        ) {
          if (reads >= TASK_CHECKS_PER_PASS) continue;
          reads += 1;
          verdict = { at: now, fingerprint, keep: await this.openTaskMr(intents) };
          this.verdicts.set(workspaceId, verdict);
          if (verdict.keep !== null)
            this.options.log.info(`task completion keeps workspace=${ws16}: ${verdict.keep}`);
        }
        if (verdict.keep !== null) continue;
        const decided = verdict.fingerprint;
        const changed = () => {
          try {
            return fingerprintOf(listIntents(this.options.storageDir, workspaceId)) !== decided;
          } catch {
            return true;
          }
        };
        if (
          await provider.closeUnlessBusy(
            workspaceId,
            'task-complete',
            () => busy(workspaceId) || changed(),
          )
        ) {
          if (!busy(workspaceId) && !changed()) {
            const paths = workspacePaths(this.options.storageDir, workspaceId);
            for (const { slug } of intents) pruneRequirementPublications(paths, slug);
          }
          this.verdicts.delete(workspaceId);
          this.options.log.info(`sandbox closed workspace=${ws16} reason=task-complete`);
        }
      } catch (error) {
        this.options.log.warn(`task completion failed workspace=${ws16} reason=${message(error)}`);
      }
    }
  }

  /**
   * Section 8b: at the end of a pipeline watch the task-completion check
   * runs for its workspace. The verdict goes, so the next pass (the same
   * one, right after the watch's) reads the workspace first.
   */
  recheck(workspaceId: string): void {
    this.verdicts.delete(workspaceId);
  }

  /** The first task MR that keeps the sandbox, as a reason; null when all are done. */
  private async openTaskMr(
    intents: Array<{ slug: string; intent: PublicationIntent | null }>,
  ): Promise<string | null> {
    for (const { slug, intent } of intents) {
      if (intent === null) return `the publication record ${slug} is unreadable`;
      if (intent.mrIid === null)
        return `no task MR is recorded for ${intent.canonicalPath} (state ${intent.state})`;
      const assignment = recordedAssignment(intent);
      if (assignment === null)
        return `the publication of ${intent.canonicalPath} recorded no GitLab assignment`;
      const what = `task MR !${intent.mrIid} of ${intent.canonicalPath}`;
      let result: GitlabNormalizedResult;
      try {
        result = await this.options.gitlab(
          assignment,
          intent.host,
          validateGitlabOperation('get_merge_request', {
            project: String(intent.projectId),
            merge_request_iid: intent.mrIid,
          }),
        );
      } catch (error) {
        return `${what} could not be read: ${message(error)}`;
      }
      if (!result.ok)
        return `${what} could not be read: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`;
      const mr = (result.data ?? {}) as { iid?: unknown; project_id?: unknown; state?: unknown };
      if (mr.iid !== intent.mrIid || mr.project_id !== intent.projectId)
        return `${what}: GitLab answered another merge request`;
      if (mr.state !== 'merged' && mr.state !== 'closed')
        return `${what} is ${typeof mr.state === 'string' ? mr.state : 'in an unknown state'}`;
    }
    return null;
  }
}
