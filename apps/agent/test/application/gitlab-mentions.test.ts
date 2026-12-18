/**
 * `CODING_MR_MENTIONS=on`: the mention pass's decisions on the To-Dos of the
 * channel token's user. The tables are an in-memory stand-in for the
 * statements the pass sends (their SQL runs against PostgreSQL in T3
 * `application`): one outcome per To-Do, recorded before a refusal is sent
 * and before the To-Do is marked done; a mention is queued before its
 * admission, and a busy thread keeps it queued.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitlabMentions,
  MENTION_PASS_MS,
  MENTION_REFUSAL_UNRECORDED,
  mentionRefusalMarkers,
  presentMentionRun,
  sendMentionReply,
  type GitlabMentionHooks,
  type MentionAdmission,
} from '../../src/application/bindings/gitlab-mentions.js';
import type { AssignedGitlab } from '../../src/application/bindings/task-completion.js';
import { AuthorityDenied, CoordinatorError } from '../../src/application/errors.js';
import type { GitlabMention } from '../../src/domain/publication/mentions.js';
import type { ValidatedGitlabArgs } from '../../src/integrations/gitlab/gitlab-operations.js';
import { GitlabAnswerTooLarge } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { CHECKOUTS_STATE_VERSION } from '../../src/domain/publication/checkouts.js';
import {
  createGitDependencyRecords,
  recordGitDependency,
} from '../../src/domain/sandbox/git-dependencies.js';
import { workspacePaths } from '../../src/domain/sandbox/workspace-paths.js';
import { MENTION_REPLY_ATTEMPTS } from '../../src/infrastructure/storage/gitlab-mentions.js';
import { GitlabNotSentError } from '../../src/domain/publication/publish-project.js';
import { AnswerNotSent } from '../../src/application/agent-delivery.js';

const HOST = 'gitlab.example.com';
const TASK_KEY = 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100';
/** A thread in another channel of the same GitLab instance (one group token). */
const STALE_KEY = 'v1:TTEAM:TTEAM:CSTALE:1700000000.000200';
const INSTANCE = 'ti_0000000000000001';
/** Another GitLab instance on the same host: another bot user's token. */
const OTHER = 'ti_0000000000000002';
const RUN = '00000000-0000-4000-8000-000000000001';
const OWN = 500;
const DISCUSSION = 'd'.repeat(40);
const mrUrl = (iid: number) => `https://${HOST}/group/app/-/merge_requests/${iid}`;

/** An admission as the world answers it; the harness adds a started run's `present`. */
type Admission =
  Exclude<MentionAdmission, { outcome: 'started' }> | { outcome: 'started'; runId: string };

interface World {
  todos: Array<{ id: number; iid: number; note?: number }>;
  /** Merge requests with an open task record, by IID (with its status). */
  rows: Map<number, 'open' | 'merged'>;
  /** The note's author per note ID. */
  authors: Map<number, { id: number; username: string }>;
  /** Access level per user ID; absent: not a member (404). */
  access: Map<number, number>;
  /** Per project: the author's access level there, or GitLab's failure (default: `access`). */
  projectAccess?: Map<number, number | 'not_found' | 'forbidden' | 'timeout' | 'rate_limit'>;
  admission: Admission;
  /** The comment's text per note ID (default: it mentions the token's user). */
  bodies?: Map<number, string>;
  /** The assignment of the merge request's task record (default: the polling one). */
  rowAssignment?: string;
  /** The token user per instance (default: `OWN` for each). */
  owners?: Map<string, number>;
  /** How a discussions page answers: whole, cut by a bound, or one note per page. */
  discussions?: 'whole' | 'cut' | 'notes_cut' | 'endless';
  /** The membership GitLab answers, beyond its access level (default: the author's, active). */
  member?: { id?: number; state?: string; membership_state?: string };
  /** Per project: the membership GitLab answers there, beyond `member`. */
  projectMember?: Map<number, { id?: number; state?: string; membership_state?: string }>;
  /** A To-Do page larger than this passes the runtime's size bound; `fail`: no page is read. */
  todoPages?: number | 'fail';
  /** The `directly_addressed` To-Dos (default: none; `todos` are `mentioned`). */
  addressed?: Array<{ id: number; iid: number; note?: number }>;
  /** This action's pages always pass the runtime's size bound. */
  oversized?: 'mentioned' | 'directly_addressed';
  /** The coding store (default: none, so the thread has no workspace). */
  storageDir?: string;
  /**
   * Paged discussions: this many other discussions come before the
   * comment's. A page holding discussion `bound.index` passes the runtime's
   * size bound only at `bound.fits` discussions per page or fewer.
   */
  paged?: { before: number; bound?: { index: number; fits: number } };
  /** The merge request's live `state` (default: `opened`). */
  liveState?: string;
  /**
   * Channels of the polling instance with a task merge request, the pass's
   * first candidate first, and whether each holds the instance now
   * (default: `CCHAN`, which holds it).
   */
  channels?: Array<{ taskKey: string; holds: boolean | 'fails' }>;
}

function world(overrides: Partial<World> = {}): World {
  return {
    todos: [{ id: 11, iid: 3, note: 99 }],
    rows: new Map([[3, 'open']]),
    authors: new Map([[99, { id: 7, username: 'dev' }]]),
    access: new Map([[7, 30]]),
    admission: { outcome: 'started', runId: RUN },
    ...overrides,
  };
}

function harness(w: World) {
  const events: string[] = [];
  /** The discussion pages read. */
  const pages: number[] = [];
  /** The discussion pages read, as `page/per_page`. */
  const discussionReads: string[] = [];
  /** The To-Do pages read, by size. */
  const todoReads: number[] = [];
  /** The projects whose membership was read, in order. */
  const memberReads: number[] = [];
  const recorded = new Map<
    number,
    {
      outcome: string;
      noteId: number | null;
      runId: string | null;
      projectId?: number;
      mrIid?: number;
      assignmentId?: string;
    }
  >();
  const admitted: Array<{ mention: GitlabMention; prompt: string }> = [];
  const statuses: string[] = [];
  const channels = w.channels ?? [{ taskKey: TASK_KEY, holds: true }];
  /** The channels asked whether they hold the instance. */
  const held: string[] = [];
  const db: GitlabMentionHooks['db'] = {
    query: (async (sql: string, params: unknown[] = []) => {
      if (sql.includes(') candidates'))
        return {
          // An open task merge request, or a queued mention of a recorded one.
          rows:
            [...w.rows].some(([, status]) => status === 'open') ||
            (sql.includes('native_agents.gitlab_mentions') &&
              sql.includes("q.outcome='queued'") &&
              [...recorded.values()].some(
                (r) => r.outcome === 'queued' && r.mrIid !== undefined && w.rows.has(r.mrIid),
              ))
              ? channels.map(({ taskKey }) => ({
                  host: HOST,
                  assignment_id: INSTANCE,
                  task_key: taskKey,
                }))
              : [],
        };
      if (sql.includes("outcome='queued' ORDER BY"))
        return {
          rows: [...recorded]
            .filter(([, r]) => r.outcome === 'queued' && r.assignmentId === params[1])
            .map(([todoId, r]) => ({
              todo_id: String(todoId),
              note_id: r.noteId === null ? null : String(r.noteId),
              project_id: String(r.projectId),
              mr_iid: r.mrIid,
            })),
        };
      if (sql.includes('SELECT todo_id, outcome'))
        return {
          rows: (params[1] as number[])
            .filter((id) => recorded.has(id))
            .map((id) => ({ todo_id: String(id), outcome: recorded.get(id)!.outcome })),
        };
      if (sql.includes('INSERT INTO native_agents.gitlab_mentions')) {
        const [, todoId, noteId, projectId, mrIid, assignmentId, outcome, runId] = params as [
          string,
          number,
          number | null,
          number,
          number,
          string,
          string,
          string | null,
        ];
        // A new To-Do, or the outcome of a queued one.
        const prior = recorded.get(todoId);
        if (prior && prior.outcome !== 'queued') return { rows: [], rowCount: 0 };
        recorded.set(todoId, { outcome, noteId, runId, projectId, mrIid, assignmentId });
        events.push(`record:${outcome}`);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE native_agents.gitlab_mentions SET outcome='done'")) {
        const prior = recorded.get(params[1] as number);
        if (!prior || prior.outcome !== 'queued') return { rows: [], rowCount: 0 };
        prior.outcome = 'done';
        events.push('record:done');
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM native_agents.merge_requests')) {
        const iid = params[2] as number;
        const status = w.rows.get(iid);
        return {
          rows: status
            ? [
                {
                  host: HOST,
                  project_id: '42',
                  mr_iid: iid,
                  task_key: TASK_KEY,
                  assignment_id: w.rowAssignment ?? INSTANCE,
                  canonical_path: 'group/app',
                  mr_url: mrUrl(iid),
                  source_branch: 'support-agent/0123456789abcdef',
                  target_branch: 'main',
                  opened_run_id: RUN,
                  status,
                  draft: false,
                  pipeline_status: null,
                  user_notes_count: null,
                  watch_text: null,
                  status_ts: null,
                  status_sha256: null,
                  updated_at: new Date(0),
                },
              ]
            : [],
        };
      }
      throw new Error(`unexpected SQL ${sql.slice(0, 80)}`);
    }) as never,
  };
  const ok = (operation: string, data: unknown) =>
    ({
      ok: true,
      operation,
      project: '42',
      data,
      pagination: {},
      truncated: false,
      warnings: [],
    }) as never;
  const gitlab: AssignedGitlab = async (assignment, host, operation: ValidatedGitlabArgs) => {
    expect([INSTANCE, OTHER]).toContain(assignment.instanceId);
    expect(assignment).toEqual({
      teamId: 'TTEAM',
      channelId: 'CCHAN',
      instanceId: assignment.instanceId,
    });
    // The pass reads and writes through the polling assignment; it only
    // asks another one for its token user.
    if (operation.kind !== 'get_current_user') expect(assignment.instanceId).toBe(INSTANCE);
    expect(host).toBe(HOST);
    const kind = operation.kind;
    switch (operation.kind) {
      case 'list_todos':
        todoReads.push(operation.per_page);
        if (w.todoPages === 'fail') throw new Error('the tool runtime is unavailable');
        if (w.todoPages !== undefined && operation.per_page > w.todoPages)
          throw new GitlabAnswerTooLarge();
        if (w.oversized === operation.action) throw new GitlabAnswerTooLarge();
        return ok(
          kind,
          (operation.action === 'mentioned' ? w.todos : (w.addressed ?? [])).map((todo) => ({
            id: todo.id,
            action_name: operation.action,
            target_type: 'MergeRequest',
            target_url: `${mrUrl(todo.iid)}${todo.note ? `#note_${todo.note}` : ''}`,
            project: { id: 42 },
            target: { id: 1000 + todo.iid, iid: todo.iid, project_id: 42 },
          })),
        );
      case 'get_merge_request_discussions': {
        pages.push(operation.page);
        discussionReads.push(`${operation.page}/${operation.per_page}`);
        const all = [...w.authors].map(([id, author]) => ({
          id: DISCUSSION,
          individual_note: false,
          notes: [
            {
              id,
              body: w.bodies?.get(id) ?? `@group_bot rename it (${id})`,
              system: false,
              author,
            },
          ],
        }));
        if (w.paged) {
          const list = [
            ...Array.from({ length: w.paged.before }, (_, i) => ({
              id: 'e'.repeat(40),
              notes: [
                { id: 20_000 + i, body: 'x', system: false, author: { id: 8, username: 'x' } },
              ],
            })),
            ...all,
          ];
          const start = (operation.page - 1) * operation.per_page;
          const { bound } = w.paged;
          if (
            bound &&
            operation.per_page > bound.fits &&
            bound.index >= start &&
            bound.index < start + operation.per_page &&
            bound.index < list.length
          )
            throw new GitlabAnswerTooLarge();
          return ok(kind, list.slice(start, start + operation.per_page));
        }
        const mode = w.discussions ?? 'whole';
        if (mode === 'endless')
          // Full pages of other discussions: the comment is never found.
          return ok(
            kind,
            Array.from({ length: operation.per_page }, (_, i) => ({
              id: DISCUSSION,
              notes: [
                { id: 10_000 + i, body: 'x', system: false, author: { id: 8, username: 'x' } },
              ],
            })),
          );
        if (mode === 'cut') return { ...(ok(kind, []) as object), truncated: true } as never;
        if (mode === 'notes_cut')
          return ok(kind, [{ id: DISCUSSION, notes: [], notes_truncated: true }]);
        return ok(kind, all);
      }
      case 'get_current_user':
        return ok(kind, {
          id: w.owners?.get(assignment.instanceId) ?? OWN,
          username: 'group_bot',
        });
      case 'get_project_member': {
        memberReads.push(Number(operation.project));
        const special = w.projectAccess?.get(Number(operation.project));
        if (typeof special === 'string')
          return { ok: false, operation: kind, errorCategory: special, error: special } as never;
        const level = special ?? w.access.get(operation.user_id);
        return level === undefined
          ? ({ ok: false, operation: kind, errorCategory: 'not_found', error: '404' } as never)
          : ok(kind, {
              id: operation.user_id,
              access_level: level,
              state: 'active',
              ...w.member,
              ...w.projectMember?.get(Number(operation.project)),
            });
      }
      case 'get_merge_request':
        return ok(kind, {
          iid: 3,
          title: 'Fix it',
          description: 'The description.',
          state: w.liveState ?? 'opened',
        });
      case 'reply_to_merge_request_discussion':
        events.push(`reply:${'refusal' in operation ? operation.refusal : 'body'}`);
        expect(operation.discussion_id).toBe(DISCUSSION);
        return ok(kind, { id: 1234 });
      case 'mark_todo_done':
        events.push(`done:${operation.todo_id}`);
        return ok(kind, { id: operation.todo_id, state: 'done' });
      default:
        throw new Error(`unexpected operation ${kind}`);
    }
  };
  let clock = 1_000_000;
  /** Each resend, as the number of events before it. */
  const resends: number[] = [];
  let admissionError: Error | null = null;
  let statusFails = false;
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const mentions = new GitlabMentions({
    storageDir: w.storageDir ?? '/nonexistent-coding-store',
    gitlab,
    holds: async (teamId, channelId, instanceId, host) => {
      expect([teamId, instanceId, host]).toEqual(['TTEAM', INSTANCE, HOST]);
      held.push(channelId);
      const answer = channels.find(({ taskKey }) => taskKey.split(':')[3] === channelId)!.holds;
      if (answer === 'fails') throw new Error('the configuration is unavailable');
      return answer;
    },
    log: log as never,
    now: () => clock,
  });
  const hooks: GitlabMentionHooks = {
    db,
    admit: async (_row, mention, prompt) => {
      if (admissionError) throw admissionError;
      admitted.push({ mention, prompt });
      events.push(`admit:${w.admission.outcome}`);
      return w.admission.outcome === 'started'
        ? { ...w.admission, present: () => events.push('present') }
        : w.admission;
    },
    status: async (_row, text) => {
      if (statusFails) throw new Error('Slack is unavailable');
      statuses.push(text);
      events.push('status');
    },
    halted: () => false,
    resend: async () => {
      resends.push(events.length);
    },
  };
  return {
    events,
    pages,
    discussionReads,
    todoReads,
    memberReads,
    recorded,
    admitted,
    statuses,
    held,
    resends,
    pass: () => mentions.pass(hooks),
    later: () => {
      clock += MENTION_PASS_MS;
    },
    failAdmission: (error: Error | null) => {
      admissionError = error;
    },
    failStatus: () => {
      statusFails = true;
    },
  };
}

const stores: string[] = [];
afterEach(() => {
  for (const dir of stores.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A coding store whose thread workspace holds checkouts of these projects,
 * and git dependencies of `dependencies` (each of `host`, default `HOST`).
 */
function storeWith(
  projectIds: number[],
  extra: { dependencies?: number[]; host?: string } = {},
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-store-'));
  stores.push(dir);
  const paths = workspacePaths(dir, createHash('sha256').update(TASK_KEY).digest('hex'));
  fs.mkdirSync(paths.root, { recursive: true });
  const checkouts = projectIds.map((projectId, i) => ({
    host: extra.host ?? HOST,
    project: `group/p${projectId}`,
    projectId,
    slug: `p${projectId}`,
    defaultBranch: 'main',
    baseBranch: 'main',
    taskBranch: 'support-agent/0123456789abcdef',
    baseCommit: 'a'.repeat(40),
    webUrl: null,
    clonedAtMs: i,
    verifications: [],
  }));
  fs.writeFileSync(
    path.join(paths.root, 'checkouts.json'),
    JSON.stringify({ version: CHECKOUTS_STATE_VERSION, checkouts }),
  );
  createGitDependencyRecords(paths);
  for (const projectId of extra.dependencies ?? [])
    recordGitDependency(paths, {
      host: extra.host ?? HOST,
      projectId,
      project: `group/lib${projectId}`,
      providedAtMs: 0,
    });
  return dir;
}

describe('the GitLab mention pass', () => {
  it('admits a run for a developer, records it, then marks the To-Do done', async () => {
    const h = harness(world());
    await h.pass();
    expect(h.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
    expect(h.recorded.get(11)).toMatchObject({ outcome: 'admitted', noteId: 99, runId: RUN });
    expect(h.admitted[0]!.mention).toEqual({
      host: HOST,
      projectId: 42,
      mrIid: 3,
      noteId: 99,
      discussionId: DISCUSSION,
      userId: 7,
      username: 'dev',
      assignmentId: INSTANCE,
      targetBranch: 'main',
    });
    expect(h.admitted[0]!.prompt).toContain(
      'The comment you answer:\n```text\nNote 99 by @dev:\n@group_bot rename it (99)\n```',
    );
    expect(h.statuses).toEqual(['A GitLab comment by @dev asked for a change; working on it.']);
  });

  it("passes over a comment that does not mention the token's user itself, without a reply", async () => {
    for (const body of [
      // A group's mention: GitLab gives each member, the bot too, a To-Do.
      '@team please rename this helper',
      // A longer username that starts with the bot's.
      '@group_bot2 rename it',
      '@group_bot.helper rename it',
      '@group_bot-two rename it',
      // Part of an address, or inside code.
      'mail ops+group_bot@example.com about it, @team',
      '@team see `@group_bot rename it`',
    ]) {
      const h = harness(world({ bodies: new Map([[99, body]]) }));
      await h.pass();
      expect(h.events, body).toEqual(['done:11']);
      expect(h.recorded.size, body).toBe(0);
      expect(h.admitted, body).toEqual([]);
      expect(h.statuses, body).toEqual([]);
    }
    // The bot's own name, at a sentence's end, in another case, after a group's.
    for (const body of [
      'Please rename it, @group_bot.',
      '@GROUP_BOT rename it',
      '@team and @group_bot: rename it',
      '(@group_bot) rename it',
    ]) {
      const h = harness(world({ bodies: new Map([[99, body]]) }));
      await h.pass();
      expect(h.events, body).toEqual([
        'record:queued',
        'admit:started',
        'record:admitted',
        'status',
        'present',
        'done:11',
      ]);
    }
  });

  it('presents a run also when its status line failed', async () => {
    const failing = harness(world());
    failing.failStatus();
    await failing.pass();
    expect(failing.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'present',
      'done:11',
    ]);
  });

  it("ignores the token's own comment", async () => {
    const h = harness(world({ authors: new Map([[99, { id: OWN, username: 'group_bot' }]]) }));
    await h.pass();
    expect(h.events).toEqual(['record:ignored_own', 'done:11']);
  });

  it('refuses a merge request without an open task record, once', async () => {
    for (const rows of [new Map(), new Map<number, 'open' | 'merged'>([[3, 'merged']])]) {
      // A merged row keeps no assignment open: another task's row serves the pass.
      const h = harness(world({ rows: new Map([...rows, [8, 'open']]) }));
      await h.pass();
      expect(h.events).toEqual(['record:refused_scope', 'reply:scope', 'done:11']);
    }
  });

  it('refuses an author below Developer, or no member', async () => {
    for (const access of [new Map([[7, 20]]), new Map<number, number>()]) {
      const h = harness(world({ access }));
      await h.pass();
      expect(h.events).toEqual(['record:refused_access', 'reply:access', 'done:11']);
    }
  });

  it('keeps a mention queued while the thread is busy, and admits it from the table later', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    expect(h.recorded.get(11)).toMatchObject({
      outcome: 'queued',
      noteId: 99,
      assignmentId: INSTANCE,
    });
    // The running mention's push resolved the To-Do: GitLab lists it no more.
    w.todos = [];
    w.admission = { outcome: 'started', runId: RUN };
    h.later();
    await h.pass();
    expect(h.events).toEqual([
      'record:queued',
      'admit:busy',
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
    expect(h.recorded.get(11)).toMatchObject({ outcome: 'admitted', runId: RUN });
    expect(h.admitted.map((a) => a.mention.noteId)).toEqual([99, 99]);
    // Admitted: no later pass admits it again.
    h.later();
    await h.pass();
    expect(h.admitted).toHaveLength(2);
  });

  it("sends unsent mention answers again at each pass's start, before the queued mentions", async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'answer_presentation_pending' } });
    const h = harness(w);
    await h.pass();
    expect(h.resends).toEqual([0]);
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    // At most once a minute, with the pass.
    await h.pass();
    expect(h.resends).toEqual([0]);
    h.later();
    await h.pass();
    expect(h.resends).toEqual([0, 2]);
  });

  it('answers a queued mention before a newer To-Do when a push resolved its To-Do', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    // A push resolved To-Do 11; a newer comment raised To-Do 12.
    w.todos = [{ id: 12, iid: 3, note: 100 }];
    w.authors.set(100, { id: 7, username: 'dev' });
    w.admission = { outcome: 'started', runId: RUN };
    h.later();
    await h.pass();
    // The older instruction runs first, so the newer one is not overwritten by it.
    expect(h.admitted.map((a) => a.mention.noteId)).toEqual([99, 99, 100]);
    expect(h.events.filter((e) => e.startsWith('done:'))).toEqual(['done:11', 'done:12']);
  });

  it('keeps a mention queued, with no reply, when its admission failed for a reason that may pass', async () => {
    const w = world();
    const h = harness(w);
    h.failAdmission(new Error('Slack membership unavailable'));
    await h.pass();
    expect(h.events).toEqual(['record:queued']);
    expect(h.recorded.get(11)).toMatchObject({ outcome: 'queued' });
    h.failAdmission(null);
    h.later();
    await h.pass();
    expect(h.events).toEqual([
      'record:queued',
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
  });

  it('refuses a queued mention whose merge request merged before the next pass, once', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    // Merged before the next poll: no open task merge request is left, and
    // GitLab lists the To-Do no more.
    w.rows = new Map([[3, 'merged']]);
    w.todos = [];
    h.later();
    await h.pass();
    expect(h.events.slice(2)).toEqual(['record:refused_scope', 'reply:scope', 'done:11']);
    // Answered: no later pass reads anything for it.
    h.later();
    await h.pass();
    expect(h.events).toHaveLength(5);
  });

  it('refuses a queued mention whose comment is gone, once', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    w.todos = [];
    w.authors = new Map();
    h.later();
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy', 'record:failed', 'done:11']);
  });

  it('closes a queued mention whose author edited the bot out, and reads it no more', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    // The author edited the bot's name out; GitLab lists the To-Do no more.
    w.bodies = new Map([[99, '@team please rename it']]);
    w.todos = [];
    h.later();
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy', 'record:done', 'done:11']);
    expect(h.recorded.get(11)).toMatchObject({ outcome: 'done' });
    const reads = h.pages.length;
    h.later();
    await h.pass();
    expect(h.events).toHaveLength(4);
    expect(h.pages).toHaveLength(reads);
    // A fresh group mention records nothing.
    const fresh = harness(world({ bodies: new Map([[99, '@team please rename it']]) }));
    await fresh.pass();
    expect(fresh.events).toEqual(['done:11']);
    expect(fresh.recorded.size).toBe(0);
  });

  it('admits a mention at the end of a long comment, and keeps it in the prompt', async () => {
    const body = `HEAD_OF_THE_LOG ${'step ok\n'.repeat(3000)}@group_bot fix the failing step`;
    const h = harness(world({ bodies: new Map([[99, body]]) }));
    await h.pass();
    expect(h.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
    const prompt = h.admitted[0]!.prompt;
    expect(prompt).toContain('HEAD_OF_THE_LOG');
    expect(prompt).toMatch(/\[… \d+ characters cut\]/);
    expect(prompt).toContain('@group_bot fix the failing step\n```');
  });

  it("refuses with the authority reply when the requester's authority refuses, and with the unavailable reply otherwise", async () => {
    for (const [authority, outcome, refusal, reason] of [
      [true, 'refused_authority', 'authority', 'authorization_revoked'],
      [false, 'failed', 'unavailable', 'authorization_revoked'],
      // A used-up budget names itself, so the requester does not ask Slack in vain.
      [false, 'failed', 'budget', 'channel_budget_exhausted'],
      [false, 'failed', 'budget', 'workspace_budget_exhausted'],
    ] as const) {
      const h = harness(world({ admission: { outcome: 'refused', reason, authority } }));
      await h.pass();
      expect(h.events).toEqual([
        'record:queued',
        'admit:refused',
        `record:${outcome}`,
        `reply:${refusal}`,
        'done:11',
      ]);
    }
  });

  it('only marks a recorded To-Do done, and answers a comment-less To-Do with nothing', async () => {
    const h = harness(
      world({
        todos: [
          { id: 11, iid: 3, note: 99 },
          { id: 12, iid: 3 },
        ],
      }),
    );
    h.recorded.set(11, { outcome: 'admitted', noteId: 99, runId: RUN });
    await h.pass();
    expect(h.events).toEqual(['done:11', 'record:failed', 'done:12']);
  });

  it('reads the To-Dos at most once a minute, and not without an open task merge request', async () => {
    const h = harness(world({ admission: { outcome: 'busy', reason: 'task_busy' } }));
    await h.pass();
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    h.later();
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy', 'record:queued', 'admit:busy']);
    const idle = harness(world({ rows: new Map() }));
    await idle.pass();
    expect(idle.events).toEqual([]);
  });

  it('reads the To-Dos through a channel that still holds a shared instance, passing over one that gave it up', async () => {
    // The channel that gave GitLab up comes first (its task merge request
    // was read last), on every pass; the To-Dos are read through the other.
    for (const holds of [false, 'fails'] as const) {
      const h = harness(
        world({
          admission: { outcome: 'busy', reason: 'task_busy' },
          channels: [
            { taskKey: STALE_KEY, holds },
            { taskKey: TASK_KEY, holds: true },
            { taskKey: STALE_KEY, holds },
          ],
        }),
      );
      await h.pass();
      expect(h.held, String(holds)).toEqual(['CSTALE', 'CCHAN']);
      expect(h.todoReads, String(holds)).toEqual([20, 20]);
      expect(h.events, String(holds)).toEqual(['record:queued', 'admit:busy']);
      h.later();
      await h.pass();
      expect(h.held, String(holds)).toEqual(['CSTALE', 'CCHAN', 'CSTALE', 'CCHAN']);
      expect(h.events.slice(2), String(holds)).toEqual(['record:queued', 'admit:busy']);
    }
    // No channel holds it: no To-Do is read.
    const none = harness(world({ channels: [{ taskKey: STALE_KEY, holds: false }] }));
    await none.pass();
    expect(none.todoReads).toEqual([]);
    expect(none.events).toEqual([]);
  });

  it("refuses another bot user's task merge request on the same host, never with its credential", async () => {
    const h = harness(world({ rowAssignment: OTHER, owners: new Map([[OTHER, OWN + 1]]) }));
    await h.pass();
    expect(h.events).toEqual(['record:refused_scope', 'reply:scope', 'done:11']);
    expect(h.admitted).toEqual([]);
  });

  it('leaves a To-Do to the assignment of the same token user whose merge request it is', async () => {
    const h = harness(world({ rowAssignment: OTHER }));
    await h.pass();
    expect(h.events).toEqual([]);
    expect(h.recorded.size).toBe(0);
  });

  it('keeps the To-Do pending when the discussions are cut or past the pages searched', async () => {
    for (const discussions of ['cut', 'notes_cut', 'endless'] as const) {
      const h = harness(world({ discussions }));
      await h.pass();
      expect(h.events, discussions).toEqual([]);
      expect(h.recorded.size).toBe(0);
      expect(h.pages).toEqual(
        discussions === 'endless' ? Array.from({ length: 50 }, (_, i) => i + 1) : [1],
      );
    }
    // Conclusively absent: recorded as failed, the To-Do closed.
    const absent = harness(world({ authors: new Map() }));
    await absent.pass();
    expect(absent.events).toEqual(['record:failed', 'done:11']);
  });

  it('reads a discussion page past the size bound again in smaller pages, and keeps the To-Do pending for one discussion past it', async () => {
    // Discussion 3 fits only alone; the comment's is the 26th.
    const h = harness(world({ paged: { before: 25, bound: { index: 3, fits: 1 } } }));
    await h.pass();
    expect(h.discussionReads).toEqual([
      '1/20',
      '1/5',
      '1/1',
      '2/1',
      '3/1',
      '4/1',
      '5/1',
      '2/5',
      '3/5',
      '4/5',
      '2/20',
    ]);
    expect(h.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
    // The comment in the smaller pages: no later page is read.
    const near = harness(world({ paged: { before: 2, bound: { index: 0, fits: 5 } } }));
    await near.pass();
    expect(near.discussionReads).toEqual(['1/20', '1/5']);
    expect(near.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
    // A single discussion past the bound: nothing recorded, and the next pass reads it again.
    const huge = harness(world({ paged: { before: 25, bound: { index: 3, fits: 0 } } }));
    await huge.pass();
    expect(huge.discussionReads).toEqual(['1/20', '1/5', '1/1', '2/1', '3/1', '4/1']);
    expect(huge.events).toEqual([]);
    expect(huge.recorded.size).toBe(0);
    huge.later();
    await huge.pass();
    expect(huge.discussionReads.slice(6)).toEqual(['1/20', '1/5', '1/1', '2/1', '3/1', '4/1']);
    // No more discussions after a small page: conclusively absent.
    const absent = harness(
      world({ authors: new Map(), paged: { before: 7, bound: { index: 6, fits: 1 } } }),
    );
    await absent.pass();
    expect(absent.discussionReads).toEqual(['1/20', '1/5', '2/5', '6/1', '7/1', '8/1']);
    expect(absent.events).toEqual(['record:failed', 'done:11']);
  });

  it('refuses a mention on a merge request GitLab answers as closed or merged, before any run', async () => {
    for (const liveState of ['closed', 'merged']) {
      const h = harness(world({ liveState }));
      await h.pass();
      expect(h.events, liveState).toEqual(['record:refused_scope', 'reply:scope', 'done:11']);
      expect(h.admitted).toEqual([]);
      // The scope refusal, also for a Reporter or a thread holding another project.
      for (const other of [{ access: new Map([[7, 20]]) }, { storageDir: storeWith([42, 77]) }]) {
        const refused = harness(world({ liveState, ...other }));
        await refused.pass();
        expect(refused.events, liveState).toEqual([
          'record:refused_scope',
          'reply:scope',
          'done:11',
        ]);
      }
    }
  });

  const ADMITTED = [
    'record:queued',
    'admit:started',
    'record:admitted',
    'status',
    'present',
    'done:11',
  ];

  it("admits a mention in a thread with another project's checkout or git dependency when the author is a Developer on each", async () => {
    const h = harness(
      world({
        storageDir: storeWith([42, 77], { dependencies: [78, 77] }),
        projectAccess: new Map([
          [77, 30],
          [78, 40],
        ]),
      }),
    );
    await h.pass();
    expect(h.events).toEqual(ADMITTED);
    // The merge request's project first, then each other project once.
    expect(h.memberReads).toEqual([42, 77, 78]);
    // Held only as a git dependency.
    const dependency = harness(world({ storageDir: storeWith([42], { dependencies: [78] }) }));
    await dependency.pass();
    expect(dependency.events).toEqual(ADMITTED);
    expect(dependency.memberReads).toEqual([42, 78]);
  });

  it('reads no other membership in a single-project thread', async () => {
    for (const storageDir of [storeWith([42]), undefined]) {
      const h = harness(world(storageDir ? { storageDir } : {}));
      await h.pass();
      expect(h.events).toEqual(ADMITTED);
      expect(h.memberReads).toEqual([42]);
    }
  });

  it.each<[string, Partial<World>]>([
    ['below Developer', { projectAccess: new Map([[77, 20]]) }],
    ['not a member (404)', { projectAccess: new Map([[77, 'not_found']]) }],
    ['hidden from the token (403)', { projectAccess: new Map([[77, 'forbidden']]) }],
  ])(
    'refuses a mention, before any run, when the author is %s on another project of the workspace',
    async (_, access) => {
      for (const storageDir of [storeWith([42, 77]), storeWith([42], { dependencies: [77] })]) {
        const h = harness(world({ storageDir, ...access }));
        await h.pass();
        expect(h.events).toEqual(['record:refused_access', 'reply:workspace_access', 'done:11']);
        expect(h.admitted).toEqual([]);
      }
    },
  );

  it("refuses with the access reply when the merge request's project answers 403, and stays pending on a timeout", async () => {
    const hidden = harness(world({ projectAccess: new Map([[42, 'forbidden']]) }));
    await hidden.pass();
    expect(hidden.events).toEqual(['record:refused_access', 'reply:access', 'done:11']);
    const slow = harness(world({ projectAccess: new Map([[42, 'timeout']]) }));
    await slow.pass();
    expect(slow.events).toEqual([]);
    expect(slow.recorded.size).toBe(0);
  });

  it('stops at the first project without the role', async () => {
    const h = harness(
      world({
        storageDir: storeWith([42, 77, 78]),
        projectAccess: new Map([[77, 10]]),
      }),
    );
    await h.pass();
    expect(h.events).toEqual(['record:refused_access', 'reply:workspace_access', 'done:11']);
    expect(h.memberReads).toEqual([42, 77]);
  });

  it("refuses an inactive, awaiting or someone else's membership on another project", async () => {
    for (const member of [
      { state: 'blocked' },
      { state: 'active', membership_state: 'awaiting' },
      { id: 8 },
    ]) {
      const h = harness(
        world({ storageDir: storeWith([42, 77]), projectMember: new Map([[77, member]]) }),
      );
      await h.pass();
      expect(h.events, JSON.stringify(member)).toEqual([
        'record:refused_access',
        'reply:workspace_access',
        'done:11',
      ]);
    }
    // On the merge request's own project, the access refusal comes first.
    const own = harness(
      world({
        storageDir: storeWith([42, 77]),
        projectMember: new Map([[42, { state: 'blocked' }]]),
      }),
    );
    await own.pass();
    expect(own.events).toEqual(['record:refused_access', 'reply:access', 'done:11']);
    expect(own.memberReads).toEqual([42]);
  });

  it('keeps the To-Do pending, recording nothing, when GitLab does not answer a membership read', async () => {
    for (const failure of ['timeout', 'rate_limit'] as const) {
      const h = harness(
        world({ storageDir: storeWith([42, 77]), projectAccess: new Map([[77, failure]]) }),
      );
      await h.pass();
      expect(h.events, failure).toEqual([]);
      expect(h.recorded.size).toBe(0);
      expect(h.admitted).toEqual([]);
    }
  });

  it('refuses with the unavailable reply, reading no other membership, when the workspace records are unreadable or name another host', async () => {
    const damaged = storeWith([42]);
    fs.writeFileSync(
      path.join(
        workspacePaths(damaged, createHash('sha256').update(TASK_KEY).digest('hex')).root,
        'git-deps.json',
      ),
      'not JSON',
    );
    // A state file that holds only `null`: the checkout or the git dependency records.
    const nulled = (file: string) => {
      const store = storeWith([42, 77]);
      fs.writeFileSync(
        path.join(
          workspacePaths(store, createHash('sha256').update(TASK_KEY).digest('hex')).root,
          file,
        ),
        'null',
      );
      return store;
    };
    for (const storageDir of [
      damaged,
      nulled('checkouts.json'),
      nulled('git-deps.json'),
      storeWith([42, 77], { host: 'gitlab.other.example' }),
      storeWith([42], { dependencies: [0] }),
    ]) {
      const h = harness(world({ storageDir }));
      await h.pass();
      expect(h.events).toEqual(['record:failed', 'reply:unavailable', 'done:11']);
      expect(h.memberReads).toEqual([42]);
      expect(h.admitted).toEqual([]);
    }
  });

  it("accepts only the author's own active membership", async () => {
    for (const member of [
      { state: 'blocked' },
      { state: 'ldap_blocked' },
      { state: 'awaiting' },
      { state: undefined },
      { id: 8 },
      // GitLab EE: an active account whose membership awaits approval.
      { state: 'active', membership_state: 'awaiting' },
      { membership_state: 'created' },
    ]) {
      const h = harness(world({ member }));
      await h.pass();
      expect(h.events, JSON.stringify(member)).toEqual([
        'record:refused_access',
        'reply:access',
        'done:11',
      ]);
    }
    // An active membership, where GitLab answers one: admitted.
    const active = harness(world({ member: { state: 'active', membership_state: 'active' } }));
    await active.pass();
    expect(active.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
  });

  it('reads small To-Do pages, and a page past the size bound once more with fewer', async () => {
    const h = harness(world());
    await h.pass();
    expect(h.todoReads).toEqual([20, 20]);
    const large = harness(world({ todoPages: 10 }));
    await large.pass();
    expect(large.todoReads).toEqual([20, 5, 20, 5]);
    expect(large.events).toEqual([
      'record:queued',
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
  });

  it("answers one action's To-Dos when the other's page cannot be read", async () => {
    // The unreadable action lists To-Do 11 too; the readable one lists To-Do 12.
    for (const [oversized, reads] of [
      ['mentioned', [20, 5, 20]],
      ['directly_addressed', [20, 20, 5]],
    ] as const) {
      const todo = { id: 12, iid: 3, note: 99 };
      const h = harness(
        world({
          oversized,
          todos: oversized === 'mentioned' ? [{ id: 11, iid: 3, note: 99 }] : [todo],
          addressed: oversized === 'mentioned' ? [todo] : [{ id: 11, iid: 3, note: 99 }],
        }),
      );
      await h.pass();
      expect(h.todoReads, oversized).toEqual(reads);
      expect(h.events, oversized).toEqual([
        'record:queued',
        'admit:started',
        'record:admitted',
        'status',
        'present',
        'done:12',
      ]);
    }
  });

  it('answers the queued mentions when no To-Do page can be read', async () => {
    const w = world({ admission: { outcome: 'busy', reason: 'task_busy' } });
    const h = harness(w);
    await h.pass();
    expect(h.events).toEqual(['record:queued', 'admit:busy']);
    for (const todoPages of [2, 'fail'] as const) {
      // Past the bound even at the smaller page, or no answer at all.
      w.todoPages = todoPages;
      h.later();
      await h.pass();
    }
    expect(h.events.slice(2)).toEqual([
      'record:queued',
      'admit:busy',
      'record:queued',
      'admit:busy',
    ]);
    w.admission = { outcome: 'started', runId: RUN };
    h.later();
    await h.pass();
    expect(h.events.slice(-5)).toEqual([
      'admit:started',
      'record:admitted',
      'status',
      'present',
      'done:11',
    ]);
  });
});

describe("a mention run's presentation", () => {
  const log = { info: () => {}, warn: () => {}, error: () => {} } as never;
  function run(present: () => Promise<unknown>, refuseFails: Error | null = null) {
    const events: string[] = [];
    const done = presentMentionRun({
      runId: RUN,
      present: async () => {
        events.push('present');
        return present();
      },
      refuse: async (refusal) => {
        events.push(`refuse:${refusal}`);
        if (refuseFails) throw refuseFails;
      },
      log,
    });
    return { events, done };
  }

  it('replies nothing more when the run was presented', async () => {
    const { events, done } = run(async () => ({ notice: 'notice:failure', outcome: 'delivered' }));
    await done;
    expect(events).toEqual(['present']);
  });

  it('answers the comment once with the fixed refusal when the presentation fails', async () => {
    // A failed input or Slack check before the answer: unavailable.
    const failed = run(async () => {
      throw new CoordinatorError(409, 'input_source_unavailable');
    });
    await failed.done;
    expect(failed.events).toEqual(['present', 'refuse:unavailable']);
    // The requester lost the thread: the authority refusal.
    for (const error of [new AuthorityDenied(), new CoordinatorError(409, 'origin_revoked')]) {
      const denied = run(async () => {
        throw error;
      });
      await denied.done;
      expect(denied.events).toEqual(['present', 'refuse:authority']);
    }
    // Any other failure: unavailable.
    const other = run(async () => {
      throw new Error('connection reset');
    });
    await other.done;
    expect(other.events).toEqual(['present', 'refuse:unavailable']);
  });

  it('answers the comment once with the fixed refusal when the answer was withheld', async () => {
    // The requester's authorization ended after the answer was retained.
    for (const reason of ['authorization_revoked', 'origin_revoked', 'stale_owner']) {
      const withheld = run(async () => ({ outcome: 'withheld', reason }));
      await withheld.done;
      expect(withheld.events, reason).toEqual(['present', 'refuse:authority']);
    }
    const other = run(async () => ({ outcome: 'withheld', operationId: 'op', reason: 'x_gone' }));
    await other.done;
    expect(other.events).toEqual(['present', 'refuse:unavailable']);
  });

  it('keeps an answer the runtime did not send for a later pass, and ends its last attempt in the fixed refusal', async () => {
    // The tracked merge request's check failed before the POST: the answer
    // is retained again, and the reply claim stays free for its next send.
    const retried = run(async () => ({ outcome: 'unsent', final: false, reason: 'HTTP 503' }));
    await retried.done;
    expect(retried.events).toEqual(['present']);
    const last = run(async () => ({ outcome: 'unsent', final: true, reason: 'HTTP 503' }));
    await last.done;
    expect(last.events).toEqual(['present', 'refuse:unavailable']);
  });

  it('never throws when the refusal is not sent, or the run replied already', async () => {
    for (const failure of [
      new Error('this run replied on GitLab already'),
      new AnswerNotSent('the reply was not sent: readiness timed out (attempt 1 of 10)', false),
    ]) {
      const unsent = run(async () => {
        throw new Error('connection reset');
      }, failure);
      await expect(unsent.done).resolves.toBeUndefined();
      expect(unsent.events).toEqual(['present', 'refuse:unavailable']);
    }
  });
});

describe("a mention run's reply", () => {
  const log = { info: () => {}, warn: () => {}, error: () => {} } as never;
  function reply(
    error: Error | null,
    attempt: number | Error = 1,
    w: { prepare?: Error; claimed?: boolean | Error; close?: boolean } = {},
  ) {
    const events: string[] = [];
    const sent = sendMentionReply({
      runId: RUN,
      prepare: async () => {
        events.push('prepare');
        if (w.prepare) throw w.prepare;
        return async () => {
          events.push('send');
          if (error) throw error;
          return 1234;
        };
      },
      claim: async () => {
        events.push('claim');
        if (w.claimed instanceof Error) throw w.claimed;
        return w.claimed ?? true;
      },
      release: async () => {
        events.push('release');
        if (attempt instanceof Error) throw attempt;
        return attempt;
      },
      ...(w.close
        ? {
            close: async () => {
              events.push('close');
            },
          }
        : {}),
      log,
    });
    return { events, sent };
  }

  it('gives the claim back when the runtime refused the reply before its POST, for a bounded number of attempts', async () => {
    const ok = reply(null);
    expect(await ok.sent).toBe(1234);
    // Every read and check first; the claim immediately before the dispatch.
    expect(ok.events).toEqual(['prepare', 'claim', 'send']);
    // A GitLab 503 during the tracked merge request's check: nothing was sent.
    const refused = new GitlabNotSentError('merge request reply not sent: GitLab is unavailable');
    const first = reply(refused);
    const thrown = await first.sent.catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(AnswerNotSent);
    expect(thrown).toMatchObject({ final: false });
    expect(first.events).toEqual(['prepare', 'claim', 'send', 'release']);
    // The last attempt, and a final refusal, end in the fallback.
    await expect(reply(refused, MENTION_REPLY_ATTEMPTS).sent).rejects.toMatchObject({
      name: 'AnswerNotSent',
      final: true,
    });
    await expect(
      reply(new GitlabNotSentError('merge request reply not sent: it is merged', true)).sent,
    ).rejects.toMatchObject({ name: 'AnswerNotSent', final: true });
  });

  it('gives the claim back when a read or check before the dispatch fails, and never sends', async () => {
    // A database read failed: nothing went to the runtime, so the attempt
    // is counted and the claim is free for the next pass.
    const read = reply(null, 1, { prepare: new Error('connection reset') });
    await expect(read.sent).rejects.toMatchObject({ name: 'AnswerNotSent', final: false });
    expect(read.events).toEqual(['prepare', 'claim', 'release']);
    // A check that will never pass is final: the fallback follows at once.
    const stale = reply(null, 1, {
      prepare: new GitlabNotSentError('the merge request is no longer open', true),
    });
    await expect(stale.sent).rejects.toMatchObject({ name: 'AnswerNotSent', final: true });
    // A claim another send holds: nothing is sent or given back.
    const taken = reply(null, 1, { claimed: false });
    await expect(taken.sent).rejects.toThrow('this run replied on GitLab already');
    expect(taken.events).toEqual(['prepare', 'claim']);
    // A claim that could not be taken: nothing went out, nothing is counted.
    const unclaimed = reply(null, 1, { claimed: new Error('connection reset') });
    await expect(unclaimed.sent).rejects.toMatchObject({ name: 'AnswerNotSent', final: false });
    expect(unclaimed.events).toEqual(['prepare', 'claim']);
  });

  it('closes a reply without a fallback at its last attempt, so no later pass sends it', async () => {
    const refused = new GitlabNotSentError('merge request reply not sent: GitLab is unavailable');
    const early = reply(refused, 1, { close: true });
    await expect(early.sent).rejects.toMatchObject({ final: false });
    expect(early.events).toEqual(['prepare', 'claim', 'send', 'release']);
    const last = reply(refused, MENTION_REPLY_ATTEMPTS, { close: true });
    await expect(last.sent).rejects.toMatchObject({ final: true });
    expect(last.events).toEqual(['prepare', 'claim', 'send', 'release', 'close']);
  });

  it('counts a reply that failed before it went to the CLI runtime as not sent', async () => {
    const mention: GitlabMention = {
      host: HOST,
      projectId: 42,
      mrIid: 7,
      noteId: 801,
      discussionId: DISCUSSION,
      userId: 900,
      username: 'developer',
      assignmentId: INSTANCE,
      targetBranch: 'main',
    };
    const replyFailing = (dispatched: boolean, error: Error) => {
      const kinds: string[] = [];
      const mentions = new GitlabMentions({
        storageDir: os.tmpdir(),
        gitlab: async (_assignment, _host, operation, beforeSend) => {
          kinds.push(operation.kind);
          if (dispatched) beforeSend?.();
          throw error;
        },
        holds: async () => true,
        log,
      });
      const sent = sendMentionReply({
        runId: RUN,
        prepare: async () => () =>
          mentions.replyToRun(TASK_KEY, mention, { refusal: 'unavailable' }),
        claim: async () => true,
        release: async () => 1,
        log,
      });
      return { kinds, sent };
    };
    // The runtime's readiness check timed out: the request never left, so
    // the claim goes back and a later pass sends it.
    const early = replyFailing(false, new Error('tool runtime readiness timed out'));
    await expect(early.sent).rejects.toMatchObject({ name: 'AnswerNotSent', final: false });
    expect(early.kinds).toEqual(['reply_to_merge_request_discussion']);
    // Once dispatched, a lost connection is an uncertain send: the claim stays.
    const lost = new Error('connection to the isolated tool runtime failed before a response');
    await expect(replyFailing(true, lost).sent).rejects.toBe(lost);
  });

  it('keeps the claim when the reply may have reached GitLab, or the claim cannot be given back', async () => {
    const uncertain = reply(new Error('GitLab answered no ID for the reply'));
    const thrown = await uncertain.sent.catch((error: unknown) => error);
    expect(thrown).not.toBeInstanceOf(AnswerNotSent);
    expect(uncertain.events).toEqual(['prepare', 'claim', 'send']);
    const refused = new GitlabNotSentError('merge request reply not sent: GitLab is unavailable');
    const kept = reply(refused, new Error('connection reset'));
    await expect(kept.sent).rejects.toBe(refused);
    expect(kept.events).toEqual(['prepare', 'claim', 'send', 'release']);
  });
});

describe("a mention run's refusal before its first step", () => {
  const RUN_ID = '00000000-0000-4000-8000-000000000001';
  /** The actions table: `failing` inserts fail before PostgreSQL takes them. */
  function markers(failing: number) {
    const actions = new Set<string>();
    const state = { failing };
    const inserts: string[] = [];
    const warn = vi.fn();
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO native_agents.actions')) {
        inserts.push(params[2] === 'U1' ? String(params[1]) : `wrong actor: ${String(params[2])}`);
        if (state.failing > 0) {
          state.failing--;
          throw new Error('connection reset');
        }
        actions.add(String(params[1]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('SELECT action FROM native_agents.actions')) {
        const rows = (params[1] as string[])
          .filter((action) => actions.has(action))
          .map((action) => ({ action }));
        return { rows, rowCount: rows.length };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const refusals = mentionRefusalMarkers({
      pool: { query } as never,
      log: { info() {}, warn, error() {} } as never,
      delayMs: 1,
    });
    return { refusals, actions, state, inserts, warn };
  }

  it('writes its durable marker again after a transient failure', async () => {
    const m = markers(2);
    await m.refusals.record(RUN_ID, 'U1', 'workspace_access');
    expect(m.inserts).toEqual(Array(3).fill('gitlab-mention-workspace-access'));
    expect(m.actions).toEqual(new Set(['gitlab-mention-workspace-access']));
    expect(await m.refusals.read(RUN_ID)).toBe('workspace_access');
    expect(m.warn).not.toHaveBeenCalled();
  });

  it('ends the run when its marker cannot be written, and keeps nothing in memory', async () => {
    const m = markers(3);
    // The run ends before its first step, with no answer (not without its tools).
    const thrown = await m.refusals.record(RUN_ID, 'U1', 'access').catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CoordinatorError);
    expect((thrown as CoordinatorError).code).toBe(MENTION_REFUSAL_UNRECORDED);
    expect(m.inserts).toEqual(Array(3).fill('gitlab-mention-access'));
    expect(m.actions.size).toBe(0);
    expect(m.warn).toHaveBeenCalledWith(expect.stringContaining('refusal=access'));
    // A restart or a reply's preparation finds no marker, and writes none.
    expect(await m.refusals.read(RUN_ID)).toBeNull();
    expect(m.inserts).toHaveLength(3);
  });

  it('prefers the access refusal of the commented project', async () => {
    const m = markers(0);
    await m.refusals.record(RUN_ID, 'U1', 'workspace_access');
    await m.refusals.record(RUN_ID, 'U1', 'access');
    expect(await m.refusals.read(RUN_ID)).toBe('access');
    expect(m.actions).toEqual(
      new Set(['gitlab-mention-workspace-access', 'gitlab-mention-access']),
    );
  });

  it('returns null for a run that recorded no refusal', async () => {
    const m = markers(0);
    expect(await m.refusals.read(RUN_ID)).toBeNull();
    expect(m.inserts).toEqual([]);
  });
});
