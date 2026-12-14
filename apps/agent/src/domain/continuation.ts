const CONTINUATION_EVENT = 'deploy-continue:';

export function continuationEventId(cutRunId: string): string {
  return `${CONTINUATION_EVENT}${cutRunId}`;
}

export function continuedRun(eventId: string): string | null {
  return eventId.startsWith(CONTINUATION_EVENT) ? eventId.slice(CONTINUATION_EVENT.length) : null;
}

export const PREEMPTED = 'preempted';
export const CONTINUATION_REFUSED = 'continuation-refused';
export const MAX_CONTINUATIONS = 3;

export const CONTINUATION_PROMPT =
  'The assistant was updated while this run was in progress. Continue the task from where you left off. A tool call that the update stopped did not finish: call it again if the task still needs it. A stopped publish call published nothing and left no unconfirmed publication, so call publish again.';
export const CONTINUATION_NOTICE = 'I was updated and am continuing.';
