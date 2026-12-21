import type { Installation } from './installations.js';
import { fileDescriptors } from './file-descriptors.js';
import { isChannelMember } from './membership.js';
import { USER_MENTION } from './reply-decider.js';
import {
  fetchHistoryPage,
  fetchRepliesPage,
  SlackPostError,
  type ReplyPage,
} from './slackclient.js';
import {
  flattenMessageContent,
  flattenOwnAnswer,
} from '../../agent/src/contracts/slack-message-content.js';
import {
  SLACK_CHANNEL_HOURS,
  SLACK_CHANNEL_MAX_HOURS,
  SLACK_CHANNEL_QUERY_CHARS,
  SLACK_CHANNEL_REPLY_HOURS,
  SLACK_READ_BYTES,
  SLACK_READ_CHANNEL,
  SLACK_READ_MESSAGE_BYTES,
  SLACK_READ_MESSAGES,
  SLACK_READ_PAGES,
  SLACK_NAMES_MAX,
  SLACK_READ_TS,
  SLACK_USER_ID,
  formatSlackMessageLink,
  type SlackChannelThread,
  type SlackChannelThreads,
  type SlackListedMessage,
  type SlackMessageLink,
  type SlackMessageRead,
  type SlackMessageRefusal,
  type SlackThreadContext,
  type SlackThreadMessage,
  type SlackUserNames,
} from '../../agent/src/contracts/slack-messages.js';

/**
 * Message reads for an admitted request. The caller has already established
 * the requester's current authority over the origin thread. The limits here
 * cover the channel that is read:
 *
 * - it is not shared with another workspace or organization,
 * - the bot and the requester are both members of it,
 * - a private channel is read only for a request from that same channel,
 *   because everyone in the origin channel sees the answer.
 *
 * Unknown status is never permission. Channel IDs resolve with the
 * installation's own token, so another workspace's channel is not visible.
 */
type Reply = ReplyPage['messages'][number];

async function refusal(
  installation: Installation,
  origin: { channelId: string; userId: string },
  channelId: string,
): Promise<SlackMessageRefusal | null> {
  let channel: Record<string, unknown> | undefined;
  try {
    const result = await installation.slack.webClient.conversations.info({ channel: channelId });
    if (!result.ok) throw new Error('Slack channel status unavailable');
    channel = result.channel as Record<string, unknown> | undefined;
  } catch (error) {
    if (errorCode(error) === 'channel_not_found') return 'channel_unavailable';
    throw error;
  }
  // Privacy first: for a private channel elsewhere nothing else is reported.
  if (
    !channel ||
    channel.is_im === true ||
    channel.is_mpim === true ||
    (channel.is_private !== false && channelId !== origin.channelId)
  )
    return 'channel_unavailable';
  if (
    channel.is_ext_shared !== false ||
    channel.is_pending_ext_shared !== false ||
    channel.is_org_shared !== false
  )
    return 'shared_channel';
  if (channel.is_member !== true) return 'bot_not_member';
  if (!(await isChannelMember(installation, channelId, origin.userId)))
    return 'requester_not_member';
  return null;
}

/**
 * A read with the names of its human authors and the users its messages
 * mention, in message order. Never fails: an unavailable name is left out.
 */
export async function withNames<T extends object>(
  installation: Installation,
  read: T,
  messages: SlackThreadMessage[],
): Promise<T & { names?: SlackUserNames }> {
  const ids = new Set(
    messages.flatMap(({ userId, botName, text }) => [
      ...(userId && botName === null && SLACK_USER_ID.test(userId) ? [userId] : []),
      ...[...text.matchAll(USER_MENTION)].map((mention) => mention[1]!),
    ]),
  );
  const names = await installation.slack.userNames?.([...ids].slice(0, SLACK_NAMES_MAX));
  return names && Object.keys(names).length ? { ...read, names } : read;
}

const CONTEXT_PAGES = 20;

async function readPages(
  installation: Installation,
  range: { channel: string; rootTs: string; oldest?: string; latest?: string },
  pages = SLACK_READ_PAGES,
) {
  const thread = new Map<string, Reply>();
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < pages && !complete; page++) {
    const history = await fetchRepliesPage(installation.slack, { ...range, limit: 100, cursor });
    for (const message of history.messages) thread.set(message.ts, message);
    cursor = history.nextCursor;
    complete = !cursor;
  }
  return { thread: [...thread.values()], complete };
}

/** The linked message with its thread, or why it may not be read. */
export async function readLinkedMessage(
  installation: Installation,
  origin: { channelId: string; userId: string },
  link: SlackMessageLink,
): Promise<SlackMessageRead> {
  if (
    !SLACK_READ_CHANNEL.test(link.channelId) ||
    !SLACK_READ_TS.test(link.messageTs) ||
    (link.threadTs !== null && !SLACK_READ_TS.test(link.threadTs))
  )
    throw new Error('invalid message link');
  const refused = await refusal(installation, origin, link.channelId);
  if (refused) return { refused };
  const threadTs = link.threadTs ?? link.messageTs;
  let thread: Reply[];
  let complete: boolean;
  try {
    ({ thread, complete } = await readPages(installation, {
      channel: link.channelId,
      rootTs: threadTs,
    }));
  } catch (error) {
    if (threadMissing(error)) return { refused: 'message_not_found' };
    throw error;
  }
  const readable = thread.filter((message) => message.subtype !== 'tombstone');
  if (!readable.some((message) => message.ts === link.messageTs))
    return { refused: 'message_not_found' };
  const bounded = bound(readable, link.messageTs, !complete);
  const read = await withNames(
    installation,
    { channelId: link.channelId, threadTs, ...bounded },
    bounded.messages,
  );
  // Access may have been withdrawn while the thread was read.
  const withdrawn = await refusal(installation, origin, link.channelId);
  if (withdrawn) return { refused: withdrawn };
  return read;
}

/** The origin thread before the request, or before `through` (a scheduled
 * follow-up's firing time); after a seen point, only others' later messages.
 * Without names: the reply decider reads it too and must not wait for them. */
export async function readThreadContext(
  installation: Installation,
  origin: { channelId: string; rootTs: string; messageTs: string },
  after: string | null,
  through?: unknown,
): Promise<SlackThreadContext> {
  if (
    through !== undefined &&
    (typeof through !== 'string' || !SLACK_READ_TS.test(through) || through <= origin.messageTs)
  )
    throw new Error('invalid thread context range');
  const bound = typeof through === 'string' ? through : origin.messageTs;
  if (after !== null && (!SLACK_READ_TS.test(after) || after >= bound))
    throw new Error('invalid thread context range');
  if (bound === origin.rootTs) return { messages: [], omitted: 0, truncated: false };
  const { thread, complete } = await readPages(
    installation,
    {
      channel: origin.channelId,
      rootTs: origin.rootTs,
      latest: bound,
      ...(after ? { oldest: after } : {}),
    },
    CONTEXT_PAGES,
  );
  const own = (message: Reply) => message.bot_id === installation.identity.botId;
  const earlier = thread.flatMap((reply) => {
    if (reply.subtype === 'tombstone' || reply.ts >= bound) return [];
    if (after !== null && (reply.ts <= after || own(reply))) return [];
    const read = threadMessage(reply, SLACK_READ_MESSAGE_BYTES, own(reply));
    return read.message.text ? [read] : [];
  });
  const priority = [...earlier.slice(0, 1), ...earlier.slice(1).reverse()];
  const kept = new Set<string>();
  let bytes = 0;
  let truncated = !complete;
  for (const { message, cut } of priority) {
    if (kept.size >= SLACK_READ_MESSAGES) break;
    const size = Buffer.byteLength(JSON.stringify(message));
    if (bytes + size > SLACK_READ_BYTES) break;
    bytes += size;
    truncated ||= cut;
    kept.add(message.ts);
  }
  const messages = earlier.flatMap(({ message }) => (kept.has(message.ts) ? [message] : []));
  const shared = thread.filter(
    (reply) =>
      reply.files?.length &&
      reply.user &&
      reply.subtype !== 'tombstone' &&
      (reply.subtype !== 'bot_message' || reply.bot_id) &&
      !own(reply) &&
      reply.ts < bound &&
      (after === null || reply.ts > after),
  );
  let listed = 0;
  const attachments = [
    ...shared.filter((reply) => reply.ts === origin.rootTs),
    ...shared.filter((reply) => reply.ts !== origin.rootTs).reverse(),
  ]
    .flatMap((reply) => {
      try {
        const files = fileDescriptors(reply.files, reply.ts);
        return [{ userId: reply.user!, botId: reply.bot_id ?? null, ts: reply.ts, files }];
      } catch {
        return [];
      }
    })
    .filter(({ files }) => (listed += files.length) <= SLACK_READ_MESSAGES);
  return {
    messages,
    omitted: earlier.length - messages.length,
    truncated,
    ...(attachments.length ? { attachments } : {}),
  };
}

const CHANNEL_HISTORY = 200;
const CHANNEL_SCAN_PAGES = 5;
const CHANNEL_THREAD_READS = 15;
const CHANNEL_READS_PER_MINUTE = 30;
const CHANNEL_BYTES = SLACK_READ_BYTES - 1_000;
const LISTED_BYTES = 300;
const ROOT_SUBTYPES = new Set([undefined, 'bot_message', 'file_share']);
const scanReads = new Map<string, number[]>();

function takeScanRead(teamId: string, now: number) {
  const recent = (scanReads.get(teamId) ?? []).filter((at) => at > now - 60_000);
  scanReads.set(teamId, recent);
  if (recent.length >= CHANNEL_READS_PER_MINUTE) return false;
  recent.push(now);
  return true;
}

export async function readChannelThreads(
  installation: Installation,
  origin: { channelId: string; rootTs: string },
  input: { hours?: unknown; query?: unknown; before?: unknown },
  now = Date.now(),
): Promise<SlackChannelThreads> {
  const hours = input.hours ?? SLACK_CHANNEL_HOURS;
  if (
    typeof hours !== 'number' ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > SLACK_CHANNEL_MAX_HOURS
  )
    throw new Error('invalid channel read window');
  const query = input.query ?? '';
  if (typeof query !== 'string' || query.length > SLACK_CHANNEL_QUERY_CHARS)
    throw new Error('invalid channel read query');
  const before = input.before ?? null;
  if (before !== null && (typeof before !== 'string' || !SLACK_READ_TS.test(before)))
    throw new Error('invalid channel read cursor');
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const channel = origin.channelId;
  const own = (message: Reply) => message.bot_id === installation.identity.botId;
  const texts = new Map<Reply, string>();
  const flat = (message: Reply) => {
    let text = texts.get(message);
    if (text === undefined) {
      text = own(message) ? flattenOwnAnswer(message) : flattenMessageContent(message);
      texts.set(message, text);
    }
    return text;
  };
  const matches = (message: Reply) => {
    const text = flat(message).toLowerCase();
    return terms.every((term) => text.includes(term));
  };
  const rootsOnly = terms.length > 0 && hours > SLACK_CHANNEL_REPLY_HOURS;
  const teamId = installation.identity.teamId;
  const oldest = (now / 1000 - hours * 3600).toFixed(6);
  let latest = before ?? (now / 1000).toFixed(6);
  let next: string | null = null;
  let spent = false;
  const roots: Reply[] = [];
  let reads = 0;
  for (let pages = 1; ; pages++) {
    const history = await fetchHistoryPage(installation.slack, {
      channel,
      oldest,
      latest,
      limit: CHANNEL_HISTORY,
    });
    for (const root of history.messages) {
      if (
        root.ts === origin.rootTs ||
        (root.thread_ts !== undefined && root.thread_ts !== root.ts) ||
        !ROOT_SUBTYPES.has(root.subtype) ||
        (terms.length > 0 && (rootsOnly || !root.reply_count) && !matches(root))
      )
        continue;
      if (root.reply_count) {
        spent = reads < CHANNEL_THREAD_READS && !takeScanRead(teamId, Date.now());
        if (spent || reads === CHANNEL_THREAD_READS) {
          next = root.ts;
          break;
        }
        reads++;
      }
      roots.push(root);
    }
    if (next || !history.hasMore || !history.messages.length) break;
    latest = justBefore(history.messages.at(-1)!.ts);
    const more = rootsOnly && pages < CHANNEL_SCAN_PAGES;
    spent = more && !takeScanRead(teamId, Date.now());
    if (!more || spent) {
      next = latest;
      break;
    }
  }
  if (!roots.length) {
    if (spent) throw new Error('channel listing budget spent');
    return { threads: [], omitted: 0, next };
  }
  const [host, read] = await Promise.all([
    workspaceHost(installation, channel, roots[0]!.ts),
    Promise.all(
      roots.map(async (root) => ({
        root,
        replies: root.reply_count ? await listedReplies(installation, channel, root.ts) : [],
      })),
    ),
  ]);
  const entry = (message: Reply, thread?: string): SlackListedMessage => {
    const { message: listed } = threadMessage(message, LISTED_BYTES, own(message), flat(message));
    if (terms.length && matches(message))
      listed.text = excerpt(flat(message), terms[0]!, LISTED_BYTES);
    return {
      ...listed,
      link: formatSlackMessageLink(host, {
        channelId: channel,
        messageTs: message.ts,
        threadTs: thread ?? null,
      }),
    };
  };
  const threads = read.flatMap(({ root, replies }) => {
    if (!replies || (terms.length && !matches(root) && !replies.some(matches))) return [];
    const answers = replies.filter((m) => own(m) && m.delivery?.answer === true);
    const people = replies.filter((m) => !!m.user && !m.bot_id);
    const matched = terms.length ? replies.filter(matches).slice(-3) : [];
    const chosen = new Set([
      ...answers.slice(-1),
      ...(matched.length ? matched : people.slice(-2)),
    ]);
    const thread: SlackChannelThread = {
      root: entry(root),
      replyCount: root.reply_count ?? 0,
      replies: replies.filter((m) => chosen.has(m)).map((m) => entry(m, root.ts)),
    };
    return [{ thread, size: Buffer.byteLength(JSON.stringify(thread)) }];
  });
  if (spent && !threads.length) throw new Error('channel listing budget spent');
  let bytes = 0;
  const kept = new Set<SlackChannelThread>();
  let cutoff: string | null = null;
  for (const { thread, size } of threads.filter(({ thread }) => thread.replyCount > 0)) {
    if (bytes + size > CHANNEL_BYTES) {
      cutoff = thread.root.ts;
      break;
    }
    bytes += size;
    kept.add(thread);
  }
  let omitted = 0;
  for (const { thread, size } of threads.filter(({ thread }) => thread.replyCount === 0)) {
    if (cutoff && thread.root.ts <= cutoff) continue;
    if (bytes + size > CHANNEL_BYTES || kept.size >= SLACK_READ_MESSAGES) {
      omitted++;
      continue;
    }
    bytes += size;
    kept.add(thread);
  }
  const shown = threads.filter(({ thread }) => kept.has(thread)).map(({ thread }) => thread);
  return withNames(
    installation,
    { threads: shown, omitted, next: cutoff ?? next },
    shown.flatMap(({ root, replies }) => [root, ...replies]),
  );
}

async function listedReplies(installation: Installation, channel: string, rootTs: string) {
  try {
    const { thread } = await readPages(installation, { channel, rootTs }, 1);
    return thread.filter((m) => m.ts !== rootTs && m.subtype !== 'tombstone');
  } catch (error) {
    if (threadMissing(error)) return null;
    throw error;
  }
}

/** Slack's definite answer that the thread or message is gone (retention, deletion). */
export function threadMissing(error: unknown) {
  return (
    error instanceof SlackPostError &&
    error.failure.kind === 'definite' &&
    /\b(thread_not_found|message_not_found)\b/.test(error.failure.summary)
  );
}

function justBefore(ts: string) {
  const micros = (BigInt(ts.replace('.', '')) - 1n).toString().padStart(16, '0');
  return `${micros.slice(0, 10)}.${micros.slice(10)}`;
}

function excerpt(text: string, term: string, maxBytes: number) {
  const head = clip(text, maxBytes);
  if (!head.cut || head.text.toLowerCase().includes(term)) return head.text;
  const at = Math.max(0, text.search(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')));
  const half = Math.floor(maxBytes / 2);
  return `${clip(text, half).text} …${clip(text.slice(Math.max(0, at - 40)), half).text}`;
}

async function workspaceHost(installation: Installation, channel: string, ts: string) {
  const result = await installation.slack.webClient.chat.getPermalink({ channel, message_ts: ts });
  const host = result.ok && result.permalink ? new URL(result.permalink).hostname : '';
  if (!host.endsWith('.slack.com')) throw new Error('Slack permalink unavailable');
  return host;
}

/** The linked message and the root come first in the budget, then the thread in order. */
function bound(thread: Reply[], linkedTs: string, more: boolean) {
  const priority = [
    ...thread.filter((message) => message.ts === linkedTs),
    ...thread.slice(0, 1).filter((message) => message.ts !== linkedTs),
    ...thread.slice(1).filter((message) => message.ts !== linkedTs),
  ];
  const kept = new Map<string, SlackThreadMessage>();
  let bytes = 0;
  let truncated = more;
  for (const reply of priority.slice(0, SLACK_READ_MESSAGES)) {
    const { message, cut } = threadMessage(reply, SLACK_READ_MESSAGE_BYTES);
    if (reply.ts === linkedTs) message.linked = true;
    const size = Buffer.byteLength(JSON.stringify(message));
    // One oversized JSON encoding must not drop the message the link names.
    if (kept.size && bytes + size > SLACK_READ_BYTES) break;
    bytes += size;
    truncated ||= cut;
    kept.set(reply.ts, message);
  }
  const messages = thread.flatMap((reply) => kept.get(reply.ts) ?? []);
  return { messages, omitted: thread.length - messages.length, truncated };
}

function threadMessage(
  reply: Reply,
  maxBytes: number,
  own = false,
  flat = own ? flattenOwnAnswer(reply) : flattenMessageContent(reply),
) {
  const { text, cut } = clip(flat, maxBytes);
  const message: SlackThreadMessage = {
    ts: reply.ts,
    date: new Date(Number(reply.ts) * 1000).toISOString(),
    userId: reply.user ?? null,
    botName: reply.bot_id ? (reply.botProfileName ?? reply.username ?? reply.bot_id) : null,
    text,
  };
  if (own) message.own = true;
  return { message, cut };
}

function clip(value: string, maxBytes: number) {
  // eslint-disable-next-line no-control-regex -- strips control characters from message text
  const text = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').trim();
  if (Buffer.byteLength(text) <= maxBytes) return { text, cut: false };
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return { text: `${text.slice(0, end)}…`, cut: true };
}

function errorCode(error: unknown): string | undefined {
  const data = (error as { data?: { error?: unknown } } | null)?.data;
  return typeof data?.error === 'string' ? data.error : undefined;
}
