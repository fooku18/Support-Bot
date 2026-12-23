/**
 * `slack_cross_post`: a requester-approved summary posted as a new top-level
 * message in other public channels of the workspace. The agent prepares the
 * frozen text here, shows it on a Post / Cancel card and, after the
 * requester's own Post click, sends exactly that text once. Both steps check
 * the workspace's cross-posting switch, the source channel, the requester and the destination
 * fresh. See docs/cross-post.md.
 *
 * Only the destination check waives the bot's own membership: with the
 * `chat:write.public` scope Slack lets the app post in a public channel it
 * has not joined. Without that scope a joined public channel still works
 * with `chat:write`, and an unjoined one is refused with reinstall guidance.
 */
import type { WebClient } from '@slack/web-api';
import { SLACK_TS_PATTERN } from '../../agent/src/contracts/task-key.js';
import { permalink } from './fork.js';
import { asSlackPostError, fetchRepliesPage, type SlackDeps } from './slackclient.js';
import { slackErrorCode } from './slackerrors.js';
import { withoutBroadcasts } from './webhook-post.js';

/** The metadata type of a cross-post; its payload names the agent's operation. */
export const CROSS_POST_TYPE = 'support_agent_cross_post';
/** The longest outgoing text, footer included. Longer text is refused, never cut. */
export const CROSS_POST_MAX_CHARS = 2000;
/** The most destinations one request may name; the agent refuses more with the number. */
export const CROSS_POST_TARGETS = 80;
/** Named destinations up to this number are checked one by one; the channel list is not read. */
export const CROSS_POST_UNLISTED = 20;
/** The found channels one request may check, and the allowed ones it returns. */
export const CROSS_POST_FOUND = 10;
export const CROSS_POST_OFFERED = 3;
/** The scope that lets the app post in a public channel it has not joined. */
export const CHAT_WRITE_PUBLIC = 'chat:write.public';
const CHANNEL_ID = /^C[A-Z0-9]{2,}$/;
const OPERATION_ID = /^[0-9a-f-]{36}$/;
const THREAD_PAGES = 10;
const LIST_PAGES = 20;
/** How long reading the whole channel list may take, waits for a rate limit included. */
const LIST_MS = 30_000;
/** How long a confirmed post waits for its optional permalink. */
export const PERMALINK_TIMEOUT_MS = 5000;

/**
 * Why a cross-post was refused. Each is definite: nothing was posted.
 * `channel_unavailable` stands for every private, direct, unknown, archived
 * or posting-restricted destination alike, so no private channel is named.
 */
export type CrossPostRefusal =
  | 'cross_post_disabled'
  | 'source_not_public'
  | 'source_unavailable'
  | 'source_link_unavailable'
  | 'requester_not_allowed'
  | 'channel_not_in_thread'
  | 'channel_unavailable'
  | 'channel_not_listed'
  | 'list_unavailable'
  | 'channel_shared'
  | 'channel_general'
  | 'same_channel'
  | 'missing_scope'
  | 'text_empty'
  | 'text_too_long'
  | 'payload_changed'
  | 'slack_refused'
  | 'rate_limited'
  | 'temporarily_unavailable';

export class CrossPostRefused extends Error {
  constructor(
    readonly code: CrossPostRefusal,
    /** A content-free cause for the log, never a channel. */
    readonly reason?: string,
  ) {
    super(`cross-post refused: ${code}`);
    this.name = 'CrossPostRefused';
  }
}

interface ChannelFlags {
  name?: string;
  is_channel?: boolean;
  is_group?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  is_archived?: boolean;
  is_read_only?: boolean;
  is_general?: boolean;
  is_member?: boolean;
  is_shared?: boolean;
  is_ext_shared?: boolean;
  is_org_shared?: boolean;
  is_pending_ext_shared?: boolean;
}

/** A public channel of this workspace only: never private, direct, shared or archived. */
function publicLocal(channel: ChannelFlags): boolean {
  return (
    channel.is_private === false &&
    channel.is_im !== true &&
    channel.is_mpim !== true &&
    channel.is_archived === false &&
    channel.is_shared === false &&
    channel.is_ext_shared === false &&
    channel.is_pending_ext_shared === false &&
    channel.is_org_shared === false
  );
}

/** A fresh `conversations.info`, with the scopes Slack reported for the token (when it did). */
async function channelInfo(
  slack: SlackDeps,
  channel: string,
): Promise<{ channel: ChannelFlags; scopes: string[] | undefined } | undefined> {
  try {
    const result = await slack.webClient.conversations.info({ channel });
    if (!result.ok || !result.channel) return undefined;
    const scopes = (result.response_metadata as { scopes?: unknown } | undefined)?.scopes;
    return {
      channel: result.channel as ChannelFlags,
      scopes: Array.isArray(scopes) ? scopes.filter((s) => typeof s === 'string') : undefined,
    };
  } catch (error) {
    // Slack's definite answer that the channel is not there (or not visible).
    if (slackErrorCode(error) === 'channel_not_found') return undefined;
    throw error;
  }
}

/** The source: a public, workspace-local channel the bot is in. */
export async function checkSource(slack: SlackDeps, channel: string): Promise<void> {
  const info = await channelInfo(slack, channel);
  if (!info || !publicLocal(info.channel) || info.channel.is_member !== true)
    throw new CrossPostRefused('source_not_public');
}

/**
 * The destination: public and workspace-local, not archived or read-only,
 * not `#general`, not the source. The bot need not be a member, but without
 * `chat:write.public` it must be: Slack names the token's scopes on the
 * response, when it does. Posting restrictions `conversations.info` does not
 * report are caught at the send (`restricted_action*`). Returns the
 * channel's current name.
 */
export async function checkDestination(
  slack: SlackDeps,
  source: string,
  target: string,
): Promise<string | undefined> {
  if (!CHANNEL_ID.test(target)) throw new CrossPostRefused('channel_unavailable');
  if (target === source) throw new CrossPostRefused('same_channel');
  const info = await channelInfo(slack, target);
  const channel = info?.channel;
  if (
    !channel ||
    channel.is_private !== false ||
    channel.is_im === true ||
    channel.is_mpim === true ||
    channel.is_archived !== false ||
    channel.is_read_only === true
  )
    throw new CrossPostRefused('channel_unavailable');
  if (!publicLocal(channel)) throw new CrossPostRefused('channel_shared');
  if (channel.is_general !== false) throw new CrossPostRefused('channel_general');
  if (
    channel.is_member !== true &&
    info.scopes !== undefined &&
    !info.scopes.includes(CHAT_WRITE_PUBLIC)
  )
    throw new CrossPostRefused('missing_scope');
  return channel.name;
}

/** One public channel the bot is a member of. */
export interface MemberChannel {
  id: string;
  name: string;
  topic: string;
  purpose: string;
  shared: boolean;
  general: boolean;
}

/** The flags `users.conversations` must give for every channel. */
const LISTED_FLAGS = [
  'is_private',
  'is_archived',
  'is_general',
  'is_shared',
  'is_ext_shared',
  'is_org_shared',
  'is_pending_ext_shared',
] as const;

/**
 * The public channels the bot is a member of, by ID: the complete list or a
 * `list_unavailable` refusal, never a part of it. Only public channels are
 * asked for, and one that is private or archived after all is left out.
 */
export async function memberChannels(
  slack: SlackDeps,
  now: () => number = Date.now,
): Promise<Map<string, MemberChannel>> {
  const unavailable = (reason: string) => new CrossPostRefused('list_unavailable', reason);
  const channels = new Map<string, MemberChannel>();
  const cursors = new Set<string>();
  const until = now() + LIST_MS;
  let cursor: string | undefined;
  for (let page = 0; page < LIST_PAGES; page++) {
    let result: Awaited<ReturnType<WebClient['users']['conversations']>>;
    try {
      result = await slack.webClient.users.conversations({
        types: 'public_channel',
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
    } catch (error) {
      throw unavailable(`page_failed:${slackErrorCode(error) ?? 'unknown'}`);
    }
    // Also after the last page: a list that took too long is refused, not used late.
    if (now() > until) throw unavailable('time');
    if (!result.ok || !Array.isArray(result.channels)) throw unavailable('page_failed');
    for (const value of result.channels) {
      const channel = value as ChannelFlags & {
        id?: string;
        topic?: { value?: string };
        purpose?: { value?: string };
      };
      if (!channel.id) throw unavailable('field_missing:id');
      if (!channel.name) throw unavailable('field_missing:name');
      const missing = LISTED_FLAGS.find((flag) => typeof channel[flag] !== 'boolean');
      if (missing) throw unavailable(`field_missing:${missing}`);
      if (channel.is_private || channel.is_archived || !CHANNEL_ID.test(channel.id)) continue;
      channels.set(channel.id, {
        id: channel.id,
        name: channel.name,
        topic: channel.topic?.value ?? '',
        purpose: channel.purpose?.value ?? '',
        shared: !publicLocal(channel),
        general: channel.is_general === true,
      });
    }
    cursor = result.response_metadata?.next_cursor || undefined;
    if (!cursor) return channels;
    if (cursors.has(cursor)) throw unavailable('cursor_repeated');
    cursors.add(cursor);
  }
  throw unavailable('too_many_pages');
}

/**
 * The destination check with the channel list at hand. A `described` channel
 * must be in the list. A named one that is not (the bot has not joined it)
 * gets `checkDestination`. The list does not show posting restrictions: Slack
 * refuses such a post itself.
 */
export async function checkListedDestination(
  slack: SlackDeps,
  listing: ReadonlyMap<string, MemberChannel>,
  source: string,
  target: string,
  described: boolean,
): Promise<void> {
  if (target === source) throw new CrossPostRefused('same_channel');
  const channel = listing.get(target);
  if (!channel) {
    if (described) throw new CrossPostRefused('channel_not_listed');
    await checkDestination(slack, source, target);
    return;
  }
  if (channel.shared) throw new CrossPostRefused('channel_shared');
  if (channel.general) throw new CrossPostRefused('channel_general');
}

/**
 * A full member of this workspace: no guest, bot, deactivated or outside
 * user. A failed lookup refuses.
 */
export async function checkFullMember(
  slack: SlackDeps,
  teamId: string,
  user: string,
): Promise<void> {
  if (!/^[UW][A-Z0-9]+$/.test(user)) throw new CrossPostRefused('requester_not_allowed');
  let info: {
    team_id?: unknown;
    enterprise_user?: { teams?: unknown };
    deleted?: unknown;
    is_bot?: unknown;
    is_restricted?: unknown;
    is_ultra_restricted?: unknown;
  };
  try {
    info = ((await slack.webClient.users.info({ user })).user ?? {}) as typeof info;
  } catch (error) {
    if (slackErrorCode(error) === 'user_not_found')
      throw new CrossPostRefused('requester_not_allowed');
    throw error;
  }
  const teams = info.enterprise_user?.teams;
  if (
    !(info.team_id === teamId || (Array.isArray(teams) && teams.includes(teamId))) ||
    info.deleted === true ||
    info.is_bot === true ||
    info.is_restricted === true ||
    info.is_ultra_restricted === true
  )
    throw new CrossPostRefused('requester_not_allowed');
}

/**
 * The targets no message of the thread names as a channel reference
 * (`<#C…>`, or a rich-text channel element), after one read of the thread. No
 * channel list is read. After a cut read, all it did not find are missing.
 */
export async function channelsNotNamed(
  slack: SlackDeps,
  channel: string,
  rootTs: string,
  targets: readonly string[],
): Promise<string[]> {
  let missing = [...targets];
  let cursor: string | undefined;
  for (let page = 0; page < THREAD_PAGES; page++) {
    const replies = await fetchRepliesPage(slack, { channel, rootTs, cursor, limit: 100 });
    if (replies.isLimited) return missing;
    for (const message of replies.messages) {
      if (message.subtype === 'tombstone') continue;
      const named = new Set(
        Array.from(
          JSON.stringify([
            message.text ?? '',
            message.blocks ?? [],
            message.attachments ?? [],
          ]).matchAll(/<#(C[A-Z0-9]{2,})(?:\|[^>]*)?>|"channel_id":"(C[A-Z0-9]{2,})"/g),
          (match) => match[1] ?? match[2],
        ),
      );
      missing = missing.filter((target) => !named.has(target));
    }
    cursor = replies.nextCursor;
    if (!missing.length || !cursor) break;
  }
  return missing;
}

/**
 * The model's text as it may be posted: no broadcast, no user-group
 * mention and no user mention notifies anyone. A user mention keeps its
 * label or ID as plain text; channel references stay. Repeated until
 * nothing changes, so a nested form (`<@U1|<@U2>>`) leaves no live mention
 * and the result neutralizes to itself. Every pass that changes the text
 * shortens it, so the loop ends.
 */
export function neutralizeBody(text: string): string {
  let value = text;
  for (let previous: string | undefined; previous !== value;) {
    previous = value;
    value = withoutBroadcasts(
      value
        .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) =>
          label?.trim() ? label.trim().replace(/^@/, '') : id,
        )
        .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/gi, (_, label?: string) =>
          label?.trim() ? label.trim().replace(/^@/, '') : '',
        ),
    );
  }
  return value.trim();
}

/** The application's attribution line: the verified requester and the source thread. */
export function crossPostFooter(requester: string, source: string, link: string): string {
  return `Shared at the request of <@${requester}> from <${link}|a thread> in <#${source}>`;
}

/** The full outgoing text the 2,000-character limit applies to. */
export function outgoingText(body: string, footer: string): string {
  return `${body}\n\n${footer}`;
}

/** The frozen payload of a card, or the refusal. */
export async function prepareCrossPost(
  slack: SlackDeps,
  value: { source: string; rootTs: string; requester: string; text: string },
): Promise<{ body: string; footer: string; permalink: string }> {
  const body = neutralizeBody(value.text);
  if (!body) throw new CrossPostRefused('text_empty');
  const link = await permalink(slack, value.source, value.rootTs);
  if (!link) throw new CrossPostRefused('source_link_unavailable');
  const footer = crossPostFooter(value.requester, value.source, link);
  if (outgoingText(body, footer).length > CROSS_POST_MAX_CHARS)
    throw new CrossPostRefused('text_too_long');
  return { body, footer, permalink: link };
}

/** Whether a stored payload is exactly what `prepareCrossPost` gives for these values. */
export function frozenPayloadValid(value: {
  source: string;
  requester: string;
  body: string;
  footer: string;
  permalink: string;
}): boolean {
  return (
    value.permalink.startsWith('https://') &&
    !/[<>|\s]/.test(value.permalink) &&
    value.body.length > 0 &&
    neutralizeBody(value.body) === value.body &&
    value.footer === crossPostFooter(value.requester, value.source, value.permalink) &&
    outgoingText(value.body, value.footer).length <= CROSS_POST_MAX_CHARS
  );
}

/** Slack errors that refuse a post for want of the scope, or of membership without it. */
const SCOPE_REFUSALS = new Set(['missing_scope', 'not_in_channel']);
/** Slack errors that say the destination takes no post: reported as `channel_unavailable`. */
const UNAVAILABLE = new Set([
  'channel_not_found',
  'is_archived',
  'channel_is_archived',
  'restricted_action',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_non_threadable_channel',
  'team_access_not_granted',
  'ekm_access_denied',
]);

export type CrossPostSent =
  | { outcome: 'sent'; ts: string; link?: string }
  | { outcome: 'refused'; code: CrossPostRefusal; retryAfterMs?: number }
  | { outcome: 'uncertain' };

/**
 * The permalink of a confirmed post, or undefined after `ms`: on the bounded
 * transport when the installation has one, and never longer than `ms`.
 */
async function confirmedPermalink(
  slack: SlackDeps,
  channel: string,
  ts: string,
  ms: number,
): Promise<string | undefined> {
  const bounded = slack.receiptWebClient ? { ...slack, webClient: slack.receiptWebClient } : slack;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      permalink(bounded, channel, ts),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, ms, undefined);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Posts the frozen text once as a new top-level message. A definite Slack
 * refusal is `refused`; a timeout, a 5xx or a lost connection is
 * `uncertain`, never retried here. Once Slack confirmed the post, it is
 * `sent`: a slow or failed permalink lookup only leaves the link out, and
 * `link: false` skips it.
 */
export async function sendCrossPost(
  slack: SlackDeps,
  value: { target: string; body: string; footer: string; operationId: string },
  options: { permalinkTimeoutMs?: number; link?: boolean } = {},
): Promise<CrossPostSent> {
  if (!OPERATION_ID.test(value.operationId)) throw new Error('cross-post operation refused');
  let ts: unknown;
  try {
    const result = await (slack.webClient as WebClient).chat.postMessage({
      channel: value.target,
      text: value.body,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: value.body } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: value.footer }] },
      ],
      metadata: { event_type: CROSS_POST_TYPE, event_payload: { operation_id: value.operationId } },
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    ts = result.ts;
  } catch (error) {
    const failure = asSlackPostError(error).failure;
    if (failure.kind === 'ambiguous') return { outcome: 'uncertain' };
    // Definite: Slack took nothing. The agent decides whether to wait.
    if (failure.kind === 'rate_limited')
      return { outcome: 'refused', code: 'rate_limited', retryAfterMs: failure.retryAfterMs };
    const code = slackErrorCode(error) ?? '';
    if (SCOPE_REFUSALS.has(code)) return { outcome: 'refused', code: 'missing_scope' };
    if (UNAVAILABLE.has(code) || code.startsWith('restricted_action'))
      return { outcome: 'refused', code: 'channel_unavailable' };
    return { outcome: 'refused', code: 'slack_refused' };
  }
  // Slack answered ok without a timestamp: posted, but where is unknown.
  if (typeof ts !== 'string' || !SLACK_TS_PATTERN.test(ts)) return { outcome: 'uncertain' };
  if (options.link === false) return { outcome: 'sent', ts };
  const link = await confirmedPermalink(
    slack,
    value.target,
    ts,
    options.permalinkTimeoutMs ?? PERMALINK_TIMEOUT_MS,
  );
  return { outcome: 'sent', ts, ...(link ? { link } : {}) };
}
