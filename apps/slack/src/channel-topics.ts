import type { WebClient } from '@slack/web-api';
import {
  SLACK_TOPIC_CHARS,
  type SlackChannelTopic,
} from '../../agent/src/contracts/slack-messages.js';
import { asSlackPostError } from './slackclient.js';

/** Request timeout of the topics client. */
export const TOPIC_TIMEOUT_MS = 2_000;
const CACHE_MS = 60_000;
const CACHE_ENTRIES = 10_000;
const UNAVAILABLE: SlackChannelTopic = { status: 'unavailable' };

/**
 * The current topic of a workspace's channel, kept for a minute. Best effort:
 * a topic that can't be read is `unavailable`, and nothing here fails. Requests
 * for one channel at the same time share a lookup. A rate limit stops all
 * lookups until it ends, because the authority checks use
 * `conversations.info` too.
 *
 * `client` belongs to this lookup alone, without retries and with
 * `TOPIC_TIMEOUT_MS`: the adapter's other calls never queue behind it.
 */
export function createChannelTopics(client: {
  conversations: Pick<WebClient['conversations'], 'info'>;
}): (channelId: string) => Promise<SlackChannelTopic> {
  const cache = new Map<string, { topic: SlackChannelTopic; at: number }>();
  const pending = new Map<string, Promise<SlackChannelTopic>>();
  let limitedUntil = 0;

  function remember(channelId: string, topic: SlackChannelTopic) {
    const at = Date.now();
    cache.delete(channelId);
    for (const [key, entry] of cache) {
      if (at - entry.at < CACHE_MS && cache.size < CACHE_ENTRIES) break;
      cache.delete(key);
    }
    cache.set(channelId, { topic, at });
  }
  async function lookup(channelId: string): Promise<SlackChannelTopic> {
    try {
      const { channel } = await client.conversations.info({ channel: channelId });
      const value = channel?.topic?.value;
      // An answer without the field says nothing about the topic.
      if (typeof value !== 'string') return UNAVAILABLE;
      const text = cleanTopic(value);
      const topic: SlackChannelTopic = text ? { status: 'set', text } : { status: 'none' };
      remember(channelId, topic);
      return topic;
    } catch (error) {
      const { failure } = asSlackPostError(error);
      // Lookups run at the same time: a shorter limit never ends a longer one.
      if (failure.kind === 'rate_limited')
        limitedUntil = Math.max(limitedUntil, Date.now() + failure.retryAfterMs);
      return UNAVAILABLE;
    }
  }

  return async (channelId) => {
    const now = Date.now();
    const entry = cache.get(channelId);
    if (entry && now - entry.at < CACHE_MS) return entry.topic;
    if (now < limitedUntil) return UNAVAILABLE;
    let work = pending.get(channelId);
    if (!work) {
      work = lookup(channelId).finally(() => pending.delete(channelId));
      pending.set(channelId, work);
    }
    return work;
  };
}

/** One bounded line without control characters; a cut never leaves half a mention or link. */
function cleanTopic(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  if (text.length <= SLACK_TOPIC_CHARS) return text;
  const head = text
    .slice(0, SLACK_TOPIC_CHARS - 1)
    .replace(/<[^<>]*$/, '')
    .replace(/[\uD800-\uDBFF]$/, '');
  return `${head.trimEnd()}…`;
}
