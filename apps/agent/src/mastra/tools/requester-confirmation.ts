import { z } from 'zod';

/**
 * The requester's own button click that resumed a run, as the adapter
 * verified it. A typed `continue` reply can be anyone's and never is one.
 */
export interface RequesterClick {
  toolCallId: string;
  answer: string;
}

/** A tool that asks the requester to confirm suspends with these schemas. */
export const confirmationSchemas = {
  suspendSchema: z.object({
    question: z.string(),
    options: z.array(z.object({ label: z.string() })),
  }),
  resumeSchema: z.string(),
};

/** The slice of a Mastra tool context that suspends and resumes one call. */
interface SuspendableContext {
  agent?: {
    toolCallId: string;
    resumeData?: unknown;
    suspend?: (payload: object) => unknown;
  };
}

export type Confirmation =
  /** The call suspended with the question; the tool returns nothing now. */
  | { state: 'asked' }
  /** The requester pressed `confirm` on this very call. */
  | { state: 'confirmed'; toolCallId: string }
  /** Anything else resumed it: Cancel, a stale or foreign click, or a typed reply. */
  | { state: 'declined'; toolCallId: string; answer: string };

/**
 * One requester confirmation of a tool call: the first execution suspends
 * with the question and its buttons (without a `cancel` label only the
 * confirm button); the resumed execution is `confirmed`
 * only when the requester's own verified click on `confirm` resumed this
 * call (`toolCallId`). Everything a tool does after the click stays its own.
 */
export async function requesterConfirmation(
  context: unknown,
  question: string,
  labels: { confirm: string; cancel?: string },
  clicked: RequesterClick | undefined,
  /** More of the tool's own suspend payload. */
  extra: object = {},
): Promise<Confirmation> {
  const agent = (context as SuspendableContext | undefined)?.agent;
  if (agent?.resumeData === undefined) {
    await agent?.suspend?.({
      question,
      options: [
        { label: labels.confirm },
        ...(labels.cancel === undefined ? [] : [{ label: labels.cancel }]),
      ],
      ...extra,
    });
    return { state: 'asked' };
  }
  const answer = String(agent.resumeData).trim();
  if (clicked?.answer === labels.confirm && clicked.toolCallId === agent.toolCallId)
    return { state: 'confirmed', toolCallId: agent.toolCallId };
  return { state: 'declined', toolCallId: agent.toolCallId, answer };
}
