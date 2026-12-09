/**
 * A task merge request's status message (`CODING_MR_STATUS=on`): one message
 * per merge request in its thread, posted once and then edited in place. The
 * agent's saved timestamp is only a hint: a message is edited only when it is
 * in the thread, the app's own and names this merge request. Otherwise (or
 * without one: a post whose answer was lost) the thread's own status message
 * of the merge request is found by its metadata before another is posted.
 */
import type { BotIdentity } from './intake.js';
import { slackErrorCode } from './slackerrors.js';
import {
  asSlackPostError,
  fetchRepliesPage,
  MR_STATUS_TYPE,
  type SlackDeps,
} from './slackclient.js';

/** The longest status text the adapter takes. */
export const MR_STATUS_CHARS = 3000;
/**
 * An edit that fails because the message is gone: a new message is posted.
 * Any other refusal (`cant_update_message` too) throws: the message may
 * still show, and a second one would stay beside it.
 */
const GONE = 'message_not_found';

/**
 * The thread's status message of this merge request: the one at `hint` when
 * it is that message, else the first one.
 */
async function findShown(
  slack: SlackDeps,
  bot: BotIdentity,
  args: { channel: string; rootTs: string; mergeRequest: string; hint?: string },
): Promise<string | undefined> {
  let cursor: string | undefined;
  let first: string | undefined;
  for (let page = 0; page < 10; page++) {
    const replies = await fetchRepliesPage(slack, {
      channel: args.channel,
      rootTs: args.rootTs,
      cursor,
      limit: 100,
    });
    if (replies.isLimited) throw new Error('status message history incomplete');
    for (const m of replies.messages) {
      if (
        m.mergeRequest !== args.mergeRequest ||
        m.ts === args.rootTs ||
        !(m.bot_id ? m.bot_id === bot.botId : m.user === bot.botUserId)
      )
        continue;
      if (args.hint === undefined || m.ts === args.hint) return m.ts;
      first ??= m.ts;
    }
    cursor = replies.nextCursor;
    if (!cursor) return first;
  }
  throw new Error('status message history incomplete');
}

/**
 * Edits the merge request's status message, or posts it; its timestamp.
 * `current` throws when the installation the authority check resolved is no
 * longer the current one: it runs right before each edit and post, after
 * the thread's history was read.
 */
export async function showMergeRequestStatus(
  slack: SlackDeps,
  bot: BotIdentity,
  args: { channel: string; rootTs: string; mergeRequest: string; text: string; ts?: string },
  current: () => void,
): Promise<{ ts: string }> {
  const metadata = {
    event_type: MR_STATUS_TYPE,
    event_payload: { mergeRequest: args.mergeRequest },
  };
  const ts = await findShown(slack, bot, {
    channel: args.channel,
    rootTs: args.rootTs,
    mergeRequest: args.mergeRequest,
    ...(args.ts === undefined ? {} : { hint: args.ts }),
  });
  if (ts) {
    current();
    try {
      await slack.webClient.chat.update({ channel: args.channel, ts, text: args.text, metadata });
      return { ts };
    } catch (error) {
      if (slackErrorCode(error) !== GONE) throw asSlackPostError(error);
    }
  }
  current();
  try {
    const posted = await slack.webClient.chat.postMessage({
      channel: args.channel,
      thread_ts: args.rootTs,
      text: args.text,
      metadata,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (typeof posted.ts !== 'string') throw new Error('status message posted without a timestamp');
    return { ts: posted.ts };
  } catch (error) {
    throw asSlackPostError(error);
  }
}
