/**
 * `CODING_MR_MENTIONS=on`: a mention run whose presentation failed answers
 * its comment once with the fixed refusal. The tables are an in-memory
 * stand-in for the statements the service sends (their SQL runs against
 * PostgreSQL in T3): the refusal's reply claim withholds a retained answer,
 * a restart presents an interrupted mention run however late, and the merge
 * request's status line shows the confirmed refusal.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';

const HOST = 'gitlab.example.com';
const TASK_KEY = 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100';
const INSTANCE = 'ti_0000000000000001';
const OWNER = '00000000-0000-4000-8000-0000000000aa';
const MENTION_RUN = '00000000-0000-4000-8000-000000000001';
const SLACK_RUN = '00000000-0000-4000-8000-000000000002';
const HOUR = 3_600_000;
const mention = {
  host: HOST,
  projectId: 42,
  mrIid: 7,
  noteId: 801,
  discussionId: 'd'.repeat(40),
  userId: 900,
  username: 'developer',
  assignmentId: INSTANCE,
  targetBranch: 'main',
};

interface Run {
  runId: string;
  mention: boolean;
  /** Hours since the run's start action. */
  startedHoursAgo: number;
}

function setup(
  w: {
    runs?: Run[];
    /** The run's answer delivery (default: retained after a transient Slack error). */
    delivery?: string | null;
    /** The run took its GitLab reply already. */
    replied?: boolean;
    mrStatus?: 'open' | 'merged';
    /** The run's publication receipts (default: none). */
    publications?: Array<{ run_id: string; outcome: string; evidence: unknown }>;
  } = {},
) {
  const runs = w.runs ?? [{ runId: MENTION_RUN, mention: true, startedHoursAgo: 1 }];
  const actions = new Set<string>(w.replied ? [`gitlab-reply:${mention.noteId}`] : []);
  const state = { delivery: w.delivery === undefined ? 'retained' : w.delivery };
  const events: string[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM native_agents.tasks t')) {
      const now = new Date(params[0] as string).getTime();
      // Six hours, except (where the statement says so) for a mention run
      // that has not taken its GitLab reply.
      const exempt =
        /WHEN r\.accepted \? 'mention' AND NOT EXISTS[\s\S]*gitlab-reply:%[\s\S]*'-infinity'/.test(
          sql,
        );
      return {
        rows: runs
          .filter(
            (run) =>
              now - (Date.now() - run.startedHoursAgo * HOUR) <= 6 * HOUR ||
              (exempt && run.mention && ![...actions].some((a) => a.startsWith('gitlab-reply:'))),
          )
          .map((run) => ({ run_id: run.runId, owner: OWNER, actor: 'UREQ', mention: run.mention })),
      };
    }
    if (sql.includes('SELECT * FROM native_agents.requests WHERE run_id=$1')) {
      const run = runs.find((r) => r.runId === params[0]);
      return {
        rows: run
          ? [
              {
                run_id: run.runId,
                task_key: TASK_KEY,
                owner: OWNER,
                accepted: {
                  installationId: 'TTEAM',
                  teamId: 'TTEAM',
                  channelId: 'CCHAN',
                  rootTs: '1700000000.000100',
                  messageTs: '1700000000.000100',
                  userId: 'UREQ',
                  ...(run.mention ? { mention } : {}),
                },
              },
            ]
          : [],
      };
    }
    // The presentation fails: a transient error, the answer stays retained.
    if (sql.includes("action='cancel'")) throw new Error('connection reset');
    if (sql.includes('INSERT INTO native_agents.actions') && params[1] === `gitlab-reply:801`) {
      if (actions.has(params[1] as string)) return { rows: [], rowCount: 0 };
      actions.add(params[1] as string);
      events.push('claim');
      if (
        /UPDATE native_agents\.deliveries d SET outcome='withheld'[\s\S]*d\.outcome='retained'/.test(
          sql,
        ) &&
        state.delivery === 'retained'
      )
        state.delivery = 'withheld';
      return { rows: [{ run_id: params[0] }], rowCount: 1 };
    }
    if (sql.includes('UPDATE native_agents.gitlab_mentions')) {
      events.push(`settle:${params[1] as string}`);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM native_agents.publications')) return { rows: w.publications ?? [] };
    if (sql.includes('FROM native_agents.merge_requests'))
      return {
        rows: [
          {
            host: HOST,
            project_id: '42',
            mr_iid: 7,
            task_key: TASK_KEY,
            assignment_id: INSTANCE,
            canonical_path: 'group/app',
            mr_url: `https://${HOST}/group/app/-/merge_requests/7`,
            source_branch: 'support-agent/0123456789abcdef',
            target_branch: 'main',
            opened_run_id: SLACK_RUN,
            status: w.mrStatus ?? 'open',
            draft: false,
            pipeline_status: null,
            user_notes_count: 1,
            watch_text: 'Working on a GitLab comment by @developer.',
            status_ts: '1700000000.000200',
            status_sha256: null,
            updated_at: new Date(),
          },
        ],
      };
    return { rows: [], rowCount: 0 };
  });
  const send = vi.fn(async () => {
    events.push('slack');
    return { ts: '1700000000.000300' };
  });
  const agent = createNativeAgentService({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    pool: { query },
    send,
    coding: {
      watch: {
        poller: { pass: vi.fn(), reads: () => false },
        mentions: {
          replyToRun: vi.fn(
            async (_taskKey: string, _m: unknown, reply: { refusal?: string; body?: string }) => {
              events.push(reply.refusal ? `reply:${reply.refusal}` : `reply:body:${reply.body}`);
              return 802;
            },
          ),
        },
        status: {
          update: vi.fn(async (_mr: unknown, line: { watchText: string }) => {
            events.push(`status:${line.watchText}`);
          }),
        },
      },
    },
  } as unknown as NativeAgentOptions);
  return { agent, events, state };
}

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

it("withholds the retained answer in the refusal's reply claim, so the thread's later mentions don't wait on it", async () => {
  const { agent, events, state } = setup();
  close = () => agent.close();
  await agent.recoverInterrupted();
  expect(events.slice(0, 3)).toEqual(['claim', 'reply:unavailable', 'settle:failed']);
  expect(state.delivery).toBe('withheld');
  // The run replied already: no claim, no refusal, the answer untouched.
  const replied = setup({ replied: true });
  await replied.agent.recoverInterrupted();
  await replied.agent.close();
  expect(replied.events).toEqual([]);
  expect(replied.state.delivery).toBe('retained');
});

it('presents an interrupted mention run without its GitLab reply however late, and no other run past six hours', async () => {
  const { agent, events } = setup({
    runs: [
      { runId: MENTION_RUN, mention: true, startedHoursAgo: 7 },
      { runId: SLACK_RUN, mention: false, startedHoursAgo: 7 },
    ],
    delivery: null,
  });
  close = () => agent.close();
  await agent.recoverInterrupted();
  expect(events.slice(0, 3)).toEqual(['claim', 'reply:unavailable', 'settle:failed']);
  expect(events).not.toContain('slack');
});

it("shows the confirmed refusal on the merge request's status line, unless the merge request is no longer open", async () => {
  const { agent, events } = setup();
  close = () => agent.close();
  await agent.recoverInterrupted();
  expect(events).toEqual([
    'claim',
    'reply:unavailable',
    'settle:failed',
    'status:Replied to a GitLab comment by @developer.',
  ]);
  const merged = setup({ mrStatus: 'merged' });
  await merged.agent.recoverInterrupted();
  await merged.agent.close();
  expect(merged.events).toEqual(['claim', 'reply:unavailable', 'settle:failed']);
});

it("names the run's commit on the merge request in the fixed refusal, and the answer stays withheld", async () => {
  const MR_URL = `https://${HOST}/group/app/-/merge_requests/7`;
  const commit = 'a'.repeat(40);
  const receipt = (run_id: string, mrUrl: string) => ({
    run_id,
    outcome: 'confirmed',
    evidence: { project: 'group/app', branch: 'support-agent/0123456789abcdef', commit, mrUrl },
  });
  const { agent, events, state } = setup({ publications: [receipt(MENTION_RUN, MR_URL)] });
  close = () => agent.close();
  await agent.recoverInterrupted();
  expect(events.slice(0, 3)).toEqual([
    'claim',
    "reply:body:I can't take this change on now. Ask in the Slack thread of the request that opened this merge request." +
      `\n\nPushed https://${HOST}/group/app/-/commit/${commit}.`,
    'settle:failed',
  ]);
  expect(state.delivery).toBe('withheld');
  // A receipt of another run or another merge request: the plain refusal.
  const other = setup({
    publications: [
      receipt(SLACK_RUN, MR_URL),
      receipt(MENTION_RUN, `https://${HOST}/group/app/-/merge_requests/8`),
    ],
  });
  await other.agent.recoverInterrupted();
  await other.agent.close();
  expect(other.events.slice(0, 2)).toEqual(['claim', 'reply:unavailable']);
  // A merge request no longer open: the plain refusal, never the guarded reply.
  const merged = setup({ mrStatus: 'merged', publications: [receipt(MENTION_RUN, MR_URL)] });
  await merged.agent.recoverInterrupted();
  await merged.agent.close();
  expect(merged.events).toEqual(['claim', 'reply:unavailable', 'settle:failed']);
});
