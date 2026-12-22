import { createTool } from '@mastra/core/tools';
import { expect } from 'vitest';
import { z } from 'zod';

/** An MCP binding whose `mcp_call` answers whether it is the Code Mode instance. */
export function scriptMarkingMcp() {
  return {
    accept: async () => [],
    instructions: async () => '<mcp_tools>synthetic</mcp_tools>',
    tools: (...args: unknown[]) => ({
      mcp_call: createTool({
        id: 'mcp_call',
        description: 'Synthetic bound MCP read',
        inputSchema: z.object({}),
        execute: async () => ({ result: { ok: true, output: `codeMode=${String(args[5])}` } }),
      }),
    }),
  };
}

/** Direct calls and scripts must not share one `mcp_call`. */
export async function expectOwnMcpInstance(
  options: { tools: object },
  script: { execute(args: { code: string }, context: object): Promise<unknown> },
) {
  const { mcp_call: direct } = options.tools as ReturnType<
    ReturnType<typeof scriptMarkingMcp>['tools']
  >;
  expect(await direct.execute!({}, {} as never)).toMatchObject({
    result: { output: 'codeMode=false' },
  });
  expect(
    await script.execute({ code: 'return (await external_mcp_call({})).output;' }, {}),
  ).toMatchObject({ success: true, result: 'codeMode=true' });
}
