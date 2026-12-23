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

/** Prefix of the action a run records before its first review comment on a merge request version. */
export const REVIEW_COMMENTS = 'review-comments:';

/** A notice names at most this many merge requests. */
const NOTICE_MERGE_REQUESTS = 5;

/** What a run's notice adds when the run may have left review comments in GitLab. */
export function reviewCommentsNotice(actions: readonly { action: string }[]): string {
  const merges = [
    ...new Set(
      // `review-comments:<GitLab instance>:<project path>!<IID>:<head SHA>`
      actions.flatMap(({ action }) =>
        action.startsWith(REVIEW_COMMENTS)
          ? (/^[^:]+:(.+!\d+):[0-9a-f]+$/.exec(action.slice(REVIEW_COMMENTS.length))?.[1] ?? [])
          : [],
      ),
    ),
  ];
  if (!merges.length) return '';
  const more = merges.length - NOTICE_MERGE_REQUESTS;
  return `Comments may already be on ${merges.slice(0, NOTICE_MERGE_REQUESTS).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
}

/** Prefix of the action a run records right before it sends a cross-post to a channel. */
export const CROSS_POST_SENT = 'cross-post:';

/** What a run's notice adds when its cross-post may already be in some channels: all of them. */
function crossPostsNotice(actions: readonly { action: string }[]): string {
  const channels = [
    ...new Set(
      actions.flatMap(({ action }) =>
        action.startsWith(CROSS_POST_SENT)
          ? (/^C[A-Z0-9]+$/.exec(action.slice(CROSS_POST_SENT.length))?.[0] ?? [])
          : [],
      ),
    ),
  ];
  return channels.length
    ? `The message may already be in ${channels.map((id) => `<#${id}>`).join(', ')}.`
    : '';
}

/** What a run's notice says about its effects outside the thread. */
export function effectsNotice(actions: readonly { action: string }[]): string {
  return [reviewCommentsNotice(actions), crossPostsNotice(actions)].filter(Boolean).join(' ');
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
  comments,
}: {
  reason: 'none' | 'step_limit' | 'deadline' | 'length';
  publications?: string[];
  /** What the run may already have left elsewhere ({@link effectsNotice}). */
  comments?: string;
  maxSteps: number;
}): string {
  const ended =
    reason === 'step_limit'
      ? `I used all ${maxSteps} steps before I could finish.`
      : reason === 'deadline'
        ? 'I ran out of time before I could finish.'
        : reason === 'length'
          ? 'My answer hit the model’s output limit before I could finish.'
          : 'I stopped before writing an answer.';
  const notice = [ended, comments].filter(Boolean).join(' ');
  return publications?.length
    ? [notice, 'Confirmed publications:', ...publications].join('\n')
    : notice;
}

export const RETRY_HINT =
  'Press Try again or reply `continue` to run it again, or reply `cancel` to drop it.';

export const CANCEL_NOTICE = 'Stopped.';
