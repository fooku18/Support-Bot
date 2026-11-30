/**
 * The lifecycle's pure decisions (handover section 8b): the reconcile table
 * row by row, the Ready-timeout classification into the four loss cases, and
 * the once-per-UID Docker reset count.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyReadyTimeout,
  countResetFailure,
  reconcileRow,
  transientStartFailure,
  type ClaimView,
  type PodView,
} from '../../../src/infrastructure/sandbox/decisions.js';
import { newRecord, type SandboxRecord } from '../../../src/infrastructure/sandbox/records.js';

const base = newRecord('a'.repeat(64), 'instance-a', {
  podName: 'p',
  claimName: 'sandbox-ws-0123456789abcdef',
});
const rec = (patch: Partial<SandboxRecord>): SandboxRecord => ({ ...base, ...patch });

const pod = (patch: Partial<PodView> = {}): PodView => ({
  name: 'p',
  uid: 'pod-1',
  phase: 'Running',
  terminating: false,
  started: true,
  ready: true,
  nodeName: 'node-a',
  ip: '10.0.0.1',
  terminationMessage: null,
  waitingReasons: [],
  statusReason: null,
  ...patch,
});
const claim = (patch: Partial<ClaimView> = {}): ClaimView => ({
  name: 'sandbox-ws-0123456789abcdef',
  uid: 'claim-1',
  terminating: false,
  bound: true,
  volumeName: 'pvc-claim-1',
  selectedNode: null,
  ...patch,
});
const failed = pod({ phase: 'Failed', ready: false });

describe('reconcile table, rows in order (intent before state)', () => {
  it('row 1: intent closing with any pod and claim → close', () => {
    for (const p of [null, pod(), failed])
      for (const c of [null, claim()])
        expect(reconcileRow(rec({ state: 'hot', intent: 'closing' }), p, c)).toBe('closing');
  });

  it('row 2: intent suspending with a claim → finish the suspend', () => {
    for (const p of [null, pod(), failed])
      expect(reconcileRow(rec({ state: 'hot', intent: 'suspending' }), p, claim())).toBe(
        'suspending',
      );
  });

  it('row 3: state none or closed with intent acquiring and no claim → drop the acquire', () => {
    for (const state of ['none', 'closed'] as const)
      for (const p of [null, pod()])
        expect(reconcileRow(rec({ state, intent: 'acquiring' }), p, null)).toBe(
          'acquiringWithoutClaim',
        );
  });

  it('row 4: state hot or suspended (any intent) without a claim → closed (claimLost)', () => {
    for (const state of ['hot', 'suspended'] as const)
      for (const intent of [null, 'acquiring', 'suspending'] as const)
        for (const p of [null, pod()])
          expect(reconcileRow(rec({ state, intent }), p, null)).toBe('claimLost');
  });

  it('row 5: intent acquiring with no, Failed, Succeeded or Unknown pod and a claim → suspended', () => {
    for (const state of ['none', 'closed', 'suspended', 'hot'] as const)
      for (const p of [
        null,
        failed,
        pod({ phase: 'Succeeded' }),
        pod({ phase: 'Unknown', ready: false }),
      ])
        expect(reconcileRow(rec({ state, intent: 'acquiring' }), p, claim())).toBe(
          'acquiringWithClaim',
        );
  });

  it('row 6: hot (or intent acquiring) with an own Pending/Running pod and a claim → adopt', () => {
    expect(reconcileRow(rec({ state: 'hot' }), pod(), claim())).toBe('adopt');
    expect(reconcileRow(rec({ state: 'hot' }), pod({ phase: 'Pending' }), claim())).toBe('adopt');
    for (const state of ['none', 'suspended'] as const)
      expect(reconcileRow(rec({ state, intent: 'acquiring' }), pod(), claim())).toBe('adopt');
  });

  it('row 7: hot or suspended with a Failed, Succeeded or Unknown pod → delete it, suspended', () => {
    for (const state of ['hot', 'suspended'] as const)
      for (const p of [failed, pod({ phase: 'Succeeded' }), pod({ phase: 'Unknown' })])
        expect(reconcileRow(rec({ state }), p, claim())).toBe('deadPod');
  });

  it('row 8: hot without a pod → suspended', () => {
    expect(reconcileRow(rec({ state: 'hot' }), null, claim())).toBe('hotWithoutPod');
  });

  it('row 9: none, closed or no record with own objects → reap', () => {
    for (const r of [null, rec({ state: 'none' }), rec({ state: 'closed' })])
      for (const [p, c] of [
        [pod(), null],
        [null, claim()],
        [pod(), claim()],
      ] as const)
        expect(reconcileRow(r, p, c)).toBe('reap');
  });

  it('a suspended record with a live pod (nothing creates one) deletes the pod; nothing else is steady', () => {
    expect(reconcileRow(rec({ state: 'suspended' }), pod(), claim())).toBe('strayPod');
    expect(reconcileRow(rec({ state: 'suspended' }), null, claim())).toBe('steady');
    expect(reconcileRow(rec({ state: 'closed' }), null, null)).toBe('steady');
    expect(reconcileRow(null, null, null)).toBe('steady');
  });
});

describe('Ready timeout: the four loss cases never mixed up', () => {
  const pending = pod({ phase: 'Pending', started: false, ready: false, ip: null });
  const event = (reason: string, message = '') => ({ reason, message, type: 'Warning' });

  it('podLost once the container started (e.g. a daemon that never answers)', () => {
    expect(
      classifyReadyTimeout({
        pod: pod({ ready: false }),
        claim: claim(),
        claimNew: false,
        events: [],
      }).cause,
    ).toBe('podLost');
  });

  it('claimLost (nothing lost) for a new claim still Pending whose pod never scheduled', () => {
    const verdict = classifyReadyTimeout({
      pod: { ...pending, nodeName: null },
      claim: claim({ bound: false }),
      claimNew: true,
      events: [event('FailedScheduling', 'waiting for first consumer')],
    });
    expect(verdict).toMatchObject({ cause: 'claimLost', dataLost: false });
  });

  it('scheduleTimeout for no node, FailedScheduling, FailedAttachVolume or a workspace FailedMount', () => {
    const bound = claim();
    for (const [p, events] of [
      [{ ...pending, nodeName: null }, []],
      [{ ...pending, nodeName: null }, [event('FailedScheduling', '0/3 nodes are available')]],
      [pending, [event('FailedAttachVolume', 'AttachVolume.Attach failed')]],
      [
        pending,
        [event('FailedMount', 'Unable to attach or mount volumes: unmounted volumes=[workspace]')],
      ],
      [pending, [event('FailedMount', 'MountVolume.MountDevice failed for volume "pvc-claim-1"')]],
    ] as const)
      expect(
        classifyReadyTimeout({ pod: p, claim: bound, claimNew: false, events: [...events] }).cause,
      ).toBe('scheduleTimeout');
  });

  it('a pod with both FailedMount (workspace) and an image-pull failure is a scheduleTimeout', () => {
    expect(
      classifyReadyTimeout({
        pod: { ...pending, waitingReasons: ['ImagePullBackOff'] },
        claim: claim(),
        claimNew: false,
        events: [
          event('Failed', 'Failed to pull image'),
          event('FailedMount', 'unmounted volumes=[workspace]'),
        ],
      }).cause,
    ).toBe('scheduleTimeout');
  });

  it('an assigned pod is classified by its current state: an earlier FailedScheduling does not count', () => {
    const verdict = classifyReadyTimeout({
      pod: { ...pending, nodeName: 'node-b', waitingReasons: ['ImagePullBackOff'] },
      claim: claim(),
      claimNew: false,
      events: [
        event('FailedScheduling', '0/3 nodes are available'),
        event('Failed', 'Failed to pull image "x": not found'),
      ],
    });
    expect(verdict).toMatchObject({
      cause: 'startFailure',
      detail: expect.stringContaining('ImagePullBackOff'),
    });
    // A workspace-volume event on the assigned pod still counts toward the close.
    expect(
      classifyReadyTimeout({
        pod: { ...pending, nodeName: 'node-b', waitingReasons: ['ContainerCreating'] },
        claim: claim(),
        claimNew: false,
        events: [
          event('FailedScheduling', '0/3 nodes are available'),
          event('FailedAttachVolume', 'AttachVolume.Attach failed'),
        ],
      }).cause,
    ).toBe('scheduleTimeout');
  });

  it('startFailure for an image pull or another volume (e.g. a missing Secret)', () => {
    for (const events of [
      [event('Failed', 'Failed to pull image "x": not found')],
      [
        event(
          'FailedMount',
          'MountVolume.SetUp failed for volume "docker-config": secret not found',
        ),
      ],
    ])
      expect(
        classifyReadyTimeout({
          pod: { ...pending, waitingReasons: ['ImagePullBackOff'] },
          claim: claim(),
          claimNew: false,
          events,
        }),
      ).toMatchObject({
        cause: 'startFailure',
        detail: expect.stringContaining('ImagePullBackOff'),
      });
  });

  it('only admission refusals before the start count as transient', () => {
    expect(
      transientStartFailure(pod({ phase: 'Failed', started: false, statusReason: 'OutOfcpu' })),
    ).toBe(true);
    expect(
      transientStartFailure(pod({ phase: 'Failed', started: true, statusReason: 'OutOfcpu' })),
    ).toBe(false);
    expect(
      transientStartFailure(pod({ phase: 'Failed', started: false, statusReason: 'Evicted' })),
    ).toBe(false);
  });
});

describe('docker-reset-failed count', () => {
  const message = 'docker-reset-failed: rename refused';

  it('counts once per pod UID and sets intent closing with the second distinct one', () => {
    const first = countResetFailure(
      rec({ state: 'hot' }),
      pod({ phase: 'Failed', uid: 'u1', terminationMessage: message }),
      1,
    )!;
    expect(first).toMatchObject({ dockerResetFailures: 1, lastCountedPodUid: 'u1', intent: null });
    expect(
      countResetFailure(first, pod({ phase: 'Failed', uid: 'u1', terminationMessage: message }), 2),
    ).toBeNull();
    const second = countResetFailure(
      first,
      pod({ phase: 'Failed', uid: 'u2', terminationMessage: message }),
      3,
    )!;
    expect(second).toMatchObject({
      dockerResetFailures: 2,
      lastCountedPodUid: 'u2',
      intent: 'closing',
      intentAt: 3,
      loss: { cause: 'dockerResetFailed', dataLost: true },
    });
  });

  it('ignores other terminations', () => {
    expect(
      countResetFailure(rec({}), pod({ phase: 'Failed', terminationMessage: 'OOMKilled' }), 1),
    ).toBeNull();
    expect(countResetFailure(rec({}), pod({ terminationMessage: message }), 1)).toBeNull();
  });
});
