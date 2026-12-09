/**
 * `CODING_MR_DIGESTS=on`: comment digests of a task merge request, opted in
 * from its thread (`@<bot> watch !<iid>`, `@<bot> stop watching [!<iid>]`).
 *
 * The status pass reads a merge request with digests on as before, at most
 * once per `MR_STATUS_READ_MS`, and a pipeline watch reads its own on each
 * pass; only when the comment count or `updated_at` changed are the
 * discussions read too (`observe`). After the status
 * pass, the digest pass sends each due digest as one message in the thread
 * (a thread notice, once per digest) and ends the digests of a merge request
 * that was merged or closed, that had no digest for `DIGEST_TTL_MS`, or whose
 * channel lost its GitLab assignment, with one fixed note. While the
 * assigned instance is only not ready, the digest waits. The pass
 * reads nothing from GitLab and calls no model.
 */
import type { Pool } from 'pg';
import { parseTaskKey } from '../../contracts/task-key.js';
import { mentionsUser } from '../../domain/publication/mentions.js';
import {
  commentsChanged,
  digestDue,
  digestEnd,
  digestEndedText,
  digestSent,
  digestState,
  digestText,
  observe,
  optedIn,
  type Discussion,
  type DiscussionNote,
  type MrDigestState,
} from '../../domain/publication/mr-digest.js';
import type { StageLogger } from '../../infrastructure/logger.js';
import { mentionNoteIds } from '../../infrastructure/storage/gitlab-mentions.js';
import {
  digestMergeRequests,
  readMergeRequest,
  saveDigest,
  type MergeRequestKey,
  type MergeRequestRow,
} from '../../infrastructure/storage/merge-requests.js';
import { validateGitlabOperation } from '../../integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { DISCUSSION_PAGE, DISCUSSION_PAGES, readDiscussionPage } from './gitlab-mentions.js';
import type { MergeRequestStatusHooks } from './mr-status.js';
import type { AssignedGitlab } from './task-completion.js';

/** Rows with digests on that one digest pass settles. */
const DIGEST_ROWS_PER_PASS = 50;

/** A channel's GitLab assignment: `unready` is still assigned, `lost` is not. */
export type GitlabAssignmentState = 'ready' | 'unready' | 'lost';

export interface MergeRequestDigestHooks extends Pick<
  MergeRequestStatusHooks,
  'db' | 'notice' | 'halted'
> {
  /** The GitLab assignment that opened the row's merge request, in its channel now. */
  assignment(row: MergeRequestRow): Promise<GitlabAssignmentState>;
}

type Db = Pick<Pool, 'query'>;

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);
const named = (mr: MergeRequestKey) => `mr=${mr.projectId}!${mr.mrIid}`;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const digestKey = (mr: MergeRequestKey, state: MrDigestState, part: string) =>
  `mr-digest:${mr.host}:${mr.projectId}:${mr.mrIid}:${state.optedInAt}:${part}`;

function ok(result: GitlabNormalizedResult, what: string): unknown {
  if (!result.ok)
    throw new Error(
      `${what}: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`,
    );
  return result.data;
}

/** A discussion of GitLab's answer with its well-formed notes, or null. */
function discussionOf(value: unknown): Discussion | null {
  const discussion = value as { id?: unknown; notes?: unknown } | null;
  if (typeof discussion?.id !== 'string') return null;
  const notes = (Array.isArray(discussion.notes) ? discussion.notes : []).flatMap(
    (entry): DiscussionNote[] => {
      const note = entry as Partial<DiscussionNote> | null;
      return positive(note?.id) &&
        typeof note.body === 'string' &&
        positive(note.author?.id) &&
        typeof note.author.username === 'string'
        ? [{ ...note, system: note.system === true } as DiscussionNote]
        : [];
    },
  );
  return { id: discussion.id, notes };
}

export class MergeRequestDigests {
  private readonly now: () => number;
  /** The token's own user per instance (`GET /user`), read once. */
  private readonly ownUser = new Map<string, { id: number; username: string }>();
  /** The last row the digest pass took; the next pass starts after it. */
  private passed: MergeRequestKey | null = null;

  constructor(
    private readonly options: {
      gitlab: AssignedGitlab;
      /** `CODING_MR_MENTIONS=on`: comments that mention the bot are answered there. */
      mentions: boolean;
      log: StageLogger;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Replaces the state through `next` (undefined: no change), tried again on
   * the current row when another write changed it first. A stored state
   * this image can't read is passed as null.
   */
  private async change(
    db: Db,
    row: MergeRequestRow,
    next: (state: MrDigestState | null) => MrDigestState | null | undefined,
  ): Promise<void> {
    let raw = row.digest ?? null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const value = next(digestState(raw));
      if (value === undefined || (value === null && raw === null)) return;
      if (await saveDigest(db, row, raw, value)) return;
      raw = (await readMergeRequest(db, row))?.digest ?? null;
    }
    throw new Error('the digest state changed meanwhile');
  }

  /** The opt-in: digests on, or on again (the TTL counts from now). */
  async watch(db: Db, rows: MergeRequestRow[]): Promise<void> {
    const now = this.now();
    for (const row of rows) {
      await this.change(db, row, (state) =>
        state ? { ...state, since: new Date(now).toISOString() } : optedIn(now),
      );
      this.options.log.info(`mr digest on ${named(row)}`);
    }
  }

  /** `stop watching`: digests off, without a note (the reply confirms it). */
  async stop(db: Db, rows: MergeRequestRow[]): Promise<void> {
    for (const row of rows) {
      await this.change(db, row, () => null);
      this.options.log.info(`mr digest off ${named(row)} reason=stopped`);
    }
  }

  /**
   * After the status pass or the pipeline watch read an open merge request
   * with digests on: when
   * its comment count or `updated_at` changed since the last read of its
   * discussions, reads them and saves what is new. A single discussion past
   * the runtime's answer bound is left out. Throws when the others can't be
   * read whole; the cursor stays, so the next read tries again.
   */
  async observe(
    db: Db,
    row: MergeRequestRow,
    mr: { notes: number | null; updatedAt: string | null },
  ): Promise<void> {
    const state = digestState(row.digest);
    if (state === null || !commentsChanged(state, mr)) return;
    const thread = parseTaskKey(row.taskKey);
    if (!thread) throw new Error('the row names no thread');
    const call = (operation: string, args: Record<string, unknown>) =>
      this.options.gitlab(
        { teamId: thread.teamId, channelId: thread.channelId, instanceId: row.assignmentId },
        row.host,
        validateGitlabOperation(operation, args),
      );
    const own = await this.own(row, call);
    const discussions: Discussion[] = [];
    let tooLarge = 0;
    for (let page = 0; ; page++) {
      if (page >= DISCUSSION_PAGES)
        throw new Error(`more than ${DISCUSSION_PAGES} discussion pages`);
      const read = await readDiscussionPage(
        (args) => call('get_merge_request_discussions', args),
        row.projectId,
        row.mrIid,
        page * DISCUSSION_PAGE,
        true,
      );
      tooLarge += read.skipped;
      let cut = read.cut;
      for (const entry of read.discussions) {
        if ((entry as { notes_truncated?: unknown } | null)?.notes_truncated === true) cut = true;
        const discussion = discussionOf(entry);
        if (discussion) discussions.push(discussion);
      }
      if (cut) throw new Error('the discussions were cut off');
      if (read.end) break;
    }
    if (tooLarge > 0)
      this.options.log.warn(`mr digest discussions too large ${named(row)} skipped=${tooLarge}`);
    const handled = this.options.mentions ? await mentionNoteIds(db, row) : new Set<number>();
    const now = this.now();
    await this.change(db, row, (current) =>
      current
        ? observe(current, discussions, {
            now,
            ownUserId: own.id,
            mr,
            partial: tooLarge > 0,
            mention: (note) =>
              this.options.mentions &&
              (handled.has(note.id) || mentionsUser(note.body, own.username)),
          })
        : undefined,
    );
  }

  /**
   * One pass over the next rows with digests on, in key order after the last
   * pass's and from the start again after the last row, so every row gets its
   * turn: due digests and ends. Never throws.
   */
  async pass(hooks: MergeRequestDigestHooks): Promise<void> {
    let rows: MergeRequestRow[];
    try {
      rows = await digestMergeRequests(hooks.db, DIGEST_ROWS_PER_PASS, this.passed);
    } catch (error) {
      this.options.log.warn(`mr digest pass skipped reason=${message(error)}`);
      return;
    }
    for (const row of rows) {
      if (hooks.halted()) return;
      this.passed = row;
      try {
        await this.settle(row, hooks);
      } catch (error) {
        this.options.log.warn(`mr digest kept ${named(row)} reason=${message(error)}`);
      }
    }
    if (rows.length < DIGEST_ROWS_PER_PASS) this.passed = null;
  }

  private async settle(row: MergeRequestRow, hooks: MergeRequestDigestHooks): Promise<void> {
    const state = digestState(row.digest);
    if (state === null) {
      // Written by an image this one can't read: off, rather than kept forever.
      await this.change(hooks.db, row, () => null);
      return;
    }
    const now = this.now();
    let end: Parameters<typeof digestEndedText>[1] | null = digestEnd(state, row, now);
    if (end === null) {
      const assignment = await hooks.assignment(row);
      // Not ready (an outage, say): the state and its comments wait.
      if (assignment === 'unready') return;
      if (assignment === 'lost') end = 'unassigned';
    }
    // Each message is a thread notice, once per key: a send that surely did
    // not reach the adapter throws, and the next pass sends it again.
    if (end !== null) {
      await hooks.notice(
        row,
        digestKey(row, state, `${state.since}:end`),
        digestEndedText(row, end),
      );
      // Renewed while the note went: the watch goes on, and its later end has its own note.
      await this.change(hooks.db, row, (current) =>
        current?.optedInAt === state.optedInAt && current.since === state.since ? null : undefined,
      );
      this.options.log.info(`mr digest off ${named(row)} reason=${end}`);
      return;
    }
    if (!digestDue(state, now)) return;
    const sent = state.pending;
    await hooks.notice(
      row,
      digestKey(row, state, String(state.sequence)),
      digestText(row, sent, state.more),
    );
    await this.change(hooks.db, row, (current) =>
      current?.optedInAt === state.optedInAt && current.sequence === state.sequence
        ? digestSent(current, sent, now)
        : undefined,
    );
    this.options.log.info(`mr digest sent ${named(row)} comments=${sent.length + state.more}`);
  }

  private async own(
    row: MergeRequestRow,
    call: (operation: string, args: Record<string, unknown>) => Promise<GitlabNormalizedResult>,
  ): Promise<{ id: number; username: string }> {
    const key = `${row.host}:${row.assignmentId}`;
    const known = this.ownUser.get(key);
    if (known !== undefined) return known;
    const data = ok(await call('get_current_user', {}), "the token's user could not be read") as {
      id?: unknown;
      username?: unknown;
    };
    if (!positive(data.id) || typeof data.username !== 'string' || !data.username)
      throw new Error("GitLab answered no ID or username for the token's user");
    const user = { id: data.id, username: data.username };
    this.ownUser.set(key, user);
    return user;
  }
}
