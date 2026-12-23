/** What the model reads for a `web_search` call that was not available. */
export const SEARCH_UNAVAILABLE =
  'Web search is not available in this conversation. Do not retry it. Say so briefly and answer the rest.';

/** How Mastra's own error for such a call starts; a list of all tools follows. */
const NOT_FOUND = 'Tool "web_search" not found.';

/**
 * The error in short, for the context budget. It still marks the call, which
 * a plain receipt would not, and covers the room of the text the model reads.
 */
export const SHORT_NOT_FOUND = `${NOT_FOUND} ${SEARCH_UNAVAILABLE}`;

type SearchPart = {
  type: 'tool-call' | 'tool-result';
  toolCallId: string;
  input?: unknown;
  output?: { type?: unknown; value?: unknown };
};

export function searchPart(part: unknown): part is SearchPart {
  const { type, toolName } = (part ?? {}) as { type?: unknown; toolName?: unknown };
  return (type === 'tool-call' || type === 'tool-result') && toolName === 'web_search';
}

/**
 * The IDs of the `web_search` calls that never ran: Mastra found no such tool
 * in the step and wrote this error itself, or the web access latch stored it
 * for a search it cut off. No provider writes it: a hosted
 * search fails with an object that holds an error code. Mastra also marks the
 * call `providerExecuted`, so that flag tells nothing. A call or a result
 * without its counterpart does not count.
 */
export function unavailableSearches(prompt: ReadonlyArray<{ content: unknown }>): Set<string> {
  const parts = prompt
    .flatMap(({ content }): unknown[] => (Array.isArray(content) ? content : []))
    .filter(searchPart);
  const calls = new Set(parts.filter((p) => p.type === 'tool-call').map((p) => p.toolCallId));
  return new Set(
    parts
      .filter(
        ({ type, toolCallId, output }) =>
          type === 'tool-result' &&
          calls.has(toolCallId) &&
          (output?.type === 'error-text' || output?.type === 'error-json') &&
          typeof output.value === 'string' &&
          output.value.startsWith(NOT_FOUND),
      )
      .map((p) => p.toolCallId),
  );
}
