import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  FOLLOWUP_INSTRUCTION_MAX,
  FOLLOWUP_PENDING_MAX,
  RECURRING_RUNS_MAX,
  type FollowupRequest,
} from '../../domain/followup.js';

type ScheduleFollowup = (
  request: FollowupRequest,
  instruction: string,
) => Promise<{ scheduled: string; until?: string } | { error: string }>;

export function followupTool(schedule: ScheduleFollowup) {
  return createTool({
    id: 'schedule_followup',
    description: `Schedule a follow-up in this thread when the requester asks you to do something later ("in 2 hours", "tomorrow at 9") or repeatedly ("every weekday at 9", "every hour until Friday"). When it is due, you run again in this thread as the requester and post the result. For one run, work out \`at\` from the current time in the request, at most 7 days ahead. For a repeating one, give \`cron\` and the requester's \`timezone\` instead; runs are at least 10 minutes apart and end at \`until\` (default 7 days, at most 30) or after ${RECURRING_RUNS_MAX} runs, so every 10 minutes ends after about 8 hours. At most ${FOLLOWUP_PENDING_MAX} pending per thread. Write \`instruction\` so it stands on its own for one run: what to check or do, whom to mention, and, for a check that should report only a change ("tell me once it is deployed"), when to post and when to post nothing; a run that posts nothing stays silent, and each run reads the thread, so it can see what was already reported. Mention only people the requester named, as <@USERID>; for the requester themselves ("tag me") write "mention the requester", since the follow-up is given their mention, when available, when it runs. Confirm with the returned \`scheduled\` (the first run) and \`until\` texts, which Slack shows in each reader's time zone, and say that replying \`stop\` in the thread cancels pending follow-ups.`,
    inputSchema: z.object({
      at: z
        .string()
        .optional()
        .describe('One run: when, ISO 8601 with a zone, e.g. 2026-12-08T09:00:00Z'),
      cron: z
        .string()
        .optional()
        .describe(
          'Repeating runs: five cron fields, minute hour day month weekday, e.g. 0 9 * * 1-5',
        ),
      timezone: z
        .string()
        .optional()
        .describe('With cron: the IANA zone the requester means, e.g. Europe/Berlin'),
      until: z.string().optional().describe('With cron: when the runs end, ISO 8601 with a zone'),
      instruction: z.string().trim().min(1).max(FOLLOWUP_INSTRUCTION_MAX),
    }),
    execute: async ({ instruction, ...request }) => schedule(request, instruction),
  });
}
