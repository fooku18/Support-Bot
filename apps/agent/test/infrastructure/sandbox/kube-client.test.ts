/**
 * The Kubernetes API client and the daemon client against fakes: service
 * account token per request, UID preconditions, merge patches, selectors,
 * events per UID, the SelfSubjectAccessReview readiness check, and the
 * daemon's bearer token and settle condition.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  DaemonError,
  workspaceSettled,
} from '../../../src/infrastructure/sandbox/daemon-client.js';
import {
  inClusterConnection,
  KubeApiError,
  KubeClient,
  SANDBOX_ACCESS,
} from '../../../src/infrastructure/sandbox/kube-client.js';
import { FakeDaemon, SETTLED } from './fake-daemon.js';
import { FakeClock, FakeKube, NAMESPACE, SA_TOKEN } from './fake-kube.js';

let kube: FakeKube;
let client: KubeClient;
let token: string;

beforeEach(async () => {
  kube = await FakeKube.start(new FakeClock());
  token = SA_TOKEN;
  client = new KubeClient({ baseUrl: kube.url, token: () => token }, NAMESPACE);
});
afterEach(async () => {
  client.close();
  await kube.stop();
});

const meta = (name: string, owner = 'instance-a') => ({
  metadata: {
    name,
    labels: { 'support-agent/sandbox': 'true', 'support-agent/sandbox-owner': owner },
  },
});

describe('in-cluster connection', () => {
  it('reads host and port from the environment, the CA once and the token per request', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    try {
      fs.writeFileSync(path.join(dir, 'ca.crt'), 'synthetic-ca');
      fs.writeFileSync(path.join(dir, 'token'), 'first\n');
      const connection = inClusterConnection(
        { KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '443' },
        dir,
      );
      expect(connection.baseUrl).toBe('https://[fd00::1]:443');
      expect(connection.ca?.toString()).toBe('synthetic-ca');
      expect(connection.token()).toBe('first');
      fs.writeFileSync(path.join(dir, 'token'), 'rotated\n');
      expect(connection.token()).toBe('rotated');
      expect(
        inClusterConnection(
          { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '6443' },
          dir,
        ).baseUrl,
      ).toBe('https://10.0.0.1:6443');
      expect(() => inClusterConnection({}, dir)).toThrow('KUBERNETES_SERVICE_HOST');
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('sends the current token on every request (a rotated token is picked up)', async () => {
    await client.listPods({});
    token = 'rotated-token';
    kube.expectedToken = 'rotated-token';
    await client.listPods({});
    expect(kube.tokens).toEqual([SA_TOKEN, 'rotated-token']);
  });
});

describe('objects', () => {
  it('returns null for a missing object and a typed error otherwise', async () => {
    expect(await client.getPod('absent')).toBeNull();
    kube.inject({ method: 'GET', path: /pods\/broken$/, status: 500, reason: 'InternalError' });
    await expect(client.getPod('broken')).rejects.toMatchObject({
      status: 500,
      reason: 'InternalError',
    });
    kube.inject({
      method: 'POST',
      path: /persistentvolumeclaims$/,
      status: 403,
      reason: 'Forbidden',
      message: 'exceeded quota: storage',
    });
    const error = await client.createClaim(meta('c')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KubeApiError);
    expect((error as KubeApiError).message).toContain('exceeded quota');
  });

  it('lists by label selector', async () => {
    kube.addPod(meta('mine'));
    kube.addPod(meta('theirs', 'instance-b'));
    const pods = await client.listPods({
      'support-agent/sandbox': 'true',
      'support-agent/sandbox-owner': 'instance-a',
    });
    expect(pods.map((p) => p.metadata.name)).toEqual(['mine']);
  });

  it('deletes only the recorded UID: a stale delete after a recreate is refused', async () => {
    const old = kube.addPod(meta('sandbox-1'), { terminationMs: 0 });
    expect(await client.deletePod('sandbox-1', old.metadata.uid)).toBe('deleting');
    expect(kube.pods.has('sandbox-1')).toBe(false);
    const replacement = kube.addPod(meta('sandbox-1'));
    expect(await client.deletePod('sandbox-1', old.metadata.uid)).toBe('gone');
    expect(kube.pods.get('sandbox-1')?.object.metadata.uid).toBe(replacement.metadata.uid);
    const body = kube.requests.filter((r) => r.method === 'DELETE')[0]!.body;
    expect(body).toMatchObject({ kind: 'DeleteOptions', preconditions: { uid: old.metadata.uid } });
    expect(await client.deletePod('absent', 'x')).toBe('gone');
  });

  it('sends grace period 0 only when asked', async () => {
    const pod = kube.addPod(meta('p'), { stuck: 'graceful' });
    await client.deletePod('p', pod.metadata.uid);
    expect(kube.pods.has('p')).toBe(true);
    await client.deletePod('p', pod.metadata.uid, 0);
    expect(kube.pods.has('p')).toBe(false);
    const bodies = kube.requests.filter((r) => r.method === 'DELETE').map((r) => r.body);
    expect(bodies[0]).not.toHaveProperty('gracePeriodSeconds');
    expect(bodies[1]).toMatchObject({ gracePeriodSeconds: 0 });
  });

  it('patches a claim as a JSON merge patch', async () => {
    kube.addClaim(meta('claim'));
    const claim = await client.patchClaim('claim', {
      metadata: { annotations: { 'support-agent/last-used': '2026-11-30T08:00:00.000Z' } },
    });
    expect(claim.metadata.annotations).toEqual({
      'support-agent/last-used': '2026-11-30T08:00:00.000Z',
    });
    expect(kube.requests.at(-1)?.contentType).toBe('application/merge-patch+json');
  });

  it('reads events of one pod UID only', async () => {
    kube.events.push(
      { involvedObject: { uid: 'old' }, reason: 'FailedScheduling', message: 'old pod' },
      { involvedObject: { uid: 'new' }, reason: 'Pulled', message: 'new pod' },
    );
    expect((await client.listEvents('new')).map((e) => e.message)).toEqual(['new pod']);
  });
});

describe('SelfSubjectAccessReview readiness check', () => {
  it('covers pods and persistentvolumeclaims (create, get, list, delete; patch on claims) and events', async () => {
    expect(SANDBOX_ACCESS).toEqual([
      { verb: 'create', resource: 'pods' },
      { verb: 'get', resource: 'pods' },
      { verb: 'list', resource: 'pods' },
      { verb: 'delete', resource: 'pods' },
      { verb: 'create', resource: 'persistentvolumeclaims' },
      { verb: 'get', resource: 'persistentvolumeclaims' },
      { verb: 'list', resource: 'persistentvolumeclaims' },
      { verb: 'delete', resource: 'persistentvolumeclaims' },
      { verb: 'patch', resource: 'persistentvolumeclaims' },
      { verb: 'list', resource: 'events' },
    ]);
    expect(await client.deniedAccess(SANDBOX_ACCESS)).toEqual([]);
    kube.denied.add('patch persistentvolumeclaims');
    expect(await client.deniedAccess(SANDBOX_ACCESS)).toEqual([
      { verb: 'patch', resource: 'persistentvolumeclaims' },
    ]);
    const review = kube.requests.at(-1)?.body as { spec: { resourceAttributes: object } };
    expect(review.spec.resourceAttributes).toEqual({
      namespace: NAMESPACE,
      group: '',
      verb: 'list',
      resource: 'events',
    });
  });
});

describe('daemon client', () => {
  let daemon: FakeDaemon;
  beforeEach(async () => {
    daemon = await FakeDaemon.start((key) => (key === 'k' ? 'daemon-token' : undefined));
  });
  afterEach(() => daemon.stop());

  it('authenticates health and workspace with the bearer token', async () => {
    const good = new DaemonClient(daemon.url('k'), 'daemon-token');
    expect(await good.health()).toEqual({ protocol: 3, version: '0.1.0', revision: 'rev-a' });
    expect(await good.workspace()).toEqual(SETTLED);
    const bad = new DaemonClient(daemon.url('k'), 'other');
    await expect(bad.health()).rejects.toMatchObject({ status: 401 });
    const closed = new DaemonClient('http://127.0.0.1:1/', 'x');
    const error = await closed.health().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).status).toBe(0);
  });

  it('settles once digests are in and a Docker reset is null or deleteFailed', () => {
    expect(workspaceSettled(SETTLED)).toBe(true);
    expect(workspaceSettled({ ...SETTLED, digestsPending: true })).toBe(false);
    for (const phase of ['requested', 'moved', 'deleting'] as const)
      expect(workspaceSettled({ ...SETTLED, dockerReset: { phase, asideBytes: 1 } })).toBe(false);
    expect(
      workspaceSettled({ ...SETTLED, dockerReset: { phase: 'deleteFailed', asideBytes: 1 } }),
    ).toBe(true);
  });
});
