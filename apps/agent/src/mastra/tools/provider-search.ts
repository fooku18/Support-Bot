import type { IntakeRequest } from '../../contracts/dto.js';
import {
  resolveChannelModel,
  type CoordinatorConfig,
  type RunPhase,
} from '../../application/configuration/config.js';
import { channelToolGranted } from '../../application/tool-grant.js';
import type { NativeAgentInput } from '../../application/agent-options.js';

type SearchIdentity = Pick<IntakeRequest, 'teamId' | 'channelId'> & {
  phase?: RunPhase;
  boost?: NativeAgentInput['boost'];
};

/** The run's model (the channel's, or its coding model in a coding run) offers hosted web search. */
export function modelOffersWebSearch(config: CoordinatorConfig, identity: SearchIdentity) {
  return (
    resolveChannelModel(config, identity.teamId, identity.channelId, identity.phase, identity.boost)
      ?.webSearch === true
  );
}

/** Hosted search needs a granted assignment and a model that offers it. */
export function providerSearchEnabled(
  config: CoordinatorConfig,
  identity: SearchIdentity & Pick<IntakeRequest, 'userId'>,
) {
  return (
    modelOffersWebSearch(config, identity) && channelToolGranted(config, identity, 'webSearch')
  );
}

/** Counts-only evidence from actual framework call/result pairs. Text answers,
 * advertised tools and provider error results never prove a completed search. */
export function providerSearchReceipts(
  steps: Array<{
    toolCalls: Array<{
      payload: { toolName: string; toolCallId: string; providerExecuted?: boolean };
    }>;
    toolResults: Array<{
      payload: { toolName: string; toolCallId: string; result: unknown; isError?: boolean };
    }>;
  }>,
) {
  const receipts = new Map<string, { toolCallId: string; results: number }>();
  for (const step of steps) {
    for (const { payload: call } of step.toolCalls) {
      if (call.toolName !== 'web_search' || call.providerExecuted !== true) continue;
      const result = step.toolResults.find(
        ({ payload: p }) => p.toolName === call.toolName && p.toolCallId === call.toolCallId,
      )?.payload;
      if (!result || result.isError) continue;
      const output = result.result;
      if (
        Array.isArray(output) &&
        output.every(
          (hit: unknown) =>
            hit !== null &&
            typeof hit === 'object' &&
            'type' in hit &&
            hit.type === 'web_search_result',
        )
      ) {
        receipts.set(call.toolCallId, { toolCallId: call.toolCallId, results: output.length });
      } else if (
        output &&
        typeof output === 'object' &&
        'action' in output &&
        output.action &&
        typeof output.action === 'object' &&
        'type' in output.action &&
        output.action.type === 'search'
      ) {
        const sources = 'sources' in output && Array.isArray(output.sources) ? output.sources : [];
        receipts.set(call.toolCallId, {
          toolCallId: call.toolCallId,
          results: sources.filter(
            (source) => source && typeof source === 'object' && source.type === 'url',
          ).length,
        });
      }
    }
  }
  return [...receipts.values()];
}
