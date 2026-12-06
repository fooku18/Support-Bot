/**
 * One simulated cluster for the provider tests: the fake API, a fake daemon
 * per pod UID, a temp record store and a fake clock. `provider()` builds a
 * fresh provider over the same store and cluster, which is what an agent
 * restart looks like.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KubeClient } from '../../../src/infrastructure/sandbox/kube-client.js';
import { KubernetesPodsProvider } from '../../../src/infrastructure/sandbox/kubernetes-pods.js';
import type { SandboxLimits } from '../../../src/infrastructure/sandbox/provider.js';
import {
  SandboxRecordStore,
  type SandboxRecord,
} from '../../../src/infrastructure/sandbox/records.js';
import {
  parseClaimTemplate,
  parsePodTemplate,
} from '../../../src/infrastructure/sandbox/templates.js';
import { FakeDaemon } from './fake-daemon.js';
import {
  FakeClock,
  FakeKube,
  NAMESPACE,
  SA_TOKEN,
  type FakeObjectBody,
  type PodScript,
} from './fake-kube.js';
import { POD_YAML, PVC_YAML } from './template-fixtures.js';

export const OWNER = 'instance-a';
export const LIMITS: SandboxLimits = {
  max: 5,
  maxParked: 5,
  idleTtlSeconds: 1800,
  parkTtlDays: 2,
  readyTimeoutSeconds: 300,
  commandTimeoutMs: 600_000,
};
export const TEMPLATES = { pod: parsePodTemplate(POD_YAML), claim: parseClaimTemplate(PVC_YAML) };

/** A workspace id whose first 16 hex characters are `n` padded. */
export const ws = (n: number) => n.toString(16).padStart(16, '0') + 'f'.repeat(48);
export const podOf = (n: number) => `sandbox-${n.toString(16).padStart(16, '0')}`;
export const claimOf = (n: number) => `sandbox-ws-${n.toString(16).padStart(16, '0')}`;

export function labels(n: number, owner = OWNER) {
  return {
    'support-agent/sandbox': 'true',
    'support-agent/sandbox-owner': owner,
    'support-agent/workspace': n.toString(16).padStart(16, '0'),
  };
}

export interface Harness {
  clock: FakeClock;
  kube: FakeKube;
  daemon: FakeDaemon;
  store: SandboxRecordStore;
  logs: string[];
  /** Workspaces a pipeline watch holds; `watchedBy` asks this set by default. */
  watched: Set<string>;
  /** What the providers ask; set it to read the watch records of `dir`. */
  watchedBy: (workspaceId: string) => boolean;
  /** The record store's directory (the coding store's role). */
  dir: string;
  provider(overrides?: Partial<SandboxLimits>, owner?: string): KubernetesPodsProvider;
  record(n: number): SandboxRecord | null;
  write(record: SandboxRecord): void;
  /** An own claim as the provider would have created it. */
  seedClaim(n: number, owner?: string): FakeObjectBody;
  /** An own pod on the workspace's claim with `token`. */
  seedPod(n: number, script?: PodScript, token?: string, owner?: string): FakeObjectBody;
  /** Requests of one method to a path pattern, in order. */
  calls(method: string, pattern: RegExp): { method: string; path: string; body?: unknown }[];
  stop(): Promise<void>;
}

export async function harness(): Promise<Harness> {
  const clock = new FakeClock();
  const kube = await FakeKube.start(clock);
  const daemon = await FakeDaemon.start(
    (uid) => kube.podToken(uid) ?? (uid === 'static' ? 'static-token' : undefined),
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-provider-'));
  const store = new SandboxRecordStore(dir);
  // A store that an earlier start already found complete (the inventory tests
  // remove the marker).
  store.markComplete(clock.now());
  const logs: string[] = [];
  const log = {
    info: (m: string) => logs.push(`info ${m}`),
    warn: (m: string) => logs.push(`warn ${m}`),
    error: (m: string) => logs.push(`error ${m}`),
  };
  const clients: KubeClient[] = [];
  const watched = new Set<string>();
  const h: Harness = {
    clock,
    kube,
    daemon,
    store,
    logs,
    watched,
    watchedBy: (workspaceId) => watched.has(workspaceId),
    dir,
    provider(overrides = {}, owner = OWNER) {
      const client = new KubeClient({ baseUrl: kube.url, token: () => SA_TOKEN }, NAMESPACE);
      clients.push(client);
      return new KubernetesPodsProvider({
        owner,
        image: 'registry.example.com/sandbox@sha256:1111',
        templates: TEMPLATES,
        limits: { ...LIMITS, ...overrides },
        kube: client,
        records: store,
        log,
        clock,
        agentRevision: 'rev-a',
        daemonEndpoint: (pod) => daemon.url(pod.uid),
        pollMs: 1000,
        forceWaitMs: 10_000,
        watched: (workspaceId) => h.watchedBy(workspaceId),
      });
    },
    record: (n) => store.read(ws(n)),
    seedClaim: (n, owner = OWNER) =>
      kube.addClaim(
        {
          metadata: { name: claimOf(n), labels: labels(n, owner) },
          spec: { storageClassName: 'x' },
        },
        { binding: 'immediate' },
      ),
    seedPod: (n, script, token = 'seeded-token', owner = OWNER) =>
      kube.addPod(
        {
          metadata: { name: podOf(n), labels: labels(n, owner) },
          spec: {
            containers: [{ name: 'sandbox', env: [{ name: 'SANDBOX_TOKEN', value: token }] }],
            volumes: [{ name: 'workspace', persistentVolumeClaim: { claimName: claimOf(n) } }],
          },
        },
        script,
      ),
    write: (record) => void store.write(record),
    calls: (method, pattern) =>
      kube.requests.filter((r) => r.method === method && pattern.test(r.path)),
    async stop() {
      for (const client of clients) client.close();
      await kube.stop();
      await daemon.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}
