import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSlackClient } from '../src/slackclient.js';
import { createUserNames, NAME_TIMEOUT_MS } from '../src/user-names.js';

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

const profile = (display_name: string, real_name = '') => ({
  ok: true,
  user: { profile: { display_name, real_name } },
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `U${from + i}`);
function names(info: (args: { user: string }) => Promise<unknown>) {
  const calls = vi.fn(info);
  return { calls, read: createUserNames({ users: { info: calls as never } }) };
}
/** Resolves `work` under fake timers and returns how long it took. */
async function timed<T>(work: Promise<T>) {
  const started = Date.now();
  let ended = started;
  const settled = work.then((value) => ((ended = Date.now()), value));
  await vi.runAllTimersAsync();
  return { value: await settled, ms: ended - started };
}

it('prefers the display name, cleans it and leaves out a user without a name', async () => {
  const users: Record<string, unknown> = {
    U1: profile('Alex\u0000 \u001b[1mExample\n'),
    U2: profile(' \u0007 ', 'Robin Example'),
    U3: { ok: true, user: { real_name: 'Kim Example' } },
    U4: profile('', ''),
    W5: profile(`${'x'.repeat(79)}😀`),
    U6: { ok: true },
  };
  const { read } = names(async ({ user }) => users[user]);
  expect(await read(Object.keys(users))).toEqual({
    U1: 'Alex [1mExample',
    U2: 'Robin Example',
    U3: 'Kim Example',
    W5: 'x'.repeat(79),
  });
});

it('keeps a name for an hour and asks again after a failure', async () => {
  let fails = true;
  const { calls, read } = names(async ({ user }) => {
    if (user === 'U2' && fails) throw new Error('unavailable');
    return profile(`Name ${user}`);
  });
  expect(await read(['U1', 'U2'])).toEqual({ U1: 'Name U1' });
  fails = false;
  expect(await read(['U1', 'U2'])).toEqual({ U1: 'Name U1', U2: 'Name U2' });
  expect(calls.mock.calls.map(([{ user }]) => user)).toEqual(['U1', 'U2', 'U2']);
  vi.advanceTimersByTime(60 * 60_000);
  await read(['U1']);
  expect(calls).toHaveBeenCalledTimes(4);
});

it('forgets the oldest names beyond the cache limit', async () => {
  const { calls, read } = names(async ({ user }) => profile(user));
  await read(ids(10_001));
  calls.mockClear();
  await read(['U0', 'U10000']);
  expect(calls.mock.calls).toEqual([[{ user: 'U0' }]]);
});

it('asks for three users at a time and stops starting lookups after two seconds', async () => {
  let open = 0;
  let most = 0;
  const started: number[] = [];
  const begin = Date.now();
  const { calls, read } = names(async () => {
    started.push(Date.now() - begin);
    most = Math.max(most, ++open);
    await wait(NAME_TIMEOUT_MS - 1);
    open--;
    throw new Error('timeout');
  });
  // The second read shares the slots: it waits no longer and starts nothing late.
  const [first, second] = await Promise.all([timed(read(ids(30))), timed(read(ids(30, 100)))]);
  expect([first.value, second.value]).toEqual([{}, {}]);
  expect(Math.max(first.ms, second.ms)).toBeLessThanOrEqual(4_000);
  expect(most).toBe(3);
  expect(calls).toHaveBeenCalledTimes(6);
  expect(Math.max(...started)).toBeLessThan(2_000);
  expect(await timed(read([]))).toEqual({ value: {}, ms: 0 });
});

it('starts no lookup while Slack limits the rate, and keeps the names it has', async () => {
  let limited = false;
  const { calls, read } = names(async ({ user }) => {
    if (limited)
      throw Object.assign(new Error('limited'), {
        code: 'slack_webapi_rate_limited_error',
        retryAfter: 30,
      });
    return profile(user);
  });
  await read(['U1']);
  limited = true;
  calls.mockClear();
  const during = await timed(read(['U1', ...ids(20, 10)]));
  expect(during).toEqual({ value: { U1: 'U1' }, ms: 0 });
  expect(calls).toHaveBeenCalledTimes(3);
  limited = false;
  expect(await read(['U10'])).toEqual({});
  expect(calls).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(30_000);
  expect(await read(['U10'])).toEqual({ U10: 'U10' });
});

it('waits for the longest of several rate limits', async () => {
  const limits: Record<string, number> = { U1: 60, U2: 1 };
  const { calls, read } = names(async ({ user }) => {
    if (!limits[user]) return profile(user);
    // The shorter limit arrives after the longer one.
    if (user === 'U2') await wait(100);
    throw Object.assign(new Error('limited'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: limits[user],
    });
  });
  expect(await timed(read(['U1', 'U2']))).toEqual({ value: {}, ms: 100 });
  vi.advanceTimersByTime(59_899);
  expect(await read(['U3'])).toEqual({});
  expect(calls).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  expect(await read(['U3'])).toEqual({ U3: 'U3' });
});

it('gives up on a Slack server that does not answer, without a retry', async () => {
  vi.useRealTimers();
  let requests = 0;
  const server = createServer((req) => void (requests++, req.resume()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = createSlackClient('synthetic', {
      slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      timeoutMs: 1_000,
    });
    expect(await createUserNames(client)(['U1'])).toEqual({});
    expect(requests).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
