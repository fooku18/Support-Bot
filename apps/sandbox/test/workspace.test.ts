import os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { WorkspaceReport } from '../src/protocol.js';
import { WorkspaceReporter } from '../src/workspace.js';

const DOCKER = {
  networkStateReset: false,
  dockerStateReset: false,
  dockerReset: null,
  volumesReset: false,
  dockerStoreSuspect: false,
};

/** Checkouts whose digest walk takes `walkMs` and returns `d<walk number>`. */
function fakeCheckouts() {
  const state = { walkMs: 0, walks: 0, active: 0, maxActive: 0, generation: 0 };
  const checkouts = {
    get generation() {
      return state.generation;
    },
    list: () => ['demo'],
    async digest() {
      state.walks += 1;
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      const walk = state.walks;
      await new Promise((resolve) => setTimeout(resolve, state.walkMs));
      state.active -= 1;
      return `d${walk}`;
    },
  };
  return { state, checkouts };
}

function reporter(waitMs: number) {
  const { state, checkouts } = fakeCheckouts();
  const workspace = new WorkspaceReporter({
    root: os.tmpdir(),
    checkouts,
    cache: { takeCounts: () => ({ hashed: 0, reused: 0 }) },
    docker: () => DOCKER,
    log: () => undefined,
    waitMs,
  });
  return { state, workspace };
}

async function timed(report: Promise<WorkspaceReport>) {
  const started = Date.now();
  const result = await report;
  return { ms: Date.now() - started, result };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('workspace digests', () => {
  it('serve the background result to the first request without walking again', async () => {
    const { state, workspace } = reporter(1000);
    const during = await workspace.report();
    expect(during).toMatchObject({ digestsPending: true, checkouts: { demo: { digest: null } } });
    await workspace.computeDigests();
    expect(state.walks).toBe(1);
    const first = await workspace.report();
    expect(first).toMatchObject({ digestsPending: false, checkouts: { demo: { digest: 'd1' } } });
    expect(state.walks).toBe(1);
    // Every later request walks the current tree.
    const second = await workspace.report();
    expect(second.checkouts.demo?.digest).toBe('d2');
    expect(state.walks).toBe(2);
  });

  it('answer within the bound while a slow walk runs, sharing one walk, and serve its result next', async () => {
    const { state, workspace } = reporter(100);
    await workspace.computeDigests();
    await workspace.report(); // the background result
    // A walk slower than the client's deadline.
    state.walkMs = 600;
    const slow = await Promise.all([1, 2, 3, 4, 5].map(() => timed(workspace.report())));
    for (const { ms, result } of slow) {
      expect(ms).toBeLessThan(400);
      expect(result).toMatchObject({
        digestsPending: true,
        checkouts: { demo: { digest: null } },
      });
    }
    // More requests while it still runs join it: no queue of walks.
    const again = await timed(workspace.report());
    expect(again.result.digestsPending).toBe(true);
    expect(state.walks).toBe(2);
    expect(state.maxActive).toBe(1);

    await settle(600);
    // The walk ended after its requests gave up: the next request gets it at once.
    const fresh = await timed(workspace.report());
    expect(fresh.ms).toBeLessThan(50);
    expect(fresh.result).toMatchObject({
      digestsPending: false,
      checkouts: { demo: { digest: 'd2' } },
    });
    expect(state.walks).toBe(2);

    // A fast walk answers fresh again.
    state.walkMs = 0;
    expect((await workspace.report()).checkouts.demo?.digest).toBe('d3');
    expect(state.maxActive).toBe(1);
  });

  it('never serve a walk that started before an upload ended', async () => {
    const { state, workspace } = reporter(2000);
    await workspace.computeDigests();
    state.generation += 1; // an upload ended after the background pass
    const after = await workspace.report();
    expect(after.checkouts.demo?.digest).toBe('d2');

    // An upload ends while a walk runs: a request after it waits for a new walk.
    state.walkMs = 200;
    const running = workspace.report();
    await settle(50);
    state.generation += 1;
    const late = workspace.report();
    expect((await running).checkouts.demo?.digest).toBe('d3');
    expect((await late).checkouts.demo?.digest).toBe('d4');
    expect(state.maxActive).toBe(1);
  });
});
