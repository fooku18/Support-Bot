/**
 * `CODING_MR_MENTIONS=on`: the mention pass's decisions on the To-Dos of the
 * channel token's user. The tables are an in-memory stand-in for the
 * statements the pass sends (their SQL runs against PostgreSQL in T3
 * `application`): one outcome per To-Do, recorded before a refusal is sent
 * and before the To-Do is marked done; a busy thread leaves it pending.
 */
import { describe, expect, it } from 'vitest';
import {
  GitlabMentions,
  MENTION_PASS_MS,
  type GitlabMentionHooks,
  type MentionAdmission,
} from '../../src/application/bindings/gitlab-mentions.js';
import type { AssignedGitlab } from '../../src/application/bindings/task-completion.js';
import type { GitlabMention } from '../../src/domain/publication/mentions.js';
import type { ValidatedGitlabArgs } from '../../src/integrations/gitlab/gitlab-operations.js';

const HOST = 'gitlab.example.com';
const TASK_KEY = 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100';
const INSTANCE = 'ti_0000000000000001';
const RUN = '00000000-0000-4000-8000-000000000001';
const OWN = 500;
const DISCUSSION = 'd'.repeat(40);
const mrUrl = (iid: number) => `https://${HOST}/group/app/-/merge_requests/${iid}`;

interface World {
  todos: Array<{ id: number; iid: number; note?: number }>;
  /** Merge requests with an open task record, by IID (with its status). */
  rows: Map<number, 'open' | 'merged'>;
  /** The note's author per note ID. */
  authors: Map<number, { id: number; username: string }>;
  /** Access level per user ID; absent: not a member (404). */
  access: Map<number, number>;
  admission: MentionAdmission;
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
  const recorded = new Map<
    number,
    { outcome: string; noteId: number | null; runId: string | null }
  >();
  const admitted: Array<{ mention: GitlabMention; prompt: string }> = [];
  const statuses: string[] = [];
  const db: GitlabMentionHooks['db'] = {
    query: (async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT DISTINCT ON'))
        return {
          rows: [...w.rows].some(([, status]) => status === 'open')
            ? [{ host: HOST, assignment_id: INSTANCE, task_key: TASK_KEY }]
            : [],
        };
      if (sql.includes('SELECT todo_id, outcome'))
        return {
          rows: (params[1] as number[])
            .filter((id) => recorded.has(id))
            .map((id) => ({ todo_id: String(id), outcome: recorded.get(id)!.outcome })),
        };
      if (sql.includes('INSERT INTO native_agents.gitlab_mentions')) {
        const [, todoId, noteId, , , outcome, runId] = params as [
          string,
          number,
          number | null,
          number,
          number,
          string,
          string | null,
        ];
        if (recorded.has(todoId)) return { rows: [], rowCount: 0 };
        recorded.set(todoId, { outcome, noteId, runId });
        events.push(`record:${outcome}`);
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
                  assignment_id: INSTANCE,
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
    expect(assignment).toEqual({ teamId: 'TTEAM', channelId: 'CCHAN', instanceId: INSTANCE });
    expect(host).toBe(HOST);
    const kind = operation.kind;
    switch (operation.kind) {
      case 'list_todos':
        return ok(
          kind,
          operation.action === 'mentioned'
            ? w.todos.map((todo) => ({
                id: todo.id,
                action_name: 'mentioned',
                target_type: 'MergeRequest',
                target_url: `${mrUrl(todo.iid)}${todo.note ? `#note_${todo.note}` : ''}`,
                project: { id: 42 },
                target: { id: 1000 + todo.iid, iid: todo.iid, project_id: 42 },
              }))
            : [],
        );
      case 'get_merge_request_discussions':
        return ok(
          kind,
          [...w.authors].map(([id, author]) => ({
            id: DISCUSSION,
            individual_note: false,
            notes: [{ id, body: `@bot rename it (${id})`, system: false, author }],
          })),
        );
      case 'get_current_user':
        return ok(kind, { id: OWN, username: 'group_bot' });
      case 'get_project_member': {
        const level = w.access.get(operation.user_id);
        return level === undefined
          ? ({ ok: false, operation: kind, errorCategory: 'not_found', error: '404' } as never)
          : ok(kind, { id: operation.user_id, access_level: level, state: 'active' });
      }
      case 'get_merge_request':
        return ok(kind, { iid: 3, title: 'Fix it', description: 'The description.' });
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
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const mentions = new GitlabMentions({
    storageDir: '/nonexistent-coding-store',
    gitlab,
    log: log as never,
    now: () => clock,
  });
  const hooks: GitlabMentionHooks = {
    db,
    admit: async (_row, mention, prompt) => {
      admitted.push({ mention, prompt });
      events.push(`admit:${w.admission.outcome}`);
      return w.admission;
    },
    status: async (_row, text) => {
      statuses.push(text);
    },
    halted: () => false,
  };
  return {
    events,
    recorded,
    admitted,
    statuses,
    pass: () => mentions.pass(hooks),
    later: () => {
      clock += MENTION_PASS_MS;
    },
  };
}

describe('the GitLab mention pass', () => {
  it('admits a run for a developer, records it, then marks the To-Do done', async () => {
    const h = harness(world());
    await h.pass();
    expect(h.events).toEqual(['admit:started', 'record:admitted', 'done:11']);
    expect(h.recorded.get(11)).toEqual({ outcome: 'admitted', noteId: 99, runId: RUN });
    expect(h.admitted[0]!.mention).toEqual({
      host: HOST,
      projectId: 42,
      mrIid: 3,
      noteId: 99,
      discussionId: DISCUSSION,
      userId: 7,
      username: 'dev',
      assignmentId: INSTANCE,
    });
    expect(h.admitted[0]!.prompt).toContain('Note 99 by @dev (the comment you answer)');
    expect(h.statuses).toEqual(['A GitLab comment by @dev asked for a change; working on it.']);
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

  it('leaves the To-Do pending while the thread is busy', async () => {
    const h = harness(world({ admission: { outcome: 'busy', reason: 'task_busy' } }));
    await h.pass();
    expect(h.events).toEqual(['admit:busy']);
    expect(h.recorded.size).toBe(0);
  });

  it("refuses with the authority reply when the requester's authority refuses, and with the unavailable reply otherwise", async () => {
    for (const [authority, outcome, refusal] of [
      [true, 'refused_authority', 'authority'],
      [false, 'failed', 'unavailable'],
    ] as const) {
      const h = harness(
        world({ admission: { outcome: 'refused', reason: 'authorization_revoked', authority } }),
      );
      await h.pass();
      expect(h.events).toEqual([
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
    expect(h.events).toEqual(['admit:busy']);
    h.later();
    await h.pass();
    expect(h.events).toEqual(['admit:busy', 'admit:busy']);
    const idle = harness(world({ rows: new Map() }));
    await idle.pass();
    expect(idle.events).toEqual([]);
  });
});
