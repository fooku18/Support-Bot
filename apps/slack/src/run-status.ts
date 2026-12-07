import { RUN_STATUS_TYPE, type SlackDeps } from './slackclient.js';

export const RUN_STATUS_CHARS = 120;

type Shown = { slack: SlackDeps; channel: string; ts: string };

type Recover = () => Promise<Shown | undefined>;

type Line = {
  recover?: Recover;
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
 * own message is checked, so a deleted request never gets a line. Edits recheck the request when recovering
 * a line after restart. An `editOnly` line never posts: with
 * no message shown it resolves `undefined` without authorizing.
 */
export function createRunStatuses() {
  const runs = new Map<string, Run>();

  async function step(runId: string, run: Run, line: Line): Promise<Shown | undefined> {
    if (!run.shown && line.recover) {
      const shown = await line.recover();
      if (shown) {
        if ((await line.authorizePost()) !== shown.slack) throw new Error('installation replaced');
        run.shown = shown;
      }
    }
    const metadata = { event_type: RUN_STATUS_TYPE, event_payload: { runId } };
    if (run.shown) {
      await run.shown.slack.webClient.chat
        .update({
          channel: line.channel,
          ts: run.shown.ts,
          metadata,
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
        metadata,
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
    run.inFlight = step(runId, run, line)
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
      { editOnly = false, recover }: { editOnly?: boolean; recover?: Recover } = {},
    ): Promise<Shown | undefined> {
      let run = runs.get(runId);
      if (!run) {
        run = {};
        runs.set(runId, run);
      }
      const current = run;
      return new Promise((resolve, reject) => {
        current.pending?.resolve(undefined);
        current.pending = {
          channel,
          rootTs,
          text,
          editOnly,
          authorizePost,
          recover,
          resolve,
          reject,
        };
        drain(runId, current);
      });
    },
    /** How many runs have a step or a shown line (for tests and diagnostics). */
    size: () => runs.size,
    async clear(runId: string, recover?: Recover) {
      const run = runs.get(runId);
      runs.delete(runId);
      if (run) {
        run.pending?.resolve(undefined);
        run.pending = undefined;
        await run.inFlight;
      }
      const shown = run?.shown ?? (await recover?.().catch(() => undefined));
      if (shown)
        await shown.slack.webClient.chat
          .delete({ channel: shown.channel, ts: shown.ts })
          .catch(() => undefined);
    },
  };
}
