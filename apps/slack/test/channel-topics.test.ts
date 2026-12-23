import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SLACK_TOPIC_CHARS } from '../../agent/src/contracts/slack-messages.js';
import { createChannelTopics } from '../src/channel-topics.js';
import { createSlackClient } from '../src/slackclient.js';

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

const answer = (value: unknown) => ({ ok: true, channel: { topic: { value } } });
const limited = (retryAfter: number) =>
  Object.assign(new Error('limited'), { code: 'slack_webapi_rate_limited_error', retryAfter });
function topics(info: (args: { channel: string }) => Promise<unknown>) {
  const calls = vi.fn(info);
  return { calls, read: createChannelTopics({ conversations: { info: calls as never } }) };
}
const unavailable = { status: 'unavailable' };

it('tells a topic, no topic and an unreadable topic apart', async () => {
  const channels: Record<string, unknown> = {
    C1: answer('First responder this week: <@U0123456789>'),
    C2: answer(''),
    C3: answer(' \n\u0007 '),
    C4: { ok: true, channel: {} },
    C5: { ok: true },
  };
  const { read } = topics(async ({ channel }) => {
    if (!channels[channel]) throw new Error('channel_not_found');
    return channels[channel];
  });
  expect(await read('C1')).toEqual({
    status: 'set',
    text: 'First responder this week: <@U0123456789>',
  });
  expect(await read('C2')).toEqual({ status: 'none' });
  expect(await read('C3')).toEqual({ status: 'none' });
  for (const id of ['C4', 'C5', 'C6']) expect(await read(id)).toEqual(unavailable);
});

it('strips control characters and bounds the length without cutting a mention', async () => {
  const mention = '<@U0123456789>';
  const values: Record<string, string> = {
    C1: `On\u0000 call:\r\n${mention}\u2028\u001b[1m now`,
    C2: 'x'.repeat(SLACK_TOPIC_CHARS),
    C3: `${'x'.repeat(SLACK_TOPIC_CHARS - 5)}${mention}`,
    C4: `${'x'.repeat(SLACK_TOPIC_CHARS - 2)}😀😀`,
  };
  const { read } = topics(async ({ channel }) => answer(values[channel]));
  expect(await read('C1')).toEqual({ status: 'set', text: `On call: ${mention} [1m now` });
  expect(await read('C2')).toEqual({ status: 'set', text: values.C2 });
  expect(await read('C3')).toEqual({
    status: 'set',
    text: `${'x'.repeat(SLACK_TOPIC_CHARS - 5)}…`,
  });
  expect(await read('C4')).toEqual({
    status: 'set',
    text: `${'x'.repeat(SLACK_TOPIC_CHARS - 2)}…`,
  });
});

it('keeps a topic for a minute per channel and never keeps a failure', async () => {
  let value: string | undefined = 'first';
  const { calls, read } = topics(async () => {
    if (value === undefined) throw new Error('unavailable');
    return answer(value);
  });
  expect(await read('C1')).toEqual({ status: 'set', text: 'first' });
  value = 'second';
  vi.advanceTimersByTime(59_999);
  expect(await read('C1')).toEqual({ status: 'set', text: 'first' });
  expect(await read('C2')).toEqual({ status: 'set', text: 'second' });
  expect(calls).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  expect(await read('C1')).toEqual({ status: 'set', text: 'second' });
  // An expired topic is not passed off as the current one.
  vi.advanceTimersByTime(60_000);
  value = undefined;
  expect(await read('C1')).toEqual(unavailable);
  value = '';
  expect(await read('C1')).toEqual({ status: 'none' });
});

it('forgets the oldest topics beyond the cache limit', async () => {
  const { calls, read } = topics(async ({ channel }) => answer(channel));
  for (let i = 0; i <= 10_000; i++) await read(`C${i}`);
  calls.mockClear();
  await read('C0');
  await read('C10000');
  expect(calls.mock.calls).toEqual([[{ channel: 'C0' }]]);
});

it('shares one lookup between requests of a channel at the same time', async () => {
  const { calls, read } = topics(async () => answer('shared'));
  expect(await Promise.all([read('C1'), read('C1')])).toEqual([
    { status: 'set', text: 'shared' },
    { status: 'set', text: 'shared' },
  ]);
  expect(calls).toHaveBeenCalledTimes(1);
});

it('starts no lookup until the longest rate limit ends, and keeps fresh topics', async () => {
  const limits: Record<string, number> = { C2: 30, C3: 1 };
  const { calls, read } = topics(async ({ channel }) => {
    if (limits[channel]) throw limited(limits[channel]);
    return answer(channel);
  });
  await read('C1');
  expect(await Promise.all([read('C2'), read('C3')])).toEqual([unavailable, unavailable]);
  calls.mockClear();
  vi.advanceTimersByTime(29_999);
  expect(await read('C1')).toEqual({ status: 'set', text: 'C1' });
  expect(await read('C4')).toEqual(unavailable);
  expect(calls).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(await read('C4')).toEqual({ status: 'set', text: 'C4' });
});

const channels = (count: number) => Array.from({ length: count }, (_, i) => `C${i + 1}`);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('never sends the waiting lookups once Slack limits the rate', async () => {
  vi.useRealTimers();
  const asked: string[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const channel = new URLSearchParams(Buffer.concat(parts).toString()).get('channel')!;
    asked.push(channel);
    if (channel === 'C1') {
      res.writeHead(429, { 'retry-after': '30' }).end();
      return;
    }
    await wait(100);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer(channel)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const read = createChannelTopics(
      createSlackClient('synthetic', {
        slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      }),
    );
    expect(await Promise.all(channels(12).map(read))).toEqual([
      unavailable,
      { status: 'set', text: 'C2' },
      { status: 'set', text: 'C3' },
      ...Array(9).fill(unavailable),
    ]);
    expect(asked.sort()).toEqual(['C1', 'C2', 'C3']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('answers at once during a rate limit, also while other lookups run', async () => {
  const { calls, read } = topics(async ({ channel }) => {
    if (channel === 'C1') throw limited(30);
    await wait(1_000);
    return answer(channel);
  });
  const running = Promise.all(channels(3).map(read));
  await vi.advanceTimersByTimeAsync(0);
  const started = Date.now();
  expect(await read('C4')).toEqual(unavailable);
  expect(await read('C5')).toEqual(unavailable);
  expect(Date.now()).toBe(started);
  expect(calls).toHaveBeenCalledTimes(3);
  await vi.runAllTimersAsync();
  await running;
});

it('drops a lookup that could not start within two seconds', async () => {
  const { calls, read } = topics(async ({ channel }) => {
    await wait(channel === 'C1' ? 1_999 : 2_000);
    return answer(channel);
  });
  const reads = Promise.all(channels(5).map(read));
  await vi.runAllTimersAsync();
  // C4 took the slot that C1 left just in time; C5 waited too long.
  expect(await reads).toEqual([
    ...channels(4).map((text) => ({ status: 'set', text })),
    unavailable,
  ]);
  expect(calls.mock.calls.map(([{ channel }]) => channel)).toEqual(channels(4));
  // A dropped lookup is not kept: the next request asks again.
  const again = read('C5');
  await vi.runAllTimersAsync();
  expect(await again).toEqual({ status: 'set', text: 'C5' });
});

it('gives up on a Slack server that does not answer, without a retry', async () => {
  vi.useRealTimers();
  let requests = 0;
  const server = createServer((req) => void (requests++, req.resume()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = createSlackClient('synthetic', {
      slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      timeoutMs: 200,
    });
    expect(await createChannelTopics(client)('C1')).toEqual(unavailable);
    expect(requests).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
