import type { SlackDeps } from './slackclient.js';

export const RUN_STATUS_CHARS = 120;

type Shown = { slack: SlackDeps; channel: string; ts: string };

type Line = {
  channel: string;
  rootTs: string;
  text: string;
  editOnly: boolean;
  authorizePost: () => Promise<SlackDeps>;
  resolve: (shown: Shown | undefined) => void;
  reject: (error: unknown) => void;
};

/** A run's line: at most one Slack operation in flight and one pending line. */
type Run = { shown?: Shown; inFlight?: Promise<void>; pending?: Line };

function blocks(text: string) {
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: `_${text}_` }] }];
}

/**
 * One status message per run. A run has at most one Slack operation in flight
 * and one pending line; a newer line replaces the pending one (its caller
 * resolves `undefined`), so a slow Slack never builds a queue. `clear` (the
 * run's presentation) discards the pending line and waits only for the
 * operation in flight, so a first post in flight is still deleted.
 *
 * A step that has to post (no message shown yet, also after a refused post)
 * first asks `authorizePost` for the installation: that's where the request's
 * own message is checked, so a deleted request never gets a line. A shown
 * message is edited without that check. An `editOnly` line never posts: with
 * no message shown it resolves `undefined` without authorizing.
 */
export function createRunStatuses() {
  const runs = new Map<string, Run>();

  async function step(run: Run, line: Line): Promise<Shown | undefined> {
    if (run.shown) {
      await run.shown.slack.webClient.chat
        .update({
          channel: line.channel,
          ts: run.shown.ts,
          text: line.text,
          blocks: blocks(line.text) as never,
        })
        .catch(() => undefined);
      return run.shown;
    }
    if (line.editOnly) return undefined;
    const slack = await line.authorizePost();
    const posted = await slack.webClient.chat
      .postMessage({
        channel: line.channel,
        thread_ts: line.rootTs,
        text: line.text,
        blocks: blocks(line.text) as never,
      })
      .catch(() => undefined);
    if (typeof posted?.ts === 'string') run.shown = { slack, channel: line.channel, ts: posted.ts };
    return run.shown;
  }

  function drain(runId: string, run: Run) {
    if (run.inFlight || !run.pending) return;
    const line = run.pending;
    run.pending = undefined;
    // A refused authorization fails this call, never the run's later lines.
    run.inFlight = step(run, line)
      .then(line.resolve, line.reject)
      .finally(() => {
        run.inFlight = undefined;
        if (runs.get(runId) !== run) return;
        if (run.pending) drain(runId, run);
        // A run with no line shown leaves no entry behind (e.g. a refused
        // line after the run's cleanup).
        else if (!run.shown) runs.delete(runId);
      });
  }

  return {
    show(
      runId: string,
      channel: string,
      rootTs: string,
      text: string,
      authorizePost: () => Promise<SlackDeps>,
      { editOnly = false }: { editOnly?: boolean } = {},
    ): Promise<Shown | undefined> {
      let run = runs.get(runId);
      if (!run) {
        run = {};
        runs.set(runId, run);
      }
      const current = run;
      return new Promise((resolve, reject) => {
        current.pending?.resolve(undefined);
        current.pending = { channel, rootTs, text, editOnly, authorizePost, resolve, reject };
        drain(runId, current);
      });
    },
    /** How many runs have a step or a shown line (for tests and diagnostics). */
    size: () => runs.size,
    async clear(runId: string) {
      const run = runs.get(runId);
      runs.delete(runId);
      if (!run) return;
      run.pending?.resolve(undefined);
      run.pending = undefined;
      await run.inFlight;
      if (run.shown)
        await run.shown.slack.webClient.chat
          .delete({ channel: run.shown.channel, ts: run.shown.ts })
          .catch(() => undefined);
    },
  };
}
