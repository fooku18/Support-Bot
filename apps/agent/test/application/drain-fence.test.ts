import { afterEach, expect, it, vi } from 'vitest';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';
import { digest } from '../../src/application/agent-support.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';

function setup(coding?: unknown) {
  const query = vi.fn(async (sql: string) => ({
    rows: sql.includes('count(*)') ? [{ count: 0 }] : [],
  }));
  const agent = createNativeAgentService({
    pool: { query },
    coding,
    send: vi.fn(),
    sandboxSweepMs: 100,
  } as unknown as NativeAgentOptions);
  return { agent, query };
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
  expect(
    await hooks.admitFix(
      digest('v1:I1:T1:C1:1.0'),
      {
        fix: { eventId: 'fix' },
        thread: { installationId: 'I1', teamId: 'T1', channelId: 'C1', rootTs: '1.0' },
      } as never,
      'fix',
      () => true,
    ),
  ).toEqual({ outcome: 'busy', reason: 'native_agent_fenced' });
  finishWrite();
  await vi.advanceTimersByTimeAsync(100);
  expect(await agent.operations()).toMatchObject({ admitted: 0, idle: true });
  await agent.close();
});
