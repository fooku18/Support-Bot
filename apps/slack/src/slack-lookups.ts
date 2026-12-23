import { asSlackPostError } from './slackclient.js';

/** A lookup that has waited this long is dropped the next time the queue moves. */
const START_MS = 2_000;
const CONCURRENT = 3;

/**
 * Runs best-effort Slack lookups first in, first out, three at a time. The
 * result is `undefined` when a lookup failed or was dropped: it waited
 * `START_MS`, or Slack limited the rate meanwhile. Waiting lookups stay here
 * and not in the Slack SDK's queue, which would still send them after a rate
 * limit. With the client's timeout, `START_MS` bounds the delay of a lookup.
 */
export function createLookupQueue(): <T>(lookup: () => Promise<T>) => Promise<T | undefined> {
  const queue: Array<{ until: number; start: () => void; drop: () => void }> = [];
  let active = 0;
  let limitedUntil = 0;

  function pump() {
    while (queue.length) {
      const { until, start, drop } = queue[0]!;
      const now = Date.now();
      const dropped = now >= until || now < limitedUntil;
      if (!dropped && active >= CONCURRENT) return;
      queue.shift();
      if (dropped) drop();
      else start();
    }
  }
  async function run<T>(lookup: () => Promise<T>): Promise<T | undefined> {
    active++;
    try {
      return await lookup();
    } catch (error) {
      const { failure } = asSlackPostError(error);
      // Lookups run at the same time: a shorter limit never ends a longer one.
      if (failure.kind === 'rate_limited')
        limitedUntil = Math.max(limitedUntil, Date.now() + failure.retryAfterMs);
      return undefined;
    } finally {
      active--;
      pump();
    }
  }

  return (lookup) =>
    new Promise((resolve) => {
      queue.push({
        until: Date.now() + START_MS,
        start: () => resolve(run(lookup)),
        drop: () => resolve(undefined),
      });
      pump();
    });
}
