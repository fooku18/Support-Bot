import type { OutputCaps } from './output-budget.js';
import type { ResolvedModel } from '../contracts/model-catalog.js';
import type { RunChecklist } from '../contracts/run-status.js';
import type { CodingBinding } from './bindings/coding.js';
import type { ModelBinding } from '../integrations/providers/access.js';
import type { Pool } from 'pg';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { createReadServiceTools } from '../mastra/tools/read-services.js';
import type { IntakeRequest } from '../contracts/dto.js';
import type { MessageAuthor } from '../contracts/message-author.js';
import type { NativeInputClient } from '../integrations/slack/input-client.js';
import type { VideoReader } from '../mastra/runtime/native-inputs.js';
import type {
  NativeMessageClient,
  SlackReadIdentity,
} from '../integrations/slack/message-client.js';
import type { CoordinatorConfig } from './configuration/config.js';
import type { AnswerFileReceipt, NativeAnswerFile } from '../domain/delivery/long-answer.js';
import type { StageLogger } from '../infrastructure/logger.js';
import type { BudgetCheck } from './budget-check.js';
import type { WebLookupTaintMode } from './web-access.js';

type ServiceBinding = Parameters<typeof createReadServiceTools>[0];
export interface SearchRun {
  actionToken: string;
  searched(outcome: string): void;
}

export interface NativeAgentOptions {
  mcp?: ReturnType<typeof import('./bindings/mcp.js').nativeMcpBinding>;
  /** Credential-owning adapter closure. No model-driven fetch. */
  inputs?: NativeInputClient;
  videoReader?: VideoReader;
  /** Reads the request's own thread through the adapter. */
  messages?: Pick<NativeMessageClient, 'thread' | 'topic'>;
  /** The run's status line. The request's message and author let the adapter
   * check, before a run's first line, that the request still exists.
   * `editOnly` lines only edit a shown message and never post one. */
  status?(value: {
    taskKey: string;
    channel: string;
    rootTs: string;
    messageTs: string;
    requesterUserId: string;
    authorBotId: string | null;
    messageAuthor?: MessageAuthor;
    runId: string;
    text: string;
    checklist?: RunChecklist;
    editOnly: boolean;
  }): Promise<unknown>;
  /**
   * `CODING_MR_STATUS=on`: posts a task merge request's status message in
   * its thread, or edits it at `ts`. The adapter finds a message of the
   * same merge request (`mergeRequest`) before it posts another.
   */
  mergeRequestStatus?(value: {
    taskKey: string;
    channel: string;
    rootTs: string;
    requesterUserId: string;
    /** The thread's current request, checked as for a run status line. */
    messageTs: string;
    authorBotId: string | null;
    messageAuthor?: MessageAuthor;
    mergeRequest: string;
    text: string;
    /** The saved message: the adapter edits it only when it is this merge request's own. */
    ts?: string;
  }): Promise<{ ts?: string }>;
  pool: Pool;
  storage: MastraCompositeStore;
  /** Operational log for refused, unknown and unconfirmed outcomes. Lines carry
   * run IDs and refusal codes only. */
  log: StageLogger;
  /** Explicitly configured separate telemetry store; absent in isolated harnesses. */
  observability?: boolean;
  /** Current trusted config, not a retained run's settings. No model-supplied config. */
  configuration(): Promise<CoordinatorConfig>;
  /** Current Slack installation, requester membership and source authority. */
  authority?(identity: IntakeRequest, step?: boolean): Promise<void>;
  requestText?(identity: SlackReadIdentity): Promise<string | null>;
  /**
   * `!fork`: confirms that the message at `destinationRootTs` in the source's
   * channel is the fork's root (this app's live top-level message with the
   * fork's metadata for this requester), before a transition freezes it.
   * Refuses with `fork_root_unconfirmed` when Slack shows otherwise; any
   * other failure is transient.
   */
  forkRoot?(identity: SlackReadIdentity, destinationRootTs: string, forkId: string): Promise<void>;
  /** Monthly cost budgets of the run's channel and workspace; checked when new work is admitted. */
  budget?: BudgetCheck;
  /** Process-local provider binding. Credentials never enter durable context. */
  bindModel(
    selection: ResolvedModel,
    identity: IntakeRequest,
    attribution?: { runId: string; runSeq: number; studio?: boolean },
  ): ModelBinding;
  instructions: string;
  /** Trusted coding binding (sandbox). Absent while coding is off; a run gets
   * no coding tools when its channel has no ready GitLab assignment. */
  coding?: CodingBinding;
  services(
    identity: IntakeRequest,
    signal: AbortSignal,
    run?: SearchRun,
  ): Promise<
    Omit<ServiceBinding, 'authorize'> & {
      unavailable: Array<{ tool: string; reason: string }>;
      /** IDs of public channels matching the words, with a ready Slack instance and a search token. */
      searchChannels?(query: string): Promise<string[]>;
    }
  >;
  /** Existing channel-memory authority; returns trusted instructions only. */
  channelInstructions(identity: IntakeRequest): Promise<string>;
  limits: {
    outputCaps?: OutputCaps;
    lengthRetries?: number;
    outputTokens: number;
    maxSteps: number;
    timeoutMs: number;
  };
  /**
   * The adapter's delivery, for messages the agent starts itself (a
   * pipeline fix run's answer and a pipeline watch's report). Requests from Slack
   * are presented through the transport's sender instead. A failure that
   * surely did not reach the adapter carries `notSent: true`.
   */
  send?: NativeAgentSender;
  /** The sandbox lifecycle's pass interval (default one minute); shorter only in tests. */
  sandboxSweepMs?: number;
  /** Scheduled follow-ups (`FOLLOWUPS=on`): the tool and the pass that fires them. */
  followups?: true;
  /** The follow-up pass interval (default one minute); shorter only in tests. */
  followupPassMs?: number;
  /** Channel schedules, and channel webhooks with `webhooks` (`WEBHOOKS=on`). */
  channelRuns?: import('./channel-runs.js').ChannelRunClient;
  /** The adapter's cross-post routes (`slack_cross_post`, the workspace switch). */
  crossPosts?: import('../mastra/tools/slack-cross-post.js').CrossPostClient;
  /** `GITLAB_REVIEW_COMMENTS=on`: the tool runtime that posts a confirmed review's comments. */
  reviewComments?: import('./bindings/gitlab-runtime.js').GitlabRuntimeSource;
  webhooks?: true;
  /**
   * `WEB_LOOKUP_TAINT_MODE` (default `enforce`): the web access policy of
   * Slack runs and Studio (`web-access.ts`).
   */
  webLookupTaint?: WebLookupTaintMode;
  /**
   * The `code-mode` worker (`CODE_MODE_URL`) that runs `execute_typescript`
   * scripts. Without it Code Mode is not offered; the agent never runs a
   * script itself.
   */
  codeMode?: import('../mastra/tools/code-mode.js').CodeModeWorker;
  /** The channel run pass interval (default three seconds); shorter only in tests. */
  channelRunPassMs?: number;
  reanswerLadder?: import('./reanswer.js').ReanswerLadder;
}
export type NativeAgentInput = IntakeRequest & {
  files?: import('../contracts/dto.js').SlackFileDescriptorDto[];
  readOnly?: true;
  retryMessageTs?: string;
  /** Thread context through a follow-up's firing time or a requester's button click. */
  contextThrough?: string;
  /** The answer run whose offered change this run carries out (a Create MR click). */
  changeOf?: string;
  /** Another person wrote the source message of this Create MR run. Set only by `start`. */
  messageAuthor?: MessageAuthor;
  reanswerOf?: string;
  reanswerBy?: string;
  boost?: { key: string; effort?: import('../contracts/model-catalog.js').ModelEffort };
  outstandingStop?: { runId: string; cause: 'length' | 'no_answer' };
  phase?: import('./configuration/config.js').RunPhase;
  handoffOf?: string;
  continuation?: number;
  /**
   * `CODING_MR_MENTIONS=on`: the GitLab comment a mention run answers, its
   * run-scoped approval of one change to the task merge request.
   */
  mention?: import('../domain/publication/mentions.js').GitlabMention;
};
export interface IdentityRow {
  run_id: string;
  task_key: string;
  owner: string;
  accepted: NativeAgentInput;
  execution_policy_hash: string;
  mcp_pins?: import('./bindings/mcp.js').McpRunPin[];
}
export type NativeAgentSender = (value: {
  operationId: string;
  taskKey: string;
  channel: string;
  rootTs: string;
  requesterUserId: string;
  text: string;
  /** Context line under a final answer (check mark and model); absent on notices. */
  footer?: string;
  feedbackRunId?: string;
  resumeStopRunId?: string;
  /** The answer gets the Create MR button, with its run as the value. */
  createChangeRunId?: string;
  runId?: string;
  /** The full answer when `text` is only its preview (long answers). */
  answerFile?: NativeAnswerFile;
  /** The buttons of a question; each answers only this run's question. */
  choices?: { runId: string; toolCallId: string; options: string[] };
  authority?: { runId: string; actor: string; owner: string };
}) => Promise<{
  ts?: string;
  /** Outcome of `answerFile`: the confirmed thread file, or not attached. */
  answerFile?: AnswerFileReceipt;
}>;
