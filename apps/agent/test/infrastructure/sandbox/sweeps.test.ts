/**
 * The sweep entry points B2's scheduler calls (handover section 8b): idle
 * TTL, park TTL, the parked limit (least recently used first) and the
 * stale-intent reconcile. Sweepers only try-lock and skip a busy workspace.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimOf, harness, podOf, ws, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const DAY = 24 * 60 * 60 * 1000;

/**
 * Samples the parked claims (suspended records and suspends in progress)
 * before every API request and every wait; returns the highest count seen.
 */
function watchParked(): () => number {
  let highest = 0;
  const sample = () => {
    const parked = h.store
      .list()
      .records.filter((r) => r.state === 'suspended' || r.intent === 'suspending');
    highest = Math.max(highest, parked.length);
  };
  h.kube.beforeRequest = sample;
  const sleep = h.clock.sleep.bind(h.clock);
  h.clock.sleep = (ms, signal) => {
    sample();
    return sleep(ms, signal);
  };
  return () => {
    sample();
    return highest;
  };
}

describe('TTLs', () => {
  it('suspends a hot sandbox after SANDBOX_IDLE_TTL_SECONDS without a step (pod deleted, claim kept)', async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    h.clock.t += 599_000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('hot');
    h.clock.t += 1000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('suspended');
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
  });

  it('closes a suspended sandbox SANDBOX_PARK_TTL_DAYS after suspendedAt', async () => {
    const provider = h.provider({ parkTtlDays: 2 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    h.clock.t += 2 * DAY - 1000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('suspended');
    h.clock.t += 1000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('closed');
    expect(h.kube.claims.has(claimOf(1))).toBe(false);
  });

  it('the park TTL leaves a watched sandbox parked until its watch ends (C-R3-03)', async () => {
    const provider = h.provider({ parkTtlDays: 2 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    h.watched.add(ws(1));
    h.clock.t += 3 * DAY;
    await provider.sweepParkTtl();
    expect(h.record(1)?.state).toBe('suspended');
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
    h.watched.delete(ws(1));
    await provider.sweepParkTtl();
    expect(h.record(1)?.state).toBe('closed');
  });

  it('a suspended record without suspendedAt is never taken for expired', async () => {
    const provider = h.provider({ parkTtlDays: 2 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    h.write({ ...h.record(1)!, suspendedAt: null });
    h.clock.t += 3 * DAY;
    await provider.sweepParkTtl();
    expect(h.record(1)?.state).toBe('suspended');
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
  });
});

describe('parked limit (SANDBOX_MAX_PARKED)', () => {
  it('suspending past the limit closes the least recently used parked sandbox first', async () => {
    const provider = h.provider({ maxParked: 2 });
    for (const n of [1, 2, 3]) {
      await provider.acquire(ws(n));
      h.clock.t += 60_000;
    }
    await provider.suspend(ws(2));
    await provider.suspend(ws(1));
    h.kube.requests.length = 0;
    await provider.suspend(ws(3));
    expect(h.record(1)?.state).toBe('closed');
    expect(h.record(2)?.state).toBe('suspended');
    expect(h.record(3)?.state).toBe('suspended');
    const deletes = h.calls('DELETE', /./).map((r) => r.path.split('/').at(-1));
    // Workspace 1 was used least recently (its last step came first).
    expect(deletes).toEqual([claimOf(1), podOf(3)]);
  });

  it('two concurrent suspends competing for the last parked slot: the limit holds', async () => {
    const provider = h.provider({ maxParked: 1 });
    for (const n of [1, 2]) {
      await provider.acquire(ws(n));
      h.clock.t += 60_000;
    }
    await Promise.all([provider.suspend(ws(1)), provider.suspend(ws(2))]);
    // The later suspend waited for the first, then closed it as the least recently used.
    expect([1, 2].map((n) => h.record(n)?.state)).toEqual(['closed', 'suspended']);
    expect([...h.kube.claims.keys()]).toEqual([claimOf(2)]);
    expect(h.kube.pods.size).toBe(0);
  });

  it('a suspend racing the idle sweep for the last parked slot: the limit holds', async () => {
    const provider = h.provider({ maxParked: 1, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    h.clock.t += 700_000; // workspace 1 is idle
    await provider.acquire(ws(2));
    await Promise.all([provider.sweepIdle(), provider.suspend(ws(2))]);
    const states = [1, 2].map((n) => h.record(n)?.state);
    expect(states.filter((s) => s === 'suspended')).toHaveLength(1);
    expect(h.kube.claims.size).toBe(1);
  });

  it('a locked sole victim: the suspend waits a bounded time, then the sandbox stays hot within the limit (B1-R2-03)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1)); // the only parked slot
    await provider.acquire(ws(2));
    const held = await provider.locks.lock(ws(1)); // say, a run resuming it
    h.kube.requests.length = 0;
    const started = h.clock.now();
    await expect(provider.suspend(ws(2))).rejects.toMatchObject({
      kind: 'busy',
      message: expect.stringContaining('stays hot'),
    });
    expect(h.clock.now() - started).toBeGreaterThanOrEqual(60_000);
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    expect(h.kube.pods.has(podOf(2))).toBe(true);
    // The idle sweep doesn't wait: still locked, it leaves the sandbox hot.
    h.clock.t += 700_000;
    await provider.sweepIdle();
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.logs.some((l) => l.includes('idle suspend deferred'))).toBe(true);
    // Once the victim is free, the next sweep closes it and parks workspace 2.
    held();
    await provider.sweepIdle();
    expect([1, 2].map((n) => h.record(n)?.state)).toEqual(['closed', 'suspended']);
    expect([...h.kube.claims.keys()]).toEqual([claimOf(2)]);
  });

  it('a watched parked sandbox is never the victim: the other suspend defers and stays hot (C-R3-03)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1)); // the only parked slot, workspace 1's pipeline wait
    h.watched.add(ws(1));
    await provider.acquire(ws(2));
    h.kube.requests.length = 0;
    await expect(provider.suspend(ws(2))).rejects.toMatchObject({
      kind: 'busy',
      message: expect.stringContaining('stays hot'),
    });
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    // The idle sweep defers too while the watch holds workspace 1.
    h.clock.t += 700_000;
    await provider.sweepIdle();
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
    // Once the watch ended, the next sweep closes it and parks workspace 2.
    h.watched.delete(ws(1));
    await provider.sweepIdle();
    expect([1, 2].map((n) => h.record(n)?.state)).toEqual(['closed', 'suspended']);
  });

  it('a watch that starts after the victim was chosen keeps it: checked again under its lock (C-R3-03)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    await provider.acquire(ws(2));
    // Unwatched while the victim is chosen and its lock taken; watched under the lock.
    let asked = 0;
    h.watched.has = (id: string) => id === ws(1) && ++asked > 2;
    h.kube.requests.length = 0;
    await expect(provider.suspend(ws(2))).rejects.toMatchObject({ kind: 'busy' });
    expect(asked).toBeGreaterThan(2);
    expect(h.calls('DELETE', new RegExp(claimOf(1)))).toHaveLength(0);
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.record(2)?.state).toBe('hot');
  });

  it('a victim freed while the suspend waits is closed, and the suspend goes on', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    await provider.acquire(ws(2));
    const held = await provider.locks.lock(ws(1));
    const sleep = h.clock.sleep.bind(h.clock);
    const started = h.clock.now();
    h.clock.sleep = (ms, signal) => {
      if (h.clock.now() - started >= 10_000) held();
      return sleep(ms, signal);
    };
    await provider.suspend(ws(2));
    expect([1, 2].map((n) => h.record(n)?.state)).toEqual(['closed', 'suspended']);
    expect([...h.kube.claims.keys()]).toEqual([claimOf(2)]);
  });

  it('a close of a parked sandbox in progress frees the slot: no second sandbox is closed for it', async () => {
    const provider = h.provider({ maxParked: 2 });
    for (const n of [1, 2, 3]) {
      await provider.acquire(ws(n));
      h.clock.t += 60_000;
    }
    await provider.suspend(ws(1));
    await provider.suspend(ws(2));
    h.kube.stuckClaim(claimOf(2)); // its close takes a while
    const closing = provider.close(ws(2));
    await new Promise((resolve) => setImmediate(resolve));
    const suspending = provider.suspend(ws(3));
    h.clock.t += 5000;
    h.kube.claims.get(claimOf(2))!.stuck = false;
    await Promise.all([closing, suspending]);
    expect([1, 2, 3].map((n) => h.record(n)?.state)).toEqual(['suspended', 'closed', 'suspended']);
  });

  it('an idle candidate that becomes active before anything is closed for it: nothing is closed (B1-R2-03)', async () => {
    const provider = h.provider({ maxParked: 1, idleTtlSeconds: 600 });
    await provider.acquire(ws(2));
    h.clock.t += 60_000;
    await provider.acquire(ws(3));
    h.clock.t += 700_000; // both idle, workspace 2 the longer
    let resuming: Promise<unknown> | undefined;
    h.kube.beforeRequest = (method, target) => {
      // A step in workspace 3 starts while the sweep suspends workspace 2.
      if (method === 'DELETE' && target.endsWith(`/pods/${podOf(2)}`))
        resuming ??= provider.acquire(ws(3));
    };
    await provider.sweepIdle();
    await resuming;
    expect(h.record(2)?.state).toBe('suspended');
    expect(h.record(3)?.state).toBe('hot');
    expect(h.calls('DELETE', /persistentvolumeclaims/)).toHaveLength(0);
  });

  it('on start, a hot pod past its idle TTL is parked within the limit like any suspend', async () => {
    const provider = h.provider({ maxParked: 1, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    h.clock.t += 60_000;
    await provider.acquire(ws(2));
    h.clock.t += 700_000;
    await h.provider({ maxParked: 1, idleTtlSeconds: 600 }).reconcile();
    expect([1, 2].map((n) => h.record(n)?.state)).toEqual(['closed', 'suspended']);
    expect([...h.kube.claims.keys()]).toEqual([claimOf(2)]);
  });

  it('a resume keeps its parked slot until it succeeds: a 403 on its last-used patch leaves the limit held and the claim kept (B1-R3-01)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1)); // the only parked slot
    await provider.acquire(ws(2));
    const parkedMax = watchParked();
    const patch = h.kube.hold({
      method: 'PATCH',
      path: new RegExp(`/persistentvolumeclaims/${claimOf(1)}$`),
      stage: 'request',
    });
    h.kube.inject({
      method: 'PATCH',
      path: new RegExp(`/persistentvolumeclaims/${claimOf(1)}$`),
      status: 403,
    });
    const resuming = provider.acquire(ws(1));
    await patch.arrived;
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: 'acquiring' });
    // The resume still holds the parked slot: the suspend waits, then stays hot.
    await expect(provider.suspend(ws(2))).rejects.toMatchObject({ kind: 'busy' });
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    expect(parkedMax()).toBe(1);
    patch.release();
    await expect(resuming).rejects.toMatchObject({ kind: 'unavailable' });
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    expect(h.kube.pods.has(podOf(2))).toBe(true);
    expect(parkedMax()).toBe(1);
  });

  it('a resume that fails after its patch (readiness timeout) keeps its parked slot throughout (B1-R3-01)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 40, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    await provider.acquire(ws(2));
    h.clock.t += 700_000; // workspace 2 is idle
    h.daemon.defaults = { healthStatus: 503 }; // the resumed pod never gets healthy
    const parkedMax = watchParked();
    const create = h.kube.hold({ method: 'POST', path: /pods$/, stage: 'response' });
    const resuming = provider.acquire(ws(1));
    await create.arrived; // past the last-used patch
    await provider.sweepIdle();
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    expect(h.logs.some((l) => l.includes('idle suspend deferred'))).toBe(true);
    create.release();
    await expect(resuming).rejects.toMatchObject({ kind: 'podLost' });
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    expect(parkedMax()).toBe(1);
  });

  it('the idle sweep never waits for a suspend in flight: it lets the workspace go at once (B1-R3-05)', async () => {
    const provider = h.provider({ maxParked: 1, idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    h.clock.t += 60_000;
    await provider.acquire(ws(2));
    h.clock.t += 700_000; // both idle
    const podDelete = h.kube.hold({
      method: 'DELETE',
      path: new RegExp(`/pods/${podOf(1)}$`),
      stage: 'response',
    });
    const suspending = provider.suspend(ws(1)); // takes the only parked slot
    await podDelete.arrived;
    let swept = false;
    void provider.sweepIdle().then(() => (swept = true));
    for (let i = 0; i < 20 && !swept; i++) await new Promise((resolve) => setImmediate(resolve));
    // Before the delete's answer: the sweep has ended and let workspace 2 go.
    expect(swept).toBe(true);
    expect(provider.locks.held(ws(2))).toBe(false);
    expect(
      h.logs.some((l) => l.includes(`idle suspend deferred workspace=${podOf(2).slice(8)}`)),
    ).toBe(true);
    const handle = await provider.acquire(ws(2));
    expect(handle).toMatchObject({ adopted: true });
    podDelete.release();
    await suspending;
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
  });

  it('an explicit suspend waits for a suspend in flight no longer than its admission wait (B1-R3-05)', async () => {
    const provider = h.provider({ maxParked: 1, readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    await provider.acquire(ws(2));
    const podDelete = h.kube.hold({
      method: 'DELETE',
      path: new RegExp(`/pods/${podOf(1)}$`),
      stage: 'response',
    });
    const suspending = provider.suspend(ws(1));
    await podDelete.arrived;
    const started = h.clock.now();
    await expect(provider.suspend(ws(2))).rejects.toMatchObject({ kind: 'busy' });
    expect(h.clock.now() - started).toBe(60_000);
    expect(h.record(2)).toMatchObject({ state: 'hot', intent: null });
    podDelete.release();
    await suspending;
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
  });

  it('the sweep entry point closes parked sandboxes beyond the limit', async () => {
    const wide = h.provider({ maxParked: 3 });
    for (const n of [1, 2, 3]) {
      await wide.acquire(ws(n));
      await wide.suspend(ws(n));
    }
    await h.provider({ maxParked: 1 }).enforceParkedLimit();
    expect([1, 2, 3].map((n) => h.record(n)?.state)).toEqual(['closed', 'closed', 'suspended']);
  });
});

describe('stale intents and busy workspaces', () => {
  it('a suspend stuck on an undeletable pod keeps its intent and is retried by the sweeper', async () => {
    h.kube.defaultScript = { ...h.kube.defaultScript, stuck: 'always' };
    const provider = h.provider({ readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    await expect(provider.suspend(ws(1))).rejects.toMatchObject({
      kind: 'stuck',
      message: expect.stringContaining(podOf(1)),
    });
    expect(h.record(1)).toMatchObject({ state: 'hot', intent: 'suspending' });
    // The node comes back and lets the pod go.
    const pod = h.kube.pods.get(podOf(1))!;
    pod.script = { ...pod.script, stuck: undefined };
    pod.deletionAt = h.clock.now();
    // Not stale yet: an intent younger than the ready timeout is left alone.
    h.write({ ...h.record(1)!, intentAt: h.clock.now() });
    await provider.reconcileStale();
    expect(h.record(1)?.intent).toBe('suspending');
    h.clock.t += 61_000;
    await provider.sweep();
    expect(h.record(1)).toMatchObject({ state: 'suspended', intent: null });
  });

  it('a close whose claim delete times out keeps its intent and is finished by the sweeper', async () => {
    const provider = h.provider({ readyTimeoutSeconds: 60 });
    await provider.acquire(ws(1));
    h.kube.stuckClaim(claimOf(1));
    await expect(provider.close(ws(1))).rejects.toMatchObject({
      kind: 'stuck',
      message: expect.stringContaining(claimOf(1)),
    });
    expect(h.record(1)).toMatchObject({ intent: 'closing' });
    h.kube.claims.get(claimOf(1))!.stuck = false;
    h.clock.t += 61_000;
    await provider.sweep();
    expect(h.record(1)).toMatchObject({ state: 'closed', intent: null });
    expect(h.kube.claims.has(claimOf(1))).toBe(false);
  });

  it('an acquire racing the idle TTL sweep: the sweep skips the busy workspace', async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    const first = await provider.acquire(ws(1));
    h.clock.t += 700_000;
    const acquiring = provider.acquire(ws(1));
    await provider.sweepIdle();
    const handle = await acquiring;
    expect(handle).toMatchObject({ adopted: true, podUid: first.podUid });
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.record(1)?.state).toBe('hot');
  });

  it('an acquire racing the parked-limit sweep: the busy workspace is skipped, the next LRU closes', async () => {
    const provider = h.provider({ maxParked: 2 });
    for (const n of [1, 2, 3]) {
      await provider.acquire(ws(n));
      h.clock.t += 60_000;
    }
    await provider.suspend(ws(1));
    await provider.suspend(ws(2));
    const resuming = provider.acquire(ws(1)); // the least recently used, now busy
    await provider.suspend(ws(3));
    await resuming;
    expect([1, 2, 3].map((n) => h.record(n)?.state)).toEqual(['hot', 'closed', 'suspended']);
  });
});

describe("a run's lease (B2-2: a run holds the lifecycle lock)", () => {
  it('reads a hot workspace under its lease without starting an absent or suspended pod', async () => {
    const provider = h.provider();
    const lease = await provider.lease(ws(1));
    expect(await lease.hotWorkspace()).toBeNull();
    const hot = await lease.acquire();
    expect(await lease.hotWorkspace()).toEqual(hot.workspace);
    lease.release();
    await provider.suspend(ws(1));
    const parked = await provider.lease(ws(1));
    expect(await parked.hotWorkspace()).toBeNull();
    expect(h.record(1)?.state).toBe('suspended');
    parked.release();
  });

  it('holds the lock for the whole run: the sweepers skip it; at its end the idle TTL starts', async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    const lease = await provider.lease(ws(1));
    await lease.acquire();
    // Far past the idle TTL while the run holds its lease: nothing happens.
    h.clock.t += 3600_000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('hot');
    expect(provider.locks.held(ws(1))).toBe(true);
    lease.release();
    expect(provider.locks.held(ws(1))).toBe(false);
    expect(h.record(1)?.lastStepAt).toBe(h.clock.t);
    // The idle TTL counts from the run's end, not from its acquire.
    h.clock.t += 599_000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('hot');
    h.clock.t += 1000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('suspended');
  });

  it('a second lease of the workspace waits for the first; an abort ends the wait', async () => {
    const provider = h.provider();
    const first = await provider.lease(ws(1));
    const controller = new AbortController();
    const second = provider.lease(ws(1), controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(second).rejects.toThrow('cancelled');
    let third = false;
    const waiting = provider.lease(ws(1)).then((lease) => {
      third = true;
      return lease;
    });
    await Promise.resolve();
    expect(third).toBe(false);
    first.release();
    (await waiting).release();
    expect(third).toBe(true);
    expect(provider.locks.held(ws(1))).toBe(false);
  });
});

describe("retention's close (A4 with a provider)", () => {
  it('closes a suspended sandbox (pod and claim gone) and answers true; a busy one is skipped', async () => {
    const provider = h.provider();
    await provider.acquire(ws(1));
    await provider.suspend(ws(1));
    const lease = await provider.lease(ws(1));
    expect(await provider.closeUnlessBusy(ws(1), 'retention', () => false)).toBe(false);
    expect(h.record(1)?.state).toBe('suspended');
    lease.release();
    expect(await provider.closeUnlessBusy(ws(1), 'retention', () => false)).toBe(true);
    expect(h.record(1)?.state).toBe('closed');
    expect(h.kube.claims.has(claimOf(1))).toBe(false);
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    // No record (nothing ever existed): nothing to close.
    expect(await provider.closeUnlessBusy(ws(2), 'retention', () => false)).toBe(true);
  });
});

describe('a pipeline watch keeps the sandbox hot (section 8b)', () => {
  it('the idle sweep never suspends a watched sandbox; its idle TTL counts from the end of the watch', async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    h.watched.add(ws(1));
    // Far past the idle TTL while the pipeline runs: hot, no delete.
    for (let minute = 0; minute < 60; minute++) {
      h.clock.t += 60_000;
      await provider.sweep();
    }
    expect(h.record(1)?.state).toBe('hot');
    expect(h.kube.pods.has(podOf(1))).toBe(true);
    expect(h.calls('DELETE', /./)).toEqual([]);
    // Each sweep counts it as used.
    expect(h.record(1)?.lastStepAt).toBe(h.clock.t);
    // The watch ends (its last record goes): the full idle TTL from there.
    const endedAt = h.clock.t;
    h.watched.delete(ws(1));
    h.clock.t = endedAt + 599_000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('hot');
    h.clock.t = endedAt + 600_000;
    await provider.sweep();
    expect(h.record(1)?.state).toBe('suspended');
    expect(h.kube.claims.has(claimOf(1))).toBe(true);
  });

  it('a restart neither adopts a watched idle pod as suspended nor lets the new sweep suspend it', async () => {
    await h.provider({ idleTtlSeconds: 600 }).acquire(ws(1));
    await h.provider({ idleTtlSeconds: 600 }).acquire(ws(2));
    h.watched.add(ws(1));
    h.clock.t += 3600_000;
    // A new provider over the same store and cluster: the agent restarted.
    const restarted = h.provider({ idleTtlSeconds: 600 });
    await restarted.reconcile();
    expect(h.record(1)?.state).toBe('hot');
    expect(h.record(2)?.state).toBe('suspended');
    await restarted.sweep();
    expect(h.record(1)?.state).toBe('hot');
    expect(h.kube.pods.has(podOf(1))).toBe(true);
  });

  it("a run's lease still holds the lock: the watch's sweep skips it, and the run's end counts as use", async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    const lease = await provider.lease(ws(1));
    await lease.acquire();
    h.watched.add(ws(1));
    const before = h.record(1)?.lastStepAt;
    h.clock.t += 3600_000;
    await provider.sweep();
    expect(h.record(1)?.lastStepAt).toBe(before);
    lease.release();
    expect(h.record(1)?.lastStepAt).toBe(h.clock.t);
  });

  it("a user's cancel still suspends a watched sandbox; the idle sweep doesn't touch a suspended one", async () => {
    const provider = h.provider({ idleTtlSeconds: 600 });
    await provider.acquire(ws(1));
    h.watched.add(ws(1));
    await provider.suspend(ws(1));
    expect(h.record(1)?.state).toBe('suspended');
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    const parked = h.record(1);
    h.clock.t += 3600_000;
    await provider.sweep();
    expect(h.record(1)).toEqual(parked);
  });
});

describe("the task-completion sweep's close", () => {
  it('lists the hot and suspended sandboxes, never a closed one', async () => {
    const provider = h.provider();
    await provider.acquire(ws(1));
    await provider.acquire(ws(2));
    await provider.suspend(ws(2));
    await provider.acquire(ws(3));
    await provider.close(ws(3));
    expect(provider.openWorkspaces().sort()).toEqual([ws(1), ws(2)].sort());
  });

  it('closes a hot sandbox with the reason; a run registered without a lease keeps it', async () => {
    const provider = h.provider();
    await provider.acquire(ws(1));
    // Checked again under the lock: the run took no sandbox step yet.
    expect(await provider.closeUnlessBusy(ws(1), 'task-complete', () => true)).toBe(false);
    expect(h.record(1)?.state).toBe('hot');
    expect(h.kube.pods.has(podOf(1))).toBe(true);
    const lease = await provider.lease(ws(1));
    expect(await provider.closeUnlessBusy(ws(1), 'task-complete', () => false)).toBe(false);
    lease.release();
    expect(await provider.closeUnlessBusy(ws(1), 'task-complete', () => false)).toBe(true);
    expect(h.record(1)?.state).toBe('closed');
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    expect(h.kube.claims.has(claimOf(1))).toBe(false);
    expect(h.logs).toContain(
      `info sandbox close workspace=${ws(1).slice(0, 16)} reason=task-complete`,
    );
    expect(provider.openWorkspaces()).toEqual([]);
  });
});
