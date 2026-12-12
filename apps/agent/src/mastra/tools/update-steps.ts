import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  parseRunChecklist,
  RUN_CHECKLIST_MAX_STEPS,
  RUN_CHECKLIST_MIN_STEPS,
  RUN_STEP_STATUSES,
  RUN_STEP_TITLE_MAX_CHARS,
  type RunChecklist,
} from '../../contracts/run-status.js';

export const UPDATE_STEPS_MAX_CALLS = 6;

export type ChecklistOwner = 'model' | 'coding' | 'closed';

const stepSchema = z.object({
  title: z
    .string()
    .describe(
      `Short plain step title (${RUN_STEP_TITLE_MAX_CHARS} chars max, no formatting characters, secrets, customer PII or raw untrusted text).`,
    ),
  status: z.enum(RUN_STEP_STATUSES),
});

export function createUpdateStepsTool(options: {
  authorize(): Promise<void>;
  getOwner(): ChecklistOwner;
  onUpdate(checklist: RunChecklist): void;
}) {
  let acceptedCalls = 0;
  return createTool({
    id: 'update_steps',
    description:
      'Show or update a compact live progress checklist on the Slack status message for multi-step work (2+ distinct phases or 3+ tool steps). Skip it for simple lookups, routes or quick answers. Always batch update_steps in the same step alongside your next tool call — never spend a standalone turn on it, and never call it alone just to check off the last step before answering. Call only when a step changes status (at most 6 updates per segment). Step titles are visible to everyone in the Slack thread: keep them short, plain, and free of secrets, customer PII or raw untrusted text. If a question (ask_user or propose_plan) pauses the run, the checklist clears; call update_steps again after the answer if multiple steps remain.',
    inputSchema: z.object({
      steps: z
        .array(stepSchema)
        .describe(
          `Ordered list of ${RUN_CHECKLIST_MIN_STEPS} to ${RUN_CHECKLIST_MAX_STEPS} steps replacing the current checklist.`,
        ),
    }),
    execute: async (input) => {
      await options.authorize();
      const owner = options.getOwner();
      if (owner === 'coding') return 'Progress is tracked automatically for this coding run.';
      if (owner === 'closed') return 'Run is finishing; checklist not updated.';
      if (acceptedCalls >= UPDATE_STEPS_MAX_CALLS)
        return 'Step update limit reached for this segment; continue without updating the checklist.';
      const parsed = parseRunChecklist({ steps: input.steps });
      if (parsed === null)
        return `Invalid steps: provide ${RUN_CHECKLIST_MIN_STEPS} to ${RUN_CHECKLIST_MAX_STEPS} non-empty step titles (each up to ${RUN_STEP_TITLE_MAX_CHARS} characters after removing formatting characters) with valid statuses.`;
      acceptedCalls += 1;
      options.onUpdate(parsed);
      return 'Checklist updated.';
    },
  });
}
