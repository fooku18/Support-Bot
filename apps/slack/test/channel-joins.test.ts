import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelJoins } from '../src/channel-joins.js';

/** A promise and its resolver. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('waiting for the join of a channel', () => {
  it('uses a join that is known, until 10 s after it finished', async () => {
    const joins = new ChannelJoins();
    const request = deferred<boolean>();
    joins.add('T1', 'C1', request.promise);
    // The request's own time doesn't count.
    await vi.advanceTimersByTimeAsync(9_000);
    const during = joins.turnedOn('T1', 'C1');
    await vi.advanceTimersByTimeAsync(4_000);
    request.resolve(true);
    expect(await during).toBe(true);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await joins.turnedOn('T1', 'C1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const after = joins.turnedOn('T1', 'C1');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await after).toBe(false);
  });

  it('waits 3 s for a join to arrive, then as long as its request takes', async () => {
    const joins = new ChannelJoins();
    const both = Promise.all([joins.turnedOn('T1', 'C1'), joins.turnedOn('T1', 'C1')]);
    await vi.advanceTimersByTimeAsync(2_999);
    const request = deferred<boolean>();
    joins.add('T1', 'C1', request.promise);
    await vi.advanceTimersByTimeAsync(9_000);
    request.resolve(true);
    expect(await both).toEqual([true, true]);
  });

  it('ends after 3 s without a join, and at once after a failed one', async () => {
    const joins = new ChannelJoins();
    const settled = vi.fn();
    void joins.turnedOn('T1', 'C1').then(settled);
    // The same channel ID in another workspace, and another channel.
    joins.add('T2', 'C1', Promise.resolve(true));
    joins.add('T1', 'C2', Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(false);
    joins.add('T1', 'C1', Promise.resolve(false));
    expect(await joins.turnedOn('T1', 'C1')).toBe(false);
  });

  it('keeps a later join for its own 10 s', async () => {
    const joins = new ChannelJoins();
    joins.add('T1', 'C1', Promise.resolve(false));
    await vi.advanceTimersByTimeAsync(9_000);
    joins.add('T1', 'C1', Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await joins.turnedOn('T1', 'C1')).toBe(true);
  });
});
