import { unescapeEntities } from '../contracts/slack-message-content.js';
import type { SlackThreadContext } from '../contracts/slack-messages.js';
import { followupId } from '../domain/followup.js';
import { isChangeEvent } from '../domain/sandbox/change.js';
import { handoffPlanningRun, isHandoffEvent, routedFrom } from '../domain/sandbox/plan.js';
import { continuedRun } from '../domain/continuation.js';
import type { NativeAgentInput } from './agent-options.js';

/**
 * Texts of a thread read's messages by people: not a bot's, an app's or
 * this app's own. A trusted bot sender's earlier posts don't count either.
 */
export function peopleTexts(messages: SlackThreadContext['messages']): string[] {
  return messages.flatMap((m) => (m.userId && !m.botName && !m.own ? [m.text] : []));
}

/**
 * The texts of a Slack run's input whose links count as sent by a person
 * (`web-access.ts`). Only what a person wrote counts, never a prompt
 * assembled from model output:
 *
 * - The request, when its requester wrote it. A trusted bot sender's own
 *   request counts too: it sends for a person, and its links were fixed
 *   before any private output of the run; its earlier posts in the thread
 *   don't count (`peopleTexts`). A retry's prompt is the stopped request's
 *   message after a fixed prefix.
 * - Not a prompt the agent, a follow-up, a hand-off, a re-answer or a GitLab
 *   event wrote, nor a Create MR run's (the offered answer) or its retry's
 *   (`changeOf`).
 * - An answer to a question only as a free-text reply: a button's value is
 *   an option label the model wrote.
 * - The people's messages of the thread read the model gets.
 *
 * Slack text is read with its entities (`&amp;`, `&lt;`, `&gt;`) decoded
 * exactly once. The adapter decodes requests, corrections, answers and
 * thread reads already; a reply to a pending plan alone arrives as Slack's
 * raw `event.text` (`planReply`), so it is decoded here.
 */
export function personLinkTexts(options: {
  accepted: Pick<NativeAgentInput, 'eventId' | 'changeOf' | 'reanswerOf'>;
  /** A GitLab mention or CI repair run: its prompt is GitLab content. */
  generated: boolean;
  input: { prompt: string } | { answer: string; via?: 'button' | 'reply' };
  /** The answer is a reply to a pending plan: Slack's raw, still escaped text. */
  planReply?: boolean;
  /** `peopleTexts` of the thread read the model gets. */
  people?: string[];
}): string[] {
  const { accepted, input } = options;
  const personPrompt =
    !options.generated &&
    routedFrom(accepted.eventId) === null &&
    handoffPlanningRun(accepted.eventId) === null &&
    !isHandoffEvent(accepted.eventId) &&
    continuedRun(accepted.eventId) === null &&
    !isChangeEvent(accepted.eventId) &&
    accepted.changeOf === undefined &&
    !followupId(accepted.eventId) &&
    accepted.reanswerOf === undefined;
  return [
    ...('prompt' in input && personPrompt ? [input.prompt] : []),
    ...('answer' in input && input.via === 'reply'
      ? [options.planReply ? unescapeEntities(input.answer) : input.answer]
      : []),
    ...(options.people ?? []),
  ];
}
