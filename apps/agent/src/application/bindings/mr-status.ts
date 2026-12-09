/**
 * `CODING_MR_STATUS=on`: the task merge requests the agent opened and one
 * status message per merge request in its thread.
 *
 * A confirmed publication that created the merge request records it
 * (`opened`); a later publication, or `reopen_merge_request` that confirmed
 * it open, only reopens a tracked one. While its pipeline watch runs, the
 * watch's reads feed the message (`update`); after that, the status pass
 * reads each open merge request at most once per `MR_STATUS_READ_MS`, at most
 * `MR_STATUS_READS_PER_PASS` per pass. The message is posted once, then
 * edited in place; an edit with the same text is skipped. A merge or a close
 * also gets one message of its own, and ends the record only once the
 * message shows it.
 */
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { parseTaskKey } from '../../contracts/task-key.js';
import { readIntent } from '../../domain/publication/publisher.js';
import {
  mrEndedText,
  mrStatusText,
  type MergeRequestInputs,
} from '../../domain/publication/mr-status.js';
import type { StageLogger } from '../../infrastructure/logger.js';
import {
  clearShownHash,
  dueMergeRequests,
  readMergeRequest,
  recordMergeRequest,
  reopenMergeRequest,
  saveInputs,
  saveShown,
  touchMergeRequest,
  type MergeRequestKey,
  type MergeRequestRow,
} from '../../infrastructure/storage/merge-requests.js';
import {
  isDraftMergeRequest,
  validateGitlabOperation,
} from '../../integrations/gitlab/gitlab-operations.js';
import type { AssignedGitlab } from './task-completion.js';
import type { PublishedMergeRequest } from './ci-watch.js';
import type { MergeRequestDigests } from './mr-digests.js';

/** How often the status pass reads one merge request. */
export const MR_STATUS_READ_MS = 10 * 60 * 1000;
/** The most merge requests one status pass reads. */
export const MR_STATUS_READS_PER_PASS = 5;
/** Due rows per query of the status pass. */
const MR_STATUS_PAGE = 20;

export interface MergeRequestStatusHooks {
  db: Pick<Pool, 'query'>;
  /**
   * Posts `text` as the merge request's status message in its thread, or
   * edits the message at `row.statusTs`. The message's timestamp, or null
   * when the thread refused it.
   */
  show(row: MergeRequestRow, text: string): Promise<string | null>;
  /**
   * Posts `text` in the merge request's thread once per `key`. Throws when
   * the message surely did not reach the adapter: the key stays unused.
   */
  notice(row: MergeRequestRow, key: string, text: string): Promise<void>;
  /** Whether a pipeline watch reads this merge request now, or its thread runs. */
  watched(row: MergeRequestRow): boolean;
  /** Whether the process stops taking work (closing, or fenced for a drain). */
  halted(): boolean;
}

/** What one read of a merge request showed. */
interface StatusRead {
  inputs: Partial<MergeRequestInputs>;
  /** GitLab's `updated_at`, for comment digests. */
  updatedAt: string | null;
}

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const named = (mr: MergeRequestKey) => `mr=${mr.projectId}!${mr.mrIid}`;

export class MergeRequestStatus {
  private readonly now: () => number;

  constructor(
    private readonly options: {
      storageDir: string;
      gitlab: AssignedGitlab;
      log: StageLogger;
      now?: () => number;
      /**
       * `CODING_MR_DIGESTS=on`: after a read of an open merge request with
       * digests on, its discussions when its comments changed.
       */
      digests?: MergeRequestDigests;
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * After a confirmed publication of `slug` by `runId`, before its pending
   * record goes: records its task merge request (idempotent) when the
   * publication `created` it, else reopens a tracked one. False when the
   * publication has none; a failure throws.
   */
  async opened(
    db: MergeRequestStatusHooks['db'],
    workspaceId: string,
    taskKey: string,
    slug: string,
    runId: string,
    created: boolean,
  ): Promise<boolean> {
    const intent = readIntent(this.options.storageDir, workspaceId, slug, { strict: true });
    if (
      intent === null ||
      intent.state !== 'completed' ||
      intent.runId !== runId ||
      intent.mrIid === null ||
      intent.mrUrl === null
    )
      return false;
    await this.record(db, taskKey, {
      intent,
      runId,
      mrIid: intent.mrIid,
      mrUrl: intent.mrUrl,
      created,
    });
    return true;
  }

  /**
   * Records the task merge request a publication created (idempotent), also
   * one whose creation's answer was lost and a recovery verified on GitLab.
   * A publication that only updated the merge request adds no row (one
   * opened while the switch was off stays without one); a tracked row opens
   * again. A failure throws.
   */
  async record(
    db: MergeRequestStatusHooks['db'],
    taskKey: string,
    mr: PublishedMergeRequest,
  ): Promise<void> {
    const { intent } = mr;
    if (!mr.created) {
      await this.reopen(db, { host: intent.host, projectId: intent.projectId, mrIid: mr.mrIid });
      return;
    }
    await recordMergeRequest(db, {
      host: intent.host,
      projectId: intent.projectId,
      mrIid: mr.mrIid,
      taskKey,
      assignmentId: intent.assignment.instanceId,
      canonicalPath: intent.canonicalPath,
      mrUrl: mr.mrUrl,
      sourceBranch: intent.taskBranch,
      targetBranch: intent.targetBranch,
      openedRunId: mr.runId,
    });
  }

  /**
   * A tracked merge request that is open again on GitLab (a publication
   * updated it, or `reopen_merge_request` confirmed it open): its row opens
   * again, so the status pass reads it and shows a later merge or close.
   * Without a row nothing changes; a failure throws.
   */
  async reopen(db: MergeRequestStatusHooks['db'], mr: MergeRequestKey): Promise<void> {
    await reopenMergeRequest(db, mr);
  }

  /**
   * What a read showed (the pipeline watch's, or the status pass's): saves
   * it and shows the message. A merge or a close posts its one message
   * first; a failure there throws, and nothing is saved. The record ends
   * only once the status message shows the end: until then it stays open,
   * and the status pass reads it again. False when the merge request has no
   * row (one opened before the switch).
   */
  async update(
    mr: MergeRequestKey,
    inputs: Partial<MergeRequestInputs>,
    hooks: MergeRequestStatusHooks,
  ): Promise<boolean> {
    const before = await readMergeRequest(hooks.db, mr);
    if (before === null) return false;
    const { status: state, ...rest } = inputs;
    if ((state !== 'merged' && state !== 'closed') || before.status !== 'open') {
      const saved = await saveInputs(hooks.db, mr, inputs);
      if (saved !== null) await this.show(saved, hooks);
      return true;
    }
    await hooks.notice(
      before,
      `mr-status:${mr.host}:${mr.projectId}:${mr.mrIid}:${state}`,
      mrEndedText(before, state),
    );
    const saved = await saveInputs(hooks.db, mr, rest);
    if (saved !== null && (await this.show({ ...saved, status: state }, hooks)))
      await saveInputs(hooks.db, mr, { status: state });
    return true;
  }

  /**
   * Posts or edits the status message unless it already shows this text.
   * False when the message may not show it (the next update tries again);
   * a thread that refused the message counts as shown. Never throws.
   */
  private async show(row: MergeRequestRow, hooks: MergeRequestStatusHooks): Promise<boolean> {
    const text = mrStatusText(row, row);
    const hash = sha256(text);
    if (hash === row.statusSha256) return true;
    try {
      // The saved hash goes before the edit and the new one comes after it:
      // a restart in between never skips an edit the message still needs.
      if (row.statusSha256 !== null) await clearShownHash(hooks.db, row);
      const ts = await hooks.show(row, text);
      if (ts !== null) await saveShown(hooks.db, row, ts, hash);
      return true;
    } catch (error) {
      this.options.log.warn(`mr status message unconfirmed ${named(row)} reason=${message(error)}`);
      return false;
    }
  }

  /**
   * One status pass over open merge requests without a watch, the longest
   * unread first. A merge request a watch or a run reads is passed over
   * without taking a read: only reads count toward the bound. Never throws.
   */
  async pass(hooks: MergeRequestStatusHooks): Promise<void> {
    const before = new Date(this.now() - MR_STATUS_READ_MS);
    let reads = 0;
    // Rows passed over stay due, so the next page starts after them; a row
    // read is marked read and leaves the due rows.
    let kept = 0;
    while (reads < MR_STATUS_READS_PER_PASS) {
      if (hooks.halted()) return;
      let rows: MergeRequestRow[];
      try {
        rows = await dueMergeRequests(hooks.db, before, MR_STATUS_PAGE, kept);
      } catch (error) {
        this.options.log.warn(`mr status pass skipped reason=${message(error)}`);
        return;
      }
      for (const row of rows) {
        if (reads >= MR_STATUS_READS_PER_PASS || hooks.halted()) return;
        if (hooks.watched(row)) {
          kept++;
          continue;
        }
        try {
          // Marked read before the read: a merge request that keeps failing
          // waits its turn and never takes the pass from the others.
          await touchMergeRequest(hooks.db, row);
        } catch (error) {
          kept++;
          this.options.log.warn(`mr status kept ${named(row)} reason=${message(error)}`);
          continue;
        }
        reads++;
        let read: StatusRead;
        try {
          read = await this.read(row);
          await this.update(row, read.inputs, hooks);
        } catch (error) {
          this.options.log.warn(`mr status kept ${named(row)} reason=${message(error)}`);
          continue;
        }
        const digests = this.options.digests;
        if (digests && read.inputs.status === 'open' && row.digest != null)
          await digests
            .observe(hooks.db, row, {
              notes: read.inputs.userNotesCount ?? null,
              updatedAt: read.updatedAt,
            })
            .catch((error: unknown) =>
              this.options.log.warn(`mr digest unread ${named(row)} reason=${message(error)}`),
            );
      }
      if (rows.length < MR_STATUS_PAGE) return;
    }
  }

  /**
   * One `get_merge_request` through the assignment the publication used:
   * what the status message shows, and GitLab's `updated_at` (for digests).
   */
  private async read(row: MergeRequestRow): Promise<StatusRead> {
    const thread = parseTaskKey(row.taskKey);
    if (!thread) throw new Error('the row names no thread');
    const result = await this.options.gitlab(
      { teamId: thread.teamId, channelId: thread.channelId, instanceId: row.assignmentId },
      row.host,
      validateGitlabOperation('get_merge_request', {
        project: String(row.projectId),
        merge_request_iid: row.mrIid,
      }),
    );
    if (!result.ok)
      throw new Error(
        `the merge request could not be read: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`,
      );
    const data = (result.data ?? {}) as Record<string, unknown>;
    if (data.iid !== row.mrIid || data.project_id !== row.projectId)
      throw new Error('GitLab answered another merge request');
    const pipeline = data.head_pipeline as { status?: unknown } | null | undefined;
    return {
      inputs: {
        status: data.state === 'merged' ? 'merged' : data.state === 'closed' ? 'closed' : 'open',
        draft: isDraftMergeRequest(data),
        pipelineStatus: typeof pipeline?.status === 'string' ? pipeline.status : null,
        ...(Number.isSafeInteger(data.user_notes_count)
          ? { userNotesCount: data.user_notes_count as number }
          : {}),
      },
      updatedAt: typeof data.updated_at === 'string' ? data.updated_at : null,
    };
  }
}
