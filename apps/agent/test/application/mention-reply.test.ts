/**
 * `CODING_MR_MENTIONS=on`: every GitLab reply of a mention run (its answer,
 * its cancellation or interruption notice, the fixed refusal) goes through
 * one send. Its reads and checks come first and the reply claim
 * (`gitlab-reply:<note>`) only immediately before the dispatch: a failure
 * before the dispatch gives the claim back with an attempt
 * (`gitlab-reply-unsent:<n>`), and the mention pass sends the reply again,
 * whichever run owns the Slack thread by then. One that may have reached
 * GitLab keeps the claim. The tables are an in-memory stand-in for the
 * statements the service sends (their SQL runs against PostgreSQL in T3).
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { testModel } from '../model-fixture.js';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { testConfig } from '../config-fixture.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type { NativeAgentInput, NativeAgentOptions } from '../../src/application/agent-options.js';
import { GitlabNotSentError } from '../../src/domain/publication/publish-project.js';

const HOST = 'gitlab.example.com';
const INSTANCE = 'ti_0000000000000001';
const RUN = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-0000000000aa';
/** The owner of a later Slack run in the same thread. */
const LATER_OWNER = '00000000-0000-4000-8000-0000000000bb';
const OPENED_RUN = '00000000-0000-4000-8000-000000000002';
const MR_URL = `https://${HOST}/group/app/-/merge_requests/7`;
const COMMIT = 'a'.repeat(40);
const NOTE = 801;
const mention = {
  host: HOST,
  projectId: 42,
  mrIid: 7,
  noteId: NOTE,
  discussionId: 'd'.repeat(40),
  userId: 900,
  username: 'developer',
  assignmentId: INSTANCE,
  targetBranch: 'main',
};
const accepted: NativeAgentInput = {
  installationId: 'UBOT',
  teamId: 'T1',
  channelId: 'C1',
  rootTs: '1794740012.100003',
  messageTs: '1794740012.100003',
  userId: 'U1',
  authorBotId: null,
  eventId: `gitlab-mention:${HOST}:${NOTE}`,
  text: 'Please fix the test.',
  canonicalText: 'Please fix the test.',
  mention,
};
const TASK_KEY = buildTaskKey(accepted);
const ANSWER = 'Fixed the failing test.';
/** The authority refusal, with the run's commit on the merge request. */
const REFUSAL_WITH_COMMIT =
  "I can't take this change on with the access of the request that opened this merge request. Ask in its Slack thread." +
  `\n\nPushed https://${HOST}/group/app/-/commit/${COMMIT}.`;

/**
 * A read before the dispatch that fails; `footer`: the answer delivery's
 * read of the Slack footer's stop and resume markers.
 */
type Read = 'merge_request' | 'marker' | 'publications' | 'footer';
/** What the runtime does with a reply: sends it, refuses it before its POST, or loses it after. */
type Runtime = 'sent' | 'not_run' | 'lost';
/** The kind of reply the presentation sends. */
type Kind = 'answer' | 'notice' | 'refusal';

function setup(kind: Kind) {
  const actions = new Set<string>(['model:test']);
  if (kind === 'notice') actions.add('cancel');
  const state = {
    // A refusal: a later Slack run took the thread after the answer was
    // retained, so the answer is withheld (`stale_owner`).
    taskOwner: kind === 'refusal' ? LATER_OWNER : OWNER,
    delivery: kind === 'notice' ? null : ('retained' as string | null),
    /** Reads that fail, each once. */
    failing: new Set<Read>(),
    runtime: [] as Runtime[],
    /** The mention's recorded outcome (`admitted` until its reply settles it). */
    mention: 'admitted' as string,
    /** Inserts of the reply claim that fail before PostgreSQL takes it. */
    claimFails: 0,
  };
  const replies: string[] = [];
  const unsent = () => [...actions].filter((a) => a.startsWith('gitlab-reply-unsent:'));
  const claimed = () => actions.has(`gitlab-reply:${NOTE}`);
  const fail = (read: Read) => {
    if (!state.failing.delete(read)) return;
    throw new Error(`${read} read failed: connection reset`);
  };
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const none = { rows: [], rowCount: 0 };
    const one = (row: Record<string, unknown> = {}) => ({ rows: [row], rowCount: 1 });
    if (sql.includes("p.action='preempted'")) return none;
    if (sql.includes('SELECT * FROM native_agents.requests WHERE run_id=$1'))
      return params[0] === RUN
        ? one({
            run_id: RUN,
            task_key: TASK_KEY,
            owner: OWNER,
            accepted,
            execution_policy_hash: 'synthetic',
          })
        : none;
    if (sql.startsWith('SELECT owner FROM native_agents.tasks'))
      return one({ owner: state.taskOwner });
    // A restart's recovery: the run without its GitLab reply.
    if (sql.includes('FROM native_agents.tasks t') && sql.includes("'-infinity'"))
      return claimed() ? none : one({ run_id: RUN, owner: OWNER, actor: 'U1', mention: true });
    // The mention pass's selection (`unsentMentionRuns`), as its statement
    // says: bound to the thread's current owner, and to a retained answer
    // or an unacknowledged notice, only where it says so; an admitted
    // mention's terminal run (a retained answer or a recorded notice) also
    // without an unsent attempt, where it selects those.
    if (sql.includes("a.action LIKE 'gitlab-reply-unsent:%'")) {
      const ownerBound = /r\.owner\s*=\s*t\.owner/.test(sql);
      // Every unsent attempt's run bound to its own retained answer.
      const retainedOrNotice = /d\.run_id\s*=\s*r\.run_id[^)]*d\.outcome='retained'/.test(sql);
      const notice = ['notice:mention-cancel', 'notice:failure'].some(
        (n) => actions.has(n) && !actions.has(`ack:${n}`),
      );
      const acked = [...actions].some((a) => a.startsWith('ack:notice:'));
      const terminal =
        sql.includes('FROM native_agents.gitlab_mentions m') &&
        state.mention === 'admitted' &&
        (state.delivery === 'retained' ||
          ['notice:mention-cancel', 'notice:failure'].some((n) => actions.has(n)));
      const selected =
        (unsent().length > 0 || terminal) &&
        !claimed() &&
        (!ownerBound || state.taskOwner === OWNER) &&
        (retainedOrNotice
          ? (state.delivery === 'retained' &&
              !['cancel', 'notice:failure', 'notice:cancel'].some((a) => actions.has(a))) ||
            notice
          : !acked);
      return selected ? one({ run_id: RUN, owner: OWNER, actor: 'U1' }) : none;
    }
    // A notice whose reply never reached GitLab (`unsentMentionNotice`):
    // given back with an attempt, or, where the statement says so, any
    // whose claim nothing took.
    if (sql.includes("action LIKE 'gitlab-reply:%' OR action=$2"))
      return (!sql.includes('gitlab-reply-unsent:%') || unsent().length) &&
        !claimed() &&
        !actions.has(params[1] as string)
        ? one()
        : none;
    if (sql.includes('UPDATE native_agents.gitlab_mentions SET outcome=$2')) {
      if (state.mention !== 'admitted') return none;
      state.mention = params[1] as string;
      return one();
    }
    if (sql.includes("action IN ($2,'outstanding:length','outstanding:no_answer')")) {
      fail('footer');
      return none;
    }
    if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
      return actions.has('cancel') ? one() : none;
    if (sql.includes("action LIKE 'model:%'")) return one({ action: 'model:test' });
    if (sql.includes('native_agents.release_mention_reply')) {
      if (!actions.delete(params[1] as string)) return one({ attempt: null });
      const attempt = unsent().length + 1;
      actions.add(`gitlab-reply-unsent:${attempt}`);
      return one({ attempt });
    }
    if (sql.includes('INSERT INTO native_agents.actions')) {
      const action = params[1] as string;
      if (action === `gitlab-reply:${NOTE}` && state.claimFails > 0) {
        state.claimFails--;
        throw new Error('connection terminated unexpectedly');
      }
      if (actions.has(action)) return none;
      actions.add(action);
      if (
        action === `gitlab-reply:${NOTE}` &&
        /SET outcome='withheld'[\s\S]*d\.outcome='retained'/.test(sql) &&
        state.delivery === 'retained'
      )
        state.delivery = 'withheld';
      return one({ run_id: RUN, action });
    }
    // The fixed refusal a run recorded before its first step.
    if (sql.includes('SELECT action FROM native_agents.actions WHERE run_id=$1 AND action = ANY')) {
      fail('marker');
      const rows = (params[1] as string[])
        .filter((action) => actions.has(action))
        .map((action) => ({ action }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1'))
      return state.delivery ? one() : none;
    if (sql.includes("SET outcome='uncertain'")) {
      if (state.delivery !== 'retained') return none;
      state.delivery = 'uncertain';
      return one({
        run_id: RUN,
        operation_id: '00000000-0000-4000-8000-0000000000cc',
        text: ANSWER,
        sha256: 'b'.repeat(64),
        bytes: ANSWER.length,
      });
    }
    for (const [from, to] of [
      ['uncertain', 'retained'],
      ['uncertain', 'delivered'],
    ] as const)
      if (sql.includes(`SET outcome='${to}'`) && sql.includes(`outcome='${from}'`)) {
        if (state.delivery !== from) return none;
        state.delivery = to;
        return one({ run_id: RUN });
      }
    if (sql.includes("SET outcome='withheld' WHERE run_id=$1 AND outcome=$2")) {
      if (state.delivery !== params[1]) return none;
      state.delivery = 'withheld';
      return one({ run_id: RUN });
    }
    if (sql.includes('FROM native_agents.deliveries'))
      return state.delivery ? one({ outcome: state.delivery }) : none;
    if (sql.includes('FROM native_agents.publications')) {
      fail('publications');
      return {
        rows: [
          {
            run_id: RUN,
            project: 'group/app',
            outcome: 'confirmed',
            evidence: {
              project: 'group/app',
              branch: 'support-agent/0123',
              commit: COMMIT,
              mrUrl: MR_URL,
            },
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM native_agents.merge_requests')) {
      fail('merge_request');
      return one({
        host: HOST,
        project_id: '42',
        mr_iid: 7,
        task_key: TASK_KEY,
        assignment_id: INSTANCE,
        canonical_path: 'group/app',
        mr_url: MR_URL,
        source_branch: 'support-agent/0123456789abcdef',
        target_branch: 'main',
        opened_run_id: OPENED_RUN,
        status: 'open',
        draft: false,
        pipeline_status: null,
        user_notes_count: 1,
        watch_text: 'Working on a GitLab comment by @developer.',
        status_ts: '1794740012.100004',
        status_sha256: null,
        updated_at: new Date(),
      });
    }
    return none;
  });
  const replyToRun = vi.fn(
    async (_taskKey: string, _m: unknown, reply: { refusal?: string; body?: string }) => {
      const runtime = state.runtime.shift() ?? 'sent';
      if (runtime === 'not_run')
        throw new GitlabNotSentError('the reply was not sent: tool runtime readiness timed out');
      if (runtime === 'lost')
        throw new Error('connection to the isolated tool runtime failed before a response');
      replies.push(reply.refusal ? `refusal:${reply.refusal}` : (reply.body ?? ''));
      return 802;
    },
  );
  const watch = {
    poller: { pass: vi.fn(async () => {}), reads: () => false },
    status: { pass: vi.fn(async () => {}), update: vi.fn(async () => {}) },
    mentions: {
      replyToRun,
      // The mention pass: here only its resend of unsent replies.
      pass: vi.fn(async (hooks: { resend(): Promise<void> }) => hooks.resend()),
    } as Record<string, unknown> | undefined,
    holds: async () => true,
  };
  const sweep: { after?: (provider: unknown) => Promise<void> } = {};
  const agent = createNativeAgentService({
    pool: { options: { max: 10 }, connect: vi.fn(), query } as unknown as Pool,
    log: { info() {}, warn: (m: string) => process.env.DEBUG_MR && console.log(m), error() {} },
    storage: {
      getStore: async () => ({ getWorkflowRunById: async () => null }),
    } as unknown as PostgresStore,
    configuration: async () =>
      testConfig({
        teamId: 'T1',
        channelId: 'C1',
        installation: { botId: 'B1' },
        admission: { global: 5, perThread: 1 },
        maxInferenceInvocations: 4,
      }),
    authority: vi.fn(async () => {}),
    bindModel: (selection: never) => testModel('http://unused', 'synthetic', selection),
    instructions: 'Synthetic',
    services: vi.fn(),
    channelInstructions: async () => '',
    limits: { outputTokens: 100, maxSteps: 2, timeoutMs: 1000 },
    send: vi.fn(async () => ({ ts: '1794740012.100009' })),
    sandboxSweepMs: 1,
    coding: {
      sandbox: {
        provider: {},
        pass: async (after: (provider: unknown) => Promise<void>) => {
          sweep.after = after;
        },
      },
      watch,
    },
  } as unknown as NativeAgentOptions);
  return {
    agent,
    state,
    actions,
    replies,
    replyToRun,
    watch,
    unsent,
    claimed,
    /** A restart: it presents the run, which took no GitLab reply. */
    recover: () => agent.recoverInterrupted(),
    /** The mention pass after the sandbox sweep: it sends unsent replies again. */
    pass: async () => {
      await vi.waitFor(() => expect(sweep.after).toBeDefined(), { interval: 1 });
      await sweep.after!({});
    },
  };
}

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

function start(kind: Kind) {
  const h = setup(kind);
  close = () => h.agent.close();
  return h;
}

it('sends an unsent reply again after a later Slack run took the thread, as the fixed refusal', async () => {
  const h = start('answer');
  h.state.runtime.push('not_run');
  await h.recover();
  expect(h.unsent()).toEqual(['gitlab-reply-unsent:1']);
  expect(h.state.delivery).toBe('retained');
  // The requester starts another run in the thread: it owns the thread now.
  h.state.taskOwner = LATER_OWNER;
  await h.pass();
  // The stale run's answer is withheld; the comment gets the refusal, with
  // the run's commit on the merge request.
  expect(h.state.delivery).toBe('withheld');
  expect(h.replies).toEqual([REFUSAL_WITH_COMMIT]);
  expect(h.claimed()).toBe(true);
});

it.each(['answer', 'notice', 'refusal'] as const)(
  'gives the %s reply claim back with an attempt after any failure before the dispatch, and keeps it after one',
  async (kind) => {
    const before: Array<{
      name: string;
      arrange(h: ReturnType<typeof setup>): (() => void) | void;
    }> = [
      {
        name: 'merge request read',
        arrange: (h) => void h.state.failing.add('merge_request'),
      },
      {
        name: kind === 'refusal' ? 'publication read' : 'refusal marker read',
        arrange: (h) => void h.state.failing.add(kind === 'refusal' ? 'publications' : 'marker'),
      },
      { name: 'runtime not_run', arrange: (h) => void h.state.runtime.push('not_run') },
      {
        name: 'mentions off',
        arrange: (h) => {
          const mentions = h.watch.mentions;
          h.watch.mentions = undefined;
          // Back on for the next pass.
          return () => {
            h.watch.mentions = mentions;
          };
        },
      },
    ];
    for (const failure of before) {
      const h = start(kind);
      const restore = failure.arrange(h);
      await h.recover();
      if (failure.name.endsWith(' read')) expect(h.replyToRun, failure.name).not.toHaveBeenCalled();
      expect(h.replies, failure.name).toEqual([]);
      expect(h.claimed(), failure.name).toBe(false);
      expect(h.unsent(), failure.name).toEqual(['gitlab-reply-unsent:1']);
      if (kind === 'answer') expect(h.state.delivery, failure.name).toBe('retained');
      if (kind === 'refusal') expect(h.state.delivery, failure.name).toBe('withheld');
      restore?.();
      await h.pass();
      expect(h.replies, failure.name).toHaveLength(1);
      if (kind === 'answer') {
        expect(h.replies, failure.name).toEqual([ANSWER]);
        expect(h.state.delivery, failure.name).toBe('delivered');
      }
      expect(h.claimed(), failure.name).toBe(true);
      if (kind === 'refusal') {
        expect(h.replies, failure.name).toEqual([REFUSAL_WITH_COMMIT]);
        await h.pass();
        expect(h.replies, failure.name).toEqual([REFUSAL_WITH_COMMIT]);
      }
      await h.agent.close();
    }
    // Lost after the dispatch: it may have reached GitLab, so the claim
    // stays and nothing is sent again.
    const lost = start(kind);
    lost.state.runtime.push('lost');
    await lost.recover();
    expect(lost.replyToRun).toHaveBeenCalledOnce();
    expect(lost.claimed()).toBe(true);
    expect(lost.unsent()).toEqual([]);
    await lost.pass();
    expect(lost.replyToRun).toHaveBeenCalledOnce();
    expect(lost.replies).toEqual([]);
  },
);

it.each(['answer', 'notice'] as const)(
  'sends the %s again on the next pass when PostgreSQL failed to take its reply claim',
  async (kind) => {
    const h = start(kind);
    h.state.claimFails = 1;
    await h.recover();
    // Nothing went to the runtime, and no attempt was counted: the answer is
    // retained again, the notice unacknowledged.
    expect(h.replyToRun).not.toHaveBeenCalled();
    expect(h.claimed()).toBe(false);
    expect(h.unsent()).toEqual([]);
    if (kind === 'answer') expect(h.state.delivery).toBe('retained');
    expect(h.state.mention).toBe('admitted');
    // The next pass picks the admitted mention's terminal run and sends its
    // reply once.
    await h.pass();
    expect(h.replies).toHaveLength(1);
    if (kind === 'answer') {
      expect(h.replies).toEqual([ANSWER]);
      expect(h.state.delivery).toBe('delivered');
    } else expect(h.replies[0]).toContain('This run was stopped before it answered');
    expect(h.claimed()).toBe(true);
    expect(h.state.mention).toBe('done');
    await h.pass();
    expect(h.replyToRun).toHaveBeenCalledOnce();
  },
);

it("sends a mention run's answer without reading the Slack footer's markers", async () => {
  const h = start('answer');
  // A read of the stop and resume markers would fail once.
  h.state.failing.add('footer');
  await h.recover();
  // Its sender takes the text only: the answer goes out, never left
  // uncertain before its reply claim.
  expect(h.replies).toEqual([ANSWER]);
  expect(h.claimed()).toBe(true);
  expect(h.state.delivery).toBe('delivered');
  expect(h.state.failing.has('footer')).toBe(true);
});

it.each([
  ['gitlab-mention-workspace-access', 'workspace_access', 'refused_access'],
  ['gitlab-mention-access', 'access', 'refused_access'],
  ['gitlab-mention-unavailable', 'unavailable', 'failed'],
] as const)(
  'sends the fixed refusal a run recorded before its first step (%s) in place of its answer, once',
  async (marker, refusal, outcome) => {
    for (const kind of ['answer', 'notice'] as const) {
      const h = start(kind);
      h.actions.add(marker);
      await h.recover();
      expect(h.replies, kind).toEqual([`refusal:${refusal}`]);
      expect(h.claimed(), kind).toBe(true);
      expect(h.state.mention, kind).toBe(outcome);
      // A restart and a later pass send nothing more.
      await h.recover();
      await h.pass();
      expect(h.replyToRun, kind).toHaveBeenCalledOnce();
      await h.agent.close();
    }
  },
);

it('sends the fixed access refusal again after a send that never reached GitLab, and settles once', async () => {
  const h = start('answer');
  h.actions.add('gitlab-mention-workspace-access');
  h.state.runtime.push('not_run');
  await h.recover();
  expect(h.replies).toEqual([]);
  expect(h.unsent()).toEqual(['gitlab-reply-unsent:1']);
  expect(h.state.mention).toBe('admitted');
  await h.pass();
  expect(h.replies).toEqual(['refusal:workspace_access']);
  expect(h.state.mention).toBe('refused_access');
  await h.pass();
  expect(h.replies).toEqual(['refusal:workspace_access']);
});

it.each([
  [['gitlab-mention-unavailable', 'gitlab-mention-access'], 'access'],
  [['gitlab-mention-workspace-access', 'gitlab-mention-access'], 'access'],
  [['gitlab-mention-unavailable', 'gitlab-mention-workspace-access'], 'workspace_access'],
  [
    ['gitlab-mention-unavailable', 'gitlab-mention-workspace-access', 'gitlab-mention-access'],
    'access',
  ],
] as const)(
  'sends one refusal by priority when a resumed run recorded %j: %s',
  async (markers, refusal) => {
    const h = start('answer');
    for (const marker of markers) h.actions.add(marker);
    await h.recover();
    expect(h.replies).toEqual([`refusal:${refusal}`]);
    expect(h.state.mention).toBe('refused_access');
  },
);

it('presents a run that ended on an undurable refusal with the fixed interruption notice after a restart, never model text', async () => {
  // The run ended before its first step (`mention_refusal_unrecorded`): no
  // answer retained, no refusal marker, no cancellation.
  const h = start('notice');
  h.actions.delete('cancel');
  expect(h.state.delivery).toBeNull();
  await h.recover();
  expect(h.replies).toHaveLength(1);
  expect(h.replies[0]).toMatch(
    /^This run stopped before it could answer, and it does not restart\. /,
  );
  expect(h.replies[0]).not.toContain(ANSWER);
  expect(h.claimed()).toBe(true);
  // Settled as any interrupted run's reply.
  expect(h.state.mention).toBe('done');
  // A restart and a later pass send nothing more.
  await h.recover();
  await h.pass();
  expect(h.replyToRun).toHaveBeenCalledOnce();
});
