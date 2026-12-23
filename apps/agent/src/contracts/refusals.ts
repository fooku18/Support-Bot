/**
 * An earlier run of the thread read files under the old access record, which
 * doesn't show which thread files it saw: no Slack run goes on there.
 */
export const INPUT_RECORD_UNCONFIRMED = 'input_provenance_unconfirmed_start_fresh_thread';

/**
 * Refusals of a presentation where another message answers or follows: the
 * run still works, a newer request took the thread, or the run was cancelled.
 */
export const ANSWERED_ELSEWHERE: ReadonlySet<string> = new Set([
  'native_run_still_active',
  'stale_owner',
  'stale_or_wrong_owner',
  'cancelled_no_replay',
]);
