/**
 * The framework run a processor step, a tool call or a model request belongs
 * to: the `runId` Mastra passes, or else the run's one durable execution
 * claim on the request context (Mastra 1.86's durable processor bridge and
 * tool calls carry only the claim). Undefined when neither names one run.
 */
export function frameworkRunId(
  requestContext: { get(key: string): unknown } | undefined,
  runId?: string,
): string | undefined {
  if (runId) return runId;
  const claims = requestContext?.get('mastra__durableExecutions');
  const ids = claims && typeof claims === 'object' ? Object.keys(claims) : [];
  return ids.length === 1 ? ids[0] : undefined;
}
