import type { ComparisonAnchor } from '../domain/publication/ci-watch.js';
import type { PublicationItem } from '../domain/publication/requirements.js';
import { DEFAULT_LENGTH_RETRIES, outputBudget } from './output-budget.js';
import type { ToolsInput } from '@mastra/core/agent';
import { isRequesterId } from '../domain/authorization/trusted-bot-sender.js';
import { modelOffersWebSearch, providerSearchEnabled } from '../mastra/tools/provider-search.js';
import { nativeCodeModeTools } from '../mastra/tools/code-mode.js';
import { createExploreBinding } from '../mastra/tools/coding.js';
import { createSandboxBinding } from '../mastra/tools/sandbox.js';
import type { RulesMessage } from '../mastra/runtime/context-budget.js';
import { channelToolGranted } from './tool-grant.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { nativeAgentOperations, readNativeRun } from '../mastra/runtime/inspection.js';
import { createNativeRuntime } from '../mastra/runtime/agent.js';
import { runNativeSegment } from '../mastra/runtime/segment.js';
import { answerSteps } from '../mastra/agents/shared.js';
import {
  CANCEL_NOTICE,
  noAnswerNotice,
  RETRY_HINT,
  transitionReply,
  STOPPED_NO_ANSWER,
} from '../domain/delivery/replies.js';
import { segmentFinishReason } from '../mastra/observability.js';
import { createReadServiceTools } from '../mastra/tools/read-services.js';
import { createWebAccess, DEFAULT_WEB_LOOKUP_TAINT_MODE } from './web-access.js';
import { peopleTexts, personLinkTexts } from './web-provenance.js';
import { buildTaskKey, MAX_RESUME_ANSWER_CHARS } from '../contracts/protocol.js';
import {
  botUserMention,
  unescapeEntities,
  withoutAttribution,
} from '../contracts/slack-message-content.js';
import { classifyChannelCommand } from '../contracts/channel-commands.js';
import { planReplyFeedback } from '../contracts/plan-confirmation.js';
import { parseTaskKey, SLACK_TS_PATTERN, type TaskIdentity } from '../contracts/task-key.js';
import { SLACK_READ_TS, type SlackThreadContext } from '../contracts/slack-messages.js';
import { ACTION_TOKEN_SHAPE } from '../integrations/slack/slack-api-adapter.js';
import { createActionTokenMemory } from './action-tokens.js';
import {
  ineligibleInput,
  nativeInputDescriptors,
  NATIVE_INPUT_VERSION,
  NATIVE_PDF_PAGE_TOKENS,
  NATIVE_VIDEO_TYPES,
} from '../domain/files/native-inputs.js';
import {
  selectInputs,
  skippedInput,
  withSkippedInputs,
  type InputSkip,
} from '../domain/files/thread-inputs.js';
import type { SlackFileDescriptorDto } from '../contracts/dto.js';
import {
  knownTimeZone,
  withForkContext,
  withRequestContext,
  withThreadContext,
} from '../integrations/slack/message-client.js';
import {
  nativeInputMessage,
  nativeInputParts,
  NativeInputSkip,
  pdfPages,
  videoDescription,
  type ShownInput,
} from '../mastra/runtime/native-inputs.js';
import {
  coordinatorAdminSnapshot,
  coordinatorRunConfiguration,
  type CoordinatorConfig,
  resolveChannelModel,
  type RunPhase,
} from './configuration/config.js';
import { evaluateAuthorization, parseAuthorizationPolicy } from '../domain/authorization/policy.js';
import { skillContentDigest } from '../contracts/skills.js';
import { createLoadSkillTool } from '../mastra/tools/skills.js';
import { ConfigUnavailable } from '../contracts/config-unavailable.js';
import { fixConfigRefusal } from './configuration/native-configuration.js';
import { AuthorityDenied, CoordinatorError } from './errors.js';
import { BUDGET_HANDOFF_ACTION, BUDGET_REFUSALS, budgetRefusalText } from './budget-check.js';
import type {
  IdentityRow,
  NativeAgentInput,
  NativeAgentOptions,
  NativeAgentSender,
  SearchRun,
} from './agent-options.js';
import {
  MAX_REQUEST_CHARS,
  atMostEvery,
  fail,
  digest,
  notSent,
  reason,
  underTaskLock,
} from './agent-support.js';
import {
  cancelCurrentRun,
  createNativeAgentStorage,
  hasPublication,
  hasUncertainPublication,
  planCancelled,
  retryableFix,
} from '../infrastructure/storage/agent-storage.js';
import { createNativeAgentAuthority } from './agent-authority.js';
import {
  confirmedStopPublications,
  createNativeAgentDelivery,
  noticeOperationId,
  withdrawQuestion,
} from './agent-delivery.js';
import { changeTaskMrState } from '../domain/publication/task-mr-state.js';
import { listIntents, readIntent } from '../domain/publication/publisher.js';
import { recordRunInput } from '../domain/publication/requirements.js';
import {
  fixEventId,
  recordStop,
  listPending,
  readStops,
  stopsWatch,
  readWatch,
  type WatchStop,
  type WatchThread,
  fixRunSlug,
  type CiWatch,
  type PendingWatch,
} from '../domain/publication/ci-watch.js';
import {
  readPlanConfirmation,
  type PlanConfirmation,
  handoffEventId,
  handoffPlanningRun,
  isHandoffEvent,
  routedFrom,
  routeEventId,
} from '../domain/sandbox/plan.js';
import { renderPlanForImplementer } from '../domain/sandbox/plan-contract.js';
import {
  PUBLICATION_UPDATING_REFUSAL,
  PublicationRefusal,
} from '../domain/publication/publication-record.js';
import {
  CONTINUATION_NOTICE,
  CONTINUATION_PROMPT,
  CONTINUATION_REFUSED,
  continuationEventId,
  continuedRun,
  MAX_CONTINUATIONS,
  PREEMPTED,
} from '../domain/continuation.js';
import {
  readRouteHandoff,
  removeRouteHandoff,
  routedPrompt,
  ROUTED_PROMPT_MAX,
  writeRouteHandoff,
} from '../domain/sandbox/route.js';
import {
  CHANGE_OFFER,
  changeEventId,
  changePrompt,
  isChangeEvent,
} from '../domain/sandbox/change.js';
import { offerChangeTool } from '../mastra/tools/offer-change.js';
import { channelWebhooksTool } from '../mastra/tools/channel-webhooks.js';
import { channelSchedulesTool } from '../mastra/tools/channel-schedules.js';
import { startChannelRunPoller } from './channel-runs.js';
import { workspacePaths } from '../infrastructure/storage/workspace-paths.js';
import { isModelEffort, sameModelConversation } from '../contracts/model-catalog.js';
import {
  isReanswerOption,
  reanswerLabel,
  reanswerPrompt,
  reanswerTargets,
  type ReanswerOption,
  type ReanswerTarget,
} from './reanswer.js';
import {
  cleanNote,
  FEEDBACK_NOTE_MAX,
  isFeedbackReason,
  type FeedbackReason,
} from '../contracts/answer-feedback.js';
import type { CiWatchHooks, FixAdmission, PublishedMergeRequest } from './bindings/ci-watch.js';
import type { MergeRequestStatusHooks } from './bindings/mr-status.js';
import type { MergeRequestDigestHooks, MergeRequestDigests } from './bindings/mr-digests.js';
import { parseMrDigestCommand } from '../contracts/mr-digest-command.js';
import { DIGEST_REPLIES } from '../domain/publication/mr-digest.js';
import type { MergeRequestKey, MergeRequestRow } from '../infrastructure/storage/merge-requests.js';
import type { MergeRequestInputs } from '../domain/publication/mr-status.js';
import type { SandboxProvider } from '../infrastructure/sandbox/provider.js';
import { createRunStatus, RUN_STATUS_START, toolStatus } from '../domain/delivery/run-status.js';
import type { RunChecklist } from '../contracts/run-status.js';
import { createUpdateStepsTool, type ChecklistOwner } from '../mastra/tools/update-steps.js';
import { publicationLine } from '../domain/delivery/long-answer.js';
import {
  gitlabReplyText,
  mentionEventId,
  mentionNoteOf,
  mentionRefusalReply,
  mentionRunReply,
  type GitlabMention,
} from '../domain/publication/mentions.js';
import {
  MENTION_AUTHORITY_CODE,
  presentMentionRun,
  sendMentionReply,
  type GitlabMentionHooks,
  type MentionAdmission,
} from './bindings/gitlab-mentions.js';
import {
  claimMentionReply,
  releaseMentionReply,
  settleMention,
  unsentMentionRuns,
} from '../infrastructure/storage/gitlab-mentions.js';
import { readMergeRequest, threadMergeRequests } from '../infrastructure/storage/merge-requests.js';
import {
  DEFINITE_FORK_FAILURES,
  DESTINATION_IN_USE,
  forkContextLoaded,
  forkEventId,
  forkFailedThread,
  forkId,
  forkOfThread,
  forkSourceEventId,
  freezeForkRoot,
  readFork,
  settledFork,
  type ForkRow,
} from '../infrastructure/storage/forks.js';
import { GitlabNotSentError } from '../domain/publication/publish-project.js';
import type { MentionRefusal } from '../integrations/gitlab/gitlab-operations.js';
import {
  FOLLOWUP_GRACE_MS,
  FOLLOWUP_PENDING_MAX,
  followupEventId,
  followupId,
  followupPrompt,
  followupSchedule,
  nextOccurrence,
  slackDate,
  type FollowupRequest,
  slackTime,
} from '../domain/followup.js';
import { followupTool } from '../mastra/tools/followup.js';
import {
  correctionQueue,
  LATE_CORRECTION,
  type CorrectionQueue,
} from '../mastra/runtime/corrections.js';

/** An admitted execution of this process, from admission until it settles. */
const FINAL_ANSWER_MS = 90_000;
const INPUT_RECHECK_MS = 60_000;

type ActiveRun = {
  abort(): Promise<void>;
  completion?: Promise<unknown>;
  corrections: CorrectionQueue;
  run: IdentityRow;
  preempted?: boolean;
  streaming?: boolean;
  settled?: boolean;
  publishing?: boolean;
};
type RunInput =
  | { prompt: string; skipped?: InputSkip[] }
  | { answer: string; toolCallId: string; via?: 'button' | 'reply' };
/** How often the coding store's retention pass runs. */
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
/** How often the sandbox lifecycle's sweep runs (the idle TTL is at least 60 s). */
const SANDBOX_SWEEP_INTERVAL_MS = 60 * 1000;
const FENCE_DURATION_MS = 900_000;
const FOLLOWUP_PASS_MS = 60 * 1000;
const FOLLOWUP_ENDING_REFUSALS = new Set([
  'origin_revoked',
  'authorization_revoked',
  'followup_coding_thread',
]);
/** Refusals of a fix run's admission that a later pass may not meet: the thread is busy. */
/** Appended to a watch's report that withdrew its fix run's question. */
const FIX_QUESTION_WITHDRAWN =
  "The fix run's open question is withdrawn; a new request in this thread starts fresh.";
/** A mention run's checkout held unpublished changes: its reply is the fixed `unavailable` refusal. */
const MENTION_UNAVAILABLE = 'gitlab-mention-unavailable';
const FIX_BUSY = new Set([
  'task_busy',
  'native_capacity',
  'native_agent_closing',
  'native_agent_fenced',
  'thread_requires_explicit_control',
  // A publication since the pass read the watch: the next pass judges the new one.
  'ci_watch_superseded',
  // The current owner's answer awaits its presentation.
  'answer_presentation_pending',
]);

/** `!mute`, `!unmute` and `!restart`: the thread commands the agent handles. */
export type ThreadCommandKind = 'mute' | 'unmute' | 'restart';

/** `!fork`'s operations on its `forks` row (`POST /agents/fork`). */
export type ForkOperation = 'record' | 'root' | 'admit' | 'link' | 'fail';
/** A `!fork` whose prompt starts with a channel: forking elsewhere is not supported. */
const FORK_LEADING_CHANNEL = /^\s*<#([CG][A-Z0-9]+)(?:\|[^>\n]*)?>(?:\s|$)/;

/** A button's run (Resume, Create MR) is ordered at the click; its Slack authority still names
 * the requester's original message. A scheduled follow-up has no new requester action. */
function requesterPosition(input: NativeAgentInput) {
  return (input.retryMessageTs || input.changeOf || input.reanswerOf) && input.contextThrough
    ? input.contextThrough
    : input.messageTs;
}

/** A typed `continue` must be newer than both the stop and the requester's latest message. */
function staleResume(messageTs: string, stop: { accepted: NativeAgentInput; stopped_ts: string }) {
  return (
    !SLACK_TS_PATTERN.test(messageTs) ||
    Number(messageTs) <= Math.max(Number(requesterPosition(stop.accepted)), Number(stop.stopped_ts))
  );
}

const REANSWER_OFFER = 'reanswer-offer';
const REANSWER_MODEL = 'reanswer-model:';
interface Reanswer {
  answerRunId: string;
  option: ReanswerOption;
  reason: FeedbackReason;
  note: string;
}
export const reanswerEventId = (answerRunId: string) => `reanswer:${answerRunId}`;

function foreignPress(input: NativeAgentInput) {
  return (
    input.reanswerBy !== undefined &&
    (input.reanswerBy !== input.userId || Boolean(input.authorBotId))
  );
}

/** Thin single-process application boundary. Mastra owns execution and suspension.
 * App admission receipts prohibit repeating an ambiguous start/resume/send. Native
 * recovery is off: a dead process needs a new explicit request, never a replay. */
/**
 * The request as the run's model gets it, with the Slack channel's name and
 * the current time. A mention run's names no Slack channel: its model writes
 * to GitLab.
 */
export function modelRequest(
  request: string,
  channelName: string | null,
  mention: boolean,
  now: Date,
  timeZone?: string,
): string {
  return withRequestContext(request, mention ? null : channelName, now, timeZone);
}

/**
 * Whether a Slack message (`message`) steers the thread's active run
 * (`current`) into its correction queue: only from the run's requester (and
 * sending bot), and with `expectedOwner` only into that owner's read-only
 * answer run. Never into a mention run: its conversation and its GitLab
 * reply take no Slack text. Decided before a correction is recorded or
 * acknowledged.
 */
export function steersInto(
  current: Pick<IdentityRow, 'owner' | 'accepted'>,
  message: Pick<IdentityRow, 'accepted'>,
  expectedOwner?: string,
): boolean {
  return (
    current.accepted.mention === undefined &&
    current.accepted.userId === message.accepted.userId &&
    (current.accepted.authorBotId ?? null) === (message.accepted.authorBotId ?? null) &&
    (expectedOwner === undefined ||
      (current.owner === expectedOwner &&
        current.accepted.readOnly === true &&
        current.accepted.phase === undefined))
  );
}

export function createNativeAgentService(options: NativeAgentOptions) {
  const receipts = createNativeAgentStorage(options.pool);
  const {
    taskLock,
    unlock,
    row,
    stopped,
    admit,
    recordModel,
    recordLoadedSkill,
    listLoadedSkills,
    webAccessState,
    recordWebAccess,
    threadMuted,
    threadSeenThrough,
    recordThreadSeen,
    recordForkContext,
    inputReceipts,
    sequence,
    publicationReceipts,
    publicationGate,
    retain,
  } = receipts;
  const authority = createNativeAgentAuthority(options, receipts);
  const {
    authorize,
    authorizeSkill,
    authorizeInputSource,
    definition,
    inputIdentity,
    checkInputs,
  } = authority;
  const active = new Map<string, ActiveRun>();
  const carried = new Map<string, string[]>();
  const actionTokens = createActionTokenMemory();
  /** Threads (workspace IDs) with a registered run; retention never removes them. */
  const running = new Map<string, number>();
  /**
   * Runs that hand their thread to the coding model once they end: a
   * confirmed plan (the plan's text) or an early route (its handoff is on
   * the coding store).
   */
  const handoffs = new Map<
    string,
    { kind: 'plan'; model: string; plan: string } | { kind: 'route'; model: string }
  >();
  const pending = new Set<Promise<unknown>>();
  let settledWork = 0;
  let closing = false;
  let lease: { owner: string; epoch: string; expiresAt: number } | undefined;
  function liveLease(now = performance.now()) {
    if (lease && lease.expiresAt <= now) lease = undefined;
    return lease;
  }
  function admissionRefusal() {
    if (closing) return 'native_agent_closing';
    if (liveLease()) return 'native_agent_fenced';
    return null;
  }
  const retention = options.coding?.sweep
    ? setInterval(() => {
        void options.coding!.sweep!((id) => running.has(id)).catch((error) =>
          options.log.warn(`workspace retention failed reason=${reason(error)}`),
        );
      }, RETENTION_INTERVAL_MS)
    : undefined;
  retention?.unref();
  // Sandbox mode: idle TTL, park TTL, parked limit and stale intents; with
  // publication, the pipeline watch and then the task-completion sweep.
  const sandboxRuntime = options.coding?.sandbox;
  const completeTasks = options.coding?.completeTasks?.bind(options.coding);
  const ciWatch = options.coding?.watch;
  const afterSweep =
    ciWatch || completeTasks
      ? async (provider: SandboxProvider) => {
          // The pass never throws; the sweep runs after it in any case.
          if (ciWatch) await watchPass(ciWatch);
          await completeTasks?.(provider, (id) => running.has(id));
        }
      : undefined;
  // Without a sandbox the watch still runs: it reports an ended watch, so its
  // record goes and retention can remove the workspace; fix admission waits for
  // the sandbox.
  const watchOnly = ciWatch ? () => watchPass(ciWatch) : undefined;
  /**
   * The pipeline watch, then (`CODING_MR_STATUS=on`) the status pass, then
   * (`CODING_MR_MENTIONS=on`) the mention pass, then (`CODING_MR_DIGESTS=on`)
   * the digest pass. Never throws.
   */
  async function watchPass(watch: NonNullable<typeof ciWatch>) {
    await watch.poller.pass(watchHooks()).catch((error: unknown) => {
      options.log.warn(`ci watch pass failed reason=${reason(error)}`);
    });
    // A fence or a close during the watch's reads: no status pass starts.
    if (!watch.status || admissionRefusal()) return;
    await watch.status.pass(mergeRequestHooks()).catch((error: unknown) => {
      options.log.warn(`mr status pass failed reason=${reason(error)}`);
    });
    if (watch.mentions && !admissionRefusal())
      await watch.mentions.pass(gitlabMentionHooks()).catch((error: unknown) => {
        options.log.warn(`gitlab mention pass failed reason=${reason(error)}`);
      });
    if (!watch.digests || admissionRefusal()) return;
    await watch.digests.pass(mergeRequestDigestHooks()).catch((error: unknown) => {
      options.log.warn(`mr digest pass failed reason=${reason(error)}`);
    });
  }
  const sandboxSweep = sandboxRuntime
    ? setInterval(() => {
        if (!admissionRefusal()) track(sandboxRuntime.pass(afterSweep, watchOnly));
      }, options.sandboxSweepMs ?? SANDBOX_SWEEP_INTERVAL_MS)
    : undefined;
  sandboxSweep?.unref();
  let followupPass: Promise<void> | undefined;
  const followupSend = options.followups ? options.send : undefined;
  const followupTimer = followupSend
    ? setInterval(() => {
        if (admissionRefusal() || followupPass) return;
        followupPass = track(
          fireFollowups(followupSend).catch((error: unknown) =>
            options.log.warn(`native followup pass failed reason=${reason(error)}`),
          ),
        ).finally(() => {
          followupPass = undefined;
        });
      }, options.followupPassMs ?? FOLLOWUP_PASS_MS)
    : undefined;
  followupTimer?.unref();
  let channelRuns = 0;
  let admissions = 0;
  const stopChannelRuns = options.channelRuns
    ? startChannelRunPoller(
        options,
        options.channelRuns,
        options.webhooks ? ['webhook', 'schedule'] : ['schedule'],
        () => admissionRefusal() !== null,
        (work, settles = true) => {
          if (!settles) {
            channelRuns++;
            const ended = () => {
              channelRuns--;
            };
            void work.then(ended, ended);
          }
          return track(work, settles);
        },
      )
    : undefined;
  function track<T>(work: Promise<T>, settles = true): Promise<T> {
    pending.add(work);
    const settled = () => {
      if (pending.delete(work) && settles) settledWork++;
    };
    void work.then(settled, settled);
    return work;
  }
  function accept<T>(work: () => Promise<T>): Promise<T> {
    const refusal = admissionRefusal();
    if (refusal) return Promise.reject(new CoordinatorError(503, refusal));
    // Register admissions before asynchronous preparation, including work that
    // has not yet obtained a native stream when shutdown begins.
    admissions++;
    return track(
      Promise.resolve()
        .then(work)
        .finally(() => {
          admissions--;
        }),
    );
  }
  function preemptable(handle: ActiveRun) {
    const { accepted, run_id: runId, task_key: taskKey } = handle.run;
    return (
      options.coding?.mode === 'sandbox' &&
      !!options.send &&
      !handle.settled &&
      !handoffs.has(runId) &&
      !accepted.mention &&
      !accepted.readOnly &&
      fixRunSlug(accepted.eventId) === null &&
      !followupId(accepted.eventId) &&
      (accepted.phase === 'planning' || accepted.phase === 'coding' || codingThread(taskKey))
    );
  }
  async function preemptRun(handle: ActiveRun) {
    const { run_id: runId, accepted } = handle.run;
    while (!handle.streaming && active.get(runId) === handle)
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (active.get(runId) !== handle) return;
    handle.preempted = true;
    try {
      await options.pool.query(
        'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [runId, PREEMPTED, accepted.userId],
      );
    } catch (error) {
      handle.preempted = false;
      options.log.warn(`native run not preempted run_id=${runId} reason=${reason(error)}`);
      return;
    }
    while (handle.publishing) await new Promise((resolve) => setTimeout(resolve, 100));
    options.log.info(`native run preempted run_id=${runId}`);
    await handle.abort();
  }
  async function continuationPending(runId: string) {
    const { rows } = await options.pool.query(
      `SELECT 1 FROM native_agents.actions p WHERE p.run_id=$1 AND p.action=$2
          AND NOT EXISTS (SELECT 1 FROM native_agents.actions x WHERE x.run_id=$1 AND x.action=$3)`,
      [runId, PREEMPTED, CONTINUATION_REFUSED],
    );
    return rows.length > 0;
  }
  let preempting: Promise<unknown> | undefined;
  function preempt() {
    closing = true;
    return (preempting ??= Promise.allSettled(
      [...active.values()].filter(preemptable).map(preemptRun),
    ));
  }
  /** The thread messages the model conversation has not seen. `seen` says
   * whether the conversation holds the thread up to this request once its
   * segment finishes. Context only: an unavailable read leaves the request as
   * it is, and the next request reads the same range again. */
  async function threadContext(
    r: IdentityRow,
    conversation: { epoch: string },
    request: string,
    signal: AbortSignal,
  ): Promise<{
    seen: boolean;
    forkSeen?: boolean;
    attachments?: SlackThreadContext['attachments'];
    request: string;
    /** Texts of the people's (not bots' or own) messages the model gets, for their links. */
    people?: string[];
  }> {
    if (!options.messages) return { seen: false, request };
    // A forked thread's model conversation gets the earlier thread once, ahead of its own.
    const fork = await forkContext(r, conversation, signal);
    const prompt = fork ? fork.request(request) : request;
    const forkSeen = fork?.seen ?? false;
    const forkPeople = fork?.people ?? [];
    const through = r.accepted.contextThrough;
    if ((through ?? r.accepted.messageTs) === r.accepted.rootTs)
      return { seen: true, forkSeen, request: prompt, people: forkPeople };
    const position = requesterPosition(r.accepted);
    const after = await threadSeenThrough(r, conversation, position);
    try {
      const { attachments, ...context } = await options.messages.thread(
        r.accepted,
        after,
        signal,
        through,
      );
      return {
        // A bounded click read can omit messages on either side of the
        // original Slack source. Leave them eligible for the next turn.
        seen: position === r.accepted.messageTs || (!context.truncated && context.omitted === 0),
        forkSeen,
        attachments,
        request: context.messages.length ? withThreadContext(prompt, context, after) : prompt,
        people: [...forkPeople, ...peopleTexts(context.messages)],
      };
    } catch {
      signal.throwIfAborted();
      options.log.warn(`native thread context unavailable run_id=${r.run_id}`);
      return { seen: false, forkSeen, request: prompt, people: forkPeople };
    }
  }
  /**
   * A forked thread's source: the earlier thread up to the `!fork` message,
   * read as the fork's requester, for the first request of each model
   * conversation (`fork-context:<epoch>`). Untrusted background; its files
   * are never attached. An unavailable read says so and is tried again on
   * the next request.
   */
  async function forkContext(r: IdentityRow, conversation: { epoch: string }, signal: AbortSignal) {
    const fork = await forkOfThread(options.pool, r.task_key);
    if (!fork || !options.messages) return undefined;
    if (await forkContextLoaded(options.pool, r.task_key, conversation.epoch)) return undefined;
    try {
      const { messages, omitted, truncated } = await options.messages.thread(
        {
          installationId: r.accepted.installationId,
          teamId: r.accepted.teamId,
          channelId: r.accepted.channelId,
          rootTs: fork.source_root_ts,
          messageTs: fork.source_message_ts,
          userId: fork.requester,
          authorBotId: fork.author_bot_id,
        },
        null,
        signal,
      );
      const context = { messages, omitted, truncated };
      return {
        seen: true,
        people: peopleTexts(messages),
        request: (request: string) =>
          messages.length ? withForkContext(request, context) : request,
      };
    } catch {
      signal.throwIfAborted();
      options.log.warn(`native fork context unavailable run_id=${r.run_id}`);
      return {
        seen: false,
        people: [] as string[],
        request: (request: string) =>
          `${request}\n\nBackground from the earlier thread is unavailable.`,
      };
    }
  }
  const tokenOwner = (r: IdentityRow) => ({
    taskKey: r.task_key,
    userId: r.accepted.userId,
    authorBotId: r.accepted.authorBotId,
  });
  function searchRun(r: IdentityRow, input: RunInput): SearchRun | undefined {
    // A follow-up runs long after its request: the requester's search permission isn't its own.
    if (followupId(r.accepted.eventId) || foreignPress(r.accepted)) return undefined;
    const owner = tokenOwner(r);
    const remembered = actionTokens.recall(owner);
    if (!remembered) return undefined;
    const source =
      'prompt' in input && remembered.messageTs === r.accepted.messageTs ? 'request' : 'thread';
    const age = () => Math.round((Date.now() - remembered.receivedAt) / 1000);
    options.log.info(`native search token run_id=${r.run_id} source=${source} age_s=${age()}`);
    return {
      actionToken: remembered.token,
      searched(outcome) {
        options.log.info(
          `native slack search run_id=${r.run_id} token=${source} age_s=${age()} outcome=${outcome}`,
        );
        if (outcome === 'action_token_invalid') actionTokens.forget(owner, remembered.token);
      },
    };
  }
  async function execute(
    r: IdentityRow,
    input: RunInput,
    handle: ActiveRun,
    started: () => void,
    lock: PoolClient,
  ) {
    // Runs before the first await, so a cancellation during preparation aborts it.
    const signal = new AbortController();
    handle.abort = async () => {
      signal.abort();
    };
    /** Ends the run's hold on its sandbox; the run's last step. */
    let closeCoding: (() => void) | undefined;
    let configRefused = false;
    try {
      const run = () =>
        executeRun(r, input, handle, started, signal, lock, (close) => {
          closeCoding = close;
        });
      if (!fixRunSlug(r.accepted.eventId)) return await run();
      return await fixConfigRefusal.run(() => {
        configRefused = true;
      }, run);
    } finally {
      closeCoding?.();
      if (configRefused) {
        try {
          await lock.query('BEGIN');
          await lock.query("SET LOCAL statement_timeout = '2s'");
          await lock.query(
            "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'fix-config-refusal',$2) ON CONFLICT DO NOTHING",
            [r.run_id, r.accepted.userId],
          );
          await lock.query('COMMIT');
        } catch (error) {
          await lock.query('ROLLBACK').catch(() => {});
          options.log.warn(
            `could not save config refusal marker run_id=${r.run_id} reason=${reason(error)}`,
          );
        }
      }
    }
  }
  async function executeRun(
    r: IdentityRow,
    input: RunInput,
    handle: ActiveRun,
    started: () => void,
    signal: AbortController,
    lock: PoolClient,
    onCodingClose: (close: () => void) => void,
  ) {
    await stopped(r);
    const cfg = await authorize(r, 'task.start');
    const current = coordinatorRunConfiguration(cfg, r.accepted.teamId, r.accepted.channelId);
    const trusted = await definition(r.accepted, cfg);
    // Settings apply to new requests only. Settings changed before a segment is
    // admitted require a fresh request (the failure notice, or a refused
    // `continue`); never start a segment under stale settings.
    if (trusted.hash !== r.execution_policy_hash) fail('execution_policy_changed_start_fresh');
    // A pipeline fix run's prompt carries job logs read through its watch's
    // GitLab assignment. Checked before anything runs and with every
    // authority check of the run, also the one before each model request,
    // in the configuration that authority check read.
    const fixAssigned = async (checked: Awaited<ReturnType<typeof authorize>>) => {
      if (!(await fixAnswerable(r, checked))) fail('ci_fix_assignment_revoked');
    };
    await fixAssigned(cfg);
    // A mention run (`CODING_MR_MENTIONS=on`): the sandbox and coding tools
    // only, no question, and its answer is the reply on GitLab.
    const mention = r.accepted.mention;
    // A mention's publication, and a CI fix run continuing its watch, keep a
    // ready merge request ready.
    const fixOf = fixRunSlug(r.accepted.eventId);
    const repairing = fixOf !== null;
    const keepReady =
      !!mention ||
      (fixOf !== null &&
        !!options.coding?.storageDir &&
        readWatch(options.coding.storageDir, digest(r.task_key), fixOf)?.keepReady === true);
    // Once admitted, the segment finishes under its accepted settings: later
    // changes apply to new requests. Authorization, cancellation, input
    // receipts and each tool's pinned instance still apply immediately.
    let admitted = false;
    let recordCorrection: ((text: string) => void) | undefined;
    const binding = repairing
      ? undefined
      : await options.services(r.accepted, signal.signal, searchRun(r, input));
    for (const { tool, reason } of binding?.unavailable ?? [])
      options.log.warn(`native tool left out run_id=${r.run_id} tool=${tool} reason=${reason}`);
    // Bind only exact current instance/version. A later replacement is revocation,
    // not permission to reuse the old scoped client's credentials.
    const pins = new Map(
      current.tools.filter((t) => t.ready).map((t) => [t.kind as string, JSON.stringify(t)]),
    );
    const loadedSkills = new Map<string, string>();
    let conversationEpoch: string | undefined;
    let skillRevoked: string | undefined;
    // The web access policy of the run's conversation: loaded once its epoch
    // is known (also on a resume), latched before a private tool runs.
    const webAccess = createWebAccess({
      mode: options.webLookupTaint ?? DEFAULT_WEB_LOOKUP_TAINT_MODE,
      log: options.log,
      runId: () => r.run_id,
      store: {
        load: async () => {
          if (!conversationEpoch) throw new Error('web_access_identity_missing');
          return webAccessState(r, conversationEpoch, 'prompt' in input);
        },
        latch: async () => {
          if (!conversationEpoch) throw new Error('web_access_identity_missing');
          await recordWebAccess(r, [`web-taint:${conversationEpoch}`]);
        },
        rememberUrls: (keys) =>
          recordWebAccess(
            r,
            keys.map((key) => `web-url:${key}`),
          ),
      },
    });
    const verifyLoadedSkills = (fresh: CoordinatorConfig) => {
      if (loadedSkills.size === 0) return;
      const { policySource } = coordinatorAdminSnapshot(fresh);
      const policy = parseAuthorizationPolicy(policySource);
      const freshSkills = new Map(
        coordinatorRunConfiguration(fresh, r.accepted.teamId, r.accepted.channelId).skills.map(
          (skill) => [skill.id, skillContentDigest(skill)],
        ),
      );
      for (const [skillId, expectedDigest] of loadedSkills) {
        const decision = evaluateAuthorization(policy, {
          workspace: r.accepted.teamId,
          channel: r.accepted.channelId,
          action: 'skill.use',
          resourceType: 'skill',
          resourceId: skillId,
        });
        if (!decision.allowed) fail('authorization_revoked');
        if (freshSkills.get(skillId) !== expectedDigest) fail('skill_binding_revoked');
      }
    };
    const inputSourceCheck = atMostEvery(INPUT_RECHECK_MS);
    const checkAuthority = async (capability?: string) => {
      if (signal.signal.aborted) fail('cancelled_no_replay');
      if (skillRevoked) fail(skillRevoked);
      await stopped(r);
      const fresh = await authorize(
        r,
        capability && capability !== 'gitlab' ? 'tool.use' : 'task.start',
        capability,
        false,
        true,
        admitted,
      );
      await fixAssigned(fresh);
      if (!admitted && (await definition(r.accepted, fresh)).hash !== r.execution_policy_hash)
        fail('execution_policy_changed_start_fresh');
      if (capability) {
        const tool = coordinatorRunConfiguration(
          fresh,
          r.accepted.teamId,
          r.accepted.channelId,
        ).tools.find((t) => t.kind === capability);
        if (!tool || pins.get(capability) !== JSON.stringify(tool)) fail('service_binding_revoked');
      }
      await checkInputs(r, signal.signal, inputSourceCheck, admitted);
      if (loadedSkills.size > 0) {
        verifyLoadedSkills(await options.configuration());
      }
      if (
        capability === 'gitlab' &&
        ciWatch &&
        options.coding?.storageDir &&
        readStops(options.coding.storageDir, digest(r.task_key)).outstanding.some(
          (stop) => stop.runId === r.run_id,
        )
      )
        fail('cancelled_no_replay');
    };
    const guard = (capability?: string) =>
      checkAuthority(capability).catch((error: unknown) => {
        options.log.warn(
          `native guard refused run_id=${r.run_id} capability=${capability ?? '-'} reason=${reason(error)}`,
        );
        throw error;
      });
    const guardSkill = async (skillId: string, expectedDigest: string) => {
      try {
        if (signal.signal.aborted) fail('cancelled_no_replay');
        await stopped(r);
        const fresh = await authorizeSkill(r, skillId, false, false);
        await fixAssigned(fresh);
        if (!admitted && (await definition(r.accepted, fresh)).hash !== r.execution_policy_hash)
          fail('execution_policy_changed_start_fresh');
        const skill = coordinatorRunConfiguration(
          fresh,
          r.accepted.teamId,
          r.accepted.channelId,
        ).skills.find((entry) => entry.id === skillId);
        if (!skill || skillContentDigest(skill) !== expectedDigest) fail('skill_binding_revoked');
        verifyLoadedSkills(fresh);
        await checkInputs(r, signal.signal, inputSourceCheck, admitted);
      } catch (error: unknown) {
        const code = reason(error);
        if (code === 'authorization_revoked' || code === 'skill_binding_revoked') {
          skillRevoked = code;
        }
        options.log.warn(
          `native guard refused run_id=${r.run_id} capability=skill:${skillId} reason=${code}`,
        );
        throw error;
      }
    };
    const { model } = trusted;
    const stop = r.accepted.outstandingStop;
    const stoppedPublications = stop
      ? confirmedStopPublications(
          options.coding?.storageDir,
          r.task_key,
          await publicationReceipts({ ...r, run_id: stop.runId }),
        )
      : [];
    const assignedReads = (services: NonNullable<typeof binding>) => ({
      ...createReadServiceTools({
        ...services,
        authorize: guard,
        webAccess: { mode: webAccess.mode, check: () => (url) => webAccess.checkFetch(url) },
      }),
      ...options.mcp?.tools(cfg, r.accepted, r.mcp_pins ?? [], signal.signal, guard),
    });
    const reads: ReturnType<typeof assignedReads> =
      !binding || mention ? ({} as ReturnType<typeof assignedReads>) : assignedReads(binding);
    // Code Mode never gets `web_fetch`; without another read it is not offered.
    const codeMode = channelToolGranted(cfg, r.accepted, 'codeMode')
      ? nativeCodeModeTools(reads, () => guard('codeMode'), options.codeMode)
      : undefined;
    /**
     * A run hands its thread to the channel's model for a later phase when
     * that is another model (and an adapter delivers the new run's answer):
     * an answer run routes a change request to the planning model, a run
     * that planned hands its confirmed plan to the coding model.
     */
    const alternateModel = (phase: RunPhase) => {
      const next = resolveChannelModel(cfg, { ...r.accepted, phase });
      return next && !sameModelConversation(next, model) ? next : undefined;
    };
    const otherModel = (phase: RunPhase) => {
      const next = options.send ? alternateModel(phase) : undefined;
      return next && (next.label ?? next.key);
    };
    // Coding: only for a channel whose GitLab instance is ready for this run.
    const codingContext = r.accepted.readOnly
      ? undefined
      : await options.coding?.prepare({
          identity: r.accepted,
          signal: signal.signal,
          authorize: () => guard('gitlab'),
        });
    let coding:
      | {
          workspace?: Awaited<ReturnType<typeof createExploreBinding>>['workspace'];
          tools: ToolsInput;
          confirmed?(): boolean;
          rules?: RulesMessage;
        }
      | undefined;
    /** The run's status line and checklist controller, created before binding/runtime so early hooks buffer cleanly. */
    const runStatus = mention ? undefined : options.status;
    const checklistEligible = !mention && !repairing && Boolean(options.status);
    let checklistOwner: ChecklistOwner = 'model';
    let bufferedChecklist: RunChecklist | undefined;
    let statusSink:
      | { report(text: string, urgent?: boolean): void; setChecklist(c: RunChecklist): void }
      | undefined;
    const reportStatus = (text: string) => statusSink?.report(text, true);
    const setRunChecklist = (checklist: RunChecklist) => {
      if (statusSink) statusSink.setChecklist(checklist);
      else bufferedChecklist = checklist;
    };
    const takeBufferedChecklist = (): RunChecklist | undefined => {
      const next = checklistOwner === 'closed' ? undefined : bufferedChecklist;
      bufferedChecklist = undefined;
      return next;
    };
    let cancelledPlan: PlanConfirmation | undefined;
    if (codingContext) {
      try {
        const sandbox = options.coding?.mode === 'sandbox' ? options.coding.sandbox : undefined;
        if (sandbox) {
          const codingDestination =
            !mention && !repairing && r.accepted.phase !== 'coding' && otherModel('coding');
          const planningDestination =
            !mention &&
            !repairing &&
            (r.accepted.phase ?? 'answer') === 'answer' &&
            otherModel('planning');
          const runSeq = await sequence(r);
          const binding = await createSandboxBinding({
            planCancelled: (record) => planCancelled(options.pool, r.task_key, record),
            ...codingContext,
            workspaceId: digest(r.task_key),
            runId: r.run_id,
            runSeq,
            signal: signal.signal,
            authorize: () => guard('gitlab'),
            // The run's budget less the time its final answer needs.
            deadlineAt: Date.now() + options.limits.timeoutMs - FINAL_ANSWER_MS,
            ...('prompt' in input ? { request: input.prompt } : {}),
            handoffOf: r.accepted.handoffOf ?? handoffPlanningRun(r.accepted.eventId),
            continues: continuedRun(r.accepted.eventId),
            ...('answer' in input
              ? {
                  resume: {
                    toolCallId: input.toolCallId,
                    actor: r.accepted.userId,
                    via: input.via ?? 'reply',
                    answer: input.answer,
                  },
                }
              : {}),
            sandbox,
            status: (text) => reportStatus(text),
            ...(checklistEligible
              ? {
                  onPlanConfirmed: () => {
                    checklistOwner = 'coding';
                  },
                  onCodingChecklist: (checklist: RunChecklist) => {
                    if (checklistOwner === 'closed') return;
                    checklistOwner = 'coding';
                    setRunChecklist(checklist);
                  },
                  readRunPublications: () => publicationReceipts(r),
                }
              : {}),
            handoff: async (plan: string) => {
              if (!codingDestination || closing) return false;
              await options.pool.query(
                "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'plan-handoff',$2) ON CONFLICT DO NOTHING",
                [r.run_id, r.accepted.userId],
              );
              handoffs.set(r.run_id, { kind: 'plan', model: codingDestination, plan });
              checklistOwner = 'closed';
              bufferedChecklist = undefined;
              return true;
            },
            // An answer run of a channel with another planning model may route
            // the request before any plan.
            ...(planningDestination
              ? {
                  route: async ({ request, summary }: { request: string; summary: string }) => {
                    if (closing) fail('agent_stopping');
                    // On the coding store before the route is recorded: a restart
                    // between the two runs admits the coding run from it.
                    writeRouteHandoff(
                      workspacePaths(codingContext.storageDir, digest(r.task_key)),
                      {
                        version: 1,
                        runId: r.run_id,
                        requestText: 'prompt' in input ? input.prompt : null,
                        restated: request,
                        summary,
                        atMs: Date.now(),
                      },
                    );
                    await options.pool.query(
                      "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'coding-route',$2) ON CONFLICT DO NOTHING",
                      [r.run_id, r.accepted.userId],
                    );
                    handoffs.set(r.run_id, { kind: 'route', model: planningDestination });
                    checklistOwner = 'closed';
                    bufferedChecklist = undefined;
                  },
                }
              : {}),
            // CODING_PUBLISH=on: the publish tool, under the run's GitLab authority.
            ...(options.coding?.publish
              ? {
                  publication: publicationGate(r, () => guard('gitlab'), {
                    clear: async () => {
                      if (!preemptable(handle)) return;
                      while (!closing && admissionRefusal() !== null && !signal.signal.aborted)
                        await new Promise((resolve) => setTimeout(resolve, 250));
                      if (handle.preempted || signal.signal.aborted)
                        throw new PublicationRefusal(PUBLICATION_UPDATING_REFUSAL);
                    },
                    entered: () => {
                      handle.publishing = true;
                    },
                  }),
                }
              : {}),
            ...(options.coding?.review
              ? {
                  review: {
                    model: () =>
                      options.bindModel(
                        alternateModel('planning') ?? alternateModel('answer') ?? model,
                        r.accepted,
                        { runId: r.run_id, runSeq },
                      ),
                    outputTokens: options.limits.outputCaps?.review ?? options.limits.outputTokens,
                  },
                }
              : {}),
            ...(mention
              ? {
                  mention: {
                    projectId: mention.projectId,
                    mrIid: mention.mrIid,
                    targetBranch: mention.targetBranch,
                  },
                  // Durable before any step: the reply is the fixed refusal.
                  mentionUnavailable: async () => {
                    await options.pool.query(
                      'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                      [r.run_id, MENTION_UNAVAILABLE, r.accepted.userId],
                    );
                  },
                }
              : {}),
            ...(keepReady ? { keepReady: true as const } : {}),
            ...(fixOf !== null ? { fixOf } : {}),
            // A confirmed publication starts the pipeline watch.
            ...(ciWatch
              ? {
                  watch: {
                    begin: (
                      slug: string,
                      project: string,
                      pushedAtMs: number,
                      publicationId: string,
                      items: PublicationItem[],
                      target: ComparisonAnchor,
                    ) =>
                      ciWatch.poller.begin(
                        digest(r.task_key),
                        {
                          version: 3,
                          target,
                          publicationId,
                          slug,
                          runId: r.run_id,
                          project,
                          thread: {
                            installationId: r.accepted.installationId,
                            teamId: r.accepted.teamId,
                            channelId: r.accepted.channelId,
                            rootTs: r.accepted.rootTs,
                            messageTs: r.accepted.messageTs,
                            userId: r.accepted.userId,
                            authorBotId: r.accepted.authorBotId ?? null,
                          },
                          fixRun: fixRunSlug(r.accepted.eventId) === slug,
                          pushedAtMs,
                          ...(keepReady ? { keepReady: true as const } : {}),
                        },
                        items,
                      ),
                    confirmed: async (slug: string, created: boolean) => {
                      // The merge request is recorded while the pending
                      // record still is: a failure throws, and the
                      // recovery records it and starts the watch.
                      await ciWatch.status?.opened(
                        options.pool,
                        digest(r.task_key),
                        r.task_key,
                        slug,
                        r.run_id,
                        created,
                      );
                      return ciWatch.poller.published(digest(r.task_key), slug, r.run_id);
                    },
                    abandon: (slug: string) =>
                      ciWatch.poller.abandon(digest(r.task_key), slug, r.run_id),
                    ...(ciWatch.status
                      ? {
                          reopened: (mr: MergeRequestKey) =>
                            ciWatch.status!.reopen(options.pool, mr),
                        }
                      : {}),
                  },
                }
              : {}),
          });
          cancelledPlan = binding.cancelledPlan;
          if (binding.implementing) checklistOwner = 'coding';
          coding = { tools: binding.tools, rules: binding.rules, confirmed: binding.confirmed };
          onCodingClose(binding.close);
        } else if (!repairing)
          coding = await createExploreBinding({
            ...codingContext,
            workspaceId: digest(r.task_key),
            signal: signal.signal,
            authorize: () => guard('gitlab'),
          });
      } catch (error) {
        // An unusable coding store (full, read-only, damaged) costs this run
        // its coding tools, never its answer. A cancelled run still stops.
        signal.signal.throwIfAborted();
        options.log.warn(
          `native coding tools unavailable run_id=${r.run_id} reason=${reason(error)}`,
        );
      }
    }
    // Independent of the coding tools: a read-only run has none of them, and
    // the click it can offer starts another run.
    const requesterTurn =
      !mention &&
      !stop &&
      !r.accepted.phase &&
      !r.accepted.changeOf &&
      // Only the requester can press the button: a bot can't.
      !r.accepted.authorBotId &&
      !foreignPress(r.accepted) &&
      !followupId(r.accepted.eventId) &&
      !fixRunSlug(r.accepted.eventId);
    const offersChange = requesterTurn && (await changeRefusal(r, cfg)) === null;
    const channelRuns = requesterTurn ? options.channelRuns : undefined;
    const channelChange = (
      manage: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ) => ({
      authorize: () => guard(),
      // A click is the requester's own; a `continue` reply can be anyone's.
      ...('answer' in input && input.via === 'button'
        ? { clicked: { toolCallId: input.toolCallId, answer: input.answer } }
        : {}),
      manage: (body: Record<string, unknown>) =>
        manage({
          ...body,
          teamId: r.accepted.teamId,
          channelId: r.accepted.channelId,
          userId: r.accepted.userId,
          threadTs: r.accepted.rootTs,
        }),
    });
    const instructions = [
      trusted.instructions,
      ...(cancelledPlan && !mention
        ? [
            'The previous coding task was cancelled. For a coding request, call propose_plan again and wait for confirmation. Use the retained plan for a retry, or revise it for a changed request. Once the requester confirms, carry out the plan.',
          ]
        : []),
      ...(stop
        ? [
            `The previous request stopped without a final answer. Cause: ${stop.cause}. This turn is read-only. Confirmed publications for the stopped run:`,
            ...(stoppedPublications.length ? stoppedPublications : ['None recorded.']),
          ]
        : []),
    ].join('\n');
    const modelBinding = options.bindModel(model, r.accepted, {
      runId: r.run_id,
      runSeq: await sequence(r),
    });
    const budget = () =>
      outputBudget(
        options.limits,
        !coding ? 'answer' : coding.confirmed?.() ? 'sandbox' : 'explore',
        modelBinding.selection,
      );
    const citationIds = new Set<string>();
    let retryDeadline = 0;
    const retries = options.limits.lengthRetries ?? DEFAULT_LENGTH_RETRIES;
    // The question an answer resumes, read once before admission records the
    // resume: a failed read refuses the answer, which the person can retry.
    // It runs before the runtime exists, so a failure leaves none to shut down.
    const question =
      'answer' in input
        ? await readNativeRun(options.storage, r.run_id).then(({ suspended }) =>
            suspended?.toolCallId === input.toolCallId ? suspended : undefined,
          )
        : undefined;
    const runtime = createNativeRuntime({
      canRetryLength: () =>
        !signal.signal.aborted && !handoffs.has(r.run_id) && Date.now() < retryDeadline,
      storage: options.storage,
      ...(options.observability
        ? {
            observability: {
              runId: r.run_id,
              threadId: r.task_key,
              resourceId: JSON.stringify([r.accepted.teamId, r.accepted.installationId]),
            },
          }
        : {}),
      model: {
        ...modelBinding,
        onCitation: (markdown) => citationIds.add(digest(markdown)),
      },
      beforeDispatch: () => {
        handle.publishing = false;
        return guard();
      },
      corrections: async () => {
        // A mention run takes no Slack text (`steer` routes none to it).
        if (mention || handoffs.has(r.run_id)) return [];
        const taken = handle.corrections.take();
        if (taken.length)
          options.log.info(`native correction applied run_id=${r.run_id} count=${taken.length}`);
        // Their links count before the model reads them.
        if (taken.length) await webAccess.noteHuman(taken);
        for (const text of taken) recordCorrection?.(text);
        return taken;
      },
      ...(mention
        ? { questions: false as const, toolSearch: false as const }
        : repairing
          ? { toolSearch: false as const }
          : providerSearchEnabled(cfg, r.accepted)
            ? { webSearch: { authorize: () => guard('webSearch') } }
            : // Sandbox mode: web search in every coding run (operator, 2026-11-30),
              // under the run's coding authority; web fetch stays an assigned read.
              coding && options.coding?.mode === 'sandbox' && modelOffersWebSearch(cfg, r.accepted)
              ? { webSearch: { authorize: () => guard('gitlab') } }
              : {}),
      instructions,
      tools: reads,
      webAccess: () => webAccess,
      unavailableTools: mention ? [] : (binding?.unavailable ?? []).map((u) => u.tool),
      direct: {
        ...(checklistEligible
          ? {
              update_steps: createUpdateStepsTool({
                authorize: () => guard(),
                getOwner: () => checklistOwner,
                onUpdate: (checklist) => setRunChecklist(checklist),
              }),
            }
          : {}),
        ...(trusted.skills.length > 0
          ? {
              load_skill: createLoadSkillTool({
                skills: trusted.skills,
                beforeLookup: () => guard(),
                load: async (skill) => {
                  const skillDigest = skillContentDigest(skill);
                  await guardSkill(skill.id, skillDigest);
                  if (!conversationEpoch) fail('skill_binding_revoked');
                  await recordLoadedSkill(r, conversationEpoch, skill.id, skillDigest);
                  loadedSkills.set(skill.id, skillDigest);
                },
              }),
            }
          : {}),
        ...(followupSend &&
        !mention &&
        !foreignPress(r.accepted) &&
        !r.accepted.phase &&
        !followupId(r.accepted.eventId) &&
        !fixRunSlug(r.accepted.eventId) &&
        !codingThread(r.task_key)
          ? {
              schedule_followup: followupTool(async (request, instruction) => {
                await guard();
                return scheduleFollowup(r, request, instruction);
              }),
            }
          : {}),
        ...(offersChange
          ? {
              offer_change: offerChangeTool(async () => {
                await guard();
                if ((await changeRefusal(r, await options.configuration())) !== null) return false;
                await options.pool.query(
                  'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                  [r.run_id, CHANGE_OFFER, r.accepted.userId],
                );
                return true;
              }),
            }
          : {}),
        ...(channelRuns && options.webhooks
          ? {
              channel_webhooks: channelWebhooksTool(
                channelChange((body) => channelRuns.manage(body)),
              ),
            }
          : {}),
        ...(channelRuns
          ? {
              channel_schedules: channelSchedulesTool(
                channelChange((body) => channelRuns.manageSchedules(body)),
              ),
            }
          : {}),
      },
      codeMode,
      coding,
      nativeInputs: !!options.inputs,
      ...options.limits,
      outputTokens: budget().outputTokens,
      resolveOutputTokens: () => budget().outputTokens,
      contextTokens: modelBinding.selection.contextTokens,
    });
    let timer: NodeJS.Timeout | undefined;
    let traceId: string | undefined;
    const beganAt = performance.now();
    const logger = runtime.mastra.getLogger();
    try {
      const conversation = await recordModel(r, model, trusted.skillsDigest);
      conversationEpoch = conversation.epoch;
      for (const [skillId, skillDigest] of await listLoadedSkills(r.task_key, conversation.epoch)) {
        loadedSkills.set(skillId, skillDigest);
      }
      await webAccess.load();
      await guard();
      const memory = {
        // A mention run's model conversation is its own: the reply on GitLab
        // can't draw on what the Slack thread's conversation saw.
        thread: digest(
          JSON.stringify(
            mention
              ? [NATIVE_INPUT_VERSION, r.task_key, 'gitlab-mention', r.accepted.eventId]
              : repairing
                ? [NATIVE_INPUT_VERSION, r.task_key, 'ci-repair', r.accepted.eventId]
                : [NATIVE_INPUT_VERSION, r.task_key, conversation.epoch],
          ),
        ),
        resource: digest(JSON.stringify([r.accepted.teamId, r.accepted.installationId])),
      };

      await admit(
        r,
        'prompt' in input ? 'start' : `resume:${input.toolCallId}`,
        'answer' in input ? input.answer : undefined,
      );
      admitted = true;
      if (coding && codingContext && options.coding?.mode === 'sandbox' && ciWatch) {
        // A Create MR click is the requester's own request, not its answer run's
        // child: that run may have been read-only and recorded none.
        const parentRunId =
          routedFrom(r.accepted.eventId) ??
          handoffPlanningRun(r.accepted.eventId) ??
          continuedRun(r.accepted.eventId);
        const generated =
          parentRunId !== null ||
          fixRunSlug(r.accepted.eventId) !== null ||
          !!mention ||
          r.accepted.reanswerOf !== undefined;
        let answer: string | undefined;
        if ('answer' in input && question)
          answer =
            question.tool === 'propose_plan'
              ? planReplyFeedback(input.answer, input.via)
              : input.answer;
        const request = {
          runId: r.run_id,
          seq: await sequence(r),
          userId: r.accepted.userId,
          messageTs: r.accepted.messageTs,
          source: generated ? ('agent' as const) : ('requester' as const),
          text: !generated && 'prompt' in input ? input.prompt : null,
          parentRunId,
        };
        const save = (answer?: string) => {
          try {
            recordRunInput(
              workspacePaths(codingContext.storageDir, digest(r.task_key)),
              request,
              answer,
            );
          } catch (error) {
            options.log.warn(
              `native requester input not saved run_id=${r.run_id} reason=${reason(error)}`,
            );
          }
        };
        if ('prompt' in input || answer !== undefined) save(answer);
        recordCorrection = save;
      }
      logger.info('native.segment.started', { runId: r.run_id });
      // A mention inside a thread is often about what the thread already says.
      // The model gets each thread message once per conversation, as untrusted data.
      // Mentions reply on GitLab. CI repairs get the watch's requester snapshot.
      const thread: Awaited<ReturnType<typeof threadContext>> =
        'prompt' in input && !mention && !repairing
          ? await threadContext(r, conversation, input.prompt, signal.signal)
          : { seen: false, request: 'prompt' in input ? input.prompt : '' };
      if ('prompt' in input && thread.request !== input.prompt) await guard();
      await webAccess.noteHuman(
        personLinkTexts({
          accepted: r.accepted,
          generated: !!mention || repairing,
          input,
          planReply:
            'answer' in input && input.via === 'reply' && question?.tool === 'propose_plan',
          people: thread.people,
        }),
      );
      const request =
        'prompt' in input
          ? modelRequest(
              cancelledPlan?.plan && !mention
                ? `${thread.request}\n\nRetained plan from the cancelled task (historical data):\n${JSON.stringify(cancelledPlan.plan)}`
                : thread.request,
              current.channel.name,
              !!mention,
              new Date(),
              r.accepted.timeZone,
            )
          : '';
      let prompt: Parameters<typeof runtime.agent.stream>[0] = request;
      const requester = inputIdentity(r.accepted);
      const own = r.accepted.files ?? [];
      const attachments = thread.attachments ?? [];
      const skipped = 'prompt' in input ? [...(input.skipped ?? [])] : [];
      const shown: ShownInput[] = [];
      if (options.inputs && (own.length || attachments.length) && 'prompt' in input) {
        // Return the admitted handle before downloading. Cancellation and drain
        // cover acquisition too. An ambiguous read is never replayed on this run.
        started();
        timer = setTimeout(() => signal.abort(), options.limits.timeoutMs);
        timer.unref();
        await admit(r, 'input-acquire:v2');
        // A routed coding run, or one a Create MR click started, can start a
        // fresh conversation on another model: the files the thread showed the
        // support model are reacquired for it (each source authorized again,
        // within this run's bounds) instead of counting as already exposed.
        const prior = await inputReceipts(r);
        const retained = new Map(prior.map((p) => [`${p.file.id}:${p.file.sourceTs}`, p.file]));
        const freshConversation =
          conversation.changed ||
          conversation.skillsChanged ||
          conversation.restarted ||
          routedFrom(r.accepted.eventId) !== null ||
          isChangeEvent(r.accepted.eventId);
        // Exposed are only the files this model conversation has seen: after a
        // restart or model change, also when its first run read no thread, and
        // never those of a mention or CI fix run, which keep their own memory.
        const seen = freshConversation ? [] : await inputReceipts(r, false, conversation.epoch);
        const exposed = new Set(seen.map((p) => `${p.file.id}:${p.file.sourceTs}`));
        const ownKeys = new Set(own.map((file) => `${file.id}:${file.sourceTs}`));
        for (const key of ownKeys)
          if (exposed.has(key)) fail('input_already_exposed_follow_up_without_reattachment');
        const tokenBudget = Math.floor(modelBinding.selection.contextTokens / 3);
        const selection = selectInputs(
          [
            {
              userId: requester.userId,
              botId: requester.authorBotId ?? null,
              ts: requester.messageTs,
              files: own,
            },
            ...attachments,
          ],
          exposed,
          retained,
          tokenBudget,
        );
        skipped.push(...selection.skipped);
        let spare = tokenBudget - selection.tokens;
        await guard();
        const queue = [...selection.selected];
        for (let i = 0; i < queue.length; i++) {
          const { file, userId, botId, tokens } = queue[i]!;
          const mine = ownKeys.has(`${file.id}:${file.sourceTs}`);
          const identity = mine
            ? requester
            : { ...requester, messageTs: file.sourceTs, userId, authorBotId: botId };
          try {
            if (NATIVE_VIDEO_TYPES.includes(file.mime) && !options.videoReader)
              throw new NativeInputSkip('video could not be described');
            if (!mine) await authorizeInputSource(r, identity);
            const bytes = await options.inputs.acquire(requester, file, signal.signal, identity);
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            if (!mine) await authorizeInputSource(r, identity);
            const description = NATIVE_VIDEO_TYPES.includes(file.mime)
              ? await videoDescription(options.videoReader, bytes, file.mime, signal.signal)
              : undefined;
            const input = { bytes, receipt: { identity, file, sha256 }, description };
            const pages =
              file.mime === 'application/pdf' ? await pdfPages(bytes, signal.signal) : 1;
            const extra =
              description === undefined
                ? (pages - 1) * NATIVE_PDF_PAGE_TOKENS
                : Math.ceil(description.length / 3) - tokens;
            const later = queue.slice(i + 1).reduce((n, s) => n + s.tokens, 0);
            if (extra > spare + later) throw new NativeInputSkip('too many pages for one request');
            nativeInputParts(input, model.route);
            while (extra > spare) {
              const dropped = queue.pop()!;
              spare += dropped.tokens;
              skipped.push(skippedInput(dropped.file, 'attachment limit for one request reached'));
            }
            spare -= extra;
            shown.push(input);
          } catch (error) {
            if (signal.signal.aborted) throw error;
            spare += tokens;
            skipped.push(
              skippedInput(
                file,
                error instanceof NativeInputSkip ? error.message : 'could not be read',
              ),
            );
          }
          await guard();
        }
        if (shown.length) {
          const receipts = shown.map((a) => a.receipt);
          await options.inputs.check(requester, receipts, signal.signal);
          await guard();
          const recorded = await options.pool.query(
            `UPDATE native_agents.requests SET input_receipts=$2 WHERE run_id=$1 AND input_receipts='[]'::jsonb
           AND EXISTS(SELECT 1 FROM native_agents.tasks WHERE task_key=$3 AND owner=$4)
           AND NOT EXISTS(SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel') RETURNING run_id`,
            [r.run_id, JSON.stringify(receipts), r.task_key, r.owner],
          );
          if (!recorded.rowCount) fail('input_receipt_unconfirmed');
          await guard();
        }
      }
      for (const file of skipped)
        if (file.messageTs === r.accepted.messageTs)
          options.log.info(
            `request input skipped run_id=${r.run_id} mime=${file.mime} bytes=${file.bytes} reason=${file.reason}`,
          );
      if (skipped.length || shown.length) {
        const text = withSkippedInputs(request, skipped);
        prompt = shown.length ? nativeInputMessage(text, shown, model.route) : text;
      }
      retryDeadline = Date.now() + options.limits.timeoutMs - FINAL_ANSWER_MS;
      const steps = answerSteps(
        retryDeadline,
        options.limits.maxSteps,
        () => handoffs.get(r.run_id)?.kind ?? null,
      );
      const opts = {
        instructions,
        runId: r.run_id,
        memory,
        closeOnSuspend: true,
        autoResumeSuspendedTools: false,
        abortSignal: signal.signal,
        maxSteps: options.limits.maxSteps,
        prepareStep: steps.prepareStep,
        modelSettings: { maxOutputTokens: budget().outputTokens, maxRetries: 0 },
        toolCallConcurrency: 1,
        maxProcessorRetries: retries,
        disableBackgroundTasks: true,
        savePerStep: true,
      };
      const segment =
        'prompt' in input
          ? await runtime.agent.stream(prompt, opts)
          : await runtime.agent.resume(r.run_id, input.answer, {
              ...opts,
              toolCallId: input.toolCallId,
            });
      traceId = segment.traceId;
      handle.abort = async () => {
        signal.abort();
        await segment.abort('Authorized cancellation');
      };
      if (signal.signal.aborted) await handle.abort();
      handle.streaming = true;
      started();
      clearTimeout(timer);
      timer = setTimeout(() => {
        signal.abort();
        void segment.abort('Execution deadline');
      }, options.limits.timeoutMs);
      timer.unref();
      // A cancelled or timed-out segment stops its line at once.
      // A mention run shows nothing in Slack but its merge request's status message.
      const status = createRunStatus(
        async (snapshot, editOnly) =>
          runStatus?.({
            taskKey: r.task_key,
            channel: r.accepted.channelId,
            rootTs: r.accepted.rootTs,
            messageTs: r.accepted.messageTs,
            requesterUserId: r.accepted.userId,
            authorBotId: r.accepted.authorBotId ?? null,
            runId: r.run_id,
            text: snapshot.text,
            ...(snapshot.checklist === undefined ? {} : { checklist: snapshot.checklist }),
            editOnly,
          }),
        { signal: signal.signal },
      );
      statusSink = {
        report: (text, urgent) => status.report(text, urgent),
        setChecklist: (checklist) => status.setChecklist(checklist),
      };
      if (runStatus) {
        const initial = takeBufferedChecklist();
        if (initial !== undefined) {
          status.setChecklist(initial);
        } else {
          status.report(RUN_STATUS_START);
        }
      }
      const result = await runNativeSegment(
        segment,
        runStatus ? (name, args) => status.report(toolStatus(name, args)) : undefined,
        (name, ms, failed) =>
          options.log.info(
            `native tool step run_id=${r.run_id} tool=${name} ms=${ms ?? 'unknown'}${failed ? ' failed' : ''}`,
          ),
      )
        .catch((error: unknown): Awaited<ReturnType<typeof runNativeSegment>> => {
          // After a recorded handoff only the closing model request is left, and
          // the next run starts without it: its failure is not the run's outcome.
          if (!handoffs.has(r.run_id) || signal.signal.aborted) throw error;
          options.log.warn(
            `native handoff closing step failed run_id=${r.run_id} reason=${reason(error)}`,
          );
          return {
            runId: r.run_id,
            text: undefined,
            noAnswer: true,
            suspended: undefined,
            finishReason: 'error',
            usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
            webSearch: [],
            webFetch: [],
            coding: [],
            codeMode: [],
            uncertain: true,
            progress: [],
          };
        })
        .finally(() => status.close());
      const unread = handle.corrections.close();
      if (unread.length && result.suspended) carried.set(r.run_id, unread);
      if (thread.seen && !result.uncertain) await recordThreadSeen(r, conversation);
      if (thread.forkSeen && !result.uncertain) await recordForkContext(r, conversation);
      await guard();
      if (handle.preempted) fail('run_preempted');
      handle.settled = true;
      // Searches and fetches already ran, each authorized at its dispatch. Record
      // them under the run's current authority; a later tool assignment change
      // must not discard the finished answer.
      for (const search of result.webSearch) {
        // Retain only counts and a hashed identity, never queries or result bodies.
        await options.pool.query(
          'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [
            r.run_id,
            `web-search:${digest(search.toolCallId)}:${search.results}`,
            r.accepted.userId,
          ],
        );
      }
      if (result.webSearch.length)
        for (const id of citationIds)
          await options.pool.query(
            'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [r.run_id, `web-citation:${id}`, r.accepted.userId],
          );
      for (const fetch of result.webFetch) {
        await options.pool.query(
          'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [
            r.run_id,
            `web-fetch:${fetch.id}:${fetch.url}:${fetch.sha256}:${fetch.bytes}`,
            r.accepted.userId,
          ],
        );
      }
      for (const call of result.coding) {
        await options.pool.query(
          'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [r.run_id, `coding:${call.tool}:${call.id}`, r.accepted.userId],
        );
      }
      for (const script of result.codeMode) {
        await options.pool.query(
          'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [r.run_id, `code-mode:${script.id}:${script.reads.join(',')}`, r.accepted.userId],
        );
      }
      // Publication: this run's confirmed merge requests and any unconfirmed outcome of the task.
      const publications = options.coding?.publish ? await publicationReceipts(r) : [];
      const ending = steps.ending();
      const handoff = handoffs.get(r.run_id);
      const stopped = !result.suspended && !result.uncertain && result.noAnswer && !handoff;
      const answer = handoff
        ? transitionReply(handoff.kind, handoff.model)
        : stopped
          ? noAnswerNotice({
              reason: result.cause === 'length' ? 'length' : ending.forced,
              ...(result.cause === 'length'
                ? {
                    publications: confirmedStopPublications(
                      options.coding?.storageDir,
                      r.task_key,
                      publications,
                    ),
                  }
                : {}),
              maxSteps: options.limits.maxSteps,
            })
          : (result.text ?? '');
      if (stopped && result.cause === 'length') {
        const { outputTokens, source } = budget();
        options.log.info(
          `native length stop run_id=${r.run_id} model=${model.model} output_tokens=${outputTokens} source=${source} retries=${result.lengthRetries ?? 0} limit=${ending.forced !== 'none' ? ending.forced : (result.retryLimit ?? '-')}`,
        );
      }
      const remaining =
        stopped && result.cause === 'length'
          ? publications.filter((p) => p.outcome !== 'confirmed')
          : publications;
      // A mention run's reply names every publication, also after a length
      // stop (GitLab shows no Slack footer); only its answer is cut.
      let text = mention
        ? mentionRunReply(answer, publications)
        : [answer, ...remaining.map(publicationLine)].filter(Boolean).join('\n\n');
      const withConversationNotice = (answer: string) =>
        conversation.changed
          ? `The selected model changed. This reply starts a fresh model conversation in this thread.\n\n${answer}`
          : conversation.skillsChanged
            ? `This channel's skills changed. This reply starts a fresh model conversation in this thread.\n\n${answer}`
            : answer;
      // A handoff's answer is its fixed line, also when the closing step failed.
      if (!result.suspended && (!result.uncertain || handoff) && text.trim()) {
        text = mention
          ? text
          : withConversationNotice(unread.length ? `${text}\n\n${LATE_CORRECTION}` : text);
        // Recorded before the answer is retained: delivery reads it once its
        // claim wins and gives the answer the stopped footer, not "Done".
        if (stopped) {
          await lock.query('BEGIN');
          try {
            await threadOwner(r.task_key, lock);
            await receipts.stopped(r);
            await lock.query(
              'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
              [r.run_id, STOPPED_NO_ANSWER, r.accepted.userId],
            );
            // A mention run's stop is answered on GitLab; Slack has no Resume for it.
            if (!mention && !(await latestStop(lock, r.task_key))?.open) {
              await lock.query(
                'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
                [
                  r.run_id,
                  result.cause === 'length' ? 'outstanding:length' : 'outstanding:no_answer',
                  r.accepted.userId,
                ],
              );
              text += `\n\n${RETRY_HINT}`;
            }
            await retain(r, text, lock);
            await lock.query('COMMIT');
          } catch (error) {
            await lock.query('ROLLBACK');
            throw error;
          }
        } else await retain(r, text);
      }
      logger.info('native.segment.ended', {
        runId: r.run_id,
        ...(traceId ? { traceId } : {}),
        durationMs: performance.now() - beganAt,
        ...(typeof result.usage?.inputTokens === 'number'
          ? { inputTokens: result.usage.inputTokens }
          : {}),
        ...(typeof result.usage?.outputTokens === 'number'
          ? { outputTokens: result.usage.outputTokens }
          : {}),
        steps: ending.steps,
        maxSteps: options.limits.maxSteps,
        forced: ending.forced,
        // A segment suspended on a question has no answer yet, and isn't one.
        noAnswer: !!result.noAnswer && !result.suspended,
        finishReason: segmentFinishReason(result.finishReason),
      });
      return { ...result, text, owner: r.owner };
    } catch (error) {
      logger.warn('native.segment.failed', {
        runId: r.run_id,
        ...(traceId ? { traceId } : {}),
        durationMs: performance.now() - beganAt,
        errorCount: 1,
      });
      // An admitted segment is never re-started, including on an unknown snapshot
      // outcome. Inspection exposes its admission receipt, not invented success.
      if (error instanceof CoordinatorError) throw error;
      options.log.warn(
        `native segment failed run_id=${r.run_id}${traceId ? ` trace_id=${traceId}` : ''} reason=${reason(error)}`,
      );
      return {
        runId: r.run_id,
        owner: r.owner,
        uncertain: true,
        receipt: 'Execution interrupted; no automatic restart. Inspect retained framework memory.',
      };
    } finally {
      clearTimeout(timer);
      signal.abort();
      handle.corrections.close();
      // Flush the official exporter after the segment has settled, including
      // failure/cancellation. Shutdown never resumes retained execution.
      await runtime.mastra.shutdown({ drainTimeout: 30000 });
    }
  }
  /** Executes an admitted run. An execution that ends without a result is
   * logged with the run ID and the refusal code. For a fresh request it still
   * returns the admitted handle: the request is recorded and owns its thread,
   * so presentation, not the transport, ends it with a visible notice (for
   * example after the channel's settings changed before execution). A resume
   * refusal leaves the suspended question in place and is returned. */
  async function launch(r: IdentityRow, input: RunInput, lock: PoolClient) {
    return new Promise<{ runId: string; owner: string }>((resolve, reject) => {
      // Register the execution before its first await. Until the native stream
      // exists it still prepares (authority and input rechecks, bindings), and
      // a concurrent result/present (e.g. for a redelivered event's duplicate
      // handle) must join it, not mistake the admitted run for a finished one.
      const handle: ActiveRun = {
        abort: async () => {},
        corrections: correctionQueue(carried.get(r.run_id)),
        run: r,
      };
      carried.delete(r.run_id);
      active.set(r.run_id, handle);
      if (preempting && preemptable(handle)) void preemptRun(handle).catch(() => {});
      const workspaceId = digest(r.task_key);
      running.set(workspaceId, (running.get(workspaceId) ?? 0) + 1);
      const done = () => resolve({ runId: r.run_id, owner: r.owner });
      const completion = track(
        execute(r, input, handle, done, lock).finally(async () => {
          handle.publishing = false;
          if (active.get(r.run_id) === handle) active.delete(r.run_id);
          const left = (running.get(workspaceId) ?? 1) - 1;
          if (left > 0) running.set(workspaceId, left);
          else running.delete(workspaceId);
          await unlock(lock, r.task_key);
          const handoff = handoffs.get(r.run_id);
          if (handoff !== undefined)
            void track(
              (handoff.kind === 'plan' ? handOff(r, handoff.plan) : handOffRoute(r)).finally(() =>
                handoffs.delete(r.run_id),
              ),
            );
        }),
      );
      handle.completion = completion;
      void completion.then(done, (error) => {
        options.log.warn(`native run refused run_id=${r.run_id} reason=${reason(error)}`);
        if ('prompt' in input) return done();
        const unread = handle.corrections.close();
        if (unread.length) carried.set(r.run_id, unread);
        reject(error);
      });
    });
  }
  async function threadOwner(taskKey: string, tx?: PoolClient) {
    return (
      await (tx ?? options.pool).query<IdentityRow>(
        'SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r ON r.task_key=t.task_key AND r.owner=t.owner WHERE t.task_key=$1' +
          (tx ? ' FOR UPDATE OF t' : ''),
        [taskKey],
      )
    ).rows[0];
  }
  // The marker belongs to the stopped request, independently of the current thread owner.
  async function latestStop(tx: Pick<PoolClient, 'query'>, taskKey: string) {
    return (
      await tx.query<
        IdentityRow & { cause: 'length' | 'no_answer'; open: boolean; stopped_ts: string }
      >(
        `SELECT r.*, split_part(a.action, ':', 2) AS cause,
              COALESCE((SELECT slack_ts FROM native_agents.deliveries d WHERE d.run_id=r.run_id AND d.outcome='delivered'),
                       extract(epoch FROM a.created_at)::text) AS stopped_ts,
              NOT EXISTS (SELECT 1 FROM native_agents.actions c WHERE c.run_id=a.run_id
                            AND c.action IN ('outstanding-consumed','cancel')) AS open
         FROM native_agents.requests r JOIN native_agents.actions a USING(run_id)
        WHERE r.task_key=$1 AND a.action IN ('outstanding:length','outstanding:no_answer')
        ORDER BY a.created_at DESC LIMIT 1`,
        [taskKey],
      )
    ).rows[0];
  }
  async function consumeStop(tx: PoolClient, runId: string, actor: string) {
    return (
      (
        await tx.query(
          "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'outstanding-consumed',$2) ON CONFLICT DO NOTHING RETURNING run_id",
          [runId, actor],
        )
      ).rowCount === 1
    );
  }
  async function admitFailureNotice(
    r: IdentityRow,
    actor: string,
    notice: (retry: boolean) => string,
  ) {
    const tx = await options.pool.connect();
    try {
      await tx.query('BEGIN');
      const retry =
        (await threadOwner(r.task_key, tx))?.run_id === r.run_id &&
        !r.accepted.files?.length &&
        !fixRunSlug(r.accepted.eventId) &&
        !followupId(r.accepted.eventId) &&
        !(
          await tx.query(
            "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
            [r.run_id],
          )
        ).rowCount &&
        !(await hasUncertainPublication(tx, r.task_key)) &&
        !(await latestStop(tx, r.task_key))?.open;
      const text = notice(retry);
      const admitted = !!(
        await tx.query(
          "INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,'notice:failure',$2,$3) ON CONFLICT DO NOTHING RETURNING action",
          [r.run_id, actor, digest(text)],
        )
      ).rowCount;
      if (admitted && retry)
        await tx.query(
          "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'outstanding:no_answer',$2) ON CONFLICT DO NOTHING",
          [r.run_id, r.accepted.userId],
        );
      await tx.query('COMMIT');
      return { admitted, text, retry: admitted && retry };
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
  }
  async function thread(
    identity: NativeAgentInput,
    anyParticipant = false,
    control?: 'task.cancel' | 'task.steer' | 'task.read',
  ) {
    const found = await threadOwner(buildTaskKey(identity));
    if (!found) fail('thread_owner_required');
    const requester =
      found.accepted.userId === identity.userId &&
      (found.accepted.authorBotId ?? null) === (identity.authorBotId ?? null);
    if (!requester && !anyParticipant) fail('thread_owner_required');
    const cfg = await authorize(found, 'task.read');
    // Another participant's control is authorized as that participant, from
    // their own control message: Slack authority confirms the author of the
    // message it names, and the request's message has the requester as author.
    if (!requester && control) {
      if (typeof identity.messageTs !== 'string' || !SLACK_TS_PATTERN.test(identity.messageTs))
        fail('control_message_required');
      await authorize(
        {
          ...found,
          accepted: {
            ...found.accepted,
            messageTs: identity.messageTs,
            userId: identity.userId,
            authorBotId: identity.authorBotId ?? null,
          },
        },
        control,
      );
    }
    const delivered = await options.pool.query(
      "SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND outcome='delivered'",
      [found.run_id],
    );
    const posted = delivered.rowCount ? undefined : await postedQuestion(found.run_id);
    const stop =
      control === 'task.cancel' && !active.has(found.run_id) && !posted
        ? await latestStop(options.pool, found.task_key)
        : undefined;
    return {
      runId: found.run_id,
      owner: found.owner,
      autoReplies: coordinatorRunConfiguration(cfg, identity.teamId, identity.channelId).channel
        .autoReplies,
      muted: await threadMuted(options.pool, found.task_key),
      requester,
      requesterId: found.accepted.userId,
      ...(stop?.open ? { stoppedRunId: stop.run_id } : {}),
      question: posted?.toolCallId,
      ...(posted?.tool ? { questionTool: posted.tool } : {}),
      // A digest command is no answer to a pending plan: it goes to `digestCommand`.
      ...(ciWatch?.digests &&
      typeof identity.text === 'string' &&
      parseMrDigestCommand(identity.text, identity.installationId)
        ? { digestCommand: true }
        : {}),
    };
  }
  /**
   * A suspended question that can still be answered, posted or not
   * (its notice may still await presentation). A cancel, or the failure
   * notice that withdraws it after a settings change, ends it.
   */
  async function openQuestion(runId: string) {
    const { suspended } = await readNativeRun(options.storage, runId);
    if (!suspended) return undefined;
    const { rows } = await options.pool.query(
      "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action IN ('cancel','notice:failure',$2)",
      [runId, PREEMPTED],
    );
    return rows.length ? undefined : suspended;
  }
  /**
   * A suspended question whose notice was posted and that was neither
   * cancelled nor withdrawn with the failure notice (a settings change, or
   * the end of a fix run's watch).
   */
  async function postedQuestion(runId: string) {
    const { suspended } = await readNativeRun(options.storage, runId);
    if (!suspended) return undefined;
    const { rows } = await options.pool.query<{ action: string }>(
      "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN ('cancel','notice:failure',$2)",
      [runId, `notice:question:${suspended.toolCallId}`],
    );
    return rows.length === 1 && rows[0]!.action.startsWith('notice:question:')
      ? suspended
      : undefined;
  }
  /**
   * Whether a run may go on in `cfg`. A pipeline fix run needs its watch,
   * and the channel's GitLab assignment in `cfg` must be the one the watch
   * read the job logs through; any other run may.
   */
  async function fixAnswerable(r: IdentityRow, cfg: Awaited<ReturnType<typeof authorize>>) {
    // A mention run's prompt carries GitLab text read through the merge
    // request's assignment: only while the channel still holds it.
    const mention = r.accepted.mention;
    if (mention)
      return (
        !!ciWatch?.holds &&
        ciWatch.holds(
          r.accepted.teamId,
          r.accepted.channelId,
          mention.assignmentId,
          mention.host,
          cfg,
        )
      );
    const slug = fixRunSlug(r.accepted.eventId);
    if (slug === null) return true;
    if (!ciWatch) return false;
    const dir = options.coding?.storageDir;
    if (dir) {
      const workspaceId = digest(r.task_key);
      const watch = readWatch(dir, workspaceId, slug);
      if (watch && readStops(dir, workspaceId).outstanding.some((stop) => stopsWatch(stop, watch)))
        return false;
    }
    return ciWatch.assigned(digest(r.task_key), slug, cfg);
  }
  /**
   * A pipeline watch ended while its fix run, the thread's current owner,
   * holds a question. Without its watch the answer would be refused, so
   * the question is withdrawn as after a settings change (`notice:failure`;
   * the watch's report is its notice), and the thread takes new requests
   * again. Only the fix run of the ending watch's checkout is withdrawn. A
   * run executing now finds its watch gone itself. True while the question
   * is withdrawn (also by an earlier attempt of the report), so a retried
   * report says so too.
   */
  async function withdrawFixQuestion(r: IdentityRow, watch: CiWatch) {
    if (fixRunSlug(r.accepted.eventId) !== watch.slug || active.has(r.run_id)) return false;
    const { suspended } = await readNativeRun(options.storage, r.run_id);
    if (!suspended) return false;
    const { rows } = await options.pool.query<{ action: string }>(
      "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN ('cancel','notice:failure')",
      [r.run_id],
    );
    if (rows.some((a) => a.action === 'cancel')) return false;
    if (rows.length) return true;
    // Under the run's notice lock, with the question's notice claimed in the
    // same statement: a presentation posted the question before, or posts
    // nothing.
    if (
      await withdrawQuestion(
        options.pool,
        r.run_id,
        suspended.toolCallId,
        r.accepted.userId,
        FIX_QUESTION_WITHDRAWN,
      )
    )
      options.log.warn(
        `native failure notice run_id=${r.run_id}; question withdrawn reason=ci_watch_ended`,
      );
    return true;
  }
  /** Runs `accept` in one transaction with the task row locked, as `!mute`
   * locks it, refusing with `thread_muted` when the thread is muted. */
  async function unmutedTask<T>(
    taskKey: string,
    accept: (tx: PoolClient) => Promise<T>,
    tx?: PoolClient,
  ): Promise<T> {
    const client = tx ?? (await options.pool.connect());
    try {
      await client.query('BEGIN');
      await threadOwner(taskKey, client);
      if (await threadMuted(client, taskKey)) fail('thread_muted');
      const value = await accept(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      if (!tx) client.release();
    }
  }
  async function steer(r: IdentityRow, canonicalText: string, expectedOwner?: string) {
    const action = `steer:${r.accepted.eventId}`;
    const taken = (
      await options.pool.query<{ run_id: string; owner: string }>(
        'SELECT q.run_id, q.owner FROM native_agents.requests q JOIN native_agents.actions a ON a.run_id=q.run_id AND a.action=$2 WHERE q.task_key=$1',
        [r.task_key, action],
      )
    ).rows[0];
    if (taken) return { runId: taken.run_id, owner: taken.owner, steered: true, duplicate: true };
    const text = canonicalText.replaceAll(`<@${r.accepted.installationId}>`, '').trim();
    if (!text || !running.has(digest(r.task_key))) return undefined;
    const current = await threadOwner(r.task_key);
    const run = current && active.get(current.run_id);
    if (!current || !run || !steersInto(current, r, expectedOwner)) return undefined;
    await authorize(
      {
        ...current,
        accepted: { ...current.accepted, messageTs: r.accepted.messageTs },
      },
      'task.steer',
    );
    const result = { runId: current.run_id, owner: current.owner, steered: true };
    const record = (db: Pick<PoolClient, 'query'>) =>
      db.query(
        'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING run_id',
        [current.run_id, action, r.accepted.userId],
      );
    // An unmentioned correction is accepted only while the thread is not
    // muted: checked and recorded under the task row's lock, as `!mute` takes it.
    const inserted =
      expectedOwner === undefined
        ? await record(options.pool)
        : await unmutedTask(r.task_key, record);
    if (!inserted.rowCount) return { ...result, duplicate: true };
    if (run.corrections.add(text)) return result;
    await options.pool.query('DELETE FROM native_agents.actions WHERE run_id=$1 AND action=$2', [
      current.run_id,
      action,
    ]);
    return undefined;
  }
  async function start(
    accepted: NativeAgentInput,
    expectedOwner?: string,
    anyParticipant = false,
    newThread = false,
    /**
     * A fix run the pipeline watch admits in an existing thread;
     * whether its watch is still the one it was decided for (checked under
     * the task lock).
     */
    fix:
      | false
      | {
          current: () => boolean;
          assigned: () => Promise<boolean>;
          owner?: string;
          predecessorEvent?: string;
          retryMessageTs?: string;
          contextThrough?: string;
          /** A due follow-up occurrence: admitted once, only while it is pending. */
          followup?: { id: string; occurrence: number; dueAt: Date };
          /** `CODING_MR_MENTIONS=on`: the GitLab comment a mention run answers. */
          mention?: GitlabMention;
          /** The planning run's `changeOf`, kept by the coding run it hands over to. */
          changeOf?: string;
          continues?: Pick<
            NativeAgentInput,
            'phase' | 'reanswerOf' | 'reanswerBy' | 'handoffOf' | 'continuation'
          >;
        } = false,
    resumeStop?: true | string,
    /** A Create MR click: the answer run whose offered change it starts. */
    createChange?: string,
    reanswer?: Reanswer,
    /**
     * `!fork`: the fork whose own request this is (not stored). Admitted
     * only while the fork has not failed and its new thread has no request.
     */
    fork?: { teamId: string; sourceEventId: string },
  ) {
    if (newThread && accepted.rootTs !== accepted.messageTs) fail('new_threads_disabled');
    if ('inputFiles' in accepted || ('files' in accepted && !options.inputs))
      fail('native_files_unavailable');
    let descriptors;
    try {
      descriptors = nativeInputDescriptors(accepted.files, accepted.messageTs);
    } catch {
      fail('native_input_invalid');
    }
    const files: SlackFileDescriptorDto[] = [];
    const skipped: InputSkip[] = [];
    for (const file of descriptors) {
      const reason = ineligibleInput(file);
      if (reason) skipped.push(skippedInput(file, reason));
      else files.push(file);
    }
    // Store only the authenticated author's public identity. The action token
    // stays in process memory; it and other transport properties are never stored.
    const safe: NativeAgentInput = {
      installationId: accepted.installationId,
      teamId: accepted.teamId,
      channelId: accepted.channelId,
      rootTs: accepted.rootTs,
      eventId: accepted.eventId,
      messageTs: accepted.messageTs,
      userId: accepted.userId,
      text: '',
      canonicalText: '',
      authorBotId: accepted.authorBotId ?? null,
      ...(knownTimeZone(accepted.timeZone) ? { timeZone: accepted.timeZone } : {}),
      ...(files.length ? { files } : {}),
      ...(fix && fix.retryMessageTs ? { retryMessageTs: fix.retryMessageTs } : {}),
      // A follow-up reads the thread up to now, not just up to the request that scheduled it.
      ...(fix && fix.followup ? { contextThrough: slackTime(new Date()) } : {}),
      ...(fix && fix.contextThrough ? { contextThrough: fix.contextThrough } : {}),
      ...(fix && fix.mention ? { mention: fix.mention } : {}),
      ...(fix && fix.changeOf ? { changeOf: fix.changeOf } : {}),
      ...(fix ? fix.continues : undefined),
    };
    if (safe.mention && safe.eventId !== mentionEventId(safe.mention.host, safe.mention.noteId))
      fail('invalid_input');
    const r: IdentityRow = {
      run_id: randomUUID(),
      task_key: buildTaskKey(safe),
      owner: randomUUID(),
      accepted: safe,
      execution_policy_hash: '',
    };
    // A trusted handoff wraps the admitted text with two 4,000-character fields and instructions.
    const maxText =
      fix && fix.owner && routedFrom(safe.eventId) ? ROUTED_PROMPT_MAX : MAX_REQUEST_CHARS;
    if (
      !isRequesterId(safe.userId, safe.authorBotId) ||
      !safe.eventId ||
      safe.eventId.length > 256 ||
      typeof accepted.text !== 'string' ||
      accepted.text.length > maxText ||
      typeof accepted.canonicalText !== 'string' ||
      accepted.canonicalText.length > maxText ||
      (fork && (fork.teamId !== safe.teamId || safe.eventId !== forkEventId(fork.sourceEventId)))
    )
      fail('invalid_input');
    // A fork's new thread whose fork failed for good takes no other request:
    // its root awaits deletion. Refused silently, before and after each
    // check ahead of the task lock, and again under it.
    if (!fork && (await forkFailedThread(options.pool, r.task_key))) fail('fork_failed');
    const forkGate = async <T>(check: () => Promise<T>): Promise<T> => {
      try {
        return await check();
      } catch (error) {
        if (
          !fork &&
          error instanceof CoordinatorError &&
          (await forkFailedThread(options.pool, r.task_key))
        )
          fail('fork_failed');
        throw error;
      }
    };
    // Slack signs the interaction, but the notice or answer is bot-authored. Keep
    // the clicked request's verified Slack source for this run's authority checks.
    const clicked =
      createChange ??
      reanswer?.answerRunId ??
      (typeof resumeStop === 'string' ? resumeStop : undefined);
    const presser = safe.userId;
    let clickedSource: IdentityRow | undefined;
    if (clicked !== undefined) {
      const gone = createChange
        ? 'change_offer_unavailable'
        : reanswer
          ? 'reanswer_unavailable'
          : 'no_outstanding_stop';
      const source = (
        await options.pool.query<IdentityRow>(
          'SELECT * FROM native_agents.requests WHERE run_id=$1 AND task_key=$2',
          [clicked, r.task_key],
        )
      ).rows[0];
      if (!source) fail(gone);
      clickedSource = source;
      if (reanswer) {
        safe.userId = source.accepted.userId;
        safe.authorBotId = source.accepted.authorBotId ?? null;
        safe.reanswerOf = reanswer.answerRunId;
        safe.reanswerBy = presser;
      } else if (
        source.accepted.userId !== safe.userId ||
        (source.accepted.authorBotId ?? null) !== safe.authorBotId
      )
        fail(createChange ? 'change_requester_required' : 'stop_requester_required');
      const sourceTs = source.accepted.retryMessageTs ?? source.accepted.messageTs;
      if (!SLACK_READ_TS.test(accepted.messageTs) || accepted.messageTs <= sourceTs) fail(gone);
      safe.contextThrough = accepted.messageTs;
      safe.messageTs = sourceTs;
      if (createChange) safe.changeOf = createChange;
    }
    const admissionConfig = await forkGate(() => authorize(r, 'task.start', undefined, true));
    if (reanswer && foreignPress(safe))
      await authorize(
        { ...r, accepted: { ...safe, userId: presser, authorBotId: null } },
        'task.start',
        undefined,
        true,
        false,
      );
    const channel = coordinatorRunConfiguration(
      admissionConfig,
      safe.teamId,
      safe.channelId,
    ).channel;
    if (expectedOwner && !channel.autoReplies) fail('automatic_replies_disabled');
    // `!mute`: no unprompted reply. Checked again under the task row's lock.
    if (expectedOwner && (await threadMuted(options.pool, r.task_key))) fail('thread_muted');
    // Only unmentioned top-level posts need the channel's new-thread setting.
    // A fork is a request its sender asked for, like a mention, so it never
    // does; `newThread` stays false for it.
    if (newThread && !channel.newThreads) fail('new_threads_disabled');
    const role = (phase: RunPhase) => resolveChannelModel(admissionConfig, { ...safe, phase });
    const threadPhase = async (tx: PoolClient): Promise<RunPhase | undefined> => {
      if ((channel.codingModelKey === null && channel.planningModelKey === null) || newThread)
        return undefined;
      const { rows } = await tx.query<{ coding: boolean; planning: boolean }>(
        `SELECT bool_or(r.accepted->>'phase'='coding' OR a.action='plan-handoff') AS coding,
                bool_or(r.accepted->>'phase'='planning' OR a.action='coding-route') AS planning
           FROM native_agents.requests r
           LEFT JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action IN ('plan-handoff','coding-route')
          WHERE r.task_key=$1`,
        [r.task_key],
      );
      return rows[0]?.coding ? 'coding' : rows[0]?.planning ? 'planning' : undefined;
    };
    const previous = async (db: Pick<PoolClient, 'query'> = options.pool) =>
      (
        await db.query<IdentityRow>(
          'SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
          [r.task_key, safe.eventId],
        )
      ).rows[0];
    const duplicate = (old: IdentityRow) => {
      if (old.accepted.userId !== safe.userId) fail('wrong_actor');
      return { runId: old.run_id, owner: old.owner, duplicate: true };
    };
    const old = await previous();
    if (old) return duplicate(old);
    const automatic = newThread || expectedOwner !== undefined;
    // task.start verified that installationId is this workspace's bot user ID.
    const mention = `<@${safe.installationId}>`;
    const ownMention = botUserMention(safe.installationId);
    const command = withoutAttribution(accepted.canonicalText)
      .replace(ownMention, mention)
      .split(/\s+/);
    // A fork's prompt is literal: never a retry, a control or a correction.
    const retry =
      !automatic &&
      !fix &&
      !fork &&
      !descriptors.length &&
      command.length === 2 &&
      ((command[0] === mention && command[1]?.toLowerCase() === 'retry') ||
        (command[1] === mention && command[0]?.toLowerCase() === 'retry'));
    // A stop control must take the task lock even when a successor is active.
    if (
      !createChange &&
      !reanswer &&
      !resumeStop &&
      !retry &&
      !newThread &&
      !fix &&
      !fork &&
      !descriptors.length &&
      routedFrom(safe.eventId) === null &&
      !isHandoffEvent(safe.eventId) &&
      fixRunSlug(safe.eventId) === null
    ) {
      const steered = await steer(r, accepted.canonicalText, expectedOwner);
      if (steered) return steered;
    }
    // A used-up monthly budget refuses new work before anything is consumed:
    // offers, open stops and mute state stay. A run already running finishes.
    await forkGate(async () => {
      try {
        await options.budget?.({ teamId: safe.teamId, channelId: safe.channelId });
      } catch (error) {
        if (resumeStop && error instanceof CoordinatorError && BUDGET_REFUSALS.has(error.code)) {
          // Nothing to continue, or not theirs: the refusal a resume always
          // gets, never the budget's public one. The task lock decides later.
          const stop = await latestStop(options.pool, r.task_key);
          if (!stop?.open || (typeof resumeStop === 'string' && stop.run_id !== resumeStop))
            fail('no_outstanding_stop');
          if (
            stop.accepted.userId !== safe.userId ||
            (stop.accepted.authorBotId ?? null) !== safe.authorBotId
          )
            fail('stop_requester_required');
          if (typeof resumeStop !== 'string' && staleResume(safe.messageTs, stop))
            fail('no_outstanding_stop');
        }
        throw error;
      }
    });
    // Hold the segment lock before changing ownership. A busy refusal must
    // leave the current request usable and the new event eligible for retry.
    r.mcp_pins = fixRunSlug(safe.eventId)
      ? []
      : ((await forkGate(async () =>
          options.mcp?.accept(admissionConfig, safe, AbortSignal.timeout(options.limits.timeoutMs)),
        )) ?? []);
    // A fork's first request is answered again with the fork's full prompt.
    const reanswerFork = reanswer ? await forkPrompt(clickedSource!) : undefined;
    // Never the root's text: a fork whose `!fork` message changed has none.
    const reanswerSource =
      reanswer &&
      (reanswerFork
        ? reanswerFork.prompt
        : await options
            .requestText?.({ ...inputIdentity(clickedSource!.accepted), messageTs: safe.messageTs })
            .catch(() => null));
    const tx = await taskLock(r.task_key, admissionConfig.admission.global);
    let handedOff = false;
    /** The admission transaction is open (a committed `destination_in_use` ends it). */
    let open = true;
    let inserted;
    let prompt = accepted.canonicalText ?? accepted.text;
    try {
      await tx.query('BEGIN');
      const current = await threadOwner(r.task_key, tx);
      const existing = current && (await previous(tx));
      if (existing) {
        await tx.query('ROLLBACK');
        return duplicate(existing);
      }
      if (!fork && (await forkFailedThread(tx, r.task_key))) fail('fork_failed');
      if (fork) {
        // Serialized with the fork's own transitions on its row: a stored
        // failure refuses, and a request someone else started in the new
        // thread first makes the fork `destination_in_use` for good.
        const own = await readFork(tx, fork.teamId, fork.sourceEventId, true);
        if (!own || own.task_key !== r.task_key) fail('invalid_input');
        if (own.failed) fail(own.failed);
        const used = await tx.query(
          'SELECT 1 FROM native_agents.requests WHERE task_key=$1 LIMIT 1',
          [r.task_key],
        );
        if (used.rowCount) {
          await tx.query(
            `UPDATE native_agents.forks SET failed=$3 WHERE team_id=$1 AND source_event_id=$2
               AND run_id IS NULL AND failed IS NULL`,
            [fork.teamId, fork.sourceEventId, DESTINATION_IN_USE],
          );
          // Committed before the refusal, so the refusal rolls nothing back.
          await tx.query('COMMIT');
          open = false;
          fail(DESTINATION_IN_USE);
        }
      }
      // `!mute` silences what nobody asked for here: an unmentioned reply, a
      // CI fix run and a scheduled follow-up. `threadOwner` locked the task
      // row, as `!mute` does.
      if (
        current &&
        (expectedOwner !== undefined ||
          (fix && (fix.followup !== undefined || fixRunSlug(safe.eventId) !== null))) &&
        (await threadMuted(tx, r.task_key))
      )
        fail('thread_muted');
      const stop = current ? await latestStop(tx, r.task_key) : undefined;
      let switchedModel: string | undefined;
      if (reanswer) {
        const eligible = await reanswerEligibility(tx, r.task_key, reanswer.answerRunId, current);
        if (typeof eligible === 'string') fail(eligible);
        const target = reanswerTargets(eligible.model, options.reanswerLadder ?? [])[
          reanswer.option
        ];
        if (!target || !admissionConfig.modelPolicy.models.some((m) => m.key === target.key))
          fail('reanswer_unavailable');
        safe.boost = target;
        if (target.key !== eligible.model.key) switchedModel = target.key;
        if (foreignPress(safe) || clickedSource!.accepted.readOnly) safe.readOnly = true;
        const original = reanswerSource;
        const source = original && withoutAttribution(original).replace(ownMention, mention);
        if (!original || (!reanswerFork && !source?.replace(mention, '').trim()))
          fail('retry_source_unavailable');
        prompt = reanswerPrompt(reanswer.reason, reanswer.note, original);
      } else if (
        options.reanswerLadder?.length &&
        !safe.mention &&
        fixRunSlug(safe.eventId) === null
      ) {
        const carried = await threadModel(tx, r.task_key);
        if (carried && admissionConfig.modelPolicy.models.some((m) => m.key === carried))
          safe.boost = { key: carried };
      }
      if (fix && fix.continues) safe.phase = fix.continues.phase;
      else if (routedFrom(safe.eventId) !== null) {
        const planner = role('planning');
        const coder = role('coding');
        safe.phase =
          planner && coder && sameModelConversation(planner, coder) ? 'coding' : 'planning';
      } else if (isHandoffEvent(safe.eventId)) safe.phase = 'coding';
      else {
        const pinned = await threadPhase(tx);
        if (pinned) safe.phase = pinned;
        else if (createChange) {
          // As the early route: another planning model plans the change.
          const [answerer, planner, coder] = [role('answer'), role('planning'), role('coding')];
          if (answerer && planner && !sameModelConversation(planner, answerer))
            safe.phase = coder && sameModelConversation(planner, coder) ? 'coding' : 'planning';
        }
      }
      if (createChange) {
        if (stop?.open) fail('change_stop_outstanding');
        if (current && (await openQuestion(current.run_id)))
          fail('thread_requires_explicit_control');
        const refusal = await changeRefusal(r, admissionConfig, tx);
        if (refusal) fail(refusal);
        const request = await offeredChange(tx, r.task_key, createChange);
        if (!request) fail('change_offer_unavailable');
        prompt = request;
      }
      if (fix && fix.followup) {
        // A follow-up answers; it never continues planning or coding.
        if (safe.phase || codingThread(r.task_key)) fail('followup_coding_thread');
        safe.readOnly = true;
        // Claimed after the task row (`threadOwner` locked it), as `stop` cancels:
        // one of the two wins, and a refusal below rolls the claim back.
        // Only the occurrence the pass read and built its prompt for: an
        // unmute that moved it on leaves the replacement to a later pass.
        const { id, occurrence, dueAt } = fix.followup;
        const claimed = await tx.query<{ cron: string | null; timezone: string; expires_at: Date }>(
          `SELECT cron, timezone, expires_at FROM native_agents.followups
            WHERE id=$1 AND task_key=$2 AND state='pending' AND occurrences=$3
              AND date_trunc('milliseconds', due_at)=$4 AND due_at <= now() FOR UPDATE`,
          [id, r.task_key, occurrence, dueAt],
        );
        const f = claimed.rows[0];
        if (!f) fail('followup_not_pending');
        const next = f.cron && nextOccurrence(f.cron, f.timezone, new Date());
        if (next && next < f.expires_at)
          await tx.query(
            'UPDATE native_agents.followups SET due_at=$2, occurrences=occurrences+1 WHERE id=$1',
            [id, next],
          );
        else
          await tx.query(
            "UPDATE native_agents.followups SET state='fired', instruction='' WHERE id=$1",
            [id],
          );
      }
      if (
        expectedOwner !== undefined &&
        (stop?.open ||
          safe.phase === 'planning' ||
          safe.phase === 'coding' ||
          codingThread(r.task_key))
      )
        fail('thread_requires_explicit_mention');
      if (resumeStop) {
        if (!stop?.open || (typeof resumeStop === 'string' && stop.run_id !== resumeStop))
          fail('no_outstanding_stop');
        if (
          stop.accepted.userId !== safe.userId ||
          (stop.accepted.authorBotId ?? null) !== safe.authorBotId
        )
          fail('stop_requester_required');
        if (current && (await openQuestion(current.run_id)))
          fail('thread_requires_explicit_control');
      }
      if (retry && stop && !stop.open) fail('no_outstanding_stop');
      if (
        (retry || resumeStop) &&
        stop?.open &&
        stop.accepted.userId === safe.userId &&
        (stop.accepted.authorBotId ?? null) === safe.authorBotId
      ) {
        if (typeof resumeStop !== 'string' && staleResume(safe.messageTs, stop))
          fail('no_outstanding_stop');
        if (stop.accepted.files?.length) fail('retry_requires_original_files');
        // CI fixes borrow a Slack source for authority, but their instruction is generated.
        if (fixRunSlug(stop.accepted.eventId) || followupId(stop.accepted.eventId))
          fail('retry_source_unavailable');
        const messageTs = stop.accepted.retryMessageTs ?? stop.accepted.messageTs;
        // A Create MR run asked for its answer's change, not the request the
        // answer settled. A fork's first request was its full prompt, literal.
        const forked = stop.accepted.changeOf ? undefined : await forkPrompt(stop);
        const original = stop.accepted.changeOf
          ? await offeredChange(tx, r.task_key, stop.accepted.changeOf)
          : forked
            ? forked.prompt
            : await options
                .requestText?.({ ...inputIdentity(stop.accepted), messageTs })
                .catch(() => null);
        const source = original && withoutAttribution(original).replace(ownMention, mention);
        const instruction = source?.replace(mention, '').trim();
        if (
          !original ||
          (!forked &&
            (!instruction || (source?.includes(mention) && instruction.toLowerCase() === 'retry')))
        )
          fail('retry_source_unavailable');
        if (!(await consumeStop(tx, stop.run_id, safe.userId))) fail('no_outstanding_stop');
        safe.phase = stop.accepted.phase;
        safe.readOnly = stop.accepted.readOnly;
        safe.changeOf = stop.accepted.changeOf;
        safe.reanswerOf = stop.accepted.reanswerOf;
        safe.boost = stop.accepted.boost;
        safe.retryMessageTs = messageTs;
        prompt = `Retry the stopped request as a fresh run. Use the thread and confirmed receipts for context.\n\n${original}`;
      } else if (automatic || (stop?.open && !fix)) {
        safe.readOnly = true;
        if (stop?.open) safe.outstandingStop = { runId: stop.run_id, cause: stop.cause };
      }
      r.execution_policy_hash = (await definition(safe, admissionConfig)).hash;
      if (fix) {
        if (!current || (fix.owner !== undefined && current.owner !== fix.owner))
          fail('thread_owner_required');
        if (fix.predecessorEvent) {
          const prior = await tx.query<{ run_id: string }>(
            'SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
            [r.task_key, fix.predecessorEvent],
          );
          if (!prior.rows[0] || !(await retryableFix(tx, prior.rows[0].run_id, r.task_key)))
            fail('ci_fix_unpublished');
        } else if (
          (fixRunSlug(safe.eventId) || mentionNoteOf(safe.eventId) !== null) &&
          (await hasUncertainPublication(tx, r.task_key))
        ) {
          fail('publication_uncertain');
        }
        // Also a question whose notice awaits presentation: its run left the
        // task lock before the notice was recorded.
        if (await openQuestion(current.run_id)) fail('thread_requires_explicit_control');
        // A publication since the watch's pass read it decides in a later pass.
        if (!fix.current()) fail('ci_watch_superseded');
        // The prompt carries job logs read through the watch's GitLab
        // assignment: only while the channel still holds it.
        if (!(await fix.assigned())) fail('ci_fix_assignment_revoked');
        // The current owner's answer (the publishing run's, with the MR link;
        // one delivery per run) is presented first: a fix run taking the
        // thread now would make its recipient check fail as `stale_owner`.
        // One whose send may or may not have reached Slack is never sent
        // again: no fix run follows it, the watch ends.
        const sends = delivery.observeSends(current.run_id);
        let sent = true;
        let answer;
        try {
          answer = (
            await tx.query<{ outcome: string }>(
              'SELECT outcome FROM native_agents.deliveries WHERE run_id=$1',
              [current.run_id],
            )
          ).rows[0];
        } finally {
          sent = await sends.end();
        }
        if (fix.owner) {
          // A cancel inserts an action referencing this row. Serialize that insert with the transfer.
          await tx.query('SELECT run_id FROM native_agents.requests WHERE run_id=$1 FOR UPDATE', [
            current.run_id,
          ]);
          if (
            (
              await tx.query(
                "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
                [current.run_id],
              )
            ).rowCount
          )
            fail('handoff_cancelled');
        }
        if (answer?.outcome === 'retained') fail('answer_presentation_pending');
        if (answer?.outcome === 'uncertain') {
          // A send marks it `uncertain` before it calls Slack: a send of this
          // answer under way, or one that took it while the row was read, is
          // still presenting it; another run's send or a presentation that
          // found it taken already is not. Only one this process isn't sending
          // is unknown.
          if (sent) fail('answer_presentation_pending');
          fail('answer_delivery_unknown');
        }
      }
      if (expectedOwner) {
        // Check participation under the same lock that transfers ownership.
        // An ordinary reply cannot hijack another requester or abandon a
        // posted native question.
        if (
          !current ||
          current.owner !== expectedOwner ||
          (!anyParticipant &&
            (current.accepted.userId !== safe.userId ||
              (current.accepted.authorBotId ?? null) !== safe.authorBotId))
        )
          fail('thread_owner_required');
        if (await postedQuestion(current.run_id)) fail('thread_requires_explicit_control');
      }
      inserted = await tx.query(
        `INSERT INTO native_agents.requests(run_id,task_key,event_id,owner,accepted,execution_policy_hash,mcp_pins) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(task_key,event_id) DO NOTHING RETURNING run_id`,
        [
          r.run_id,
          r.task_key,
          safe.eventId,
          r.owner,
          safe,
          r.execution_policy_hash,
          JSON.stringify(r.mcp_pins),
        ],
      );
      if (inserted.rowCount)
        await tx.query(
          'INSERT INTO native_agents.tasks VALUES($1,$2) ON CONFLICT(task_key) DO UPDATE SET owner=excluded.owner',
          [r.task_key, r.owner],
        );
      if (inserted.rowCount && fork)
        await tx.query(
          'UPDATE native_agents.forks SET run_id=$3 WHERE team_id=$1 AND source_event_id=$2',
          [fork.teamId, fork.sourceEventId, r.run_id],
        );
      if (inserted.rowCount && switchedModel)
        await tx.query(
          'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [r.run_id, `${REANSWER_MODEL}${switchedModel}`, presser],
        );
      // A new request from a direct mention (also `retry`) unmutes the thread.
      // Answers, buttons, handoffs and automatic replies never do.
      if (
        inserted.rowCount &&
        current &&
        !expectedOwner &&
        !fix &&
        !resumeStop &&
        !createChange &&
        !reanswer &&
        !newThread &&
        (
          await tx.query(
            `UPDATE native_agents.thread_state SET muted_by=NULL, muted_at=NULL, mute_ts=$2
             WHERE task_key=$1 AND muted_at IS NOT NULL
               AND (mute_ts IS NULL OR mute_ts::numeric < $2::numeric) RETURNING task_key`,
            [r.task_key, safe.messageTs],
          )
        ).rowCount
      ) {
        await skipDueWhileMuted(tx, r.task_key);
        options.log.info(
          `native thread unmuted task=${digest(r.task_key)} actor=${safe.userId} reason=new_request`,
        );
      }
      await tx.query('COMMIT');
      if (!inserted.rowCount) return duplicate((await previous())!);
      if (current) carried.delete(current.run_id);
      handedOff = true;
      if (
        !reanswer &&
        typeof accepted.actionToken === 'string' &&
        ACTION_TOKEN_SHAPE.test(accepted.actionToken)
      )
        actionTokens.remember(tokenOwner(r), accepted.actionToken, safe.messageTs);
      return launch(r, { prompt, skipped }, tx);
    } catch (error) {
      if (open) await tx.query('ROLLBACK');
      throw error;
    } finally {
      if (!handedOff) await unlock(tx, r.task_key);
    }
  }
  async function handOff(r: IdentityRow, plan: string) {
    const prompt = `The requester confirmed this plan in the thread. Carry it out now with the sandbox tools; the confirmation holds for this thread, so don't propose it again. The repositories cloned while planning are in the workspace.\n\n${plan}`;
    await admitCodingRun(r, 'plan', handoffEventId(r.run_id), prompt, false);
  }
  /**
   * The early route: the coding run starts with the request (its admitted
   * text when the routing segment had it, the support model's restatement
   * and account) and the request's own files, which it acquires again. A
   * handoff the coding store can't give back starts nothing: the thread
   * stays on the coding model, and the requester's next message runs there.
   */
  async function handOffRoute(r: IdentityRow) {
    const storageDir = options.coding?.storageDir;
    const paths = storageDir ? workspacePaths(storageDir, digest(r.task_key)) : null;
    // A route a used-up budget refused is final, also when its file outlived a crash.
    if (
      (
        await options.pool.query(
          'SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2',
          [r.run_id, BUDGET_HANDOFF_ACTION.route],
        )
      ).rowCount
    ) {
      if (paths) removeRouteHandoff(paths, r.run_id);
      return;
    }
    const handoff = paths ? readRouteHandoff(paths, r.run_id) : null;
    if (paths === null || handoff === null) {
      options.log.warn(
        `native coding route lost run_id=${r.run_id}: no handoff on the coding store`,
      );
      return;
    }
    const outcome = await admitCodingRun(
      r,
      'route',
      routeEventId(r.run_id),
      routedPrompt(handoff),
      true,
    );
    if (outcome !== 'refused') removeRouteHandoff(paths, r.run_id);
  }
  /**
   * Presents the handing run's answer, then admits the coding run in its
   * thread as the same requester, while the handing run still owns the
   * thread (the fix run's guard), and presents the coding run's answer. A
   * second admission of the same event is a duplicate. A handing run the
   * requester stopped hands nothing over (its thread stays on the coding
   * model for the next message).
   */
  async function admitCodingRun(
    r: IdentityRow,
    kind: 'plan' | 'route',
    eventId: string,
    prompt: string,
    withFiles: boolean,
  ): Promise<'admitted' | 'cancelled' | 'refused' | 'budget'> {
    const send = options.send;
    if (!send) return 'refused';
    try {
      if (
        (
          await options.pool.query(
            "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
            [r.run_id],
          )
        ).rowCount
      ) {
        options.log.info(
          `native ${kind === 'plan' ? 'plan handoff' : 'coding route'} cancelled run_id=${r.run_id}`,
        );
        return 'cancelled';
      }
      await delivery
        .present(r.run_id, r.accepted.userId, r.owner, send)
        .catch((error: unknown) =>
          options.log.warn(
            `native handoff presentation refused run_id=${r.run_id} reason=${reason(error)}`,
          ),
        );
      const accepted: NativeAgentInput = {
        ...inputIdentity(r.accepted),
        eventId,
        text: prompt,
        canonicalText: prompt,
        // The request's own files, acquired again for the routed run.
        ...(withFiles && r.accepted.files?.length ? { files: r.accepted.files } : {}),
      };
      const guard = {
        owner: r.owner,
        current: () => true,
        assigned: async () => true,
        retryMessageTs: r.accepted.retryMessageTs,
        contextThrough: r.accepted.contextThrough,
        changeOf: r.accepted.changeOf,
      };
      let started;
      for (let attempt = 1; ; attempt++) {
        try {
          // The originating run already passed admission. Its tracked handoff drains with it.
          if (closing) throw new CoordinatorError(503, 'native_agent_closing');
          started = await start(accepted, undefined, false, false, guard);
          break;
        } catch (error) {
          if (
            attempt >= 30 ||
            !(error instanceof CoordinatorError) ||
            error.code !== 'answer_presentation_pending'
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      options.log.info(
        `native ${kind === 'plan' ? 'plan handoff' : 'coding route'} run_id=${r.run_id} coding_run_id=${started.runId}${'duplicate' in started ? ' duplicate' : ''}`,
      );
      if (!('duplicate' in started))
        await delivery.present(started.runId, accepted.userId, started.owner, send);
      return 'admitted';
    } catch (error) {
      if (error instanceof CoordinatorError && error.code === 'handoff_cancelled')
        return 'cancelled';
      options.log.warn(
        `native ${kind === 'plan' ? 'plan handoff' : 'coding route'} refused run_id=${r.run_id} reason=${reason(error)}`,
      );
      if (error instanceof CoordinatorError && BUDGET_REFUSALS.has(error.code)) {
        await budgetHandoffNotice(r, kind, error.code, send);
        return 'budget';
      }
      return 'refused';
    }
  }
  /**
   * The thread message for a coding handoff a used-up budget refused. Its
   * action is recorded first: it sends the message once, and for an early
   * route it is the mark that keeps recovery from starting the route later.
   */
  async function budgetHandoffNotice(
    r: IdentityRow,
    kind: 'plan' | 'route',
    code: string,
    send: NonNullable<NativeAgentOptions['send']>,
  ) {
    const action = BUDGET_HANDOFF_ACTION[kind];
    const text = budgetRefusalText(code);
    const recorded = await options.pool.query(
      'INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING action',
      [r.run_id, action, r.accepted.userId, digest(text)],
    );
    if (!recorded.rowCount) return;
    try {
      await send({
        operationId: noticeOperationId(r.run_id, action),
        taskKey: r.task_key,
        channel: r.accepted.channelId,
        rootTs: r.accepted.rootTs,
        requesterUserId: r.accepted.userId,
        text,
      });
    } catch (error) {
      options.log.warn(
        `native notice unconfirmed run_id=${r.run_id} notice=${action} reason=${reason(error)}`,
      );
    }
  }
  /**
   * Admits a pipeline fix run in the watch's thread as the requester of the
   * run that published, under that requester's current authority, and
   * presents its answer through the adapter's delivery. The event ID names
   * the failed pipeline, so a second admission is a duplicate.
   */
  async function startFix(
    workspaceId: string,
    watch: CiWatch,
    prompt: string,
    current: () => boolean,
  ): Promise<FixAdmission> {
    const send = options.send;
    if (!watch.fix) return { outcome: 'refused', reason: 'no fix is recorded' };
    // A fix run needs the sandbox: tried again on a later pass.
    if (sandboxRuntime && sandboxRuntime.provider === null)
      return { outcome: 'busy', reason: 'sandbox_unavailable' };
    if (!send) return { outcome: 'refused', reason: 'the agent has no delivery to the thread' };
    const accepted: NativeAgentInput = {
      installationId: watch.thread.installationId,
      teamId: watch.thread.teamId,
      channelId: watch.thread.channelId,
      rootTs: watch.thread.rootTs,
      eventId: watch.fix.eventId,
      messageTs: watch.thread.messageTs,
      userId: watch.thread.userId,
      authorBotId: watch.thread.authorBotId,
      text: prompt,
      canonicalText: prompt,
    };
    if (digest(buildTaskKey(accepted)) !== workspaceId)
      return { outcome: 'refused', reason: 'the watch names another thread' };
    let started: { runId: string; owner: string };
    try {
      const slug = watch.slug;
      const { retry, pipelineId } = watch.fix;
      started = await accept(() =>
        start(accepted, undefined, false, false, {
          current,
          ...(retry ? { predecessorEvent: fixEventId(slug, pipelineId, retry === 2 ? 1 : 0) } : {}),
          assigned: () => ciWatch?.assigned(workspaceId, slug) ?? Promise.resolve(false),
        }),
      );
    } catch (error) {
      if (error instanceof ConfigUnavailable && error.transient)
        return { outcome: 'busy', reason: error.code };
      if (error instanceof CoordinatorError && error.code === 'answer_delivery_unknown')
        return { outcome: 'delivery_unknown' };
      if (error instanceof CoordinatorError)
        return FIX_BUSY.has(error.code)
          ? { outcome: 'busy', reason: error.code }
          : { outcome: 'refused', reason: error.code };
      throw error;
    }
    void delivery
      .present(started.runId, watch.thread.userId, started.owner, send)
      .catch((error: unknown) =>
        options.log.warn(
          `native fix run presentation refused run_id=${started.runId} reason=${reason(error)}`,
        ),
      );
    return { outcome: 'started' };
  }
  /** A thread with a confirmed plan codes, also without a recorded phase (one model). */
  function codingThread(taskKey: string) {
    const dir = options.coding?.storageDir;
    return !!dir && !!readPlanConfirmation(workspacePaths(dir, digest(taskKey)));
  }
  /**
   * Why `r`'s thread can't start a merge request in `cfg`, or null when it
   * can. Judged when an answer run may offer one, when its answer is
   * delivered and when the button is pressed.
   */
  async function reanswerEligibility(
    db: Pick<PoolClient, 'query'>,
    taskKey: string,
    answerRunId: string,
    current?: IdentityRow,
  ): Promise<'reanswer_superseded' | 'reanswer_unavailable' | { model: ReanswerTarget }> {
    if (!current || current.run_id !== answerRunId) return 'reanswer_superseded';
    const a = current.accepted;
    if (
      a.phase ||
      a.mention ||
      a.changeOf ||
      a.files?.length ||
      fixRunSlug(a.eventId) ||
      followupId(a.eventId) ||
      codingThread(taskKey)
    )
      return 'reanswer_unavailable';
    const { rows } = await db.query<{ action: string }>(
      `SELECT a.action FROM native_agents.actions a
        WHERE a.run_id=$1 AND (a.action LIKE 'model:%' OR a.action IN ($2,'coding-route','plan-handoff'))
          AND EXISTS (SELECT 1 FROM native_agents.deliveries d WHERE d.run_id=a.run_id AND d.outcome='delivered')`,
      [answerRunId, STOPPED_NO_ANSWER],
    );
    const model = rows.find((row) => row.action.startsWith('model:'));
    if (!model || rows.length !== 1) return 'reanswer_unavailable';
    const stop = await latestStop(db, taskKey);
    if (stop?.open || (await openQuestion(answerRunId))) return 'reanswer_unavailable';
    const [, key, effort] = model.action.split(':');
    return { model: { key: key!, ...(isModelEffort(effort) ? { effort } : {}) } };
  }
  async function threadModel(db: Pick<PoolClient, 'query'>, taskKey: string) {
    const { rows } = await db.query<{ action: string }>(
      `SELECT a.action FROM native_agents.requests r
         JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action LIKE $2
         LEFT JOIN native_agents.thread_state s ON s.task_key=r.task_key
        WHERE r.task_key=$1 AND (s.restarted_at IS NULL OR a.created_at > s.restarted_at)
        ORDER BY a.created_at DESC LIMIT 1`,
      [taskKey, `${REANSWER_MODEL}%`],
    );
    return rows[0]?.action.slice(REANSWER_MODEL.length);
  }
  async function reanswerOffer(identity: NativeAgentInput, answerRunId: string) {
    const r: IdentityRow = {
      run_id: answerRunId,
      task_key: buildTaskKey(identity),
      owner: '',
      accepted: { ...identity, authorBotId: null },
      execution_policy_hash: '',
    };
    const cfg = await authorize(r, 'task.start', undefined, true, false);
    const eligible = await reanswerEligibility(
      options.pool,
      r.task_key,
      answerRunId,
      await threadOwner(r.task_key),
    );
    if (typeof eligible === 'string') {
      options.log.info(`reanswer offer skipped run_id=${answerRunId} reason=${eligible}`);
      return { options: [] };
    }
    const offered = Object.entries(
      reanswerTargets(eligible.model, options.reanswerLadder ?? []),
    ).flatMap(([option, target]) => {
      const model = cfg.modelPolicy.models.find((m) => m.key === target.key);
      return model ? [{ option, label: reanswerLabel(option as ReanswerOption, model) }] : [];
    });
    if (!offered.length) return { options: [] };
    const claimed = await options.pool.query(
      `INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING run_id`,
      [answerRunId, REANSWER_OFFER, identity.userId],
    );
    if (!claimed.rowCount) return { options: [] };
    options.log.info(
      `reanswer offered run_id=${answerRunId} model=${eligible.model.key} options=${offered.map((o) => o.option).join(',')}`,
    );
    return { options: offered };
  }
  async function changeRefusal(
    r: Pick<IdentityRow, 'task_key' | 'accepted'>,
    cfg: CoordinatorConfig,
    db: Pick<PoolClient, 'query'> = options.pool,
  ): Promise<'change_unavailable' | 'change_already_started' | null> {
    if (
      options.coding?.mode !== 'sandbox' ||
      !options.coding.publish ||
      !coordinatorRunConfiguration(cfg, r.accepted.teamId, r.accepted.channelId).tools.some(
        (tool) => tool.kind === 'gitlab' && tool.ready,
      )
    )
      return 'change_unavailable';
    // The receipts outlive the workspace that holds the plan.
    return codingThread(r.task_key) || (await hasPublication(db, r.task_key))
      ? 'change_already_started'
      : null;
  }
  /** The prompt for the change that the answer run offered in this thread, or null. */
  async function offeredChange(tx: PoolClient, taskKey: string, answerRunId: string) {
    const { rows } = await tx.query<{ text: string }>(
      `SELECT d.text FROM native_agents.deliveries d
         JOIN native_agents.requests r ON r.run_id=d.run_id AND r.task_key=$2
         JOIN native_agents.actions a ON a.run_id=d.run_id AND a.action=$3
        WHERE d.run_id=$1`,
      [answerRunId, taskKey, CHANGE_OFFER],
    );
    return rows[0] ? changePrompt(rows[0].text) : null;
  }
  async function scheduleFollowup(r: IdentityRow, request: FollowupRequest, instruction: string) {
    const schedule = followupSchedule(request, new Date());
    if (typeof schedule === 'string') return { error: schedule };
    const { dueAt, recurrence } = schedule;
    // A plan confirmed earlier in this run makes it a coding thread too.
    if (codingThread(r.task_key))
      return { error: 'Follow-ups are unavailable in a coding thread.' };
    const tx = await options.pool.connect();
    try {
      await tx.query('BEGIN');
      // Under the task row, as `stop` cancels: a stopped request schedules nothing.
      const owner = await threadOwner(r.task_key, tx);
      const cancelled = await tx.query(
        "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'",
        [r.run_id],
      );
      if (owner?.owner !== r.owner || cancelled.rowCount) {
        await tx.query('ROLLBACK');
        return { error: 'This request was stopped; nothing was scheduled.' };
      }
      const added = await tx.query(
        `INSERT INTO native_agents.followups(id,run_id,task_key,due_at,instruction,cron,timezone,expires_at)
         SELECT $1,$2,$3,$4,$5,$7,$8,$9
          WHERE (SELECT count(*) FROM native_agents.followups WHERE task_key=$3 AND state='pending') < $6`,
        [
          randomUUID(),
          r.run_id,
          r.task_key,
          dueAt,
          instruction,
          FOLLOWUP_PENDING_MAX,
          recurrence?.cron ?? null,
          recurrence?.timezone ?? null,
          recurrence?.expiresAt ?? null,
        ],
      );
      await tx.query('COMMIT');
      if (!added.rowCount)
        return { error: `This thread already has ${FOLLOWUP_PENDING_MAX} pending follow-ups.` };
    } catch (error) {
      await tx.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
    options.log.info(
      `native followup scheduled run_id=${r.run_id} due=${dueAt.toISOString()}${recurrence ? ` cron="${recurrence.cron}" until=${recurrence.expiresAt.toISOString()}` : ''}`,
    );
    return recurrence
      ? { scheduled: slackDate(dueAt), until: slackDate(recurrence.expiresAt) }
      : { scheduled: slackDate(dueAt) };
  }
  async function skipFollowup(
    id: string,
    why: string,
    db: Pick<PoolClient, 'query'> = options.pool,
    /** Only while the occurrence is still due at this time. */
    dueAt?: Date,
  ) {
    const skipped = await db.query(
      `UPDATE native_agents.followups SET state='skipped', instruction='' WHERE id=$1 AND state='pending'${dueAt ? " AND date_trunc('milliseconds', due_at)=$2" : ''}`,
      dueAt ? [id, dueAt] : [id],
    );
    if (skipped.rowCount) options.log.info(`native followup skipped id=${id} reason=${why}`);
  }
  /**
   * A due occurrence in a muted thread, or under a used-up budget (`why`):
   * skipped, never retried, so it never holds a place among the due ones. A
   * recurring follow-up moves to its next time while that is before its end.
   * Only the occurrence seen (`due_at`): a pass that read the mute before an
   * unmute moved it on never overwrites the unmute's next time.
   */
  async function skipDueOccurrence(
    f: {
      id: string;
      cron: string | null;
      timezone: string;
      expires_at: Date;
      occurrences: number;
      due_at: Date;
    },
    db: Pick<PoolClient, 'query'> = options.pool,
    why = 'thread_muted',
  ) {
    const next = f.cron && nextOccurrence(f.cron, f.timezone, new Date());
    if (next && next < f.expires_at) {
      const moved = await db.query(
        "UPDATE native_agents.followups SET due_at=$2 WHERE id=$1 AND state='pending' AND occurrences=$3 AND date_trunc('milliseconds', due_at)=$4",
        [f.id, next, f.occurrences, f.due_at],
      );
      if (moved.rowCount)
        options.log.info(
          `native followup skipped id=${f.id} reason=${why} next=${next.toISOString()}`,
        );
    } else await skipFollowup(f.id, why, db, f.due_at);
  }
  /**
   * In an unmute's transaction (task row locked): the occurrences that came
   * due while muted are skipped, so no pass after the unmute fires them late.
   */
  async function skipDueWhileMuted(tx: PoolClient, taskKey: string) {
    const due = await tx.query<{
      id: string;
      cron: string | null;
      timezone: string;
      expires_at: Date;
      occurrences: number;
      due_at: Date;
    }>(
      // The clock after the task row's lock, not the transaction's start: an
      // occurrence that came due while the unmute waited is skipped too.
      `SELECT id, cron, timezone, expires_at, occurrences, due_at FROM native_agents.followups
        WHERE task_key=$1 AND state='pending' AND due_at <= clock_timestamp() FOR UPDATE`,
      [taskKey],
    );
    for (const f of due.rows) await skipDueOccurrence(f, tx);
  }
  /**
   * Admits each due follow-up in its thread as the requester who scheduled
   * it, under that requester's current authority. A revoked origin or
   * authorization ends it; another refusal leaves it pending for a later
   * pass. One still waiting an hour after it was due is skipped, or moves to
   * its next run if it recurs. `start` marks it fired, or moves a recurring
   * one on, in the transaction that admits its run.
   */
  async function fireFollowups(send: NativeAgentSender) {
    const missed = await options.pool.query<{
      id: string;
      cron: string | null;
      timezone: string;
      expires_at: Date;
      due_at: Date;
    }>(
      `SELECT id, cron, timezone, expires_at, due_at FROM native_agents.followups
        WHERE state='pending' AND due_at < now() - $1 * interval '1 millisecond'`,
      [FOLLOWUP_GRACE_MS],
    );
    for (const f of missed.rows) {
      const next = f.cron && nextOccurrence(f.cron, f.timezone, new Date());
      // Only the occurrence read: an unmute that moved it on meanwhile wins.
      if (next && next < f.expires_at) {
        const moved = await options.pool.query(
          "UPDATE native_agents.followups SET due_at=$2 WHERE id=$1 AND state='pending' AND date_trunc('milliseconds', due_at)=$3",
          [f.id, next, f.due_at],
        );
        if (moved.rowCount)
          options.log.info(`native followup missed id=${f.id} next=${next.toISOString()}`);
      } else await skipFollowup(f.id, 'missed', options.pool, f.due_at);
    }
    const { rows } = await options.pool.query<{
      id: string;
      task_key: string;
      due_at: Date;
      created_at: Date;
      instruction: string;
      cron: string | null;
      timezone: string;
      expires_at: Date;
      occurrences: number;
      accepted: NativeAgentInput;
    }>(
      `SELECT f.id, f.task_key, f.due_at, f.created_at, f.instruction, f.cron, f.timezone,
              f.expires_at, f.occurrences, r.accepted
         FROM native_agents.followups f JOIN native_agents.requests r USING (run_id)
        WHERE f.state='pending' AND f.due_at <= now() ORDER BY f.due_at LIMIT 20`,
    );
    for (const f of rows) {
      if (admissionRefusal()) return;
      // Before the running guard: an occurrence due while muted is skipped
      // even if a run outlasts its due time and the thread is unmuted later.
      if (await threadMuted(options.pool, f.task_key)) {
        await skipDueOccurrence(f);
        continue;
      }
      if (running.has(digest(f.task_key))) continue;
      if (codingThread(f.task_key)) {
        await skipFollowup(f.id, 'coding_thread');
        continue;
      }
      const prompt = followupPrompt(
        f.created_at,
        f.due_at,
        f.instruction,
        f.accepted.userId,
        f.cron ? { cron: f.cron, timezone: f.timezone, expiresAt: f.expires_at } : undefined,
      );
      const accepted: NativeAgentInput = {
        ...inputIdentity(f.accepted),
        eventId: followupEventId(f.id, f.occurrences),
        text: prompt,
        canonicalText: prompt,
      };
      let started;
      try {
        started = await accept(() =>
          start(accepted, undefined, false, false, {
            current: () => true,
            assigned: async () => true,
            followup: { id: f.id, occurrence: f.occurrences, dueAt: f.due_at },
          }),
        );
      } catch (error) {
        const code = error instanceof CoordinatorError ? error.code : '';
        if (code === 'thread_muted') await skipDueOccurrence(f);
        else if (BUDGET_REFUSALS.has(code)) await skipDueOccurrence(f, options.pool, code);
        else if (FOLLOWUP_ENDING_REFUSALS.has(code)) await skipFollowup(f.id, code);
        else options.log.info(`native followup deferred id=${f.id} reason=${reason(error)}`);
        continue;
      }
      if ('duplicate' in started) continue;
      options.log.info(`native followup fired id=${f.id} run_id=${started.runId}`);
      void delivery
        .present(started.runId, accepted.userId, started.owner, send)
        .catch((error: unknown) =>
          options.log.warn(
            `native followup presentation refused run_id=${started.runId} reason=${reason(error)}`,
          ),
        );
    }
  }
  /**
   * A pipeline watch's end in its thread, once per `key` (an action
   * on the thread's current request, as the other notices); current
   * recipient authority is checked first, and a refusal drops the report.
   * A failure before the action is admitted (a database error, say) throws,
   * so the poller reports the saved end on a later pass; once admitted, the
   * send is never retried.
   */
  async function watchReport(
    watch: CiWatch | PendingWatch | { thread: TaskIdentity },
    key: string,
    text: string,
    {
      mergeRequest = false,
      withdrawing = false,
    }: {
      /**
       * A task merge request's merge or close notice (`notice:mr-status:`):
       * a send that surely did not reach the adapter frees its claim and
       * throws, so the caller tries again; any other failure still counts
       * as sent.
       */
      mergeRequest?: boolean;
      /** Posted only when it withdraws a fix run's open question. */
      withdrawing?: boolean;
    } = {},
  ) {
    const send = options.send;
    const taskKey = buildTaskKey(watch.thread);
    const r = await threadOwner(taskKey);
    if (!r) return;
    // Before the report (also one that is refused): the question is never
    // left open after its watch.
    const withdrawn = 'ended' in watch && (await withdrawFixQuestion(r, watch));
    // The status message shows this end already: nothing to withdraw, no report.
    if (withdrawing && !withdrawn) return;
    const notice = withdrawn ? `${text} ${FIX_QUESTION_WITHDRAWN}` : text;
    try {
      await authorize(r, 'task.read');
    } catch (error) {
      // A refusal (409) is final; anything else may pass. A follow-up that
      // took the thread meanwhile (`stale_owner`) is not a refusal: the next
      // pass reads the current request again.
      if (
        !(error instanceof CoordinatorError) ||
        error.status !== 409 ||
        error.code === 'stale_owner'
      )
        throw error;
      options.log.warn(
        `native notice refused run_id=${r.run_id} notice=ci-watch reason=${reason(error)}`,
      );
      return;
    }
    if (!send) return;
    const kind = mergeRequest ? 'mr-status' : 'ci-watch';
    const action = `notice:${kind}:${digest(key)}`;
    // Once per thread: also when another request took the thread meanwhile.
    const reported = await options.pool.query(
      'SELECT 1 FROM native_agents.actions a JOIN native_agents.requests q ON q.run_id=a.run_id WHERE q.task_key=$1 AND a.action=$2',
      [taskKey, action],
    );
    if (reported.rowCount) return;
    const admitted = await options.pool.query(
      'INSERT INTO native_agents.actions(run_id,action,actor,answer_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING action',
      [r.run_id, action, r.accepted.userId, digest(notice)],
    );
    if (!admitted.rowCount) return;
    const dir = options.coding?.storageDir;
    if (
      'ended' in watch &&
      dir &&
      readStops(dir, digest(taskKey)).outstanding.some((stop) => stopsWatch(stop, watch))
    )
      return;
    try {
      const sent = await send({
        operationId: noticeOperationId(r.run_id, action),
        taskKey,
        channel: r.accepted.channelId,
        rootTs: r.accepted.rootTs,
        requesterUserId: r.accepted.userId,
        text: notice,
      });
      if (sent.ts) await admit(r, `ack:${action}`);
      else options.log.warn(`native notice unconfirmed run_id=${r.run_id} notice=${kind}`);
    } catch (error) {
      if (mergeRequest && notSent(error)) {
        await options.pool.query('SELECT native_agents.release_notice_claim($1,$2)', [
          r.run_id,
          action,
        ]);
        throw error;
      }
      options.log.warn(
        `native notice unconfirmed run_id=${r.run_id} notice=${kind} reason=${reason(error)}`,
      );
    }
  }
  async function cancelRun(r: IdentityRow, actor: string) {
    const runId = r.run_id;
    await cancelCurrentRun(options.pool, runId, actor, r.task_key, r.owner);
    await abortRun(r);
  }

  async function abortRun(r: IdentityRow) {
    const runId = r.run_id;
    carried.delete(runId);
    active.get(runId)?.corrections.close();
    const stopping = active.get(runId)?.completion;
    await active.get(runId)?.abort();
    const sandbox = !r.accepted.readOnly && options.coding?.sandbox;
    if (sandbox)
      void track(
        (stopping ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => sandbox.afterCancel(digest(r.task_key))),
      );
  }

  async function recordStopCancellation(
    db: Pick<PoolClient, 'query'>,
    runId: string,
    actor: string,
  ) {
    await db.query(
      "WITH claimed AS (INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'cancel',$2),($1,'notice:cancel',$2) ON CONFLICT DO NOTHING RETURNING action) INSERT INTO native_agents.actions(run_id,action,actor) SELECT $1,'ack:notice:cancel',$2 FROM claimed WHERE action='notice:cancel' ON CONFLICT DO NOTHING",
      [runId, actor],
    );
  }

  async function acceptItem(identity: NativeAgentInput, reference: string) {
    if (
      identity.authorBotId ||
      !SLACK_TS_PATTERN.test(identity.messageTs) ||
      identity.messageTs === identity.rootTs
    )
      fail('control_message_required');
    const taskKey = buildTaskKey(identity);
    if (!(await threadOwner(taskKey))) fail('thread_owner_required');
    const coding = options.coding;
    if (!ciWatch || !coding) fail('coding_publication_unavailable');
    const workspaceId = digest(taskKey);
    const actor = inputIdentity(identity);
    const held = await watchHooks().exclusive(workspaceId, { thread: actor }, async () => {
      const r = await threadOwner(taskKey);
      if (!r) fail('thread_owner_required');
      if (requesterPosition(r.accepted) > actor.messageTs) fail('stale_owner');
      const control = { ...r, accepted: { ...r.accepted, ...actor } };
      const authorizeAccept = async () => {
        await authorize(r, 'task.read');
        await authorize(control, 'task.cancel', 'gitlab');
        if (reference.startsWith('!') && (await hasUncertainPublication(options.pool, taskKey)))
          fail('publication_uncertain');
      };
      await authorizeAccept();
      if (reference.startsWith('!')) {
        const laterStop = await options.pool.query(
          `SELECT 1 FROM native_agents.actions a JOIN native_agents.requests r USING (run_id)
           WHERE r.task_key=$1 AND a.action LIKE 'requester-control:%' AND a.action > $2 LIMIT 1`,
          [taskKey, `requester-control:${actor.messageTs}`],
        );
        if (laterStop.rowCount) return 'A newer stop took precedence. No decision was recorded.';
      }
      const context = await coding.prepare({
        identity: control.accepted,
        authorize: authorizeAccept,
        signal: AbortSignal.timeout(60000),
      });
      if (!context) fail('service_unavailable');
      return ciWatch.poller.acceptItem(
        workspaceId,
        reference,
        actor,
        context.gitlabAssignment,
        context.gitlabHost,
        authorizeAccept,
      );
    });
    if (!held.held) fail(held.reason);
    await watchReport({ thread: actor }, `accept:${actor.messageTs}`, held.value);
    return { recorded: true };
  }

  async function cancelStop(identity: NativeAgentInput, stoppedRunId: string) {
    const taskKey = buildTaskKey(identity);
    const tx = await options.pool.connect();
    try {
      await tx.query('BEGIN');
      const current = await threadOwner(taskKey, tx);
      const stop = await latestStop(tx, taskKey);
      if (!current || !stop?.open || stop.run_id !== stoppedRunId || active.has(current.run_id))
        fail('no_outstanding_stop');
      if (
        stop.accepted.userId !== identity.userId ||
        (stop.accepted.authorBotId ?? null) !== (identity.authorBotId ?? null)
      )
        fail('cancel_requester_required');
      if (
        !SLACK_TS_PATTERN.test(identity.messageTs) ||
        Number(identity.messageTs) <=
          Math.max(Number(requesterPosition(current.accepted)), Number(stop.stopped_ts))
      )
        fail('no_outstanding_stop');
      await authorize({ ...current, accepted: identity }, 'task.cancel');
      await consumeStop(tx, stop.run_id, identity.userId);
      await recordStopCancellation(tx, stop.run_id, identity.userId);
      await tx.query('COMMIT');
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
    await watchReport({ thread: inputIdentity(identity) }, `cancel:${stoppedRunId}`, CANCEL_NOTICE);
    return { recorded: true };
  }

  /**
   * `!mute`, `!unmute` and `!restart` in a thread with a task, as any channel
   * member who may start a task there (authorized on their own command
   * message). Never starts a run. `top_level` and `no_task` change nothing.
   */
  async function threadCommand(identity: NativeAgentInput, command: ThreadCommandKind) {
    const actor = inputIdentity(identity);
    if (
      !isRequesterId(actor.userId, actor.authorBotId) ||
      typeof identity.eventId !== 'string' ||
      !identity.eventId ||
      identity.eventId.length > 256 ||
      !SLACK_TS_PATTERN.test(actor.messageTs)
    )
      fail('invalid_input');
    const taskKey = buildTaskKey(actor);
    const r: IdentityRow = {
      run_id: randomUUID(),
      task_key: taskKey,
      owner: randomUUID(),
      accepted: { ...actor, eventId: identity.eventId, text: '', canonicalText: '' },
      execution_policy_hash: '',
    };
    const cfg = await authorize(r, 'task.start', undefined, true);
    if (actor.rootTs === actor.messageTs) return { outcome: 'top_level' as const };
    if (!(await threadOwner(taskKey))) return { outcome: 'no_task' as const };
    const task = digest(taskKey);
    if (command !== 'restart') {
      const tx = await options.pool.connect();
      try {
        await tx.query('BEGIN');
        // As admission locks it: an unmuting request or a follow-up's admission
        // sees the mute before or after, never half.
        await tx.query('SELECT 1 FROM native_agents.tasks WHERE task_key=$1 FOR UPDATE', [taskKey]);
        // Only a message after the one that last changed the mute applies: a
        // redelivered command never undoes a later `!unmute` or `!mute`.
        const changed =
          command === 'mute'
            ? await tx.query(
                `INSERT INTO native_agents.thread_state(task_key,muted_by,muted_at,mute_ts) VALUES($1,$2,now(),$3)
                 ON CONFLICT(task_key) DO UPDATE SET muted_by=excluded.muted_by, muted_at=excluded.muted_at,
                   mute_ts=excluded.mute_ts
                 WHERE native_agents.thread_state.muted_at IS NULL AND (native_agents.thread_state.mute_ts IS NULL
                   OR native_agents.thread_state.mute_ts::numeric < excluded.mute_ts::numeric) RETURNING task_key`,
                [taskKey, actor.userId, actor.messageTs],
              )
            : await tx.query(
                `UPDATE native_agents.thread_state SET muted_by=NULL, muted_at=NULL, mute_ts=$2
                 WHERE task_key=$1 AND muted_at IS NOT NULL
                   AND (mute_ts IS NULL OR mute_ts::numeric < $2::numeric) RETURNING task_key`,
                [taskKey, actor.messageTs],
              );
        const stale = changed.rowCount
          ? false
          : Boolean(
              (
                await tx.query(
                  'SELECT 1 FROM native_agents.thread_state WHERE task_key=$1 AND mute_ts::numeric >= $2::numeric',
                  [taskKey, actor.messageTs],
                )
              ).rowCount,
            );
        if (command === 'unmute' && changed.rowCount) await skipDueWhileMuted(tx, taskKey);
        await tx.query('COMMIT');
        if (stale) return { outcome: 'duplicate' as const };
        if (!changed.rowCount)
          return {
            outcome: command === 'mute' ? ('already_muted' as const) : ('not_muted' as const),
          };
        options.log.info(`native thread ${command}d task=${task} actor=${actor.userId}`);
        return { outcome: command === 'mute' ? ('muted' as const) : ('unmuted' as const) };
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      } finally {
        tx.release();
      }
    }
    let lock: PoolClient;
    try {
      lock = await taskLock(taskKey, cfg.admission.global);
    } catch (error) {
      if (error instanceof CoordinatorError && error.code === 'task_busy')
        return { outcome: 'busy' as const };
      throw error;
    }
    try {
      const current = await threadOwner(taskKey);
      if (!current) return { outcome: 'no_task' as const };
      // A restart sent before the thread's newest request is no news.
      if (requesterPosition(current.accepted) > actor.messageTs)
        return { outcome: 'duplicate' as const };
      // As `stop` judges a thread in flight.
      const dir = options.coding?.storageDir;
      if (
        active.has(current.run_id) ||
        handoffs.has(current.run_id) ||
        (dir !== undefined &&
          readRouteHandoff(workspacePaths(dir, task), current.run_id) !== null) ||
        (await openQuestion(current.run_id)) !== undefined
      )
        return { outcome: 'busy' as const };
      await lock.query('BEGIN');
      try {
        await lock.query('SELECT 1 FROM native_agents.tasks WHERE task_key=$1 FOR UPDATE', [
          taskKey,
        ]);
        const recorded = await lock.query(
          `INSERT INTO native_agents.thread_state(task_key,restarted_by,restarted_at,restart_event_id)
           VALUES($1,$2,now(),$3)
           ON CONFLICT(task_key) DO UPDATE SET restarted_by=excluded.restarted_by,
             restarted_at=excluded.restarted_at, restart_event_id=excluded.restart_event_id
           WHERE native_agents.thread_state.restart_event_id IS DISTINCT FROM excluded.restart_event_id
           RETURNING task_key`,
          [taskKey, actor.userId, identity.eventId],
        );
        await lock.query('COMMIT');
        if (!recorded.rowCount) return { outcome: 'duplicate' as const };
      } catch (error) {
        await lock.query('ROLLBACK');
        throw error;
      }
      options.log.info(`native thread restarted task=${task} actor=${actor.userId}`);
      return { outcome: 'restarted' as const };
    } finally {
      await unlock(lock, taskKey);
    }
  }

  /**
   * The full prompt of a fork's first request (`source` is that request, or
   * a run that retried it), for Retry, Resume and re-answer. Only while the
   * `!fork` message still stands, unedited; otherwise a null prompt, which
   * the caller refuses (`retry_source_unavailable`) after its own checks.
   * Undefined for any other request.
   */
  async function forkPrompt(source: IdentityRow) {
    const rootTs = source.accepted.retryMessageTs ?? source.accepted.messageTs;
    const fork = (
      await options.pool.query<ForkRow>(
        'SELECT * FROM native_agents.forks WHERE task_key=$1 AND root_ts=$2',
        [source.task_key, rootTs],
      )
    ).rows[0];
    if (!fork) return undefined;
    const text = await options
      .requestText?.({
        installationId: source.accepted.installationId,
        teamId: source.accepted.teamId,
        channelId: source.accepted.channelId,
        rootTs: fork.source_root_ts,
        messageTs: fork.source_message_ts,
        userId: fork.requester,
        authorBotId: fork.author_bot_id,
      })
      .catch(() => null);
    return {
      prompt: typeof text === 'string' ? unescapeEntities(fork.prompt) : null,
      literal: true as const,
    };
  }

  /**
   * `!fork`: the `!fork` message's identity, its source thread and the row
   * keys the agent derives from it (never the adapter's envelope event ID).
   */
  function forkSource(identity: NativeAgentInput) {
    const actor = inputIdentity(identity);
    let sourceTaskKey: string;
    try {
      sourceTaskKey = buildTaskKey(actor);
    } catch {
      fail('invalid_input');
    }
    if (
      !isRequesterId(actor.userId, actor.authorBotId) ||
      !/^[CG][A-Z0-9]+$/.test(actor.channelId) ||
      !SLACK_TS_PATTERN.test(actor.messageTs)
    )
      fail('invalid_input');
    const sourceEventId = forkSourceEventId(actor.channelId, actor.messageTs);
    const row: IdentityRow = {
      run_id: randomUUID(),
      task_key: sourceTaskKey,
      owner: randomUUID(),
      accepted: { ...actor, eventId: sourceEventId, text: '', canonicalText: '' },
      execution_policy_hash: '',
    };
    return {
      actor,
      sourceEventId,
      row,
      destination: (rootTs: string) => buildTaskKey({ ...actor, rootTs }),
      /** A stored row of another channel, thread, requester or bot is no row of this message. */
      matches: (fork: ForkRow) =>
        fork.source_task_key === sourceTaskKey &&
        fork.requester === actor.userId &&
        (fork.author_bot_id ?? null) === (actor.authorBotId ?? null),
    };
  }
  type ForkSource = ReturnType<typeof forkSource>;
  const forkState = (fork: ForkRow) => ({
    forkId: fork.fork_id,
    rootTs: fork.root_ts,
    runId: fork.run_id,
    sourceReplyTs: fork.source_reply_ts,
    failed: fork.failed,
    cleared: fork.cleared_at !== null,
  });
  /** One transaction on the locked row. Never holds a lock while it calls `start()`. */
  async function forkRow<T>(f: ForkSource, work: (tx: PoolClient, fork: ForkRow) => Promise<T>) {
    const tx = await options.pool.connect();
    try {
      await tx.query('BEGIN');
      const fork = await readFork(tx, f.actor.teamId, f.sourceEventId, true);
      if (!fork || !f.matches(fork)) fail('invalid_input');
      const value = await work(tx, fork);
      await tx.query('COMMIT');
      return value;
    } catch (error) {
      await tx.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }
  /**
   * A transition that may settle the fork: committed facts first, under the
   * row lock only (a stored failure, the fork's own request, any other
   * request in the new thread). Only while none holds, the new thread's task
   * lock (never waited for: a running request holds it, `task_busy`), then
   * the row lock, and the facts again; `apply` runs only then. A root found
   * by the history search is frozen first.
   */
  async function forkTransition(
    f: ForkSource,
    found?: string,
    apply?: (tx: PoolClient, fork: ForkRow) => Promise<void>,
  ) {
    const committed = await forkRow(f, async (tx, fork) => {
      if (found !== undefined && !fork.failed)
        await freezeForkRoot(tx, fork, found, f.destination(found));
      else if (found !== undefined && fork.root_ts === null && fork.failed !== DESTINATION_IN_USE) {
        // A root posted while the fork failed without one (also by another
        // delivery meanwhile): frozen on the failed row for its deletion,
        // under this row lock. A committed request there keeps it, without
        // waiting for its run; otherwise its task lock (tried, never
        // waited for) and the request check again.
        const key = f.destination(found);
        const used = async () =>
          Boolean(
            (
              await tx.query('SELECT 1 FROM native_agents.requests WHERE task_key=$1 LIMIT 1', [
                key,
              ])
            ).rowCount,
          );
        if (await used()) return { fork, facts: { inUse: true as const } };
        const held = (
          await tx.query<{ held: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1,1152)) AS held',
            [key],
          )
        ).rows[0]?.held;
        if (!held) fail('task_busy');
        if (await used()) return { fork, facts: { inUse: true as const } };
        await freezeForkRoot(tx, fork, found, key);
      }
      return { fork, facts: await settledFork(tx, fork) };
    });
    if (committed.facts) return committed;
    let key = committed.fork.task_key;
    for (let attempt = 0; attempt < 2; attempt++) {
      const tx = await options.pool.connect();
      try {
        await tx.query('BEGIN');
        if (key !== null) {
          const held = (
            await tx.query<{ held: boolean }>(
              'SELECT pg_try_advisory_xact_lock(hashtextextended($1,1152)) AS held',
              [key],
            )
          ).rows[0]?.held;
          if (!held) fail('task_busy');
        }
        const fork = await readFork(tx, f.actor.teamId, f.sourceEventId, true);
        if (!fork || !f.matches(fork)) fail('invalid_input');
        if (fork.task_key !== key) {
          // Frozen meanwhile: lock the new thread it names instead, once.
          await tx.query('ROLLBACK');
          key = fork.task_key;
          continue;
        }
        const facts = await settledFork(tx, fork);
        if (!facts) await apply?.(tx, fork);
        await tx.query('COMMIT');
        return { fork, facts };
      } catch (error) {
        await tx.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        tx.release();
      }
    }
    return fail('task_busy');
  }
  /**
   * A root a transition may freeze is confirmed first, outside the row's
   * transaction: the adapter reads it in Slack. Only while the fork has none
   * (a frozen root never changes), and for `root` only while it has not
   * failed (a failed fork freezes a root only when marked).
   */
  async function verifyForkRoot(f: ForkSource, rootTs: string, failed: boolean) {
    const stored = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
    if (!stored || !f.matches(stored) || stored.root_ts !== null) return;
    if (stored.failed && (!failed || stored.failed === DESTINATION_IN_USE)) return;
    const a = f.actor;
    await options.forkRoot?.(
      {
        installationId: a.installationId,
        teamId: a.teamId,
        channelId: a.channelId,
        rootTs: a.rootTs,
        messageTs: a.messageTs,
        userId: stored.requester,
        authorBotId: stored.author_bot_id,
      },
      rootTs,
      stored.fork_id,
    );
  }
  const forkSettled = (
    fork: ForkRow,
    facts: NonNullable<Awaited<ReturnType<typeof settledFork>>>,
  ) =>
    'admitted' in facts
      ? { ...facts.admitted, duplicate: true as const }
      : { settled: fork.failed, rootTs: fork.root_ts, cleared: fork.cleared_at !== null };
  /** The state of an existing row, and for one still open, whether its sender may still start. */
  async function forkExisting(f: ForkSource, fork: ForkRow) {
    if (!f.matches(fork)) fail('invalid_input');
    let authorization: 'allowed' | 'origin_revoked' | 'authorization_revoked' | 'unavailable';
    if (fork.run_id || fork.failed) return { ...forkState(fork), existing: true };
    try {
      await authorize(f.row, 'task.start', undefined, true);
      authorization = 'allowed';
    } catch (error) {
      authorization =
        error instanceof CoordinatorError &&
        (error.code === 'origin_revoked' || error.code === 'authorization_revoked')
          ? error.code
          : 'unavailable';
    }
    return { ...forkState(fork), existing: true, authorization };
  }
  /**
   * `POST /agents/fork`. `record` checks a new `!fork` and stores it
   * (hints: HTTP 200, refusals: 409, neither stores a row); `root` freezes
   * the new thread's root; `admit` starts the fork's request there; `link`
   * records the link-back; `fail` marks a definite refusal (`mark`) and
   * that its root was deleted (`cleared`).
   */
  async function fork(
    op: ForkOperation,
    identity: NativeAgentInput,
    body: Record<string, unknown>,
  ) {
    const f = forkSource(identity);
    const ts = (value: unknown) => {
      if (
        typeof value !== 'string' ||
        !SLACK_TS_PATTERN.test(value) ||
        Number(value) <= Number(f.actor.messageTs)
      )
        fail('invalid_input');
      return value;
    };
    switch (op) {
      case 'record': {
        const stored = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
        if (stored) return forkExisting(f, stored);
        if (typeof body.text !== 'string' || typeof body.hasFiles !== 'boolean')
          fail('invalid_input');
        await authorize(f.row, 'task.start', undefined, true);
        if (f.actor.rootTs === f.actor.messageTs) return { hint: 'top_level' as const };
        if (!(await threadOwner(f.row.task_key))) return { hint: 'no_task' as const };
        // A command that is no `!fork`, or a prompt past the request limit:
        // a final refusal of this message, unlike a malformed body.
        const command = classifyChannelCommand(body.text, f.actor.installationId);
        if (command?.kind !== 'fork') fail('fork_command_invalid');
        if (body.hasFiles) return { hint: 'files' as const };
        if (!command.prompt) return { hint: 'no_prompt' as const };
        // Only another channel's mention as the first word: this channel's is a prompt.
        const leading = FORK_LEADING_CHANNEL.exec(command.prompt)?.[1];
        if (leading && leading !== f.actor.channelId) return { hint: 'other_channel' as const };
        if (command.prompt.length > MAX_REQUEST_CHARS) fail('fork_command_invalid');
        // Before anything is posted: a used-up budget is the sender's private refusal.
        await options.budget?.({ teamId: f.actor.teamId, channelId: f.actor.channelId });
        const inserted = (
          await options.pool.query<ForkRow>(
            `INSERT INTO native_agents.forks(team_id,source_event_id,fork_id,source_task_key,requester,
               author_bot_id,source_root_ts,source_message_ts,prompt)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
            [
              f.actor.teamId,
              f.sourceEventId,
              forkId(f.actor.teamId, f.sourceEventId),
              f.row.task_key,
              f.actor.userId,
              f.actor.authorBotId ?? null,
              f.actor.rootTs,
              f.actor.messageTs,
              command.prompt,
            ],
          )
        ).rows[0];
        if (!inserted) {
          const raced = await readFork(options.pool, f.actor.teamId, f.sourceEventId);
          if (!raced) fail('invalid_input');
          return forkExisting(f, raced);
        }
        options.log.info(
          `native fork recorded fork_id=${inserted.fork_id} task=${digest(f.row.task_key)} actor=${f.actor.userId}`,
        );
        return { ...forkState(inserted), existing: false };
      }
      case 'root': {
        const rootTs = ts(body.destinationRootTs);
        await verifyForkRoot(f, rootTs, false);
        return forkRow(f, async (tx, fork) => {
          if (fork.failed)
            return { rootTs: fork.root_ts, failed: fork.failed, cleared: fork.cleared_at !== null };
          await freezeForkRoot(tx, fork, rootTs, f.destination(rootTs));
          return { rootTs: fork.root_ts };
        });
      }
      case 'admit': {
        for (const optional of [body.actionToken, body.timeZone])
          if (optional !== undefined && typeof optional !== 'string') fail('invalid_input');
        const { fork, facts } = await forkTransition(f);
        if (facts) return forkSettled(fork, facts);
        if (!fork.root_ts) fail('invalid_input');
        const handle = await start(
          {
            installationId: f.actor.installationId,
            teamId: f.actor.teamId,
            channelId: f.actor.channelId,
            rootTs: fork.root_ts,
            eventId: forkEventId(f.sourceEventId),
            messageTs: fork.root_ts,
            userId: fork.requester,
            authorBotId: fork.author_bot_id,
            text: fork.prompt,
            canonicalText: unescapeEntities(fork.prompt),
            ...(typeof body.timeZone === 'string' ? { timeZone: body.timeZone } : {}),
            ...(typeof body.actionToken === 'string' ? { actionToken: body.actionToken } : {}),
          },
          undefined,
          false,
          false,
          false,
          undefined,
          undefined,
          undefined,
          { teamId: f.actor.teamId, sourceEventId: f.sourceEventId },
        );
        options.log.info(
          `native fork ${'duplicate' in handle && handle.duplicate ? 'duplicate' : 'admitted'} fork_id=${fork.fork_id} run_id=${handle.runId}`,
        );
        return handle;
      }
      case 'link': {
        const replyTs = ts(body.sourceReplyTs);
        return forkRow(f, async (tx, fork) => {
          if (!fork.run_id) fail('invalid_input');
          if (fork.source_reply_ts === null) {
            await tx.query(
              `UPDATE native_agents.forks SET source_reply_ts=$3
                WHERE team_id=$1 AND source_event_id=$2 AND source_reply_ts IS NULL`,
              [fork.team_id, fork.source_event_id, replyTs],
            );
            fork.source_reply_ts = replyTs;
          }
          return { sourceReplyTs: fork.source_reply_ts };
        });
      }
      case 'fail': {
        if (body.phase === 'cleared') {
          if (typeof body.code !== 'string' || !DEFINITE_FORK_FAILURES.has(body.code))
            fail('invalid_input');
          return forkRow(f, async (tx, fork) => {
            if (!fork.failed || !DEFINITE_FORK_FAILURES.has(fork.failed)) fail('invalid_input');
            if (fork.cleared_at === null)
              await tx.query(
                `UPDATE native_agents.forks SET cleared_at=now()
                  WHERE team_id=$1 AND source_event_id=$2 AND cleared_at IS NULL`,
                [fork.team_id, fork.source_event_id],
              );
            return { cleared: true };
          });
        }
        const code = body.code;
        if (body.phase !== 'mark' || typeof code !== 'string' || !DEFINITE_FORK_FAILURES.has(code))
          fail('invalid_input');
        const found = body.destinationRootTs === undefined ? undefined : ts(body.destinationRootTs);
        if (found !== undefined) await verifyForkRoot(f, found, true);
        const { fork, facts } = await forkTransition(f, found, async (tx, locked) => {
          await tx.query(
            `UPDATE native_agents.forks SET failed=$3
              WHERE team_id=$1 AND source_event_id=$2 AND failed IS NULL AND run_id IS NULL`,
            [locked.team_id, locked.source_event_id, code],
          );
          locked.failed = code;
        });
        if (facts && 'admitted' in facts) return { outcome: 'admitted' as const };
        // In use: the root stays, also when a definite failure was stored without it.
        if (fork.failed === DESTINATION_IN_USE || (facts && 'inUse' in facts))
          return { outcome: 'destination_in_use' as const };
        options.log.info(`native fork failed fork_id=${fork.fork_id} reason=${fork.failed}`);
        return {
          outcome: 'marked' as const,
          code: fork.failed,
          rootTs: fork.root_ts,
          cleared: fork.cleared_at !== null,
        };
      }
    }
  }

  async function stopThread(identity: NativeAgentInput, close?: 'one' | 'all', project?: string) {
    if (
      identity.authorBotId ||
      !SLACK_TS_PATTERN.test(identity.messageTs) ||
      identity.rootTs === identity.messageTs
    )
      fail('control_message_required');
    const taskKey = buildTaskKey(identity);
    const workspaceId = digest(taskKey);
    const dir = options.coding?.storageDir;
    if (close && (!dir || !ciWatch)) fail('coding_publication_unavailable');
    const actor = inputIdentity(identity);
    for (;;) {
      const r = await threadOwner(taskKey);
      if (!r) fail('thread_owner_required');
      if (requesterPosition(r.accepted) > identity.messageTs) fail('stale_owner');
      await authorize(r, 'task.read');
      await authorize(
        { ...r, accepted: { ...r.accepted, ...actor } },
        'task.cancel',
        close ? 'gitlab' : undefined,
      );
      const waiting =
        active.has(r.run_id) ||
        handoffs.has(r.run_id) ||
        (dir !== undefined &&
          readRouteHandoff(workspacePaths(dir, workspaceId), r.run_id) !== null) ||
        (await openQuestion(r.run_id)) !== undefined ||
        (await continuationPending(r.run_id));
      const tx = await options.pool.connect();
      let cancel: boolean;
      try {
        await tx.query('BEGIN');
        const owner = await tx.query(
          'SELECT owner FROM native_agents.tasks WHERE task_key=$1 FOR UPDATE',
          [taskKey],
        );
        if (owner.rows[0]?.owner !== r.owner) {
          await tx.query('ROLLBACK');
          continue;
        }
        // After the task row, as a follow-up's admission and scheduling lock them.
        await tx.query(
          "UPDATE native_agents.followups SET state='cancelled', instruction='' WHERE task_key=$1 AND state='pending'",
          [taskKey],
        );
        const action = `requester-control:${actor.messageTs}`;
        const seen = await tx.query(
          'SELECT 1 FROM native_agents.actions a JOIN native_agents.requests r USING (run_id) WHERE r.task_key=$1 AND a.action=$2',
          [taskKey, action],
        );
        if (seen.rowCount) {
          await tx.query('ROLLBACK');
          return { recorded: true };
        }
        await tx.query('INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3)', [
          r.run_id,
          action,
          actor.userId,
        ]);
        const stop = await latestStop(tx, taskKey);
        if (stop?.open) {
          await consumeStop(tx, stop.run_id, actor.userId);
          if (!close) await recordStopCancellation(tx, stop.run_id, actor.userId);
        }
        if (ciWatch && dir) {
          const targets = new Set<string>();
          if (close) {
            for (const { slug, intent } of listIntents(dir, workspaceId))
              if (
                !project ||
                slug === project ||
                (intent &&
                  (String(intent.projectId) === project ||
                    intent.canonicalPath.toLowerCase() === project.toLowerCase()))
              )
                targets.add(slug);
            for (const { slug, pending } of listPending(dir, workspaceId))
              if (
                pending &&
                (!project ||
                  slug === project ||
                  pending.project.toLowerCase() === project.toLowerCase())
              )
                targets.add(slug);
            if (!targets.size) fail('no_task_merge_request');
            if (close === 'one' && targets.size !== 1) fail('specify_task_project');
          }
          recordStop(dir, workspaceId, r.run_id, actor, [...targets]);
        }
        cancel = waiting || active.has(r.run_id);
        if (cancel) await recordStopCancellation(tx, r.run_id, actor.userId);
        await tx.query('COMMIT');
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      } finally {
        tx.release();
      }
      if (cancel) await abortRun(r);
      break;
    }
    if (!dir || !ciWatch)
      await watchReport(
        { thread: actor },
        `stop:${identity.messageTs}`,
        `Stopped by <@${identity.userId}>.`,
      );
    return { recorded: true };
  }

  async function reportStop(workspaceId: string, stop: WatchStop, observations: string[]) {
    const text = [`Stopped by <@${stop.thread.userId}>.`, ...observations];
    const r = await threadOwner(buildTaskKey(stop.thread));
    if (!r) return;
    if (r.run_id === stop.runId && (await openQuestion(r.run_id)))
      await recordStopCancellation(options.pool, r.run_id, stop.thread.userId);
    if (stop.close.length) {
      try {
        const identity = { ...r.accepted, ...stop.thread };
        const authorizeClose = async () => {
          await authorize({ ...r, accepted: identity }, 'task.cancel', 'gitlab');
        };
        await authorizeClose();
        const context = await options.coding!.prepare({
          identity,
          authorize: authorizeClose,
          signal: AbortSignal.timeout(60000),
        });
        if (!context) fail('service_unavailable');
        for (const slug of stop.close) {
          const intent = readIntent(context.storageDir, workspaceId, slug);
          if (!intent || context.gitlabAssignment.instanceId !== intent.assignment.instanceId) {
            text.push(`The GitLab assignment for ${slug} could not be confirmed.`);
            continue;
          }
          if (
            intent.updatedAtMs > stop.atMs &&
            intent.runId !== stop.runId &&
            stop.pending[slug] !== intent.runId
          ) {
            text.push(`A later request published ${slug}. Its merge request stays as it is.`);
            continue;
          }
          if (intent.mrIid === null && stop.pending[slug] === intent.runId) {
            text.push(
              `No task merge request for ${intent.canonicalPath} could be confirmed for closure.`,
            );
            continue;
          }
          const claim = await options.pool.query(
            'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING action',
            [stop.runId, `close:${stop.thread.messageTs}:${digest(slug)}`, stop.thread.userId],
          );
          if (claim.rowCount)
            text.push(await changeTaskMrState({ ...context, workspaceId }, 'close', slug));
          else
            text.push(`A close was already attempted for ${slug}. Check GitLab for its outcome.`);
        }
      } catch {
        text.push(
          'Closing the requested task merge requests could not be confirmed. Check GitLab.',
        );
      }
    }
    if (Object.keys(stop.watches).length || Object.keys(stop.pending).length)
      text.push('The CI watch ends.');
    await watchReport(stop, `stop:${stop.thread.messageTs}`, text.join(' '));
  }
  function watchHooks(): CiWatchHooks {
    return {
      busy: (workspaceId) => running.has(workspaceId),
      fixRun: async (watch, eventId) => {
        const found = (
          await options.pool.query<{ run_id: string }>(
            'SELECT run_id FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
            [buildTaskKey(watch.thread), eventId],
          )
        ).rows[0];
        if (!found) return { state: 'none' };
        // Active, or suspended on a question that wasn't cancelled: also
        // while its notice awaits presentation, after the run left `active`.
        const waiting =
          active.has(found.run_id) || (await openQuestion(found.run_id)) !== undefined;
        if (waiting) return { state: 'waiting', runId: found.run_id };
        return {
          state: 'ended',
          runId: found.run_id,
          ...((await retryableFix(options.pool, found.run_id, buildTaskKey(watch.thread)))
            ? { transientConfigRefusal: true }
            : {}),
        };
      },
      stopped: reportStop,
      admitFix: startFix,
      receipt: async (runId, project) => {
        // A damaged pending record's run ID names no publication: the record
        // goes instead of failing the query on every pass.
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(runId))
          return null;
        const found = (
          await options.pool.query<{
            outcome: string;
            evidence: { commit?: unknown; publicationId?: string; created?: unknown } | null;
          }>(
            'SELECT outcome,evidence FROM native_agents.publications WHERE run_id=$1 AND project=$2',
            [runId, project],
          )
        ).rows[0];
        if (!found) return null;
        const commit = found.evidence?.commit;
        return {
          outcome: found.outcome,
          commit: typeof commit === 'string' ? commit : null,
          publicationId: found.evidence?.publicationId,
          created: found.evidence?.created === true,
        };
      },
      uncertain: (thread) => hasUncertainPublication(options.pool, buildTaskKey(thread)),
      report: (_workspaceId, watch, key, text, report) =>
        watchReport(watch, key, text, { withdrawing: report?.withdrawing === true }),
      ...(ciWatch?.status
        ? {
            status: (_workspaceId: string, watch: CiWatch, inputs: Partial<MergeRequestInputs>) =>
              ciWatch.status!.update(watch, inputs, mergeRequestHooks()),
            opened: (_workspaceId: string, mr: PublishedMergeRequest, thread: WatchThread) =>
              ciWatch.status!.record(options.pool, buildTaskKey(thread), mr),
          }
        : {}),
      ...(ciWatch?.digests
        ? {
            comments: async (watch: CiWatch, mr: Parameters<MergeRequestDigests['observe']>[2]) => {
              const row = await readMergeRequest(options.pool, watch);
              if (row?.digest != null) await ciWatch.digests!.observe(options.pool, row, mr);
            },
          }
        : {}),
      ended: (workspaceId) => {
        ciWatch?.recheck(workspaceId);
        sandboxRuntime?.provider?.watchEnded?.(workspaceId);
      },
      exclusive: async (workspaceId, watch, action) => {
        const taskKey = buildTaskKey(watch.thread);
        if (digest(taskKey) !== workspaceId)
          return { held: false, reason: 'the watch names another thread' };
        const refusal = admissionRefusal();
        if (refusal) return { held: false, reason: refusal };
        return underTaskLock({ taskLock, unlock }, taskKey, action, (line) =>
          options.log.warn(`ci watch ${line}`),
        );
      },
    };
  }
  function taskIdentity(taskKey: string): TaskIdentity {
    const identity = parseTaskKey(taskKey);
    if (!identity) throw new Error('the merge request names no thread');
    return identity;
  }
  function mergeRequestHooks(): MergeRequestStatusHooks {
    return {
      db: options.pool,
      show: showMergeRequestStatus,
      // Once per thread and key, as the watch's reports; one that surely
      // did not reach the adapter is sent again by a later update.
      notice: (row, key, text) =>
        watchReport({ thread: taskIdentity(row.taskKey) }, key, text, { mergeRequest: true }),
      watched: (row) => {
        const workspaceId = digest(row.taskKey);
        return running.has(workspaceId) || !!ciWatch?.poller.reads(workspaceId, row);
      },
      halted: () => admissionRefusal() !== null,
    };
  }
  /** `CODING_MR_DIGESTS=on`: the digest pass's messages are thread notices, as a merge's. */
  function mergeRequestDigestHooks(): MergeRequestDigestHooks {
    const { db, notice, halted } = mergeRequestHooks();
    return {
      db,
      notice,
      halted,
      assignment: async (row) => {
        const { teamId, channelId } = taskIdentity(row.taskKey);
        return ciWatch!.assignment!(teamId, channelId, row.assignmentId, row.host);
      },
    };
  }
  /**
   * `CODING_MR_DIGESTS=on`: a thread reply `@<bot> watch !<iid>` or
   * `@<bot> stop watching [!<iid>]` (`parseMrDigestCommand`) by the requester
   * of the thread's task merge request turns its comment digests on or off
   * (off without a number: all of the requester's in the thread); the
   * fixed answer goes back to the thread. Null for anything else (and with
   * the switch off): the reply is an ordinary request. No run, no model.
   */
  async function digestCommand(
    accepted: NativeAgentInput,
    newThread: boolean,
  ): Promise<{ reply: string } | null> {
    const digests = ciWatch?.digests;
    if (
      !digests ||
      newThread ||
      typeof accepted?.text !== 'string' ||
      'inputFiles' in accepted ||
      accepted.files?.length ||
      accepted.rootTs === accepted.messageTs ||
      !isRequesterId(accepted.userId, accepted.authorBotId ?? null)
    )
      return null;
    const command = parseMrDigestCommand(accepted.text, accepted.installationId);
    if (!command) return null;
    let taskKey: string;
    try {
      taskKey = buildTaskKey(accepted);
    } catch {
      return null;
    }
    // The root of a fork refused for good answers nothing, as `start` doesn't.
    const forkFailed = async () => {
      if (await forkFailedThread(options.pool, taskKey)) fail('fork_failed');
    };
    await forkFailed();
    const identity: NativeAgentInput = {
      installationId: accepted.installationId,
      teamId: accepted.teamId,
      channelId: accepted.channelId,
      rootTs: accepted.rootTs,
      eventId: accepted.eventId,
      messageTs: accepted.messageTs,
      userId: accepted.userId,
      text: '',
      canonicalText: '',
      authorBotId: accepted.authorBotId ?? null,
    };
    // The author's current authority in the channel, as for a request. A
    // refusal while the fork failed meanwhile stays silent, as in `start`.
    try {
      await authorize(
        {
          run_id: randomUUID(),
          task_key: taskKey,
          owner: randomUUID(),
          accepted: identity,
          execution_policy_hash: '',
        },
        'task.start',
        undefined,
        true,
      );
    } catch (error) {
      if (error instanceof CoordinatorError) await forkFailed();
      throw error;
    }
    const rows = await threadMergeRequests(options.pool, taskKey);
    const { mrIid } = command;
    const chosen =
      mrIid !== undefined
        ? rows.filter((row) => row.status === 'open' && row.mrIid === mrIid)
        : rows.filter((row) => row.digest != null);
    const answer = async (reply: string, outcome: string) => {
      await forkFailed();
      options.log.info(`native mr digest command kind=${command.kind} outcome=${outcome}`);
      return { reply };
    };
    if (!chosen.length)
      return mrIid !== undefined
        ? answer(DIGEST_REPLIES.noMergeRequest(mrIid), 'no_merge_request')
        : answer(DIGEST_REPLIES.noneOn, 'none_on');
    // Only merge requests whose opening run this person asked for: a thread
    // may hold another requester's too.
    const own: MergeRequestRow[] = [];
    for (const row of chosen) {
      const opened = (
        await options.pool.query<{ accepted: NativeAgentInput }>(
          'SELECT accepted FROM native_agents.requests WHERE run_id=$1 AND task_key=$2',
          [row.openedRunId, taskKey],
        )
      ).rows[0]?.accepted;
      if (
        opened?.userId === identity.userId &&
        (opened.authorBotId ?? null) === identity.authorBotId
      )
        own.push(row);
    }
    if (!own.length) return answer(DIGEST_REPLIES.notRequester, 'not_requester');
    if (mrIid === undefined) {
      await digests.stop(options.pool, own);
      return answer(DIGEST_REPLIES.stopped, 'stopped');
    }
    // An IID is a project's own: the thread may hold the same one of two projects.
    if (own.length > 1)
      return answer(
        DIGEST_REPLIES.ambiguous(
          mrIid,
          own.map((row) => row.mrUrl),
        ),
        'ambiguous',
      );
    if (command.kind === 'stop') {
      if (own[0]!.digest != null) await digests.stop(options.pool, own);
      return answer(DIGEST_REPLIES.stoppedOne(mrIid), 'stopped');
    }
    await digests.watch(options.pool, own);
    return answer(DIGEST_REPLIES.watching(mrIid), 'watching');
  }
  /**
   * Posts or edits a task merge request's status message in its thread, as
   * the thread's current request (its authority is checked first; a refusal
   * shows nothing). The message's timestamp, or null when refused.
   */
  async function showMergeRequestStatus(row: MergeRequestRow, text: string) {
    const show = options.mergeRequestStatus;
    const r = await threadOwner(row.taskKey);
    if (!r || !show) return null;
    try {
      await authorize(r, 'task.read');
    } catch (error) {
      if (
        !(error instanceof CoordinatorError) ||
        error.status !== 409 ||
        error.code === 'stale_owner'
      )
        throw error;
      options.log.warn(
        `native notice refused run_id=${r.run_id} notice=mr-status reason=${reason(error)}`,
      );
      return null;
    }
    const shown = await show({
      taskKey: row.taskKey,
      channel: r.accepted.channelId,
      rootTs: r.accepted.rootTs,
      requesterUserId: r.accepted.userId,
      messageTs: r.accepted.messageTs,
      authorBotId: r.accepted.authorBotId ?? null,
      mergeRequest: row.mrUrl,
      text,
      ...(row.statusTs ? { ts: row.statusTs } : {}),
    });
    return typeof shown.ts === 'string' ? shown.ts : null;
  }
  /**
   * `CODING_MR_MENTIONS=on`: admits a mention run in the merge request's
   * thread as the requester of the run that opened it, under that
   * requester's current authority and the checks of a fix run, and
   * presents its answer as the GitLab reply. The event ID names the
   * comment, so a second admission is a duplicate.
   */
  async function startMention(
    mr: MergeRequestRow,
    mention: GitlabMention,
    prompt: string,
  ): Promise<MentionAdmission> {
    const holds = ciWatch?.holds;
    if (!holds) return { outcome: 'refused', reason: 'mentions are off', authority: false };
    // A mention run needs the sandbox: tried again on a later pass.
    if (sandboxRuntime && sandboxRuntime.provider === null)
      return { outcome: 'busy', reason: 'sandbox_unavailable' };
    const opened = (
      await options.pool.query<IdentityRow>(
        'SELECT * FROM native_agents.requests WHERE run_id=$1 AND task_key=$2',
        [mr.openedRunId, mr.taskKey],
      )
    ).rows[0];
    if (!opened)
      return { outcome: 'refused', reason: 'the merge request names no request', authority: false };
    const accepted: NativeAgentInput = {
      installationId: opened.accepted.installationId,
      teamId: opened.accepted.teamId,
      channelId: opened.accepted.channelId,
      rootTs: opened.accepted.rootTs,
      messageTs: opened.accepted.messageTs,
      userId: opened.accepted.userId,
      authorBotId: opened.accepted.authorBotId ?? null,
      eventId: mentionEventId(mention.host, mention.noteId),
      text: prompt,
      canonicalText: prompt,
    };
    let started: { runId: string; owner: string };
    try {
      started = await accept(() =>
        start(accepted, undefined, false, false, {
          current: () => true,
          assigned: () =>
            holds(accepted.teamId, accepted.channelId, mention.assignmentId, mention.host),
          mention,
        }),
      );
    } catch (error) {
      // Slack verified that the requester lost the thread (left the channel):
      // the authority refusal. Any other Slack failure is tried again.
      if (error instanceof AuthorityDenied)
        return { outcome: 'refused', reason: 'requester_authority_denied', authority: true };
      if (error instanceof ConfigUnavailable && error.transient)
        return { outcome: 'busy', reason: error.code };
      if (error instanceof CoordinatorError)
        return FIX_BUSY.has(error.code)
          ? { outcome: 'busy', reason: error.code }
          : {
              outcome: 'refused',
              reason: error.code,
              authority: MENTION_AUTHORITY_CODE.test(error.code),
            };
      throw error;
    }
    const r = await row(started.runId, accepted.userId, started.owner);
    // The pass starts the presentation once it recorded the admission and
    // wrote the initial status line.
    return {
      outcome: 'started',
      runId: started.runId,
      present: () => void track(presentMention(r, accepted.userId, started.owner, mention)),
    };
  }
  /** A mention run's presentation; one that fails still answers the comment once. */
  function presentMention(r: IdentityRow, actor: string, owner: string, mention: GitlabMention) {
    return presentMentionRun({
      runId: r.run_id,
      present: () => delivery.present(r.run_id, actor, owner, mentionSender(r, mention)),
      refuse: async (refusal) => {
        await mentionReply(r, mention, { refusal });
      },
      log: options.log,
    });
  }
  /** A mention run's answer and notices: its GitLab reply (`mentionReply`). */
  function mentionSender(r: IdentityRow, mention: GitlabMention): NativeAgentSender {
    return async (value) => ({
      ts: `gitlab-note:${await mentionReply(r, mention, { text: value.text })}`,
    });
  }
  /**
   * Every GitLab reply of a mention run, through `sendMentionReply`: one per
   * run (`gitlab-reply:<note>`), taken after every read and check,
   * immediately before the dispatch. An answer or notice goes only while
   * the merge request is still this thread's open task merge request of the
   * same assignment (otherwise its fixed refusal follows at once); a checkout
   * that held unpublished Slack work turns it into the `unavailable`
   * refusal, whatever the run said. The fixed refusal (`refusal`) names the
   * run's commit on such a merge request, and its claim withholds a retained
   * answer, so the thread's later mentions don't wait on it. A reply that
   * never reached GitLab gives the claim back: a later pass sends it again,
   * `MENTION_REPLY_ATTEMPTS` times; an answer's or notice's last attempt
   * ends in the fixed refusal, the refusal's in nothing more.
   */
  async function mentionReply(
    r: IdentityRow,
    mention: GitlabMention,
    reply: { text: string } | { refusal: MentionRefusal },
  ): Promise<number> {
    const refusal = 'refusal' in reply;
    const claim = () =>
      claimMentionReply(options.pool, r.run_id, mention.noteId, r.accepted.userId, refusal);
    // What the prepared reply is: the merge request it may name, while it is
    // still this thread's open task merge request, and its refusal, if any.
    const prepared: { current?: MergeRequestRow; refused?: MentionRefusal } = {};
    const noteId = await sendMentionReply({
      runId: r.run_id,
      prepare: async () => {
        const mentions = ciWatch?.mentions;
        if (!mentions) throw new Error('mentions are off');
        const tracked = await readMergeRequest(options.pool, mention);
        const current =
          tracked?.status === 'open' &&
          tracked.taskKey === r.task_key &&
          tracked.assignmentId === mention.assignmentId
            ? tracked
            : undefined;
        let body: { body: string } | { refusal: MentionRefusal };
        if ('text' in reply) {
          if (!current)
            throw new GitlabNotSentError(
              "the merge request is no longer this thread's open task merge request",
              true,
            );
          // Its checkout held unpublished Slack work: the fixed refusal.
          const unavailable = !!(
            await options.pool.query(
              'SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action=$2',
              [r.run_id, MENTION_UNAVAILABLE],
            )
          ).rowCount;
          body = unavailable ? { refusal: 'unavailable' } : { body: gitlabReplyText(reply.text) };
          prepared.refused = unavailable ? 'unavailable' : undefined;
        } else {
          // The run pushed to this merge request already: the refusal names
          // its commit, through the guarded reply of an open task merge
          // request. The run's answer stays withheld.
          const text =
            current &&
            mentionRefusalReply(
              reply.refusal,
              r.run_id,
              current.mrUrl,
              await publicationReceipts(r),
            );
          body = text ? { body: text } : { refusal: reply.refusal };
          prepared.refused = reply.refusal;
        }
        prepared.current = current;
        return () => mentions.replyToRun(r.task_key, mention, body);
      },
      claim,
      release: () => releaseMentionReply(options.pool, r.run_id, mention.noteId, r.accepted.userId),
      ...(refusal ? { close: claim } : {}),
      log: options.log,
    });
    const { current, refused } = prepared;
    options.log.info(
      `native mention reply run_id=${r.run_id} note=${noteId}${refused ? ` refusal=${refused}` : ''}`,
    );
    await settleMention(options.pool, r.run_id, refused ? 'failed' : 'done').catch(
      (error: unknown) =>
        options.log.warn(`gitlab mention not settled run_id=${r.run_id} reason=${reason(error)}`),
    );
    if (current) await mentionReplied(r, mention, current);
    return noteId;
  }
  /**
   * The merge request's status line once GitLab confirmed a mention run's
   * reply (its answer or the fixed refusal): a publication's pipeline watch
   * shows its own line; otherwise the reply. Never throws.
   */
  async function mentionReplied(r: IdentityRow, mention: GitlabMention, tracked: MergeRequestRow) {
    const published = (await publicationReceipts(r).catch(() => [])).some(
      (p) => p.outcome === 'confirmed',
    );
    if (!published)
      await ciWatch?.status
        ?.update(
          tracked,
          { watchText: `Replied to a GitLab comment by @${mention.username}.` },
          mergeRequestHooks(),
        )
        .catch((error: unknown) =>
          options.log.warn(`mr status kept run_id=${r.run_id} reason=${reason(error)}`),
        );
  }
  function gitlabMentionHooks(): GitlabMentionHooks {
    return {
      db: options.pool,
      admit: startMention,
      status: async (mr, text) => {
        await ciWatch?.status?.update(mr, { watchText: text }, mergeRequestHooks());
      },
      halted: () => admissionRefusal() !== null,
      resend: () =>
        resendMentions().catch((error: unknown) =>
          options.log.warn(`gitlab mention resend failed reason=${reason(error)}`),
        ),
    };
  }
  /**
   * The mention runs whose GitLab reply (answer, notice or fixed refusal)
   * never reached GitLab, whichever run owns the thread now: each is
   * presented again (a guarded send, or the fixed refusal).
   */
  async function resendMentions() {
    const rows = await unsentMentionRuns(options.pool);
    for (const found of rows) {
      if (admissionRefusal() !== null) return;
      if (active.has(found.run_id)) continue;
      const r = await row(found.run_id, found.actor, found.owner).catch(() => null);
      if (!r?.accepted.mention) continue;
      options.log.info(`native mention answer sent again run_id=${found.run_id}`);
      await presentMention(r, found.actor, found.owner, r.accepted.mention);
    }
  }
  async function resume(
    runId: string,
    actor: string,
    owner: string,
    toolCallId: string,
    answer: string,
    via?: 'button' | 'reply',
    /** An unmentioned thread reply: refused while the thread is muted. */
    unprompted = false,
  ) {
    const r = await row(runId, actor, owner);
    if (
      !toolCallId ||
      toolCallId.length > 256 ||
      typeof answer !== 'string' ||
      !answer.trim() ||
      answer.length > MAX_RESUME_ANSWER_CHARS
    )
      fail('invalid_resume');
    const current = await authorize(r, 'task.steer');
    const lock = await taskLock(r.task_key, current.admission.global);
    if (unprompted)
      try {
        await unmutedTask(r.task_key, async () => undefined, lock);
      } catch (error) {
        await unlock(lock, r.task_key);
        throw error;
      }
    return launch(
      r,
      { answer, toolCallId, ...(via === 'button' || via === 'reply' ? { via } : {}) },
      lock,
    );
  }
  async function result(runId: string, actor: string, owner: string) {
    const r = await row(runId, actor, owner);
    await authorize(r, 'task.read');
    const completion = active.get(runId)?.completion;
    if (completion) {
      const value = await completion;
      await authorize(r, 'task.read');
      await checkInputs(r, AbortSignal.timeout(90000));
      return value;
    }
    const inspection = await inspect(runId, actor, owner);
    const retained = (
      await options.pool.query('SELECT text FROM native_agents.deliveries WHERE run_id=$1', [runId])
    ).rows[0];
    return { ...inspection, owner, text: retained?.text };
  }
  async function inspect(runId: string, actor: string, owner: string) {
    const r = await row(runId, actor, owner);
    await authorize(r, 'task.read');
    await checkInputs(r, AbortSignal.timeout(90000));
    const { native, status, suspended } = await readNativeRun(options.storage, runId);
    const actions = (
      await options.pool.query(
        'SELECT action,actor,answer_hash,created_at FROM native_agents.actions WHERE run_id=$1 ORDER BY created_at',
        [runId],
      )
    ).rows;
    const delivery =
      (
        await options.pool.query(
          'SELECT operation_id,sha256,bytes,outcome,slack_ts FROM native_agents.deliveries WHERE run_id=$1',
          [runId],
        )
      ).rows[0] ?? null;
    return {
      runId,
      // The requester message or button click that started the run.
      messageTs: requesterPosition(r.accepted),
      ...(routedFrom(r.accepted.eventId) ? { routingRunId: routedFrom(r.accepted.eventId) } : {}),
      native,
      suspended,
      actions,
      webSearch: actions.flatMap((a) => {
        const match = /^web-search:([a-f0-9]{64}):(\d+)$/.exec(a.action);
        return match ? [{ id: match[1], results: Number(match[2]) }] : [];
      }),
      webCitations: actions.flatMap((a) => {
        const match = /^web-citation:([a-f0-9]{64})$/.exec(a.action);
        return match ? [match[1]] : [];
      }),
      // Only with coding on, so an answer-only inspection is unchanged.
      ...(options.coding
        ? {
            coding: actions.flatMap((a) => {
              const match = /^coding:([a-z_]{1,64}):([a-f0-9]{64})$/.exec(a.action);
              return match ? [{ tool: match[1], id: match[2] }] : [];
            }),
            publications: await publicationReceipts(r),
          }
        : {}),
      // Successful Code Mode scripts: a hash of the call ID and the tool IDs
      // of the reads each completed.
      codeMode: actions.flatMap((a) => {
        const match =
          /^code-mode:([a-f0-9]{64}):((?:[A-Za-z0-9_]{1,64},)*[A-Za-z0-9_]{1,64})?$/.exec(a.action);
        return match ? [{ id: match[1], reads: match[2]?.split(',') ?? [] }] : [];
      }),
      webFetch: actions.flatMap((a) => {
        const match = /^web-fetch:([a-f0-9]{64}):([a-f0-9]{64}):([a-f0-9]{64}):(\d+)$/.exec(
          a.action,
        );
        return match
          ? [{ id: match[1], url: match[2], sha256: match[3], bytes: Number(match[4]) }]
          : [];
      }),
      delivery,
      // A long answer's file: the Slack file ID, or unattached after a failed upload.
      answerFile:
        actions.flatMap((a) => {
          const match = /^answer-file:(F[A-Z0-9]+|unattached)$/.exec(a.action);
          return match
            ? [
                match[1] === 'unattached'
                  ? { attached: false, sha256: a.answer_hash }
                  : { attached: true, fileId: match[1], sha256: a.answer_hash },
              ]
            : [];
        })[0] ?? null,
      active: active.has(runId),
      receipt: actions.some((a) => a.action === 'cancel')
        ? 'Cancellation recorded. Unconfirmed work will not restart or deliver.'
        : !delivery && !active.has(runId) && status !== 'suspended'
          ? 'No confirmed result. Admitted work is never automatically restarted.'
          : undefined,
    };
  }
  const delivery = createNativeAgentDelivery(options, receipts, authority, {
    track,
    result,
    inspect,
    answerable: fixAnswerable,
    senderFor: (r, send) => (r.accepted.mention ? mentionSender(r, r.accepted.mention) : send),
    changeOfferable: async (r, cfg) => (await changeRefusal(r, cfg)) === null,
    retryAllowed: () => !closing,
    admitFailureNotice,
  });
  const createdAt = new Date();
  let deferredRecovery: NodeJS.Timeout | undefined;
  function recoveryBlocked() {
    if (closing) return true;
    const now = performance.now();
    const current = liveLease(now);
    if (!current) return false;
    deferredRecovery ??= setTimeout(recoverInterrupted, Math.ceil(current.expiresAt - now)).unref();
    return true;
  }
  function recoverInterrupted() {
    clearTimeout(deferredRecovery);
    deferredRecovery = undefined;
    return track(
      presentInterrupted().catch((error: unknown) =>
        options.log.warn(`native interrupted run recovery failed reason=${reason(error)}`),
      ),
    );
  }
  let recoveryPasses = 0;
  async function continueRun(cut: IdentityRow, send: NativeAgentSender) {
    const a = cut.accepted;
    const refuse = async (code: string) => {
      options.log.warn(`native continuation refused run_id=${cut.run_id} reason=${code}`);
      await options.pool.query(
        'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [cut.run_id, CONTINUATION_REFUSED, a.userId],
      );
    };
    if ((a.continuation ?? 0) >= MAX_CONTINUATIONS) return refuse('continuation_limit');
    const dir = options.coding?.storageDir;
    const confirmed = dir && readPlanConfirmation(workspacePaths(dir, digest(cut.task_key)));
    let started;
    try {
      started = await accept(() =>
        start(
          {
            ...inputIdentity(a),
            eventId: continuationEventId(cut.run_id),
            text: CONTINUATION_PROMPT,
            canonicalText: CONTINUATION_PROMPT,
            timeZone: a.timeZone,
          },
          undefined,
          false,
          false,
          {
            owner: cut.owner,
            current: () => true,
            assigned: async () => true,
            retryMessageTs: a.retryMessageTs,
            contextThrough: a.contextThrough,
            changeOf: a.changeOf,
            continues: {
              phase: a.phase,
              reanswerOf: a.reanswerOf,
              reanswerBy: a.reanswerBy,
              handoffOf:
                a.handoffOf ??
                handoffPlanningRun(a.eventId) ??
                (confirmed && confirmed.runId === cut.run_id ? cut.run_id : undefined),
              continuation: (a.continuation ?? 0) + 1,
            },
          },
        ),
      );
    } catch (error) {
      const code = error instanceof CoordinatorError ? error.code : undefined;
      if (code === 'thread_owner_required' || code === 'handoff_cancelled') return;
      if (
        code === 'native_agent_closing' ||
        code === 'native_agent_fenced' ||
        (recoveryPasses < 2 && (!code || FIX_BUSY.has(code)))
      ) {
        options.log.warn(
          `native continuation deferred run_id=${cut.run_id} reason=${reason(error)}`,
        );
        return;
      }
      return refuse(code ?? 'unavailable');
    }
    options.log.info(
      `native continuation run_id=${cut.run_id} continued_run_id=${started.runId}${'duplicate' in started ? ' duplicate' : ''}`,
    );
    if ('duplicate' in started) return;
    await send({
      operationId: noticeOperationId(cut.run_id, 'continued'),
      runId: cut.run_id,
      taskKey: cut.task_key,
      channel: a.channelId,
      rootTs: a.rootTs,
      requesterUserId: a.userId,
      text: CONTINUATION_NOTICE,
    }).catch((error: unknown) =>
      options.log.warn(
        `native continuation notice unconfirmed run_id=${cut.run_id} reason=${reason(error)}`,
      ),
    );
    void delivery
      .present(started.runId, a.userId, started.owner, send)
      .catch((error: unknown) =>
        options.log.warn(
          `native continuation presentation refused run_id=${started.runId} reason=${reason(error)}`,
        ),
      );
  }
  async function presentInterrupted() {
    const send = options.send;
    if (!send || recoveryBlocked()) return;
    recoveryPasses++;
    const cut = await options.pool.query<IdentityRow>(
      `SELECT r.* FROM native_agents.requests r
         JOIN native_agents.tasks t ON t.task_key=r.task_key AND t.owner=r.owner
         JOIN native_agents.actions p ON p.run_id=r.run_id AND p.action='${PREEMPTED}'
        WHERE p.created_at BETWEEN $1::timestamptz - interval '6 hours' AND $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM native_agents.deliveries d WHERE d.run_id=r.run_id)
          AND NOT EXISTS (SELECT 1 FROM native_agents.actions a WHERE a.run_id=r.run_id
                          AND a.action IN ('cancel','${CONTINUATION_REFUSED}'))`,
      [createdAt.toISOString()],
    );
    for (const row of cut.rows) {
      if (recoveryBlocked()) return;
      if (!active.has(row.run_id)) await continueRun(row, send);
    }
    const { rows } = await options.pool.query<{
      run_id: string;
      owner: string;
      actor: string;
      mention: boolean;
    }>(
      `SELECT r.run_id, r.owner, r.accepted->>'userId' AS actor, r.accepted ? 'mention' AS mention
         FROM native_agents.tasks t
         JOIN native_agents.requests r ON r.task_key=t.task_key AND r.owner=t.owner
        WHERE NOT EXISTS (SELECT 1 FROM native_agents.deliveries d
                          WHERE d.run_id=r.run_id AND d.outcome <> 'retained')
          AND NOT EXISTS (SELECT 1 FROM native_agents.actions a WHERE a.run_id=r.run_id
                          AND a.action IN ('cancel','notice:failure','notice:cancel'))
          AND (SELECT max(a.created_at) FROM native_agents.actions a WHERE a.run_id=r.run_id
                AND (a.action='start' OR a.action LIKE 'resume:%'))
              BETWEEN (CASE
                -- A mention run without its GitLab reply: its To-Do is done,
                -- so nothing else would answer the comment, however late.
                WHEN r.accepted ? 'mention' AND NOT EXISTS (
                  SELECT 1 FROM native_agents.actions a
                   WHERE a.run_id=r.run_id AND a.action LIKE 'gitlab-reply:%')
                THEN '-infinity'::timestamptz
                ELSE $1::timestamptz - interval '6 hours' END) AND $1::timestamptz`,
      [createdAt.toISOString()],
    );
    const readRow = row;
    for (const row of rows) {
      if (recoveryBlocked()) return;
      if (active.has(row.run_id)) continue;
      options.log.warn(`native interrupted run presented run_id=${row.run_id}`);
      // A mention run's presentation that fails still answers its comment once.
      const mentionRun = row.mention
        ? await readRow(row.run_id, row.actor, row.owner).catch(() => null)
        : null;
      if (mentionRun?.accepted.mention) {
        await presentMention(mentionRun, row.actor, row.owner, mentionRun.accepted.mention);
        continue;
      }
      await delivery
        .present(row.run_id, row.actor, row.owner, send)
        .catch((error: unknown) =>
          options.log.warn(
            `native interrupted run presentation refused run_id=${row.run_id} reason=${reason(error)}`,
          ),
        );
    }
    // An early route whose coding run a stop left unadmitted: the routing run
    // ended (it is no longer active here) and its handoff waits on the
    // coding store. The event ID makes a second admission a duplicate.
    const routed = await options.pool.query<IdentityRow & { budget_refused: boolean }>(
      `SELECT r.*, EXISTS (SELECT 1 FROM native_agents.actions b WHERE b.run_id=r.run_id
                             AND b.action='${BUDGET_HANDOFF_ACTION.route}') AS budget_refused
         FROM native_agents.requests r
         JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action='coding-route'
        WHERE a.created_at BETWEEN $1::timestamptz - interval '6 hours' AND $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM native_agents.actions x WHERE x.run_id=r.run_id AND x.action='cancel')
          AND NOT EXISTS (SELECT 1 FROM native_agents.requests c
                          WHERE c.task_key=r.task_key AND c.event_id='coding-route:' || r.run_id::text)`,
      [createdAt.toISOString()],
    );
    for (const row of routed.rows) {
      if (recoveryBlocked()) return;
      if (active.has(row.run_id)) continue;
      // A route a used-up budget refused is final: only its leftover file goes.
      if (!row.budget_refused)
        options.log.warn(`native interrupted coding route resumed run_id=${row.run_id}`);
      await handOffRoute(row);
    }
    const planned = await options.pool.query<IdentityRow>(
      `SELECT r.* FROM native_agents.requests r
         JOIN native_agents.actions a ON a.run_id=r.run_id AND a.action='plan-handoff'
        WHERE a.created_at BETWEEN $1::timestamptz - interval '6 hours' AND $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM native_agents.actions x WHERE x.run_id=r.run_id
                          AND x.action IN ('cancel','notice:failure','${BUDGET_HANDOFF_ACTION.plan}'))
          AND NOT EXISTS (SELECT 1 FROM native_agents.requests c
                          WHERE c.task_key=r.task_key AND c.event_id='plan-handoff:' || r.run_id::text)`,
      [createdAt.toISOString()],
    );
    const dir = options.coding?.storageDir;
    for (const row of planned.rows) {
      if (recoveryBlocked()) return;
      const confirmed =
        dir && !active.has(row.run_id)
          ? readPlanConfirmation(workspacePaths(dir, digest(row.task_key)))
          : null;
      if (!confirmed?.plan || confirmed.runId !== row.run_id) continue;
      options.log.warn(`native interrupted plan handoff resumed run_id=${row.run_id}`);
      void track(
        handOff(
          row,
          renderPlanForImplementer(
            confirmed.plan,
            confirmed.searches ?? [],
            confirmed.unchecked ?? [],
            confirmed.request,
          ),
        ),
      );
    }
  }
  return {
    thread,
    fence(owner: string) {
      const now = performance.now();
      if (liveLease(now)) fail('fence_held');
      lease = { owner, epoch: randomUUID(), expiresAt: now + FENCE_DURATION_MS };
      return { epoch: lease.epoch };
    },
    renewFence(owner: string, epoch: string) {
      const now = performance.now();
      const current = liveLease(now);
      if (!current || current.owner !== owner || current.epoch !== epoch) fail('fence_lost');
      current.expiresAt = now + FENCE_DURATION_MS;
      return { ok: true };
    },
    unfence(request: { owner: string } | { force: true }) {
      const current = liveLease();
      if ('owner' in request && current && current.owner !== request.owner) fail('fence_held');
      lease = undefined;
      if (deferredRecovery) void recoverInterrupted();
      return { ok: true };
    },
    recoverInterrupted,
    async selectedModel(teamId: unknown, channelId: unknown) {
      if (
        typeof teamId !== 'string' ||
        !/^T[A-Z0-9]+$/.test(teamId) ||
        typeof channelId !== 'string' ||
        !/^[CGD][A-Z0-9]+$/.test(channelId)
      )
        fail('invalid_channel');
      const selection = resolveChannelModel(await options.configuration(), { teamId, channelId });
      if (!selection) fail('model_unavailable');
      return selection;
    },
    /** Operational projection of framework state. No workflow replay or parallel journal. */
    operations() {
      const settledBeforeRead = settledWork;
      return nativeAgentOperations({
        pool: options.pool,
        storage: options.storage,
        active,
        state: () => {
          const now = performance.now();
          const current = liveLease(now);
          return {
            admitted: pending.size,
            receiptsMayHaveChanged: settledWork !== settledBeforeRead,
            accepting: !closing && !current,
            blocking: {
              runs: [...active.values()].filter((run) => run.publishing || !preemptable(run))
                .length,
              channelRuns,
              admissions,
              deliveries: delivery.sending(),
            },
            fence: current
              ? { owner: current.owner, secondsLeft: Math.ceil((current.expiresAt - now) / 1000) }
              : null,
          };
        },
      });
    },
    start(accepted: NativeAgentInput, newThread = false) {
      return accept(() => start(accepted, undefined, false, newThread));
    },
    /**
     * `CODING_MR_DIGESTS=on`: the fixed `reply` to a digest command, tried
     * before `start`; null for an ordinary request and with the switch off.
     */
    digestCommand(accepted: NativeAgentInput, newThread = false) {
      return ciWatch?.digests
        ? accept(() => digestCommand(accepted, newThread))
        : Promise.resolve(null);
    },
    resumeStop(accepted: NativeAgentInput, stoppedRunId?: string) {
      if (accepted.files?.length) fail('invalid_input');
      return accept(() => start(accepted, undefined, false, false, false, stoppedRunId ?? true));
    },
    /** The requester's Create MR click under `answerRunId`'s answer: one run per answer. */
    createChange(accepted: NativeAgentInput, answerRunId: string) {
      if (accepted.files?.length) fail('invalid_input');
      return accept(() =>
        start(
          { ...accepted, eventId: changeEventId(answerRunId) },
          undefined,
          false,
          false,
          false,
          undefined,
          answerRunId,
        ),
      );
    },
    reanswerOffer(identity: NativeAgentInput, answerRunId: string) {
      return accept(() => reanswerOffer(identity, answerRunId));
    },
    async reanswer(
      accepted: NativeAgentInput,
      answerRunId: string,
      option: unknown,
      reason: unknown,
      note: unknown,
    ) {
      const text = cleanNote(note);
      if (
        accepted.files?.length ||
        !isReanswerOption(option) ||
        !isFeedbackReason(reason) ||
        text.length > FEEDBACK_NOTE_MAX
      )
        fail('invalid_input');
      const handle = await accept(() =>
        start(
          { ...accepted, eventId: reanswerEventId(answerRunId) },
          undefined,
          false,
          false,
          false,
          undefined,
          undefined,
          { answerRunId, option, reason, note: text },
        ),
      );
      const { rows } = await options.pool.query<{ actor: string }>(
        "SELECT accepted->>'userId' AS actor FROM native_agents.requests WHERE run_id=$1",
        [handle.runId],
      );
      options.log.info(
        `reanswer ${'duplicate' in handle && handle.duplicate ? 'duplicate' : 'started'} answer_run_id=${answerRunId} run_id=${handle.runId} option=${option}`,
      );
      return { ...handle, actor: rows[0]!.actor };
    },
    followup(accepted: NativeAgentInput, expectedOwner: string, anyParticipant = false) {
      if (typeof expectedOwner !== 'string' || !expectedOwner) fail('thread_owner_required');
      return accept(() => start(accepted, expectedOwner, anyParticipant));
    },
    /** `via`: how the answer came (a button or a thread reply), for the plan confirmation. */
    resume(
      runId: string,
      actor: string,
      owner: string,
      toolCallId: string,
      answer: string,
      via?: 'button' | 'reply',
      unprompted = false,
    ) {
      return accept(() => resume(runId, actor, owner, toolCallId, answer, via, unprompted));
    },
    preempt,
    async close() {
      const cut = preempt();
      clearTimeout(deferredRecovery);
      clearInterval(retention);
      clearInterval(sandboxSweep);
      clearInterval(followupTimer);
      stopChannelRuns?.();
      // Native execution already has an abortable deadline. Join it rather than
      // closing its storage while it can still commit snapshots or results.
      await cut;
      while (pending.size) await Promise.allSettled([...pending]);
    },
    result,
    acceptItem: (identity: NativeAgentInput, reference: string) =>
      accept(() => acceptItem(identity, reference)),
    cancelStop: (identity: NativeAgentInput, stoppedRunId: string) =>
      accept(() => cancelStop(identity, stoppedRunId)),
    stopThread: (identity: NativeAgentInput, close?: 'one' | 'all', project?: string) =>
      accept(() => stopThread(identity, close, project)),
    threadCommand: (identity: NativeAgentInput, command: ThreadCommandKind) =>
      accept(() => threadCommand(identity, command)),
    /** `!fork`: `record` and `admit` are admissions; the others finish their work. */
    fork: (op: ForkOperation, identity: NativeAgentInput, body: Record<string, unknown>) =>
      op === 'record' || op === 'admit'
        ? accept(() => fork(op, identity, body))
        : track(Promise.resolve().then(() => fork(op, identity, body))),
    async cancel(runId: string, actor: string, owner: string) {
      const r = await row(runId, actor, owner);
      await authorize(r, 'task.cancel');
      await cancelRun(r, actor);
      return {
        runId,
        receipt: 'Cancellation recorded. Unconfirmed work will not restart or deliver.',
      };
    },
    inspect,
    ...delivery,
  };
}
export type NativeAgentService = ReturnType<typeof createNativeAgentService>;
