import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { FOLLOWUP_INSTRUCTION_MAX, FOLLOWUP_PENDING_MAX } from '../../domain/followup.js';

type ScheduleFollowup = (
  at: string,
  instruction: string,
) => Promise<{ scheduled: string } | { error: string }>;

export function followupTool(schedule: ScheduleFollowup) {
  return createTool({
    id: 'schedule_followup',
    description: `Schedule a follow-up in this thread when the requester asks you to do something later ("in 2 hours", "tomorrow at 9"). When it is due, you run again in this thread as the requester and post the result. Work out \`at\` from the current time in the request; at most 7 days ahead and ${FOLLOWUP_PENDING_MAX} pending per thread. Write \`instruction\` so it stands on its own: what to check or do, and whom to mention. Mention only people the requester named, as <@USERID>; for the requester themselves ("tag me") write "mention the requester", since the follow-up is given their mention, when available, when it runs. Confirm the follow-up with the returned \`scheduled\` text, which Slack shows in each reader's time zone. Replying \`stop\` in the thread cancels pending follow-ups.`,
    inputSchema: z.object({
      at: z.string().describe('When to run, ISO 8601 with a zone, e.g. 2026-12-08T09:00:00Z'),
      instruction: z.string().trim().min(1).max(FOLLOWUP_INSTRUCTION_MAX),
    }),
    execute: async ({ at, instruction }) => schedule(at, instruction),
  });
}
