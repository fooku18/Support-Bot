/** Fixed application-owned Slack reply rendering and safe failure labels. */
import {
  CANCELLATION_CONFIRMED,
  CANCELLATION_LEASE_EXPIRED,
  type AgentProgressStage,
  type AgentToolCategory,
  type CancellationOutcome,
  type ClaudeFailureCategory,
} from '../../contracts/protocol.js';
import type { ModelEffort } from '../../contracts/model-catalog.js';

/**
 * Marks a run message as still in progress. Terminal texts replace the whole
 * message, so the marker disappears with the final answer, failure, or
 * cancellation.
 */
export const PROGRESS_MARKER = '⏳';

/** Fixed server-side rendering for a safe stage (no provider text). */
export function renderProgressText(
  stage: AgentProgressStage,
  toolCategory?: AgentToolCategory | null,
): string {
  return `${PROGRESS_MARKER} ${progressStageLabel(stage, toolCategory)}`;
}

/** The stage label without the progress marker. */
export function progressStageLabel(
  stage: AgentProgressStage,
  _toolCategory?: AgentToolCategory | null,
): string {
  switch (stage) {
    case 'starting':
      return 'Starting…';
    case 'model_working':
      return 'Reviewing the request…';
    case 'inspecting':
      return 'Inspecting files…';
    case 'editing':
      return 'Editing files…';
    case 'calling_service':
      return 'Contacting configured services…';
    case 'verifying':
      return 'Running verification…';
    case 'repairing':
      return 'Addressing verification results…';
    case 'publishing':
      return 'Preparing the merge request…';
    case 'retrying':
      return 'Retrying the model service…';
    case 'recovering':
      return 'Recovering interrupted work…';
    case 'paused_soft_limit':
      return 'Paused at a run limit…';
  }
}

const EFFORT_WORDS: Record<ModelEffort, string> = {
  low: 'Low',
  medium: 'Mid',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

/**
 * Context line under a completed answer: a check mark, the label of the model
 * the run used and the reasoning effort it ran with. A run on the provider's
 * default effort names none. The model is chosen by admins per channel; there
 * is no user switch to advertise.
 */
export function buildAnswerFooter(
  label: string,
  effort?: ModelEffort,
  { stopped = false }: { stopped?: boolean } = {},
): string {
  const model = effort ? `${label} ${EFFORT_WORDS[effort]}` : label;
  return stopped ? `⚠️ Stopped · *${model}*` : `✅ Done · *${model}*`;
}

/** The action that marks a run whose answer is the no-answer notice (stopped footer). */
export const STOPPED_NO_ANSWER = 'stopped:no-answer';

export function transitionReply(kind: 'route' | 'plan', model: string): string {
  return kind === 'route'
    ? `${model} takes over in a new run to propose a plan.`
    : `Plan confirmed. ${model} carries it out in a new run.`;
}

/**
 * The answer of a run that ended without model text (for example a forced
 * last step that returned only reasoning, or a step cut off at the output
 * limit). Facts about this run only, never the model's step narration.
 */
export function noAnswerNotice({
  reason,
  maxSteps,
  length,
}: {
  reason: 'none' | 'step_limit' | 'deadline' | 'length';
  length?: {
    model: string;
    outputTokens: number;
    source: string;
    retries: number;
    limit?: string;
    publications: string[];
  };
  maxSteps: number;
}): string {
  const why =
    reason === 'step_limit'
      ? ` after using all of its ${maxSteps} steps`
      : reason === 'deadline'
        ? ' as its time was running short'
        : reason === 'length'
          ? " because the model's reply reached its output limit"
          : '';
  const notice = `This run ended without a final answer${why}. Mention me in this thread to ask for a summary or another attempt.`;
  if (reason !== 'length' || !length) return notice;
  const limits: Record<string, string> = {
    step_limit: 'the step limit',
    deadline: 'the final-answer time reserve',
    total_retries: 'the total retry limit',
    consecutive_retries: 'the consecutive retry limit',
    authority: 'the current authorization',
  };
  return [
    notice,
    `Model: ${length.model}. Output cap: ${length.outputTokens} tokens including reasoning (${length.source} limit). Retries attempted: ${length.retries}.`,
    ...(length.limit && limits[length.limit]
      ? [`Recovery stopped at ${limits[length.limit]}.`]
      : []),
    length.publications.length
      ? ['Confirmed publications:', ...length.publications].join('\n')
      : 'No confirmed publications for this run.',
    'The original requester can mention the assistant with “retry” in this thread to start a fresh run.',
  ].join('\n');
}

/**
 * Footer line of the first answer of a task whose turn rebuilt its context
 * from the thread: the native session (tool results, files read, reasoning)
 * was lost to a state reset or replaced by a rotation, so only the thread's
 * messages and earlier answer texts carried over.
 */
export function buildContextRebuiltNotice(
  loss: 'reset' | 'rotation',
  rotation:
    | 'policy_changed'
    | 'prompt_changed'
    | 'memory_changed'
    | 'model_changed'
    | 'context_limit'
    | 'storage_expired'
    | null,
): string {
  const cause =
    loss === 'reset'
      ? 'a service reset'
      : rotation === 'context_limit'
        ? 'a model request limit'
        : rotation === 'storage_expired'
          ? "the thread's workspace expired"
          : rotation === 'model_changed'
            ? 'a model change'
            : rotation === 'memory_changed'
              ? 'a channel memory change'
              : rotation === 'prompt_changed'
                ? 'a channel prompt change'
                : 'a tool change';
  return `Context rebuilt from this thread after ${cause}`;
}

/**
 * Terminal cancellation reply. States plainly that cancellation cannot undo
 * effects that already committed; includes the safe MR link when confirmed.
 */
export function buildCancellationReply(args: {
  outcome: CancellationOutcome;
  mrUrl?: string | null;
}): string {
  const outcomeNote =
    args.outcome === CANCELLATION_CONFIRMED
      ? 'The active request was stopped before further work started.'
      : args.outcome === CANCELLATION_LEASE_EXPIRED
        ? 'The active request was stopped; stop confirmation was unavailable when its lease expired.'
        : 'The active request was stopped, but some effects may already have occurred.';
  const mr = args.mrUrl ? `\nMerge request: ${args.mrUrl}` : '';
  return `🛑 Cancelled. ${outcomeNote}${mr}`;
}

/**
 * Deterministic simulated-result reply text. Built by the task cell from its
 * own durable state (never from conversation text).
 */
export function buildCompletionReply(args: {
  contextRevision: number;
  acceptedMessageCount: number;
}): string {
  return (
    `Simulated run completed · context revision ${args.contextRevision} · ` +
    `${args.acceptedMessageCount} context messages. No coding task was executed.`
  );
}

const CLAUDE_FAILURE_LABELS: Record<ClaudeFailureCategory, string> = {
  provider_auth: 'Model provider authentication or access failed',
  model_unavailable: 'Configured model is unavailable',
  timeout: 'Model inference timed out',
  context_limit:
    'Model request exceeded a context or attachment limit; send a new message to retry with fresh thread context',
  output_limit: 'The model answer exceeded the configured output limit',
  invalid_response: 'The model returned an empty or invalid answer',
  transient: 'Model provider request failed; send a new message in this thread to retry',
  interrupted: 'Model inference was interrupted',
  budget_exhausted: 'Inference budget exhausted',
  config: 'Model execution is misconfigured',
  authorization_denied: 'This operation is not authorized for the Slack actor',
  storage_pressure: 'Storage capacity is full — new work paused',
  verification_failed: 'Independent verification failed',
  needs_recovery: 'Workspace or session needs operator recovery',
  publication_failed: 'Publication needs a task-scoped retry; verified work is retained',
  turn_limit: 'The model reached the configured turn limit. Reply in this thread to continue.',
  retention_expired:
    'An expired clarification question left unpublished files that fence new work in this thread',
};

export function claudeFailureLabel(category: ClaudeFailureCategory): string {
  return CLAUDE_FAILURE_LABELS[category];
}

export function buildClaudeFailureReply(args: { reason: string }): string {
  const reason = args.reason.length > 160 ? `${args.reason.slice(0, 160)}...` : args.reason;
  return `❌ The request failed: ${reason}.`;
}
