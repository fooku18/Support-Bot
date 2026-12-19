import type { McpCallResult } from '../../agent/src/integrations/mcp/mcp-client.js';

function parse(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The answer of a tool that ran nothing because it wants an expensive call
 * confirmed: `{"error":"confirmation_required", …}` as a normal result, plain or
 * as the `result` string of structured content. Null for every other answer.
 */
export function confirmationRequired(result: McpCallResult): Record<string, unknown> | null {
  if (result.status !== 'completed') return null;
  const answer = parse(result.output);
  const inner =
    answer && !('error' in answer) && typeof answer.result === 'string'
      ? parse(answer.result)
      : answer;
  return inner?.error === 'confirmation_required' ? inner : null;
}
