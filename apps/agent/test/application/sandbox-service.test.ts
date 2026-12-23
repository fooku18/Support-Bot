/**
 * The agent service in sandbox mode (the lifecycle and the plan gate): a user's
 * cancel suspends the thread's sandbox only after the cancelled run stopped, as
 * the lifecycle's step and not the run's; a resume (the plan's confirmation) is
 * admitted only for the run's requester and owner; the lifecycle's sweep runs
 * periodically.
 */
import { ConfigUnavailable } from '../../src/contracts/config-unavailable.js';
import { nativeConfiguration } from '../../src/application/configuration/native-configuration.js';
import { testModel, testSelection } from '../model-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/application/agent-support.js';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type { NativeAgentOptions, NativeAgentSender } from '../../src/application/agent-options.js';
import { CoordinatorError } from '../../src/application/errors.js';
import { MENTION_REFUSAL_UNRECORDED } from '../../src/application/bindings/gitlab-mentions.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';
import type { CiWatch } from '../../src/domain/publication/ci-watch.js';
import type { MergeRequestStatusHooks } from '../../src/application/bindings/mr-status.js';
import type { MergeRequestRow } from '../../src/infrastructure/storage/merge-requests.js';
import * as sandboxTools from '../../src/mastra/tools/sandbox.js';
import { setupSandboxService as setup, request, RUN } from './sandbox-service-fixture.js';

afterEach(() => vi.useRealTimers());

it("a user's cancel suspends the thread's sandbox after the run stopped, outside the run", async () => {
  const { service, sandbox, workspaceId } = setup();
  const receipt = await service.cancel(RUN, 'U1', 'owner-1');
  expect(receipt).toMatchObject({ runId: RUN });
  // Tracked work: closing the service waits for it.
  await service.close();
  expect(sandbox.afterCancel).toHaveBeenCalledExactlyOnceWith(workspaceId);
});

it('cancels a read-only turn without suspending the coding sandbox', async () => {
  const { service, sandbox, row } = setup();
  row.accepted = { ...row.accepted, readOnly: true };
  await service.cancel(RUN, 'U1', row.owner);
  await service.close();
  expect(sandbox.afterCancel).not.toHaveBeenCalled();
});

it('records a fix cancellation only while its requester still owns the task', async () => {
  let owned = true;
  const cancel = vi.fn((..._values: unknown[]) => ({
    rows: owned ? [{}] : [],
    rowCount: Number(owned),
  }));
  const s = setup(
    {},
    {
      query: (sql, values) =>
        sql.includes('WITH current_owner AS') && sql.includes('FOR SHARE')
          ? cancel(...values)
          : null,
    },
  );
  s.row.accepted = { ...s.row.accepted, eventId: 'ci-fix:group__app:100' };
  try {
    await expect(s.service.cancel(RUN, 'U1', 'owner-1')).resolves.toMatchObject({ runId: RUN });
    owned = false;
    await expect(s.service.cancel(RUN, 'U1', 'owner-1')).rejects.toMatchObject({
      code: 'stale_owner',
    });
    expect(cancel.mock.calls).toEqual(Array(2).fill([RUN, 'U1', s.row.task_key, 'owner-1']));
  } finally {
    await s.service.close();
  }
});

it('admits a resume (the plan confirmation) only for the run’s requester and owner', async () => {
  const { service, sandbox, connect } = setup();
  await expect(
    service.resume(RUN, 'UOTHER', 'owner-1', 'call-plan', 'Confirm plan', 'button'),
  ).rejects.toMatchObject({ code: 'stale_or_wrong_owner' });
  await expect(
    service.resume(RUN, 'U1', 'other-owner', 'call-plan', 'Confirm plan', 'reply'),
  ).rejects.toMatchObject({ code: 'stale_or_wrong_owner' });
  // Nothing was admitted: no task lock, no run, no sandbox step.
  expect(connect).not.toHaveBeenCalled();
  expect(sandbox.afterCancel).not.toHaveBeenCalled();
  await service.close();
});

it.each([
  ['a button press', 'button', false, true],
  ['a reply to a question whose post Slack confirmed', 'reply', true, true],
  ['a reply to a question whose post failed or is unconfirmed', 'reply', false, false],
] as const)(
  'tells the plan tool what %s proves about delivery',
  async (_, via, acked, delivered) => {
    const binding = vi
      .spyOn(sandboxTools, 'createSandboxBinding')
      .mockRejectedValue(new Error('end synthetic binding'));
    const s = setup(
      { prepare: async () => ({}) as never },
      {
        storage: { getStore: async () => undefined },
        query: (sql, values) => {
          if (sql.startsWith('SELECT count(*)::int AS n FROM native_agents.requests'))
            return { rows: [{ n: 1 }], rowCount: 1 };
          if (sql.startsWith('SELECT owner FROM native_agents.tasks') && !admitted())
            return { rows: [], rowCount: 0 };
          if (
            sql.startsWith(
              'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
            ) ||
            sql === "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'" ||
            // Neither an answer policy (a run from before it) nor a withdrawal.
            values[1] === 'answer-policy:%' ||
            sql ===
              "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='notice:failure'"
          )
            return { rows: [], rowCount: 0 };
          if (values[1] === 'ack:notice:question:call-plan')
            return { rows: [], rowCount: Number(acked && values[0] === s.row.run_id) };
          return null;
        },
      },
    );
    const admitted = () => {
      const values = (s.client.query.mock.calls as unknown as [string, unknown[]?][]).find(
        ([sql]) => sql.includes('INSERT INTO native_agents.requests'),
      )?.[1] as string[] | undefined;
      if (values)
        Object.assign(s.row, {
          run_id: values[0],
          owner: values[3],
          execution_policy_hash: values[5],
        });
      return values;
    };
    s.services.mockResolvedValue({
      unavailable: [],
      enabled: new Set(),
      services: {},
      catalog: {},
    });
    try {
      const run = await s.service.start({ ...request, eventId: 'EvPlan' });
      await s.service.result(run.runId, 'U1', s.row.owner).catch(() => undefined);
      // Both segments end where the model would start: the fixture has no run store.
      await s.service
        .resume(run.runId, 'U1', s.row.owner, 'call-plan', 'Why?', via)
        .catch(() => undefined);
      await s.service.close();
      expect(binding.mock.calls.map(([context]) => context.resume)).toEqual([
        undefined,
        { toolCallId: 'call-plan', actor: 'U1', via, answer: 'Why?', delivered },
      ]);
    } finally {
      binding.mockRestore();
    }
  },
);

it('runs the sandbox lifecycle’s sweep every minute until the service closes, without publication no task-completion sweep', async () => {
  vi.useFakeTimers();
  const { service, sandbox } = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sandbox.pass).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sandbox.pass).toHaveBeenCalledTimes(2);
  await service.close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sandbox.pass).toHaveBeenCalledTimes(2);
});

it('with publication, each pass hands the task-completion sweep the ready provider and the running threads', async () => {
  vi.useFakeTimers();
  const completeTasks = vi.fn(async () => {});
  const { service, sandbox, workspaceId } = setup({ completeTasks });
  const provider = { kind: 'fake' };
  sandbox.pass.mockImplementation(async (after?: (ready: unknown) => Promise<void>) => {
    await after?.(provider);
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(completeTasks).toHaveBeenCalledOnce();
  const [ready, active] = completeTasks.mock.calls[0] as unknown as [
    unknown,
    (id: string) => boolean,
  ];
  expect(ready).toBe(provider);
  // No run is registered for the thread.
  expect(active(workspaceId)).toBe(false);
  await service.close();
});

/** A pipeline watch of the request's thread. */
function watchOf(workspaceThread = request): CiWatch {
  return {
    version: 1,
    slug: 'group__app',
    host: 'gitlab.example.com',
    projectId: 42,
    canonicalPath: 'group/app',
    mrIid: 7,
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/7',
    taskBranch: 'support-agent/x',
    assignment: { teamId: 'T1', channelId: 'C1', instanceId: 'ti_1' },
    sha: 'a'.repeat(40),
    published: ['a'.repeat(40)],
    publishedAtMs: 1,
    startedAtMs: 1,
    attempts: 1,
    fix: {
      retry: 0,
      pipelineId: 100,
      eventId: 'ci-fix:group__app:100',
      sha: 'a'.repeat(40),
      startedAtMs: 1,
    },
    thread: {
      installationId: workspaceThread.installationId,
      teamId: workspaceThread.teamId,
      channelId: workspaceThread.channelId,
      rootTs: workspaceThread.rootTs,
      messageTs: workspaceThread.messageTs,
      userId: workspaceThread.userId,
      authorBotId: null,
    },
    ended: null,
  };
}

/** A coding binding with a pipeline watch whose pass hands its hooks to the test. */
function withWatch() {
  const order: string[] = [];
  let hooks: CiWatchHooks | undefined;
  const poller = {
    watched: vi.fn(() => true),
    reads: vi.fn(() => true),
    published: vi.fn(() => null),
    pass: vi.fn(async (given: CiWatchHooks) => {
      order.push('watch');
      hooks = given;
    }),
  };
  const recheck = vi.fn();
  /** The channel still holds the watch's GitLab assignment. */
  const assigned = vi.fn(
    async (_workspaceId: string, _slug: string, _cfg?: object): Promise<boolean> => true,
  );
  const completeTasks = vi.fn(async () => {
    order.push('tasks');
  });
  return {
    binding: {
      publish: true,
      version: 'sandbox-publish-8',
      completeTasks,
      watch: { poller: poller as never, maxAttempts: 3, recheck, assigned },
    } satisfies Partial<CodingBinding>,
    order,
    hooks: () => hooks!,
    recheck,
    assigned,
    poller,
  };
}

async function passOnce(setupResult: ReturnType<typeof setup>) {
  setupResult.sandbox.pass.mockImplementation(async (after?: (ready: unknown) => Promise<void>) => {
    await after?.({ kind: 'fake' });
  });
  await vi.advanceTimersByTimeAsync(60_000);
}

it('without a sandbox the watch still runs each pass, and admits no fix run', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding, { send: async () => ({ ts: '1794740099.000001' }) });
  // The sandbox lifecycle can't start (RBAC denied): its pass runs only the watch.
  Object.assign(s.sandbox, { provider: null });
  s.sandbox.pass.mockImplementation(async (_after?: unknown, unavailable?: () => Promise<void>) => {
    await unavailable?.();
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(watch.order).toEqual(['watch', 'watch']);
  // An expired watch's report needs no sandbox; a fix run does.
  expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'busy',
    reason: 'sandbox_unavailable',
  });
  expect(
    s.client.query.mock.calls.some(([sql]) =>
      String(sql).includes('INSERT INTO native_agents.requests'),
    ),
  ).toBe(false);
  await s.service.close();
});

it('a damaged pending record names no publication: no query fails on it', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding);
  await passOnce(s);
  const before = s.queries.length;
  for (const runId of [
    'broken',
    'a'.repeat(36),
    '-'.repeat(36),
    'A'.repeat(8) + '-0000-4000-8000-000000000000',
  ])
    expect(await watch.hooks().receipt(runId, 'group/app')).toBeNull();
  expect(s.queries).toHaveLength(before);
  await s.service.close();
});

it('with a pipeline watch, each pass runs the watch first, then the task-completion sweep (C)', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding);
  await passOnce(s);
  expect(watch.order).toEqual(['watch', 'tasks']);
  const hooks = watch.hooks();
  expect(hooks.busy(s.workspaceId)).toBe(false);
  // The end of a watch is the task-completion check of its workspace.
  hooks.ended(s.workspaceId);
  expect(watch.recheck).toHaveBeenCalledExactlyOnceWith(s.workspaceId);
  // The watch never suspends: its records keep the sandbox hot.
  expect(hooks).not.toHaveProperty('suspend');
  await s.service.close();
});

it('without CODING_MR_STATUS the watch gets no status hooks and no status pass runs', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const shown = vi.fn();
  const s = setup(watch.binding, { mergeRequestStatus: shown });
  await passOnce(s);
  expect(watch.order).toEqual(['watch', 'tasks']);
  expect(watch.hooks().status).toBeUndefined();
  expect(watch.hooks().opened).toBeUndefined();
  expect(shown).not.toHaveBeenCalled();
  expect(s.queries.some((sql) => sql.includes('merge_requests'))).toBe(false);
  await s.service.close();
});

it('with CODING_MR_STATUS the status pass follows the watch, and the message goes through the adapter as the current request', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const order = watch.order;
  let given: MergeRequestStatusHooks | undefined;
  const status = {
    pass: vi.fn(async (hooks: MergeRequestStatusHooks) => {
      order.push('status');
      given = hooks;
    }),
    update: vi.fn(async () => true),
    opened: vi.fn(async () => true),
    record: vi.fn(async () => {}),
  };
  const shown: unknown[] = [];
  const sent: string[] = [];
  const actions = new Set<string>();
  const s = setup(
    { ...watch.binding, watch: { ...watch.binding.watch, status: status as never } },
    {
      mergeRequestStatus: async (value) => {
        shown.push(value);
        return { ts: '1794740099.000009' };
      },
      send: async (value) => {
        sent.push(value.text);
        return { ts: '1794740099.000001' };
      },
      query: (sql, values) => {
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
          return { rows: [s.row], rowCount: 1 };
        if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q'))
          return { rows: [], rowCount: actions.has(String(values[1])) ? 1 : 0 };
        if (sql.startsWith('INSERT INTO native_agents.actions')) {
          if (actions.has(String(values[1]))) return { rows: [], rowCount: 0 };
          actions.add(String(values[1]));
          return { rows: [{ action: values[1] }], rowCount: 1 };
        }
        return null;
      },
    },
  );
  await passOnce(s);
  expect(order).toEqual(['watch', 'status', 'tasks']);
  const row = {
    host: 'gitlab.example.com',
    projectId: 42,
    mrIid: 7,
    taskKey: s.row.task_key,
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/7',
    statusTs: null,
  } as unknown as MergeRequestRow;
  expect(await given!.show(row, 'Task merge request !7: draft.')).toBe('1794740099.000009');
  expect(
    await given!.show({ ...row, statusTs: '1794740099.000009' }, 'Task merge request !7: ready.'),
  ).toBe('1794740099.000009');
  expect(shown).toEqual([
    {
      taskKey: s.row.task_key,
      channel: 'C1',
      rootTs: request.rootTs,
      requesterUserId: 'U1',
      messageTs: request.messageTs,
      authorBotId: null,
      mergeRequest: row.mrUrl,
      text: 'Task merge request !7: draft.',
    },
    expect.objectContaining({ ts: '1794740099.000009', text: 'Task merge request !7: ready.' }),
  ]);
  // The merge's one message: a notice of the thread, once per key.
  await given!.notice(row, 'mr-status:gitlab.example.com:42:7:merged', 'was merged');
  await given!.notice(row, 'mr-status:gitlab.example.com:42:7:merged', 'was merged');
  expect(sent).toEqual(['was merged']);
  // A running thread or a watch of the merge request keeps the status pass away.
  expect(given!.watched(row)).toBe(true);
  watch.poller.reads = vi.fn(() => false);
  expect(given!.watched(row)).toBe(false);
  // The watch gets the status hooks, which update the record.
  const hooks = watch.hooks();
  await hooks.status!(s.workspaceId, watchOf(), { draft: true });
  expect(status.update).toHaveBeenCalledWith(watchOf(), { draft: true }, expect.anything());
  const verified = { intent: {} as never, runId: RUN, mrIid: 7, mrUrl: row.mrUrl, created: true };
  await hooks.opened!(s.workspaceId, verified, watchOf().thread);
  expect(status.record).toHaveBeenCalledWith(expect.anything(), s.row.task_key, verified);
  await s.service.close();
});

/** The service with a status binding and a send that fails as `failure` says. */
function withStatus(failure: () => Error | null) {
  const watch = withWatch();
  let given: MergeRequestStatusHooks | undefined;
  const status = {
    pass: vi.fn(async (hooks: MergeRequestStatusHooks) => {
      watch.order.push('status');
      given = hooks;
    }),
    update: vi.fn(async () => true),
    opened: vi.fn(async () => true),
    record: vi.fn(async () => {}),
  };
  const sent: string[] = [];
  const actions = new Set<string>();
  const released: string[] = [];
  const s = setup(
    { ...watch.binding, watch: { ...watch.binding.watch, status: status as never } },
    {
      mergeRequestStatus: async () => ({ ts: '1794740099.000009' }),
      send: async (value) => {
        const error = failure();
        if (error) throw error;
        sent.push(value.text);
        return { ts: '1794740099.000001' };
      },
      query: (sql, values) => {
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
          return { rows: [s.row], rowCount: 1 };
        if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q'))
          return { rows: [], rowCount: actions.has(String(values[1])) ? 1 : 0 };
        if (sql.startsWith('INSERT INTO native_agents.actions')) {
          if (actions.has(String(values[1]))) return { rows: [], rowCount: 0 };
          actions.add(String(values[1]));
          return { rows: [{ action: values[1] }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT native_agents.release_notice_claim')) {
          released.push(String(values[1]));
          actions.delete(String(values[1]));
          return { rows: [{ release_notice_claim: true }], rowCount: 1 };
        }
        return null;
      },
    },
  );
  return { s, watch, status, sent, released, hooks: () => given! };
}

const mergeRow = (taskKey: string) =>
  ({
    host: 'gitlab.example.com',
    projectId: 42,
    mrIid: 7,
    taskKey,
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/7',
    statusTs: null,
  }) as unknown as MergeRequestRow;

it('a merge notice that surely did not reach the adapter keeps its claim free and is sent later', async () => {
  vi.useFakeTimers();
  let failure: Error | null = Object.assign(new TypeError('fetch failed'), { notSent: true });
  const t = withStatus(() => failure);
  await passOnce(t.s);
  const row = mergeRow(t.s.row.task_key);
  const key = 'mr-status:gitlab.example.com:42:7:merged';
  await expect(t.hooks().notice(row, key, 'was merged')).rejects.toThrow('fetch failed');
  // Only a merge request notice's claim can be freed.
  expect(t.released).toEqual([expect.stringMatching(/^notice:mr-status:[0-9a-f]{64}$/)]);
  expect(t.sent).toEqual([]);
  failure = null;
  await t.hooks().notice(row, key, 'was merged');
  await t.hooks().notice(row, key, 'was merged');
  expect(t.sent).toEqual(['was merged']);
  await t.s.service.close();
});

it('a merge notice whose send may have reached the adapter counts as sent', async () => {
  vi.useFakeTimers();
  let failure: Error | null = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });
  const t = withStatus(() => failure);
  await passOnce(t.s);
  const row = mergeRow(t.s.row.task_key);
  const key = 'mr-status:gitlab.example.com:42:7:merged';
  await t.hooks().notice(row, key, 'was merged');
  failure = null;
  await t.hooks().notice(row, key, 'was merged');
  expect(t.released).toEqual([]);
  expect(t.sent).toEqual([]);
  expect(t.s.warn).toHaveBeenCalledWith(expect.stringContaining('native notice unconfirmed'));
  await t.s.service.close();
});

it('no status pass starts, and a running one stops, once the process is fenced', async () => {
  vi.useFakeTimers();
  const t = withStatus(() => null);
  // Fenced while the watch's pass reads GitLab.
  t.watch.poller.pass.mockImplementationOnce(async () => {
    t.watch.order.push('watch');
    t.s.service.fence('drain');
  });
  await passOnce(t.s);
  expect(t.watch.order).not.toContain('status');
  expect(t.status.pass).not.toHaveBeenCalled();
  t.s.service.unfence({ owner: 'drain' });
  await passOnce(t.s);
  expect(t.status.pass).toHaveBeenCalledOnce();
  expect(t.hooks().halted()).toBe(false);
  t.s.service.fence('drain');
  expect(t.hooks().halted()).toBe(true);
  t.s.service.unfence({ owner: 'drain' });
  await t.s.service.close();
});

it("a watch's report goes to the thread once, as a notice of its current request, never again (C)", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const sent: Array<Parameters<NativeAgentSender>[0]> = [];
  const send: NativeAgentSender = async (value) => {
    sent.push(value);
    return { ts: '1794740099.000001' };
  };
  const actions = new Set<string>();
  // The thread's requests: the current one and an earlier one.
  const runsOfTask = new Set([RUN, 'run-earlier']);
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [setupRow], rowCount: 1 };
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q')) {
        const found = [...runsOfTask].some((run) => actions.has(`${run}:${values[1]}`));
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO native_agents.actions')) {
        const key = `${values[0]}:${values[1]}`;
        if (actions.has(key)) return { rows: [], rowCount: 0 };
        actions.add(key);
        return { rows: [{ action: values[1] }], rowCount: 1 };
      }
      return null;
    },
  });
  const setupRow = s.row;
  await passOnce(s);
  const hooks = watch.hooks();
  await hooks.report(s.workspaceId, watchOf(), 'group__app:aaaaaaaaaaaa:passed', 'CI passed.');
  await hooks.report(s.workspaceId, watchOf(), 'group__app:aaaaaaaaaaaa:passed', 'CI passed.');
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    channel: 'C1',
    rootTs: request.rootTs,
    requesterUserId: 'U1',
    text: 'CI passed.',
  });
  expect([...actions].filter((a) => a.startsWith(`${RUN}:notice:ci-watch:`))).toHaveLength(1);
  expect([...actions].filter((a) => a.startsWith(`${RUN}:ack:notice:ci-watch:`))).toHaveLength(1);
  // A report an earlier request of the thread holds is not sent again.
  const earlier = [...actions].find((a) => a.startsWith(`${RUN}:notice:ci-watch:`))!;
  actions.clear();
  actions.add(earlier.replace(RUN, 'run-earlier'));
  await hooks.report(s.workspaceId, watchOf(), 'group__app:aaaaaaaaaaaa:passed', 'CI passed.');
  expect(sent).toHaveLength(1);
  // An end the status message shows, reported only to withdraw a fix run's
  // question: without one open nothing is claimed or sent.
  actions.clear();
  await hooks.report(s.workspaceId, watchOf(), 'group__app:aaaaaaaaaaaa:merged', 'Merged.', {
    withdrawing: true,
  });
  expect(sent).toHaveLength(1);
  expect(actions.size).toBe(0);
  await s.service.close();
});

it("a watch report's lookup that fails is thrown before anything is admitted; the retry sends it once", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const sent: string[] = [];
  const send: NativeAgentSender = async (value) => {
    sent.push(value.text);
    return { ts: '1794740099.000001' };
  };
  const actions = new Set<string>();
  let lookupFails = 1;
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [setupRow], rowCount: 1 };
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q')) {
        if (lookupFails-- > 0) throw new Error('Connection terminated unexpectedly');
        const found = actions.has(`${RUN}:${values[1]}`);
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO native_agents.actions')) {
        const key = `${values[0]}:${values[1]}`;
        if (actions.has(key)) return { rows: [], rowCount: 0 };
        actions.add(key);
        return { rows: [{ action: values[1] }], rowCount: 1 };
      }
      return null;
    },
  });
  const setupRow = s.row;
  await passOnce(s);
  const hooks = watch.hooks();
  const key = 'group__app:1:aaaaaaaaaaaa:passed';
  await expect(hooks.report(s.workspaceId, watchOf(), key, 'CI passed.')).rejects.toThrow(
    /Connection terminated/,
  );
  expect(actions.size).toBe(0);
  expect(sent).toEqual([]);
  await hooks.report(s.workspaceId, watchOf(), key, 'CI passed.');
  await hooks.report(s.workspaceId, watchOf(), key, 'CI passed.');
  expect(sent).toEqual(['CI passed.']);
  await s.service.close();
});

it('a watch report whose thread a follow-up took meanwhile is retried, not dropped, and sent once', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const sent: string[] = [];
  const send: NativeAgentSender = async (value) => {
    sent.push(value.text);
    return { ts: '1794740099.000001' };
  };
  const actions = new Set<string>();
  // Between the request's lookup and the owner check, another owner holds the task.
  let staleOnce = true;
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [setupRow], rowCount: 1 };
      if (sql.startsWith('SELECT owner FROM native_agents.tasks') && staleOnce) {
        staleOnce = false;
        return { rows: [{ owner: 'owner-of-the-follow-up' }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q')) {
        const found = actions.has(`${RUN}:${values[1]}`);
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO native_agents.actions')) {
        const key = `${values[0]}:${values[1]}`;
        if (actions.has(key)) return { rows: [], rowCount: 0 };
        actions.add(key);
        return { rows: [{ action: values[1] }], rowCount: 1 };
      }
      return null;
    },
  });
  const setupRow = s.row;
  await passOnce(s);
  const hooks = watch.hooks();
  const key = 'group__app:1:aaaaaaaaaaaa:passed';
  await expect(hooks.report(s.workspaceId, watchOf(), key, 'CI passed.')).rejects.toMatchObject({
    code: 'stale_owner',
  });
  expect(actions.size).toBe(0);
  await hooks.report(s.workspaceId, watchOf(), key, 'CI passed.');
  await hooks.report(s.workspaceId, watchOf(), key, 'CI passed.');
  expect(sent).toEqual(['CI passed.']);
  await s.service.close();
});

it('a pass that rejects still lets the task-completion sweep run', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  watch.poller.pass.mockImplementation(async () => {
    watch.order.push('watch');
    throw new Error('unexpected');
  });
  const s = setup(watch.binding);
  await passOnce(s);
  expect(watch.order).toEqual(['watch', 'tasks']);
  await s.service.close();
});

it('a fix run is refused for a watch of another thread and waits while the thread is busy (C)', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    held: false,
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2')
        ? { rows: [], rowCount: 0 }
        : null,
  });
  await passOnce(s);
  const hooks = watch.hooks();
  expect(
    await hooks.admitFix(
      s.workspaceId,
      watchOf({ ...request, rootTs: '1794740012.999999' }),
      'fix',
      () => true,
    ),
  ).toEqual({ outcome: 'refused', reason: 'the watch names another thread' });
  // Another run holds the thread's task lock: the next pass tries again.
  expect(await hooks.admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'busy',
    reason: 'task_busy',
  });
  expect(s.client.release).toHaveBeenCalled();
  await s.service.close();
});

it("a watch reads its fix run's state from the durable request: none, or ended without a question (C)", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const requests = new Map<string, string>([['ci-fix:group__app:100', 'run-fix']]);
  const s = setup(watch.binding, {
    query: (sql, values) =>
      sql.startsWith('SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2')
        ? requests.has(String(values[1]))
          ? { rows: [{ run_id: requests.get(String(values[1])) }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
        : null,
    // No suspended snapshot: the fix run asked nothing.
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  const hooks = watch.hooks();
  expect(await hooks.fixRun(watchOf(), 'ci-fix:group__app:101')).toEqual({ state: 'none' });
  expect(await hooks.fixRun(watchOf(), 'ci-fix:group__app:100')).toEqual({
    state: 'ended',
    runId: 'run-fix',
  });
  await s.service.close();
});

it("a fix run suspended on a question waits while the question's notice awaits presentation", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  // The run left `active`; its question is stored, but no notice:question action exists yet.
  const snapshot = {
    status: 'suspended',
    context: {
      'durable-agentic-execution': {
        status: 'suspended',
        suspendPayload: {
          type: 'suspension',
          toolName: 'ask_user',
          toolCallId: 'tool-1',
          toolCallSuspended: { question: 'Which file?' },
        },
      },
    },
  };
  const actions = new Set<string>();
  const s = setup(watch.binding, {
    query: (sql, values) => {
      if (
        sql.startsWith(
          'SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
        )
      )
        return { rows: [{ run_id: 'run-fix' }], rowCount: 1 };
      if (values[1] === 'fix-config-refusal') return { rows: [], rowCount: 0 };
      // Answers the actions the query asks for (also an older form of the query).
      if (sql.startsWith('SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action')) {
        const asked = ['cancel', 'notice:failure'].filter((a) => sql.includes(`'${a}'`));
        const found = asked.some((a) => actions.has(`${String(values[0])}:${a}`));
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      return null;
    },
    storage: { getStore: async () => ({ getWorkflowRunById: async () => ({ snapshot }) }) },
  });
  await passOnce(s);
  const hooks = watch.hooks();
  expect(await hooks.fixRun(watchOf(), 'ci-fix:group__app:100')).toEqual({
    state: 'waiting',
    runId: 'run-fix',
  });
  // A cancelled question, or one a settings change withdrew with the
  // failure notice, no longer holds the watch.
  for (const ending of ['cancel', 'notice:failure']) {
    actions.clear();
    actions.add(`run-fix:${ending}`);
    expect(await hooks.fixRun(watchOf(), 'ci-fix:group__app:100')).toEqual({
      state: 'ended',
      runId: 'run-fix',
    });
  }
  await s.service.close();
});

it("no fix run takes the thread from an owner's question whose notice awaits presentation", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  // The owner's run left the task lock suspended on `ask_user`; no notice yet.
  const snapshot = {
    status: 'suspended',
    context: {
      'durable-agentic-execution': {
        status: 'suspended',
        suspendPayload: {
          type: 'suspension',
          toolName: 'ask_user',
          toolCallId: 'tool-1',
          toolCallSuspended: { question: 'Which branch?' },
        },
      },
    },
  };
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2') ||
      sql.startsWith('SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action') ||
      sql.startsWith('SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN')
        ? { rows: [], rowCount: 0 }
        : null,
    clientQuery: (sql) =>
      sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
        ? { rows: [s.row], rowCount: 1 }
        : null,
    storage: { getStore: async () => ({ getWorkflowRunById: async () => ({ snapshot }) }) },
  });
  await passOnce(s);
  expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'busy',
    reason: 'thread_requires_explicit_control',
  });
  // The owner keeps the thread: nothing was admitted.
  expect(s.client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(
    s.client.query.mock.calls.some(([sql]) =>
      String(sql).includes('INSERT INTO native_agents.requests'),
    ),
  ).toBe(false);
  await s.service.close();
});

it.each([1, 2] as const)(
  'checks the predecessor of retry %i under the ownership lock',
  async (retry) => {
    vi.useFakeTimers();
    const watch = withWatch();
    const saved = watchOf();
    const base = saved.fix!.eventId;
    saved.fix = { ...saved.fix!, retry, eventId: `${base}:r${retry}` };
    const s = setup(watch.binding, {
      send: async () => ({ ts: '1794740099.000001' }),
      query: (sql) =>
        sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key')
          ? { rows: [], rowCount: 0 }
          : null,
      clientQuery: (sql, values) => {
        if (sql.includes('FOR UPDATE OF t')) return { rows: [s.row], rowCount: 1 };
        if (
          sql.startsWith('SELECT run_id FROM native_agents.requests') &&
          values[1] === (retry === 1 ? base : base + ':r1')
        )
          return { rows: [{ run_id: 'previous' }], rowCount: 1 };
        return null;
      },
    });
    await passOnce(s);
    expect(await watch.hooks().admitFix(s.workspaceId, saved, 'fix', () => true)).toEqual({
      outcome: 'refused',
      reason: 'ci_fix_unpublished',
    });
    expect(
      s.client.query.mock.calls.some(
        ([sql, args]) => sql.includes("action='cancel'") && args?.[0] === 'previous',
      ),
    ).toBe(true);
    expect(
      s.client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO native_agents.requests')),
    ).toBe(false);
    await s.service.close();
  },
);

it("a fix run needs the watch's GitLab assignment in the channel, at admission and before it runs", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  watch.assigned.mockResolvedValue(false);
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2') ||
      sql.startsWith('SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action')
        ? { rows: [], rowCount: 0 }
        : null,
    clientQuery: (sql) =>
      sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
        ? { rows: [s.row], rowCount: 1 }
        : null,
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  // At admission, under the task lock: refused for good, nothing admitted.
  expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'refused',
    reason: 'ci_fix_assignment_revoked',
  });
  expect(watch.assigned).toHaveBeenCalledWith(s.workspaceId, 'group__app');
  expect(
    s.client.query.mock.calls.some(([sql]) =>
      String(sql).includes('INSERT INTO native_agents.requests'),
    ),
  ).toBe(false);
  await s.service.close();
  // A fix run admitted before the assignment went never reaches its tools or
  // the model; with the assignment in place, it does (the control). A fix run
  // binds no assigned service reads either way: only its watched checkout.
  const sandboxBinding = vi
    .spyOn(sandboxTools, 'createSandboxBinding')
    .mockRejectedValue(new Error('end synthetic binding'));
  try {
    for (const held of [false, true]) {
      sandboxBinding.mockClear();
      const w = withWatch();
      w.assigned.mockResolvedValue(held);
      // The thread's owner is the admitted fix run's (none before admission).
      const admitted = () =>
        (r.client.query.mock.calls as unknown as [string, unknown[]?][]).find(([sql]) =>
          sql.includes('INSERT INTO native_agents.requests'),
        )?.[1];
      const r = setup(
        { ...w.binding, prepare: async () => ({}) as never },
        {
          storage: { getStore: async () => undefined },
          query: (sql) =>
            sql.startsWith('SELECT count(*)::int AS n FROM native_agents.requests')
              ? { rows: [{ n: 1 }], rowCount: 1 }
              : sql.startsWith('SELECT owner FROM native_agents.tasks')
                ? admitted()
                  ? { rows: [{ owner: admitted()![3] }], rowCount: 1 }
                  : { rows: [], rowCount: 0 }
                : sql.startsWith(
                      'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
                    ) ||
                    sql.startsWith(
                      "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
                    )
                  ? { rows: [], rowCount: 0 }
                  : null,
        },
      );
      expect(await r.service.start({ ...request, eventId: 'ci-fix:group__app:100' })).toMatchObject(
        {
          runId: expect.any(String),
        },
      );
      await r.service.close();
      expect(w.assigned).toHaveBeenCalledWith(r.workspaceId, 'group__app', expect.anything());
      expect(sandboxBinding).toHaveBeenCalledTimes(held ? 1 : 0);
      expect(r.services).not.toHaveBeenCalled();
    }
  } finally {
    sandboxBinding.mockRestore();
  }
});

it("a run's confirmed publication records its merge request before its pending record goes", async () => {
  vi.useFakeTimers();
  const w = withWatch();
  const steps: string[] = [];
  let record: () => Promise<boolean> = async () => true;
  const status = {
    pass: vi.fn(async () => {}),
    update: vi.fn(async () => true),
    opened: vi.fn(async (..._args: unknown[]) => {
      steps.push('record');
      return record();
    }),
    record: vi.fn(async () => {}),
  };
  w.poller.published.mockImplementation(() => {
    steps.push('published');
    return null;
  });
  let confirmed: ((slug: string, created: boolean) => unknown) | undefined;
  const binding = vi
    .spyOn(sandboxTools, 'createSandboxBinding')
    .mockImplementation(async (options) => {
      confirmed = options.watch?.confirmed;
      throw new Error('end synthetic binding');
    });
  const admitted = () =>
    (r.client.query.mock.calls as unknown as [string, unknown[]?][]).find(([sql]) =>
      sql.includes('INSERT INTO native_agents.requests'),
    )?.[1];
  const r = setup(
    {
      ...w.binding,
      prepare: async () => ({}) as never,
      watch: { ...w.binding.watch, status: status as never },
    },
    {
      storage: { getStore: async () => undefined },
      query: (sql) =>
        sql.startsWith('SELECT count(*)::int AS n FROM native_agents.requests')
          ? { rows: [{ n: 1 }], rowCount: 1 }
          : sql.startsWith('SELECT owner FROM native_agents.tasks')
            ? admitted()
              ? { rows: [{ owner: admitted()![3] }], rowCount: 1 }
              : { rows: [], rowCount: 0 }
            : sql.startsWith(
                  'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
                ) ||
                sql.startsWith(
                  "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
                )
              ? { rows: [], rowCount: 0 }
              : null,
    },
  );
  r.services.mockResolvedValue({
    unavailable: [],
    enabled: new Set(),
    services: {},
    catalog: {},
  });
  try {
    await r.service.start({ ...request, eventId: 'ci-fix:group__app:100' });
    await vi.waitFor(() => expect(confirmed).toBeDefined());
    // The record fails: the pending record stays for the recovery.
    record = async () => Promise.reject(new Error('Connection terminated unexpectedly'));
    await expect(Promise.resolve(confirmed!('group__app', true))).rejects.toThrow('Connection');
    expect(steps).toEqual(['record']);
    record = async () => true;
    await confirmed!('group__app', true);
    expect(steps).toEqual(['record', 'record', 'published']);
    expect(status.opened).toHaveBeenLastCalledWith(
      expect.anything(),
      r.workspaceId,
      r.row.task_key,
      'group__app',
      expect.any(String),
      true,
    );
  } finally {
    binding.mockRestore();
    await r.service.close();
  }
});

it('a fix run judges its GitLab assignment in the configuration its authority check read', async () => {
  vi.useFakeTimers();
  const w = withWatch();
  // The assignment is gone in every configuration the service reads; a read
  // of its own (no configuration given) found it, as one just before the
  // revocation would.
  const revoked = new WeakSet<object>();
  w.assigned.mockImplementation(async (_w, _s, cfg) => cfg === undefined || !revoked.has(cfg));
  const admitted = () =>
    (r.client.query.mock.calls as unknown as [string, unknown[]?][]).find(([sql]) =>
      sql.includes('INSERT INTO native_agents.requests'),
    )?.[1];
  const r = setup(w.binding, {
    configured: (cfg) => revoked.add(cfg),
    query: (sql) =>
      sql.startsWith('SELECT owner FROM native_agents.tasks')
        ? admitted()
          ? { rows: [{ owner: admitted()![3] }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
        : sql.startsWith(
              'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
            ) ||
            sql.startsWith(
              "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
            )
          ? { rows: [], rowCount: 0 }
          : null,
  });
  await r.service.start({ ...request, eventId: 'ci-fix:group__app:100' });
  await r.service.close();
  // Every check of the run was given the configuration its authority check returned.
  expect(w.assigned).toHaveBeenCalled();
  for (const [, , cfg] of w.assigned.mock.calls) expect(revoked.has(cfg!)).toBe(true);
  // The run stopped before its services, the model or any tool.
  expect(r.services).not.toHaveBeenCalled();
});

it("a watch that ends withdraws its fix run's question, and the thread takes a new request", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const sent: string[] = [];
  const send: NativeAgentSender = async (value) => {
    sent.push(value.text);
    return { ts: '1794740099.000001' };
  };
  const FIX = 'run-fix';
  // The fix run owns the thread and waits on a posted question.
  const actions = new Set<string>([`${FIX}:notice:question:tool-1`]);
  const snapshot = {
    status: 'suspended',
    context: {
      'durable-agentic-execution': {
        status: 'suspended',
        suspendPayload: {
          type: 'suspension',
          toolName: 'ask_user',
          toolCallId: 'tool-1',
          toolCallSuspended: { question: 'Which branch?' },
        },
      },
    },
  };
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [fixRow()], rowCount: 1 };
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q')) {
        const found = [...actions].some((a) => a.endsWith(`:${String(values[1])}`));
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      // The actions a lookup asks for: the quoted ones and a parameter.
      if (/^SELECT (1|action) FROM native_agents\.actions WHERE run_id=\$1 AND action/.test(sql)) {
        const asked = [
          ...[...sql.matchAll(/'([a-z:]+)'/g)].map((m) => m[1]!),
          ...(sql.includes('$2') ? [String(values[1])] : []),
        ];
        const rows = asked
          .filter((a) => actions.has(`${String(values[0])}:${a}`))
          .map((action) => ({ action }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith('INSERT INTO native_agents.actions'))
        return insertActions(actions, sql, values);
      if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2'))
        return { rows: [], rowCount: 0 };
      if (
        sql.startsWith(
          'SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
        )
      )
        return { rows: [{ run_id: FIX }], rowCount: 1 };
      return null;
    },
    clientQuery: (sql) =>
      sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
        ? { rows: [fixRow()], rowCount: 1 }
        : null,
    storage: { getStore: async () => ({ getWorkflowRunById: async () => ({ snapshot }) }) },
  });
  const fixRow = () => ({
    ...s.row,
    run_id: FIX,
    accepted: { ...request, eventId: 'ci-fix:group__app:100' },
  });
  await passOnce(s);
  const hooks = watch.hooks();
  const key = 'group__app:1:aaaaaaaaaaaa:expired';
  // The watch expired while the fix run waited: its end withdraws the question.
  await hooks.report(s.workspaceId, watchOf(), key, 'CI watch expired.');
  expect(actions.has(`${FIX}:notice:failure`)).toBe(true);
  expect(sent).toEqual([
    "CI watch expired. The fix run's open question is withdrawn; a new request in this thread starts fresh.",
  ]);
  // The fix run no longer holds the watch, and a retried report says the same once.
  expect(await hooks.fixRun(watchOf(), 'ci-fix:group__app:100')).toEqual({
    state: 'ended',
    runId: FIX,
  });
  await hooks.report(s.workspaceId, watchOf(), key, 'CI watch expired.');
  expect(sent).toHaveLength(1);
  // The requester's next ordinary message in the thread is admitted, not
  // refused as a reply owed to the withdrawn question.
  await expect(
    s.service.followup(
      { ...request, eventId: 'EvAfterExpiry', messageTs: '1794740099.000002' },
      s.row.owner,
    ),
  ).resolves.toMatchObject({ runId: expect.any(String) });
  await s.service.close();
});

it("a fix run waits while the current owner's answer awaits its presentation, and its unknown delivery ends the watch", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  let outcome: string | null = 'retained';
  const read: unknown[] = [];
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2')
        ? { rows: [], rowCount: 0 }
        : null,
    clientQuery: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [s.row], rowCount: 1 };
      // The owner's run has one delivery: its answer.
      if (sql === 'SELECT outcome FROM native_agents.deliveries WHERE run_id=$1') {
        read.push(values[0]);
        return outcome === null ? { rows: [], rowCount: 0 } : { rows: [{ outcome }], rowCount: 1 };
      }
      return null;
    },
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  for (const [pending, admission] of [
    ['retained', { outcome: 'busy', reason: 'answer_presentation_pending' }],
    // Never sent again: no fix run may follow it.
    ['uncertain', { outcome: 'delivery_unknown' }],
  ] as const) {
    outcome = pending;
    read.length = 0;
    s.client.query.mockClear();
    expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual(
      admission,
    );
    // The current owner's delivery was read.
    expect(read).toEqual([s.row.run_id]);
    // Nothing was admitted: the owner keeps the thread for its answer.
    expect(s.client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(
      s.client.query.mock.calls.some(([sql]) =>
        String(sql).includes('INSERT INTO native_agents.requests'),
      ),
    ).toBe(false);
  }
  await s.service.close();
});

it("a fix run waits while a send of the owner's answer is under way: `uncertain` then means sending, not unknown", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const OTHER = '00000000-0000-4000-8000-0000000000b2';
  // Each run's delivery, as the table holds it.
  const outcomes = new Map<string, string>();
  const sent: string[] = [];
  let sendGate: Promise<void> | null = null;
  let claimGate: Promise<void> | null = null;
  let onClaim: (() => void) | null = null;
  let onRead: (() => Promise<void>) | null = null;
  let readAfter = false;
  const send: NativeAgentSender = async (value) => {
    sent.push(value.text);
    await sendGate;
    return { ts: '1794740099.000002' };
  };
  const sends: Promise<unknown>[] = [];
  const deliver = (runId = s.row.run_id) => {
    const done = s.service.deliver(runId, request.userId, s.row.owner, send).catch(() => {});
    sends.push(done);
    return done;
  };
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2'))
        return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
        return { rows: [], rowCount: 0 };
      if (
        sql.startsWith(
          "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'model:%'",
        )
      )
        return { rows: [{ action: 'model:m:medium' }], rowCount: 1 };
      const transition =
        /SET outcome='(\w+)'(?:,slack_ts=\$2)?\s+WHERE run_id=\$1 AND outcome='(\w+)'/.exec(sql);
      if (transition) {
        const runId = String(values[0]);
        const apply = () => {
          if (outcomes.get(runId) !== transition[2]) return { rows: [], rowCount: 0 };
          outcomes.set(runId, transition[1]!);
          const text = 'The answer.';
          const row = {
            run_id: runId,
            operation_id: '00000000-0000-4000-8000-0000000000c1',
            text,
            sha256: 'x',
            bytes: text.length,
          };
          return { rows: [row], rowCount: 1 };
        };
        if (transition[1] !== 'uncertain' || !claimGate) return apply();
        // The claim of the retained answer: applied, its answer held in flight.
        const result = apply();
        onClaim?.();
        return claimGate.then(() => result) as never;
      }
      return null;
    },
    clientQuery: (sql) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [s.row], rowCount: 1 };
      if (sql === 'SELECT outcome FROM native_agents.deliveries WHERE run_id=$1') {
        // The row as the read sees it: at its start, or after what happens
        // during it (`readAfter`).
        const now = () => ({ rows: [{ outcome: outcomes.get(s.row.run_id) }], rowCount: 1 });
        const seen = now();
        const during = onRead;
        onRead = null;
        if (!during) return seen;
        return during().then(() => (readAfter ? now() : seen)) as never;
      }
      return null;
    },
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  const admit = () => watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true);
  const busy = { outcome: 'busy', reason: 'answer_presentation_pending' };
  const unknown = { outcome: 'delivery_unknown' };
  const sending = async () => {
    for (let i = 0; i < 50 && sent.length === 0; i++) await Promise.resolve();
    expect(sent).toHaveLength(1);
  };
  const reset = async () => {
    await Promise.all(sends);
    outcomes.set(s.row.run_id, 'retained');
    sent.length = 0;
    sendGate = claimGate = null;
    onClaim = null;
    readAfter = false;
  };
  let release!: () => void;

  // A send under way: the answer is `uncertain` before Slack is called.
  await reset();
  sendGate = new Promise<void>((resolve) => (release = resolve));
  void deliver();
  await sending();
  expect(await admit()).toEqual(busy);
  release();

  // A send under way when the admission began, which ends during its read.
  await reset();
  sendGate = new Promise<void>((resolve) => (release = resolve));
  void deliver();
  await sending();
  onRead = async () => {
    release();
    await Promise.all(sends);
  };
  expect(await admit()).toEqual(busy);

  // A claim in flight when the admission begins: it took the answer.
  await reset();
  claimGate = new Promise<void>((resolve) => (release = resolve));
  await new Promise<void>((issued) => {
    onClaim = issued;
    void deliver();
  });
  const first = admit();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  release();
  expect(await first).toEqual(busy);

  // A claim issued during the read, still in flight when the read ends: it
  // took the answer the read sees, so the admission waits for it.
  await reset();
  claimGate = new Promise<void>((resolve) => (release = resolve));
  readAfter = true;
  onRead = () =>
    new Promise<void>((issued) => {
      onClaim = issued;
      void deliver();
    });
  const admitted = admit();
  // Released once the read ended and the admission waits for the claim.
  for (let i = 0; i < 50; i++) await Promise.resolve();
  release();
  expect(await admitted).toEqual(busy);

  // A presentation of an answer already `uncertain` (a `status` mention)
  // takes nothing and sends nothing: the delivery is unknown.
  await reset();
  outcomes.set(s.row.run_id, 'uncertain');
  onRead = () => deliver().then(() => {});
  expect(await admit()).toEqual(unknown);
  expect(sent).toEqual([]);

  // Another run's send during the read doesn't present this answer.
  await reset();
  outcomes.set(s.row.run_id, 'uncertain');
  outcomes.set(OTHER, 'retained');
  onRead = () => deliver(OTHER).then(() => {});
  expect(await admit()).toEqual(unknown);
  expect(sent).toEqual(['The answer.']);
  await s.service.close();
});

it('an end report admitted before a stop is not sent again: one end, at most one send', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const sent: string[] = [];
  const key = 'group__app:1:aaaaaaaaaaaa:delivery_unknown';
  const action = `notice:ci-watch:${digest(key)}`;
  const s = setup(watch.binding, {
    send: async (value) => {
      sent.push(value.text);
      return { ts: '1794740099.000001' };
    },
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [s.row], rowCount: 1 };
      // Admitted before the agent stopped; its send never happened.
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q'))
        return values[1] === action ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (sql.startsWith('INSERT INTO native_agents.actions')) throw new Error('admitted again');
      return null;
    },
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  // The poller's next pass reports the saved end: it resolves, and nothing is sent.
  await expect(
    watch.hooks().report(s.workspaceId, watchOf(), key, 'The CI watch ends.'),
  ).resolves.toBeUndefined();
  expect(sent).toEqual([]);
  await s.service.close();
});

it('a fix run whose watch a publication superseded is refused as busy under the task lock', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2')
        ? { rows: [], rowCount: 0 }
        : null,
    clientQuery: (sql) =>
      sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
        ? { rows: [s.row], rowCount: 1 }
        : null,
    storage: { getStore: async () => undefined },
  });
  await passOnce(s);
  let checks = 0;
  expect(
    await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => {
      checks += 1;
      return false;
    }),
  ).toEqual({ outcome: 'busy', reason: 'ci_watch_superseded' });
  expect(checks).toBe(1);
  // Nothing was admitted: the transaction rolled back before the request's insert.
  expect(s.client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(
    s.client.query.mock.calls.some(([sql]) =>
      String(sql).includes('INSERT INTO native_agents.requests'),
    ),
  ).toBe(false);
  await s.service.close();
});

it('reads a publication receipt by run and project for the watch', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const evidence: { commit: string; created?: boolean } = { commit: 'b'.repeat(40) };
  const s = setup(watch.binding, {
    query: (sql, values) =>
      sql.startsWith('SELECT outcome,evidence FROM native_agents.publications')
        ? values[0] === '00000000-0000-4000-8000-0000000000a1' && values[1] === 'group/app'
          ? {
              rows: [{ outcome: 'confirmed', evidence }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
        : null,
  });
  await passOnce(s);
  expect(await watch.hooks().receipt('00000000-0000-4000-8000-0000000000a1', 'group/app')).toEqual({
    outcome: 'confirmed',
    commit: 'b'.repeat(40),
    created: false,
  });
  evidence.created = true;
  expect(await watch.hooks().receipt('00000000-0000-4000-8000-0000000000a1', 'group/app')).toEqual({
    outcome: 'confirmed',
    commit: 'b'.repeat(40),
    created: true,
  });
  expect(
    await watch.hooks().receipt('00000000-0000-4000-8000-0000000000a2', 'group/app'),
  ).toBeNull();
  await s.service.close();
});

it("a fix run needs the agent's own delivery to the thread (C)", async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding);
  await passOnce(s);
  expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'refused',
    reason: 'the agent has no delivery to the thread',
  });
  await s.service.close();
});

it('when a run of a thread with a pipeline watch ends, nothing suspends its sandbox', async () => {
  const watch = withWatch();
  const s = setup(watch.binding, {
    query: (sql) =>
      sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2') ||
      sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'")
        ? { rows: [], rowCount: 0 }
        : null,
  });
  // The run ends early (its services are unavailable); its end is what counts here.
  const started = await s.service.start({ ...request, eventId: 'EvWatch' });
  expect(started).toMatchObject({ runId: expect.any(String) });
  await s.service.close();
  expect(s.client.query).toHaveBeenCalledWith(
    'SELECT pg_advisory_unlock(hashtextextended($1,1152))',
    [buildTaskKey(request)],
  );
  // Nothing suspends it: the idle sweep keeps a watched sandbox hot.
  expect(s.sandbox.afterCancel).not.toHaveBeenCalled();
});

/**
 * A thread whose current owner is the fix run of checkout `group__app`,
 * suspended on question `tool-1` (posted when `posted`), for the reports of
 * its own and of other checkouts' watches.
 */
async function fixQuestionThread(posted: boolean) {
  const watch = withWatch();
  const sent: string[] = [];
  const send: NativeAgentSender = async (value) => {
    sent.push(value.text);
    return { ts: '1794740099.000001' };
  };
  const FIX = 'run-fix';
  const actions = new Set<string>(posted ? [`${FIX}:notice:question:tool-1`] : []);
  /** The thread's actions after each insert statement. */
  const statesAfterInserts: Set<string>[] = [];
  const snapshot = {
    status: 'suspended',
    context: {
      'durable-agentic-execution': {
        status: 'suspended',
        suspendPayload: {
          type: 'suspension',
          toolName: 'ask_user',
          toolCallId: 'tool-1',
          toolCallSuspended: { question: 'Which branch?' },
        },
      },
    },
  };
  const s = setup(watch.binding, {
    send,
    query: (sql, values) => {
      if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
        return { rows: [fixRow()], rowCount: 1 };
      if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q')) {
        const found = [...actions].some((a) => a.endsWith(`:${String(values[1])}`));
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      if (/^SELECT (1|action) FROM native_agents\.actions WHERE run_id=\$1 AND action/.test(sql)) {
        const asked = [
          ...[...sql.matchAll(/'([a-z:]+)'/g)].map((m) => m[1]!),
          ...(sql.includes('$2') ? [String(values[1])] : []),
        ];
        const rows = asked
          .filter((a) => actions.has(`${String(values[0])}:${a}`))
          .map((action) => ({ action }));
        return { rows, rowCount: rows.length };
      }
      if (sql.startsWith('INSERT INTO native_agents.actions')) {
        const result = insertActions(actions, sql, values);
        // What a reader could see after each statement.
        statesAfterInserts.push(new Set(actions));
        return result;
      }
      if (
        sql.startsWith(
          'SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
        )
      )
        return { rows: [{ run_id: FIX }], rowCount: 1 };
      return null;
    },
    storage: { getStore: async () => ({ getWorkflowRunById: async () => ({ snapshot }) }) },
  });
  const fixRow = () => ({
    ...s.row,
    run_id: FIX,
    accepted: { ...request, eventId: 'ci-fix:group__app:100' },
  });
  await passOnce(s);
  return { s, hooks: watch.hooks(), sent, actions, statesAfterInserts, FIX };
}

it("another checkout's watch ending leaves a fix run's question in place", async () => {
  vi.useFakeTimers();
  const t = await fixQuestionThread(true);
  // Checkout `group__other` of the same thread passes while the fix run of
  // `group__app` waits on its posted question.
  const other = { ...watchOf(), slug: 'group__other' };
  await t.hooks.report(t.s.workspaceId, other, 'group__other:1:bbbbbbbbbbbb:passed', 'CI passed.');
  expect(t.sent).toEqual(['CI passed.']);
  expect(t.actions.has(`${t.FIX}:notice:failure`)).toBe(false);
  // The question still holds its own watch: the answer resumes the fix run.
  expect(await t.hooks.fixRun(watchOf(), 'ci-fix:group__app:100')).toEqual({
    state: 'waiting',
    runId: t.FIX,
  });
  await t.s.service.close();
});

it('a withdrawal claims the question notice and records itself in one statement', async () => {
  vi.useFakeTimers();
  // The question's notice was not posted yet when the watch ends.
  const t = await fixQuestionThread(false);
  await t.hooks.report(
    t.s.workspaceId,
    watchOf(),
    'group__app:1:aaaaaaaaaaaa:expired',
    'CI watch expired.',
  );
  const claim = `${t.FIX}:notice:question:tool-1`;
  const failure = `${t.FIX}:notice:failure`;
  // Both are recorded: a presentation finds the notice taken and posts nothing.
  expect(t.actions.has(claim) && t.actions.has(failure)).toBe(true);
  // No reader ever sees the claim alone, which would look like a posted
  // question and route the requester's next message as its answer.
  expect(t.statesAfterInserts.some((state) => state.has(claim) && !state.has(failure))).toBe(false);
  // Under the run's notice lock.
  const locks = t.s.client.query.mock.calls.map(([sql]) => String(sql));
  const lock = locks.find((sql) => /^SELECT pg_advisory_lock\(/.test(sql));
  expect(lock, 'the report holds a lock').toBeDefined();
  expect(locks).toContain(lock!.replace('pg_advisory_lock(', 'pg_advisory_unlock('));
  expect(t.sent).toEqual([
    "CI watch expired. The fix run's open question is withdrawn; a new request in this thread starts fresh.",
  ]);
  await t.s.service.close();
});

/** The actions table's insert, also of several rows, one action per run. */
function insertActions(actions: Set<string>, sql: string, values: unknown[]) {
  const asked = [String(values[1])];
  if (sql.includes("($1,'notice:failure'")) asked.push('notice:failure');
  const rows = asked
    .filter((action) => !actions.has(`${String(values[0])}:${action}`))
    .map((action) => {
      actions.add(`${String(values[0])}:${action}`);
      return { action };
    });
  return { rows, rowCount: rows.length };
}

it('defers fix admission on a transient settings refusal before inserting a request', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    configured: () => {
      throw new ConfigUnavailable('CONFIG_TIMEOUT', true);
    },
  });
  await passOnce(s);
  expect(await watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).toEqual({
    outcome: 'busy',
    reason: 'CONFIG_TIMEOUT',
  });
  expect(
    s.client.query.mock.calls.some(([sql]) =>
      String(sql).includes('INSERT INTO native_agents.requests'),
    ),
  ).toBe(false);
  await s.service.close();
});

it('propagates a permanent settings error before fix admission', async () => {
  vi.useFakeTimers();
  const watch = withWatch();
  const error = new ConfigUnavailable('CONFIG_DOCUMENT', false);
  const s = setup(watch.binding, {
    send: async () => ({ ts: '1794740099.000001' }),
    configured: () => {
      throw error;
    },
  });
  await passOnce(s);
  await expect(watch.hooks().admitFix(s.workspaceId, watchOf(), 'fix', () => true)).rejects.toBe(
    error,
  );
  await s.service.close();
});

it.each([
  ['changed settings', true],
  ['a revoked authorization', false],
])('records that a new request was refused before its start for %s', async (_name, changed) => {
  let admitted = false;
  const recorded: unknown[] = [];
  const s = setup(
    {},
    {
      clientQuery: (sql, values) => {
        if (sql.includes('INSERT INTO native_agents.requests')) admitted = true;
        if (sql.startsWith('INSERT INTO native_agents.actions')) recorded.push(values[1]);
        return null;
      },
      query: (sql) => {
        if (sql.startsWith('SELECT owner FROM native_agents.tasks')) {
          const insert = s.client.query.mock.calls.find(([q]) =>
            q.includes('INSERT INTO native_agents.requests'),
          );
          return { rows: insert ? [{ owner: insert[1]?.[3] }] : [], rowCount: insert ? 1 : 0 };
        }
        return sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key') ||
          sql.endsWith("action='cancel'")
          ? { rows: [], rowCount: 0 }
          : null;
      },
      options: {
        channelInstructions: async () => (admitted && changed ? 'Changed' : ''),
        authority: async () => {
          if (admitted && !changed) throw new CoordinatorError(409, 'authorization_revoked');
        },
      },
    },
  );
  await s.service.start(request);
  expect(s.warn).toHaveBeenCalledWith(
    expect.stringContaining(
      `reason=${changed ? 'execution_policy_changed_start_fresh' : 'authorization_revoked'}`,
    ),
  );
  expect(recorded).toEqual([
    expect.stringMatching(/^answer-policy:[0-9a-f]{64}$/),
    ...(changed ? ['refused:settings-changed'] : []),
  ]);
  await s.service.close();
});

it.each([true, false])(
  'handles a fix tool refusal when marker persistence succeeds: %s',
  async (persisted) => {
    vi.useFakeTimers();
    const watch = withWatch();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const read = nativeConfiguration({
      adminUrl: 'http://admin',
      adminToken: 'synthetic',
      deployment: {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 5, perThread: 1 },
        execution: { maxInferenceInvocations: 4 },
      },
    });
    let marker: unknown;
    let cancelled = false;
    let uncertain = false;
    let failedReceipt = false;
    let checkingTool = false;
    const eventId = 'ci-fix:group__app:100';
    const s = setup(
      {
        ...watch.binding,
        prepare: async ({ authorize }) => {
          checkingTool = true;
          await expect(authorize()).rejects.toMatchObject({
            code: 'CONFIG_HTTP_503',
            transient: true,
          });
          checkingTool = false;
          return undefined;
        },
      },
      {
        configured: async () => {
          if (checkingTool) await read();
        },
        storage: { getStore: async () => undefined },
        clientQuery: (sql, values) => {
          if (
            sql.startsWith('INSERT INTO native_agents.actions') &&
            values[1] === 'fix-config-refusal'
          ) {
            if (!persisted) throw new Error('marker write failed');
            marker = values[0];
            return { rows: [], rowCount: 1 };
          }
          return null;
        },
        query: (sql, values) => {
          if (sql.startsWith('SELECT owner FROM native_agents.tasks')) {
            const insert = s.client.query.mock.calls.find(([q]) =>
              q.includes('INSERT INTO native_agents.requests'),
            );
            return { rows: insert ? [{ owner: insert[1]?.[3] }] : [], rowCount: insert ? 1 : 0 };
          }
          if (
            sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key') ||
            sql.endsWith("action='cancel'")
          )
            return { rows: [], rowCount: 0 };
          if (sql.startsWith('SELECT run_id FROM native_agents.requests'))
            return { rows: [{ run_id: marker }], rowCount: 1 };
          if (values[1] === 'fix-config-refusal')
            return {
              rows: [{}],
              rowCount:
                marker &&
                values[0] === marker &&
                !(
                  uncertain &&
                  sql.includes("task_key=$3 AND outcome='uncertain'") &&
                  values[2] === buildTaskKey(request)
                ) &&
                !(failedReceipt && sql.includes('WHERE run_id=$1)')) &&
                !(cancelled && sql.includes("action='cancel'"))
                  ? 1
                  : 0,
            };
          return null;
        },
      },
    );
    s.services.mockResolvedValue({
      unavailable: [],
      enabled: new Set(),
      services: {},
      catalog: {},
    });
    try {
      await passOnce(s);
      const started = s.service.start({ ...request, eventId });
      await vi.advanceTimersByTimeAsync(1000);
      const { runId } = await started;
      if (!persisted) {
        expect(s.warn).toHaveBeenCalledWith(expect.stringContaining('config refusal marker'));
        return;
      }
      expect(s.client.query).toHaveBeenCalledWith("SET LOCAL statement_timeout = '2s'");
      expect(marker).toBe(runId);
      expect(await watch.hooks().fixRun(watchOf(), eventId)).toEqual({
        state: 'ended',
        runId,
        transientConfigRefusal: true,
      });
      uncertain = true;
      expect(await watch.hooks().fixRun(watchOf(), eventId)).toEqual({ state: 'ended', runId });
      uncertain = false;
      failedReceipt = true;
      expect(await watch.hooks().fixRun(watchOf(), eventId)).toEqual({ state: 'ended', runId });
      failedReceipt = false;
      cancelled = true;
      expect(await watch.hooks().fixRun(watchOf(), eventId)).toEqual({ state: 'ended', runId });
    } finally {
      fetch.mockRestore();
      await s.service.close();
    }
  },
);

it('a run whose mention refusal could not be made durable ends before its model; other binding failures only cost the tools', async () => {
  for (const [failure, modelBound] of [
    [new CoordinatorError(409, MENTION_REFUSAL_UNRECORDED), false],
    [new Error('ENOSPC: no space left on device'), true],
  ] as const) {
    const binding = vi.spyOn(sandboxTools, 'createSandboxBinding').mockRejectedValue(failure);
    const bindModel = vi.fn((selection: Parameters<NativeAgentOptions['bindModel']>[0]) =>
      testModel('http://unused', 'synthetic', selection),
    );
    const r = setup(
      { prepare: async () => ({}) as never },
      {
        storage: { getStore: async () => undefined },
        options: { bindModel },
        query: (sql) =>
          sql.startsWith('SELECT count(*)::int AS n FROM native_agents.requests')
            ? { rows: [{ n: 1 }], rowCount: 1 }
            : sql.startsWith('SELECT owner FROM native_agents.tasks')
              ? admitted()
                ? { rows: [{ owner: admitted()![3] }], rowCount: 1 }
                : { rows: [], rowCount: 0 }
              : sql.startsWith(
                    'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
                  ) ||
                  sql.startsWith(
                    "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
                  )
                ? { rows: [], rowCount: 0 }
                : null,
      },
    );
    // The thread's owner is the admitted run's.
    const admitted = () =>
      (r.client.query.mock.calls as unknown as [string, unknown[]?][]).find(([sql]) =>
        sql.includes('INSERT INTO native_agents.requests'),
      )?.[1];
    r.services.mockResolvedValue({
      unavailable: [],
      enabled: new Set(),
      services: {},
      catalog: {},
    });
    try {
      await r.service.start({ ...request, eventId: 'EvMentionMarker' });
      await r.service.close();
      expect(binding, failure.message).toHaveBeenCalledTimes(1);
      // Without a model, the run retains no answer: nothing it says replaces the refusal.
      expect(bindModel, failure.message).toHaveBeenCalledTimes(modelBound ? 1 : 0);
      expect(
        r.warn.mock.calls.some(([line]) => String(line).includes('coding tools unavailable')),
      ).toBe(modelBound);
    } finally {
      binding.mockRestore();
    }
  }
});
