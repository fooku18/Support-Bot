import type { WebClient } from '@slack/web-api';
import { SLACK_NAME_CHARS, type SlackUserNames } from '../../agent/src/contracts/slack-messages.js';
import { createLookupQueue } from './slack-lookups.js';

/** Request timeout of the names client; with the queue's bound it limits the delay of a read. */
export const NAME_TIMEOUT_MS = 2_000;
const CACHE_MS = 60 * 60_000;
const CACHE_ENTRIES = 10_000;

/**
 * Names of a workspace's users for the messages the model reads. Best effort:
 * a user who can't be read is left out, and nothing here fails or waits long.
 * All reads share one `createLookupQueue`. A rate limit drops all lookups until
 * it ends: the checks of files and cross-posts use `users.info` too. The
 * authority check of a request does not.
 *
 * `client` belongs to this lookup alone, without retries and with
 * `NAME_TIMEOUT_MS`: the adapter's other calls never queue behind it.
 */
export function createUserNames(client: {
  users: Pick<WebClient['users'], 'info'>;
}): (ids: string[]) => Promise<SlackUserNames> {
  const cache = new Map<string, { name: string; at: number }>();
  const queued = createLookupQueue();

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
    // Another read may have asked for the same user meanwhile.
    if (cached(id) !== undefined) return;
    const { user } = await client.users.info({ user: id });
    const name =
      cleanName(user?.profile?.display_name) ||
      cleanName(user?.profile?.real_name) ||
      cleanName(user?.real_name);
    if (name) remember(id, name);
  }

  return async (ids) => {
    await Promise.all(
      ids.filter((id) => cached(id) === undefined).map((id) => queued(() => lookup(id))),
    );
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
