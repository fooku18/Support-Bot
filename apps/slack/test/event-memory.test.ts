import { describe, expect, it, vi } from 'vitest';
import { createEventMemory } from '../src/event-memory.js';

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('Slack event memory', () => {
  it('keeps a pending handling joinable past the limit and evicts only settled ones', async () => {
    let clock = 0;
    const joined = vi.fn();
    const once = createEventMemory({ ms: 1_000, limit: 2, joined, now: () => clock });
    const slow = deferred();
    const first = vi.fn(() => slow.promise);
    const handling = once('mention', 'Ev0', first);
    for (let i = 1; i <= 5; i++) await once('mention', `Ev${i}`, async () => {});
    await settle();
    // Far past the age and the count: the handling in flight is still joined.
    clock = 10_000;
    await once('mention', 'Ev6', async () => {});
    const redelivered = vi.fn(async () => {});
    expect(once('mention', 'Ev0', redelivered)).toBe(handling);
    expect(redelivered).not.toHaveBeenCalled();
    expect(joined).toHaveBeenCalledWith('mention', 'Ev0');
    // Settled handlings beyond the limit are forgotten, oldest first.
    const again = vi.fn(async () => {});
    await once('mention', 'Ev1', again);
    expect(again).toHaveBeenCalledOnce();
    // Once it succeeds, it is remembered as handled.
    slow.resolve();
    await handling;
    await settle();
    const later = vi.fn(async () => {});
    await once('mention', 'Ev0', later);
    expect(later).not.toHaveBeenCalled();
    expect(first).toHaveBeenCalledOnce();
  });

  it('forgets a failed handling so the next delivery runs again', async () => {
    const once = createEventMemory({ ms: 1_000, limit: 10, joined: () => {} });
    const failing = deferred();
    const handling = once('reply', 'Ev1', () => failing.promise);
    failing.reject(new Error('transient'));
    await expect(handling).rejects.toThrow('transient');
    await settle();
    const retried = vi.fn(async () => {});
    await once('reply', 'Ev1', retried);
    expect(retried).toHaveBeenCalledOnce();
  });

  it('runs an event without an ID every time', async () => {
    const once = createEventMemory({ ms: 1_000, limit: 10, joined: () => {} });
    const work = vi.fn(async () => {});
    await once('mention', undefined, work);
    await once('mention', undefined, work);
    expect(work).toHaveBeenCalledTimes(2);
  });
});
