import type { WebClient } from '@slack/web-api';
import { SLACK_NAME_CHARS, type SlackUserNames } from '../../agent/src/contracts/slack-messages.js';
import { asSlackPostError } from './slackclient.js';

/** Request timeout of the names client; with `START_MS` it bounds the delay of a read. */
export const NAME_TIMEOUT_MS = 2_000;
const START_MS = 2_000;
const CONCURRENT = 3;
const CACHE_MS = 60 * 60_000;
const CACHE_ENTRIES = 10_000;

/**
 * Names of a workspace's users for the messages the model reads. Best effort:
 * a user who can't be read is left out, and nothing here fails or waits long.
 * All reads share one queue, first in, first out, with three requests at a
 * time. A lookup that couldn't start within 2 s of its read is dropped, so a
 * read waits at most `START_MS` + `NAME_TIMEOUT_MS`. A rate limit drops all
 * lookups until it ends: the checks of files and cross-posts use `users.info`
 * too. The authority check of a request does not.
 *
 * `client` belongs to this lookup alone, without retries and with
 * `NAME_TIMEOUT_MS`: the adapter's other calls never queue behind it.
 */
export function createUserNames(client: {
  users: Pick<WebClient['users'], 'info'>;
}): (ids: string[]) => Promise<SlackUserNames> {
  const cache = new Map<string, { name: string; at: number }>();
  const queue: Array<{ id: string; until: number; done: () => void }> = [];
  let active = 0;
  let limitedUntil = 0;

  function cached(id: string) {
    const entry = cache.get(id);
    return entry && Date.now() - entry.at < CACHE_MS ? entry.name : undefined;
  }
  function remember(id: string, name: string) {
    const at = Date.now();
    cache.delete(id);
    for (const [key, entry] of cache) {
      if (at - entry.at < CACHE_MS && cache.size < CACHE_ENTRIES) break;
      cache.delete(key);
    }
    cache.set(id, { name, at });
  }
  async function lookup(id: string) {
    try {
      const { user } = await client.users.info({ user: id });
      const name =
        cleanName(user?.profile?.display_name) ||
        cleanName(user?.profile?.real_name) ||
        cleanName(user?.real_name);
      if (name) remember(id, name);
    } catch (error) {
      const { failure } = asSlackPostError(error);
      // Lookups run at the same time: a shorter limit never ends a longer one.
      if (failure.kind === 'rate_limited')
        limitedUntil = Math.max(limitedUntil, Date.now() + failure.retryAfterMs);
    }
  }
  function pump() {
    while (active < CONCURRENT && queue.length) {
      const { id, until, done } = queue.shift()!;
      const now = Date.now();
      if (now >= until || now < limitedUntil || cached(id) !== undefined) {
        done();
        continue;
      }
      active++;
      void lookup(id).finally(() => {
        active--;
        done();
        pump();
      });
    }
  }

  return async (ids) => {
    const until = Date.now() + START_MS;
    const lookups = ids
      .filter((id) => cached(id) === undefined)
      .map((id) => new Promise<void>((done) => queue.push({ id, until, done })));
    pump();
    await Promise.all(lookups);
    return Object.fromEntries(
      ids.flatMap((id) => {
        const name = cached(id);
        return name === undefined ? [] : [[id, name]];
      }),
    );
  };
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, SLACK_NAME_CHARS)
    .replace(/[\uD800-\uDBFF]$/, '');
}
