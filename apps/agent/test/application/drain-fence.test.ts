import { afterEach, expect, it, vi } from 'vitest';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';
import { digest } from '../../src/application/agent-support.js';
import { fixEventId } from '../../src/domain/publication/ci-watch.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';

import * as sandboxTools from '../../src/mastra/tools/sandbox.js';
import * as runtime from '../../src/mastra/runtime/agent.js';
import { request, setupSandboxService } from './sandbox-service-fixture.js';

function setup(coding?: unknown, pool: object = {}) {
  const query = vi.fn(async (sql: string) => ({
    rows: sql.includes('count(*)') ? [{ count: 0 }] : [],
  }));
  const warn = vi.fn();
  const agent = createNativeAgentService({
    log: { warn },
    pool: { query, ...pool },
    coding,
    send: vi.fn(),
    sandboxSweepMs: 100,
  } as unknown as NativeAgentOptions);
  return { agent, query, warn };
}

afterEach(() => vi.useRealTimers());

it('renews only the live epoch for exactly 900 seconds', async () => {
  vi.useFakeTimers();
  const { agent } = setup();
  const { epoch } = agent.fence('1');
  vi.advanceTimersByTime(899000);
  for (const owner of ['1', '2']) expect(() => agent.fence(owner)).toThrow('fence_held');
  expect(() => agent.unfence({ owner: '2' })).toThrow('fence_held');
  for (const [owner, key] of [
    ['1', 'stale'],
    ['2', epoch],
  ] as const)
    expect(() => agent.renewFence(owner, key)).toThrow('fence_lost');
  expect(await agent.operations()).toMatchObject({
    accepting: false,
    fence: { owner: '1', secondsLeft: 1 },
  });
  agent.renewFence('1', epoch);
  vi.advanceTimersByTime(899999);
  expect(() => agent.fence('2')).toThrow('fence_held');
  vi.advanceTimersByTime(1);
  expect(() => agent.renewFence('1', epoch)).toThrow('fence_lost');
  expect(await agent.operations()).toMatchObject({ accepting: true, fence: null });
  const next = agent.fence('1');
  expect(next.epoch).not.toBe(epoch);
  agent.unfence({ force: true });
  expect(() => agent.renewFence('1', next.epoch)).toThrow('fence_lost');
  agent.fence('2');
  agent.unfence({ owner: '2' });
  expect(await agent.operations()).toMatchObject({ accepting: true });
});

it('refuses intake and skips recovery while fenced', async () => {
  const { agent, query } = setup();
  agent.fence('1');
  await expect(agent.start({} as never)).rejects.toThrow('native_agent_fenced');
  await expect(agent.followup({} as never, 'owner')).rejects.toThrow('native_agent_fenced');
  await expect(agent.resume('run', 'actor', 'owner', 'tool', 'answer')).rejects.toThrow(
    'native_agent_fenced',
  );
  await agent.recoverInterrupted();
  expect(query).not.toHaveBeenCalled();
});

it('counts a held watch pass until its write settles and defers fix admission as busy', async () => {
  vi.useFakeTimers();
  let finishWrite!: () => void;
  const write = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  let hooks!: CiWatchHooks;
  const pass = vi.fn(async (after: (provider: unknown) => Promise<void>) => after({}));
  const { agent } = setup({
    sandbox: { pass },
    watch: {
      poller: {
        pass: async (h: CiWatchHooks) => {
          hooks = h;
          await write;
        },
      },
    },
  });
  await vi.advanceTimersByTimeAsync(100);
  agent.fence('1');
  await vi.advanceTimersByTimeAsync(500);
  expect(pass).toHaveBeenCalledTimes(1);
  expect(await agent.operations()).toMatchObject({ admitted: 1, idle: false });
  for (const retry of [0, 1, 2] as const) {
    expect(
      await hooks.admitFix(
        digest('v1:I1:T1:C1:1.0'),
        {
          slug: 'group__app',
          fix: { retry, pipelineId: 100, eventId: fixEventId('group__app', 100, retry) },
          thread: { installationId: 'I1', teamId: 'T1', channelId: 'C1', rootTs: '1.0' },
        } as never,
        'fix',
        () => true,
      ),
    ).toEqual({ outcome: 'busy', reason: 'native_agent_fenced' });
  }
  finishWrite();
  await vi.advanceTimersByTimeAsync(100);
  expect(await agent.operations()).toMatchObject({ admitted: 0, idle: true });
  await agent.close();
});

it('checks the fence again when interrupted rows arrive from storage', async () => {
  const { agent, query, warn } = setup();
  query.mockImplementationOnce(async () => {
    agent.fence('1');
    return { rows: [{ run_id: 'interrupted', actor: 'U1', owner: 'owner' }] } as never;
  });
  await agent.recoverInterrupted();
  expect(query).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
});

it('defers route recovery when the fence is acquired during its lookup', async () => {
  vi.useFakeTimers();
  const { agent, query, warn } = setup();
  const rows = [{ run_id: 'routed' }];
  const none = { rows: [] };
  query
    .mockResolvedValueOnce(none)
    .mockResolvedValueOnce(none)
    .mockImplementationOnce(async () => {
      agent.fence('1');
      return { rows } as never;
    });
  await agent.recoverInterrupted();
  expect(query).toHaveBeenCalledTimes(3);
  expect(warn).not.toHaveBeenCalled();
  query
    .mockResolvedValueOnce(none)
    .mockResolvedValueOnce(none)
    .mockResolvedValueOnce({ rows } as never);
  agent.unfence({ owner: '1' });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    warn.mock.calls.filter(
      ([line]) => line === 'native interrupted coding route resumed run_id=routed',
    ),
  ).toHaveLength(1);
  await agent.close();
});

it.each(['release', 'expiry'])(
  'retries deferred restart recovery once on lease %s',
  async (end) => {
    vi.useFakeTimers();
    const { agent, query, warn } = setup();
    let epoch = '';
    const rows = [{ run_id: 'interrupted', actor: 'U1', owner: 'owner' }];
    query.mockResolvedValueOnce({ rows: [] });
    query.mockImplementationOnce(async () => {
      epoch = agent.fence('1').epoch;
      return { rows } as never;
    });
    query.mockResolvedValueOnce({ rows: [] });
    query.mockImplementationOnce(async () => ({ rows }) as never);
    await agent.recoverInterrupted();
    await vi.advanceTimersByTimeAsync(300_000);
    await agent.recoverInterrupted();
    agent.renewFence('1', epoch);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(warn).not.toHaveBeenCalled();
    if (end === 'release') agent.unfence({ owner: '1' });
    else await vi.advanceTimersByTimeAsync(300_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('native interrupted run presented run_id=interrupted');
    await vi.advanceTimersByTimeAsync(900_000);
    expect(query.mock.calls.filter(([sql]) => sql.includes('AS actor'))).toHaveLength(2);
    await agent.close();
  },
);

it.each([
  'fence before acceptance',
  'fence after acceptance',
  'shutdown after acceptance',
] as const)('handles a confirmed plan with %s', async (when) => {
  let closed: Promise<void> | undefined;
  let owner = '';
  let accepted: boolean | undefined;
  const recorded: string[] = [];
  let finishCoding!: () => void;
  const coding = new Promise<void>((resolve) => {
    finishCoding = resolve;
  });
  const s = setupSandboxService(
    { prepare: async () => ({}) as never },
    {
      send: vi.fn(),
      storage: { getStore: async () => undefined },
      codingModel: true,
      query(sql, values) {
        if (sql.startsWith('INSERT INTO native_agents.actions')) recorded.push(String(values[1]));
        if (sql.startsWith('SELECT owner')) return { rows: [{ owner }], rowCount: 1 };
        if (sql.includes('count(*)')) return { rows: [{ count: 0, n: 1 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      clientQuery(sql, values) {
        if (sql.startsWith('INSERT INTO native_agents.requests')) owner = values[3] as string;
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks'))
          return { rows: [{ owner, run_id: 'planner' }], rowCount: 1 };
        return null;
      },
    },
  );
  const codingStarted = vi.fn();
  s.services.mockImplementation(async (identity) => {
    if (identity.phase === 'coding') {
      codingStarted();
      if (when !== 'shutdown after acceptance') await coding;
      throw new Error('end synthetic coding run');
    }
    return { unavailable: [], enabled: new Set(), services: {}, catalog: {} };
  });
  const binding = vi
    .spyOn(sandboxTools, 'createSandboxBinding')
    .mockImplementation(async (options) => {
      if (when === 'fence before acceptance') s.service.fence('1');
      accepted = await options.handoff!('confirmed plan');
      if (when === 'fence after acceptance') s.service.fence('1');
      if (when === 'shutdown after acceptance') closed = s.service.close();
      throw new Error('end synthetic binding');
    });
  const model = vi.spyOn(runtime, 'createNativeRuntime').mockImplementation(() => {
    throw new Error('end synthetic planning run');
  });
  try {
    await s.service.start(request);
    await closed;
    expect(accepted).toBe(true);
    expect(recorded).toContain('plan-handoff');
    if (when === 'shutdown after acceptance') {
      expect(closed).toBeDefined();
      expect(s.services.mock.calls.some(([identity]) => identity.phase === 'coding')).toBe(false);
    } else {
      await vi.waitFor(() => expect(codingStarted).toHaveBeenCalledOnce());
      expect(await s.service.operations()).toMatchObject({
        idle: false,
        accepting: false,
        active: [expect.any(String)],
      });
    }
  } finally {
    finishCoding();
    await s.service.close();
    model.mockRestore();
    binding.mockRestore();
  }
  expect(await s.service.operations()).toMatchObject({ idle: true });
});

it('requires a fresh receipt read when tracked work settles during a fenced status poll', async () => {
  vi.useFakeTimers();
  let finishPass!: () => void;
  const pass = new Promise<void>((resolve) => {
    finishPass = resolve;
  });
  const { agent, query } = setup({ sandbox: { pass: () => pass } });
  await vi.advanceTimersByTimeAsync(100);
  agent.fence('1');
  let unacknowledged = 0;
  let first = true;
  query.mockImplementation(async (sql) => {
    if (!sql.includes('count(*)')) return { rows: [] };
    if (!sql.includes("a.action LIKE 'notice:%'")) return { rows: [{ count: 0 }] };
    const count = unacknowledged;
    if (first) {
      first = false;
      unacknowledged = 1;
      finishPass();
      await pass;
    }
    return { rows: [{ count }] };
  });
  expect(await agent.operations()).toMatchObject({ admitted: 0, unknownNotices: 0, idle: false });
  expect(await agent.operations()).toMatchObject({ unknownNotices: 1, idle: false });
  unacknowledged = 0;
  expect(await agent.operations()).toMatchObject({ unknownNotices: 0, idle: true });
  await agent.close();
});

it.each(['fenced', 'closing'] as const)(
  'counts the watch pass around a ready write and refuses to start one while %s',
  async (state) => {
    vi.useFakeTimers();
    let finishPass!: () => void;
    const held = new Promise<void>((resolve) => {
      finishPass = resolve;
    });
    let hooks!: CiWatchHooks;
    const lockQueries: string[] = [];
    const { agent } = setup(
      {
        sandbox: { pass: async (after: (provider: unknown) => Promise<void>) => after({}) },
        watch: {
          poller: {
            pass: async (h: CiWatchHooks) => {
              hooks = h;
              await held;
            },
          },
        },
      },
      {
        options: { max: 10 },
        connect: async () => ({
          query: async (sql: string) => {
            lockQueries.push(sql);
            return { rows: [{ held: true }] };
          },
          on: () => {},
          off: () => {},
          release: () => {},
        }),
      },
    );
    await vi.advanceTimersByTimeAsync(100);
    const closed = state === 'closing' ? agent.close() : undefined;
    if (state === 'fenced') agent.fence('1');
    expect(await agent.operations()).toMatchObject({ admitted: 1, idle: false });
    const watch = {
      thread: { installationId: 'I1', teamId: 'T1', channelId: 'C1', rootTs: '1.0' },
    } as never;
    const action = vi.fn(async () => 'sent');
    expect(await hooks.exclusive(digest('v1:I1:T1:C1:1.0'), watch, action)).toEqual({
      held: false,
      reason: state === 'closing' ? 'native_agent_closing' : 'native_agent_fenced',
    });
    expect(action).not.toHaveBeenCalled();
    expect(lockQueries).toEqual([]);
    if (state === 'fenced') {
      agent.unfence({ owner: '1' });
      expect(await hooks.exclusive(digest('v1:I1:T1:C1:1.0'), watch, action)).toEqual({
        held: true,
        value: 'sent',
      });
      expect(lockQueries).toHaveLength(2);
    }
    finishPass();
    await (closed ?? agent.close());
    expect(await agent.operations()).toMatchObject({ admitted: 0 });
  },
);
