import type { SlackDeps } from './slackclient.js';
import { dispatchedFetch } from './outbound.js';

export function slackFileUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'files.slack.com' ||
    url.port ||
    url.username ||
    url.password
  )
    throw new Error('untrusted Slack file host');
  return url;
}

/** No redirects or implicit retry; signed URLs are never persisted or logged. */
export async function transferSlackFile(
  slack: SlackDeps,
  url: string,
  bytes: Buffer,
): Promise<void> {
  const target = slackFileUrl(url);
  let status: number;
  try {
    const response = await dispatchedFetch(slack.fileDispatcher)(target, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    throw new Error(
      error instanceof Error && error.name === 'TimeoutError'
        ? 'Slack byte transfer timed out'
        : 'Slack byte transfer failed',
      { cause: error },
    );
  }
  if (status !== 200) throw new Error('Slack byte transfer refused');
}

/** The bot is not (or no longer) a member of the channel. */
export class BotNotMember extends Error {
  constructor() {
    super('channel access blocked: the bot is not a member');
    this.name = 'BotNotMember';
  }
}

/**
 * A channel of this workspace only that the bot is a member of. Every path
 * that reads or posts in a request's own channel (deliveries, status lines,
 * merge request status, webhooks, schedules, files) requires the membership
 * explicitly: with `chat:write.public` Slack would accept a post in a public
 * channel the bot has left. Only a cross-post's destination waives it.
 */
export async function assertJoinedWorkspaceChannel(slack: SlackDeps, channelId: string) {
  const result = await slack.webClient.conversations.info({ channel: channelId });
  const channel = result.channel;
  if (
    !result.ok ||
    !channel ||
    channel.is_ext_shared !== false ||
    channel.is_pending_ext_shared !== false ||
    channel.is_org_shared !== false
  )
    throw new Error('channel access blocked: channel sharing status is shared or unknown');
  if (channel.is_member !== true) throw new BotNotMember();
  return channel;
}

/**
 * Whether the bot is a current member of the channel, for a public post
 * outside a request's checked delivery (a command confirmation, a re-answer
 * offer, a welcome). A failed read is no membership: the post is skipped.
 */
export async function botInChannel(slack: SlackDeps, channelId: string): Promise<boolean> {
  try {
    const result = await slack.webClient.conversations.info({ channel: channelId });
    return result.ok === true && result.channel?.is_member === true;
  } catch {
    return false;
  }
}
