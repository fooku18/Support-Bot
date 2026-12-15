import { z } from 'zod';
import { APPLY, block, channelChangeTool, type ChannelChangeOptions } from './channel-changes.js';

interface ScheduleRow {
  id: string;
  name: string;
  instructions: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  creatorUserId: string;
  nextRun: string;
}

const input = z.object({
  action: z.enum(['list', 'add', 'edit', 'switch', 'delete']),
  id: z.string().optional().describe('The schedule ID from list; for edit, switch and delete'),
  name: z
    .string()
    .max(80)
    .regex(/^[^\r\n]*$/, 'one line')
    .optional()
    .describe('For add, and for edit to rename; one line'),
  instructions: z
    .string()
    .max(2500)
    .optional()
    .describe(
      'For add, and for edit to replace them whole; at most 2500 characters, so the question shows them whole',
    ),
  cron: z
    .string()
    .max(100)
    .regex(/^[^\r\n`]*$/, 'one line')
    .optional()
    .describe(
      'For add, and for edit: five cron fields, minute hour day month weekday, e.g. 0 9 * * 1-5',
    ),
  timezone: z
    .string()
    .max(64)
    .regex(/^[^\r\n`]*$/, 'one line')
    .optional()
    .describe('For add, and for edit: the IANA zone the requester means, e.g. Europe/Berlin'),
  enabled: z.boolean().optional().describe('For switch: true turns it on, false off'),
});

function question(
  value: z.infer<typeof input>,
  current: ScheduleRow | undefined,
): string | { error: string } {
  const label = `"${current?.name}"`;
  switch (value.action) {
    case 'add':
      if (
        !value.name?.trim() ||
        !value.instructions?.trim() ||
        !value.cron?.trim() ||
        !value.timezone?.trim()
      )
        return { error: 'add needs a name, instructions, cron and timezone.' };
      return `Add the schedule "${value.name}" to this channel? It runs as you at \`${value.cron}\` (${value.timezone}), follows these instructions and posts a new message here:\n${block(value.instructions)}\nPress *${APPLY}* to add it.`;
    case 'edit':
      if (
        !value.name?.trim() &&
        !value.instructions?.trim() &&
        !value.cron?.trim() &&
        !value.timezone?.trim()
      )
        return { error: 'edit needs a new name, instructions, cron or timezone.' };
      return [
        `Change the schedule ${label}?`,
        ...(value.name?.trim() ? [`New name: "${value.name}"`] : []),
        ...(value.cron?.trim() || value.timezone?.trim()
          ? [
              `New times: \`${value.cron?.trim() || current?.cron}\` (${value.timezone?.trim() || current?.timezone})`,
            ]
          : []),
        ...(value.instructions?.trim() ? [`New instructions:\n${block(value.instructions)}`] : []),
        `Press *${APPLY}* to save it.`,
      ].join('\n');
    case 'switch':
      if (value.enabled === undefined) return { error: 'switch needs enabled.' };
      return value.enabled
        ? `Switch the schedule ${label} on? It runs again from its next time. Press *${APPLY}* to switch it on.`
        : `Switch the schedule ${label} off? It stops running until it is switched on again. Press *${APPLY}* to switch it off.`;
    default:
      return `Delete the schedule ${label}? It stops running for good. Press *${APPLY}* to delete it.`;
  }
}

export function channelSchedulesTool(options: ChannelChangeOptions) {
  return channelChangeTool<z.infer<typeof input>, ScheduleRow>(
    {
      id: 'channel_schedules',
      description: `List, add, change, switch on or off, or delete this channel's schedules when the requester asks for something the channel should get at fixed times from now on ("every weekday at 9 post the open alerts here", "each Monday list the MRs waiting for review"). Each run is read-only, follows the schedule's instructions, runs as the member who added it and posts a new message in the channel, or nothing when the instructions say so. Runs are at least an hour apart, and a channel has at most 10 schedules. For something later or repeated in this thread only ("remind me in 2 hours", "check every 10 minutes until it is deployed"), use schedule_followup instead. Call list first to find IDs. For add, write a short name, instructions that stand on their own (what to check and post, when to post nothing, whom to mention: only people or groups the requester named), \`cron\` and the requester's IANA \`timezone\`. Every change except list waits for the requester to press ${APPLY}; you can't apply it yourself. After add, give the returned \`nextRun\` and say that the schedule can also be changed on the channel's page in the settings. "Stop" or "pause" means switch off; delete only when asked to delete.`,
      input,
      listed: 'schedules',
      noun: 'schedule',
      question,
      body: ({ name, instructions, cron, timezone, enabled }) => ({
        name: name?.trim() || undefined,
        instructions: instructions?.trim() || undefined,
        cron: cron?.trim() || undefined,
        timezone: timezone?.trim() || undefined,
        enabled,
      }),
    },
    options,
  );
}
