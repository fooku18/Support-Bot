/**
 * `CODING_MR_MENTIONS=on`: the mention pass. After the status pass, at most
 * once a minute, it reads the pending To-Dos (`mentioned`, `directly_addressed`)
 * of the user behind each GitLab assignment of an open task merge request or
 * a queued mention: the channel token's own user. Each To-Do is answered at
 * most once:
 *
 * - a comment by the token's own user is ignored;
 * - a comment that does not mention the token's user itself (`@<user>` as a
 *   whole reference, in Markdown prose) is passed over without a reply: a
 *   group's mention gives the token's user a `mentioned` To-Do too, and asks
 *   the group, not the bot (a queued one, edited since, is recorded `done`);
 * - a merge request without an open task record of this assignment, or one
 *   GitLab no longer answers as `opened`, gets the fixed scope refusal
 *   (another bot user's task merge request is out of scope; one of another
 *   assignment with the same token user is left to that assignment's pass);
 * - an author below the Developer role, or without an active membership of
 *   their own, gets the fixed access refusal;
 * - an author below the Developer role on another project the thread's
 *   workspace holds (a checkout or a git dependency; the run's sandbox holds
 *   every repository of the thread) gets the fixed workspace access refusal;
 *   a workspace whose records can't be read, or name another GitLab host,
 *   gets the fixed unavailable refusal;
 * - otherwise the mention is queued, then a run is admitted in the merge
 *   request's thread, as its original requester, with the comment as its
 *   run-scoped approval. A busy thread keeps it queued: later passes admit it
 *   from the table, also once GitLab no longer lists its To-Do (a push of
 *   the token's user resolves its pending To-Dos on that merge request). A
 *   refused admission gets the fixed authority or unavailable refusal.
 *
 * The outcome is recorded before a refusal is sent and before the To-Do is
 * marked done, so a restart neither answers twice nor loses a To-Do. A
 * comment the discussions don't show conclusively (cut off, or past the
 * pages searched) records nothing: the To-Do stays pending.
 */
import type { Pool } from 'pg';
import { parseTaskKey } from '../../contracts/task-key.js';
import {
  firstProjectWithoutAccess,
  MENTION_MIN_ACCESS,
  mentionAccessLevel,
  mentionPrompt,
  mentionsUser,
  noteIdFromTodoUrl,
  type GitlabMention,
  type MentionPromptNote,
} from '../../domain/publication/mentions.js';
import type { StageLogger } from '../../infrastructure/logger.js';
import { readPlanConfirmation } from '../../domain/sandbox/plan.js';
import { CheckoutError } from '../../domain/publication/checkouts.js';
import { GitlabNotSentError, workspaceProjects } from '../../domain/publication/publish-project.js';
import { workspacePaths } from '../../domain/sandbox/workspace-paths.js';
import {
  closeQueuedMention,
  MENTION_REPLY_ATTEMPTS,
  queuedMentions,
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
import {
  GitlabAnswerTooLarge,
  type GitlabNormalizedResult,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import { AuthorityDenied, CoordinatorError } from '../errors.js';
import { AnswerNotSent } from '../agent-delivery.js';
import { recordAction } from '../../infrastructure/storage/agent-storage.js';
import type { AssignedGitlab } from './task-completion.js';
import { BUDGET_REFUSALS } from '../budget-check.js';
import { digest } from '../agent-support.js';
import { message, ok, ownUser, positive, type GitlabUser } from './support.js';

/** The pass reads the To-Dos at most this often. */
export const MENTION_PASS_MS = 60 * 1000;
/**
 * To-Dos read per action and assignment in one pass. A To-Do carries its
 * merge request's description, so a page stays small; an answer past the
 * runtime's size bound is read once more with `TODO_PAGE_SMALL`.
 */
const TODO_PAGE = 20;
const TODO_PAGE_SMALL = 5;
/**
 * Discussions read per page, then the smaller pages a page past the
 * runtime's answer bound (whole notes, unlike the model's read) is read again
 * with; each size divides the one before. One discussion past the bound
 * keeps the comment pending.
 */
const DISCUSSION_PAGE_SIZES = [20, 5, 1] as const;
export const DISCUSSION_PAGE = DISCUSSION_PAGE_SIZES[0];
/** The most pages of `DISCUSSION_PAGE` searched for a comment. */
export const DISCUSSION_PAGES = 50;

/** What the admission of a mention run decided. */
export type MentionAdmission =
  /**
   * `present` starts presenting the run's answer (its GitLab reply and
   * terminal status line): the pass calls it once it recorded the admission
   * and wrote the initial status line, so the answer's edit comes last.
   */
  | { outcome: 'started'; runId: string; present(): void }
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
  /**
   * Presents again the mention runs whose GitLab reply never reached GitLab
   * (`unsentMentionRuns`), also one whose reply claim was never taken.
   * Never throws.
   */
  resend(): Promise<void>;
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

/** A discussion note as the mention prompt shows it. */
const promptNote = (entry: Note): MentionPromptNote => ({
  id: entry.id,
  author: entry.author.username,
  body: entry.body,
  ...(entry.position?.new_path || entry.position?.old_path
    ? { path: (entry.position.new_path ?? entry.position.old_path)! }
    : {}),
  ...(positive(entry.position?.new_line ?? entry.position?.old_line)
    ? { line: (entry.position?.new_line ?? entry.position?.old_line)! }
    : {}),
});

/**
 * A mention run refused before its first step (`MentionUnavailable`): the
 * durable marker of its fixed reply, whatever its model says.
 */
const MENTION_REFUSAL_MARKERS = {
  access: 'gitlab-mention-access',
  workspace_access: 'gitlab-mention-workspace-access',
  unavailable: 'gitlab-mention-unavailable',
} as const satisfies Partial<Record<MentionRefusal, string>>;
export type MentionRunRefusal = keyof typeof MENTION_REFUSAL_MARKERS;
/**
 * The refusal a run that recorded several markers (a resumed run) replies
 * with: the commented project's access refusal first, then the workspace
 * access refusal, then `unavailable`.
 */
const MENTION_REFUSAL_PRIORITY: readonly MentionRunRefusal[] = [
  'access',
  'workspace_access',
  'unavailable',
];

/**
 * The fixed refusals of mention runs refused before their first step.
 * `record` writes the run's durable marker, `attempts` times at most, and
 * never throws: while no write succeeded, the refusal stays in memory, so a
 * failed write never lets the run's model text through. `read` (in the
 * reply's preparation, before its claim) first writes a marker that stayed
 * in memory, and throws when that write fails (the reply is not sent; a
 * later pass tries again, its last attempt the fixed refusal), then returns
 * the run's refusal by `MENTION_REFUSAL_PRIORITY`, or null.
 */
export function mentionRefusalMarkers(options: {
  pool: Pick<Pool, 'query'>;
  log: StageLogger;
  attempts?: number;
  delayMs?: number;
}) {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 250;
  const unrecorded = new Map<string, Set<MentionRunRefusal>>();
  const write = (runId: string, actor: string, refusal: MentionRunRefusal) =>
    recordAction(options.pool, runId, MENTION_REFUSAL_MARKERS[refusal], actor);
  const recorded = (runId: string, refusal: MentionRunRefusal) => {
    const kept = unrecorded.get(runId);
    kept?.delete(refusal);
    if (kept?.size === 0) unrecorded.delete(runId);
  };
  return {
    async record(runId: string, actor: string, refusal: MentionRunRefusal): Promise<void> {
      unrecorded.set(runId, (unrecorded.get(runId) ?? new Set()).add(refusal));
      for (let attempt = 1; ; attempt++) {
        try {
          await write(runId, actor, refusal);
          recorded(runId, refusal);
          return;
        } catch (error) {
          if (attempt >= attempts) {
            options.log.warn(
              `gitlab mention refusal kept in memory run_id=${runId} refusal=${refusal} reason=${message(error)}`,
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
        }
      }
    },
    async read(runId: string, actor: string): Promise<MentionRunRefusal | null> {
      for (const refusal of [...(unrecorded.get(runId) ?? [])]) {
        await write(runId, actor, refusal);
        recorded(runId, refusal);
      }
      const found = await options.pool.query<{ action: string }>(
        'SELECT action FROM native_agents.actions WHERE run_id=$1 AND action = ANY($2::text[])',
        [runId, Object.values(MENTION_REFUSAL_MARKERS)],
      );
      const actions = new Set(found.rows.map((row) => row.action));
      return (
        MENTION_REFUSAL_PRIORITY.find((refusal) => actions.has(MENTION_REFUSAL_MARKERS[refusal])) ??
        null
      );
    },
  };
}

/** The refusal codes a mention answers with the fixed authority refusal. */
export const MENTION_AUTHORITY_CODE = /revoked|authority|authorization|origin|owner/;

/** The fixed refusal for a mention run that `error` stopped: authority, or unavailable. */
export function mentionRefusalFor(error: unknown): 'authority' | 'unavailable' {
  return error instanceof AuthorityDenied ||
    (error instanceof CoordinatorError && MENTION_AUTHORITY_CODE.test(error.code))
    ? 'authority'
    : 'unavailable';
}

/**
 * A mention run's presentation. One that ends in an error (its answer or
 * notice could not be presented, for example because the requester lost
 * the thread) or whose answer delivery withheld (the requester's authority
 * ended after the answer was retained) still answers the comment once, with
 * the fixed refusal: its To-Do is done, so nothing else would. A reply
 * (answer, notice or the refusal) that never reached GitLab is sent again by
 * a later pass (`sendMentionReply`); the last attempt of an answer or notice
 * ends in the fixed refusal. `refuse` sends the refusal through
 * `sendMentionReply`. Never throws.
 */
export async function presentMentionRun(steps: {
  runId: string;
  present(): Promise<unknown>;
  refuse(refusal: 'authority' | 'unavailable'): Promise<void>;
  log: StageLogger;
}): Promise<void> {
  let refusal: 'authority' | 'unavailable';
  try {
    const presented = (await steps.present()) as {
      outcome?: unknown;
      reason?: unknown;
      final?: unknown;
    } | null;
    const reason = typeof presented?.reason === 'string' ? presented.reason : 'unknown';
    // The reply never reached GitLab: the answer is retained again, and a
    // later pass sends it, until the last attempt ends in the fixed refusal.
    if (presented?.outcome === 'unsent') {
      if (presented.final !== true) return;
      steps.log.warn(`native mention run answer not sent run_id=${steps.runId} reason=${reason}`);
      refusal = 'unavailable';
    } else {
      // The answer was withheld (its requester's authority ended after it was
      // retained): nothing was sent, so the comment gets the fixed refusal.
      if (presented?.outcome !== 'withheld') return;
      steps.log.warn(`native mention run answer withheld run_id=${steps.runId} reason=${reason}`);
      refusal = MENTION_AUTHORITY_CODE.test(reason) ? 'authority' : 'unavailable';
    }
  } catch (error) {
    steps.log.warn(
      `native mention run presentation refused run_id=${steps.runId} reason=${message(error)}`,
    );
    refusal = mentionRefusalFor(error);
  }
  try {
    await steps.refuse(refusal);
  } catch (failure) {
    steps.log.warn(
      `native mention refusal unconfirmed run_id=${steps.runId} reason=${message(failure)}`,
    );
  }
}

/**
 * Every GitLab reply of a mention run (its answer, its cancellation or
 * interruption notice, the fixed refusal): its note ID. `prepare` does every
 * read and check and returns the dispatch; `claim` takes the run's one reply
 * (`gitlab-reply:<note>`) only then, immediately before the dispatch to the
 * runtime, so an uncertain send is never repeated (false: it replied, or
 * tried, already). A failure before the dispatch (a read, a check, the configuration, or the
 * runtime's refusal before its POST, `GitlabNotSentError`) reached nothing
 * on GitLab: `release` gives the claim back and records the attempt (its
 * number), and the reply throws `AnswerNotSent`, final when the failure is
 * or at the last of `MENTION_REPLY_ATTEMPTS`. A reply without a fallback
 * (the fixed refusal) passes `close`: its final attempt takes the claim for
 * good, so no later pass sends it. A failure that may have reached GitLab,
 * or a claim that can't be given back, keeps the claim: it is thrown as it
 * came, an uncertain send.
 */
export async function sendMentionReply(steps: {
  runId: string;
  prepare(): Promise<() => Promise<number>>;
  claim(): Promise<boolean>;
  release(): Promise<number>;
  close?(): Promise<unknown>;
  log: StageLogger;
}): Promise<number> {
  let dispatch: (() => Promise<number>) | undefined;
  let failure: unknown;
  try {
    dispatch = await steps.prepare();
  } catch (error) {
    failure = error;
  }
  let claimed: boolean;
  try {
    claimed = await steps.claim();
  } catch (error) {
    // Nothing went to the runtime; the claim's attempt can't be counted. The
    // answer is retained again (or the notice stays unacknowledged), and a
    // later pass sends it (`unsentMentionRuns`).
    throw new AnswerNotSent(`the reply was not claimed: ${message(error)}`, false);
  }
  if (!claimed) throw new Error('this run replied on GitLab already');
  try {
    if (!dispatch)
      throw failure instanceof GitlabNotSentError
        ? failure
        : new GitlabNotSentError(`the reply was not sent: ${message(failure)}`);
    return await dispatch();
  } catch (error) {
    if (!(error instanceof GitlabNotSentError)) throw error;
    let attempt: number;
    try {
      attempt = await steps.release();
    } catch (failure) {
      steps.log.warn(
        `gitlab mention reply claim kept run_id=${steps.runId} reason=${message(failure)}`,
      );
      throw error;
    }
    const final = error.final || attempt >= MENTION_REPLY_ATTEMPTS;
    if (final && steps.close)
      await steps
        .close()
        .catch((failure: unknown) =>
          steps.log.warn(
            `gitlab mention reply not closed run_id=${steps.runId} reason=${message(failure)}`,
          ),
        );
    throw new AnswerNotSent(
      `${error.message} (attempt ${attempt} of ${MENTION_REPLY_ATTEMPTS})`,
      final,
    );
  }
}

/**
 * The `DISCUSSION_PAGE_SIZES[level]` discussions of a merge request from
 * `offset` (a multiple of that size), read through `call` (a trusted
 * `get_merge_request_discussions`: whole notes). A page past the runtime's
 * answer bound is read again as pages of the next size; a single discussion
 * past it throws, or with `skipTooLarge` is left out and counted in `skipped`.
 * `end`: GitLab has no discussion after these; `cut`: the answer was cut off.
 */
export async function readDiscussionPage(
  call: (args: Record<string, unknown>) => Promise<GitlabNormalizedResult>,
  projectId: number,
  mrIid: number,
  offset: number,
  skipTooLarge = false,
  level = 0,
): Promise<{ discussions: unknown[]; cut: boolean; end: boolean; skipped: number }> {
  const size = DISCUSSION_PAGE_SIZES[level]!;
  let result: GitlabNormalizedResult;
  try {
    result = await call({
      project: String(projectId),
      merge_request_iid: mrIid,
      page: offset / size + 1,
      per_page: size,
    });
  } catch (error) {
    if (!(error instanceof GitlabAnswerTooLarge)) throw error;
    const smaller = DISCUSSION_PAGE_SIZES[level + 1];
    if (smaller === undefined) {
      if (skipTooLarge) return { discussions: [], cut: false, end: false, skipped: 1 };
      throw new Error('a discussion passes the answer bound; the comment stays pending', {
        cause: error,
      });
    }
    const page = { discussions: [] as unknown[], cut: false, end: false, skipped: 0 };
    for (let part = offset; part < offset + size && !page.end; part += smaller) {
      const read = await readDiscussionPage(call, projectId, mrIid, part, skipTooLarge, level + 1);
      page.discussions.push(...read.discussions);
      page.cut ||= read.cut;
      page.end = read.end;
      page.skipped += read.skipped;
    }
    return page;
  }
  const data = ok(result, 'the discussions could not be read');
  const discussions = Array.isArray(data) ? (data as unknown[]) : [];
  return { discussions, cut: result.truncated, end: discussions.length < size, skipped: 0 };
}

export class GitlabMentions {
  private readonly now: () => number;
  private lastPassMs = -Infinity;
  /** The token's own user per instance (`GET /user`), read once. */
  private readonly ownUser = new Map<string, GitlabUser>();

  constructor(
    private readonly options: {
      storageDir: string;
      gitlab: AssignedGitlab;
      /** Whether the channel holds the GitLab instance `instanceId` on `host` now. */
      holds(teamId: string, channelId: string, instanceId: string, host: string): Promise<boolean>;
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
    // Before the queued mentions: a thread whose answer is sent now admits them.
    if (hooks.halted()) return;
    await hooks.resend();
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

  /**
   * One channel per GitLab instance and host with an open task merge request
   * or a queued mention. A queued mention's merge request may have merged or
   * closed since: its task record names the channel, and the pass answers
   * the mention with the fixed scope refusal. Several channels may share an
   * instance (one group token): the pass reads through the first of them,
   * open task merge requests and recent ones first, that holds the instance
   * now. One that gave it up is passed over, so the others' To-Dos are read.
   */
  private async assignments(db: GitlabMentionHooks['db']): Promise<Assignment[]> {
    const found = await db.query<{ host: string; assignment_id: string; task_key: string }>(
      `SELECT host, assignment_id, task_key FROM (
         SELECT host, assignment_id, task_key, updated_at, true AS open
           FROM native_agents.merge_requests WHERE status='open'
         UNION ALL
         SELECT q.host, q.assignment_id, m.task_key, m.updated_at, false AS open
           FROM native_agents.gitlab_mentions q
           JOIN native_agents.merge_requests m
             ON m.host=q.host AND m.project_id=q.project_id AND m.mr_iid=q.mr_iid
          WHERE q.outcome='queued') candidates
        ORDER BY host, assignment_id, open DESC, updated_at DESC`,
    );
    const chosen = new Map<string, Assignment>();
    const checked = new Set<string>();
    for (const row of found.rows) {
      const instance = JSON.stringify([row.host, row.assignment_id]);
      const thread = chosen.has(instance) ? null : parseTaskKey(row.task_key);
      if (!thread) continue;
      const channel = JSON.stringify([instance, thread.teamId, thread.channelId]);
      if (checked.has(channel)) continue;
      checked.add(channel);
      const candidate: Assignment = {
        host: row.host,
        teamId: thread.teamId,
        channelId: thread.channelId,
        instanceId: row.assignment_id,
      };
      try {
        if (
          await this.options.holds(
            candidate.teamId,
            candidate.channelId,
            candidate.instanceId,
            candidate.host,
          )
        )
          chosen.set(instance, candidate);
      } catch (error) {
        this.options.log.warn(
          `gitlab mention channel unchecked instance=${row.assignment_id} reason=${message(error)}`,
        );
      }
    }
    return [...chosen.values()];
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
    // A failed discovery costs only that action's new To-Dos: the other
    // action and the queued mentions below are still answered.
    for (const action of MENTION_TODO_ACTIONS)
      try {
        for (const todo of await this.todos(assignment, action)) todos.set(todo.id, todo);
      } catch (error) {
        this.options.log.warn(
          `gitlab mention todos unread instance=${assignment.instanceId} action=${action} reason=${message(error)}`,
        );
      }
    const recorded = await recordedMentions(hooks.db, assignment.host, [...todos.keys()]);
    const queuedIds = new Set<number>();
    // Queued mentions whose To-Do GitLab no longer lists are answered too.
    for (const queued of await queuedMentions(hooks.db, assignment.host, assignment.instanceId)) {
      queuedIds.add(queued.todoId);
      if (!todos.has(queued.todoId))
        todos.set(queued.todoId, {
          id: queued.todoId,
          projectId: queued.projectId,
          mrIid: queued.mrIid,
          noteId: queued.noteId,
          url: '',
        });
    }
    // Oldest first, by To-Do ID: a queued mention whose To-Do a push resolved
    // runs before a newer one, which would otherwise be overwritten by it.
    for (const todo of [...todos.values()].sort((a, b) => a.id - b.id)) {
      if (hooks.halted()) return;
      // Recorded: only marking it done is left (a restart, or a failed mark).
      const outcome = recorded.get(todo.id);
      if (outcome !== undefined && outcome !== 'queued') {
        await this.done(assignment, todo);
        continue;
      }
      try {
        await this.answer(assignment, todo, hooks, outcome === 'queued' || queuedIds.has(todo.id));
      } catch (error) {
        this.options.log.warn(
          `gitlab mention kept todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} reason=${message(error)}`,
        );
      }
    }
  }

  /** One page of pending To-Dos of `action` on merge requests. */
  private async todos(assignment: Assignment, action: string): Promise<Todo[]> {
    const read = (perPage: number) =>
      this.call(assignment, 'list_todos', { action, per_page: perPage });
    let result: GitlabNormalizedResult;
    try {
      result = await read(TODO_PAGE);
    } catch (error) {
      // A page past the size bound: once more with fewer To-Dos.
      if (!(error instanceof GitlabAnswerTooLarge)) throw error;
      result = await read(TODO_PAGE_SMALL);
    }
    const data = ok(result, 'the To-Dos could not be read');
    return (Array.isArray(data) ? data : []).flatMap((entry): Todo[] => {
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
        return [];
      return [
        {
          id: todo.id,
          projectId,
          mrIid: todo.target.iid,
          noteId: noteIdFromTodoUrl(todo.target_url),
          url: typeof todo.target_url === 'string' ? todo.target_url : '',
        },
      ];
    });
  }

  /** `queued`: the To-Do has a queued row (a mention a busy thread kept). */
  private async answer(
    assignment: Assignment,
    todo: Todo,
    hooks: GitlabMentionHooks,
    queued: boolean,
  ) {
    const record = (outcome: MentionOutcome, noteId = todo.noteId, runId: string | null = null) =>
      recordMention(hooks.db, {
        host: assignment.host,
        todoId: todo.id,
        noteId,
        projectId: todo.projectId,
        mrIid: todo.mrIid,
        assignmentId: assignment.instanceId,
        outcome,
        runId,
      });
    // A To-Do of a description or another target has no discussion to reply in.
    if (todo.noteId === null) {
      if (await record('failed')) await this.done(assignment, todo);
      return;
    }
    // Null only when the merge request's discussions conclusively lack it.
    const found = await this.discussion(assignment, todo.projectId, todo.mrIid, todo.noteId);
    if (found === null) {
      if (await record('failed')) await this.done(assignment, todo);
      return;
    }
    const { discussionId, notes, note } = found;
    const self = await this.own(assignment);
    if (note.author.id === self.id) {
      if (await record('ignored_own')) await this.done(assignment, todo);
      return;
    }
    // A group's mention (or a longer name's) asks someone else: no reply,
    // nothing new recorded (deciding again gives the same answer). A queued
    // mention whose comment no longer names the bot is `done`, so no later
    // pass reads it again.
    if (!mentionsUser(note.body, self.username)) {
      if (queued) await closeQueuedMention(hooks.db, assignment.host, todo.id);
      await this.done(assignment, todo);
      this.options.log.info(
        `gitlab mention passed over todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} reason=not_addressed`,
      );
      return;
    }
    const refuse = async (outcome: MentionOutcome, refusal: MentionRefusal, reason?: string) => {
      // Recorded first: a restart after it marks the To-Do done and replies no more.
      if (!(await record(outcome))) return;
      await this.reply(assignment, todo, discussionId, refusal);
      await this.done(assignment, todo);
      this.options.log.info(
        `gitlab mention refused todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} outcome=${outcome}${reason ? ` reason=${reason}` : ''}`,
      );
    };
    const row = await readMergeRequest(hooks.db, {
      host: assignment.host,
      projectId: todo.projectId,
      mrIid: todo.mrIid,
    });
    if (row === null || row.status !== 'open') return refuse('refused_scope', 'scope');
    // Only this assignment's task merge request: its credential and thread.
    if (row.assignmentId !== assignment.instanceId) {
      const thread = parseTaskKey(row.taskKey);
      const owner = thread && {
        host: assignment.host,
        teamId: thread.teamId,
        channelId: thread.channelId,
        instanceId: row.assignmentId,
      };
      // The same token user: the To-Do is that assignment's too, its pass answers it.
      if (owner && (await this.own(owner)).id === self.id) return;
      return refuse('refused_scope', 'scope');
    }
    // Closed or merged since the last status refresh: out of scope, as a
    // stored one, whoever wrote the comment and whatever the thread holds.
    const mr = ok(
      await this.call(assignment, 'get_merge_request', {
        project: String(todo.projectId),
        merge_request_iid: todo.mrIid,
      }),
      'the merge request could not be read',
    ) as { title?: unknown; description?: unknown; state?: unknown };
    if (mr.state !== 'opened') return refuse('refused_scope', 'scope');
    if ((await this.access(assignment, todo.projectId, note.author.id)) < MENTION_MIN_ACCESS)
      return refuse('refused_access', 'access');
    // The run's sandbox holds every repository of the thread: the author
    // needs the role on each other project it holds too (the run checks
    // them all again before its first step). A failed read throws: the
    // To-Do stays pending.
    const others = this.otherProjects(row.taskKey, assignment.host, todo.projectId);
    if (others === null) return refuse('failed', 'unavailable', 'workspace_unreadable');
    if (
      (await firstProjectWithoutAccess(others, note.author.id, (projectId) =>
        this.member(assignment, projectId, note.author.id),
      )) !== null
    )
      return refuse('refused_access', 'workspace_access', 'workspace_access');
    const mention: GitlabMention = {
      host: assignment.host,
      projectId: todo.projectId,
      mrIid: todo.mrIid,
      noteId: note.id,
      discussionId,
      userId: note.author.id,
      username: note.author.username,
      assignmentId: row.assignmentId,
      targetBranch: row.targetBranch,
    };
    const plan = readPlanConfirmation(
      workspacePaths(this.options.storageDir, digest(row.taskKey)),
    )?.plan;
    const prompt = mentionPrompt({
      mention,
      addressee: self.username,
      mrUrl: row.mrUrl,
      title: typeof mr.title === 'string' ? mr.title : '',
      description: typeof mr.description === 'string' ? mr.description : '',
      comment: promptNote(note),
      notes: notes.filter((entry) => !entry.system && entry.id !== note.id).map(promptNote),
      plan: plan ? JSON.stringify(plan) : null,
    });
    // Queued before its admission: a busy thread keeps it for a later pass,
    // even once GitLab no longer lists its To-Do.
    if (!(await record('queued'))) return;
    const admitted = await hooks.admit(row, mention, prompt);
    if (admitted.outcome === 'busy') {
      this.options.log.info(
        `gitlab mention queued todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} reason=${admitted.reason}`,
      );
      return;
    }
    if (admitted.outcome === 'refused') {
      this.options.log.warn(
        `gitlab mention admission refused todo=${todo.id} reason=${admitted.reason}`,
      );
      return admitted.authority
        ? refuse('refused_authority', 'authority')
        : refuse('failed', BUDGET_REFUSALS.has(admitted.reason) ? 'budget' : 'unavailable');
    }
    // The admission and the initial status line come before the answer's
    // presentation starts, so its terminal edit is always the last.
    try {
      await record('admitted', note.id, admitted.runId);
      this.options.log.info(
        `gitlab mention admitted todo=${todo.id} mr=${todo.projectId}!${todo.mrIid} run_id=${admitted.runId}`,
      );
      await hooks
        .status(row, `A GitLab comment by @${mention.username} asked for a change; working on it.`)
        .catch((error: unknown) =>
          this.options.log.warn(`gitlab mention status kept reason=${message(error)}`),
        );
    } finally {
      admitted.present();
    }
    await this.done(assignment, todo);
  }

  /**
   * A mention run's answer (or its fixed refusal), as the one reply in the
   * comment's discussion, through the assignment of the merge request's
   * publication. The reply's note ID; throws when GitLab did not confirm it
   * (it is never sent again). A failure before the request went to the CLI
   * runtime (its readiness check, for example) reached nothing on GitLab: it
   * throws `GitlabNotSentError`, so the send is tried again.
   */
  async replyToRun(
    taskKey: string,
    mention: GitlabMention,
    reply: { body: string } | { refusal: MentionRefusal },
  ): Promise<number> {
    const thread = parseTaskKey(taskKey);
    if (!thread) throw new Error('the run names no thread');
    let dispatched = false;
    let result: GitlabNormalizedResult;
    try {
      result = await this.options.gitlab(
        {
          teamId: thread.teamId,
          channelId: thread.channelId,
          instanceId: mention.assignmentId,
        },
        mention.host,
        validateGitlabOperation('reply_to_merge_request_discussion', {
          project: mention.projectId,
          merge_request_iid: mention.mrIid,
          discussion_id: mention.discussionId,
          ...reply,
        }),
        () => {
          dispatched = true;
        },
      );
    } catch (error) {
      if (dispatched || error instanceof GitlabNotSentError) throw error;
      throw new GitlabNotSentError(`the reply was not sent: ${message(error)}`);
    }
    const data = ok(result, 'the reply was not sent') as { id?: unknown };
    if (!positive(data.id)) throw new Error('GitLab answered no ID for the reply');
    return data.id;
  }

  /**
   * The comment's discussion and the comment (a trusted read: the model's
   * bounds trim nothing), or null when the merge request's discussions
   * conclusively lack it. Throws when they don't show it conclusively (an
   * answer cut off, or more pages than searched): the To-Do stays pending.
   */
  private async discussion(
    assignment: Assignment,
    projectId: number,
    mrIid: number,
    noteId: number,
  ): Promise<{ discussionId: string; notes: Note[]; note: Note } | null> {
    for (let page = 0; page < DISCUSSION_PAGES; page++) {
      const read = await this.discussionPage(assignment, projectId, mrIid, page * DISCUSSION_PAGE);
      let cut = read.cut;
      for (const entry of read.discussions) {
        const discussion = entry as { id?: unknown; notes?: unknown; notes_truncated?: unknown };
        if (discussion.notes_truncated === true) cut = true;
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
      if (cut) throw new Error('the discussions were cut off; the comment stays pending');
      if (read.end) return null;
    }
    throw new Error(`the comment is not in the first ${DISCUSSION_PAGES} discussion pages`);
  }

  /** One page of the merge request's discussions (`readDiscussionPage`). */
  private discussionPage(assignment: Assignment, projectId: number, mrIid: number, offset: number) {
    return readDiscussionPage(
      (args) => this.call(assignment, 'get_merge_request_discussions', args),
      projectId,
      mrIid,
      offset,
    );
  }

  /**
   * The projects other than `projectId` the thread's workspace holds a
   * repository of (`workspaceProjects`), or null when its records can't be
   * read or name another GitLab host than `host`.
   */
  private otherProjects(taskKey: string, host: string, projectId: number): number[] | null {
    try {
      return workspaceProjects(
        workspacePaths(this.options.storageDir, digest(taskKey)),
        host,
      ).filter((id) => id !== projectId);
    } catch (error) {
      if (error instanceof CheckoutError) return null;
      throw error;
    }
  }

  private own(assignment: Assignment): Promise<GitlabUser> {
    return ownUser(this.ownUser, `${assignment.host}:${assignment.instanceId}`, () =>
      this.call(assignment, 'get_current_user', {}),
    );
  }

  /** The author's membership of the project (`get_project_member`, inherited roles too). */
  private member(assignment: Assignment, projectId: number, userId: number) {
    return this.call(assignment, 'get_project_member', { project: projectId, user_id: userId });
  }

  /** The author's access level in the project (`mentionAccessLevel`). */
  private async access(assignment: Assignment, projectId: number, userId: number) {
    return mentionAccessLevel(await this.member(assignment, projectId, userId), userId);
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
