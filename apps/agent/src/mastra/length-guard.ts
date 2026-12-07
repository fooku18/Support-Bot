import type { OutputProcessor } from '@mastra/core/processors';
import { segmentFinishReason } from './observability.js';
import type { NativeAgentConfiguration } from './agents/shared.js';

export function lengthGuard(options: NativeAgentConfiguration, retries: number): OutputProcessor {
  return {
    id: 'lengthGuard',
    async processOutputStream({ part, state }) {
      if (part.type === 'step-start') delete state.providerExecution;
      if (
        part.type === 'tool-result' ||
        ('payload' in part &&
          part.payload &&
          typeof part.payload === 'object' &&
          'providerExecuted' in part.payload &&
          part.payload.providerExecuted === true)
      )
        state.providerExecution = true;
      return part;
    },
    async processOutputStep({
      messageList,
      finishReason,
      stepNumber,
      steps,
      retryCount,
      toolCalls,
      usage,
      requestContext,
      abort,
      state,
    }) {
      const cap = options.resolveOutputTokens?.() ?? options.outputTokens;
      const claims = requestContext?.get('mastra__durableExecutions');
      const ids = claims && typeof claims === 'object' ? Object.keys(claims) : [];
      if (ids.length === 1)
        options.stepEnded?.({
          runId: ids[0]!,
          model: options.model.selection.model,
          step: stepNumber,
          cap,
          finishReason: segmentFinishReason(finishReason),
          toolCalls: toolCalls?.length ?? 0,
          ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
          ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
          ...(usage.reasoningTokens !== undefined
            ? { reasoningTokens: usage.reasoningTokens }
            : {}),
        });
      if (finishReason !== 'length') return messageList;
      // A truncated hosted response can lack its result or the complete call.
      if (state.providerExecution || (options.webSearch && options.model.selection.webSearch))
        abort('Provider tool execution is unconfirmed.', { metadata: { cause: 'uncertain' } });
      // Only lengthGuard requests retries. The durable history includes attempts before suspension.
      const total = steps.filter((step) => String(step.finishReason) === 'retry').length;
      const stop = (limit: string) =>
        abort('Response output limit reached.', {
          metadata: { cause: 'length', retries: total, limit },
        });
      if (
        retryCount < retries &&
        total < 4 &&
        stepNumber < options.maxSteps - 1 &&
        (options.canRetryLength?.() ?? true)
      ) {
        try {
          await options.beforeDispatch();
        } catch {
          // No new inference under revoked authority. Delivery checks authority independently.
          return stop('authority');
        }
        if (options.canRetryLength?.() ?? true)
          abort(
            `Your last response hit the per-response output limit (${cap} tokens incl. reasoning) and was discarded; nothing in it was executed. Keep reasoning short and make one smaller complete action: one file per write, build long files with several edit_file calls.`,
            { retry: true },
          );
      }
      return stop(
        stepNumber >= options.maxSteps - 1
          ? 'step_limit'
          : total >= 4
            ? 'total_retries'
            : retryCount >= retries
              ? 'consecutive_retries'
              : 'deadline',
      );
    },
  };
}
