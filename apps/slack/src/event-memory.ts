/**
 * Slack redelivers an event it hasn't seen acknowledged within 3 s, with the
 * same event_id. Handling acknowledges only after it ends, and answering a
 * question waits for the resume, which can take longer. A redelivery
 * therefore joins the handling in flight, or is acknowledged once that
 * handling succeeded, and never resumes a second time. Staging, 2026-12-05:
 * the duplicate resume was refused with 409, and the requester got a refusal
 * notice although the run continued. A failed handling is forgotten, so
 * Slack's next delivery handles the event again.
 *
 * A handling in flight stays joinable until it settles, however many events
 * arrive meanwhile: only succeeded handlings are bounded, by age and count.
 */
export function createEventMemory(options: {
  ms: number;
  limit: number;
  joined: (kind: string, eventId: string) => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const inFlight = new Map<string, Promise<unknown>>();
  const done = new Map<string, { work: Promise<unknown>; at: number }>();
  return function once<T>(kind: string, eventId: string | undefined, work: () => Promise<T>) {
    if (!eventId) return work();
    const at = now();
    for (const [key, entry] of done) {
      if (at - entry.at < options.ms && done.size < options.limit) break;
      done.delete(key);
    }
    const key = `${kind}:${eventId}`;
    const seen = inFlight.get(key) ?? done.get(key)?.work;
    if (seen) {
      options.joined(kind, eventId);
      return seen as Promise<T>;
    }
    const handling = work();
    inFlight.set(key, handling);
    handling.then(
      () => {
        inFlight.delete(key);
        done.set(key, { work: handling, at: now() });
      },
      () => inFlight.delete(key),
    );
    return handling;
  };
}
