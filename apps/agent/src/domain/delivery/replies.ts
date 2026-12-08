/** Fixed application-owned Slack reply rendering. */
import { type AgentProgressStage, type AgentToolCategory } from '../../contracts/protocol.js';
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
