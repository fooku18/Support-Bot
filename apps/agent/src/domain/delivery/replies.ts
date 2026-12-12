/** Fixed application-owned Slack reply rendering. */
import type { ModelEffort } from '../../contracts/model-catalog.js';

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
  publications,
}: {
  reason: 'none' | 'step_limit' | 'deadline' | 'length';
  publications?: string[];
  maxSteps: number;
}): string {
  const notice =
    reason === 'step_limit'
      ? `I used all ${maxSteps} steps before I could finish.`
      : reason === 'deadline'
        ? 'I ran out of time before I could finish.'
        : reason === 'length'
          ? 'My answer hit the model’s output limit before I could finish.'
          : 'I stopped before writing an answer.';
  return publications?.length
    ? [notice, 'Confirmed publications:', ...publications].join('\n')
    : notice;
}

export const RETRY_HINT =
  'Press Try again or reply `continue` to run it again, or reply `cancel` to drop it.';

export const CANCEL_NOTICE = 'Stopped.';
