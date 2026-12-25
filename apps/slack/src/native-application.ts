import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { InstallationRegistry, sameInstallation, type Installation } from './installations.js';
import { safeErrorSummary } from './slackerrors.js';
import { createStageLogger } from './logger.js';
import { configureOutbound } from '../../agent/src/infrastructure/outbound-routing.js';
import { createOutboundDispatcher, createServiceDispatcher } from './outbound.js';
import { createSocketModeReceiver, type EnvelopeArgs } from './receiver.js';
import { decideMention, requesterOf, type MentionEvent } from './intake.js';
import { matchesTrustedBotSender } from '../../agent/src/domain/authorization/trusted-bot-sender.js';
import {
  createNativeAgentAdapter,
  nativeAgentSender,
  nativeNewThread,
  nativeThreadReply,
  NativeAgentRefusal,
  QUESTION_EXPIRED,
  CARD_CHANGED,
} from './native-agents.js';
import { nativeInputHandler } from './native-inputs.js';
import { sendAnswerFile } from './long-answer.js';
import { createRunStatuses, RUN_STATUS_CHARS } from './run-status.js';
import { parseRunChecklist } from '../../agent/src/contracts/run-status.js';
import { MR_STATUS_CHARS, showMergeRequestStatus } from './mr-status.js';
import { SLACK_MARKDOWN_CHARS } from '../../agent/src/domain/delivery/long-answer.js';
import { assertJoinedWorkspaceChannel, BotNotMember, botInChannel } from './file-upload.js';
import {
  checkDestination,
  checkFullMember,
  checkListedDestination,
  checkSource,
  CROSS_POST_FOUND,
  CROSS_POST_OFFERED,
  CROSS_POST_TARGETS,
  CROSS_POST_UNLISTED,
  CrossPostRefused,
  channelsNotNamed,
  frozenPayloadValid,
  memberChannels,
  prepareCrossPost,
  sendCrossPost,
  type CrossPostRefusal,
  type MemberChannel,
} from './cross-post.js';
import {
  channelsModal,
  readTicks,
  windowError,
  windowSubmission,
  type ChannelWindow,
} from './cross-post-window.js';
import { isChannelMember } from './membership.js';
import {
  cleanNote,
  FEEDBACK_NOTE_MAX,
  isFeedbackReason,
} from '../../agent/src/contracts/answer-feedback.js';
import { postWebhookMessage } from './webhook-post.js';
import {
  confirmForkRoot,
  deleteForkRoot,
  findForkLink,
  findForkRoot,
  postForkLink,
  postForkRoot,
} from './fork.js';
import { createEventMemory } from './event-memory.js';
import {
  readChannelThreads,
  readLinkedMessage,
  readThreadContext,
  threadMissing,
  withNames,
} from './message-reads.js';
import {
  fetchRepliesPage,
  type ReplyPage,
  postEphemeral,
  addReaction,
  markQuestionAnswered,
  updateQuestion,
  shownChannels,
  CHANGE_CHANNELS_ACTION,
  questionButton,
  QUESTION_ACTION,
  FEEDBACK_ACTION,
  CREATE_CHANGE_ACTION,
  RESUME_STOP_ACTION,
  FEEDBACK_VOTES,
  type FeedbackVote,
  FEEDBACK_REASON_CALLBACK,
  feedbackReasonModal,
  openView,
  postReanswerOffer,
  REANSWER_ACTION,
  type SlackDeps,
} from './slackclient.js';
import {
  buildTaskKey,
  parseTaskKey,
  SLACK_TS_PATTERN,
  type TaskIdentity,
} from '../../agent/src/contracts/task-key.js';
import { ChannelCommandHandler, CommandClient } from './channel-commands.js';
import {
  classifyChannelCommand,
  isThreadCommand,
  type ThreadCommand,
} from '../../agent/src/contracts/channel-commands.js';
import {
  addressedElsewhere,
  createModelNewThreadDecider,
  createModelReplyDecider,
  createNewThreadDecider,
  createReplyDecider,
  type ThreadMessage,
} from './reply-decider.js';
import {
  botUserMention,
  flattenMessageContent,
  withoutAttribution,
} from '../../agent/src/contracts/slack-message-content.js';
import { MAX_RESUME_ANSWER_CHARS } from '../../agent/src/contracts/protocol.js';
import {
  isMessageAuthor,
  sourceAuthor,
  type MessageAuthor,
} from '../../agent/src/contracts/message-author.js';
import { SLACK_READ_TS, type SlackChannelTopic } from '../../agent/src/contracts/slack-messages.js';
import {
  ANSWERED_ELSEWHERE,
  INPUT_RECORD_UNCONFIRMED,
} from '../../agent/src/contracts/refusals.js';

const UNAVAILABLE_NOTICES: Record<string, string> = {
  native_capacity: 'I’m handling too many requests right now. Try again in a few minutes.',
  native_agent_fenced: 'I’m being updated. Try again in a few minutes.',
  native_agent_closing: 'I’m restarting. Try again in a minute.',
};

/**
 * A used-up monthly budget refuses new work. The thread learns why, in public,
 * whenever the bot was mentioned or would have answered.
 */
const BUDGET_REFUSALS: Record<string, string> = {
  channel_budget_exhausted:
    'This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.',
  workspace_budget_exhausted:
    'This workspace has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.',
};
function budgetRefusal(error: unknown) {
  return (error instanceof NativeAgentRefusal || error instanceof NativeTransportRefusal) &&
    Object.hasOwn(BUDGET_REFUSALS, error.code)
    ? BUDGET_REFUSALS[error.code]
    : undefined;
}

const INPUT_RECORD_NOTICE =
  'I can’t continue in this thread, because it has files from before 10 December. Ask again in a new thread and link this one.';
const RESULT_WITHHELD_NOTICE =
  'I can’t show the result here, because access to this thread or its files changed. Ask again in a new thread.';
function inputRecordRefusal(error: unknown) {
  return (
    (error instanceof NativeAgentRefusal || error instanceof NativeTransportRefusal) &&
    error.code === INPUT_RECORD_UNCONFIRMED
  );
}

/** Why a button's request can't start in its thread or channel. */
const START_REFUSALS: Record<string, string> = {
  [INPUT_RECORD_UNCONFIRMED]: INPUT_RECORD_NOTICE,
  origin_revoked: 'You can’t start requests in this channel.',
  authorization_revoked: 'You can’t start requests in this channel.',
};

/** Why a Create MR click started nothing. */
const CREATE_CHANGE_REFUSALS: Record<string, string> = {
  change_offer_unavailable: 'This answer no longer offers a merge request.',
  change_unavailable: 'I can’t create merge requests in this channel at the moment.',
  change_already_started:
    'This thread already has a confirmed plan or a merge request. Mention me here with the change you want.',
  change_stop_outstanding:
    'An earlier request in this thread stopped without an answer. Press Try again or reply `cancel` first, then press Create MR again.',
  thread_requires_explicit_control:
    'A question or plan in this thread still waits for an answer. Answer or cancel it first, then press Create MR again.',
  task_busy: 'I’m still working in this thread. Press Create MR again when that is done.',
  ...START_REFUSALS,
  ...BUDGET_REFUSALS,
};
const CREATE_CHANGE_FAILED =
  'The merge request could not be started. Try the button again later, or mention me here and ask for it.';
const CREATE_CHANGE_USED =
  'Create MR was already pressed for this answer. See the thread for its plan or result, or mention me here to ask again.';

const REANSWER_REFUSALS: Record<string, string> = {
  reanswer_superseded: 'The thread moved on since this answer. Mention me here to ask again.',
  reanswer_unavailable:
    'This answer can’t be answered again any more. Mention me here to ask again.',
  retry_source_unavailable:
    'The original message was edited or deleted, so I can’t answer it again. Mention me here with the request.',
  ...START_REFUSALS,
  task_busy: 'I’m still working in this thread. Press the button again when that is done.',
  ...BUDGET_REFUSALS,
};
const REANSWER_FAILED =
  'The answer could not be started again. Try the button later, or mention me here and ask again.';
const REANSWER_USED = 'This answer was already answered again. See the thread for it.';

function reanswerValue(value: string | undefined) {
  try {
    const v = JSON.parse(value ?? '') as { r?: unknown; t?: unknown; k?: unknown; n?: unknown };
    return typeof v.r === 'string' &&
      RUN_ID.test(v.r) &&
      typeof v.t === 'string' &&
      SLACK_TS_PATTERN.test(v.t) &&
      isFeedbackReason(v.k) &&
      typeof v.n === 'string' &&
      v.n.length <= FEEDBACK_NOTE_MAX
      ? { runId: v.r, rootTs: v.t, reason: v.k, note: v.n }
      : undefined;
  } catch {
    return undefined;
  }
}

function questionExpired(error: unknown) {
  return error instanceof NativeAgentRefusal && error.code === QUESTION_EXPIRED;
}

function refusalNotice(error: unknown) {
  const budget = budgetRefusal(error);
  if (budget) return budget;
  if (inputRecordRefusal(error)) return INPUT_RECORD_NOTICE;
  if (error instanceof NativeTransportRefusal && error.code === 'cancel_requester_required')
    return 'Only the person who asked can cancel this.';
  if (error instanceof NativeTransportRefusal && error.code === 'stop_requester_required')
    return 'Only the person who asked can try this again.';
  if (error instanceof NativeTransportRefusal && error.code === 'no_outstanding_stop')
    return 'There’s nothing here to try again.';
  if (
    (error instanceof NativeAgentRefusal || error instanceof NativeTransportRefusal) &&
    error.code === 'retry_requires_original_files'
  )
    return 'The original request had files that a retry cannot carry over. Mention me in a new thread with the request and its files.';
  if (
    (error instanceof NativeAgentRefusal || error instanceof NativeTransportRefusal) &&
    error.code === 'retry_source_unavailable'
  )
    return 'I couldn’t recover the original request to retry it. Mention me in a new thread with the full request to start over.';
  return error instanceof NativeAgentRefusal ? UNAVAILABLE_NOTICES[error.code] : undefined;
}

/** `!mute`, `!unmute` and `!restart`; `!fork` has its own branch. */
type StateCommand = Exclude<ThreadCommand['kind'], 'fork'>;

/** Where a thread command (`!mute`, `!unmute`, `!restart`) works, said at a channel's top level. */
function threadCommandHint(command: StateCommand, botUserId: string) {
  const bot = `<@${botUserId}>`;
  return {
    mute: `Muting works per thread: send \`${bot} !mute\` inside the thread you mean. To stop unprompted replies in every thread, turn off Automatic thread replies in \`!config\`.`,
    unmute: `Unmuting works per thread: send \`${bot} !unmute\` inside the muted thread.`,
    restart: `Restarting works per thread: send \`${bot} !restart\` inside the thread you mean.`,
  }[command];
}
type ThreadCommandOutcome =
  | 'top_level'
  | 'no_task'
  | 'muted'
  | 'already_muted'
  | 'unmuted'
  | 'not_muted'
  | 'restarted'
  | 'busy'
  | 'duplicate';
/** The thread's public confirmation of a real state change, or the sender's private notice. */
export function threadCommandReply(
  command: StateCommand,
  outcome: ThreadCommandOutcome,
  userId: string,
  botUserId: string,
): { public: string } | { private: string } | null {
  switch (outcome) {
    case 'top_level':
      return { private: threadCommandHint(command, botUserId) };
    case 'no_task':
      return { private: 'I’m not active in this thread.' };
    case 'muted':
      return {
        public: `:mute: Muted in this thread by <@${userId}>. I reply again when someone mentions me here with a new request or sends \`!unmute\`. Scheduled follow-ups here are skipped while muted; \`stop\` cancels them.`,
      };
    case 'unmuted':
      return {
        public: `:loud_sound: Unmuted in this thread by <@${userId}>. Unprompted replies and scheduled follow-ups here can run again.`,
      };
    case 'already_muted':
      return { private: 'Already muted.' };
    case 'not_muted':
      return { private: 'Not muted.' };
    case 'restarted':
      return {
        public: `:arrows_counterclockwise: Restarted by <@${userId}>. My next reply starts a fresh conversation and rereads this thread.`,
      };
    case 'busy':
      return {
        private:
          'I’m still working or waiting for an answer in this thread. Wait for the answer, or answer the question, then send `!restart`.',
      };
    case 'duplicate':
      return null;
  }
}

/** `!fork`'s private hints, said only to the sender after the channel checks. */
type ForkHint = 'top_level' | 'no_task' | 'files' | 'no_prompt' | 'other_channel';
function forkHint(hint: ForkHint, botUserId: string) {
  return {
    top_level: '`!fork` works inside a thread: send it in the thread you want to continue from.',
    no_task: 'I’m not active in this thread; mention me in a new message instead.',
    files:
      '`!fork` can’t carry files. Send it without attachments and share the files in the new thread.',
    no_prompt: `Add what the new thread is about: \`<@${botUserId}> !fork <prompt>\`.`,
    other_channel:
      'Forking to another channel is not supported yet; send `!fork <prompt>` to continue in a new thread here.',
  }[hint];
}
const FORK_IN_USE = 'The new thread is open; mention me there to continue.';
/** Refusals of a fork's admission that are final: its root is deleted. Any other failure is transient. */
const FORK_DEFINITE = new Set([
  'channel_budget_exhausted',
  'workspace_budget_exhausted',
  'authorization_revoked',
  'origin_revoked',
  'invalid_channel',
  'model_unavailable',
  'new_threads_disabled',
]);
/**
 * `record`'s final refusals of a new `!fork`: nothing was stored, so the
 * sender's note ends it. Any other refusal (a stored row of another
 * identity, an unknown code) is transient.
 */
const FORK_RECORD_REFUSALS = new Set([
  'channel_budget_exhausted',
  'workspace_budget_exhausted',
  'authorization_revoked',
  'origin_revoked',
  'fork_command_invalid',
]);
/** The sender's private note for a refused fork: the refusal's usual wording. */
function forkRefusal(code: string, botUserId: string) {
  return (
    BUDGET_REFUSALS[code] ??
    (code === 'origin_revoked' || code === 'authorization_revoked'
      ? 'You can’t start requests in this channel.'
      : code === 'fork_command_invalid'
        ? `I can’t use that \`!fork\`. Send \`<@${botUserId}> !fork <prompt>\` with a shorter prompt.`
        : 'I can’t take this request right now.')
  );
}
/** A fork's stored state, as `record` returns it (never its prompt). */
type ForkState = {
  forkId: string;
  existing: boolean;
  rootTs: string | null;
  runId: string | null;
  sourceReplyTs: string | null;
  failed: string | null;
  cleared: boolean;
  /** For a stored fork with neither run nor failure: may its sender still start here? */
  authorization?: 'allowed' | 'origin_revoked' | 'authorization_revoked' | 'unavailable';
};
type ForkHandle = { runId: string; owner: string; duplicate?: boolean };
type ForkSettled = { settled: string; rootTs: string | null; cleared: boolean };

const STEP_MEMBERSHIP_MS = 60_000;
const STEP_MEMBERSHIP_ENTRIES = 10_000;
const STEP_AUTHORITY_MS = 10_000;
/** How long, and for how many events, a handled Slack event_id is remembered after it succeeded. */
const EVENT_MEMORY_MS = 15 * 60_000;
const EVENT_MEMORY_LIMIT = 10_000;
const REQUEST_CONTROL = /^(continue(?:\s|$)|cancel$|status$)/i;

function watchControl(
  text: string,
  botUserId: string,
): { close?: 'one' | 'all'; project?: string; accept?: string } | undefined {
  const mention = botUserMention(botUserId);
  const command = withoutAttribution(text)
    .replace(new RegExp(`^${mention.source}\\s*`), '')
    .trim();
  const accept = /^accept(?:\s+(!\d+\s+[\w-]+\s+[\w-]+))?$/i.exec(command);
  if (accept) return { accept: accept[1] ?? '' };
  if (/^stop$/i.test(command)) return {};
  if (/^close the MRs$/i.test(command)) return { close: 'all' };
  if (/^close it$/i.test(command)) return { close: 'one' };
  const single = /^close the MR(?: for ([a-z0-9_][a-z0-9_./-]{0,254}))?$/i.exec(command);
  return single ? { close: 'one', ...(single[1] ? { project: single[1] } : {}) } : undefined;
}

function verdictDetail(
  verdict: { reason: string; failure?: string; probability?: number },
  event: { channel: string; ts?: string; thread_ts?: string },
) {
  return `reason=${verdict.reason}${verdict.failure ? ` failure=${verdict.failure}` : ''}${verdict.probability === undefined ? '' : ` p=${verdict.probability.toFixed(3)}`} channel=${event.channel} message_ts=${event.ts} thread_ts=${event.thread_ts ?? event.ts}`;
}

/** A reply as controls and ordinary questions read it: display text, attribution removed. */
function controlText(request: { text: string; canonicalText: string }) {
  return withoutAttribution(
    request.text ? flattenMessageContent({ text: request.text }) : request.canonicalText,
  );
}

/**
 * A reply to a pending plan as the agent's confirmation rule reads it: Slack's
 * `event.text` exactly as delivered (raw `<@U…>` mentions, `&lt;`, `&gt;` and
 * `&amp;` still escaped, every line, nothing trimmed or cut). That field is
 * authoritative. Blocks and attachments are renderings an API sender can make
 * say something else, and display flattening decodes entities (a typed `<@U…>`
 * would become a mention), falls back to the blocks, and caps at 16 KiB with
 * `[truncated]` on a new line, which can cut a condition off the first line. So
 * the reply goes whole or not at all: undefined for a message without text or
 * longer than the resume accepts.
 */
function planReply(request: { text: string }): string | undefined {
  const { text } = request;
  return text.trim() && text.length <= MAX_RESUME_ANSWER_CHARS ? text : undefined;
}

const PLAN_REPLY_REFUSED = `Your reply did not reach the plan: a reply to it must be text of at most ${MAX_RESUME_ANSWER_CHARS.toLocaleString('en-US')} characters. To start, press Confirm plan or reply \`Confirm plan\`; to change the plan, reply with what to change.`;

/** A reply to a pending plan that {@link planReply} cannot forward whole. */
class PlanReplyRefusal extends Error {
  constructor() {
    super('plan reply not forwardable');
  }
}

const RUN_ID = /^[a-f0-9-]{36}$/;
const OLD_QUESTION =
  'These buttons no longer work. If a question is still open, answer it in this thread, or ask again.';

const QUESTION_OWNER = 'Only the person who asked can answer this question.';
const WINDOW_NOT_OPENED = 'I couldn’t open the window in time. Press Change channels again.';
const CARD_OUTDATED =
  'The card showed other channels than the saved ones, so nothing was posted. Check the channels on the card and press Post again.';
const CARD_NOT_UPDATED =
  'The channels are saved, but I couldn’t update the card. Check the channels it shows before you press Post.';
const CARD_STILL_OUTDATED =
  'The card shows other channels than the saved ones, so nothing was posted, and I couldn’t update it. Press Change channels, check the list and save it again.';
/** Slack waits 3 s for the answer to a submitted window. */
const WINDOW_ACK_MS = 2_400;
const WINDOW_ERRORS = {
  nothing_ticked: 'Select at least one channel.',
  unreadable:
    'I couldn’t read the whole selection, so nothing was saved. Close this window and open it again.',
  closed: 'This card is closed, so nothing was saved.',
  busy: 'I’m busy right now. Save again in a moment.',
  owner: 'Only the person who asked can change the channels.',
};

/** A cross-post card for several channels as the agent has it saved. */
type CardView = {
  text: string;
  options: string[];
  buttons: { digest: string; change: boolean };
  channels: Array<{ id: string; selected: boolean }>;
};

type AcceptedRequest = Extract<ReturnType<typeof decideMention>, { kind: 'accept' }>['request'];

type ThreadState = {
  stoppedRunId?: string;
  runId: string;
  owner: string;
  autoReplies: boolean;
  /** `!mute`: no unprompted reply in this thread. */
  muted?: boolean;
  requester: boolean;
  requesterId: string;
  question?: string;
  /** The pending question's tool, when it names one: a plan or an approval card. */
  questionTool?: 'propose_plan' | 'slack_cross_post' | 'mcp_call' | 'confirm_review';
  /** The message is a comment digest command (`CODING_MR_DIGESTS=on`). */
  digestCommand?: boolean;
};

/**
 * Slack verified that a mention run's requester has no authority in the
 * thread any more: they left its channel, or the request is deleted (a
 * tombstone, or absent from the whole thread). Only a mention run's check
 * (`CODING_MR_MENTIONS=on`) tells it apart; every other run's check keeps
 * the plain failure.
 */
class AuthorityDenied extends Error {
  constructor() {
    super('requester authority revoked');
  }
}

class NativeTransportRefusal extends Error {
  constructor(
    readonly code: string,
    /** A presentation the agent refused before it claimed or sent anything. */
    readonly unsent = false,
  ) {
    super('native request refused');
  }
}

export function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value || /^(<|placeholder|change-?me)/i.test(value)) throw new Error(`${name} required`);
  return value;
}
export function socketModeEnabled(env: NodeJS.ProcessEnv) {
  const mode = env.SLACK_SOCKET_MODE?.trim() || 'on';
  if (mode === 'on') return Boolean(required(env, 'SLACK_APP_TOKEN'));
  if (mode === 'off' && !env.SLACK_APP_TOKEN?.trim()) return false;
  throw new Error('SLACK_SOCKET_MODE must be on, or off without SLACK_APP_TOKEN');
}
export function privateUrl(value: string) {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('invalid private service URL');
  return url.origin;
}

export async function startNativeAdapter(env: NodeJS.ProcessEnv, shutdown?: AbortSignal) {
  const socketMode = socketModeEnabled(env);
  const token = required(env, 'SERVICE_TOKEN');
  const baseUrl = privateUrl(required(env, 'NATIVE_APPLICATION_URL'));
  const log = createStageLogger('native-adapter');
  const decideReply = createReplyDecider(env);
  const decideNewThread = createNewThreadDecider(env);
  configureOutbound(env.EGRESS_PROXY_URL);
  const dispatcher = createOutboundDispatcher(env.EGRESS_PROXY_URL);
  const serviceDispatcher = createServiceDispatcher();
  const installations = new InstallationRegistry({
    adminUrl: privateUrl(required(env, 'ADMIN_URL')),
    adminToken: required(env, 'ADMIN_INTERNAL_TOKEN'),
    adapterToken: required(env, 'ADMIN_ADAPTER_TOKEN'),
    pollIntervalMs: 2000,
    slackApiUrl: env.SLACK_API_URL,
    boundedReadRetries: true,
    dispatcher,
    log,
  });
  const admin = new CommandClient(
    privateUrl(required(env, 'ADMIN_URL')),
    required(env, 'ADMIN_INTERNAL_TOKEN'),
    required(env, 'ADMIN_ADAPTER_TOKEN'),
  );
  const commands = new ChannelCommandHandler(admin, installations, (message) => log.warn(message));
  const pending = new Set<Promise<unknown>>();
  /** The running presentations; `notify` is the person to tell when one shows nothing. */
  const presentations = new Map<string, { work: Promise<unknown>; notify?: string }>();
  const answering = new Set<string>();
  const cards = new Map<string, Promise<unknown>>();
  /**
   * One save or answer per card at a time, with the card's update: a late
   * update never brings back the buttons of an answered card.
   */
  async function onCard<T>(
    card: { runId: string; toolCallId: string },
    task: () => Promise<T>,
  ): Promise<T> {
    const key = `${card.runId}:${card.toolCallId}`;
    const turn = (cards.get(key) ?? Promise.resolve()).then(task);
    const settled = turn.catch(() => undefined);
    cards.set(key, settled);
    try {
      return await turn;
    } finally {
      if (cards.get(key) === settled) cards.delete(key);
    }
  }
  const statuses = createRunStatuses();
  const startedAt = Date.now() / 1000;
  let stopping = false;
  let connected = false;
  let receiver: ReturnType<typeof createSocketModeReceiver> | undefined;
  let closing: Promise<void> | undefined;
  function track<T>(work: Promise<T>) {
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  }
  // Joins a redelivered event's handling, or acknowledges one handled (see `createEventMemory`).
  const once = createEventMemory({
    ms: EVENT_MEMORY_MS,
    limit: EVENT_MEMORY_LIMIT,
    joined: (kind, eventId) => log.info(`${kind} redelivery joined event_id=${eventId}`),
  });
  const transport = async (path: string, body?: unknown) => {
    const response = await fetch(`${baseUrl}${path}`, {
      dispatcher: serviceDispatcher,
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(path === '/agents/present' ? 3_900_000 : 180000),
    });
    if (!response.ok) {
      if (response.status === 409) {
        const refusal = (await response.json()) as { error?: string; unsent?: unknown };
        if (typeof refusal.error === 'string')
          throw new NativeTransportRefusal(refusal.error, refusal.unsent === true);
      }
      throw new Error(`native transport refused (${response.status})`);
    }
    return response.json();
  };
  const askModel = (thread: string, newIn?: { teamId: string; channelId: string }) =>
    transport('/agents/decide-reply', { thread, newIn });
  const decideReplyByModel = createModelReplyDecider(env, askModel);
  const decideNewThreadByModel = createModelNewThreadDecider(env, askModel);
  const decidesReplies = Boolean(decideReply || decideReplyByModel);
  function resolve(identity: TaskIdentity) {
    buildTaskKey(identity);
    const installation = installations.get(identity.teamId);
    if (
      !installations.synced ||
      !installation ||
      installation.identity.installationId !== identity.installationId
    )
      throw new Error('current installation unavailable');
    return installation;
  }
  async function channelAuthority(body: Record<string, unknown>) {
    const { installationId, teamId, channelId, userId } = body;
    if (
      typeof userId !== 'string' ||
      !/^[UW][A-Z0-9]+$/.test(userId) ||
      typeof channelId !== 'string'
    )
      throw new Error('channel member refused');
    const current = () => {
      const installation = typeof teamId === 'string' ? installations.get(teamId) : undefined;
      if (
        !installations.synced ||
        !installation ||
        installation.identity.installationId !== installationId
      )
        throw new Error('current installation unavailable');
      return installation;
    };
    const installation = current();
    // A webhook or schedule posts only where the bot still is a member: after
    // it was removed (or the channel archived) the run is refused for good.
    const channel = await assertJoinedWorkspaceChannel(installation.slack, channelId).catch(
      (error: unknown) => {
        throw error instanceof BotNotMember ? new AuthorityDenied() : error;
      },
    );
    if (channel.is_archived) throw new AuthorityDenied();
    if (!(await isChannelMember(installation, channelId, userId))) throw new AuthorityDenied();
    if (!sameInstallation(current(), installation)) throw new Error('installation replaced');
    return { installation, channelId, userId, current };
  }
  /** The channel's topic, once its reader's authority is confirmed. */
  async function channelTopic(
    installation: Installation,
    channelId: string,
    current: () => Installation,
  ): Promise<SlackChannelTopic> {
    const topic = await installation.slack.channelTopic?.(channelId);
    if (!sameInstallation(current(), installation)) throw new Error('installation replaced');
    return topic ?? { status: 'unavailable' };
  }
  type CrossPostIdentity = TaskIdentity & {
    userId: string;
    messageTs: string;
    authorBotId: null;
  };
  /** A cross-post's request: a person's own message in the source thread. */
  function crossPostIdentity(value: unknown): CrossPostIdentity {
    const identity = value as Partial<CrossPostIdentity> | null;
    if (
      typeof identity?.userId !== 'string' ||
      !/^[UW][A-Z0-9]+$/.test(identity.userId) ||
      typeof identity.messageTs !== 'string' ||
      !SLACK_TS_PATTERN.test(identity.messageTs) ||
      (identity.authorBotId ?? null) !== null
    )
      throw new CrossPostRefused('requester_not_allowed');
    buildTaskKey(identity as TaskIdentity);
    return { ...(identity as CrossPostIdentity), authorBotId: null };
  }
  /**
   * Every check a cross-post repeats before it offers destinations, before
   * its card and before its post: the workspace's cross-posting switch (for
   * this enabled channel), the requester's own request in a thread of the
   * source channel, the source (public, workspace-local, the bot in it), the
   * requester as a full workspace member and, through `destination`, each
   * destination. Any failure is a refusal: nothing has been posted yet.
   */
  async function crossPostChecks(identity: CrossPostIdentity) {
    if (!installations.crossPosts(identity.teamId, identity.channelId))
      throw new CrossPostRefused('cross_post_disabled');
    let installation: Installation;
    try {
      ({ installation } = await authority(identity));
    } catch (error) {
      // Slack's roster no longer lists the requester in the source channel.
      throw new CrossPostRefused(
        error instanceof Error && error.message === 'requester membership revoked'
          ? 'requester_not_allowed'
          : 'source_unavailable',
      );
    }
    await checkSource(installation.slack, identity.channelId);
    await checkFullMember(installation.slack, identity.teamId, identity.userId);
    return {
      installation,
      destination: (target: string) =>
        checkDestination(installation.slack, identity.channelId, target),
    };
  }
  const refusal = (error: unknown, fallback?: CrossPostRefusal) => {
    if (error instanceof CrossPostRefused) {
      if (error.reason)
        log.warn(`native cross-post refused code=${error.code} reason=${error.reason}`);
      return error.code;
    }
    if (fallback) {
      log.warn(`native cross-post check failed reason=${safeErrorSummary(error)}`);
      return fallback;
    }
    throw error;
  };
  /**
   * The first found channels a cross-post may go to, with their current names:
   * the shared checks once, then each destination's own. A channel that fails
   * its check is left out without naming it.
   */
  async function crossPostDestinations(body: Record<string, unknown>) {
    const { channels } = body;
    if (
      !Array.isArray(channels) ||
      channels.length > CROSS_POST_FOUND ||
      !channels.every((id): id is string => typeof id === 'string')
    )
      throw new Error('cross-post request refused');
    try {
      const identity = crossPostIdentity(body.identity);
      const { installation, destination } = await crossPostChecks(identity);
      const allowed: Array<{ id: string; name: string }> = [];
      for (const id of new Set(channels)) {
        if (allowed.length === CROSS_POST_OFFERED) break;
        try {
          const name = await destination(id);
          if (name) allowed.push({ id, name });
        } catch (error) {
          if (!(error instanceof CrossPostRefused)) throw error;
        }
      }
      if (!sameInstallation(resolve(identity), installation))
        throw new Error('installation replaced');
      return { outcome: 'checked' as const, channels: allowed };
    } catch (error) {
      return { outcome: 'refused' as const, code: refusal(error, 'temporarily_unavailable') };
    }
  }
  /**
   * The bot's own public channels a cross-post may go to, for the model to
   * choose from: after the shared checks, complete or refused. The source, the
   * general channel and shared channels are left out.
   */
  async function crossPostChannels(body: Record<string, unknown>) {
    try {
      const identity = crossPostIdentity(body.identity);
      const { installation } = await crossPostChecks(identity);
      const listing = await memberChannels(installation.slack);
      if (!sameInstallation(resolve(identity), installation))
        throw new Error('installation replaced');
      if (!installations.crossPosts(identity.teamId, identity.channelId))
        throw new CrossPostRefused('cross_post_disabled');
      return {
        outcome: 'listed' as const,
        channels: [...listing.values()]
          .filter(({ id, shared, general }) => id !== identity.channelId && !shared && !general)
          .map(({ id, name, topic, purpose }) => ({ id, name, topic, purpose })),
      };
    } catch (error) {
      return { outcome: 'refused' as const, code: refusal(error, 'temporarily_unavailable') };
    }
  }
  /**
   * One round of shared checks and one read of the thread for all targets,
   * then each destination's own check. A failed shared check, or a target the
   * thread does not name, refuses the whole request; a destination that is not
   * allowed is refused with its own code beside the allowed ones. `described`
   * targets must be in the fresh channel list instead of the thread, and one
   * that is not allowed refuses the whole request. More than
   * `CROSS_POST_UNLISTED` named targets use the list too, for their checks.
   */
  async function crossPostPrepare(body: Record<string, unknown>) {
    const { targets, text } = body;
    const described = body.described === true;
    if (
      !Array.isArray(targets) ||
      !targets.length ||
      targets.length > CROSS_POST_TARGETS ||
      !targets.every((id): id is string => typeof id === 'string') ||
      new Set(targets).size !== targets.length ||
      typeof text !== 'string' ||
      text.length > 20000
    )
      throw new Error('cross-post request refused');
    try {
      const identity = crossPostIdentity(body.identity);
      const { installation, destination } = await crossPostChecks(identity);
      // Only channels the thread names, or for a described set those in the fresh list.
      const missing = described
        ? []
        : await channelsNotNamed(installation.slack, identity.channelId, identity.rootTs, targets);
      if (missing.length)
        return {
          outcome: 'refused' as const,
          code: 'channel_not_in_thread' as const,
          refused: missing.map((channel) => ({
            channel,
            code: 'channel_not_in_thread' as const,
          })),
        };
      const listing =
        described || targets.length > CROSS_POST_UNLISTED
          ? await memberChannels(installation.slack)
          : undefined;
      const channels: string[] = [];
      const refused: Array<{ channel: string; code: CrossPostRefusal }> = [];
      for (const channel of targets)
        try {
          if (listing)
            await checkListedDestination(
              installation.slack,
              listing,
              identity.channelId,
              channel,
              described,
            );
          else await destination(channel);
          channels.push(channel);
        } catch (error) {
          if (!(error instanceof CrossPostRefused)) throw error;
          refused.push({ channel, code: error.code });
        }
      if (!channels.length || (described && refused.length))
        return { outcome: 'refused' as const, code: refused[0]!.code, refused };
      const prepared = await prepareCrossPost(installation.slack, {
        source: identity.channelId,
        rootTs: identity.rootTs,
        requester: identity.userId,
        text,
      });
      if (!sameInstallation(resolve(identity), installation))
        throw new Error('installation replaced');
      return { outcome: 'prepared' as const, ...prepared, channels, refused };
    } catch (error) {
      return { outcome: 'refused' as const, code: refusal(error) };
    }
  }
  /** The shared checks a send confirmed, for the next sends of the same request only. */
  const sendChecks = new Map<
    string,
    { until: number; installation: Installation; listing?: Map<string, MemberChannel> }
  >();
  /**
   * The checks of one send. The switch, the installation and the destination
   * are checked anew each time; the source, its message and the requester's
   * membership may come from an earlier send of the same request, for
   * `STEP_AUTHORITY_MS` from the start of that check. `fresh` reuses nothing.
   * `listed` checks the destination against the channel list, which is read
   * and reused together with the shared checks.
   */
  async function crossPostSendChecks(
    identity: CrossPostIdentity,
    target: string,
    fresh: boolean,
    listed?: { described: boolean },
  ) {
    const check = (slack: SlackDeps, listing?: Map<string, MemberChannel>) =>
      listed && listing
        ? checkListedDestination(slack, listing, identity.channelId, target, listed.described)
        : checkDestination(slack, identity.channelId, target);
    const key = JSON.stringify([
      identity.teamId,
      identity.installationId,
      identity.channelId,
      identity.rootTs,
      identity.messageTs,
      identity.userId,
    ]);
    const now = Date.now();
    for (const [k, entry] of sendChecks) if (entry.until <= now) sendChecks.delete(k);
    const confirmed = fresh ? undefined : sendChecks.get(key);
    if (
      confirmed &&
      (!listed || confirmed.listing) &&
      sameInstallation(resolve(identity), confirmed.installation)
    ) {
      if (!installations.crossPosts(identity.teamId, identity.channelId))
        throw new CrossPostRefused('cross_post_disabled');
      await check(confirmed.installation.slack, confirmed.listing);
      return confirmed.installation;
    }
    sendChecks.delete(key);
    const { installation } = await crossPostChecks(identity);
    const listing = listed && (await memberChannels(installation.slack));
    sendChecks.set(key, { until: now + STEP_AUTHORITY_MS, installation, listing });
    await check(installation.slack, listing);
    return installation;
  }
  /**
   * Posts one row of a card. `listed` (`/native-cross-post/send-listed`) is the
   * route for described sets and large named ones: an adapter that does not
   * know these checks does not know the route either, and posts nothing.
   */
  async function crossPostSend(body: Record<string, unknown>, listed = false) {
    const { target, operationId } = body;
    const payload = {
      body: body.body,
      footer: body.footer,
      permalink: body.permalink,
    };
    if (
      typeof target !== 'string' ||
      typeof operationId !== 'string' ||
      typeof payload.body !== 'string' ||
      typeof payload.footer !== 'string' ||
      typeof payload.permalink !== 'string' ||
      (listed && typeof body.described !== 'boolean')
    )
      throw new Error('cross-post request refused');
    let installation: Installation;
    try {
      const identity = crossPostIdentity(body.identity);
      installation = await crossPostSendChecks(
        identity,
        target,
        body.fresh === true,
        listed ? { described: body.described === true } : undefined,
      );
      // Exactly the frozen text of the card, its footer naming this requester.
      if (
        !frozenPayloadValid({
          source: identity.channelId,
          requester: identity.userId,
          body: payload.body,
          footer: payload.footer,
          permalink: payload.permalink,
        })
      )
        throw new CrossPostRefused('payload_changed');
      if (!sameInstallation(resolve(identity), installation))
        throw new Error('installation replaced');
      // Turned off while the checks ran: the switch has the last word.
      if (!installations.crossPosts(identity.teamId, identity.channelId))
        throw new CrossPostRefused('cross_post_disabled');
    } catch (error) {
      // Nothing was posted: a failed check is a definite refusal.
      return { outcome: 'refused' as const, code: refusal(error, 'temporarily_unavailable') };
    }
    return sendCrossPost(
      installation.slack,
      { target, body: payload.body, footer: payload.footer, operationId },
      { link: !(listed && body.link === false) },
    );
  }
  const stepMembers = new Map<string, number>();
  async function stepMember(
    installation: Installation,
    identity: TaskIdentity & { userId: string },
  ) {
    const key = `${identity.teamId}:${identity.installationId}:${identity.channelId}:${identity.userId}`;
    const now = Date.now();
    const confirmed = stepMembers.get(key) ?? 0;
    if (confirmed > now) return confirmed;
    stepMembers.delete(key);
    if (!(await isChannelMember(installation, identity.channelId, identity.userId))) return 0;
    if (stepMembers.size >= STEP_MEMBERSHIP_ENTRIES)
      for (const [k, until] of stepMembers) if (until <= now) stepMembers.delete(k);
    stepMembers.set(key, now + STEP_MEMBERSHIP_MS);
    return now + STEP_MEMBERSHIP_MS;
  }
  type AuthorityIdentity = TaskIdentity & {
    userId: string;
    messageTs?: string;
    authorBotId?: string | null;
    messageAuthor?: MessageAuthor;
  };
  /** Who must have written the source message: the requester, or the one a Create MR press names. */
  function expectedAuthor(identity: AuthorityIdentity) {
    if (identity.messageAuthor !== undefined && !isMessageAuthor(identity.messageAuthor))
      throw new Error('message author refused');
    return sourceAuthor(identity);
  }
  /**
   * `strict` (a mention run's check): a tombstone is a deleted request, and a
   * verified revocation or deletion is `AuthorityDenied`.
   */
  async function authority(identity: AuthorityIdentity, reuseMembership = false, strict = false) {
    const author = expectedAuthor(identity);
    const installation = resolve(identity);
    await assertJoinedWorkspaceChannel(installation.slack, identity.channelId);
    const member = reuseMembership
      ? await stepMember(installation, identity)
      : await isChannelMember(installation, identity.channelId, identity.userId);
    if (!member) throw strict ? new AuthorityDenied() : new Error('requester membership revoked');
    let cursor: string | undefined;
    let root = false;
    let source: ReplyPage['messages'][number] | undefined;
    /** Slack showed the root or the source message deleted (a tombstone). */
    let deleted = false;
    /** The thread was read to its last page. */
    let complete = false;
    for (let page = 0; page < 10; page++) {
      let history: ReplyPage;
      try {
        history = await fetchRepliesPage(installation.slack, {
          channel: identity.channelId,
          rootTs: identity.rootTs,
          limit: 100,
          cursor,
        });
      } catch (error) {
        // Slack's definite answer that the thread is gone (retention removed
        // it): a deleted request for a mention run's check.
        if (strict && threadMissing(error)) throw new AuthorityDenied();
        throw error;
      }
      if (history.isLimited) throw new Error('source authority incomplete');
      for (const message of history.messages) {
        const tombstone = message.subtype === 'tombstone';
        // A deleted root with replies stays in the thread as a tombstone.
        if (message.ts === identity.rootTs) {
          if (tombstone) deleted = true;
          else root = true;
        }
        if (message.ts === identity.messageTs) {
          if (tombstone) deleted = true;
          // A fork's root: this app posted it for the fork's requester, as
          // its app-written metadata says. It stands for that person's message.
          const forkRoot =
            !tombstone &&
            message.bot_id === installation.identity.botId &&
            identity.messageTs === identity.rootTs &&
            message.fork !== undefined &&
            message.fork.requester === author &&
            message.fork.authorBotId === (identity.authorBotId ?? null);
          if (
            !forkRoot &&
            (requesterOf(message) !== author ||
              (message.bot_id ?? null) !== (identity.authorBotId ?? null))
          ) {
            // Slack writes a tombstone as its own; it is no other author.
            if (tombstone && strict) continue;
            throw new Error('source author changed');
          }
          source = message;
        }
      }
      cursor = history.nextCursor;
      if (!cursor) complete = true;
      if (!cursor || (root && (identity.messageTs === undefined || source))) break;
    }
    if (!sameInstallation(resolve(identity), installation))
      throw new Error('source/root authority unavailable');
    if (!root || (identity.messageTs !== undefined && !source))
      // Verified gone: a tombstone, or absent from the whole thread. A cut
      // read (past the pages read) may still find it later.
      throw strict && (deleted || complete)
        ? new AuthorityDenied()
        : new Error('source/root authority unavailable');
    return {
      installation,
      source,
      deleted,
      memberUntil: typeof member === 'number' ? member : undefined,
    };
  }
  const stepAuthorities = new Map<string, { until: number; installation: Installation }>();
  async function stepAuthority(identity: AuthorityIdentity) {
    const key = JSON.stringify([
      identity.teamId,
      identity.installationId,
      identity.channelId,
      identity.rootTs,
      identity.messageTs ?? null,
      identity.userId,
      identity.authorBotId ?? null,
      expectedAuthor(identity),
    ]);
    const now = Date.now();
    const confirmed = stepAuthorities.get(key);
    if (
      confirmed &&
      confirmed.until > now &&
      sameInstallation(resolve(identity), confirmed.installation)
    )
      return;
    stepAuthorities.delete(key);
    const { installation, memberUntil } = await authority(identity, true);
    if (stepAuthorities.size >= STEP_MEMBERSHIP_ENTRIES)
      for (const [k, entry] of stepAuthorities) if (entry.until <= now) stepAuthorities.delete(k);
    const until = Math.min(now + STEP_AUTHORITY_MS, memberUntil ?? now);
    stepAuthorities.set(key, { until, installation });
  }
  function recoverStatus(
    runId: string,
    installation: Installation,
    channel: string,
    rootTs: string,
    oldest = rootTs,
  ) {
    if (Number(oldest) > startedAt) return undefined;
    return async () => {
      const current = () =>
        installations.synced &&
        installations.get(installation.identity.teamId)?.slack === installation.slack;
      let cursor: string | undefined;
      for (let page = 0; page < 10 && current(); page++) {
        const replies = await fetchRepliesPage(installation.slack, {
          channel,
          rootTs,
          oldest,
          latest: startedAt.toFixed(3),
          cursor,
          limit: 100,
        });
        if (replies.isLimited) break;
        const match = replies.messages.find(
          (m) =>
            m.statusRunId === runId &&
            m.thread_ts === rootTs &&
            m.ts !== rootTs &&
            SLACK_TS_PATTERN.test(m.ts) &&
            (m.bot_id
              ? m.bot_id === installation.identity.botId
              : m.user === installation.identity.botUserId),
        );
        if (match && current()) return { slack: installation.slack, channel, ts: match.ts };
        cursor = replies.nextCursor;
        if (!cursor) return undefined;
      }
      throw new Error('status history incomplete');
    };
  }
  /**
   * What the person who mentioned the bot is told about a presentation that
   * showed nothing: refused before anything was claimed or sent, or its answer
   * withheld. Undefined when another message answers or follows, and after
   * any other end (a failure or an unknown send stays in the log).
   */
  function unshownNotice(result: unknown, error: unknown) {
    const shown = result as { outcome?: unknown; duplicate?: unknown; reason?: unknown } | null;
    const code =
      error instanceof NativeTransportRefusal && error.unsent
        ? error.code
        : shown?.outcome === 'withheld' && !shown.duplicate && typeof shown.reason === 'string'
          ? shown.reason
          : undefined;
    if (code === undefined || ANSWERED_ELSEWHERE.has(code)) return undefined;
    return code === INPUT_RECORD_UNCONFIRMED ? INPUT_RECORD_NOTICE : RESULT_WITHHELD_NOTICE;
  }
  /**
   * `notify`: the person whose mention asked for this presentation. They get
   * one private message when it shows nothing ({@link unshownNotice}), except
   * for a redelivered event's run (`duplicate`).
   */
  function present(
    handle: { runId: string; owner: string; duplicate?: boolean },
    actor: string,
    working: { event: MentionEvent; installation: Installation },
    {
      fresh = false,
      react = true,
      recover = true,
      notify,
    }: { fresh?: boolean; react?: boolean; recover?: boolean; notify?: string } = {},
  ) {
    if (handle.duplicate) notify = undefined;
    const key = `${handle.runId}:${handle.owner}`;
    // A resumed segment (`fresh`) never joins a presentation that is still
    // finishing the previous segment: that one has already presented its
    // question, so joining it would leave the resumed segment unpresented.
    const running = fresh ? undefined : presentations.get(key);
    if (running) {
      running.notify ??= notify;
      return running.work;
    }
    const entry: { work: Promise<unknown>; notify?: string } = {
      work: Promise.resolve(),
      notify,
    };
    let unshown: string | undefined;
    entry.work = track(
      (async () => {
        const reaction =
          react && !handle.duplicate && working.event.ts
            ? {
                channel: working.event.channel,
                timestamp: working.event.ts,
                name: 'hourglass_flowing_sand',
              }
            : undefined;
        let presented = false;
        try {
          if (reaction)
            await addReaction(working.installation.slack, reaction).catch(() =>
              log.warn('working indication unavailable'),
            );
          const result = await transport('/agents/present', { ...handle, actor });
          presented = true;
          unshown = unshownNotice(result, undefined);
          return result;
        } catch (error) {
          unshown = unshownNotice(undefined, error);
          throw error;
        } finally {
          const rootTs = working.event.thread_ts ?? working.event.ts;
          await statuses.clear(
            handle.runId,
            presented && recover && rootTs
              ? recoverStatus(handle.runId, working.installation, working.event.channel, rootTs)
              : undefined,
          );
          if (reaction)
            await working.installation.slack.webClient.reactions
              .remove(reaction)
              .catch(() => log.warn('working indication removal unconfirmed'));
        }
      })()
        .catch((error) => {
          // No automatic resend after an unknown external result. An explicit
          // `status` mention can inspect/present under the service's one-shot receipt.
          log.warn(
            `native presentation unavailable run_id=${handle.runId} reason=${error instanceof NativeTransportRefusal ? error.code : error instanceof Error ? error.name : 'unknown'}; retained state requires explicit status`,
          );
        })
        .finally(async () => {
          // Removed first: a mention from here on starts its own presentation.
          // A newer presentation of the run keeps its entry.
          if (presentations.get(key) === entry) presentations.delete(key);
          const { event, installation } = working;
          const rootTs = event.thread_ts ?? event.ts;
          if (unshown && entry.notify && rootTs)
            await refuse(installation, event.channel, entry.notify, rootTs, unshown);
        }),
    );
    presentations.set(key, entry);
    return entry.work;
  }
  const inputs = nativeInputHandler({ token, installations });
  const expected = Buffer.from(`Bearer ${token}`);
  const server = http.createServer((req, res) => {
    void track(handle(req, res));
  });
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      if (await inputs(req, res)) return;
      const actual = Buffer.from(req.headers.authorization ?? '');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/native-authority/ready') {
        if (!installations.synced) throw new Error('admin unavailable');
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, installations: installations.size }));
        return;
      }
      if (
        req.method === 'GET' &&
        ['/healthz', '/readyz', '/native/status'].includes(req.url ?? '')
      ) {
        const application = await transport('/native/status');
        const ok = !stopping && (connected || !socketMode) && installations.synced;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            ok,
            runtime: 'native-answer',
            socketMode: socketMode ? 'on' : 'off',
            pending: pending.size - 1,
            application,
          }),
        );
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > (req.url === '/native-delivery' ? 12 * 1024 ** 2 : 256000))
          throw new Error('body bounds');
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      let result: unknown;
      if (req.url === '/native-authority/check') {
        // A mention run's: a deleted request (a tombstone) has no authority
        // any more. Any other run's check passes it as before.
        const mention = typeof body?.mention === 'object' && body.mention !== null;
        if (mention) {
          if ((await authority(body, true, true)).deleted) throw new AuthorityDenied();
        } else if (body.step === true) await stepAuthority(body);
        else await authority(body, true);
        result = { ok: true };
      } else if (req.url === '/native-authority/studio') {
        // Studio has a local conversation and no Slack source message.
        if (typeof body.userId !== 'string' || !/^B[A-Z0-9]+$/.test(body.userId))
          throw new Error('test sender refused');
        await installations.syncOnce();
        const installation = resolve(body);
        await assertJoinedWorkspaceChannel(installation.slack, body.channelId);
        if (!(await isChannelMember(installation, body.channelId, body.userId)))
          throw new Error('test membership revoked');
        if (resolve(body) !== installation) throw new Error('installation replaced');
        result = { ok: true };
      } else if (req.url === '/native-authority/channel') {
        await channelAuthority(body);
        result = { ok: true };
      } else if (req.url === '/native-webhook-post') {
        if (
          (body.kind !== 'webhook' && body.kind !== 'schedule') ||
          typeof body.text !== 'string' ||
          typeof body.name !== 'string' ||
          body.name.length > 80 ||
          typeof body.deliveryId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,64}$/.test(body.deliveryId)
        )
          throw new Error('webhook post refused');
        const { installation, channelId, userId } = await channelAuthority(body);
        result = await postWebhookMessage(installation.slack, {
          channel: channelId,
          userId,
          kind: body.kind,
          name: body.name,
          text: body.text,
          deliveryId: body.deliveryId,
        });
      } else if (req.url === '/native-cross-post/destinations') {
        result = await crossPostDestinations(body);
      } else if (req.url === '/native-cross-post/prepare') {
        result = await crossPostPrepare(body);
      } else if (req.url === '/native-cross-post/send') {
        result = await crossPostSend(body);
      } else if (req.url === '/native-cross-post/send-listed') {
        result = await crossPostSend(body, true);
      } else if (req.url === '/native-cross-post/channels') {
        result = await crossPostChannels(body);
      } else if (req.url === '/native-authority/fork-root') {
        // The new thread's root a fork transition freezes: this app's live
        // top-level message with the fork's metadata (403 when Slack shows
        // otherwise; any failed read 503).
        const { identity, destinationRootTs, forkId } = body ?? {};
        if (
          typeof destinationRootTs !== 'string' ||
          !SLACK_TS_PATTERN.test(destinationRootTs) ||
          typeof forkId !== 'string' ||
          typeof identity?.channelId !== 'string' ||
          typeof identity.userId !== 'string'
        )
          throw new Error('fork root check refused');
        const installation = resolve(identity);
        const confirmed = await confirmForkRoot(
          installation.slack,
          installation.identity,
          identity.channelId,
          destinationRootTs,
          { forkId, requester: identity.userId, authorBotId: identity.authorBotId ?? null },
        );
        if (!sameInstallation(resolve(identity), installation))
          throw new Error('installation replaced');
        if (!confirmed) throw new AuthorityDenied();
        result = { ok: true };
      } else if (req.url === '/native-authority/request-text') {
        const { source } = await authority(body);
        result = {
          text:
            source && !source.edited && source.subtype !== 'tombstone'
              ? flattenMessageContent(source)
              : null,
        };
      } else if (
        req.url === '/native-messages/linked' ||
        req.url === '/native-messages/thread' ||
        req.url === '/native-messages/channel'
      ) {
        // The origin thread's authority first: it names the requester, whose
        // membership the read checks for the channel it reads.
        const identity = body.identity;
        if (typeof identity?.messageTs !== 'string') throw new Error('message read origin refused');
        const { installation } = await authority(identity);
        result = req.url.endsWith('/linked')
          ? await readLinkedMessage(installation, identity, body.link)
          : req.url.endsWith('/channel')
            ? await readChannelThreads(installation, identity, body.input ?? {})
            : await readThreadContext(
                installation,
                identity,
                body.after ?? null,
                body.through,
              ).then((read) => withNames(installation, read, read.messages));
        if (!sameInstallation(resolve(identity), installation))
          throw new Error('installation replaced');
      } else if (req.url === '/native-messages/topic') {
        // Only the request's own channel. The step check's short window is
        // shared with the run's own step checks, so one Slack read serves both.
        const identity = body.identity;
        if (typeof identity?.messageTs !== 'string') throw new Error('topic read origin refused');
        await stepAuthority(identity);
        result = await channelTopic(resolve(identity), identity.channelId, () => resolve(identity));
      } else if (req.url === '/native-messages/channel-topic') {
        // A webhook or schedule run's: it has no request message, so its
        // creator's membership is the authority, as for its other checks.
        const { installation, channelId, current } = await channelAuthority(body.identity ?? {});
        result = await channelTopic(installation, channelId, current);
      } else if (req.url === '/native-status') {
        const identity = parseTaskKey(body.taskKey);
        if (
          !identity ||
          identity.channelId !== body.channel ||
          identity.rootTs !== body.rootTs ||
          typeof body.runId !== 'string' ||
          typeof body.text !== 'string' ||
          body.text.length > RUN_STATUS_CHARS ||
          typeof body.messageTs !== 'string' ||
          typeof body.editOnly !== 'boolean' ||
          (body.authorBotId !== null && typeof body.authorBotId !== 'string')
        )
          throw new Error('status identity refused');
        const checklist =
          body.checklist === undefined ? undefined : parseRunChecklist(body.checklist);
        if (checklist === null) throw new Error('status checklist refused');
        // Every post of a run's line also needs its request's message: a
        // deleted request gets no status line, as it gets no answer. The task
        // key names only the thread. The check runs inside the run's
        // serialized status step, so presentation's cleanup waits for it.
        // The installation must still be active for every line, an edit too.
        const installation = resolve(identity);
        // Past a segment's first lines, a line only edits a shown message.
        await statuses.show(
          body.runId,
          body.channel,
          body.rootTs,
          body.text,
          async () => {
            const { installation } = await authority({
              ...identity,
              userId: body.requesterUserId,
              messageTs: body.messageTs,
              authorBotId: body.authorBotId,
              messageAuthor: body.messageAuthor,
            });
            return installation.slack;
          },
          {
            ...(checklist === undefined ? {} : { checklist }),
            editOnly: body.editOnly,
            recover: recoverStatus(
              body.runId,
              installation,
              body.channel,
              body.rootTs,
              body.messageTs,
            ),
          },
        );
        result = { ok: true };
      } else if (req.url === '/native-mr-status') {
        // A task merge request's status message, as the thread's current
        // requester: the same installation, channel, membership and thread
        // checks as a delivery. It posts or edits only the app's own message.
        const identity = parseTaskKey(body.taskKey);
        if (
          !identity ||
          identity.channelId !== body.channel ||
          identity.rootTs !== body.rootTs ||
          typeof body.requesterUserId !== 'string' ||
          typeof body.messageTs !== 'string' ||
          (body.authorBotId !== null && typeof body.authorBotId !== 'string') ||
          typeof body.mergeRequest !== 'string' ||
          body.mergeRequest.length === 0 ||
          body.mergeRequest.length > 512 ||
          typeof body.text !== 'string' ||
          body.text.length === 0 ||
          body.text.length > MR_STATUS_CHARS ||
          (body.ts !== undefined &&
            (typeof body.ts !== 'string' || !SLACK_TS_PATTERN.test(body.ts)))
        )
          throw new Error('merge request status identity refused');
        // The thread's current request, as for a run's status line: a
        // deleted request shows no status.
        const { installation } = await authority({
          ...identity,
          userId: body.requesterUserId,
          messageTs: body.messageTs,
          authorBotId: body.authorBotId,
          messageAuthor: body.messageAuthor,
        });
        result = await showMergeRequestStatus(
          installation.slack,
          installation.identity,
          {
            channel: body.channel,
            rootTs: body.rootTs,
            mergeRequest: body.mergeRequest,
            text: body.text,
            ...(body.ts === undefined ? {} : { ts: body.ts }),
          },
          // The history read can take a while: a replaced installation gets no write.
          () => {
            if (resolve(identity) !== installation) throw new Error('installation replaced');
          },
        );
      } else if (req.url === '/native-delivery') {
        const identity = parseTaskKey(body.taskKey);
        if (
          !identity ||
          identity.channelId !== body.channel ||
          identity.rootTs !== body.rootTs ||
          typeof body.text !== 'string' ||
          Buffer.byteLength(body.text) > 48000 ||
          // Slack refuses a longer markdown block; long answers come as preview and file.
          (body.answerFile === undefined && body.text.length > SLACK_MARKDOWN_CHARS) ||
          (body.footer !== undefined && typeof body.footer !== 'string') ||
          (body.resumeStopRunId !== undefined &&
            (!RUN_ID.test(String(body.resumeStopRunId)) || body.runId !== body.resumeStopRunId)) ||
          (body.createChangeRunId !== undefined &&
            (!RUN_ID.test(String(body.createChangeRunId)) ||
              body.runId !== body.createChangeRunId)) ||
          (body.feedbackRunId !== undefined && !RUN_ID.test(String(body.feedbackRunId))) ||
          (body.runId !== undefined && !RUN_ID.test(String(body.runId))) ||
          // A question's buttons answer only the run that asks it.
          (body.choices !== undefined &&
            (!RUN_ID.test(String(body.choices.runId)) || body.runId !== body.choices.runId))
        )
          throw new Error('delivery identity refused');
        const { installation } = await authority({ ...identity, userId: body.requesterUserId });
        const check = async () => {
          await authority({ ...identity, userId: body.requesterUserId });
          if (!body.authority || body.authority.actor !== body.requesterUserId)
            throw new Error('delivery authority missing');
          await transport('/agents/delivery-authority', {
            ...body.authority,
            operationId: body.operationId,
          });
        };
        // A long answer: the full answer file first, then the preview message,
        // which says whether the file is attached. A failed upload still posts.
        const answerFile = body.answerFile
          ? await sendAnswerFile(
              installation.slack,
              {
                file: body.answerFile,
                preview: body.text,
                channel: body.channel,
                rootTs: body.rootTs,
              },
              check,
            )
          : undefined;
        if (answerFile) await check();
        result = {
          ...(await nativeAgentSender(installation.slack)({
            ...body,
            answerFileReceipt: answerFile,
          })),
          ...(answerFile ? { answerFile } : {}),
        };
        if (body.runId !== undefined)
          void track(
            statuses.clear(
              body.runId,
              recoverStatus(body.runId, installation, body.channel, body.rootTs),
            ),
          );
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      if (req.method === 'POST') {
        const route = /^\/[a-z/-]{1,60}$/.test(req.url ?? '') ? req.url : 'other';
        const reason = error instanceof SyntaxError ? error.name : safeErrorSummary(error);
        log.warn(`native adapter refused route=${route} reason=${reason}`);
      }
      // A mention run's verified revocation or deletion is a definite answer
      // (403); any other failure may pass (503).
      if (res.headersSent) res.destroy();
      else if (
        error instanceof AuthorityDenied &&
        [
          '/native-authority/check',
          '/native-authority/channel',
          '/native-authority/fork-root',
          '/native-webhook-post',
        ].includes(req.url ?? '')
      )
        res.writeHead(403).end('{"error":"authority_denied"}');
      else res.writeHead(503).end('{"error":"native_adapter_unavailable"}');
    }
  }
  const close = () =>
    (closing ??= (async () => {
      stopping = true;
      await receiver?.stop();
      await commands.stop();
      while (pending.size) await Promise.allSettled([...pending]);
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      installations.stop();
      await installations.settled();
      await dispatcher?.close();
      await serviceDispatcher.close();
    })());
  try {
    await installations.syncOnce();
    await installations.settled();
    if (!installations.synced) throw new Error('authenticated installations unavailable');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(
        Number(required(env, 'NATIVE_ADAPTER_PORT')),
        env.NATIVE_BIND_HOST ?? '0.0.0.0',
        resolve,
      );
    });
    if (socketMode) {
      receiver = createSocketModeReceiver({
        appToken: required(env, 'SLACK_APP_TOKEN'),
        log,
        installations,
        connection: {
          transitioned: (state) => {
            connected = state === 'connected';
          },
        },
        clientOptions: {
          ...(env.SLACK_API_URL ? { slackApiUrl: env.SLACK_API_URL } : {}),
        },
        ...(dispatcher ? { dispatcher } : {}),
        intake: (event, eventId, installation) =>
          track(once('mention', eventId, () => intake(event, eventId, installation))),
        command: (event, eventId, installation, ack) =>
          track(commands.mention(event, eventId, installation, ack)),
        joined: (event, eventId, installation) =>
          track(once('joined', eventId, () => commands.joined(event, installation))),
        interaction: (envelope, installation) =>
          track(
            (async () => {
              if (await commands.interaction(envelope, installation)) return;
              if (await resumeStopClick(envelope, installation)) return;
              if (await createChangeClick(envelope, installation)) return;
              if (await feedbackClick(envelope, installation)) return;
              if (await feedbackReasonSubmit(envelope, installation)) return;
              if (await reanswerClick(envelope, installation)) return;
              if (await changeChannelsClick(envelope, installation)) return;
              if (await channelsSubmit(envelope, installation)) return;
              if (!(await questionClick(envelope, installation))) await envelope.ack();
            })(),
          ),
        reply: (event, eventId, installation) =>
          track(
            once('reply', eventId, async () => {
              if (!eventId) return;
              const answersNewThreads = installations.answersNewThreads(
                installation.identity.teamId,
                event.channel,
              );
              const root = answersNewThreads ? nativeNewThread(event, installation.identity) : null;
              if (root) {
                if (
                  !root.bot_id &&
                  addressedElsewhere(root.text ?? '', installation.identity.botUserId, true)
                ) {
                  log.info(
                    `new thread skipped ${verdictDetail({ reason: 'addressed_elsewhere' }, event)}`,
                  );
                  return;
                }
                if (decideNewThreadByModel && !root.bot_id) {
                  const verdict = await decideNewThreadByModel(
                    flattenMessageContent(root),
                    root.files?.length ?? 0,
                    { teamId: installation.identity.teamId, channelId: event.channel },
                  );
                  const detail = verdictDetail(verdict, event);
                  if (verdict.reason === 'decider_unavailable')
                    log.warn(`new thread decider unavailable; new thread skipped ${detail}`);
                  else log.info(`new thread ${verdict.reply ? 'accepted' : 'skipped'} ${detail}`);
                  if (!verdict.reply) return;
                } else if (decideNewThread) {
                  const verdict = await decideNewThread(
                    flattenMessageContent(root),
                    Boolean(root.bot_id),
                  );
                  const detail = verdictDetail(verdict, event);
                  if (verdict.reason === 'retrying') {
                    log.warn(
                      `new thread decider unavailable; retrying after acknowledgement ${detail}`,
                    );
                    void track(
                      verdict.retry
                        .then(async (retried) => {
                          const detail = verdictDetail(retried, event);
                          if (retried.reason === 'decider_unavailable')
                            log.warn(
                              `new thread decider unavailable after retry; new thread accepted ${detail}`,
                            );
                          else
                            log.info(
                              `new thread ${retried.reply ? 'accepted' : 'skipped'} after retry ${detail}`,
                            );
                          if (retried.reply)
                            await intake(root, eventId, installation, undefined, false, true);
                        })
                        .catch((error: unknown) =>
                          log.error(
                            `new thread not started after retry channel=${event.channel} message_ts=${event.ts} event_id=${eventId}: ${safeErrorSummary(error)}`,
                          ),
                        ),
                    );
                    return;
                  }
                  log.info(`new thread ${verdict.reply ? 'accepted' : 'skipped'} ${detail}`);
                  if (!verdict.reply) return;
                }
                return void (await intake(root, eventId, installation, undefined, false, true));
              }
              if (
                answersNewThreads &&
                event.bot_id &&
                event.bot_id !== installation.identity.botId &&
                !matchesTrustedBotSender(
                  event,
                  installation.identity.teamId,
                  event.channel,
                  installation.identity.trustedBotSenders,
                )
              ) {
                log.info(
                  `bot message skipped reason=sender_not_trusted channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
                );
                return;
              }
              const normalized = nativeThreadReply(event, installation.identity);
              if (!normalized) return;
              const decision = decideMention(normalized, installation.identity);
              if (decision.kind !== 'accept') return;
              if (watchControl(decision.request.text, installation.identity.botUserId))
                return void (await intake(normalized, eventId, installation));
              // Silence unrelated threads and other participants. The service rechecks
              // current authorization and the owner atomically at admission.
              const typed = controlText(decision.request);
              const bareContinue = /^continue$/i.test(typed);
              const cancel = /^cancel$/i.test(typed);
              let current: ThreadState;
              try {
                current = (await transport('/agents/thread', {
                  ...decision.request,
                  anyParticipant: decidesReplies || bareContinue || cancel,
                  ...(!decidesReplies && cancel ? { control: 'task.cancel' } : {}),
                })) as ThreadState;
              } catch (error) {
                if (
                  error instanceof NativeTransportRefusal &&
                  ['thread_owner_required', 'origin_revoked', 'authorization_revoked'].includes(
                    error.code,
                  )
                )
                  return;
                throw error;
              }
              if (cancel && !decidesReplies && !current.requester && !current.stoppedRunId) return;
              if (bareContinue && !decidesReplies && !current.requester && current.question) return;
              const control = REQUEST_CONTROL.test(typed);
              // `!mute`: only the requester's controls go on (the agent rechecks).
              if (current.muted && !control) return;
              const plan = current.questionTool === 'propose_plan';
              if (
                current.requester &&
                current.question &&
                current.questionTool &&
                !control &&
                addressedElsewhere(decision.request.text, installation.identity.botUserId)
              ) {
                log.info(
                  `question reply skipped ${verdictDetail({ reason: 'addressed_elsewhere' }, event)}`,
                );
                return;
              }
              if (
                current.requester &&
                current.question &&
                !control &&
                (typed || (plan && decision.request.text.trim())) &&
                !event.files?.length
              )
                // The agent's confirmation rule reads a plan reply as Slack
                // delivered it (planReply), never the display text.
                return void (await (plan
                  ? answerPlan(
                      { ...current, question: current.question },
                      decision.request,
                      normalized,
                      installation,
                      true,
                    )
                  : answerQuestion(
                      { ...current, question: current.question },
                      typed,
                      decision.request.rootTs,
                      normalized,
                      installation,
                      'reply',
                      true,
                    )));
              if (decidesReplies && current.autoReplies && !current.question && !control) {
                const hasFiles = Boolean(event.files?.length);
                const verdict = decideReplyByModel
                  ? await decideReplyByModel(
                      {
                        text: decision.request.canonicalText,
                        hasFiles,
                        requester: current.requester,
                        writerId: decision.request.userId,
                        botUserId: installation.identity.botUserId,
                      },
                      async () =>
                        (await readThreadContext(installation, decision.request, null)).messages,
                    )
                  : await decideReply!(
                      decision.request.canonicalText,
                      hasFiles,
                      current.requester,
                      await recentThreadMessages(
                        installation,
                        decision.request.channelId,
                        decision.request.rootTs,
                        decision.request.messageTs,
                        current.requesterId,
                      ),
                    );
                const detail = verdictDetail(verdict, event);
                if (verdict.reason === 'decider_unavailable')
                  log.warn(
                    `thread reply decider unavailable; ${verdict.reply ? 'requester reply accepted' : 'automatic reply skipped'} ${detail}`,
                  );
                else
                  log.info(`automatic reply ${verdict.reply ? 'accepted' : 'skipped'} ${detail}`);
                if (!verdict.reply) return;
              }
              await intake(normalized, eventId, installation, current.owner, !current.requester);
            }),
          ),
      });
    }
    const deadline = Date.now() + 60000;
    for (;;) {
      shutdown?.throwIfAborted();
      try {
        await transport('/readyz');
        break;
      } catch {
        if (Date.now() >= deadline) throw new Error('native application startup unavailable');
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    shutdown?.throwIfAborted();
    if (receiver) await receiver.start();
    else log.info('Socket Mode off: this adapter receives no Slack events');
    installations.start();
    commands.start();
    return { close, port: (server.address() as { port: number }).port };
  } catch (error) {
    await close();
    throw error;
  }

  async function recentThreadMessages(
    installation: Installation,
    channel: string,
    rootTs: string,
    beforeTs: string,
    requesterId: string,
  ): Promise<ThreadMessage[]> {
    const { botId, botUserId } = installation.identity;
    const earlier: ThreadMessage[] = [];
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const replies = await fetchRepliesPage(installation.slack, {
          channel,
          rootTs,
          cursor,
          limit: 200,
        });
        for (const message of replies.messages) {
          if (!message.ts || message.ts >= beforeTs || !message.text) continue;
          earlier.push({
            author:
              message.bot_id === botId || message.user === botUserId
                ? 'assistant'
                : message.user === requesterId
                  ? 'requester'
                  : 'other',
            text: message.text.replaceAll(`<@${botUserId}>`, '@assistant'),
          });
        }
        cursor = replies.nextCursor;
        if (!cursor) break;
      }
    } catch {
      log.warn('thread history for the reply decider unavailable');
    }
    return earlier.slice(-3);
  }

  async function answerQuestion(
    current: { runId: string; owner: string; requesterId: string; question: string },
    answer: string,
    rootTs: string,
    event: MentionEvent,
    installation: Installation,
    via: 'button' | 'reply',
    /** An unmentioned reply: the agent refuses it if the thread was muted meanwhile. */
    unprompted = false,
    /** The person whose mention answers: see `present`. */
    notify?: string,
    /** A pressed cross-post card: the digest it shows, and what to do when it is outdated. */
    card?: { channels: string | undefined; outdated: () => Promise<void> },
  ) {
    const adapter = createNativeAgentAdapter({
      baseUrl,
      token,
      identity: installation.identity,
      slack: installation.slack,
    });
    const who = { runId: current.runId, owner: current.owner, actor: current.requesterId };
    try {
      await adapter.resume({
        ...who,
        toolCallId: current.question,
        answer,
        via,
        ...(unprompted ? { unprompted } : {}),
        ...(card?.channels ? { channels: card.channels } : {}),
      });
    } catch (error) {
      log.info(
        `question answer refused reason=${error instanceof NativeAgentRefusal ? error.code : error instanceof Error ? error.message : 'unknown'} run_id=${current.runId} message_ts=${event.ts}`,
      );
      // Muted after the reply's thread check: the reply stays silent.
      if (error instanceof NativeAgentRefusal && error.code === 'thread_muted') return false;
      if (unprompted && inputRecordRefusal(error)) return false;
      if (card && error instanceof NativeAgentRefusal && error.code === CARD_CHANGED) {
        await card.outdated();
        return false;
      }
      // The agent posts why, once, and ends the question.
      if (questionExpired(error))
        void present(current, who.actor, { event, installation }, { fresh: true, notify });
      else await refuse(installation, event.channel, who.actor, rootTs, refusalNotice(error));
      return false;
    }
    log.info(`question answered run_id=${current.runId} message_ts=${event.ts}`);
    void present(current, who.actor, { event, installation }, { fresh: true, notify });
    return true;
  }

  /**
   * Answers a pending plan with the reply as Slack delivered it
   * ({@link planReply}); the agent confirms only if its first line passes the
   * rule, and takes anything else as feedback. A reply that cannot go whole
   * is refused with a notice and resumes nothing.
   */
  async function answerPlan(
    current: { runId: string; owner: string; requesterId: string; question: string },
    request: AcceptedRequest,
    event: MentionEvent,
    installation: Installation,
    unprompted = false,
  ) {
    const answer = planReply(request);
    if (answer !== undefined)
      return answerQuestion(
        current,
        answer,
        request.rootTs,
        event,
        installation,
        'reply',
        unprompted,
        unprompted ? undefined : request.userId,
      );
    log.info(
      `question answer refused reason=plan_reply_not_forwardable run_id=${current.runId} message_ts=${event.ts}`,
    );
    await refuse(installation, event.channel, request.userId, request.rootTs, PLAN_REPLY_REFUSED);
    return false;
  }

  /**
   * The requester's explicit mention in a thread whose plan question is
   * pending answers that question, as a thread reply without the mention
   * would (answerPlan), so the model revises the plan on anything but a
   * confirmation. False (a request as before) when no plan question of the
   * requester waits, including while an `ask_user` question waits, and for a
   * comment digest command, which leaves the plan pending.
   */
  async function answerPendingPlan(
    request: AcceptedRequest,
    event: MentionEvent,
    installation: Installation,
  ): Promise<boolean> {
    let current: ThreadState;
    try {
      current = (await transport('/agents/thread', request)) as ThreadState;
    } catch {
      return false;
    }
    if (
      !current.requester ||
      !current.question ||
      current.questionTool !== 'propose_plan' ||
      current.digestCommand
    )
      return false;
    await answerPlan({ ...current, question: current.question }, request, event, installation);
    return true;
  }

  /**
   * A press of the button `actionId` in a thread, as its signed user's request
   * at the time of the press. Undefined for another action; null (acknowledged,
   * ignored) for one that names no run or thread of this installation.
   * `targetOf` reads the button's value. Its `rootTs` is for a button in an
   * ephemeral message, whose click may lack the message and thread timestamps.
   */
  async function runButtonClick(
    envelope: EnvelopeArgs,
    installation: Installation,
    actionId: string | ((id: string) => boolean),
    text: string,
    targetOf: (value: string | undefined) => { runId?: string; rootTs?: string } | undefined = (
      value,
    ) => ({ runId: value }),
  ) {
    const b = envelope.body as {
      team?: { id?: string };
      user?: { id?: string };
      channel?: { id?: string };
      container?: { message_ts?: string; thread_ts?: string };
      message?: { thread_ts?: string };
      actions?: Array<{ action_id?: string; value?: string; action_ts?: string }>;
    };
    const action = b.actions?.find((a) =>
      typeof actionId === 'string' ? a.action_id === actionId : actionId(a.action_id ?? ''),
    );
    if (!action) return undefined;
    const target = targetOf(action.value);
    const runId = target?.runId;
    await envelope.ack();
    const rootTs = b.container?.thread_ts ?? b.message?.thread_ts ?? target?.rootTs;
    const channel = b.channel?.id;
    const user = b.user?.id;
    const ts = b.container?.message_ts ?? (target?.rootTs && action.action_ts);
    if (
      b.team?.id !== installation.identity.teamId ||
      !channel ||
      !user ||
      !ts ||
      !rootTs ||
      !runId ||
      !RUN_ID.test(runId) ||
      !action.action_ts ||
      !SLACK_READ_TS.test(action.action_ts)
    )
      return null;
    const event: MentionEvent = {
      type: 'app_mention',
      channel,
      user,
      ts,
      thread_ts: rootTs,
      text,
    };
    const decision = decideMention(event, installation.identity);
    if (decision.kind !== 'accept') return null;
    return {
      runId,
      action,
      event,
      user,
      request: { ...decision.request, messageTs: action.action_ts },
      refuse: (notice?: string) => refuse(installation, channel, user, rootTs, notice),
    };
  }

  async function resumeStopClick(envelope: EnvelopeArgs, installation: Installation) {
    const click = await runButtonClick(envelope, installation, RESUME_STOP_ACTION, 'continue');
    if (!click) return click === null;
    const { runId, event, request } = click;
    try {
      const handle = (await transport('/agents/resume-stop', {
        ...request,
        stoppedRunId: runId,
        eventId: `resume-stop:${runId}:${request.messageTs}`,
      })) as { runId: string; owner: string; actor: string };
      void present(handle, handle.actor, { event, installation }, { react: false });
    } catch (error) {
      await click.refuse(refusalNotice(error));
    }
    return true;
  }

  /**
   * A Create MR click starts the run that plans the answer's change, with the
   * person who pressed as its requester. The agent decides whether that person
   * may start it and the thread can still take it, and admits one run per
   * answer: a later press presents that run to its own requester.
   */
  async function createChangeClick(envelope: EnvelopeArgs, installation: Installation) {
    const click = await runButtonClick(envelope, installation, CREATE_CHANGE_ACTION, 'Create MR');
    if (!click) return click === null;
    const { runId: answerRunId, event, user, request } = click;
    // A double click while the first one is being admitted.
    const key = `${CREATE_CHANGE_ACTION}:${answerRunId}:${user}`;
    if (answering.has(key)) return true;
    answering.add(key);
    try {
      const handle = (await transport('/agents/create-change', { ...request, answerRunId })) as {
        runId: string;
        owner: string;
        actor: string;
        duplicate?: boolean;
      };
      log.info(
        `create change ${handle.duplicate ? 'duplicate' : 'started'} answer_run_id=${answerRunId} run_id=${handle.runId}`,
      );
      // Also for a duplicate: an adapter restart can have lost its presentation.
      void present(handle, handle.actor, { event, installation }, { react: false });
      if (handle.duplicate) await click.refuse(CREATE_CHANGE_USED);
    } catch (error) {
      const code = error instanceof NativeTransportRefusal ? error.code : 'unavailable';
      log.info(`create change refused answer_run_id=${answerRunId} reason=${code}`);
      await click.refuse(CREATE_CHANGE_REFUSALS[code] ?? CREATE_CHANGE_FAILED);
    } finally {
      answering.delete(key);
    }
    return true;
  }

  async function feedbackClick(envelope: EnvelopeArgs, installation: Installation) {
    const b = envelope.body as {
      team?: { id?: string };
      user?: { id?: string };
      channel?: { id?: string };
      container?: { message_ts?: string; thread_ts?: string };
      message?: { thread_ts?: string };
      trigger_id?: string;
      actions?: Array<{ action_id?: string; value?: string }>;
    };
    const action = b.actions?.find((a) => a.action_id?.startsWith(`${FEEDBACK_ACTION}:`));
    if (!action) return false;
    await envelope.ack();
    const vote = action.action_id!.slice(FEEDBACK_ACTION.length + 1);
    const channel = b.channel?.id;
    const answerTs = b.container?.message_ts;
    const rootTs = b.container?.thread_ts ?? b.message?.thread_ts;
    const user = b.user?.id;
    if (
      b.team?.id !== installation.identity.teamId ||
      !(vote in FEEDBACK_VOTES) ||
      !channel ||
      !answerTs ||
      !rootTs ||
      !user ||
      !RUN_ID.test(action.value ?? '')
    )
      return true;
    let asked = false;
    if (vote === 'down' && b.trigger_id)
      asked = await openView(
        installation.slack,
        b.trigger_id,
        feedbackReasonModal(
          JSON.stringify({ r: action.value, c: channel, t: rootTs, a: answerTs }),
        ),
      ).then(
        () => true,
        () => {
          log.warn(`answer feedback form unavailable run_id=${action.value}`);
          return false;
        },
      );
    let text = `Thanks, your vote was saved: ${FEEDBACK_VOTES[vote as FeedbackVote]}.`;
    try {
      await admin.request('feedback', {
        teamId: installation.identity.teamId,
        channelId: channel,
        rootTs,
        answerTs,
        runId: action.value,
        userId: user,
        vote,
      });
      log.info(`answer feedback saved vote=${vote} run_id=${action.value}`);
    } catch (error) {
      log.warn(
        `answer feedback refused reason=${error instanceof Error ? error.message : 'unknown'} run_id=${action.value}`,
      );
      text = 'Your vote could not be saved.';
      asked = false;
    }
    if (!asked)
      await postEphemeral(installation.slack, { channel, user, thread_ts: rootTs, text }).catch(
        () => log.warn('answer feedback notice unconfirmed'),
      );
    return true;
  }

  async function feedbackReasonSubmit(envelope: EnvelopeArgs, installation: Installation) {
    const b = envelope.body as {
      type?: string;
      team?: { id?: string };
      user?: { id?: string };
      view?: {
        callback_id?: string;
        private_metadata?: string;
        state?: {
          values?: Record<
            string,
            Record<string, { value?: string | null; selected_option?: { value?: string } }>
          >;
        };
      };
    };
    if (b.type !== 'view_submission' || b.view?.callback_id !== FEEDBACK_REASON_CALLBACK)
      return false;
    const answer = ((): { r?: unknown; c?: unknown; t?: unknown; a?: unknown } => {
      try {
        return JSON.parse(b.view.private_metadata ?? '') ?? {};
      } catch {
        return {};
      }
    })();
    const user = b.user?.id;
    const reason = b.view.state?.values?.reason?.value?.selected_option?.value;
    const note = cleanNote(b.view.state?.values?.note?.value?.value);
    const { r: runId, c: channel, t: rootTs, a: answerTs } = answer;
    if (
      b.team?.id !== installation.identity.teamId ||
      !user ||
      typeof runId !== 'string' ||
      !RUN_ID.test(runId) ||
      typeof channel !== 'string' ||
      typeof rootTs !== 'string' ||
      !SLACK_TS_PATTERN.test(rootTs) ||
      typeof answerTs !== 'string' ||
      !SLACK_TS_PATTERN.test(answerTs) ||
      !isFeedbackReason(reason)
    ) {
      await envelope.ack();
      return true;
    }
    if (note.length > FEEDBACK_NOTE_MAX) {
      await envelope.ack({
        response_action: 'errors',
        errors: { note: `Keep it to ${FEEDBACK_NOTE_MAX} characters.` },
      });
      return true;
    }
    await envelope.ack();
    if (!(await isChannelMember(installation, channel, user).catch(() => false))) return true;
    const notice = (text: string) =>
      postEphemeral(installation.slack, { channel, user, thread_ts: rootTs, text }).catch(() =>
        log.warn('answer feedback notice unconfirmed'),
      );
    try {
      await admin.request('feedback', {
        teamId: installation.identity.teamId,
        channelId: channel,
        rootTs,
        answerTs,
        runId,
        userId: user,
        vote: 'down',
        reason,
      });
    } catch (error) {
      log.warn(
        `answer feedback reason refused reason=${error instanceof Error ? error.message : 'unknown'} run_id=${runId}`,
      );
      await notice('Your feedback could not be saved.');
      return true;
    }
    const decision = decideMention(
      { type: 'app_mention', channel, user, ts: answerTs, thread_ts: rootTs, text: 'feedback' },
      installation.identity,
    );
    let offered: Array<{ option: string; label: string }> = [];
    if (reason !== 'unneeded' && decision.kind === 'accept')
      try {
        offered = (
          (await transport('/agents/reanswer-offer', {
            ...decision.request,
            answerRunId: runId,
          })) as { options: Array<{ option: string; label: string }> }
        ).options;
      } catch (error) {
        log.info(
          `reanswer offer unavailable run_id=${runId} reason=${error instanceof NativeTransportRefusal ? error.code : 'unavailable'}`,
        );
      }
    if (!offered.length) {
      await notice('Thanks, your feedback was saved.');
      return true;
    }
    await postReanswerOffer(installation.slack, {
      channel,
      threadTs: rootTs,
      voter: user,
      runId,
      reason,
      note,
      options: offered,
    }).catch(async () => {
      log.warn(`reanswer offer not posted run_id=${runId}`);
      await notice('Thanks, your feedback was saved.');
    });
    return true;
  }

  async function reanswerClick(envelope: EnvelopeArgs, installation: Installation) {
    const click = await runButtonClick(
      envelope,
      installation,
      (id) => id.startsWith(`${REANSWER_ACTION}:`),
      'again',
      reanswerValue,
    );
    if (!click) return click === null;
    const { runId: answerRunId, event, user, request, action } = click;
    // Slack doesn't document what a click in an ephemeral message carries: names only.
    const body = envelope.body as { container?: object; message?: unknown };
    log.info(
      `reanswer pressed answer_run_id=${answerRunId} container_fields=${
        Object.keys(body.container ?? {})
          .sort()
          .join(',') || 'none'
      } message=${body.message ? 'yes' : 'no'}`,
    );
    const option = action.action_id!.slice(REANSWER_ACTION.length + 1);
    const { reason, note } = reanswerValue(action.value)!;
    const key = `${REANSWER_ACTION}:${answerRunId}:${user}`;
    if (answering.has(key)) return true;
    answering.add(key);
    try {
      const handle = (await transport('/agents/reanswer', {
        ...request,
        answerRunId,
        option,
        reason,
        note,
      })) as { runId: string; owner: string; actor: string; duplicate?: boolean };
      void present(handle, handle.actor, { event, installation }, { react: false });
      if (handle.duplicate) await click.refuse(REANSWER_USED);
    } catch (error) {
      const code = error instanceof NativeTransportRefusal ? error.code : 'unavailable';
      log.info(`reanswer refused answer_run_id=${answerRunId} reason=${code}`);
      await click.refuse(REANSWER_REFUSALS[code] ?? REANSWER_FAILED);
    } finally {
      answering.delete(key);
    }
    return true;
  }

  /** The card of a pressed button and its requester-to-be; null when the payload is unusable. */
  function pressedCard(
    envelope: EnvelopeArgs,
    installation: Installation,
    isAction: (id: string) => boolean,
  ) {
    const b = envelope.body as {
      team?: { id?: string };
      user?: { id?: string };
      channel?: { id?: string };
      container?: { message_ts?: string; thread_ts?: string };
      message?: { text?: string; thread_ts?: string; blocks?: unknown[] };
      trigger_id?: string;
      actions?: Array<{ action_id?: string; block_id?: string; value?: string }>;
    };
    const action = b.actions?.find((a) => a.action_id && isAction(a.action_id));
    if (!action) return undefined;
    const channel = b.channel?.id;
    const ts = b.container?.message_ts;
    const rootTs = b.container?.thread_ts ?? b.message?.thread_ts;
    const user = b.user?.id;
    if (
      b.team?.id !== installation.identity.teamId ||
      !channel ||
      !ts ||
      !rootTs ||
      !user ||
      !action.value ||
      !action.block_id
    )
      return null;
    return {
      channel,
      ts,
      rootTs,
      user,
      actionId: action.action_id!,
      value: action.value,
      toolCallId: action.block_id,
      message: b.message ?? {},
      triggerId: b.trigger_id,
      notice: (text: string) =>
        postEphemeral(installation.slack, { channel, user, thread_ts: rootTs, text }).catch(() =>
          log.warn('question notice unconfirmed'),
        ),
    };
  }

  /** The event and agent request of a person acting on a card. */
  function cardRequest(
    card: { channel: string; ts: string; rootTs: string; user: string },
    text: string,
    installation: Installation,
  ) {
    const event: MentionEvent = {
      type: 'app_mention',
      user: card.user,
      channel: card.channel,
      ts: card.ts,
      thread_ts: card.rootTs,
      text,
    };
    const decision = decideMention(event, installation.identity);
    return decision.kind === 'accept' ? { event, request: decision.request } : undefined;
  }

  function showCard(
    installation: Installation,
    at: { channel: string; ts: string; runId: string; toolCallId: string },
    view: CardView,
  ) {
    return updateQuestion(installation.slack, {
      channel: at.channel,
      ts: at.ts,
      text: view.text,
      choices: {
        runId: at.runId,
        toolCallId: at.toolCallId,
        options: view.options,
        channels: view.buttons,
      },
    });
  }

  /** Opens the Change channels window of a card, for its requester while the card waits. */
  async function changeChannelsClick(envelope: EnvelopeArgs, installation: Installation) {
    const press = pressedCard(envelope, installation, (id) => id === CHANGE_CHANNELS_ACTION);
    if (press === undefined) return false;
    await envelope.ack();
    if (!press || !RUN_ID.test(press.value)) return true;
    const { value: runId, toolCallId, channel, rootTs, ts } = press;
    const who = cardRequest(press, 'Change channels', installation);
    if (!who) return true;
    const key = `${CHANGE_CHANNELS_ACTION}:${runId}:${toolCallId}:${press.user}`;
    if (answering.has(key)) return true;
    answering.add(key);
    try {
      const view = (await transport('/agents/cross-post/channels', {
        ...who.request,
        pressed: { runId, toolCallId },
      })) as CardView;
      if (!press.triggerId) throw new Error('trigger missing');
      await openView(
        installation.slack,
        press.triggerId,
        channelsModal({ runId, toolCallId, channel, rootTs, ts }, view.channels),
      );
    } catch (error) {
      const code = error instanceof NativeTransportRefusal ? error.code : 'unavailable';
      log.info(`channel window not opened reason=${code} run_id=${runId}`);
      await press.notice(
        code === 'question_closed'
          ? OLD_QUESTION
          : code === 'thread_owner_required'
            ? QUESTION_OWNER
            : WINDOW_NOT_OPENED,
      );
    } finally {
      answering.delete(key);
    }
    return true;
  }

  /** Saves the ticked channels of a submitted window and shows them on the card. */
  async function channelsSubmit(envelope: EnvelopeArgs, installation: Installation) {
    const submission = windowSubmission(envelope.body);
    if (!submission) return false;
    let answered = false;
    const answer = async (error?: string) => {
      if (answered) return;
      answered = true;
      await (error ? envelope.ack(windowError(error)) : envelope.ack());
    };
    const { card } = submission;
    const b = envelope.body as { team?: { id?: string }; user?: { id?: string } };
    const user = b.user?.id;
    const who =
      card && user && b.team?.id === installation.identity.teamId
        ? cardRequest({ ...card, user }, 'Change channels', installation)
        : undefined;
    if (!card || !user || !who) {
      await answer(WINDOW_ERRORS.unreadable);
      return true;
    }
    const ticks = readTicks(submission.values, card.channels);
    if ('refused' in ticks) {
      log.info(`channel window refused reason=${ticks.refused} run_id=${card.runId}`);
      await answer(
        ticks.refused === 'nothing_ticked'
          ? WINDOW_ERRORS.nothing_ticked
          : WINDOW_ERRORS.unreadable,
      );
      return true;
    }
    // A save that takes longer still updates the card once it is done.
    const timer = setTimeout(
      () =>
        void answer(WINDOW_ERRORS.busy).catch(() =>
          log.warn(`channel window answer unconfirmed run_id=${card.runId}`),
        ),
      WINDOW_ACK_MS,
    );
    try {
      await onCard(card, () =>
        saveChannels(card, user, ticks.ticked, who.request, installation, answer),
      );
    } finally {
      clearTimeout(timer);
    }
    return true;
  }

  async function saveChannels(
    card: ChannelWindow,
    user: string,
    selected: string[],
    request: AcceptedRequest,
    installation: Installation,
    answer: (error?: string) => Promise<void>,
  ) {
    let view: CardView;
    try {
      view = (await transport('/agents/cross-post/save', {
        ...request,
        pressed: { runId: card.runId, toolCallId: card.toolCallId },
        selected,
      })) as CardView;
    } catch (error) {
      const code = error instanceof NativeTransportRefusal ? error.code : 'unavailable';
      log.info(`channel window not saved reason=${code} run_id=${card.runId}`);
      await answer(
        code === 'question_closed'
          ? WINDOW_ERRORS.closed
          : code === 'thread_owner_required'
            ? WINDOW_ERRORS.owner
            : code === 'invalid_channels'
              ? WINDOW_ERRORS.unreadable
              : WINDOW_ERRORS.busy,
      );
      return;
    }
    await answer();
    try {
      await showCard(installation, card, view);
    } catch (error) {
      log.warn(
        `cross-post card not updated run_id=${card.runId} reason=${safeErrorSummary(error)}`,
      );
      await refuse(installation, card.channel, user, card.rootTs, CARD_NOT_UPDATED);
    }
  }

  async function questionClick(envelope: EnvelopeArgs, installation: Installation) {
    const press = pressedCard(envelope, installation, (id) => id.startsWith(`${QUESTION_ACTION}:`));
    if (press === undefined) return false;
    await envelope.ack();
    if (!press) return true;
    const { channel, ts, rootTs, toolCallId } = press;
    const button = questionButton(press.value);
    const answer = button?.answer ?? press.value;
    const who = cardRequest(press, answer, installation);
    if (!who) return true;
    // A card from before the buttons carried their run answers nothing.
    if (!button) {
      log.info(`question click ignored reason=no_run message_ts=${ts}`);
      await press.notice(OLD_QUESTION);
      return true;
    }
    const card = { runId: button.runId, toolCallId };
    // Only a second press while the first is handled stays without a notice.
    const key = `${QUESTION_ACTION}:${card.runId}:${toolCallId}:${press.user}`;
    if (answering.has(key)) return true;
    answering.add(key);
    try {
      let current: ThreadState;
      try {
        current = (await transport('/agents/thread', {
          ...who.request,
          pressed: card,
        })) as ThreadState;
      } catch (error) {
        const code = error instanceof NativeTransportRefusal ? error.code : 'unavailable';
        log.info(`question click ignored reason=${code} message_ts=${ts}`);
        if (code === 'question_closed') await press.notice(OLD_QUESTION);
        else if (code === 'thread_owner_required') await press.notice(QUESTION_OWNER);
        return true;
      }
      if (!current.requester) return true;
      // The card of another run answers nothing here, even with the same
      // tool-call ID, and neither does one whose question no longer waits.
      if (card.runId !== current.runId || current.question !== toolCallId) {
        log.info(`question click ignored reason=not_waiting message_ts=${ts}`);
        await press.notice(OLD_QUESTION);
        return true;
      }
      await onCard(card, async () => {
        const accepted = await answerQuestion(
          { ...current, question: toolCallId },
          answer,
          rootTs,
          who.event,
          installation,
          'button',
          false,
          undefined,
          {
            channels: shownChannels(press.actionId),
            outdated: async () => {
              try {
                const view = (await transport('/agents/cross-post/channels', {
                  ...who.request,
                  pressed: card,
                })) as CardView;
                await showCard(installation, { ...card, channel, ts }, view);
                await press.notice(CARD_OUTDATED);
              } catch (error) {
                log.warn(`cross-post card not updated run_id=${card.runId}`);
                await press.notice(
                  error instanceof NativeTransportRefusal && error.code === 'question_closed'
                    ? OLD_QUESTION
                    : CARD_STILL_OUTDATED,
                );
              }
            },
          },
        );
        // A refused answer changes nothing: the buttons stay and take another click.
        if (accepted)
          await markQuestionAnswered(installation.slack, {
            channel,
            ts,
            message: press.message,
            answer,
          }).catch(() => log.warn(`question buttons not removed message_ts=${ts}`));
      });
    } finally {
      answering.delete(key);
    }
    return true;
  }

  /**
   * A public intake reply in the thread, only while the bot is still a member
   * of the channel: removed while the request was being admitted, it says
   * nothing there, even with `chat:write.public`.
   */
  async function postInThread(
    installation: Installation,
    channel: string,
    rootTs: string,
    text: string,
    what: string,
  ) {
    if (!(await botInChannel(installation.slack, channel))) {
      log.warn(`${what} skipped: the bot is not in the channel`);
      return;
    }
    await installation.slack.webClient.chat
      .postMessage({ channel, thread_ts: rootTs, text })
      .catch(() => log.warn(`${what} unconfirmed`));
  }

  async function refuse(
    installation: Installation,
    channel: string,
    user: string,
    rootTs: string,
    text = 'I can’t take this request right now.',
  ) {
    await postEphemeral(installation.slack, { channel, user, thread_ts: rootTs, text }).catch(() =>
      log.warn('native refusal notice unconfirmed; no automatic resend'),
    );
  }

  /**
   * `!fork <prompt>` in a thread: a new top-level message in this channel,
   * the sender's run in its thread, and a link back in the source thread.
   * Every refusal and hint goes to the sender only. A definite refusal after
   * the root was posted deletes the root; any other failure throws, so the
   * event stays unacknowledged and Slack's redelivery resumes from the
   * agent's stored state. Outside the intake's `try`: no budget refusal or
   * notice of it is ever public.
   */
  async function fork(
    event: MentionEvent,
    eventId: string,
    installation: Installation,
    request: AcceptedRequest,
    prompt: string,
  ) {
    const sender = request.userId;
    // The source identity only: the prompt goes once, as `text`.
    const identity = { ...request, text: '', canonicalText: '' };
    const call = async <T>(op: string, body: Record<string, unknown> = {}) =>
      (await transport('/agents/fork', { op, identity, ...body })) as T;
    const note = (text: string) =>
      postEphemeral(installation.slack, {
        channel: event.channel,
        user: sender,
        ...(request.rootTs === request.messageTs ? {} : { thread_ts: request.rootTs }),
        text,
      }).catch(() => log.warn('fork notice unconfirmed'));
    const logged = (what: string) =>
      log.info(`fork ${what} channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`);
    let state: ForkState | { hint: ForkHint };
    try {
      state = await call<ForkState | { hint: ForkHint }>('record', {
        text: event.text ?? '',
        hasFiles: Boolean(event.files?.length),
      });
    } catch (error) {
      // A new fork the agent refused for good stores nothing: the sender
      // learns why. Anything else is retried through Slack's redelivery.
      if (!(error instanceof NativeTransportRefusal) || !FORK_RECORD_REFUSALS.has(error.code))
        throw error;
      logged(`refused reason=${error.code}`);
      await note(forkRefusal(error.code, installation.identity.botUserId));
      return;
    }
    if ('hint' in state) {
      logged(`hint=${state.hint}`);
      await note(forkHint(state.hint, installation.identity.botUserId));
      return;
    }
    const source = {
      channel: event.channel,
      rootTs: request.rootTs,
      messageTs: request.messageTs,
      forkId: state.forkId,
      requester: sender,
      authorBotId: request.authorBotId ?? null,
    };
    const bot = installation.identity;
    /** A settled fork: the note, after a definite refusal's root is deleted. */
    const settle = async (failed: string, rootTs: string | null, cleared: boolean) => {
      logged(`settled fork_id=${source.forkId} reason=${failed}`);
      if (failed === 'destination_in_use') return note(FORK_IN_USE);
      if (rootTs && !cleared) {
        await deleteForkRoot(installation.slack, event.channel, rootTs);
        await call('fail', { phase: 'cleared', code: failed });
      }
      await note(forkRefusal(failed, installation.identity.botUserId));
    };
    /** Marks a definite refusal; true when the fork was admitted meanwhile. */
    const markFailed = async (code: string, found?: string) => {
      const marked = await call<
        | { outcome: 'admitted' }
        | { outcome: 'destination_in_use' }
        | { outcome: 'marked'; code: string; rootTs: string | null; cleared: boolean }
      >('fail', { phase: 'mark', code, ...(found ? { destinationRootTs: found } : {}) });
      if (marked.outcome === 'admitted') return true;
      if (marked.outcome === 'destination_in_use') await settle(marked.outcome, null, false);
      else await settle(marked.code, marked.rootTs, marked.cleared);
      return false;
    };
    /**
     * A definite failure stored without a root while this event's root was
     * posted (by this attempt or one before a crash): the agent freezes it on
     * the failed row unless a request uses it, so the settlement deletes it.
     */
    const rootless = (failed: string, stored: string | null) =>
      !stored && FORK_DEFINITE.has(failed);
    let rootTs = state.rootTs;
    if (state.runId === null) {
      if (state.failed) {
        const found = rootless(state.failed, state.rootTs)
          ? await findForkRoot(installation.slack, bot, source)
          : undefined;
        if (found) return void (await markFailed(state.failed, found));
        return settle(state.failed, state.rootTs, state.cleared);
      }
      if (state.authorization === 'unavailable') throw new Error('fork authorization unavailable');
      if (
        state.authorization === 'origin_revoked' ||
        state.authorization === 'authorization_revoked'
      ) {
        const found = rootTs ? undefined : await findForkRoot(installation.slack, bot, source);
        if (!(await markFailed(state.authorization, found))) return;
        rootTs ??= found ?? null;
      } else if (!rootTs) {
        // A stored fork may have posted its root before a crash: found by its metadata.
        const found = state.existing
          ? await findForkRoot(installation.slack, bot, source)
          : undefined;
        const posted = found ?? (await postForkRoot(installation.slack, source, prompt));
        const frozen = await call<{ rootTs: string | null; failed?: string; cleared?: boolean }>(
          'root',
          {
            destinationRootTs: posted,
          },
        );
        if (frozen.failed) {
          if (rootless(frozen.failed, frozen.rootTs))
            return void (await markFailed(frozen.failed, posted));
          return settle(frozen.failed, frozen.rootTs, frozen.cleared ?? false);
        }
        if (!frozen.rootTs) throw new Error('fork root unknown');
        // Defensive: another attempt froze its own root first. This one stays.
        if (frozen.rootTs !== posted)
          log.warn(`fork root kept after a lost race fork_id=${source.forkId} root_ts=${posted}`);
        rootTs = frozen.rootTs;
      }
    }
    // Only a first admission uses the sender's zone: a stored run is a duplicate.
    const timeZone =
      state.runId !== null || request.authorBotId
        ? undefined
        : await createNativeAgentAdapter({
            baseUrl,
            token,
            identity: bot,
            slack: installation.slack,
          }).timeZone(sender);
    const admit = () =>
      call<ForkHandle | ForkSettled>('admit', {
        ...(typeof event.action_token === 'string' ? { actionToken: event.action_token } : {}),
        ...(timeZone ? { timeZone } : {}),
      });
    let admitted: ForkHandle | ForkSettled;
    try {
      admitted = await admit();
    } catch (error) {
      if (!(error instanceof NativeTransportRefusal)) throw error;
      if (error.code === 'destination_in_use') return settle(error.code, null, false);
      if (!FORK_DEFINITE.has(error.code)) throw error;
      if (!(await markFailed(error.code))) return;
      admitted = await admit();
    }
    if ('settled' in admitted) return settle(admitted.settled, admitted.rootTs, admitted.cleared);
    if (!rootTs) throw new Error('fork root unknown');
    logged(
      `${admitted.duplicate ? 'duplicate' : 'admitted'} fork_id=${source.forkId} run_id=${admitted.runId}`,
    );
    void present(
      admitted,
      sender,
      {
        event: { type: 'app_mention', channel: event.channel, ts: rootTs, user: sender },
        installation,
      },
      { recover: Boolean(admitted.duplicate) },
    );
    if (state.sourceReplyTs) return;
    const linked =
      (await findForkLink(installation.slack, bot, source)) ??
      (await postForkLink(installation.slack, source, rootTs));
    await call('link', { sourceReplyTs: linked });
  }

  async function intake(
    event: MentionEvent,
    eventId: string | undefined,
    installation: Installation,
    expectedOwner?: string,
    anyParticipant = false,
    newThread = false,
  ) {
    if (stopping || !eventId) throw new Error('native intake unavailable');
    const decision = decideMention(event, installation.identity);
    if (decision.kind !== 'accept') throw new Error('native origin refused');
    const adapter = createNativeAgentAdapter({
      baseUrl,
      token,
      identity: installation.identity,
      slack: installation.slack,
    });
    /** Whom to tell when the result can't be shown: only a mention's writer. */
    const notify = newThread || expectedOwner ? undefined : decision.request.userId;
    const command = controlText(decision.request)
      .replace(botUserMention(installation.identity.botUserId), '')
      .trim();
    const threadCommand = newThread
      ? null
      : classifyChannelCommand(event.text ?? '', installation.identity.botUserId);
    if (threadCommand?.kind === 'fork')
      return fork(event, eventId, installation, decision.request, threadCommand.prompt);
    // A plan question is answered with planReply's text, never `command`:
    // that is display text and drops the bot's mention anywhere
    // (`Confirm plan <@bot>` must not confirm).
    try {
      if (isThreadCommand(threadCommand)) {
        const { outcome } = (await transport('/agents/thread-command', {
          ...decision.request,
          eventId,
          command: threadCommand.kind,
        })) as { outcome: ThreadCommandOutcome };
        const reply = threadCommandReply(
          threadCommand.kind,
          outcome,
          decision.request.userId,
          installation.identity.botUserId,
        );
        log.info(
          `thread command ${threadCommand.kind} outcome=${outcome} channel=${event.channel} event_id=${eventId}`,
        );
        if (reply && 'public' in reply) {
          // Only where the bot still is a member: with `chat:write.public`
          // Slack would accept the post in a public channel it has left.
          if (await botInChannel(installation.slack, event.channel))
            await installation.slack.webClient.chat
              .postMessage({
                channel: event.channel,
                thread_ts: decision.request.rootTs,
                text: reply.public,
              })
              .catch(() => log.warn('thread command confirmation unconfirmed'));
          else log.warn('thread command confirmation skipped: the bot is not in the channel');
        } else if (reply)
          await postEphemeral(installation.slack, {
            channel: event.channel,
            user: decision.request.userId,
            ...(outcome === 'top_level' ? {} : { thread_ts: decision.request.rootTs }),
            text: reply.private,
          }).catch(() => log.warn('thread command notice unconfirmed'));
        return;
      }
      const stop =
        !newThread &&
        decision.request.rootTs !== decision.request.messageTs &&
        watchControl(decision.request.text, installation.identity.botUserId);
      if (stop) {
        if (event.files?.length) throw new Error('native controls do not accept attachments');
        await transport(stop.accept === undefined ? '/agents/stop' : '/agents/accept', {
          ...decision.request,
          ...stop,
        });
        return;
      }
      if (!newThread && REQUEST_CONTROL.test(command)) {
        if (event.files?.length) throw new Error('native controls do not accept attachments');
        const bareContinue = /^continue$/i.test(command);
        const current = (await transport('/agents/thread', {
          ...decision.request,
          anyParticipant: true,
          control: bareContinue
            ? undefined
            : /^cancel$/i.test(command)
              ? 'task.cancel'
              : /^continue(?:\s|$)/i.test(command)
                ? 'task.steer'
                : 'task.read',
        })) as ThreadState;
        const who = { runId: current.runId, owner: current.owner, actor: current.requesterId };
        if (/^cancel$/i.test(command) && current.stoppedRunId) {
          await transport('/agents/cancel-stop', {
            ...decision.request,
            stoppedRunId: current.stoppedRunId,
          });
          return;
        }
        if (/^cancel$/i.test(command)) await adapter.cancel(who);
        else if (/^continue(?:\s|$)/i.test(command)) {
          // The suspended tool decides what answers it, so it is read first.
          const inspected = (await adapter.inspect(who)) as {
            actions?: Array<{ action: string }>;
            suspended?: { toolCallId: string; tool?: ThreadState['questionTool'] };
          };
          // A failed or cancelled run can retain its suspended snapshot. A live
          // question still takes precedence while its Slack notice is in flight.
          const withdrawn = inspected.actions?.some(
            ({ action }) => action === 'cancel' || action === 'notice:failure',
          );
          const suspended = withdrawn ? undefined : inspected.suspended;
          if (!suspended && bareContinue) {
            const handle = (await transport('/agents/resume-stop', {
              ...decision.request,
              ...(event.action_token ? { actionToken: event.action_token } : {}),
              eventId,
            })) as { runId: string; owner: string; actor: string };
            void present(handle, handle.actor, { event, installation }, { notify });
            return;
          }
          if (!suspended) throw new Error('no native question awaits an answer');
          // A plan question is decided on the reply as Slack delivered it,
          // never on the text after `continue` (`continue Confirm plan` is
          // feedback, and a bare `continue` too), and answered as the replier
          // this control admitted: the agent's resume authorization decides
          // whether they may confirm. An ordinary question takes the text
          // after `continue`, which must not be empty.
          if (bareContinue && !current.requester) {
            // A stop belongs to its original requester even after ownership
            // changes. Steering the current owner's question has its own grant.
            const allowed = (await transport('/agents/thread', {
              ...decision.request,
              anyParticipant: true,
              control: 'task.steer',
            })) as ThreadState;
            if (allowed.owner !== current.owner) throw new Error('thread owner changed');
          }
          const plan = suspended.tool === 'propose_plan';
          const reply = plan
            ? planReply(decision.request)
            : command.slice('continue'.length).trim();
          if (reply === undefined) throw new PlanReplyRefusal();
          if (!reply) throw new Error('native continuation requires an answer');
          await adapter
            .resume({
              ...who,
              ...(plan ? { actor: decision.request.userId } : {}),
              toolCallId: suspended.toolCallId,
              answer: reply,
              via: 'reply',
            })
            .catch((error: unknown) => {
              // The presentation below posts why, once, and ends the question.
              if (!questionExpired(error)) throw error;
              log.info(
                `question answer refused reason=${QUESTION_EXPIRED} run_id=${current.runId} message_ts=${event.ts}`,
              );
            });
        }
        // `continue` resumed a segment; `status` and `cancel` join a running presentation.
        const resumed = /^continue/i.test(command);
        void present(
          current,
          who.actor,
          { event, installation },
          {
            fresh: resumed,
            react: resumed,
            notify,
          },
        );
      } else if (
        !newThread &&
        // Only a reply in a thread can answer its question.
        decision.request.messageTs !== decision.request.rootTs &&
        // A mention-only reply is a reply too: on a pending plan it is feedback.
        (command || decision.request.text.trim()) &&
        !event.files?.length &&
        (await answerPendingPlan(decision.request, event, installation))
      ) {
        return;
      } else {
        const start = () =>
          adapter.mention(event, eventId, expectedOwner, anyParticipant, newThread);
        const accepted = (await start().catch(async (error: unknown) => {
          // Slack may deliver the mention that adds the bot to a channel
          // before the join that turns the channel on. The refused request
          // stored nothing, so it is sent once more after that join.
          if (
            newThread ||
            expectedOwner ||
            !(error instanceof NativeAgentRefusal && error.code === 'authorization_revoked') ||
            !(await commands.joins.turnedOn(installation.identity.teamId, event.channel))
          )
            throw error;
          log.info(`mention sent again after the join event_id=${eventId}`);
          return start();
        })) as {
          runId: string;
          owner: string;
          duplicate?: boolean;
          steered?: boolean;
          /** A comment digest command's fixed answer (`CODING_MR_DIGESTS=on`): no run. */
          reply?: unknown;
        };
        if (typeof accepted.reply === 'string') {
          await postInThread(
            installation,
            event.channel,
            decision.request.rootTs,
            accepted.reply,
            'digest command reply',
          );
          return;
        }
        if (accepted.steered) {
          log.info(
            `native correction ${accepted.duplicate ? 'duplicate' : 'accepted'} event_id=${eventId} run_id=${accepted.runId}`,
          );
          await addReaction(installation.slack, {
            channel: event.channel,
            timestamp: decision.request.messageTs,
            name: 'eyes',
          }).catch(() => log.warn('correction indication unavailable'));
          return;
        }
        // Slack redelivers an event it saw unacknowledged; the service returns
        // the admitted run, and presentation joins it.
        if (accepted.duplicate)
          log.info(`native mention duplicate event_id=${eventId} run_id=${accepted.runId}`);
        void present(
          accepted,
          decision.request.userId,
          { event, installation },
          { recover: Boolean(accepted.duplicate), notify },
        );
      }
    } catch (error) {
      // A fork's new thread whose fork failed for good: its root awaits
      // deletion, and nothing is said there.
      if (
        (error instanceof NativeAgentRefusal || error instanceof NativeTransportRefusal) &&
        error.code === 'fork_failed'
      ) {
        log.info(
          `request refused reason=fork_failed channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
        );
        return;
      }
      const budget = budgetRefusal(error);
      if (budget) {
        log.info(
          `request refused reason=${(error as NativeAgentRefusal).code} channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
        );
        await postInThread(
          installation,
          event.channel,
          decision.request.rootTs,
          budget,
          'budget notice',
        );
        return;
      }
      if (
        error instanceof NativeTransportRefusal &&
        error.code === 'thread_owner_required' &&
        !botUserMention(installation.identity.botUserId).test(decision.request.text)
      )
        return;
      // Nobody asked the bot: an unmentioned reply stays silent, as when muted.
      if (expectedOwner && inputRecordRefusal(error)) {
        log.info(
          `automatic reply refused reason=${INPUT_RECORD_UNCONFIRMED} channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
        );
        return;
      }
      if (newThread) {
        if (!(error instanceof NativeAgentRefusal) || error.code === 'native_agent_fenced')
          throw error;
        log.info(
          `new thread not started reason=${error.code} channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
        );
        return;
      }
      if (expectedOwner && !REQUEST_CONTROL.test(command) && error instanceof NativeAgentRefusal) {
        log.info(
          `automatic reply refused reason=${error.code} channel=${event.channel} message_ts=${event.ts} event_id=${eventId}`,
        );
        if (error.code === 'automatic_replies_disabled' || error.code === 'thread_muted') return;
        const feedback: Record<string, string> = {
          task_busy:
            'A run is active in this thread. Mention me to add to it, or reply `stop` to stop it and its CI watch.',
          thread_requires_explicit_control:
            'A question is waiting in this thread. Answer it or reply `stop`.',
          ...UNAVAILABLE_NOTICES,
        };
        if (!anyParticipant && feedback[error.code])
          await postInThread(
            installation,
            event.channel,
            decision.request.rootTs,
            feedback[error.code]!,
            'busy reply notice',
          );
        else if (
          !anyParticipant ||
          ['origin_revoked', 'authorization_revoked'].includes(error.code)
        )
          await refuse(
            installation,
            event.channel,
            decision.request.userId,
            decision.request.rootTs,
            error.code === 'thread_requires_explicit_mention'
              ? 'Mention me to continue: at this point I act in this thread only on messages that mention me.'
              : undefined,
          );
        return;
      }
      // Ephemeral refusal is outside durable result delivery. It never claims
      // acceptance or retries a model/tool/send. Contents carry no raw errors.
      await refuse(
        installation,
        event.channel,
        decision.request.userId,
        decision.request.rootTs,
        error instanceof PlanReplyRefusal
          ? PLAN_REPLY_REFUSED
          : error instanceof NativeTransportRefusal && error.code === 'specify_task_project'
            ? 'Specify one project with `close the MR for <project>`, or use `close the MRs` for every task merge request in this thread.'
            : error instanceof NativeTransportRefusal && error.code === 'no_task_merge_request'
              ? 'No task merge request matches that request in this thread.'
              : refusalNotice(error),
      );
    }
  }
}

export async function runNativeAdapter(env: NodeJS.ProcessEnv) {
  const current: { handle?: Awaited<ReturnType<typeof startNativeAdapter>> } = {};
  let stopping = false;
  const abort = new AbortController();
  const shutdown = () => {
    stopping = true;
    abort.abort();
    void current.handle?.close().catch(() => {
      process.exitCode = 1;
    });
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, shutdown);
  const handle = await startNativeAdapter(env, abort.signal);
  current.handle = handle;
  if (stopping) await handle.close();
}
