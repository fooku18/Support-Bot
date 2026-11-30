/**
 * The reconcile table of handover section 8b against the simulated API, one
 * test per row (a restart is a fresh provider over the same store and
 * cluster), plus the identity rules, terminating objects and restart
 * re-adoption.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newRecord } from '../../../src/infrastructure/sandbox/records.js';
import { claimOf, harness, OWNER, podOf, ws, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const W = 1;
const blank = (n = W) => newRecord(ws(n), OWNER, { podName: podOf(n), claimName: claimOf(n) });

describe('reconcile table rows', () => {
  it('row 1 (intent closing): a restart between the pod and the claim delete of a close finishes the close', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    h.kube.inject({ method: 'DELETE', path: /persistentvolumeclaims\//, status: 500 });
    await expect(provider.close(ws(W))).rejects.toThrow();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
    expect(h.record(W)).toMatchObject({ intent: 'closing' });
    await h.provider().reconcile();
    expect(h.kube.claims.has(claimOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({
      state: 'closed',
      intent: null,
      token: null,
      podUid: null,
      claimUid: null,
    });
  });

  it('row 2 (intent suspending): a restart mid-suspend finishes the suspend and keeps the claim', async () => {
    const provider = h.provider();
    const handle = await provider.acquire(ws(W));
    h.kube.inject({ method: 'DELETE', path: /pods\//, status: 500 });
    await expect(provider.suspend(ws(W))).rejects.toThrow();
    expect(h.record(W)).toMatchObject({ state: 'hot', intent: 'suspending' });
    await h.provider().reconcile();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(handle.claimUid);
    expect(h.record(W)).toMatchObject({ state: 'suspended', intent: null, token: handle.token });
  });

  it('row 3 (none/closed + acquiring, no claim): a restart before the claim create leaves the state as it was', async () => {
    h.write({
      ...blank(),
      state: 'closed',
      intent: 'acquiring',
      intentAt: h.clock.now(),
      token: 't',
    });
    // A surviving pod (its claim never came) is deleted.
    h.seedPod(W, { scheduleAt: null });
    await h.provider().reconcile();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({ state: 'closed', intent: null, claimUid: null });
    expect(h.calls('POST', /persistentvolumeclaims$/)).toHaveLength(0);
  });

  it('row 4 (hot/suspended, claim absent): the surviving pod is deleted and the record closed; the next acquire says what was lost', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    h.kube.deleteClaimOutside(claimOf(W));
    await h.provider().reconcile();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.has(claimOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({
      state: 'closed',
      loss: { cause: 'claimLost', dataLost: true },
    });
    const next = await h.provider().acquire(ws(W));
    expect(next.claimUid).not.toBe(first.claimUid);
    expect(next.loss).toEqual({ cause: 'claimLost', dataLost: true });
    expect(h.record(W)?.loss).toBeNull();
  });

  it('row 5 (acquiring, no live pod, claim present): a restart between the claim create and the pod create, also before the claim UID was saved', async () => {
    const claim = h.seedClaim(W);
    h.write({
      ...blank(),
      state: 'none',
      intent: 'acquiring',
      intentAt: h.clock.now(),
      token: 'tok',
    });
    await h.provider().reconcile();
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      intent: null,
      claimUid: claim.metadata.uid,
      suspendedAt: h.clock.now(),
    });
    // A pending acquire then resumes on that claim, with the saved token.
    const handle = await h.provider().acquire(ws(W));
    expect(handle).toMatchObject({ resumed: true, claimUid: claim.metadata.uid, token: 'tok' });
    expect(h.calls('POST', /persistentvolumeclaims$/)).toHaveLength(0);
  });

  it('row 5 with a Failed or Unknown pod: deleted and waited for, then suspended', async () => {
    for (const [n, script] of [
      [2, { failAt: 4000, terminationMessage: 'oom' }],
      [3, { unknownAt: 4000 }],
    ] as const) {
      const claim = h.seedClaim(n);
      h.seedPod(n, script);
      h.clock.t += 10_000;
      h.write({
        ...blank(n),
        state: 'suspended',
        claimUid: claim.metadata.uid,
        intent: 'acquiring',
        intentAt: h.clock.now(),
        token: 'seeded-token',
      });
    }
    h.kube.refresh();
    expect(h.kube.pods.get(podOf(2))?.object.status.phase).toBe('Failed');
    expect(h.kube.pods.get(podOf(3))?.object.status.phase).toBe('Unknown');
    await h.provider().reconcile();
    for (const n of [2, 3]) {
      expect(h.kube.pods.has(podOf(n))).toBe(false);
      expect(h.record(n)).toMatchObject({ state: 'suspended', intent: null });
    }
  });

  it('row 6 (hot, live own pod): adopted on start, never reaped, and adopted by the next acquire', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    await h.provider().reconcile();
    expect(h.record(W)).toMatchObject({ state: 'hot', podUid: first.podUid });
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    const again = await h.provider().acquire(ws(W));
    expect(again).toMatchObject({ adopted: true, podUid: first.podUid, token: first.token });
    expect(h.calls('POST', /pods$/)).toHaveLength(1);
    expect(h.record(W)?.lastStepAt).toBe(h.clock.now());
  });

  it('row 6 with intent acquiring and a Pending pod is the row hot (adopted, not deleted)', async () => {
    const claim = h.seedClaim(W);
    const pod = h.seedPod(W, { scheduleAt: 1000, startAt: 3000, readyAt: 5000 }, 'tok');
    h.write({
      ...blank(),
      state: 'none',
      intent: 'acquiring',
      intentAt: h.clock.now(),
      lastStepAt: h.clock.now(),
      token: 'tok',
    });
    await h.provider().reconcile();
    expect(h.record(W)).toMatchObject({
      state: 'hot',
      intent: null,
      podUid: pod.metadata.uid,
      claimUid: claim.metadata.uid,
    });
  });

  it('row 6 on start: a hot pod past its idle TTL is suspended', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    h.clock.t += 1801_000;
    await h.provider().reconcile();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
    expect(h.record(W)).toMatchObject({ state: 'suspended', intent: null });
  });

  it('row 6 token check: a pod that refuses the recorded token is deleted and the acquire resumes', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    h.write({ ...h.record(W)!, token: 'another-token' });
    const handle = await h.provider().acquire(ws(W));
    expect(handle.podUid).not.toBe(first.podUid);
    expect(handle).toMatchObject({ resumed: true, adopted: false, claimUid: first.claimUid });
    expect(h.kube.podToken(handle.podUid!)).toBe('another-token');
  });

  it('row 7 (hot/suspended + Failed pod): the pod is deleted after its termination message was read; suspended', async () => {
    h.kube.podScripts.push({ failAt: 100_000, terminationMessage: 'OOMKilled' });
    const provider = h.provider();
    await provider.acquire(ws(W));
    h.clock.t += 120_000;
    await h.provider().reconcile();
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({ state: 'suspended', dockerResetFailures: 0 });
  });

  it('row 8 (hot, no pod): marked suspended, claim kept', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    h.kube.pods.delete(podOf(W));
    await h.provider().reconcile();
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      podUid: null,
      claimUid: first.claimUid,
    });
  });

  it('row 9 (no record, or none/closed): own-owner objects are reaped; other owners and leased objects are not', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W)); // leased, hot: kept
    await provider.acquire(ws(5));
    await provider.suspend(ws(5)); // leased, suspended: its claim is kept
    h.kube.requests.length = 0;
    h.seedClaim(2); // own, no record
    h.seedPod(2);
    h.write({ ...blank(3), state: 'closed' });
    h.seedClaim(3); // own, record closed
    h.seedClaim(4, 'instance-b'); // another owner
    h.seedPod(4, undefined, 'x', 'instance-b');
    await h.provider().reconcile();
    h.clock.t += 10_000;
    h.kube.refresh();
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
    expect(h.kube.claims.has(claimOf(5))).toBe(true);
    expect(h.record(5)?.state).toBe('suspended');
    expect(h.kube.pods.has(podOf(W))).toBe(true);
    expect(h.kube.pods.has(podOf(2))).toBe(false);
    expect(h.kube.claims.has(claimOf(2))).toBe(false);
    expect(h.kube.claims.has(claimOf(3))).toBe(false);
    expect(h.kube.claims.has(claimOf(4))).toBe(true);
    expect(h.kube.pods.has(podOf(4))).toBe(true);
    expect(h.calls('GET', /pods$/).length).toBeGreaterThan(0);
  });
});

describe('an unreadable record store never leads to a reap', () => {
  it.each(['EACCES', 'EIO'])(
    'a failed record listing (%s) with own pods and claims deletes nothing',
    async (code) => {
      const provider = h.provider();
      await provider.acquire(ws(W)); // hot
      await provider.acquire(ws(2));
      await provider.suspend(ws(2)); // suspended
      h.seedClaim(3); // own, no record: an orphan only if the inventory is complete
      h.seedPod(3);
      h.kube.requests.length = 0;
      const workspaces = path.join(h.store.root, 'workspaces');
      const readdir = fs.readdirSync;
      const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (String(target) === workspaces)
          throw Object.assign(new Error(`${code}: synthetic, scandir`), { code });
        return (readdir as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readdirSync);
      try {
        await expect(h.provider().reconcile()).rejects.toThrow(code);
      } finally {
        spy.mockRestore();
      }
      expect(h.calls('DELETE', /./)).toHaveLength(0);
      expect(h.kube.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
      expect(h.kube.pods.has(podOf(W))).toBe(true);
      expect(h.kube.pods.has(podOf(3))).toBe(true);
      expect([W, 2, 3].every((n) => h.kube.claims.has(claimOf(n)))).toBe(true);
      expect(h.logs.some((l) => l.startsWith('error') && l.includes('reconcile skipped'))).toBe(
        true,
      );
    },
  );

  const marker = () => path.join(h.store.root, 'workspaces', '.inventory');

  it.each([
    [
      'without a workspaces directory',
      () => fs.rmSync(path.join(h.store.root, 'workspaces'), { recursive: true }),
    ],
    ['with an empty workspaces directory', () => fs.rmSync(marker())],
  ])(
    'an existing store root %s, with own objects in the cluster, deletes nothing (B1-R2-01)',
    async (_case, unmount) => {
      // A store whose volume isn't mounted: the mountpoint is there, the records are not.
      const provider = h.provider();
      await provider.acquire(ws(W)); // hot
      await provider.acquire(ws(2));
      await provider.suspend(ws(2)); // suspended
      for (const n of [W, 2])
        fs.rmSync(path.join(h.store.root, 'workspaces', ws(n)), { recursive: true });
      unmount();
      h.kube.requests.length = 0;
      await h.provider().reconcile();
      expect(h.calls('DELETE', /./)).toHaveLength(0);
      expect(h.kube.pods.has(podOf(W))).toBe(true);
      expect([W, 2].every((n) => h.kube.claims.has(claimOf(n)))).toBe(true);
      expect(fs.existsSync(marker())).toBe(false);
      expect(
        h.logs.some(
          (l) =>
            l.startsWith('error') &&
            l.includes('reap stopped') &&
            l.includes('1 pods and 2 claims'),
        ),
      ).toBe(true);
      // An acquire of such a workspace does not reap its objects either.
      await expect(h.provider().acquire(ws(2))).rejects.toMatchObject({
        kind: 'unavailable',
        message: expect.stringContaining('inventory marker'),
      });
      expect(h.calls('DELETE', /./)).toHaveLength(0);
      expect(h.kube.claims.has(claimOf(2))).toBe(true);
    },
  );

  it('a new store on a cluster without own objects gets the marker; then orphans are reaped', async () => {
    fs.rmSync(path.join(h.store.root, 'workspaces'), { recursive: true });
    h.seedClaim(4, 'instance-b'); // another owner's objects don't count
    await h.provider().reconcile();
    expect(fs.existsSync(marker())).toBe(true);
    expect(h.logs.some((l) => l.includes('record inventory started'))).toBe(true);
    h.seedClaim(3);
    h.seedPod(3);
    await h.provider().reconcile();
    h.clock.t += 10_000;
    h.kube.refresh();
    expect(h.kube.pods.has(podOf(3))).toBe(false);
    expect(h.kube.claims.has(claimOf(3))).toBe(false);
    expect(h.kube.claims.has(claimOf(4))).toBe(true);
  });

  it('a marked, genuinely empty inventory reaps its own orphans', async () => {
    h.seedClaim(3);
    h.seedPod(3);
    expect(h.store.list()).toEqual({ records: [], unreadable: [], complete: true });
    await h.provider().reconcile();
    expect(h.calls('DELETE', /./).map((r) => r.path.split('/').at(-1))).toEqual([
      podOf(3),
      claimOf(3),
    ]);
  });

  it('a sandbox started while the start pass runs is not taken for an orphan', async () => {
    // Its record is written after the pass listed the records and before it
    // listed the objects, which then show the new claim.
    h.kube.beforeRequest = (method, target) => {
      if (method !== 'GET' || !target.endsWith('/persistentvolumeclaims') || h.record(4)) return;
      h.write({ ...blank(4), state: 'hot', token: 'seeded-token', lastStepAt: h.clock.now() });
      h.seedClaim(4);
    };
    await h.provider().reconcile();
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.kube.claims.has(claimOf(4))).toBe(true);
  });

  it('each record is read again under its lock: a record that changed since the listing is not reaped', async () => {
    for (const n of [W, 2]) h.write({ ...blank(n), state: 'closed' });
    // Whichever workspace the pass looks at first, the other one is started
    // meanwhile (record hot, then claim and pod), as an acquire would.
    h.kube.beforeRequest = (method, target) => {
      const first = [W, 2].find((n) => target.endsWith(`/pods/${podOf(n)}`));
      if (method !== 'GET' || first === undefined || h.kube.claims.size > 0) return;
      const other = first === W ? 2 : W;
      h.write({ ...blank(other), state: 'hot', token: 'seeded-token', lastStepAt: h.clock.now() });
      h.seedClaim(other);
      h.seedPod(other);
    };
    await h.provider().reconcile();
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.kube.claims.size).toBe(1);
    expect(h.kube.pods.size).toBe(1);
  });

  it('a workspace whose record is unreadable is never reaped', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    fs.writeFileSync(path.join(h.store.root, 'workspaces', ws(W), 'sandbox.json'), '{broken');
    await h.provider().reconcile();
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.kube.pods.has(podOf(W))).toBe(true);
    expect(h.kube.claims.has(claimOf(W))).toBe(true);
  });
});

describe('identity, preconditions and terminating objects', () => {
  it('a foreign claim with no pod is refused, never mounted and never deleted', async () => {
    const foreign = h.seedClaim(W, 'instance-b');
    await expect(h.provider().acquire(ws(W))).rejects.toMatchObject({
      kind: 'foreign',
      message: expect.stringContaining(claimOf(W)),
    });
    expect(h.calls('POST', /pods$/)).toHaveLength(0);
    expect(h.calls('DELETE', /./)).toHaveLength(0);
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(foreign.metadata.uid);
    expect(h.record(W)).toMatchObject({ intent: null, claimUid: null });
  });

  it('a 409 on a Failed pod deletes and recreates it', async () => {
    const claim = h.seedClaim(W);
    h.write({ ...blank(), state: 'suspended', claimUid: claim.metadata.uid, token: 'tok' });
    // The Failed pod appears between the reconcile and the create.
    h.kube.beforeRequest = (method, path) => {
      if (method === 'POST' && path.endsWith('/pods') && !h.kube.pods.has(podOf(W))) {
        h.seedPod(W, { failAt: 4000, terminationMessage: 'Error' }, 'tok');
        h.clock.t += 5000;
        h.kube.refresh();
        h.kube.beforeRequest = undefined;
      }
    };
    const handle = await h.provider().acquire(ws(W));
    expect(h.calls('POST', /pods$/)).toHaveLength(2);
    expect(h.calls('DELETE', /pods\//)).toHaveLength(1);
    expect(handle.resumed).toBe(true);
  });

  it('a stale delete after a recreate is refused by its UID precondition (the replacement survives)', async () => {
    const provider = h.provider();
    await provider.acquire(ws(W));
    let replacement = '';
    h.kube.beforeRequest = (method, path) => {
      if (method === 'DELETE' && path.endsWith(podOf(W)) && replacement === '') {
        h.kube.pods.delete(podOf(W));
        replacement = h.seedPod(W).metadata.uid;
      }
    };
    await provider.suspend(ws(W));
    expect(h.kube.pods.get(podOf(W))?.object.metadata.uid).toBe(replacement);
    expect(h.calls('DELETE', /pods\//)[0]?.body).toMatchObject({
      preconditions: { uid: expect.not.stringMatching(replacement) },
    });
  });

  it('a retry against a terminating pod and a terminating claim waits for both, pod first', async () => {
    const provider = h.provider();
    const first = await provider.acquire(ws(W));
    await provider.suspend(ws(W));
    // The suspended claim is being deleted (e.g. a cleanup) while a pod still uses it.
    h.seedPod(W, { scheduleAt: null, terminationMs: 5000 });
    h.kube.deleteClaimOutside(claimOf(W));
    h.kube.claims.get(claimOf(W))!.deletionAt = h.clock.now();
    const handle = await provider.acquire(ws(W));
    // The provider deleted its own pod (the suspend's, then the one using the
    // claim) and never the claim: the claim went once its pod was gone.
    expect(h.calls('DELETE', /pods\//)).toHaveLength(2);
    expect(h.calls('DELETE', /persistentvolumeclaims\//)).toHaveLength(0);
    expect(handle.claimUid).not.toBe(first.claimUid);
    expect(handle.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  it('a terminating pod alone is waited for and then replaced', async () => {
    const claim = h.seedClaim(W);
    h.write({ ...blank(), state: 'suspended', claimUid: claim.metadata.uid, token: 'tok' });
    const old = h.seedPod(W, { terminationMs: 4000 }, 'tok');
    h.kube.pods.get(podOf(W))!.object.metadata.deletionTimestamp = new Date().toISOString();
    h.kube.pods.get(podOf(W))!.deletionAt = h.clock.now() + 4000;
    const handle = await h.provider().acquire(ws(W));
    expect(handle.podUid).not.toBe(old.metadata.uid);
    expect(handle.claimUid).toBe(claim.metadata.uid);
  });
});
