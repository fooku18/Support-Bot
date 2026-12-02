import { createDurableAgent } from '@mastra/core/agent/durable';
import { Agent, type ToolsInput } from '@mastra/core/agent';
import type { AnyWorkspace } from '@mastra/core/workspace';
import { ToolSearchProcessor } from '@mastra/core/processors';
import { chartTool } from '../tools/chart.js';
import { nativeAgentConfiguration, type NativeAgentConfiguration } from './shared.js';

export const NATIVE_AGENT_ID = 'coding';
export const NATIVE_AGENT_VERSION = 1;

/** Assigned reads and Code Mode are discovered on demand. Coding tools depend on the trusted binding. */
export function createNativeAgent(
  options: NativeAgentConfiguration & {
    timeoutMs?: number;
    codeMode?: NativeAgentConfiguration['tools'];
    /** Explore: the thread's workspace (read tools) and clone_repository; sandbox: its tools. */
    coding?: {
      workspace?: AnyWorkspace;
      tools: ToolsInput;
    };
  },
) {
  let allowed: Promise<void> | undefined;
  const beforeDispatch = async () => {
    allowed = undefined;
    await options.beforeDispatch();
  };
  const common = nativeAgentConfiguration(
    { ...options, beforeDispatch },
    options.timeoutMs ?? 600000,
  );
  return createDurableAgent({
    cleanupTimeoutMs: 0,
    maxSteps: options.maxSteps,
    agent: new Agent({
      ...common,
      id: NATIVE_AGENT_ID,
      name: 'Support Agent',
      hooks: {
        beforeToolCall: beforeDispatch,
        afterToolCall: beforeDispatch,
      },
      workspace: options.coding?.workspace,
      tools: { ...options.coding?.tools, ...common.tools },
      inputProcessors: [
        new ToolSearchProcessor({
          tools: { ...options.tools, ...options.codeMode, chart: chartTool },
          storage: 'context',
          search: { topK: 3, autoLoad: true },
          injectCatalog: true,
          filter: async () => {
            await (allowed ??= options.beforeDispatch());
            return true;
          },
        }),
        ...common.inputProcessors,
      ],
    }),
  });
}
