import fs from 'node:fs';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ bavail: 1, bsize: 1 } as fs.StatsFs);
    // A walk slower than the client's deadline.
    state.walkMs = 600;
    const slow = [1, 2, 3, 4, 5].map(() => timed(workspace.report()));
    await vi.advanceTimersByTimeAsync(100);
    for (const { ms, result } of await Promise.all(slow)) {
      expect(ms).toBe(100);
      expect(result).toMatchObject({
        digestsPending: true,
        checkouts: { demo: { digest: null } },
      });
    }
    // More requests while it still runs join it: no queue of walks.
    const again = timed(workspace.report());
    await vi.advanceTimersByTimeAsync(100);
    expect((await again).result.digestsPending).toBe(true);
    expect(state.walks).toBe(2);
    expect(state.maxActive).toBe(1);

    await vi.advanceTimersByTimeAsync(400);
    // The walk ended after its requests gave up: the next request gets it at once.
    const fresh = await timed(workspace.report());
    expect(fresh.ms).toBe(0);
    expect(fresh.result).toMatchObject({
      digestsPending: false,
      checkouts: { demo: { digest: 'd2' } },
    });
    expect(state.walks).toBe(2);

    // A fast walk answers fresh again.
    state.walkMs = 0;
    const fast = workspace.report();
    await vi.advanceTimersByTimeAsync(0);
    expect((await fast).checkouts.demo?.digest).toBe('d3');
    expect(state.maxActive).toBe(1);
  });

  it('never serve a walk that started before an upload ended, also to a request already waiting for it', async () => {
    const { state, workspace } = reporter(2000);
    await workspace.computeDigests();
    state.generation += 1; // an upload ended after the background pass
    const after = await workspace.report();
    expect(after.checkouts.demo?.digest).toBe('d2');

    // An upload ends while a walk runs: the request that started the walk and
    // one that joined it later both get a walk of the new generation.
    state.walkMs = 200;
    const running = workspace.report();
    await settle(50);
    state.generation += 1;
    const late = workspace.report();
    expect((await running).checkouts.demo?.digest).toBe('d4');
    expect((await late).checkouts.demo?.digest).toBe('d4');
    expect(state.walks).toBe(4);
    expect(state.maxActive).toBe(1);
  });

  it('give requests waiting on a multi-checkout walk the current generation when an upload ends during it', async () => {
    // Two checkouts: an upload to `a` ends while `b` is walked, after `a`'s digest was taken.
    let generation = 0;
    let walks = 0;
    const checkouts = {
      get generation() {
        return generation;
      },
      list: () => ['a', 'b'],
      async digest(slug: string) {
        if (slug === 'a') walks += 1;
        const digest = `${slug}${walks}`;
        await settle(100);
        if (slug === 'b' && walks === 2) generation += 1;
        return digest;
      },
    };
    const workspace = new WorkspaceReporter({
      root: os.tmpdir(),
      checkouts,
      cache: { takeCounts: () => ({ hashed: 0, reused: 0 }) },
      docker: () => DOCKER,
      log: () => undefined,
      waitMs: 2000,
    });
    await workspace.computeDigests();
    await workspace.report(); // the background result (walk 1)
    const waiting = [workspace.report(), workspace.report()];
    for (const report of await Promise.all(waiting)) {
      expect(report).toMatchObject({
        digestsPending: false,
        checkouts: { a: { digest: 'a3' }, b: { digest: 'b3' } },
      });
    }
    expect(walks).toBe(3);
  });
});
