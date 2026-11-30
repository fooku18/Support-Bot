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
