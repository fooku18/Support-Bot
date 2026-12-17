/**
 * `!fork <prompt>`'s Slack messages: the new top-level message (the root),
 * posted with app-written metadata that names the fork and its requester,
 * and the link-back in the source thread. Both are found again by their
 * metadata before another is posted, so a redelivered `!fork` posts neither
 * twice. A search reads at most 10 pages and fails closed on a cut read.
 */
import type { BotIdentity } from './intake.js';
import { slackErrorCode } from './slackerrors.js';
import {
  asSlackPostError,
  fetchHistoryPage,
  fetchRepliesPage,
  FORK_LINK_TYPE,
  FORK_TYPE,
  mrkdwnEscape,
  type ReplyPage,
  type SlackDeps,
} from './slackclient.js';
import { unescapeEntities } from '../../agent/src/contracts/slack-message-content.js';
import { threadMissing } from './message-reads.js';
import { SLACK_TS_PATTERN } from '../../agent/src/contracts/task-key.js';
import { withoutBroadcasts } from './webhook-post.js';

/** The longest excerpt of the prompt the root shows. */
export const FORK_EXCERPT_CHARS = 500;
const PAGES = 10;

export interface ForkSource {
  channel: string;
  /** The source thread and the `!fork` message in it. */
  rootTs: string;
  messageTs: string;
  forkId: string;
  requester: string;
  authorBotId: string | null;
}

/**
 * The prompt as the root shows it: entities decoded, broadcasts removed as
 * for a webhook post, at
 * most {@link FORK_EXCERPT_CHARS} characters, cut between code points with `…`.
 */
export function forkExcerpt(prompt: string): string {
  const text = withoutBroadcasts(unescapeEntities(prompt)).trim();
  if (text.length <= FORK_EXCERPT_CHARS) return text;
  let cut = text.slice(0, FORK_EXCERPT_CHARS - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** A message's permalink, or undefined when Slack gives none. */
export async function permalink(slack: SlackDeps, channel: string, ts: string) {
  try {
    const result = await slack.webClient.chat.getPermalink({ channel, message_ts: ts });
    return typeof result.permalink === 'string' && result.permalink.startsWith('https://')
      ? result.permalink
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads pages until `match` finds a message. Follows every cursor Slack
 * gives, with or without `has_more`; "not found" only after a page with
 * neither. A limited page, `has_more` without a cursor, a repeated cursor or
 * more than {@link PAGES} pages fail closed.
 */
async function search(
  read: (cursor: string | undefined) => Promise<ReplyPage & { hasMore?: boolean }>,
  match: (message: ReplyPage['messages'][number]) => boolean,
): Promise<string | undefined> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page++) {
    const result = await read(cursor);
    if (result.isLimited) throw new Error('fork search incomplete');
    const found = result.messages.find(match);
    if (found) return found.ts;
    if (!result.nextCursor) {
      if (result.hasMore) throw new Error('fork search incomplete');
      return undefined;
    }
    if (cursors.has(result.nextCursor)) throw new Error('fork search incomplete');
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error('fork search incomplete');
}

type ForkIdentity = Pick<ForkSource, 'forkId' | 'requester' | 'authorBotId'>;

/** A live top-level message this app posted, with this fork's metadata. */
function isForkRoot(m: ReplyPage['messages'][number], bot: BotIdentity, fork: ForkIdentity) {
  return (
    m.bot_id === bot.botId &&
    m.subtype !== 'tombstone' &&
    (m.thread_ts === undefined || m.thread_ts === m.ts) &&
    SLACK_TS_PATTERN.test(m.ts) &&
    m.fork?.forkId === fork.forkId &&
    m.fork.requester === fork.requester &&
    m.fork.authorBotId === fork.authorBotId
  );
}

/** The fork's root this app already posted in the channel, after the `!fork` message. */
export function findForkRoot(slack: SlackDeps, bot: BotIdentity, source: ForkSource) {
  return search(
    (cursor) =>
      fetchHistoryPage(slack, {
        channel: source.channel,
        oldest: source.messageTs,
        limit: 100,
        cursor,
      }),
    (m) => isForkRoot(m, bot, source),
  );
}

/**
 * Whether the message at `ts` is this fork's root, with one replies read:
 * false when Slack shows another message there (a reply, another author,
 * other metadata), a deleted one or none. A failed or cut read throws.
 */
export async function confirmForkRoot(
  slack: SlackDeps,
  bot: BotIdentity,
  channel: string,
  ts: string,
  fork: ForkIdentity,
) {
  let page: ReplyPage;
  try {
    page = await fetchRepliesPage(slack, { channel, rootTs: ts, limit: 1 });
  } catch (error) {
    if (threadMissing(error)) return false;
    throw error;
  }
  if (page.isLimited) throw new Error('fork root check incomplete');
  const first = page.messages[0];
  return first?.ts === ts && isForkRoot(first, bot, fork);
}

/** The fork's link-back this app already posted in the source thread. */
export function findForkLink(slack: SlackDeps, bot: BotIdentity, source: ForkSource) {
  return search(
    (cursor) =>
      fetchRepliesPage(slack, {
        channel: source.channel,
        rootTs: source.rootTs,
        oldest: source.messageTs,
        limit: 100,
        cursor,
      }),
    (m) =>
      m.bot_id === bot.botId &&
      m.subtype !== 'tombstone' &&
      m.ts !== source.rootTs &&
      SLACK_TS_PATTERN.test(m.ts) &&
      m.forkLinkId === source.forkId,
  );
}

/** Posts the fork's root in the channel: who continued which thread, and the prompt's excerpt. */
export async function postForkRoot(
  slack: SlackDeps,
  source: ForkSource,
  prompt: string,
): Promise<string> {
  const link = await permalink(slack, source.channel, source.messageTs);
  const lead = `:twisted_rightwards_arrows: <@${source.requester}> continued ${link ? `<${mrkdwnEscape(link)}|a thread>` : 'a thread'} here:`;
  const excerpt = forkExcerpt(prompt);
  try {
    const result = await slack.webClient.chat.postMessage({
      channel: source.channel,
      // The fallback shows the excerpt escaped: a mention in it stays inactive.
      text: excerpt ? `${lead}\n${mrkdwnEscape(excerpt)}` : lead,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: lead } },
        ...(excerpt
          ? [{ type: 'section', text: { type: 'plain_text', text: excerpt, emoji: false } }]
          : []),
      ] as never,
      metadata: {
        event_type: FORK_TYPE,
        event_payload: {
          forkId: source.forkId,
          requester: source.requester,
          ...(source.authorBotId ? { authorBotId: source.authorBotId } : {}),
        },
      },
      unfurl_links: false,
      unfurl_media: false,
      link_names: false,
    });
    if (typeof result.ts !== 'string' || !SLACK_TS_PATTERN.test(result.ts))
      throw new Error('fork root posted without a timestamp');
    return result.ts;
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** Posts the link-back to the root in the source thread. */
export async function postForkLink(
  slack: SlackDeps,
  source: ForkSource,
  rootTs: string,
): Promise<string> {
  const link = await permalink(slack, source.channel, rootTs);
  try {
    const result = await slack.webClient.chat.postMessage({
      channel: source.channel,
      thread_ts: source.rootTs,
      text: link ? `Continued in <${mrkdwnEscape(link)}>.` : 'Continued in a new thread.',
      metadata: { event_type: FORK_LINK_TYPE, event_payload: { forkId: source.forkId } },
      unfurl_links: false,
      unfurl_media: false,
      link_names: false,
    });
    if (typeof result.ts !== 'string' || !SLACK_TS_PATTERN.test(result.ts))
      throw new Error('fork link posted without a timestamp');
    return result.ts;
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** Deletes the root of a fork refused for good. A root already gone counts as deleted. */
export async function deleteForkRoot(slack: SlackDeps, channel: string, ts: string) {
  try {
    await slack.webClient.chat.delete({ channel, ts });
  } catch (err) {
    if (slackErrorCode(err) === 'message_not_found') return;
    throw asSlackPostError(err);
  }
}
