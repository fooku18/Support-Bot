/**
 * A thread in which an earlier run read files under the old access record
 * (`input-acquire`) starts no run but a GitLab mention's, whatever asks for it.
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';
import type { GitlabMentionHooks } from '../../src/application/bindings/gitlab-mentions.js';
import { INPUT_RECORD_UNCONFIRMED } from '../../src/contracts/refusals.js';
import type { CiWatch } from '../../src/domain/publication/ci-watch.js';
import type { MergeRequestRow } from '../../src/infrastructure/storage/merge-requests.js';
import { request, RUN, setupSandboxService } from './sandbox-service-fixture.js';

afterEach(() => vi.useRealTimers());

const none = { rows: [], rowCount: 0 };
const FOLLOWUP = '00000000-0000-4000-8000-0000000000f1';

/** A thread with one earlier run; `recorded`: its files have the current record. */
function setup({ recorded = false, cron = null as string | null } = {}) {
  const hooks: { ci?: CiWatchHooks; mentions?: GitlabMentionHooks } = {};
  const budget = vi.fn(async () => {});
  const send = vi.fn(async () => ({ ts: '1794740099.000001' }));
  const skipped: string[] = [];
  let state = 'none';
  let admitted: object | undefined;
  const s = setupSandboxService(
    {
      publish: true,
      watch: {
        poller: {
          watched: () => true,
          reads: () => true,
          published: () => null,
          pass: async (given: CiWatchHooks) => void (hooks.ci = given),
        },
        maxAttempts: 3,
        recheck: vi.fn(),
        assigned: async () => true,
        holds: async () => true,
        mentions: { pass: async (given: GitlabMentionHooks) => void (hooks.mentions = given) },
        // The mention pass follows the status pass.
        status: { pass: async () => {} },
      },
    } as unknown as Partial<CodingBinding>,
    {
      send,
      query: (sql, values) => {
        if (sql.includes("a.action='input-acquire'")) {
          expect(values).toEqual([s.row.task_key]);
          return recorded ? none : { rows: [{}], rowCount: 1 };
        }
        if (sql.includes("a.action IN ('outstanding:length'")) return none;
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
          return { rows: [s.row], rowCount: 1 };
        if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id'))
          return none;
        if (
          admitted &&
          sql.startsWith('SELECT * FROM native_agents.requests WHERE run_id') &&
          values[0] !== RUN
        )
          return { rows: [admitted], rowCount: 1 };
        if (sql.startsWith("UPDATE native_agents.followups SET state='skipped'")) {
          state = 'skipped';
          skipped.push(String(values[0]));
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM native_agents.followups f JOIN')) {
          if (state !== 'pending') return none;
          const at = new Date();
          return {
            rows: [
              {
                id: FOLLOWUP,
                task_key: s.row.task_key,
                due_at: at,
                created_at: at,
                instruction: 'Check the pipeline.',
                cron,
                timezone: 'UTC',
                expires_at: new Date(at.getTime() + 7 * 86_400_000),
                occurrences: 0,
                accepted: request,
              },
            ],
            rowCount: 1,
          };
        }
        return sql.includes('native_agents.followups') ? none : null;
      },
      // The thread's current request, read again under the task lock.
      clientQuery: (sql, [run_id, task_key, , owner, accepted]) => {
        if (sql.includes('INSERT INTO native_agents.requests'))
          admitted = { run_id, task_key, owner, accepted, execution_policy_hash: 'hash' };
        return sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
          ? { rows: [s.row], rowCount: 1 }
          : null;
      },
      storage: { getStore: async () => undefined },
      options: { followups: true, followupPassMs: 1_000, budget },
    },
  );
  s.sandbox.pass.mockImplementation((async (after?: (ready: unknown) => Promise<void>) => {
    await after?.({ kind: 'fake' });
  }) as never);
  const inserted = () =>
    s.client.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO native_agents.requests'))
      .length;
  return { ...s, hooks, budget, send, skipped, inserted, due: () => (state = 'pending') };
}

const next = { ...request, eventId: 'Ev-next', messageTs: '1794740099.000002' };

it.each<[string, (s: ReturnType<typeof setup>) => Promise<unknown>]>([
  ['a mention', (s) => s.service.start(next)],
  ['an unmentioned reply', (s) => s.service.followup(next, 'owner-1')],
  ['Try again', (s) => s.service.resumeStop(next, RUN)],
  ['`continue`', (s) => s.service.resumeStop(next)],
  ['Create MR', (s) => s.service.createChange(next, RUN)],
  ['answer again', (s) => s.service.reanswer(next, RUN, 'retry', 'wrong', '')],
])('refuses %s before the budget check and stores nothing', async (_name, ask) => {
  const s = setup();
  await expect(ask(s)).rejects.toMatchObject({ status: 409, code: INPUT_RECORD_UNCONFIRMED });
  expect(s.budget).not.toHaveBeenCalled();
  expect(s.inserted()).toBe(0);
  expect(s.services).not.toHaveBeenCalled();
  expect(s.send).not.toHaveBeenCalled();
  await s.service.close();
});

it('admits a mention in a thread whose files have the current record', async () => {
  const s = setup({ recorded: true });
  await s.service.start(next);
  expect(s.budget).toHaveBeenCalledOnce();
  expect(s.inserted()).toBe(1);
  await s.service.close();
});

it('refuses a pipeline fix run for good, so its watch ends', async () => {
  vi.useFakeTimers();
  const s = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  const watch = {
    slug: 'group__app',
    fix: { retry: 0, pipelineId: 100, eventId: 'ci-fix:group__app:100' },
    thread: {
      installationId: request.installationId,
      teamId: request.teamId,
      channelId: request.channelId,
      rootTs: request.rootTs,
      messageTs: request.messageTs,
      userId: request.userId,
      authorBotId: null,
    },
  } as unknown as CiWatch;
  expect(await s.hooks.ci!.admitFix(s.workspaceId, watch, 'fix', () => true)).toEqual({
    outcome: 'refused',
    reason: INPUT_RECORD_UNCONFIRMED,
  });
  expect(s.inserted()).toBe(0);
  expect(s.send).not.toHaveBeenCalled();
  await s.service.close();
});

it.each([
  ['a one-time', null],
  ['a recurring', '0 9 * * *'],
])('ends %s follow-up on its first refusal, without a message or a retry', async (_name, cron) => {
  vi.useFakeTimers();
  const s = setup({ cron });
  s.due();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(s.skipped).toEqual([FOLLOWUP]);
  expect(s.inserted()).toBe(0);
  expect(s.send).not.toHaveBeenCalled();
  await s.service.close();
});

it('still admits a GitLab mention run', async () => {
  vi.useFakeTimers();
  const s = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  const mention = {
    host: 'gitlab.example.com',
    projectId: 42,
    mrIid: 7,
    noteId: 801,
    discussionId: 'd'.repeat(40),
    userId: 900,
    username: 'developer',
    assignmentId: 'ti_1',
    targetBranch: 'main',
  };
  const mr = {
    host: mention.host,
    projectId: 42,
    mrIid: 7,
    openedRunId: RUN,
    taskKey: s.row.task_key,
  } as unknown as MergeRequestRow;
  expect(await s.hooks.mentions!.admit(mr, mention, 'prompt')).toMatchObject({
    outcome: 'started',
  });
  expect(s.inserted()).toBe(1);
  await s.service.close();
});
