/**
 * The four loss cases of the sandbox lifecycle kept apart (`scheduleTimeout`,
 * `startFailure`, `podLost`, `claimLost`), their counters, the one recreate at
 * acquire time, the Docker reset failures, and the claims the deployment's
 * backstop deletes — against the simulated API with a fake clock.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newRecord } from '../../../src/infrastructure/sandbox/records.js';
import type { PodScript } from './fake-kube.js';
import { claimOf, harness, labels, OWNER, podOf, ws, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const W = 1;
const DAY = 24 * 60 * 60 * 1000;
const READY = 60; // seconds; the fake clock makes the waits instant
const RESET_FAILED = 'docker-reset-failed: rename of the data root failed';

const UNSCHEDULABLE: PodScript = {
  scheduleAt: null,
  events: [{ at: 500, reason: 'FailedScheduling', message: '0/3 nodes are available' }],
};
const UNMOUNTED: PodScript = {
  scheduleAt: 1000,
  startAt: null,
  events: [
    {
      at: 2000,
      reason: 'FailedMount',
      message: 'Unable to attach or mount volumes: unmounted volumes=[workspace]',
    },
  ],
};
const IMAGE_PULL: PodScript = {
  scheduleAt: 1000,
  startAt: null,
  waitingReason: 'ImagePullBackOff',
  events: [{ at: 2000, reason: 'Failed', message: 'Failed to pull image: not found' }],
};
const resetFailure = (): PodScript => ({ failAt: 4000, terminationMessage: RESET_FAILED });

/** A sandbox that ran once and is suspended now (its claim held data). */
async function suspended() {
  const provider = h.provider({ readyTimeoutSeconds: READY });
  const handle = await provider.acquire(ws(W));
  await provider.suspend(ws(W));
  h.kube.requests.length = 0;
  return { provider, handle };
}

const posts = (kind: 'pods' | 'persistentvolumeclaims') =>
  h.calls('POST', new RegExp(`/${kind}$`)).length;

describe('scheduleTimeout', () => {
  it('keeps the claim and counts; the second consecutive one closes and rebuilds in the same acquire', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push(UNSCHEDULABLE);
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({
      kind: 'scheduleTimeout',
      message: expect.stringContaining('FailedScheduling'),
    });
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      scheduleTimeouts: 1,
      claimUid: handle.claimUid,
    });
    expect(h.kube.pods.has(podOf(W))).toBe(false);
    h.kube.podScripts.push(UNSCHEDULABLE);
    const rebuilt = await provider.acquire(ws(W));
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'scheduleTimeout', dataLost: true });
    expect(posts('persistentvolumeclaims')).toBe(1);
    expect(h.record(W)).toMatchObject({ state: 'hot', scheduleTimeouts: 0 });
  });

  it('a second assigned-but-unmounted timeout closes', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push(UNMOUNTED, UNMOUNTED);
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'scheduleTimeout' });
    const rebuilt = await provider.acquire(ws(W));
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(h.calls('DELETE', /persistentvolumeclaims\//)).toHaveLength(1);
  });

  it('a pod with both FailedMount and an image-pull failure counts as scheduleTimeout', async () => {
    const { provider } = await suspended();
    h.kube.podScripts.push({
      ...IMAGE_PULL,
      events: [...IMAGE_PULL.events!, ...UNMOUNTED.events!],
    });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'scheduleTimeout' });
    expect(h.record(W)?.scheduleTimeouts).toBe(1);
  });

  it('a Ready pod resets the counter', async () => {
    const { provider } = await suspended();
    h.kube.podScripts.push(UNSCHEDULABLE);
    await expect(provider.acquire(ws(W))).rejects.toThrow();
    await provider.acquire(ws(W));
    expect(h.record(W)?.scheduleTimeouts).toBe(0);
  });

  it('events are read per pod UID: a previous pod’s events under the same name are ignored', async () => {
    const { provider } = await suspended();
    h.kube.events.push({
      involvedObject: { kind: 'Pod', name: podOf(W), uid: 'an-earlier-pod' },
      reason: 'FailedMount',
      message: 'unmounted volumes=[workspace]',
      type: 'Warning',
    });
    h.kube.podScripts.push(IMAGE_PULL);
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'startFailure' });
    expect(h.record(W)?.scheduleTimeouts).toBe(0);
  });
});

describe('startFailure', () => {
  it('two image-pull timeouts on the same bound claim keep it (no close, counter unchanged)', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push(IMAGE_PULL, IMAGE_PULL);
    for (let i = 0; i < 2; i++)
      await expect(provider.acquire(ws(W))).rejects.toMatchObject({
        kind: 'startFailure',
        message: expect.stringContaining('ImagePullBackOff'),
      });
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      scheduleTimeouts: 0,
      claimUid: handle.claimUid,
    });
    expect(h.calls('DELETE', /persistentvolumeclaims\//)).toHaveLength(0);
  });

  it('an assigned pod with an earlier FailedScheduling and a current image-pull error is a startFailure: two attempts keep the claim', async () => {
    const { provider, handle } = await suspended();
    const scaledUp: PodScript = {
      ...IMAGE_PULL,
      scheduleAt: 20_000, // after a scale-up
      events: [
        { at: 500, reason: 'FailedScheduling', message: '0/3 nodes are available' },
        { at: 21_000, reason: 'Failed', message: 'Failed to pull image: not found' },
      ],
    };
    h.kube.podScripts.push(scaledUp, scaledUp);
    for (let i = 0; i < 2; i++)
      await expect(provider.acquire(ws(W))).rejects.toMatchObject({
        kind: 'startFailure',
        message: expect.stringContaining('ImagePullBackOff'),
      });
    expect(posts('pods')).toBe(2);
    expect(h.calls('DELETE', /persistentvolumeclaims\//)).toHaveLength(0);
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(handle.claimUid);
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      scheduleTimeouts: 0,
      claimUid: handle.claimUid,
    });
  });

  it('a first acquire whose claim binds and whose image pull then fails leaves the record suspended; the next acquire reuses the claim UID', async () => {
    h.kube.podScripts.push(IMAGE_PULL);
    const provider = h.provider({ readyTimeoutSeconds: READY });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'startFailure' });
    const record = h.record(W)!;
    expect(record).toMatchObject({ state: 'suspended', intent: null });
    expect(record.claimUid).toBe(h.kube.claims.get(claimOf(W))?.object.metadata.uid);
    const handle = await provider.acquire(ws(W));
    expect(handle).toMatchObject({ claimUid: record.claimUid, resumed: true, token: record.token });
  });

  it('a claim create refused with Forbidden or exceeded quota is reported without retry or close; state and UIDs unchanged, intent cleared', async () => {
    for (const message of ['forbidden: cannot create', 'exceeded quota: sandbox-storage']) {
      h.kube.requests.length = 0;
      const before = {
        ...newRecord(ws(W), OWNER, { podName: podOf(W), claimName: claimOf(W) }),
        state: 'closed' as const,
        token: null,
      };
      h.write(before);
      h.kube.inject({
        method: 'POST',
        path: /persistentvolumeclaims$/,
        status: 403,
        reason: 'Forbidden',
        message,
      });
      await expect(h.provider().acquire(ws(W))).rejects.toMatchObject({
        kind: 'claimRefused',
        message: expect.stringContaining(message),
      });
      expect(posts('persistentvolumeclaims')).toBe(1);
      expect(h.calls('DELETE', /./)).toHaveLength(0);
      expect(h.record(W)).toMatchObject({
        state: 'closed',
        intent: null,
        claimUid: null,
        podUid: null,
      });
    }
  });
});

describe('podLost and the one recreate at acquire time', () => {
  it('a mounted pod whose daemon fails keeps the claim and the schedule counter', async () => {
    const { provider, handle } = await suspended();
    h.write({ ...h.record(W)!, scheduleTimeouts: 1 });
    h.daemon.defaults = { healthStatus: 500 };
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'podLost' });
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      scheduleTimeouts: 1,
      claimUid: handle.claimUid,
    });
  });

  it('a pod that ran and then failed is terminal: no recreate, the next step resumes on the same claim', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push({ failAt: 4000, statusReason: 'Evicted', terminationMessage: '' });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'podLost' });
    expect(posts('pods')).toBe(1);
    const next = await provider.acquire(ws(W));
    expect(next).toMatchObject({ claimUid: handle.claimUid, resumed: true });
  });

  it('a pod deleted or turned Unknown during the wait is podLost', async () => {
    const { provider } = await suspended();
    h.kube.after(2000, () => h.kube.pods.delete(podOf(W)));
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({
      kind: 'podLost',
      message: expect.stringContaining('deleted'),
    });
    h.kube.podScripts.push({ scheduleAt: 1000, startAt: null, unknownAt: 2000 });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'podLost' });
    expect(h.record(W)?.state).toBe('suspended');
  });

  it('one transient pod creation failure is recreated once', async () => {
    const { provider } = await suspended();
    h.kube.inject({ method: 'POST', path: /pods$/, status: 503 });
    await provider.acquire(ws(W));
    expect(posts('pods')).toBe(2);
  });

  it('one scheduling refusal before the start (e.g. fresh-node admission) is recreated once', async () => {
    const { provider } = await suspended();
    h.kube.podScripts.push({ failBeforeStart: { at: 1500, reason: 'OutOfcpu' } });
    const handle = await provider.acquire(ws(W));
    expect(posts('pods')).toBe(2);
    expect(handle.resumed).toBe(true);
  });

  it('a second transient failure is not recreated again; the claim is kept', async () => {
    const { provider, handle } = await suspended();
    const refused = { failBeforeStart: { at: 1500, reason: 'OutOfcpu' } };
    h.kube.podScripts.push(refused, refused);
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'startFailure' });
    expect(posts('pods')).toBe(2);
    expect(h.record(W)).toMatchObject({ state: 'suspended', claimUid: handle.claimUid });
  });
});

describe('docker-reset-failed', () => {
  it('increments once per pod UID: the Failed pod seen by the step and again by reconcile after a restart counts once (first failure)', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push(resetFailure());
    h.kube.inject({ method: 'DELETE', path: /pods\//, status: 500 });
    await expect(provider.acquire(ws(W))).rejects.toThrow();
    expect(h.record(W)).toMatchObject({ dockerResetFailures: 1, intent: 'acquiring' });
    await h.provider({ readyTimeoutSeconds: READY }).reconcile();
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      intent: null,
      dockerResetFailures: 1,
      claimUid: handle.claimUid,
    });
    expect(h.kube.pods.has(podOf(W))).toBe(false);
  });

  it('the second distinct one persists intent closing in the same record update; a restart then closes once (second failure)', async () => {
    const { provider } = await suspended();
    h.write({ ...h.record(W)!, dockerResetFailures: 1, lastCountedPodUid: 'an-earlier-pod' });
    h.kube.podScripts.push(resetFailure());
    h.kube.inject({ method: 'DELETE', path: /pods\//, status: 500 });
    await expect(provider.acquire(ws(W))).rejects.toThrow();
    expect(h.record(W)).toMatchObject({
      dockerResetFailures: 2,
      intent: 'closing',
      loss: { cause: 'dockerResetFailed', dataLost: true },
    });
    await h.provider({ readyTimeoutSeconds: READY }).reconcile();
    expect(h.record(W)).toMatchObject({
      state: 'closed',
      dockerResetFailures: 0,
      lastCountedPodUid: null,
      loss: { cause: 'dockerResetFailed', dataLost: true },
    });
    expect(h.kube.claims.has(claimOf(W))).toBe(false);
  });

  it('an acquire after a second consecutive reset failure closes, creates one new claim and one pod, and is Ready with the counters at 0', async () => {
    const { provider, handle } = await suspended();
    h.kube.podScripts.push(resetFailure());
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({
      kind: 'podLost',
      message: expect.stringContaining('docker-reset-failed'),
    });
    expect(h.record(W)).toMatchObject({ dockerResetFailures: 1, state: 'suspended' });
    h.kube.requests.length = 0;
    h.kube.podScripts.push(resetFailure());
    const rebuilt = await provider.acquire(ws(W));
    expect(posts('persistentvolumeclaims')).toBe(1);
    expect(posts('pods')).toBe(2); // the failing one, then one on the new claim
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'dockerResetFailed', dataLost: true });
    expect(h.record(W)).toMatchObject({
      state: 'hot',
      dockerResetFailures: 0,
      scheduleTimeouts: 0,
      loss: null,
    });
  });

  it('an acquire that finds dockerResetFailures >= 2 closes before it creates a pod', async () => {
    const { provider } = await suspended();
    h.write({ ...h.record(W)!, dockerResetFailures: 2 });
    await provider.acquire(ws(W));
    const mutations = h.kube.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path.split('/').at(-1)}`);
    expect(mutations).toEqual([`DELETE ${claimOf(W)}`, 'POST persistentvolumeclaims', 'POST pods']);
  });

  it('a Ready pod resets it', async () => {
    const { provider } = await suspended();
    h.kube.podScripts.push(resetFailure());
    await expect(provider.acquire(ws(W))).rejects.toThrow();
    expect(h.record(W)?.dockerResetFailures).toBe(1);
    await provider.acquire(ws(W));
    expect(h.record(W)?.dockerResetFailures).toBe(0);
  });

  it('a resume and a re-adoption whose report has dockerReset deleteFailed run, name the bytes and count nothing', async () => {
    const { provider } = await suspended();
    h.daemon.defaults = {
      report: { dockerReset: { phase: 'deleteFailed', asideBytes: 2_400_000_000 } },
    };
    const resumed = await provider.acquire(ws(W));
    expect(resumed.workspace.dockerReset).toEqual({
      phase: 'deleteFailed',
      asideBytes: 2_400_000_000,
    });
    expect(h.record(W)?.dockerResetFailures).toBe(0);
    const adopted = await h.provider({ readyTimeoutSeconds: READY }).acquire(ws(W));
    expect(adopted).toMatchObject({ adopted: true, podUid: resumed.podUid });
    expect(adopted.workspace.dockerReset?.asideBytes).toBe(2_400_000_000);
    expect(h.record(W)?.dockerResetFailures).toBe(0);
  });
});

describe('claimLost', () => {
  it('a new claim that stays Pending while its pod never schedules is closed; nothing is reported lost', async () => {
    h.kube.claimBinding = 'never';
    const provider = h.provider({ readyTimeoutSeconds: READY });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'claimLost' });
    expect(h.kube.claims.has(claimOf(W))).toBe(false);
    expect(h.record(W)).toMatchObject({
      state: 'closed',
      loss: { cause: 'claimLost', dataLost: false },
    });
  });

  it('backstop race, acquire first: the backstop’s conditional delete loses against the annotation update', async () => {
    const { provider, handle } = await suspended();
    const listed = h.kube.claims.get(claimOf(W))!.object.metadata;
    const seen = { uid: listed.uid, resourceVersion: listed.resourceVersion };
    let verdict = '';
    h.kube.beforeRequest = (method, path) => {
      if (method === 'POST' && path.endsWith('/pods'))
        verdict = h.kube.backstopDelete(claimOf(W), seen);
    };
    const resumed = await provider.acquire(ws(W));
    expect(verdict).toBe('conflict');
    expect(resumed.claimUid).toBe(handle.claimUid);
  });

  /** The backstop deletes the claim after the acquire looked, right before its patch. */
  function backstopBeforePatch(terminationMs: number) {
    const listed = h.kube.claims.get(claimOf(W))!.object.metadata;
    const seen = { uid: listed.uid, resourceVersion: listed.resourceVersion };
    h.kube.claims.get(claimOf(W))!.terminationMs = terminationMs;
    h.kube.beforeRequest = (method) => {
      if (method !== 'PATCH') return;
      h.kube.beforeRequest = undefined;
      expect(h.kube.backstopDelete(claimOf(W), seen)).toBe('deleted');
      h.kube.refresh();
    };
  }

  it('backstop race, delete first (404): claimLost without a pod on that claim, then a rebuild', async () => {
    const { provider, handle } = await suspended();
    backstopBeforePatch(0);
    const rebuilt = await provider.acquire(ws(W));
    const mutations = h.kube.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path.split('/').at(-1)}`);
    expect(mutations).toEqual([`PATCH ${claimOf(W)}`, 'POST persistentvolumeclaims', 'POST pods']);
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  it('backstop race, delete first (200 with deletionTimestamp): waits until it is gone, no pod on it, then a rebuild', async () => {
    const { provider, handle } = await suspended();
    backstopBeforePatch(8000);
    const before = h.clock.now();
    const rebuilt = await provider.acquire(ws(W));
    const mutations = h.kube.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path.split('/').at(-1)}`);
    expect(mutations).toEqual([`PATCH ${claimOf(W)}`, 'POST persistentvolumeclaims', 'POST pods']);
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(8000);
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  it('a claim deleted before the acquire looked is the reconcile row (closed, then rebuilt)', async () => {
    const { provider, handle } = await suspended();
    h.kube.deleteClaimOutside(claimOf(W));
    h.clock.t += 5000;
    h.kube.refresh();
    const rebuilt = await provider.acquire(ws(W));
    expect(h.calls('PATCH', /./)).toHaveLength(0);
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  it('a claim that turns terminating during the Ready wait has its own pod deleted first, then the claim is waited for', async () => {
    const { provider, handle } = await suspended();
    h.kube.after(2000, () => h.kube.deleteClaimOutside(claimOf(W)));
    const rebuilt = await provider.acquire(ws(W));
    const mutations = h.kube.requests
      .filter((r) => r.method !== 'GET')
      .map((r) => `${r.method} ${r.path.split('/').at(-1)}`);
    expect(mutations).toEqual([
      `PATCH ${claimOf(W)}`,
      'POST pods',
      `DELETE ${podOf(W)}`,
      'POST persistentvolumeclaims',
      'POST pods',
    ]);
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  /** Another claim takes the name right before the next claim PATCH. */
  function replaceBeforePatch(owner: string) {
    const replacement: { uid?: string; annotations?: Record<string, string> } = {};
    h.kube.beforeRequest = (method) => {
      if (method !== 'PATCH' || replacement.uid) return;
      h.kube.claims.delete(claimOf(W));
      const created = h.kube.addClaim(
        {
          metadata: {
            name: claimOf(W),
            labels: labels(W, owner),
            annotations: { 'support-agent/last-used': '2026-01-01T00:00:00.000Z' },
          },
          spec: { storageClassName: 'x' },
        },
        { binding: 'immediate' },
      );
      replacement.uid = created.metadata.uid;
      replacement.annotations = { ...created.metadata.annotations };
    };
    return replacement;
  }

  it('the acquire’s annotation update is conditional on the claim UID: a foreign replacement right before it stays untouched', async () => {
    const { provider, handle } = await suspended();
    const replacement = replaceBeforePatch('instance-b');
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({
      kind: 'foreign',
      message: expect.stringContaining(claimOf(W)),
    });
    const patch = h.calls('PATCH', /persistentvolumeclaims\//)[0]!.body as {
      metadata: { uid: string };
    };
    expect(patch.metadata.uid).toBe(handle.claimUid);
    const now = h.kube.claims.get(claimOf(W))!.object.metadata;
    expect(now.uid).toBe(replacement.uid);
    expect(now.annotations).toEqual(replacement.annotations);
    expect(posts('pods')).toBe(0);
    expect(h.calls('DELETE', /persistentvolumeclaims\//)).toHaveLength(0);
    // Its own claim is gone: claimLost, reported by the next acquire that succeeds.
    expect(h.record(W)).toMatchObject({
      state: 'closed',
      intent: null,
      loss: { cause: 'claimLost', dataLost: true },
    });
  });

  it('an own-owner replacement right before the acquire’s update is not patched; claimLost and a rebuild', async () => {
    const { provider, handle } = await suspended();
    const replacement = replaceBeforePatch(OWNER);
    let annotationsAtDelete: Record<string, string> | undefined;
    h.kube.beforeRequest = ((hook) => (method: string, path: string) => {
      if (method === 'DELETE' && path.endsWith(claimOf(W)) && !annotationsAtDelete)
        annotationsAtDelete = { ...h.kube.claims.get(claimOf(W))?.object.metadata.annotations };
      hook?.(method, path);
    })(h.kube.beforeRequest);
    const rebuilt = await provider.acquire(ws(W));
    expect(annotationsAtDelete).toEqual(replacement.annotations);
    expect(rebuilt.claimUid).not.toBe(handle.claimUid);
    expect(rebuilt.claimUid).not.toBe(replacement.uid);
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });

  it('the suspend’s annotation update is conditional on the claim UID: a replacement keeps its annotations', async () => {
    const provider = h.provider({ readyTimeoutSeconds: READY });
    const handle = await provider.acquire(ws(W));
    const replacement = replaceBeforePatch('instance-b');
    await provider.suspend(ws(W));
    const patch = h.calls('PATCH', /persistentvolumeclaims\//)[0]!.body as {
      metadata: { uid: string };
    };
    expect(patch.metadata.uid).toBe(handle.claimUid);
    expect(h.kube.claims.get(claimOf(W))!.object.metadata.annotations).toEqual(
      replacement.annotations,
    );
    expect(h.record(W)?.state).toBe('suspended');
    expect(h.logs.some((l) => l.includes('last-used update failed'))).toBe(true);
  });

  it('a 403 on the annotation update fails the acquire with the state unchanged', async () => {
    const { provider, handle } = await suspended();
    const before = h.record(W)!;
    h.kube.inject({
      method: 'PATCH',
      path: /persistentvolumeclaims/,
      status: 403,
      reason: 'Forbidden',
    });
    await expect(provider.acquire(ws(W))).rejects.toMatchObject({ kind: 'unavailable' });
    expect(posts('pods')).toBe(0);
    expect(h.record(W)).toMatchObject({
      state: 'suspended',
      intent: null,
      claimUid: handle.claimUid,
      token: before.token,
    });
  });

  it('repeated resumes between two backstop runs keep the claim', async () => {
    const { provider, handle } = await suspended();
    // The backstop: claims without a live pod whose last use is older than 7 days.
    const backstop = () => {
      for (const [name, claim] of h.kube.claims) {
        const used = [...h.kube.pods.values()].some((p) =>
          ['Pending', 'Running'].includes(p.object.status.phase),
        );
        const meta = claim.object.metadata;
        const last = Date.parse(
          meta.annotations?.['support-agent/last-used'] ?? meta.creationTimestamp,
        );
        if (!used && h.clock.now() - last > 7 * DAY)
          h.kube.backstopDelete(name, { uid: meta.uid, resourceVersion: meta.resourceVersion });
      }
    };
    for (const day of [5, 5, 5]) {
      h.clock.t += day * DAY;
      backstop();
      await provider.acquire(ws(W));
      await provider.suspend(ws(W));
    }
    h.clock.t += 6 * DAY;
    backstop();
    expect(h.kube.claims.get(claimOf(W))?.object.metadata.uid).toBe(handle.claimUid);
    h.clock.t += 2 * DAY;
    backstop();
    h.clock.t += 5000;
    h.kube.refresh();
    expect(h.kube.claims.has(claimOf(W))).toBe(false);
    const rebuilt = await provider.acquire(ws(W));
    expect(rebuilt.loss).toEqual({ cause: 'claimLost', dataLost: true });
  });
});
