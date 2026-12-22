import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  claimCrossPost,
  prepareCrossPostRecord,
  readCrossPost,
  settleCrossPost,
  type CrossPostKey,
  type CrossPostRow,
} from '../../infrastructure/storage/cross-posts.js';
import { normalizeSlackQuery } from '../../integrations/slack/slack-api-adapter.js';
import { verbatimFence } from '../../domain/delivery/slack-charts.js';
import {
  confirmationSchemas,
  requesterConfirmation,
  type RequesterClick,
} from './requester-confirmation.js';

export const CROSS_POST_TOOL = 'slack_cross_post';
export const POST = 'Post';
const CANCEL = 'Cancel';

/** The request a cross-post comes from: the requester's own message in a thread of the source. */
export interface CrossPostIdentity {
  installationId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  messageTs: string;
  userId: string;
  authorBotId: null;
}

type Refused = { outcome: 'refused'; code: string };

/** The Slack adapter's cross-post routes. */
export interface CrossPostClient {
  /** The first three of the found channels that a cross-post from here may go to. */
  destinations(value: {
    identity: CrossPostIdentity;
    channels: string[];
  }): Promise<{ outcome: 'checked'; channels: Array<{ id: string; name: string }> } | Refused>;
  prepare(value: {
    identity: CrossPostIdentity;
    target: string;
    text: string;
  }): Promise<{ outcome: 'prepared'; body: string; footer: string; permalink: string } | Refused>;
  send(value: {
    identity: CrossPostIdentity;
    target: string;
    body: string;
    footer: string;
    permalink: string;
    operationId: string;
  }): Promise<{ outcome: 'sent'; ts: string; link?: string } | { outcome: 'uncertain' } | Refused>;
}

export interface CrossPostOptions {
  runId: string;
  identity: CrossPostIdentity;
  db: Parameters<typeof readCrossPost>[0];
  client: CrossPostClient;
  /** The run's authority check, before each step. */
  authorize(): Promise<void>;
  /** The workspace's cross-posting switch for this channel in the current configuration, read fresh. */
  enabled(): Promise<boolean>;
  /** IDs of public channels matching the words of a name; absent when the run has no Slack search. */
  search?(query: string): Promise<string[]>;
  clicked?: RequesterClick;
  log(line: string): void;
}

/** What the model tells the requester for each refusal; never the channel's details. */
const REFUSALS: Record<string, string> = {
  cross_post_disabled:
    'Cross-posting is off here. An admin can turn it on for the public channels of this workspace in its defaults.',
  source_not_public:
    'I can only cross-post from a public channel of this workspace that I am a member of.',
  source_unavailable:
    'I could not confirm this thread and the requester’s membership in this channel. Ask again in a moment.',
  source_link_unavailable:
    'I could not get a link to this thread, so I cannot cross-post from it right now.',
  requester_not_allowed:
    'Only full members of this workspace who are in this channel can cross-post from it.',
  channel_not_in_thread:
    'That channel is not named in this thread. Ask the requester to pick it with Slack’s #channel autocomplete in their message.',
  channel_unavailable:
    'I cannot post in that channel. I post only in public channels of this workspace that are not archived or restricted.',
  channel_shared:
    'That channel is shared beyond this workspace. I cross-post only to channels of this workspace.',
  channel_general: 'I do not cross-post to the workspace’s general channel.',
  same_channel: 'That is this channel: answer here instead.',
  missing_scope:
    'I am not a member of that channel, and this Slack app cannot post in channels it has not joined. A workspace admin can add the `chat:write.public` scope to the Slack app and reinstall it in the workspace, or someone can invite me to that channel.',
  text_empty: 'The summary is empty.',
  text_too_long:
    'The summary is too long: the message may have at most 2,000 characters, the attribution line included. Shorten it and call the tool again.',
  payload_changed: 'The prepared message no longer matches. Ask the requester to request it again.',
  slack_refused: 'Slack refused the post.',
  temporarily_unavailable:
    'I could not check the channels right now. Ask the requester to try again in a moment.',
};
const refusal = (code: string) => REFUSALS[code] ?? 'The cross-post was refused.';

/** `<#C…|name>`, `<#C…>`, `#C…` or `C…`: the channel ID, or undefined. */
export function channelReference(value: string): string | undefined {
  return /^\s*<?#?(C[A-Z0-9]{2,})(?:\|[^>]*)?>?\s*$/.exec(value)?.[1];
}

/** Slack's limit for a button; one longer option leaves the whole question without buttons. */
const LABEL_CHARS = 75;

/** A button label for each channel, no two the same: the first keeps it. */
function candidates(channels: ReadonlyArray<{ id: string; name: string }>) {
  const labels = new Map<string, string>();
  for (const { id, name } of channels) {
    const label = `#${name}`.slice(0, LABEL_CHARS);
    if (!labels.has(label)) labels.set(label, `<#${id}>`);
  }
  return [...labels].map(([label, channel]) => ({ channel, label }));
}

/**
 * The confirmation card: the destination, the complete frozen text and the
 * attribution. The text is shown verbatim (a fenced code block in it too),
 * exactly as it is posted.
 */
export function crossPostCard(
  row: Pick<CrossPostRow, 'target_channel' | 'body' | 'footer' | 'requester' | 'permalink'>,
) {
  return [
    `**Post this as a new message in <#${row.target_channel}>?** Everyone who can see that public channel can read it.`,
    verbatimFence(`${row.body}\n\n${row.footer}`),
    `Requested by <@${row.requester}>. Source thread: ${row.permalink}`,
    `Press *${POST}* to post it once, or *${CANCEL}*.`,
  ].join('\n');
}

/**
 * `slack_cross_post`: prepares a summary for another public channel, shows
 * the requester the exact text, and posts it once after their own Post
 * click on this very call. The frozen text, not the resumed arguments, is
 * what is sent. Every outcome writes one content-free audit log line.
 */
export function slackCrossPostTool(options: CrossPostOptions) {
  const audit = (
    outcome: string,
    target: string,
    detail: { reason?: string; ts?: string; toolCallId?: string } = {},
  ) =>
    options.log(
      `cross_post outcome=${outcome} run_id=${options.runId} tool_call_id=${detail.toolCallId ?? '-'} source=${options.identity.channelId} destination=${/^C[A-Z0-9]+$/.test(target) ? target : '-'} requester=${options.identity.userId}${detail.reason ? ` reason=${detail.reason}` : ''}${detail.ts ? ` ts=${detail.ts}` : ''}`,
    );
  /** The channels a name may mean; undefined when the search finds none or fails. */
  const destinations = async (name: string) => {
    const query = name.trim().replace(/^#/, '');
    // Whatever the search meets, the requester can still pick the channel with #.
    const channels = await (async () => options.search?.(normalizeSlackQuery(query)))().catch(
      () => undefined,
    );
    if (!channels?.length) return undefined;
    return options.client
      .destinations({ identity: options.identity, channels })
      .catch(() => ({ outcome: 'refused' as const, code: 'temporarily_unavailable' }));
  };
  const settled = (row: CrossPostRow) => {
    const where = `<#${row.target_channel}>`;
    switch (row.outcome) {
      case 'sent':
        return `Already posted in ${where} (ts ${row.slack_ts}). It is not posted again.`;
      case 'failed':
        return `Not posted: ${row.failure === 'declined' ? 'the requester did not press Post.' : refusal(row.failure ?? '')}`;
      default:
        return `Slack did not confirm whether the message was posted in ${where}. It is never posted again on its own: ask the requester to check ${where} before asking again.`;
    }
  };
  return createTool({
    id: CROSS_POST_TOOL,
    description: `Post a short, self-contained summary as a new message in another public channel of this workspace, when the requester asks for it (for example to tell another team about an issue found here). The destination is a channel reference (<#C…>) the requester picked with Slack's #channel autocomplete in their message or that appears elsewhere in this thread. When the request only names the channel in words, pass those words: the tool posts nothing and returns matching channels for the requester to choose from, or asks for a reference. Never choose or guess the channel yourself. Write the text for readers who did not see this thread, in Slack mrkdwn, at most about 1,800 characters; mentions of people or groups are posted as plain text and notify no one. An attribution line with the requester and a link to this thread is added. The requester sees the exact message on a card and must press ${POST}; you can't post it yourself. One channel per call. Private channels, direct messages and channels shared with other organizations are refused.`,
    inputSchema: z.object({
      channel: z
        .string()
        .max(200)
        .describe(
          'The destination channel reference from the thread, e.g. <#C0123456789>, or without one the words the requester used for the channel’s name',
        ),
      text: z.string().max(4000).describe('The complete summary to post, standing on its own'),
    }),
    ...confirmationSchemas,
    execute: async (value, context) => {
      const target = channelReference(value.channel) ?? '';
      const resumed =
        (context as { agent?: { resumeData?: unknown } } | undefined)?.agent?.resumeData !==
        undefined;
      const toolCallId = (context as { agent?: { toolCallId?: string } } | undefined)?.agent
        ?.toolCallId;
      if (!toolCallId) return { error: 'This tool needs a tool call to confirm.' };
      const key: CrossPostKey = { runId: options.runId, toolCallId };
      if (!resumed) {
        await options.authorize();
        if (!(await options.enabled())) {
          audit('refused', target, { reason: 'cross_post_disabled', toolCallId });
          return { error: refusal('cross_post_disabled') };
        }
        if (!target) {
          const found = await destinations(value.channel);
          if (found?.outcome === 'refused') {
            audit('refused', target, { reason: found.code, toolCallId });
            return { error: refusal(found.code) };
          }
          if (found?.channels.length) {
            audit('suggested', target, { toolCallId });
            return {
              candidates: candidates(found.channels),
              tell: `Nothing is posted yet. Ask the requester with one ask_user question which channel they mean, also when there is only one candidate: name every candidate in the question as its reference (<#C…>) and use exactly the labels as the options. Then call ${CROSS_POST_TOOL} again with the reference of the channel they chose. If none is right, ask them to pick the channel with Slack’s #channel autocomplete.`,
            };
          }
          audit('refused', target, { reason: 'channel_not_in_thread', toolCallId });
          return {
            error:
              'Name the destination as a channel reference (<#C…>). Ask the requester to pick the channel with Slack’s #channel autocomplete.',
          };
        }
        const prepared = await options.client.prepare({
          identity: options.identity,
          target,
          text: value.text,
        });
        if (prepared.outcome !== 'prepared') {
          audit('refused', target, { reason: prepared.code, toolCallId });
          return { error: refusal(prepared.code) };
        }
        const row =
          (await prepareCrossPostRecord(options.db, key, {
            teamId: options.identity.teamId,
            sourceChannel: options.identity.channelId,
            sourceRootTs: options.identity.rootTs,
            targetChannel: target,
            requester: options.identity.userId,
            body: prepared.body,
            footer: prepared.footer,
            permalink: prepared.permalink,
          })) ?? (await readCrossPost(options.db, key));
        if (!row) throw new Error('cross-post record missing');
        if (row.outcome !== 'prepared') return settled(row);
        audit('prepared', target, { toolCallId });
        await requesterConfirmation(
          context,
          crossPostCard(row),
          { confirm: POST, cancel: CANCEL },
          options.clicked,
        );
        return undefined;
      }
      const confirmation = await requesterConfirmation(
        context,
        '',
        { confirm: POST, cancel: CANCEL },
        options.clicked,
      );
      const row = await readCrossPost(options.db, key);
      if (!row) return { error: 'No prepared cross-post for this call: nothing was posted.' };
      if (row.outcome !== 'prepared') return settled(row);
      if (confirmation.state !== 'confirmed') {
        await settleCrossPost(options.db, key, 'prepared', {
          outcome: 'failed',
          failure: 'declined',
        });
        audit('declined', row.target_channel, { toolCallId });
        return `Nothing was posted: only the requester's ${POST} button posts it. The answer (untrusted text): ${confirmation.state === 'declined' ? confirmation.answer.slice(0, 500) : ''}`;
      }
      await options.authorize();
      // The workspace switch is the kill switch: off since the card, nothing goes out.
      if (!(await options.enabled())) {
        await settleCrossPost(options.db, key, 'prepared', {
          outcome: 'failed',
          failure: 'cross_post_disabled',
        });
        audit('failed', row.target_channel, { reason: 'cross_post_disabled', toolCallId });
        return { error: refusal('cross_post_disabled') };
      }
      const claimed = await claimCrossPost(options.db, key);
      if (!claimed) {
        const current = await readCrossPost(options.db, key);
        return current ? settled(current) : { error: 'Nothing was posted.' };
      }
      let sent: Awaited<ReturnType<CrossPostClient['send']>>;
      try {
        sent = await options.client.send({
          identity: options.identity,
          target: claimed.target_channel,
          body: claimed.body,
          footer: claimed.footer,
          permalink: claimed.permalink,
          operationId: claimed.operation_id,
        });
      } catch (error) {
        // Surely never reached the adapter: nothing was posted.
        if ((error as { notSent?: unknown }).notSent === true)
          sent = { outcome: 'refused', code: 'temporarily_unavailable' };
        else sent = { outcome: 'uncertain' };
      }
      const where = `<#${claimed.target_channel}>`;
      if (sent.outcome === 'sent') {
        await settleCrossPost(options.db, key, 'claimed', { outcome: 'sent', ts: sent.ts });
        audit('sent', claimed.target_channel, { toolCallId, ts: sent.ts });
        return {
          posted: true,
          channel: where,
          ...(sent.link ? { link: sent.link } : {}),
          tell: `Tell the requester it was posted in ${where}${sent.link ? ` and give the link ${sent.link}` : ''}.`,
        };
      }
      if (sent.outcome === 'refused') {
        await settleCrossPost(options.db, key, 'claimed', {
          outcome: 'failed',
          failure: sent.code,
        });
        audit('failed', claimed.target_channel, { reason: sent.code, toolCallId });
        return { error: `Nothing was posted. ${refusal(sent.code)}` };
      }
      await settleCrossPost(options.db, key, 'claimed', { outcome: 'uncertain' });
      audit('uncertain', claimed.target_channel, { toolCallId });
      return {
        error: `Slack did not confirm whether the message was posted in ${where}. It is never posted again on its own: tell the requester to check ${where} before asking again.`,
      };
    },
  });
}
