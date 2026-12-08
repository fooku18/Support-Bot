/**
 * The provider contract every implementation keeps (fake, static and
 * kubernetes-pods), the static provider's own behaviour, and the factory
 * that builds a provider from validated settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSandboxProvider,
  pipelineWatched,
} from '../../../src/bootstrap/sandbox-configuration.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';
import { KubernetesPodsProvider } from '../../../src/infrastructure/sandbox/kubernetes-pods.js';
import type { SandboxProvider } from '../../../src/infrastructure/sandbox/provider.js';
import { StaticSandboxProvider } from '../../../src/infrastructure/sandbox/static-provider.js';
import { SETTLED } from './fake-daemon.js';
import { FakeSandboxProvider } from './fake-provider.js';
import { NAMESPACE, SA_TOKEN } from './fake-kube.js';
import { harness, LIMITS, OWNER, TEMPLATES, ws, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const staticProvider = (readyTimeoutSeconds = 30) =>
  new StaticSandboxProvider({
    url: h.daemon.url('static'),
    token: 'static-token',
    readyTimeoutSeconds,
    log: { info: (m) => h.logs.push(m), warn: () => {}, error: () => {} },
    clock: h.clock,
    pollMs: 1000,
  });

const providers: [string, () => SandboxProvider][] = [
  [
    'fake',
    () =>
      new FakeSandboxProvider({
        endpoint: h.daemon.url('static'),
        token: 'static-token',
        health: { protocol: 4, version: '0.1.0', revision: 'rev-a' },
        workspace: SETTLED,
      }),
  ],
  // The static provider's lifecycle needs the real daemon: static-provider.test.ts.
  ['kubernetes-pods', () => h.provider()],
];

describe.each(providers)('provider contract: %s', (_name, make) => {
  it('acquire hands out a daemon that answers with the handle’s token; suspend, resume and close', async () => {
    const provider = make();
    await provider.reconcile();
    const first = await provider.acquire(ws(1));
    expect(await new DaemonClient(first.endpoint, first.token).health()).toMatchObject({
      protocol: 4,
    });
    expect(first.workspace.digestsPending).toBe(false);
    await provider.suspend(ws(1));
    const second = await provider.acquire(ws(1));
    expect(second.token).toBe(first.token);
    expect(second.claimUid).toBe(first.claimUid);
    await provider.close(ws(1));
    await provider.sweep();
  });
});

describe('fake provider', () => {
  it('tracks the lifecycle states and injects failures', async () => {
    const provider = providers[0]![1]() as FakeSandboxProvider;
    expect((await provider.acquire(ws(1))).resumed).toBe(false);
    expect((await provider.acquire(ws(1))).adopted).toBe(true);
    await provider.suspend(ws(1));
    expect((await provider.acquire(ws(1))).resumed).toBe(true);
    provider.failNextAcquire('busy');
    await expect(provider.acquire(ws(2))).rejects.toMatchObject({ kind: 'busy' });
    await provider.close(ws(1));
    expect(provider.states.get(ws(1))).toBe('closed');
  });
});

describe('static provider', () => {
  it('waits for the daemon’s start work and reports no Kubernetes objects', async () => {
    h.daemon.behaviors.set('static', { pendingPolls: 2 });
    const handle = await staticProvider().acquire(ws(1));
    expect(handle).toMatchObject({
      podName: null,
      claimName: null,
      nodeName: null,
      token: 'static-token',
    });
    expect(h.daemon.polls.get('static')).toBe(3);
  });

  it('refuses a protocol mismatch naming both values, and a refused token', async () => {
    h.daemon.behaviors.set('static', { protocol: 9 });
    await expect(staticProvider().acquire(ws(1))).rejects.toMatchObject({
      kind: 'protocolMismatch',
      message: "sandbox protocol 9 does not match the agent's protocol 4",
    });
    const wrong = new StaticSandboxProvider({
      url: h.daemon.url('static'),
      token: 'wrong',
      readyTimeoutSeconds: 30,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      clock: h.clock,
    });
    await expect(wrong.acquire(ws(1))).rejects.toThrow('refused SANDBOX_STATIC_TOKEN');
  });

  it('gives up after the ready timeout when the daemon is down', async () => {
    h.daemon.behaviors.set('static', { healthStatus: 503 });
    const before = h.clock.now();
    await expect(staticProvider(20).acquire(ws(1))).rejects.toMatchObject({ kind: 'unavailable' });
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(20_000);
  });
});

describe('provider factory', () => {
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const limits = LIMITS;

  it('builds the static provider without a cluster', () => {
    const provider = createSandboxProvider(
      { provider: 'static', owner: OWNER, limits, url: 'http://sandbox:8080', token: 't' },
      { storageDir: '/nonexistent', log },
    );
    expect(provider).toBeInstanceOf(StaticSandboxProvider);
  });

  it('builds kubernetes-pods over the service account, or a given connection', async () => {
    const config = {
      provider: 'kubernetes-pods' as const,
      owner: OWNER,
      limits,
      namespace: NAMESPACE,
      image: 'registry.example.com/sandbox@sha256:1111',
      templates: TEMPLATES,
    };
    expect(() =>
      createSandboxProvider(config, {
        storageDir: '/nonexistent',
        log,
        env: {},
        serviceAccountDir: '/nonexistent',
      }),
    ).toThrow('KUBERNETES_SERVICE_HOST');
    const provider = createSandboxProvider(config, {
      storageDir: h.store.root,
      log,
      connection: { baseUrl: h.kube.url, token: () => SA_TOKEN },
    });
    expect(provider).toBeInstanceOf(KubernetesPodsProvider);
    expect(await (provider as KubernetesPodsProvider).deniedAccess()).toEqual([]);
  });

  it('tells the Kubernetes provider which workspaces a live pipeline watch holds (C-R3-03)', () => {
    const watched = pipelineWatched(h.store.root);
    const dir = (n: number) => path.join(h.store.root, 'workspaces', ws(n), 'watch');
    fs.mkdirSync(dir(1), { recursive: true });
    fs.writeFileSync(path.join(dir(1), 'group__app.json'), '{}');
    fs.mkdirSync(dir(2), { recursive: true });
    fs.writeFileSync(path.join(dir(2), 'group__app.pending'), '{}');
    fs.mkdirSync(dir(3), { recursive: true });
    const stale = path.join(dir(3), 'group__app.json');
    fs.writeFileSync(stale, '{}');
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    expect([1, 2, 3, 4].map((n) => watched(ws(n)))).toEqual([true, true, false, false]);
  });
});
