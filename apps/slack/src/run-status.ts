import type { SlackDeps } from './slackclient.js';

export const RUN_STATUS_CHARS = 120;

type Shown = { slack: SlackDeps; channel: string; ts: string };

function blocks(text: string) {
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: `_${text}_` }] }];
}

/**
 * One status message per run. Every call is one serialized step, registered
 * before its first await, so `clear` (the run's presentation) always waits
 * for a step in flight. A step that has to post (no message shown yet, also
 * after a refused post) first asks `authorizePost` for the installation:
 * that's where the request's own message is checked, so a deleted request
 * never gets a line. A shown message is edited without that check.
 */
export function createRunStatuses() {
  const runs = new Map<string, Promise<Shown | undefined>>();
  return {
    show(
      runId: string,
      channel: string,
      rootTs: string,
      text: string,
      authorizePost: () => Promise<SlackDeps>,
    ): Promise<Shown | undefined> {
      const before = runs.get(runId) ?? Promise.resolve(undefined);
      const next = before.then(async (shown) => {
        if (shown) {
          await shown.slack.webClient.chat
            .update({ channel, ts: shown.ts, text, blocks: blocks(text) as never })
            .catch(() => undefined);
          return shown;
        }
        const slack = await authorizePost();
        const posted = await slack.webClient.chat
          .postMessage({ channel, thread_ts: rootTs, text, blocks: blocks(text) as never })
          .catch(() => undefined);
        return typeof posted?.ts === 'string' ? { slack, channel, ts: posted.ts } : undefined;
      });
      // A refused authorization fails this call, never the run's later steps.
      const step = next.catch(() => undefined);
      runs.set(runId, step);
      // A step that ends with no line shown leaves no entry behind (e.g. a
      // refused line after the run's cleanup), unless newer work is queued.
      void step.then((shown) => {
        if (!shown && runs.get(runId) === step) runs.delete(runId);
      });
      return next;
    },
    /** How many runs have a step or a shown line (for tests and diagnostics). */
    size: () => runs.size,
    async clear(runId: string) {
      const entry = runs.get(runId);
      runs.delete(runId);
      const shown = await entry;
      if (shown)
        await shown.slack.webClient.chat
          .delete({ channel: shown.channel, ts: shown.ts })
          .catch(() => undefined);
    },
  };
}
