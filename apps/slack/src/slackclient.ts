import {
  FEEDBACK_NOTE_MAX,
  FEEDBACK_REASONS,
  type FeedbackReason,
} from '../../agent/src/contracts/answer-feedback.js';
import { COMMAND_RECEIPT_TYPE } from '../../agent/src/contracts/channel-commands.js';
import type {
  SlackChannelTopic,
  SlackUserNames,
} from '../../agent/src/contracts/slack-messages.js';
import { isRequesterId } from '../../agent/src/domain/authorization/trusted-bot-sender.js';
/**
 * Typed wrappers around the Slack Web API calls the adapter makes, with
 * explicit error classification: rate limited (retry-after honored),
 * definite Slack rejection, or ambiguous network outcome. Message text and
 * payloads are never included in error summaries.
 */

import type { Dispatcher } from 'undici';
import { ErrorCode, WebClient, type WebClientOptions } from '@slack/web-api';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deliveryMetadata,
  parseDeliveryMetadata,
  type DeliveryMetadata,
} from '../../agent/src/domain/delivery/metadata.js';
import { describePostError, safeErrorSummary, slackErrorCode } from './slackerrors.js';
import { dispatchedFetch } from './outbound.js';
import {
  replyFallback,
  hasVisualBlocks,
  replyParts,
  withoutVisualBlocks,
  type ReplyPart,
} from '../../agent/src/domain/delivery/slack-charts.js';

export type SlackFailure =
  | { kind: 'rate_limited'; retryAfterMs: number; summary: string }
  | { kind: 'definite'; summary: string }
  | { kind: 'ambiguous'; summary: string };

export class SlackPostError extends Error {
  readonly failure: SlackFailure;
  constructor(failure: SlackFailure) {
    super(failure.summary);
    this.name = 'SlackPostError';
    this.failure = failure;
  }
}

export interface PostResult {
  ts?: string;
}

export interface SlackDeps {
  fileDispatcher?: Dispatcher;
  downloadFile?: (url: string, signal: AbortSignal) => Promise<Response>;
  webClient: WebClient;
  /** Names of users for the messages the model reads (`user-names.ts`). */
  userNames?: (ids: string[]) => Promise<SlackUserNames>;
  /** The current topic of a channel for the request the model gets (`channel-topics.ts`). */
  channelTopic?: (channelId: string) => Promise<SlackChannelTopic>;
  /** Bounded transport: receipt retries belong to durable reconciliation. */
  receiptWebClient?: WebClient;
  botUserId: string | undefined;
  /** This app's bot_id from auth.test (own replies carry it even without `user`). */
  botId?: string | undefined;
}

/** Native authority reads may wait for a definite 429, never reuse stale
 * authorization. Mutations and unknown transport outcomes are not retried. */
class NativeReadClient extends WebClient {
  readonly #wait: (ms: number) => Promise<unknown>;

  constructor(token: string, options: WebClientOptions, wait: (ms: number) => Promise<unknown>) {
    super(token, options);
    this.#wait = wait;
  }

  override async apiCall(...args: Parameters<WebClient['apiCall']>) {
    const deadline = Date.now() + 20000;
    for (let attempt = 0; ; attempt++) {
      try {
        return await super.apiCall(...args);
      } catch (error) {
        const rate = rateLimitedFailure(error);
        if (
          ![
            'conversations.info',
            'conversations.members',
            'conversations.replies',
            'files.info',
            'users.conversations',
            'users.info',
          ].includes(args[0]) ||
          rate?.kind !== 'rate_limited' ||
          attempt >= 2 ||
          Date.now() + rate.retryAfterMs >= deadline
        )
          throw error;
        await this.#wait(rate.retryAfterMs);
      }
    }
  }
}

export function createSlackClient(
  botToken: string,
  options: {
    rejectRateLimitedCalls?: boolean;
    slackApiUrl?: string;
    dispatcher?: Dispatcher;
    timeoutMs?: number;
    boundedReadRetries?: boolean;
    readRetryDelay?: (ms: number) => Promise<unknown>;
  } = {},
): WebClient {
  const clientOptions: WebClientOptions = {
    // Egress proxy (CONNECT) when the instance runs one; undefined is direct.
    ...(options.dispatcher !== undefined ? { fetch: dispatchedFetch(options.dispatcher) } : {}),
    // Surface rate limits to callers so durable delivery owns retry decisions.
    rejectRateLimitedCalls: options.rejectRateLimitedCalls ?? true,
    maxRequestConcurrency: 3,
    // Durable journals own retries, especially one-shot external file completion.
    retryConfig: { retries: 0 },
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    // Test-only override for automated container verification (a fake Slack
    // API server). Undefined means the real Slack API.
    ...(options.slackApiUrl !== undefined ? { slackApiUrl: options.slackApiUrl } : {}),
  };
  return options.boundedReadRetries
    ? new NativeReadClient(botToken, clientOptions, options.readRetryDelay ?? delay)
    : new WebClient(botToken, clientOptions);
}

export const SLACK_TEXT_CHARS = 3_900;
const PREVIEW_SUFFIX = ' …';

/**
 * The top-level `text` Slack uses for notifications and as the fallback for
 * clients that cannot render blocks: the message text itself when it fits,
 * otherwise its head up to the last line break before the bound (a hard cut
 * when the head has no line break in its second half), followed by ` …`.
 */
export function previewText(text: string): string {
  if (text.length <= SLACK_TEXT_CHARS) return text;
  const room = SLACK_TEXT_CHARS - PREVIEW_SUFFIX.length;
  let head = text.slice(0, room);
  // Never split a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const lineBreak = head.lastIndexOf('\n');
  if (lineBreak >= room / 2) head = head.slice(0, lineBreak);
  return `${head.trimEnd()}${PREVIEW_SUFFIX}`;
}

/** Bound on the footer context line (Slack allows 3000 characters). */
export const MAX_FOOTER_CHARS = 300;

/**
 * Reply blocks: the model Markdown, with native tables and charts in
 * its place, then the optional footer (final answers: check mark and model)
 * as a mrkdwn context line. The footer is not part of
 * the message text, so it never counts toward reply limits or feeds context.
 */
export function replyBlocks(text: string, footer: string | null = null): unknown[] {
  return partBlocks(replyParts(text), footer);
}

function partBlocks(parts: ReplyPart[], footer?: string | null): unknown[] {
  const line = footer?.trim() ?? '';
  return [
    ...parts.map((part) =>
      part.kind === 'text' ? { type: 'markdown', text: part.text } : part.block,
    ),
    ...(line.length === 0
      ? []
      : [
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: line.slice(0, MAX_FOOTER_CHARS) }],
          },
        ]),
  ];
}

const BLOCK_REJECTIONS = new Set([
  'invalid_attachments',
  'invalid_blocks',
  'invalid_blocks_format',
  'invalid_arguments',
  'msg_blocks_too_long',
]);

export const QUESTION_ACTION = 'ask_user_answer';

export interface QuestionChoices {
  /** The asking run. Tool-call IDs can repeat between the runs of a thread. */
  runId: string;
  toolCallId: string;
  options: string[];
  /** A cross-post card for several channels: what it shows and whether channels can be removed. */
  channels?: { digest: string; change: boolean };
}

/** Opens the Change channels window of a cross-post card. It never answers the question. */
export const CHANGE_CHANNELS_ACTION = 'cross_post_channels';

function choiceBlock(choices: QuestionChoices) {
  const { channels } = choices;
  const [first, ...rest] = choices.options.map((option, i) => ({
    type: 'button',
    // The digest of the channels travels beside the answer, which stays the label.
    action_id: `${QUESTION_ACTION}:${i}${channels ? `:${channels.digest}` : ''}`,
    text: { type: 'plain_text', text: option },
    value: `${choices.runId}:${option}`,
  }));
  return {
    type: 'actions',
    block_id: choices.toolCallId,
    elements: [
      first,
      ...(channels?.change
        ? [
            {
              type: 'button',
              action_id: CHANGE_CHANNELS_ACTION,
              text: { type: 'plain_text', text: 'Change channels' },
              value: choices.runId,
            },
          ]
        : []),
      ...rest,
    ],
  };
}

/** The digest of the channels a clicked button's card shows; undefined on every other card. */
export function shownChannels(actionId: string): string | undefined {
  return /^[a-z_]+:\d+:([0-9a-f]{16})$/.exec(actionId)?.[1];
}

/** The run and the answer of a clicked question button; undefined for a button without a run. */
export function questionButton(value: string) {
  const [, runId, answer] = /^([a-f0-9-]{36}):(.+)$/s.exec(value) ?? [];
  return runId && answer ? { runId, answer } : undefined;
}

export const RESUME_STOP_ACTION = 'resume_stopped_request';
export const CREATE_CHANGE_ACTION = 'create_change';
export const FEEDBACK_ACTION = 'answer_feedback';
export const FEEDBACK_VOTES = { up: 'Helpful', down: 'Not helpful' } as const;
export type FeedbackVote = keyof typeof FEEDBACK_VOTES;

export const REANSWER_ACTION = 'reanswer';
export const FEEDBACK_REASON_CALLBACK = 'answer_feedback_reason';

export function feedbackReasonModal(metadata: string) {
  const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
  return {
    type: 'modal',
    callback_id: FEEDBACK_REASON_CALLBACK,
    private_metadata: metadata,
    title: plain('Not helpful'),
    submit: plain('Send'),
    close: plain('Skip'),
    blocks: [
      {
        type: 'input',
        block_id: 'reason',
        label: plain('What was wrong?'),
        element: {
          type: 'radio_buttons',
          action_id: 'value',
          options: (Object.keys(FEEDBACK_REASONS) as FeedbackReason[]).map((key) => ({
            text: plain(FEEDBACK_REASONS[key]),
            value: key,
          })),
        },
      },
      {
        type: 'input',
        block_id: 'note',
        optional: true,
        label: plain('Details'),
        hint: plain('Not posted in the thread. Used if you ask me to try again.'),
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: FEEDBACK_NOTE_MAX,
        },
      },
    ],
  };
}

export const mrkdwnEscape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The voter's private thanks with the buttons to answer again. */
export function postReanswerOffer(
  deps: SlackDeps,
  args: {
    channel: string;
    threadTs: string;
    voter: string;
    runId: string;
    reason: FeedbackReason;
    note: string;
    options: Array<{ option: string; label: string }>;
  },
): Promise<void> {
  const text =
    'Thanks, your feedback was saved. Want me to try again? The new answer appears in the thread.';
  // Slack sends no message, and perhaps no thread, with a click in an ephemeral message.
  const value = JSON.stringify({
    r: args.runId,
    t: args.threadTs,
    k: args.reason,
    n: args.note,
  });
  return postEphemeral(deps, {
    channel: args.channel,
    user: args.voter,
    thread_ts: args.threadTs,
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      {
        type: 'actions',
        block_id: REANSWER_ACTION,
        elements: args.options.map(({ option, label }) => ({
          type: 'button',
          action_id: `${REANSWER_ACTION}:${option}`,
          text: { type: 'plain_text', text: label.slice(0, 75) },
          value,
        })),
      },
    ],
  });
}

/** An answer's buttons in one row: its vote and, when it offers a change, Create MR. */
function answerBlock(runId: string, createChangeRunId?: string) {
  return {
    type: 'actions',
    block_id: FEEDBACK_ACTION,
    elements: [
      ...(createChangeRunId
        ? [
            {
              type: 'button',
              action_id: CREATE_CHANGE_ACTION,
              text: { type: 'plain_text', text: 'Create MR' },
              style: 'primary',
              value: createChangeRunId,
            },
          ]
        : []),
      ...(Object.keys(FEEDBACK_VOTES) as FeedbackVote[]).map((vote) => ({
        type: 'button',
        action_id: `${FEEDBACK_ACTION}:${vote}`,
        text: { type: 'plain_text', text: FEEDBACK_VOTES[vote] },
        value: runId,
      })),
    ],
  };
}

export async function markQuestionAnswered(
  deps: SlackDeps,
  args: {
    channel: string;
    ts: string;
    message: { text?: string; blocks?: unknown[] };
    answer: string;
  },
): Promise<void> {
  const kept = (args.message.blocks ?? []).filter(
    (block) => (block as { type?: unknown } | null)?.type !== 'actions',
  );
  try {
    await deps.webClient.chat.update({
      channel: args.channel,
      ts: args.ts,
      text: args.message.text ?? args.answer,
      blocks: [
        ...(kept.length ? kept : replyBlocks(args.message.text ?? '')),
        { type: 'context', elements: [{ type: 'plain_text', text: `✓ ${args.answer}` }] },
      ] as never,
    });
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** Shows a waiting question's current text and buttons on its card. */
export async function updateQuestion(
  deps: SlackDeps,
  args: { channel: string; ts: string; text: string; choices: QuestionChoices },
): Promise<void> {
  const parts = replyParts(args.text);
  try {
    await deps.webClient.chat.update({
      channel: args.channel,
      ts: args.ts,
      text: previewText(replyFallback(parts)),
      blocks: [...partBlocks(parts), choiceBlock(args.choices)] as never,
    });
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** Posts a reply in a thread, or without `thread_ts` a new root message. Throws SlackPostError on failure. */
export async function postMessage(
  deps: SlackDeps,
  args: {
    channel: string;
    thread_ts?: string;
    text: string;
    footer?: string | null;
    choices?: QuestionChoices;
    feedbackRunId?: string;
    resumeStopRunId?: string;
    /** Adds Create MR to the vote's buttons. */
    createChangeRunId?: string;
    delivery: DeliveryMetadata;
  },
): Promise<PostResult> {
  const parts = replyParts(args.text);
  const post = (sent: ReplyPart[]) =>
    deps.webClient.chat.postMessage({
      channel: args.channel,
      ...(args.thread_ts === undefined ? {} : { thread_ts: args.thread_ts }),
      // `text` is the notification fallback; the blocks render standard LLM
      // Markdown with Slack's native translator, not mrkdwn. Delivery
      // identity (operation, revision) travels as invisible message metadata
      // for history-based reconciliation, never in the visible text. A text
      // above the `text` bound is sent whole in the blocks only. The footer
      // stays out of `text` and notifications.
      text: previewText(replyFallback(sent)),
      blocks: [
        ...partBlocks(sent, args.footer),
        ...(args.choices ? [choiceBlock(args.choices)] : []),
        ...(args.resumeStopRunId
          ? [
              {
                type: 'actions',
                elements: [
                  {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Try again' },
                    action_id: RESUME_STOP_ACTION,
                    value: args.resumeStopRunId,
                  },
                ],
              },
            ]
          : []),
        ...(args.feedbackRunId ? [answerBlock(args.feedbackRunId, args.createChangeRunId)] : []),
      ] as never,
      metadata: deliveryMetadata(args.delivery),
    });
  try {
    const result = await post(parts).catch((err: unknown) => {
      if (!hasVisualBlocks(parts) || !BLOCK_REJECTIONS.has(slackErrorCode(err) ?? '')) throw err;
      return post(withoutVisualBlocks(parts));
    });
    const message = result.message as { ts?: string } | undefined;
    return { ts: typeof message?.ts === 'string' ? message.ts : undefined };
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/**
 * Posts a private notice or channel command response. Throws SlackPostError on failure.
 */
export async function postEphemeral(
  deps: SlackDeps,
  args: { channel: string; user: string; thread_ts?: string; text: string; blocks?: unknown[] },
): Promise<void> {
  try {
    await deps.webClient.chat.postEphemeral({
      channel: args.channel,
      user: args.user,
      thread_ts: args.thread_ts,
      text: args.text,
      ...(args.blocks === undefined ? {} : { blocks: args.blocks as never }),
    });
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** Opens a modal for a click's `trigger_id` (valid for 3 s). Throws SlackPostError on failure. */
export async function openView(deps: SlackDeps, triggerId: string, view: unknown): Promise<void> {
  try {
    await deps.webClient.views.open({ trigger_id: triggerId, view: view as never });
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/**
 * Adds an emoji reaction to a message (the intake acknowledgment hint).
 * Best-effort: callers log and ignore failures so a reaction problem never
 * blocks the Socket Mode acknowledgment. An `already_reacted` rejection is
 * treated as success (idempotent for duplicate redeliveries).
 * Throws SlackPostError on any other failure.
 */
export async function addReaction(
  deps: SlackDeps,
  args: { channel: string; timestamp: string; name: string },
): Promise<void> {
  try {
    await deps.webClient.reactions.add({
      channel: args.channel,
      timestamp: args.timestamp,
      name: args.name,
    });
  } catch (err) {
    if (slackErrorCode(err) === 'already_reacted') {
      return;
    }
    throw asSlackPostError(err);
  }
}

export const RUN_STATUS_TYPE = 'support_agent_run_status';
/** A task merge request's status message; its payload names the merge request. */
export const MR_STATUS_TYPE = 'support_agent_mr_status';
/** A `!fork`'s new top-level message: its payload names the fork and its requester. */
export const FORK_TYPE = 'support_agent_fork';
/** A `!fork`'s link-back in the source thread; it never passes as a fork root. */
export const FORK_LINK_TYPE = 'support_agent_fork_link';
const FORK_ID = /^[a-f0-9]{32}$/;

export interface ReplyPage {
  messages: Array<{
    ts: string;
    user?: string;
    bot_id?: string;
    subtype?: string;
    text?: string;
    /** Legacy attachments and Block Kit blocks, as Slack sent them (flattened in history.ts). */
    attachments?: unknown[];
    files?: unknown[];
    blocks?: unknown[];
    /** Bot posts: the posting name (`username`) and the bot's profile name. */
    username?: string;
    botProfileName?: string;
    edited?: { user: string; ts: string };
    /** This app's delivery metadata, when the message carries it. */
    delivery?: DeliveryMetadata;
    commandReceiptId?: string;
    statusRunId?: string;
    /** A task merge request's status message: the merge request it shows. */
    mergeRequest?: string;
    /** A `!fork`'s root: the fork, its requester and the requester's bot. */
    fork?: { forkId: string; requester: string; authorBotId: string | null };
    /** A `!fork`'s link-back: the fork it links. */
    forkLinkId?: string;
    thread_ts?: string;
    reply_count?: number;
  }>;
  nextCursor?: string;
  isLimited?: boolean;
  hasMore?: boolean;
}

/** Fetches one page of conversations.replies. Throws SlackPostError on failure. */
export async function fetchRepliesPage(
  deps: SlackDeps,
  args: {
    channel: string;
    rootTs: string;
    cursor?: string;
    limit: number;
    oldest?: string;
    latest?: string;
  },
): Promise<ReplyPage> {
  try {
    const result = await deps.webClient.conversations.replies({
      channel: args.channel,
      ts: args.rootTs,
      limit: args.limit,
      cursor: args.cursor,
      ...(args.oldest ? { oldest: args.oldest } : {}),
      ...(args.latest ? { latest: args.latest } : {}),
      include_all_metadata: true,
    });
    return page(result);
  } catch (err) {
    throw asSlackPostError(err);
  }
}

/** One page of a history or replies read. A page without its messages is no page. */
function page(result: unknown): ReplyPage & { hasMore: boolean } {
  const wide = result as {
    response_metadata?: { next_cursor?: string };
    messages?: Array<Record<string, unknown>>;
    is_limited?: boolean;
    has_more?: boolean;
  };
  if (!Array.isArray(wide.messages)) throw new Error('Slack returned no messages');
  const metadata = wide.response_metadata ?? {};
  return {
    messages: wide.messages.map(pageMessage),
    nextCursor:
      typeof metadata.next_cursor === 'string' && metadata.next_cursor.length > 0
        ? metadata.next_cursor
        : undefined,
    isLimited: wide.is_limited === true,
    hasMore: wide.has_more === true,
  };
}

/** The fork a root's metadata names, only when every field has its form. */
function forkMetadata(metadata: { event_type?: unknown; event_payload?: unknown } | undefined) {
  if (metadata?.event_type !== FORK_TYPE) return undefined;
  const payload = metadata.event_payload as
    { forkId?: unknown; requester?: unknown; authorBotId?: unknown } | undefined;
  const authorBotId = payload?.authorBotId ?? null;
  if (
    typeof payload?.forkId !== 'string' ||
    !FORK_ID.test(payload.forkId) ||
    typeof payload.requester !== 'string' ||
    (authorBotId !== null &&
      (typeof authorBotId !== 'string' || !/^B[A-Z0-9]+$/.test(authorBotId))) ||
    !isRequesterId(payload.requester, authorBotId)
  )
    return undefined;
  return { forkId: payload.forkId, requester: payload.requester, authorBotId };
}

function pageMessage(message: Record<string, unknown>): ReplyPage['messages'][number] {
  const metadata = message.metadata as
    | {
        event_type?: unknown;
        event_payload?: { runId?: unknown; mergeRequest?: unknown; forkId?: unknown };
      }
    | undefined;
  const fork = forkMetadata(metadata);
  return {
    ts: String(message.ts ?? ''),
    user: typeof message.user === 'string' ? message.user : undefined,
    bot_id: typeof message.bot_id === 'string' ? message.bot_id : undefined,
    subtype: typeof message.subtype === 'string' ? message.subtype : undefined,
    text: typeof message.text === 'string' ? message.text : undefined,
    attachments: Array.isArray(message.attachments) ? message.attachments : undefined,
    files: Array.isArray(message.files) ? message.files : undefined,
    blocks: Array.isArray(message.blocks) ? message.blocks : undefined,
    username: typeof message.username === 'string' ? message.username : undefined,
    botProfileName: botProfileName(message.bot_profile),
    edited: isEdited(message.edited),
    delivery: parseDeliveryMetadata(message.metadata) ?? undefined,
    commandReceiptId: commandReceiptId(message.metadata),
    statusRunId:
      metadata?.event_type === RUN_STATUS_TYPE && typeof metadata.event_payload?.runId === 'string'
        ? metadata.event_payload.runId
        : undefined,
    mergeRequest:
      metadata?.event_type === MR_STATUS_TYPE &&
      typeof metadata.event_payload?.mergeRequest === 'string'
        ? metadata.event_payload.mergeRequest
        : undefined,
    ...(fork ? { fork } : {}),
    ...(metadata?.event_type === FORK_LINK_TYPE &&
    typeof metadata.event_payload?.forkId === 'string' &&
    FORK_ID.test(metadata.event_payload.forkId)
      ? { forkLinkId: metadata.event_payload.forkId }
      : {}),
    thread_ts: typeof message.thread_ts === 'string' ? message.thread_ts : undefined,
    reply_count: typeof message.reply_count === 'number' ? message.reply_count : undefined,
  };
}

export async function fetchHistoryPage(
  deps: SlackDeps,
  args: { channel: string; oldest: string; latest?: string; limit: number; cursor?: string },
): Promise<ReplyPage & { hasMore: boolean }> {
  try {
    return page(
      await deps.webClient.conversations.history({
        channel: args.channel,
        oldest: args.oldest,
        ...(args.latest ? { latest: args.latest, inclusive: true } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
        limit: args.limit,
        include_all_metadata: true,
      }),
    );
  } catch (err) {
    throw asSlackPostError(err);
  }
}

function botProfileName(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const name = (value as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function isEdited(value: unknown): { user: string; ts: string } | undefined {
  if (typeof value === 'object' && value !== null) {
    const candidate = value as { user?: unknown; ts?: unknown };
    if (typeof candidate.user === 'string' && typeof candidate.ts === 'string') {
      return { user: candidate.user, ts: candidate.ts };
    }
  }
  return undefined;
}

export function asSlackPostError(err: unknown): SlackPostError {
  if (err instanceof SlackPostError) {
    return err;
  }
  const rate = rateLimitedFailure(err);
  if (rate !== null) {
    return new SlackPostError(rate);
  }
  if (isAmbiguousNetworkError(err)) {
    return new SlackPostError({
      kind: 'ambiguous',
      summary: `network outcome unknown: ${safeErrorSummary(err)}`,
    });
  }
  return new SlackPostError({ kind: 'definite', summary: describePostError(err) });
}

function rateLimitedFailure(err: unknown): SlackFailure | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const code = (err as { code?: unknown }).code;
  const retryAfter = (err as { retryAfter?: unknown }).retryAfter;
  if (code === ErrorCode.RateLimitedError) {
    const seconds = typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter : 30;
    return {
      kind: 'rate_limited',
      retryAfterMs: Math.max(1, seconds) * 1000,
      summary: 'rate limited by Slack; retry scheduled',
    };
  }
  return null;
}

/**
 * A network-level failure (no HTTP response at all, a non-200 HTTP response,
 * or a timeout) leaves the outcome unknown: Slack may have accepted the post.
 * Slack API errors that carry an error code are definite rejections.
 */
function isAmbiguousNetworkError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  const dataError = (err as { data?: { error?: unknown } }).data?.error;
  if (typeof dataError === 'string') {
    return false;
  }
  if (code === ErrorCode.RequestError || code === ErrorCode.HTTPError) {
    return true;
  }
  return (
    code === undefined &&
    err instanceof Error &&
    (err.name === 'AbortError' ||
      err.name === 'TimeoutError' ||
      /network|socket|ECONN|ETIMEDOUT|EAI_AGAIN|ECONNRESET/i.test(err.message))
  );
}

function commandReceiptId(metadata: unknown): string | undefined {
  const m = metadata as
    { event_type?: unknown; event_payload?: { receiptId?: unknown } } | undefined;
  return m?.event_type === COMMAND_RECEIPT_TYPE && typeof m.event_payload?.receiptId === 'string'
    ? m.event_payload.receiptId
    : undefined;
}
