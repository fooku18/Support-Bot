import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

export const APPLY = 'Apply';
const CANCEL = 'Cancel';

type Manage = (body: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface ChannelChangeOptions {
  authorize(): Promise<void>;
  manage: Manage;
  clicked?: { toolCallId: string; answer: string };
}

export const block = (text: string) => '```\n' + text.replaceAll('```', "'''") + '\n```';

/**
 * A tool that lists a channel's items at once and applies every other action
 * only after the requester's own Apply click resumed this very call.
 */
export function channelChangeTool<
  Input extends { action: string; id?: string | undefined },
  Row extends { id: string; name: string },
>(
  spec: {
    id: string;
    description: string;
    input: z.ZodType<Input>;
    listed: string;
    noun: string;
    question(value: Input, current: Row | undefined): string | { error: string };
    body(value: Input): Record<string, unknown>;
  },
  options: ChannelChangeOptions,
) {
  const manage = async (body: Record<string, unknown>) => {
    await options.authorize();
    return options.manage(body);
  };
  return createTool({
    id: spec.id,
    description: spec.description,
    inputSchema: spec.input,
    suspendSchema: z.object({
      question: z.string(),
      options: z.array(z.object({ label: z.string() })),
    }),
    resumeSchema: z.string(),
    execute: async (value: Input, context) => {
      const listed = await manage({ action: 'list' });
      if ('error' in listed) return listed;
      const rows = listed[spec.listed] as Row[];
      if (value.action === 'list') return { [spec.listed]: rows };
      const current = rows.find((row) => row.id === value.id);
      if (value.action !== 'add' && current === undefined)
        return { error: `No ${spec.noun} with ID ${value.id ?? '(none)'} in this channel.` };
      const asked = spec.question(value, current);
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
      return manage({ action: value.action, id: value.id, ...spec.body(value) });
    },
  });
}
