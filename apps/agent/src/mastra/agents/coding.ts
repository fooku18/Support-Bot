import { createDurableAgent } from '@mastra/core/agent/durable';
import { Agent, type ToolsInput } from '@mastra/core/agent';
import { ToolSearchProcessor } from '@mastra/core/processors';
import { chartTool } from '../tools/chart.js';
import { nativeAgentConfiguration, type NativeAgentConfiguration } from './shared.js';

export const NATIVE_AGENT_ID = 'coding';
/**
 * Part of every execution policy hash. Open questions survive a release that
 * only changes the built-in instructions, and once answered their runs go on
 * with the OLD text. A release whose new text must apply to every run from then
 * on, for example a safety rule, has to raise this. That does not bring the new
 * text into open questions: it expires them, and the person asks again under it.
 */
export const NATIVE_AGENT_VERSION = 1;

/** Assigned reads and Code Mode are discovered on demand. Coding tools depend on the trusted binding. */
export function createNativeAgent(
  options: NativeAgentConfiguration & {
    codeMode?: NativeAgentConfiguration['tools'];
    /** Offered directly, outside tool search and Code Mode. */
    direct?: ToolsInput;
    /** False: no tool search (and no chart); only the direct and coding tools. */
    toolSearch?: false;
    /** The sandbox coding tools. */
    coding?: {
      tools: ToolsInput;
      rules?: NativeAgentConfiguration['repositoryRules'];
    };
  },
) {
  let allowed: Promise<void> | undefined;
  const beforeDispatch = async () => {
    allowed = undefined;
    await options.beforeDispatch();
  };
  const common = nativeAgentConfiguration({
    ...options,
    beforeDispatch,
    repositoryRules: options.coding?.rules,
  });
  return createDurableAgent({
    cleanupTimeoutMs: 0,
    maxSteps: options.maxSteps,
    agent: new Agent({
      ...common,
      id: NATIVE_AGENT_ID,
      name: 'Support Agent',
      tools: { ...options.coding?.tools, ...options.direct, ...common.tools },
      inputProcessors: [
        ...(options.toolSearch === false
          ? []
          : [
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
            ]),
        ...common.inputProcessors,
      ],
    }),
  });
}
