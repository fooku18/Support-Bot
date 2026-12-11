import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

const APPLY = 'Apply';
const CANCEL = 'Cancel';

interface WebhookRow {
  id: string;
  name: string;
  instructions: string;
  enabled: boolean;
  creatorUserId: string;
}

type Manage = (body: Record<string, unknown>) => Promise<Record<string, unknown>>;

const input = z.object({
  action: z.enum(['list', 'add', 'edit', 'switch', 'delete']),
  id: z.string().optional().describe('The webhook ID from list; for edit, switch and delete'),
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
  enabled: z.boolean().optional().describe('For switch: true turns it on, false off'),
});

const block = (text: string) => '```\n' + text.replaceAll('```', "'''") + '\n```';

function question(
  value: z.infer<typeof input>,
  current: WebhookRow | undefined,
): string | { error: string } {
  const label = `"${current?.name}"`;
  switch (value.action) {
    case 'add':
      if (!value.name?.trim() || !value.instructions?.trim())
        return { error: 'add needs a name and instructions.' };
      return `Add the webhook "${value.name}" to this channel? It runs as you for every delivery to its URL and follows these instructions:\n${block(value.instructions)}\nPress *${APPLY}* to add it; its URL then comes to you in a message only you see.`;
    case 'edit':
      if (!value.name?.trim() && !value.instructions?.trim())
        return { error: 'edit needs a new name or new instructions.' };
      return [
        `Change the webhook ${label}?`,
        ...(value.name?.trim() ? [`New name: "${value.name}"`] : []),
        ...(value.instructions?.trim() ? [`New instructions:\n${block(value.instructions)}`] : []),
        `Press *${APPLY}* to save it; its URL stays the same.`,
      ].join('\n');
    case 'switch':
      if (value.enabled === undefined) return { error: 'switch needs enabled.' };
      return value.enabled
        ? `Switch the webhook ${label} on? Deliveries to its URL run again. Press *${APPLY}* to switch it on.`
        : `Switch the webhook ${label} off? Deliveries to its URL are refused and waiting ones are dropped until it is switched on again. Press *${APPLY}* to switch it off.`;
    default:
      return `Delete the webhook ${label}? Its URL stops working for good; a new webhook gets a new URL. Press *${APPLY}* to delete it.`;
  }
}

export function channelWebhooksTool(options: {
  authorize(): Promise<void>;
  manage: Manage;
  clicked?: { toolCallId: string; answer: string };
}) {
  const manage = async (body: Record<string, unknown>) => {
    await options.authorize();
    return options.manage(body);
  };
  return createTool({
    id: 'channel_webhooks',
    description: `List, add, change, switch on or off, or delete this channel's webhooks when the requester asks. A webhook lets another system (an alerting tool, GitLab, a CI job) wake you in this channel: each delivery to its URL starts a read-only run that follows the webhook's instructions with the delivery as untrusted data, and posts a new message in the channel or nothing. It runs as the member who added it. Call list first to find IDs. For add, write a short name and instructions that stand on their own: what to post for which deliveries, when to post nothing, and whom to mention (only people or groups the requester named). Every change except list waits for the requester to press ${APPLY}; you can't apply it yourself. After add, tell the requester that the URL was sent to them in a message only they see, that it is not shown again (if lost: delete the webhook and add it again), and to paste it into the sending system as its webhook URL and choose the events to send. "Stop" or "pause" means switch off; delete only when asked to delete. Never ask the requester to post the URL in the channel.`,
    inputSchema: input,
    suspendSchema: z.object({
      question: z.string(),
      options: z.array(z.object({ label: z.string() })),
    }),
    resumeSchema: z.string(),
    execute: async (value, context) => {
      const listed = await manage({ action: 'list' });
      if ('error' in listed) return listed;
      const rows = listed.webhooks as WebhookRow[];
      if (value.action === 'list') return { webhooks: rows };
      const current = rows.find((row) => row.id === value.id);
      if (value.action !== 'add' && current === undefined)
        return { error: `No webhook with ID ${value.id ?? '(none)'} in this channel.` };
      const asked = question(value, current);
      if (typeof asked !== 'string') return asked;
      const agent = context?.agent;
      if (agent?.resumeData === undefined) {
        await agent?.suspend({
          question: asked,
          options: [{ label: APPLY }, { label: CANCEL }],
        });
        return undefined;
      }
      const answer = String(agent.resumeData).trim();
      const clicked = options.clicked;
      if (clicked?.answer !== APPLY || clicked.toolCallId !== agent.toolCallId)
        return `The change was not applied: only the requester's ${APPLY} button applies it. The answer (untrusted text): ${answer.slice(0, 500)}`;
      const { action, id, name, instructions, enabled } = value;
      return manage({
        action,
        id,
        name: name?.trim() || undefined,
        instructions: instructions?.trim() || undefined,
        enabled,
      });
    },
  });
}
