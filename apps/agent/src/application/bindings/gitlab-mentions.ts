/**
 * `CODING_MR_MENTIONS=on`: the mention pass. After the status pass, at most
 * once a minute, it reads the pending To-Dos (`mentioned`, `directly_addressed`)
 * of the user behind each GitLab assignment of an open task merge request:
 * the channel token's own user. Each To-Do is answered at most once:
 *
 * - a comment by the token's own user is ignored;
 * - a merge request without an open task record gets the fixed scope refusal;
 * - an author below the Developer role gets the fixed access refusal;
 * - otherwise a run is admitted in the merge request's thread, as its
 *   original requester, with the comment as its run-scoped approval. A busy
 *   thread leaves the To-Do pending for a later pass; a refused admission
 *   gets the fixed authority refusal.
 *
 * The outcome is recorded before a refusal is sent and before the To-Do is
 * marked done, so a restart neither answers twice nor loses a To-Do.
 */
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { parseTaskKey } from '../../contracts/task-key.js';
import {
  MENTION_MIN_ACCESS,
  mentionPrompt,
  noteIdFromTodoUrl,
  type GitlabMention,
} from '../../domain/publication/mentions.js';
import type { StageLogger } from '../../infrastructure/logger.js';
import { readPlanConfirmation } from '../../domain/sandbox/plan.js';
import { workspacePaths } from '../../infrastructure/storage/workspace-paths.js';
import {
  recordMention,
  recordedMentions,
  type MentionOutcome,
} from '../../infrastructure/storage/gitlab-mentions.js';
import {
  readMergeRequest,
  type MergeRequestRow,
} from '../../infrastructure/storage/merge-requests.js';
import {
  MENTION_TODO_ACTIONS,
  validateGitlabOperation,
  type MentionRefusal,
} from '../../integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import type { AssignedGitlab } from './task-completion.js';

/** The pass reads the To-Dos at most this often. */
export const MENTION_PASS_MS = 60 * 1000;
/** To-Dos read per action and assignment in one pass. */
const TODO_PAGE = 50;
/** Discussions read per page, and the most pages searched for a comment. */
const DISCUSSION_PAGE = 100;
const DISCUSSION_PAGES = 10;

/** What the admission of a mention run decided. */
export type MentionAdmission =
  | { outcome: 'started'; runId: string }
  | { outcome: 'busy'; reason: string }
  /**
   * `authority`: the thread's requester may not start it (`refused_authority`,
   * the authority refusal); any other refusal, for example an unconfirmed
   * publication in the thread, is `failed` with the unavailable refusal.
   */
  | { outcome: 'refused'; reason: string; authority: boolean };

export interface GitlabMentionHooks {
  db: Pick<Pool, 'query'>;
  /** Admits the run for `mention` in `row`'s thread with `prompt`. */
  admit(row: MergeRequestRow, mention: GitlabMention, prompt: string): Promise<MentionAdmission>;
  /** The status message's line for the merge request (a status edit). */
  status(row: MergeRequestRow, text: string): Promise<void>;
  /** Whether the process stops taking work (closing, or fenced for a drain). */
  halted(): boolean;
}

interface Todo {
  id: number;
  projectId: number;
  mrIid: number;
  noteId: number | null;
  url: string;
}

interface Note {
  id: number;
  body: string;
  system: boolean;
  author: { id: number; username: string };
  position?: { new_path?: string; new_line?: number; old_path?: string; old_line?: number };
}

interface Assignment {
  host: string;
  teamId: string;
  channelId: string;
  instanceId: string;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function ok(result: GitlabNormalizedResult, what: string): unknown {
  if (!result.ok)
    throw new Error(
      `${what}: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}`,
    );
  return result.data;
}

export class GitlabMentions {
  private readonly now: () => number;
  private lastPassMs = -Infinity;
  /** The token's own user per instance (`GET /user`), read once. */
  private readonly ownUser = new Map<string, number>();

  constructor(
    private readonly options: {
      storageDir: string;
      gitlab: AssignedGitlab;
      log: StageLogger;
      now?: () => number;
    },
  ) {
    this.now = options.now ?? Date.now;
  }

  /** One pass, at most once per `MENTION_PASS_MS`. Never throws. */
  async pass(hooks: GitlabMentionHooks): Promise<void> {
    if (this.now() - this.lastPassMs < MENTION_PASS_MS) return;
    this.lastPassMs = this.now();
    let assignments: Assignment[];
    try {
      assignments = await this.assignments(hooks.db);
    } catch (error) {
      this.options.log.warn(`gitlab mention pass skipped reason=${message(error)}`);
      return;
    }
    for (const assignment of assignments) {
      if (hooks.halted()) return;
      try {
        await this.passAssignment(assignment, hooks);
      } catch (error) {
        this.options.log.warn(
          `gitlab mention pass kept instance=${assignment.instanceId} reason=${message(error)}`,
        );
      }
    }
  }

  /** One channel per GitLab instance and host with an open task merge request. */
  private async assignments(db: GitlabMentionHooks['db']): Promise<Assignment[]> {
    const found = await db.query<{ host: string; assignment_id: string; task_key: string }>(
      `SELECT DISTINCT ON (host, assignment_id) host, assignment_id, task_key
         FROM native_agents.merge_requests WHERE status='open'
        ORDER BY host, assignment_id, updated_at DESC`,
    );
    return found.rows.flatMap((row) => {
      const thread = parseTaskKey(row.task_key);
      return thread
        ? [
            {
              host: row.host,
              teamId: thread.teamId,
              channelId: thread.channelId,
              instanceId: row.assignment_id,
            },
          ]
        : [];
    });
  }

  private call(assignment: Assignment, operation: string, args: Record<string, unknown>) {
    return this.options.gitlab(
      {
        teamId: assignment.teamId,
        channelId: assignment.channelId,
        instanceId: assignment.instanceId,
      },
      assignment.host,
      validateGitlabOperation(operation, args),
    );
  }

  private async passAssignment(assignment: Assignment, hooks: GitlabMentionHooks) {
    const todos = new Map<number, Todo>();
    for (const action of MENTION_TODO_ACTIONS) {
      const data = ok(
        await this.call(assignment, 'list_todos', { action, per_page: TODO_PAGE }),
        'the To-Dos could not be read',
      );
      for (const entry of Array.isArray(data) ? data : []) {
        const todo = entry as {
          id?: unknown;
          target_type?: unknown;
          target_url?: unknown;
          project?: { id?: unknown };
          target?: { iid?: unknown; project_id?: unknown };
        };
        const projectId = todo.target?.project_id ?? todo.project?.id;
        if (
          !positive(todo.id) ||
          todo.target_type !== 'MergeRequest' ||
          !positive(projectId) ||
          !positive(todo.target?.iid)
        )
          continue;
        todos.set(todo.id, {
          id: todo.id,
          projectId,
          mrIid: todo.target.iid,
          noteId: noteIdFromTodoUrl(todo.target_url),
          url: typeof todo.target_url === 'string' ? todo.target_url : '',
        });
      }
    }
    if (!todos.size) return;
    const recorded = await recordedMentions(hooks.db, assignment.host, [...todos.keys()]);
    for (const todo of todos.values()) {
      if (hooks.halted()) return;
      // Recorded: only marking it done is left (a restart, or a failed mark).
      if (recorded.has(todo.id)) {
        await this.done(assignment, todo);
        continue;
      }
      try {
        await this.answer(assignment, todo, hooks);
      } catch (error) {
        this.options.log.warn(
          `gitlab mention kept todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} reason=${message(error)}`,
        );
      }
    }
  }

  private async answer(assignment: Assignment, todo: Todo, hooks: GitlabMentionHooks) {
    const record = (outcome: MentionOutcome, noteId = todo.noteId, runId: string | null = null) =>
      recordMention(hooks.db, {
        host: assignment.host,
        todoId: todo.id,
        noteId,
        projectId: todo.projectId,
        mrIid: todo.mrIid,
        outcome,
        runId,
      });
    // A To-Do of a description or another target has no discussion to reply in.
    if (todo.noteId === null) {
      if (await record('failed')) await this.done(assignment, todo);
      return;
    }
    const found = await this.discussion(assignment, todo.projectId, todo.mrIid, todo.noteId);
    if (found === null) {
      if (await record('failed')) await this.done(assignment, todo);
      return;
    }
    const { discussionId, notes, note } = found;
    if (note.author.id === (await this.own(assignment))) {
      if (await record('ignored_own')) await this.done(assignment, todo);
      return;
    }
    const refuse = async (outcome: MentionOutcome, refusal: MentionRefusal) => {
      // Recorded first: a restart after it marks the To-Do done and replies no more.
      if (!(await record(outcome))) return;
      await this.reply(assignment, todo, discussionId, refusal);
      await this.done(assignment, todo);
      this.options.log.info(
        `gitlab mention refused todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} outcome=${outcome}`,
      );
    };
    const row = await readMergeRequest(hooks.db, {
      host: assignment.host,
      projectId: todo.projectId,
      mrIid: todo.mrIid,
    });
    if (row === null || row.status !== 'open') return refuse('refused_scope', 'scope');
    if ((await this.access(assignment, todo.projectId, note.author.id)) < MENTION_MIN_ACCESS)
      return refuse('refused_access', 'access');
    const mention: GitlabMention = {
      host: assignment.host,
      projectId: todo.projectId,
      mrIid: todo.mrIid,
      noteId: note.id,
      discussionId,
      userId: note.author.id,
      username: note.author.username,
      assignmentId: row.assignmentId,
    };
    const mr = ok(
      await this.call(assignment, 'get_merge_request', {
        project: String(todo.projectId),
        merge_request_iid: todo.mrIid,
      }),
      'the merge request could not be read',
    ) as { title?: unknown; description?: unknown };
    const plan = readPlanConfirmation(
      workspacePaths(this.options.storageDir, digest(row.taskKey)),
    )?.plan;
    const prompt = mentionPrompt({
      mention,
      mrUrl: row.mrUrl,
      title: typeof mr.title === 'string' ? mr.title : '',
      description: typeof mr.description === 'string' ? mr.description : '',
      notes: notes
        .filter((entry) => !entry.system)
        .map((entry) => ({
          id: entry.id,
          author: entry.author.username,
          body: entry.body,
          ...(entry.position?.new_path || entry.position?.old_path
            ? { path: (entry.position.new_path ?? entry.position.old_path)! }
            : {}),
          ...(positive(entry.position?.new_line ?? entry.position?.old_line)
            ? { line: (entry.position?.new_line ?? entry.position?.old_line)! }
            : {}),
        })),
      plan: plan ? JSON.stringify(plan) : null,
    });
    const admitted = await hooks.admit(row, mention, prompt);
    if (admitted.outcome === 'busy') {
      this.options.log.info(
        `gitlab mention waits todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} reason=${admitted.reason}`,
      );
      return;
    }
    if (admitted.outcome === 'refused') {
      this.options.log.warn(
        `gitlab mention admission refused todo=${todo.id} reason=${admitted.reason}`,
      );
      return admitted.authority
        ? refuse('refused_authority', 'authority')
        : refuse('failed', 'unavailable');
    }
    await record('admitted', note.id, admitted.runId);
    await this.done(assignment, todo);
    this.options.log.info(
      `gitlab mention admitted todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} run_id=${admitted.runId}`,
    );
    await hooks
      .status(row, `A GitLab comment by @${mention.username} asked for a change; working on it.`)
      .catch((error: unknown) =>
        this.options.log.warn(`gitlab mention status kept reason=${message(error)}`),
      );
  }

  /**
   * A mention run's answer, as the one reply in the comment's discussion,
   * through the assignment of the merge request's publication. The reply's
   * note ID; throws when GitLab did not confirm it (it is never sent again).
   */
  async replyToRun(taskKey: string, mention: GitlabMention, body: string): Promise<number> {
    const thread = parseTaskKey(taskKey);
    if (!thread) throw new Error('the run names no thread');
    const data = ok(
      await this.call(
        {
          host: mention.host,
          teamId: thread.teamId,
          channelId: thread.channelId,
          instanceId: mention.assignmentId,
        },
        'reply_to_merge_request_discussion',
        {
          project: mention.projectId,
          merge_request_iid: mention.mrIid,
          discussion_id: mention.discussionId,
          body,
        },
      ),
      'the reply was not sent',
    ) as { id?: unknown };
    if (!positive(data.id)) throw new Error('GitLab answered no ID for the reply');
    return data.id;
  }

  /** The comment's discussion and the comment, or null when it isn't on the merge request. */
  private async discussion(
    assignment: Assignment,
    projectId: number,
    mrIid: number,
    noteId: number,
  ): Promise<{ discussionId: string; notes: Note[]; note: Note } | null> {
    for (let page = 1; page <= DISCUSSION_PAGES; page++) {
      const data = ok(
        await this.call(assignment, 'get_merge_request_discussions', {
          project: String(projectId),
          merge_request_iid: mrIid,
          page,
          per_page: DISCUSSION_PAGE,
        }),
        'the discussions could not be read',
      );
      const discussions = Array.isArray(data) ? (data as unknown[]) : [];
      for (const entry of discussions) {
        const discussion = entry as { id?: unknown; notes?: unknown };
        const notes = (Array.isArray(discussion.notes) ? discussion.notes : []).filter(
          (n): n is Note => {
            const note = n as Partial<Note> | null;
            return (
              positive(note?.id) &&
              typeof note.body === 'string' &&
              positive(note.author?.id) &&
              typeof note.author.username === 'string'
            );
          },
        );
        const note = notes.find((n) => n.id === noteId);
        if (note && typeof discussion.id === 'string')
          return { discussionId: discussion.id, notes, note };
      }
      if (discussions.length < DISCUSSION_PAGE) return null;
    }
    return null;
  }

  private async own(assignment: Assignment): Promise<number> {
    const key = `${assignment.host}:${assignment.instanceId}`;
    const known = this.ownUser.get(key);
    if (known !== undefined) return known;
    const data = ok(
      await this.call(assignment, 'get_current_user', {}),
      "the token's user could not be read",
    ) as { id?: unknown };
    if (!positive(data.id)) throw new Error("GitLab answered no ID for the token's user");
    this.ownUser.set(key, data.id);
    return data.id;
  }

  /** The author's access level in the project (inherited too); 0 when not a member. */
  private async access(assignment: Assignment, projectId: number, userId: number) {
    const result = await this.call(assignment, 'get_project_member', {
      project: projectId,
      user_id: userId,
    });
    if (!result.ok && result.errorCategory === 'not_found') return 0;
    const data = ok(result, 'the membership could not be read') as {
      access_level?: unknown;
      state?: unknown;
    };
    return typeof data.access_level === 'number' && data.state !== 'blocked'
      ? data.access_level
      : 0;
  }

  private async reply(
    assignment: Assignment,
    todo: Todo,
    discussionId: string,
    refusal: MentionRefusal,
  ) {
    try {
      ok(
        await this.call(assignment, 'reply_to_merge_request_discussion', {
          project: todo.projectId,
          merge_request_iid: todo.mrIid,
          discussion_id: discussionId,
          refusal,
        }),
        'the reply was not sent',
      );
    } catch (error) {
      // Never sent again: the outcome is recorded.
      this.options.log.warn(
        `gitlab mention reply unconfirmed todo=${todo.id} reason=${message(error)}`,
      );
    }
  }

  private async done(assignment: Assignment, todo: Todo) {
    try {
      ok(
        await this.call(assignment, 'mark_todo_done', { todo_id: todo.id }),
        'the To-Do was not marked done',
      );
    } catch (error) {
      this.options.log.warn(`gitlab mention todo kept todo=${todo.id} reason=${message(error)}`);
    }
  }
}
