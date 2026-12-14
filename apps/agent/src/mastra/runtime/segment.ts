import { webFetchReceipts } from '../tools/web-fetch.js';
import type { DurableAgentStreamResult } from '@mastra/core/agent/durable';
import { providerSearchReceipts } from '../tools/provider-search.js';
import { codingReceipts } from '../tools/coding.js';
import { codeModeReceipts } from '../tools/code-mode.js';

/** One framework segment; a question closes only after its native snapshot persists. */
export async function runNativeSegment(
  segment: DurableAgentStreamResult,
  onToolCall?: (toolName: string, args: unknown) => void,
  onToolStep?: (toolName: string, ms: number | null, failed: boolean) => void,
) {
  const progress: unknown[] = [];
  const calls = new Map<string, number>();
  let suspended: unknown;
  let failed = false;
  let rejected = false;
  let lengthStopped = false;
  try {
    for await (const chunk of segment.output.fullStream) {
      if (chunk.type === 'tool-call') {
        calls.set(chunk.payload.toolCallId, Date.now());
        onToolCall?.(chunk.payload.toolName, chunk.payload.args);
      }
      if (chunk.type === 'tool-result' || chunk.type === 'tool-error') {
        const called = calls.get(chunk.payload.toolCallId);
        onToolStep?.(
          chunk.payload.toolName,
          called === undefined ? null : Date.now() - called,
          chunk.type === 'tool-error' || chunk.payload.isError === true,
        );
      }
      if (chunk.type === 'tool-call-suspended') suspended = chunk.payload;
      if (chunk.type === 'error' || chunk.type === 'abort') failed = true;
      if (chunk.type === 'tripwire' && !chunk.payload.retry) rejected = true;
      // Small inspection projection; no parallel transcript or model request copies.
      if (progress.length < 64) progress.push({ type: chunk.type });
    }
    const output = await segment.output.getFullOutput();
    const trip = output.steps.at(-1)?.tripwire ?? output.tripwire;
    rejected ||= !!output.tripwire && !output.tripwire.retry;
    const meta = trip?.metadata;
    const length =
      trip?.processorId === 'lengthGuard' &&
      meta &&
      typeof meta === 'object' &&
      'cause' in meta &&
      meta.cause === 'length'
        ? meta
        : undefined;
    if (output.finishReason === 'tripwire') {
      lengthStopped = !!length;
      rejected = !lengthStopped;
    }
    // The answer is the last step's text only. `output.text` joins every
    // step's narration (on a resume, the earlier segment's too) and is never
    // an answer (a staging run).
    lengthStopped ||=
      output.finishReason === 'length' || output.steps.at(-1)?.finishReason === 'length';
    const answer = lengthStopped ? undefined : output.steps.at(-1)?.text;
    const noAnswer = !answer?.trim();
    return {
      runId: segment.runId,
      text: noAnswer ? undefined : answer,
      noAnswer,
      suspended,
      finishReason: lengthStopped ? 'length' : output.finishReason,
      ...(lengthStopped
        ? {
            cause: 'length' as const,
            lengthRetries:
              length && 'retries' in length && typeof length.retries === 'number'
                ? length.retries
                : 0,
            retryLimit:
              length && 'limit' in length && typeof length.limit === 'string'
                ? length.limit
                : undefined,
          }
        : {}),
      usage: output.usage,
      webSearch: providerSearchReceipts(output.steps),
      webFetch: webFetchReceipts(output.steps),
      coding: codingReceipts(output.steps),
      codeMode: codeModeReceipts(output.steps),
      uncertain: rejected || failed || !!output.error || output.finishReason === 'error',
      ...(rejected
        ? {
            failure: 'processor_rejected' as const,
            receipt:
              'A native processor refused this request. Reduce the input and submit a fresh request; no automatic replay.',
          }
        : {}),
      progress,
    };
  } finally {
    // Public cleanup releases in-process subscriptions/cache. Framework memory
    // and suspended workflow snapshots remain the source for a cold resume.
    segment.cleanup();
  }
}
