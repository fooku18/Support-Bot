import { SpanType, type SpanOutputProcessor } from '@mastra/core/observability';
import type { OutputProcessor } from '@mastra/core/processors';
import type { ModelBinding } from '../integrations/providers/access.js';
import { providerEstimate } from '../integrations/providers/estimate.js';

const totals = new Map<string, { model: string; usd: number | null }>();

export function stepEstimates(
  binding: ModelBinding,
  forRun?: (id: string) => ModelBinding,
): OutputProcessor {
  return {
    id: 'agent-step-estimates',
    processOutputStep({ usage, messages, requestContext, tracingContext, finishReason }) {
      if (finishReason === 'error') return messages;
      const claims = requestContext?.get('mastra__durableExecutions');
      const keys = claims && typeof claims === 'object' ? Object.keys(claims) : [];
      const id = keys.length === 1 ? keys[0] : undefined;
      const model = forRun && id ? forRun(id) : binding;
      const sdk = usage?.raw as { raw?: unknown } | undefined;
      const usd = providerEstimate(model.rates?.(), model.selection.route, sdk?.raw);
      const generation = tracingContext?.currentSpan?.findParent(SpanType.MODEL_GENERATION);
      if (!generation) return messages;
      const key = `${generation.traceId}:${generation.id}`;
      const prior = totals.get(key);
      if (!prior && totals.size >= 4096) totals.delete(totals.keys().next().value!);
      totals.set(key, {
        model: model.selection.model,
        usd: usd === null || prior?.usd === null ? null : (prior?.usd ?? 0) + usd,
      });
      return messages;
    },
  };
}

export const generationEstimate: SpanOutputProcessor = {
  name: 'agent-generation-estimate',
  process(span) {
    if (span?.type === SpanType.MODEL_GENERATION && span.endTime && span.attributes) {
      const key = `${span.traceId}:${span.id}`;
      const total = totals.get(key);
      totals.delete(key);
      if (total && total.usd !== null) {
        Object.assign(span.attributes, {
          costContext: {
            model: total.model,
            estimatedCost: total.usd,
            costUnit: 'USD',
            costMetadata: { source: 'support-agent-estimate' },
          },
        });
      }
    }
    return span;
  },
  async shutdown() {},
};
