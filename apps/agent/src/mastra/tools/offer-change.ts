import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * `offer` records the offer, or returns false when the thread can't take one
 * any more. The description names no coding tool: a read-only run has none.
 */
export function offerChangeTool(offer: () => Promise<boolean>) {
  return createTool({
    id: 'offer_change',
    description:
      'Put a Create MR button under this answer. Anyone in the channel can click it. The person who clicks becomes the requester of the work: a plan they confirm, then a merge request. Call it once, right before your final answer, only when you found a concrete code fix: the evidence settles the cause, and your answer names the repository and what to change there. Not for a route to another team, a question about intended behaviour, an uncertain diagnosis, a fix outside code (settings, data, access, a restart) or a change someone already made or is making. When in doubt, leave it out. If the user asks you to make the change and you have a tool that plans it or hands it over, use that instead; without one, call this, keep the answer short and say that Create MR starts the work. Otherwise leave the button and the question whether to open a merge request out of your answer.',
    inputSchema: z.object({}),
    execute: async () =>
      (await offer())
        ? 'The answer gets a Create MR button. Give the final answer now, with the repository and the change in it: the work starts from its text.'
        : 'No button: this thread or channel can’t take a new merge request now. Answer without it.',
  });
}
