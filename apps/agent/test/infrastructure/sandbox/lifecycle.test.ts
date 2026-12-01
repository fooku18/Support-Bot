/**
 * `kubernetes-pods` against the simulated API (handover section 7 row B1-4,
 * section 8b): acquire = resume or create, suspend, close, limits, last-used,
 * the protocol check, identity and preconditions.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimOf, harness, labels, podOf, ws, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const W = 1;

describe('acquire = resume or create', () => {
  it('creates the claim from pvc.yaml if absent, then the pod referencing it, and is Ready', async () => {
    const provider = h.provider();
    const handle = await provider.acquire(ws(W));
    const claims = h.calls('POST', /persistentvolumeclaims$/);
    const pods = h.calls('POST', /pods$/);
    expect(claims).toHaveLength(1);
    expect(pods).toHaveLength(1);
    const claim = claims[0]!.body as { metadata: { name: string; labels: object } };
    const pod = pods[0]!.body as {
      metadata: { name: string; labels: object };
      spec: { volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[] };
    };
    expect(claim.metadata.name).toBe(claimOf(W));
    expect(pod.metadata.name).toBe(podOf(W));
    expect(pod.spec.volumes.find((v) => v.name === 'workspace')?.persistentVolumeClaim).toEqual({
      claimName: claimOf(W),
    });
    // owner/workspace labels on Pod and claim
    expect(claim.metadata.labels).toMatchObject(labels(W));
    expect(pod.metadata.labels).toMatchObject(labels(W));
    expect(handle).toMatchObject({
      podName: podOf(W),
      claimName: claimOf(W),
      nodeName: 'node-a',
      resumed: false,
      adopted: false,
      health: { protocol: 1, revision: 'rev-a' },
      loss: null,
    });
    expect(handle.readyMs).toBeGreaterThan(0);
    expect(h.record(W)).toMatchObject({ state: 'hot', intent: null, podUid: handle.podUid });
    expect(h.kube.podToken(handle.podUid!)).toBe(handle.token);
  });

  it('resumes a suspended sandbox: a new pod on the same claim with the same token', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    await provider.suspend(ws(W));
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(first.claimUid);
    const second = await provider.acquire(ws(W));
    expect(second).toMatchObject({ resumed: true, claimUid: first.claimUid, token: first.token });
    expect(second.podUid).not.toBe(first.podUid);
    expect(h.calls('POST', /persistentvolumeclaims$/)).toHaveLength(1);
  });

  it('waits until digests are computed and no Docker reset is in flight', async () => {
    h.daemon.defaults = { pendingPolls: 3 };
    const handle = await h.provider().acquire(ws(W));
    expect(handle.workspace.digestsPending).toBe(false);
    expect(h.daemon.polls.get(handle.podUid!)).toBe(4);
  });
});

describe('suspend and close', () => {
  it('suspend deletes the pod, waits until it is gone and keeps the claim', async () => {
    h.kube.defaultScript = { ...h.kube.defaultScript, terminationMs: 7000 };
    const provider = h.provider();
    const handle = await provider.acquire(ws(W));
    const before = h.clock.now();
    await provider.suspend(ws(W));
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(7000);
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(handle.claimUid);
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      suspendedAt: h.clock.now(),
      token: handle.token,
    });
  });

  it('close deletes the pod, then the claim, and waits until both are gone', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    await provider.close(ws(W));
    const deletes = h.calls('DELETE', /./).map((r) => r.path.split('/').at(-2));
    expect(deletes).toEqual(['pods', 'persistentvolumeclaims']);
    expect(h.kube.pods.size + h.kube.claims.size).toBe(0);
    expect(h.record(W)).toMatchObject({ state: 'closed', token: null, intent: null });
    // A new step after a close starts again: a new claim and a new token.
    const again = await provider.acquire(ws(W));
    expect(again.resumed).toBe(false);
    expect(h.calls('POST', /persistentvolumeclaims$/)).toHaveLength(2);
  });

  it('a pod stuck terminating gets one grace-period-0 delete after the timeout', async () => {
    h.kube.defaultScript = { ...h.kube.defaultScript, stuck: 'graceful' };
    const provider = h.provider({ readyTimeoutSeconds: 60 });
    await provider.acquire(ws(W));
    const before = h.clock.now();
    await provider.suspend(ws(W));
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(60_000);
    const bodies = h
      .calls('DELETE', /pods\//)
      .map((r) => r.body as { gracePeriodSeconds?: number });
    expect(bodies.map((b) => b.gracePeriodSeconds)).toEqual([undefined, 0]);
    expect(h.record(W)?.state).toBe('suspended');
  });
});

describe("another owner's record (the instance owner changed while the store persisted)", () => {
  it.each(['acquire', 'suspend', 'close'] as const)(
    '%s refuses it before any mutation; the previous owner’s objects survive',
    async (method) => {
      const previous = await h.provider({}, 'instance-b').acquire(ws(W));
      const before = h.record(W)!;
      expect(before.owner).toBe('instance-b');
      h.kube.requests.length = 0;
      const provider = h.provider();
      await expect(provider[method](ws(W))).rejects.toMatchObject({
        kind: 'foreign',
        message: expect.stringContaining('belongs to another owner'),
      });
      expect(h.kube.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(h.kube.pods.get(podOf(W))?.object.metadata.uid).toBe(previous.podUid);
      expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(previous.claimUid);
      expect(h.record(W)).toEqual(before);
    },
  );

  it('the sweeps leave it alone too', async () => {
    const other = h.provider({}, 'instance-b');
    await other.acquire(ws(W));
    await other.acquire(ws(2));
    await other.suspend(ws(2));
    h.clock.t += 3 * 24 * 60 * 60 * 1000; // past the idle and park TTLs
    h.kube.requests.length = 0;
    const provider = h.provider({ maxParked: 0 });
    await provider.sweep();
    expect(h.kube.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(h.record(W)?.state).toBe('hot');
    expect(h.record(2)?.state).toBe('suspended');
  });
});

describe('limits, readiness and the protocol check', () => {
  it('SANDBOX_MAX counts running pods only: busy beyond it, suspended claims do not count', async () => {
    const provider = h.provider({ max: 2 });
    await provider.acquire(ws(1));
    await provider.acquire(ws(2));
    await expect(provider.acquire(ws(3))).rejects.toMatchObject({ kind: 'busy' });
    expect(h.record(3)).toBeNull();
    expect(h.kube.claims.has(claimOf(3))).toBe(false);
    await provider.suspend(ws(2));
    await provider.acquire(ws(3));
    // Its own hot pod doesn't count against itself.
    await provider.acquire(ws(3));
  });

  it('two concurrent first acquires compete for the last running slot: exactly one pod, the other busy', async () => {
    const provider = h.provider({ max: 1 });
    const results = await Promise.allSettled([provider.acquire(ws(1)), provider.acquire(ws(2))]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ kind: 'busy' });
    expect(h.calls('POST', /pods$/)).toHaveLength(1);
    expect(h.calls('POST', /persistentvolumeclaims$/)).toHaveLength(1);
    expect(h.kube.pods.size).toBe(1);
  });

  it('a pod list taken before another acquire created its pod is never combined with that acquire released (B1-R2-02)', async () => {
    const provider = h.provider({ max: 1 });
    const firstList = h.kube.hold({ method: 'GET', path: /pods$/, stage: 'response' });
    const secondList = h.kube.hold({ method: 'GET', path: /pods$/, stage: 'response' });
    const podCreate = h.kube.hold({ method: 'POST', path: /pods$/, stage: 'request' });
    const first = provider.acquire(ws(1));
    await firstList.arrived;
    firstList.release();
    const second = provider.acquire(ws(2));
    // The second acquire's list sees no pod: the first one's create waits.
    await secondList.arrived;
    podCreate.release();
    await first; // ends and gives up its reservation
    secondList.release(); // the empty list arrives only now
    await expect(second).rejects.toMatchObject({ kind: 'busy' });
    expect(h.calls('POST', /pods$/)).toHaveLength(1);
    expect(h.kube.pods.size).toBe(1);
    // A later list shows the pod by itself; once it is gone the slot is free.
    await provider.suspend(ws(1));
    await provider.acquire(ws(2));
    expect([...h.kube.pods.keys()]).toEqual([podOf(2)]);
  });

  it('admission lists pods one acquire at a time', async () => {
    const provider = h.provider({ max: 2 });
    const firstList = h.kube.hold({ method: 'GET', path: /pods$/, stage: 'response' });
    const first = provider.acquire(ws(1));
    const second = provider.acquire(ws(2));
    await firstList.arrived;
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(h.calls('GET', /pods$/)).toHaveLength(1);
    firstList.release();
    await Promise.all([first, second]);
    expect(h.calls('GET', /pods$/)).toHaveLength(2);
  });

  it('a running slot is released when its acquire fails', async () => {
    const provider = h.provider({ max: 1 });
    h.kube.inject({ method: 'POST', path: /persistentvolumeclaims$/, status: 403 });
    await expect(provider.acquire(ws(1))).rejects.toMatchObject({ kind: 'claimRefused' });
    await provider.acquire(ws(2));
    expect(h.kube.pods.has(podOf(2))).toBe(true);
  });

  it('a readiness timeout (SANDBOX_READY_TIMEOUT_SECONDS) deletes the pod and keeps the claim', async () => {
    h.daemon.defaults = { healthStatus: 503 };
    const provider = h.provider({ readyTimeoutSeconds: 40 });
    const before = h.clock.now();
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'podLost' });
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(40_000);
    expect(h.clock.now() - before).toBeLessThan(60_000);
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
    expect(h.record(W)).toMatchObject({ state: 'suspended', intent: null });
  });

  it('a protocol mismatch deletes the pod and names both values', async () => {
    h.daemon.defaults = { protocol: 2 };
    const provider = h.provider();
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({
      kind: 'protocolMismatch',
      message: "sandbox protocol 2 does not match the agent's protocol 1",
    });
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({ state: 'suspended' });
  });

  it('a cancelled acquire deletes its pod, keeps the claim and leaves no intent', async () => {
    const controller = new AbortController();
    h.kube.after(2000, () => controller.abort());
    await expect(h.provider().acquire(ws(W), controller.signal)).rejects.toThrow('cancelled');
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
    expect(h.record(W)).toMatchObject({ state: 'suspended', intent: null });
  });

  it('a revision mismatch is only logged', async () => {
    h.daemon.defaults = { revision: 'rev-b' };
    const handle = await h.provider().acquire(ws(W));
    expect(handle.health.revision).toBe('rev-b');
    expect(h.logs.some((l) => l.startsWith('warn') && l.includes('rev-b'))).toBe(true);
  });

  it('the readiness check asks for pods, claims (incl. patch) and events', async () => {
    const provider = h.provider();
    expect(await provider.deniedAccess()).toEqual([]);
    h.kube.denied.add('patch persistentvolumeclaims');
    h.kube.denied.add('list events');
    expect(await provider.deniedAccess()).toEqual([
      { verb: 'patch', resource: 'persistentvolumeclaims' },
      { verb: 'list', resource: 'events' },
    ]);
  });

  it('describe reports the own pod (with its node) and claim for sandbox-check', async () => {
    const provider = h.provider();
    expect(await provider.describe(ws(W))).toEqual({ pod: null, claim: null });
    const handle = await provider.acquire(ws(W));
    expect(await provider.describe(ws(W))).toEqual({
      pod: { name: podOf(W), uid: handle.podUid, phase: 'Running', nodeName: 'node-a' },
      claim: { name: claimOf(W), uid: handle.claimUid, bound: true, terminating: false },
    });
    await provider.suspend(ws(W));
    expect((await provider.describe(ws(W))).pod).toBeNull();
  });
});

describe('the last-used claim annotation (decision 96)', () => {
  const annotation = 'support-agent/last-used';
  const mutations = () =>
    h.kube.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path.split('/').at(-1)}`);

  it('is set by every acquire before the pod create and by every suspend after the pod is gone', async () => {
    const provider = h.provider();
    const start = h.clock.now();
    await provider.acquire(ws(W));
    const create = h.calls('POST', /persistentvolumeclaims$/)[0]!.body as {
      metadata: { annotations: Record<string, string> };
    };
    expect(create.metadata.annotations[annotation]).toBe(new Date(start).toISOString());
    expect(mutations()).toEqual(['POST persistentvolumeclaims', 'POST pods']);
    h.clock.t += 60_000;
    h.kube.requests.length = 0;
    await provider.suspend(ws(W));
    expect(mutations()).toEqual([`DELETE ${podOf(W)}`, `PATCH ${claimOf(W)}`]);
    const afterSuspend = h.kube.claims.get(claimOf(W))!.object.metadata.annotations[annotation];
    expect(afterSuspend).toBe(new Date(h.clock.now()).toISOString());
    h.kube.requests.length = 0;
    await provider.acquire(ws(W));
    expect(mutations()).toEqual([`PATCH ${claimOf(W)}`, 'POST pods']);
  });

  it('is set for a kept claim after a failed acquire', async () => {
    h.kube.defaultScript = { scheduleAt: 1000, startAt: null, waitingReason: 'ImagePullBackOff' };
    const provider = h.provider({ readyTimeoutSeconds: 30 });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'startFailure' });
    expect(mutations()).toEqual([
      'POST persistentvolumeclaims',
      'POST pods',
      `DELETE ${podOf(W)}`,
      `PATCH ${claimOf(W)}`,
    ]);
  });

  it('a failed update after a suspend is only logged', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    h.kube.inject({ method: 'PATCH', path: /persistentvolumeclaims/, status: 500 });
    await provider.suspend(ws(W));
    expect(h.record(W)?.state).toBe('suspended');
    expect(h.logs.some((l) => l.includes('last-used update failed'))).toBe(true);
  });
});
