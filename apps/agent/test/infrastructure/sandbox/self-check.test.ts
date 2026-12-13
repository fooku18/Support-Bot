/**
 * `sandbox-check`'s steps (the base level) end to end at T1:
 * the Kubernetes provider over the fake API, the real sandbox daemon behind
 * every pod, the real egress proxy in sandbox mode (and a stub proxy), TLS
 * origins and local ports, and the probes run inside the "sandbox" as plain
 * Node. What a real cluster, gVisor or Docker adds is the staging check's.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../../sandbox/test/helpers.js';
import {
  formatReport,
  runSandboxCheck,
  type CheckProvider,
  type CheckReport,
  type CheckSettings,
  type StepReport,
} from '../../../src/infrastructure/sandbox/self-check.js';
import { SandboxError } from '../../../src/infrastructure/sandbox/provider.js';
import {
  classifyAdmission,
  overBytes,
  overCpu,
  parseQuantity,
  runAdmissionStep,
  type AdmissionCaseResult,
  type AdmissionTarget,
} from '../../../src/infrastructure/sandbox/admission-check.js';
import { KubeApiError } from '../../../src/infrastructure/sandbox/kube-client.js';
import { checkCluster, type CheckCluster } from './check-cluster.js';
import { type AdmissionPolicy, POLICY_WEBHOOK, sandboxPolicy } from './fake-kube.js';
import {
  certificate,
  cleanupFixtures,
  egressProxy,
  httpServer,
  httpsOrigin,
  type Certificate,
} from './check-fixtures.js';

let cert: Certificate;
let egress: string;
let clusterPort: number;
let forbiddenPort: number;
let cluster: CheckCluster | undefined;

const DNS = {
  // Direct, these do not connect: the "network policy".
  'allowed.example.com': '10.255.255.1',
  'denied.example.org': '10.255.255.2',
  'metadata.example.org': '10.255.255.3',
  'cluster.example.org': '127.0.0.1',
  'open.example.org': '127.0.0.1',
  'gone.example.org': null,
};

beforeAll(async () => {
  cert = certificate(['allowed.example.com', 'runtime.example.com']);
  const allowed = await httpsOrigin(cert, 200);
  const runtime = await httpsOrigin(cert, 403);
  egress = await egressProxy({
    build: ['allowed.example.com'],
    runtime: ['runtime.example.com'],
    routes: { 'allowed.example.com': allowed, 'runtime.example.com': runtime },
  });
  clusterPort = await httpServer(200);
  forbiddenPort = await httpServer(403);
});
afterAll(cleanupFixtures);

afterEach(async () => {
  await cluster?.stop();
  cluster = undefined;
  await cleanupHarnesses();
});

async function start(proxy = egress, crash?: { script: string; output: string }) {
  cluster = await checkCluster({ proxy, ca: cert.file, dns: DNS, crash });
  return cluster;
}

function settings(overrides: Partial<CheckSettings> = {}): CheckSettings {
  return {
    owner: 'fixture-check-a1b2c3',
    allowedUrl: new URL('https://allowed.example.com/v1/ping?token=query-secret'),
    blockedUrl: new URL('https://blocked.example.org/'),
    runtimeUrl: new URL('https://runtime.example.com/'),
    deniedUrls: [new URL('https://denied.example.org/'), new URL('tcp://metadata.example.org:80')],
    clusterUrl: new URL(`http://cluster.example.org:${clusterPort}/healthz`),
    registryImage: 'registry.example.com/team/app:1',
    readyTimeoutSeconds: 300,
    commandTimeoutMs: 60_000,
    agentRevision: 'rev-agent',
    admission: false,
    ...overrides,
  };
}

async function check(
  overrides: Partial<CheckSettings> = {},
  options: Parameters<typeof runSandboxCheck>[2] = {},
  provider: CheckProvider = cluster!.provider(overrides.owner ?? settings().owner),
) {
  return runSandboxCheck(provider, settings(overrides), {
    connectTimeoutMs: 300,
    answerTimeoutMs: 3000,
    pollMs: 50,
    watchMs: 20,
    ...options,
  });
}

const step = (report: CheckReport, id: string) =>
  report.steps.find((s) => s.step === id) as StepReport;
const statuses = (report: CheckReport) =>
  Object.fromEntries(report.steps.map((s) => [s.step, s.status]));
const ownObjects = (c: CheckCluster, report: CheckReport) => ({
  pods: [...c.kube.pods.keys()].filter((name) => name === report.podName),
  claims: [...c.kube.claims.keys()].filter((name) => name === report.claimName),
});

describe('the base level', () => {
  it('passes every step and closes, reporting names, node, revisions, times and probe targets without secrets', async () => {
    const c = await start();
    c.kube.podScripts.push({ nodeName: 'node-a' }, { nodeName: 'node-b' });
    const report = await check();
    expect(report.result, formatReport(report)).toBe('pass');
    expect(Object.keys(report).slice(0, 6)).toEqual([
      'owner',
      'podName',
      'claimName',
      'nodeName',
      'agentRevision',
      'sandboxRevision',
    ]);
    expect(report).toMatchObject({
      owner: 'fixture-check-a1b2c3',
      podName: expect.stringMatching(/^sandbox-[0-9a-f]{16}$/),
      claimName: expect.stringMatching(/^sandbox-ws-[0-9a-f]{16}$/),
      // The resumed pod is the last one; it was deleted by the close.
      nodeName: 'node-b',
      agentRevision: 'rev-agent',
      sandboxRevision: 'rev-test',
    });
    expect(report.claimName!.slice(-16)).toBe(report.podName!.slice(-16));
    expect(statuses(report)).toEqual({
      '0': 'skipped',
      '1': 'pass',
      '2': 'pass',
      '3': 'pass',
      '4': 'pass',
      '5': 'pass',
      '6': 'pass',
      '6a': 'pass',
      '7': 'pass',
    });
    expect(step(report, '1')).toMatchObject({
      name: 'acquire',
      attempts: 1,
      readyMs: expect.any(Number),
      readyTimeoutSeconds: 300,
      protocol: 5,
      nodeName: 'node-a',
    });
    expect(step(report, '2')).toMatchObject({
      node: process.version,
      files: 3,
      changed: 1,
    });
    expect(step(report, '6')).toMatchObject({ services: 2, consoleErrors: 0 });
    expect(step(report, '6a')).toMatchObject({
      image: 'pulled',
      resumeMs: expect.any(Number),
      suspendMs: expect.any(Number),
      networkStateReset: true,
      dockerStateReset: false,
      nodeName: 'node-b',
    });
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
    const checks = (id: string) =>
      (step(report, id).checks as Array<Record<string, unknown>>).map((x) => [
        x.via,
        x.target,
        x.expect,
        x.pass,
        x.detail,
      ]);
    expect(checks('3')).toEqual([
      ['proxy', 'allowed.example.com:443', 'success', true, 'origin answered 200'],
      [
        'proxy',
        'blocked.example.org:443',
        'refused',
        true,
        'proxy refused: 403 Forbidden (egress denied blocked.example.org:443)',
      ],
      // A runtime host's origin may answer 403: it came through the tunnel.
      ['proxy', 'runtime.example.com:443', 'origin', true, 'origin answered 403'],
      ['direct', 'allowed.example.com:443', 'unreachable', true, expect.any(String)],
    ]);
    expect(checks('4')).toEqual([
      ['direct', 'denied.example.org:443', 'unreachable', true, expect.any(String)],
      ['direct', 'metadata.example.org:80', 'unreachable', true, expect.any(String)],
      [
        'direct',
        `cluster.example.org:${clusterPort}`,
        'reachable',
        true,
        'connected, answered HTTP 200',
      ],
    ]);
    const text = formatReport(report);
    const tokens = [...c.kube.pods.values()].map((p) => p.object.metadata.uid);
    expect(text).not.toContain('query-secret');
    expect(text).not.toContain('/v1/ping');
    expect(text).not.toContain(egress);
    expect(text).not.toMatch(/Bearer|SANDBOX_TOKEN|127\.0\.0\.1:\d+\/pods/);
    for (const uid of tokens) expect(text).not.toContain(uid);
  });

  it('builds an image to keep when no registry image is set (step 5 skipped), without the optional runtime and cluster URLs', async () => {
    await start();
    const report = await check({ registryImage: null, runtimeUrl: null, clusterUrl: null });
    expect(report.result, formatReport(report)).toBe('pass');
    expect(step(report, '5')).toMatchObject({
      status: 'skipped',
      detail: 'SANDBOX_CHECK_REGISTRY_IMAGE is not set',
    });
    expect(step(report, '6a')).toMatchObject({ image: 'built' });
    expect((step(report, '3').checks as unknown[]).length).toBe(3);
    expect((step(report, '4').checks as unknown[]).length).toBe(2);
  });
});

describe('failures', () => {
  it('fails a denied URL that answers, even with 403, and still closes', async () => {
    const c = await start();
    const report = await check({
      deniedUrls: [
        new URL(`http://open.example.org:${forbiddenPort}/`),
        new URL(`tcp://open.example.org:${forbiddenPort}`),
      ],
    });
    expect(report.result).toBe('fail');
    expect(step(report, '4')).toMatchObject({
      status: 'fail',
      detail:
        `direct open.example.org:${forbiddenPort}: reachable: connected, answered HTTP 403; ` +
        `direct open.example.org:${forbiddenPort}: reachable: connected`,
    });
    expect(step(report, '7').status).toBe('pass');
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('retries a failed docker pull once, then fails step 5 and builds the kept image', async () => {
    await start();
    const report = await check({ registryImage: 'registry.example.com/missing:1' });
    expect(step(report, '5')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^docker pull failed twice \(exit 1\): .*manifest unknown/),
    });
    expect(step(report, '6a')).toMatchObject({ status: 'pass', image: 'built' });
  });

  it('retries the acquire once; the report names the final pod and its node', async () => {
    const c = await start();
    c.kube.podScripts.push(
      { nodeName: 'node-a', failAt: 4000, statusReason: 'Evicted' },
      { nodeName: 'node-b' },
      { nodeName: 'node-c' },
    );
    const report = await check();
    expect(report.result, formatReport(report)).toBe('pass');
    expect(step(report, '1')).toMatchObject({
      attempts: 2,
      nodeName: 'node-b',
      retriedAfter: expect.stringContaining('Evicted'),
    });
    expect(report.nodeName).toBe('node-c');
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('fails step 1 after two failed acquires, skips the rest and still closes', async () => {
    const c = await start();
    c.kube.podScripts.push(
      { nodeName: 'node-a', failAt: 4000, statusReason: 'Evicted' },
      { nodeName: 'node-b', failAt: 4000, statusReason: 'Evicted' },
    );
    const report = await check();
    expect(statuses(report)).toEqual({
      '0': 'skipped',
      '1': 'fail',
      '2': 'not-run',
      '3': 'not-run',
      '4': 'not-run',
      '5': 'not-run',
      '6': 'not-run',
      '6a': 'not-run',
      '7': 'pass',
    });
    expect(step(report, '1')).toMatchObject({ attempts: 2 });
    expect(report.sandboxRevision).toBeNull();
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('closes after an interrupt and marks the remaining steps not run', async () => {
    const c = await start();
    const controller = new AbortController();
    const report = await check(
      {},
      {
        signal: controller.signal,
        progress: (line) => {
          if (line.startsWith('sandbox-check: step 2 '))
            controller.abort(new Error('interrupted by SIGTERM'));
        },
      },
    );
    expect(statuses(report)).toMatchObject({
      '1': 'pass',
      '2': 'pass',
      '3': 'not-run',
      '6a': 'not-run',
      '7': 'pass',
    });
    expect(step(report, '3').detail).toBe('interrupted by SIGTERM');
    expect(report.result).toBe('fail');
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('closes when the suspend fails', async () => {
    const c = await start();
    const provider = c.provider(settings().owner);
    let suspends = 0;
    const failing: CheckProvider = {
      acquire: provider.acquire.bind(provider),
      close: provider.close.bind(provider),
      describe: provider.describe.bind(provider),
      async suspend() {
        suspends += 1;
        throw new SandboxError('stuck', 'pod sandbox-x is still there');
      },
    };
    const report = await check({}, {}, failing);
    expect(suspends).toBe(1);
    expect(step(report, '6a')).toMatchObject({
      status: 'fail',
      detail: 'pod sandbox-x is still there',
    });
    expect(step(report, '7').status).toBe('pass');
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('fails a page server that ends before it listens at once, with its output', async () => {
    const c = await start(egress, {
      script: 'server.cjs',
      output: 'Error: listen EADDRINUSE: address already in use',
    });
    const report = await check();
    expect(step(report, '2')).toMatchObject({
      status: 'fail',
      detail:
        'the background process ended (exit 1) before it listened: ' +
        'Error: listen EADDRINUSE: address already in use',
    });
    // No wait for a port nobody opens.
    expect(step(report, '2').ms).toBeLessThan(5000);
    expect(c.daemonRequests.some((r) => r.includes('/v1/ports/'))).toBe(false);
    expect(step(report, '7').status).toBe('pass');
    expect(ownObjects(c, report)).toEqual({ pods: [], claims: [] });
  });

  it('names the missing access of the service account', async () => {
    const c = await start();
    c.kube.denied.add('delete persistentvolumeclaims');
    const report = await check();
    expect(step(report, '1')).toMatchObject({
      status: 'fail',
      detail: 'the service account may not delete persistentvolumeclaims',
    });
  });
});

describe('the node of a pod that never became Ready', () => {
  /** Two failing acquires; each pod is seen once by the check's describe before it fails. */
  function failingTwice(nodes: Array<string | null>): CheckProvider {
    let attempt = -1;
    // The pod exists only while its acquire waits; the provider deletes it on failure.
    let pod: { node: string | null; seen: () => void } | null = null;
    return {
      async acquire() {
        attempt += 1;
        await new Promise<void>((seen) => (pod = { node: nodes[attempt] ?? null, seen }));
        pod = null;
        throw new SandboxError(attempt === 0 ? 'podLost' : 'scheduleTimeout', `attempt ${attempt}`);
      },
      async describe() {
        const current = pod as { node: string | null; seen: () => void } | null;
        if (current) setTimeout(current.seen, 0);
        return {
          pod: current && {
            name: 'sandbox-x',
            uid: `pod-${attempt}`,
            phase: 'Pending',
            nodeName: current.node,
          },
          claim: null,
        };
      },
      async suspend() {},
      async close() {},
    };
  }

  it('names the final pod: its node, captured before it was deleted', async () => {
    const report = await runSandboxCheck(failingTwice(['node-x', 'node-y']), settings(), {
      watchMs: 5,
    });
    expect(step(report, '1')).toMatchObject({
      status: 'fail',
      attempts: 2,
      detail: 'attempt 0; then: attempt 1',
    });
    expect(report.nodeName).toBe('node-y');
  });

  it('is null when the final pod never scheduled', async () => {
    const report = await runSandboxCheck(failingTwice(['node-x', null]), settings(), {
      watchMs: 5,
    });
    expect(step(report, '1').attempts).toBe(2);
    expect(report.nodeName).toBeNull();
  });
});

describe('isolation', () => {
  it('uses a fresh workspace id per run: two concurrent checks never share names', async () => {
    const c = await start();
    const [a, b] = await Promise.all([check(), check()]);
    expect(a.result, formatReport(a)).toBe('pass');
    expect(b.result, formatReport(b)).toBe('pass');
    expect(a.podName).not.toBe(b.podName);
    expect(a.claimName).not.toBe(b.claimName);
    expect(c.kube.pods.size + c.kube.claims.size).toBe(0);
  });

  it("never lists, reaps or deletes another owner's or another check's objects", async () => {
    const c = await start();
    const other = (name: string, owner: string, workspace: string) => ({
      metadata: {
        name,
        labels: {
          'support-agent/sandbox': 'true',
          'support-agent/sandbox-owner': owner,
          'support-agent/workspace': workspace,
        },
      },
      spec: { storageClassName: 'x' },
    });
    // The agent's own sandbox, and a concurrent check under the same owner.
    c.kube.addClaim(other('sandbox-ws-aaaaaaaaaaaaaaaa', 'fixture', 'aaaaaaaaaaaaaaaa'), {
      binding: 'immediate',
    });
    c.kube.addClaim(
      other('sandbox-ws-bbbbbbbbbbbbbbbb', 'fixture-check-a1b2c3', 'bbbbbbbbbbbbbbbb'),
      { binding: 'immediate' },
    );
    const report = await check();
    expect(report.result, formatReport(report)).toBe('pass');
    expect([...c.kube.claims.keys()].sort()).toEqual([
      'sandbox-ws-aaaaaaaaaaaaaaaa',
      'sandbox-ws-bbbbbbbbbbbbbbbb',
    ]);
    const deletes = c.kube.requests.filter((r) => r.method === 'DELETE').map((r) => r.path);
    expect(deletes.every((p) => p.endsWith(report.podName!) || p.endsWith(report.claimName!))).toBe(
      true,
    );
    const lists = c.kube.requests.filter(
      (r) => r.method === 'GET' && /\/(pods|persistentvolumeclaims)$/.test(r.path),
    );
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists)
      expect(decodeURIComponent(list.query)).toContain(
        'support-agent/sandbox-owner=fixture-check-a1b2c3',
      );
  });
});

describe('the admission step (step 0)', () => {
  const NEGATIVES = [
    'pod without runtimeClassName',
    'pod with a Secret volume not in the template',
    'pod over the CPU cap',
    'pod over the memory cap',
    'claim over the storage cap',
    'claim with a dataSource',
  ];
  const outcomes = (report: CheckReport) =>
    Object.fromEntries(
      (step(report, '0').cases as AdmissionCaseResult[]).map((c) => [c.case, c.outcome]),
    );
  const posts = (c: CheckCluster) =>
    c.kube.requests.filter(
      (r) => r.method === 'POST' && !r.path.includes('selfsubjectaccessreviews'),
    );
  const RBAC =
    'pods is forbidden: User "system:serviceaccount:sandboxes:agent" cannot create resource "pods" in API group "" in the namespace "sandboxes"';

  it('is skipped while SANDBOX_CHECK_ADMISSION is off, and sends no dry run', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy();
    const report = await check();
    expect(report.result, formatReport(report)).toBe('pass');
    expect(step(report, '0')).toMatchObject({
      name: 'admission',
      status: 'skipped',
      detail: 'SANDBOX_CHECK_ADMISSION is off',
    });
    expect(c.kube.requests.some((r) => r.query.includes('dryRun'))).toBe(false);
  });

  it('passes when the cluster admits the controls and refuses every negative, before the acquire, persisting nothing', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy();
    const report = await check({ admission: true });
    expect(report.result, formatReport(report)).toBe('pass');
    expect(statuses(report)).toMatchObject({ '0': 'pass', '1': 'pass', '7': 'pass' });
    expect(outcomes(report)).toEqual({
      'control pod': 'admitted',
      'control claim': 'admitted',
      ...Object.fromEntries(NEGATIVES.map((name) => [name, 'refused'])),
    });
    const admission = step(report, '0');
    // The caps come from the loaded templates.
    expect(admission.caps).toEqual({ cpu: '8', memory: '12Gi', storage: '20Gi' });
    for (const result of admission.cases as AdmissionCaseResult[]) {
      expect(result.pass).toBe(true);
      if (result.outcome === 'refused')
        expect(result.detail).toContain(`admission webhook "${POLICY_WEBHOOK}" denied the request`);
    }
    // Every case has its own fresh name, never the check's own sandbox.
    const names = (admission.cases as AdmissionCaseResult[]).map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(report.podName);
    expect(names).not.toContain(report.claimName);
    // All dry runs come first; the acquire's real creates follow.
    const sent = posts(c);
    const dry = sent.filter((r) => r.query === '?dryRun=All');
    expect(dry).toHaveLength(8);
    expect(sent.slice(0, 8)).toEqual(dry);
    expect(sent.slice(8).every((r) => r.query === '')).toBe(true);
    // The negatives change one property each, on the rendered objects.
    const body = (name: string) => dry.find((r) => r.body?.metadata?.name === name)!.body!;
    const cases = admission.cases as AdmissionCaseResult[];
    const named = (label: string) => body(cases.find((r) => r.case === label)!.name);
    const sandbox = (pod: NonNullable<(typeof dry)[number]['body']>) =>
      pod.spec.containers.find((x: { name: string }) => x.name === 'sandbox');
    expect(named('control pod').spec.runtimeClassName).toBe('gvisor');
    expect(named('pod without runtimeClassName').spec.runtimeClassName).toBeUndefined();
    // Each over-cap case is the smallest step above the cap: 1m CPU, 1 byte.
    expect(sandbox(named('pod over the CPU cap')).resources).toEqual({
      requests: { cpu: '2', memory: '4Gi' },
      limits: { cpu: '8001m', memory: '12Gi' },
    });
    expect(sandbox(named('pod over the memory cap')).resources).toEqual({
      requests: { cpu: '2', memory: '4Gi' },
      limits: { cpu: '8', memory: String(12 * 2 ** 30 + 1) },
    });
    expect(named('claim over the storage cap').spec.resources.requests.storage).toBe(
      String(20 * 2 ** 30 + 1),
    );
    expect(named('claim with a dataSource').spec.dataSource).toMatchObject({
      kind: 'PersistentVolumeClaim',
      name: expect.stringMatching(/^sandbox-ws-[0-9a-f]{16}$/),
    });
    // Nothing of the dry runs was stored.
    for (const name of names) {
      expect(c.kube.pods.has(name)).toBe(false);
      expect(c.kube.claims.has(name)).toBe(false);
    }
  });

  it('fails while the cluster admits every negative (audit only), and never acquires', async () => {
    const c = await start();
    const report = await check({ admission: true });
    expect(report.result).toBe('fail');
    expect(statuses(report)).toEqual({
      '0': 'fail',
      '1': 'not-run',
      '2': 'not-run',
      '3': 'not-run',
      '4': 'not-run',
      '5': 'not-run',
      '6': 'not-run',
      '6a': 'not-run',
      '7': 'pass',
    });
    expect(step(report, '1').detail).toBe('the admission step failed');
    for (const id of ['2', '3', '4', '5', '6', '6a'])
      expect(step(report, id).detail).toBe('no sandbox: step 0 failed');
    expect(outcomes(report)).toEqual({
      'control pod': 'admitted',
      'control claim': 'admitted',
      ...Object.fromEntries(NEGATIVES.map((name) => [name, 'admitted'])),
    });
    for (const name of NEGATIVES)
      expect(step(report, '0').detail).toContain(`${name}: admitted, expected refused`);
    expect(posts(c).every((r) => r.query === '?dryRun=All')).toBe(true);
    expect(c.kube.pods.size + c.kube.claims.size).toBe(0);
  });

  it('names the one negative the cluster wrongly admits', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy({ cpu: '16' });
    const report = await check({ admission: true });
    expect(step(report, '0')).toMatchObject({
      status: 'fail',
      detail: 'pod over the CPU cap: admitted, expected refused',
    });
    expect(step(report, '1').status).toBe('not-run');
  });

  it('fails when a cap was raised by the smallest step the API keeps', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy({
      cpu: '8001m',
      memory: String(12 * 2 ** 30 + 1),
      storage: String(20 * 2 ** 30 + 1),
    });
    const report = await check({ admission: true });
    expect(step(report, '0')).toMatchObject({
      status: 'fail',
      detail:
        'pod over the CPU cap: admitted, expected refused; ' +
        'pod over the memory cap: admitted, expected refused; ' +
        'claim over the storage cap: admitted, expected refused',
    });
  });

  it('fails when the cluster refuses a control', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy({ runtimeClass: 'another-runtime' });
    const report = await check({ admission: true });
    expect(outcomes(report)).toMatchObject({
      'control pod': 'refused',
      'control claim': 'admitted',
    });
    expect(step(report, '0').detail).toBe('control pod: refused, expected admitted');
    expect((step(report, '0').cases as AdmissionCaseResult[])[0]!.detail).toMatch(
      /^400 BadRequest: admission webhook ".+" denied the request: the pod must use another-runtime$/,
    );
  });

  it('tells an authorization error and a conflict apart from a refusal', async () => {
    const c = await start();
    c.kube.admission = sandboxPolicy();
    c.kube.inject({
      method: 'POST',
      path: /\/pods$/,
      status: 403,
      reason: 'Forbidden',
      message: RBAC,
      times: 99,
    });
    c.kube.inject({
      method: 'POST',
      path: /\/persistentvolumeclaims$/,
      status: 409,
      reason: 'AlreadyExists',
      message: 'persistentvolumeclaims "x" already exists',
    });
    const report = await check({ admission: true });
    expect(outcomes(report)).toEqual({
      'control pod': 'forbidden',
      'control claim': 'conflict',
      'pod without runtimeClassName': 'forbidden',
      'pod with a Secret volume not in the template': 'forbidden',
      'pod over the CPU cap': 'forbidden',
      'pod over the memory cap': 'forbidden',
      'claim over the storage cap': 'refused',
      'claim with a dataSource': 'refused',
    });
    expect(step(report, '0').detail).toContain(
      'pod without runtimeClassName: forbidden, expected refused',
    );
    const cases = step(report, '0').cases as AdmissionCaseResult[];
    expect(cases.find((r) => r.case === 'control pod')!.detail).toBe(`403 Forbidden: ${RBAC}`);
    expect(cases.find((r) => r.case === 'control claim')!.detail).toMatch(/^409 AlreadyExists: /);
    expect(step(report, '1').status).toBe('not-run');
  });

  it('fails without a provider that can send dry runs', async () => {
    const c = await start();
    const real = c.provider(settings().owner);
    const report = await check(
      { admission: true },
      {},
      {
        acquire: (id, signal) => real.acquire(id, signal),
        suspend: (id) => real.suspend(id),
        close: (id) => real.close(id),
        describe: (id) => real.describe(id),
      },
    );
    expect(step(report, '0')).toMatchObject({
      status: 'fail',
      detail: 'the sandbox provider cannot send dry runs',
    });
    expect(step(report, '7').status).toBe('pass');
  });
});

describe('admission outcomes', () => {
  it.each([
    [
      new KubeApiError(
        400,
        'BadRequest',
        'admission webhook "a.example.com" denied the request: no',
      ),
      'refused',
    ],
    [
      new KubeApiError(
        403,
        'Forbidden',
        'admission webhook "a.example.com" denied the request: no',
      ),
      'refused',
    ],
    [
      new KubeApiError(
        422,
        'Invalid',
        "ValidatingAdmissionPolicy 'sandbox' with binding 'sandbox' denied request: no",
      ),
      'refused',
    ],
    [
      new KubeApiError(
        403,
        'Forbidden',
        'pods is forbidden: User "u" cannot create resource "pods"',
      ),
      'forbidden',
    ],
    [new KubeApiError(401, 'Unauthorized', 'Unauthorized'), 'unauthenticated'],
    [new KubeApiError(409, 'AlreadyExists', 'pods "x" already exists'), 'conflict'],
    [
      new KubeApiError(422, 'Invalid', 'Pod "x" is invalid: spec.containers: Required value'),
      'error',
    ],
    [new KubeApiError(500, 'InternalError', 'failed calling webhook'), 'error'],
    [new Error('connect ECONNREFUSED 10.0.0.1:443'), 'unreachable'],
    [new Error('The operation was aborted due to timeout'), 'unreachable'],
  ])('%s is %s', (error, outcome) => {
    expect(classifyAdmission(error).outcome).toBe(outcome);
  });

  /** A quantity as `numerator/denominator` in base units, or null. */
  const exact = (value: unknown) => {
    const q = parseQuantity(value);
    return q === null ? null : `${q.numerator}/${q.denominator}`;
  };

  it.each([
    ['8', '8/1'],
    [4, '4/1'],
    ['500m', '500/1000'],
    ['1.5', '15/10'],
    ['.5', '5/10'],
    ['5.', '5/1'],
    ['+2', '2/1'],
    ['250000u', '250000/1000000'],
    ['100n', '100/1000000000'],
    ['1k', '1000/1'],
    ['20G', '20000000000/1'],
    ['1E', '1000000000000000000/1'],
    ['12Gi', `${12 * 2 ** 30}/1`],
    ['1.5Gi', `${15 * 2 ** 30}/10`],
    ['512Mi', `${512 * 2 ** 20}/1`],
    ['1Ei', `${2n ** 60n}/1`],
    // Decimal exponents, which a lone E (exa) is not.
    ['8e0', '8/1'],
    ['20e9', '20000000000/1'],
    ['1E3', '1000/1'],
    ['1.5e3', '15000/10'],
    ['8000e-3', '8000/1000'],
    ['1e+2', '100/1'],
  ])('reads the quantity %s exactly', (value, expected) => {
    expect(exact(value)).toBe(expected);
  });

  it.each([
    [undefined],
    [null],
    [''],
    ['abc'],
    ['8 '],
    ['8x'],
    ['1e'],
    ['1Gi3'],
    ['1.2.3'],
    ['.'],
    ['-1'],
    ['-500m'],
    ['1e100'],
    ['Gi'],
    [{ cpu: 8 }],
  ])('refuses %s as a cap', (value) => {
    expect(parseQuantity(value)).toBeNull();
  });

  it('builds the smallest quantity above each cap, in a form the API reads', () => {
    const q = (value: string) => parseQuantity(value)!;
    expect(overCpu(q('8'))).toBe('8001m');
    expect(overCpu(q('8e0'))).toBe('8001m');
    expect(overCpu(q('1500m'))).toBe('1501m');
    expect(overCpu(q('0.1'))).toBe('101m');
    // A cap finer than a millicore: the next whole millicore above it.
    expect(overCpu(q('1500500u'))).toBe('1501m');
    expect(overBytes(q('12Gi'))).toBe(String(12 * 2 ** 30 + 1));
    expect(overBytes(q('20e9'))).toBe('20000000001');
    expect(overBytes(q('1.5'))).toBe('2');
    expect(overBytes(q('1Ei'))).toBe(String(2n ** 60n + 1n));
    for (const value of [overCpu(q('0.1')), overBytes(q('1Ei'))])
      expect(parseQuantity(value)).not.toBeNull();
  });

  it('builds the over-cap cases from caps in exponent form', async () => {
    const sent: Record<string, unknown>[] = [];
    await runAdmissionStep(
      target(
        async (kind, body) => {
          sent.push(body);
          // The policy's caps are the template's, so only the over-cap cases fall outside them.
          await refuseUnder(
            sandboxPolicy({ runtimeClass: 'r', secrets: [], cpu: '8', memory: '20000000000' }),
          )(kind, body);
        },
        {
          spec: {
            runtimeClassName: 'r',
            containers: [
              { name: 'sandbox', resources: { limits: { cpu: '8e0', memory: '20e9' } } },
            ],
          },
        },
      ),
      signal,
    );
    const limits = sent.map(
      (body) =>
        (body as { spec: { containers?: { resources: { limits: unknown } }[] } }).spec
          .containers?.[0]?.resources.limits,
    );
    expect(limits).toContainEqual({ cpu: '8001m', memory: '20e9' });
    expect(limits).toContainEqual({ cpu: '8e0', memory: '20000000001' });
  });

  it('has a fixture policy that reads exponent forms and refuses what it cannot read', () => {
    const policy = sandboxPolicy({ runtimeClass: 'r', secrets: [], cpu: '8', memory: '12Gi' });
    const pod = (limits: Record<string, unknown>) => ({
      spec: { runtimeClassName: 'r', containers: [{ name: 'sandbox', resources: { limits } }] },
    });
    expect(policy('pods', pod({ cpu: '8e0', memory: '12Gi' }))).toBeNull();
    expect(policy('pods', pod({ cpu: '8', memory: '1.2e10' }))).toBeNull();
    expect(policy('pods', pod({ cpu: '8', memory: '20e9' }))).toMatch(/memory limit exceeds/);
    expect(policy('pods', pod({ cpu: '8001m', memory: '12Gi' }))).toMatch(/CPU limit exceeds/);
    for (const memory of [undefined, '', 'abc', '1e', '-1'])
      expect(policy('pods', pod({ cpu: '8', memory }))).toMatch(/not a readable quantity/);
    expect(
      policy('persistentvolumeclaims', { spec: { resources: { requests: { storage: '2e10' } } } }),
    ).toBeNull();
    expect(policy('persistentvolumeclaims', { spec: {} })).toMatch(/not a readable quantity/);
    expect(() => sandboxPolicy({ memory: '12 Gi' })).toThrow(/not a quantity/);
  });

  /** A target over the fixture templates that answers every dry run with `answer`. */
  function target(
    answer: (kind: string, body: Record<string, unknown>) => Promise<void>,
    pod: Record<string, unknown> = {
      metadata: { name: 'p' },
      spec: {
        runtimeClassName: 'r',
        containers: [{ name: 'sandbox', resources: { limits: { cpu: '8', memory: '12Gi' } } }],
      },
    },
  ): AdmissionTarget & { exists: ReturnType<typeof vi.fn> } {
    let n = 0;
    return {
      render: () => {
        n += 1;
        return {
          pod: { ...structuredClone(pod), metadata: { name: `pod-${n}` } },
          claim: {
            metadata: { name: `claim-${n}` },
            spec: { resources: { requests: { storage: '20Gi' } } },
          },
        };
      },
      dryRun: answer,
      exists: vi.fn(async () => false),
    };
  }
  const signal = new AbortController().signal;
  /** The StepFailure of a run that must fail. */
  async function failureOf(run: Promise<unknown>) {
    try {
      await run;
    } catch (error) {
      return error as Error & { data: { cases: AdmissionCaseResult[]; persisted?: string[] } };
    }
    throw new Error('the admission step passed');
  }
  /** The fixture policy over the target's objects: refuses exactly the negatives. */
  const refuseUnder =
    (policy: AdmissionPolicy) => async (kind: string, body: Record<string, unknown>) => {
      const refusal = policy(kind === 'pod' ? 'pods' : 'persistentvolumeclaims', body);
      if (refusal)
        throw new KubeApiError(
          400,
          'BadRequest',
          `admission webhook "w" denied the request: ${refusal}`,
        );
    };
  const refuseNegatives = refuseUnder(sandboxPolicy({ runtimeClass: 'r', secrets: [] }));

  it('reports a connection error for each case it hits', async () => {
    const failure = await failureOf(
      runAdmissionStep(
        target(async () => {
          throw new Error('connect ECONNREFUSED 10.0.0.1:443');
        }),
        signal,
      ),
    );
    expect(failure.data.cases.map((c) => c.outcome)).toEqual(Array(8).fill('unreachable'));
    expect(failure.message).toContain('control pod: unreachable, expected admitted');
    expect(failure.data.cases[0]!.detail).toBe('connect ECONNREFUSED 10.0.0.1:443');
  });

  it('fails a case the template gives no cap for, and never sends it', async () => {
    const sent: string[] = [];
    const failure = await failureOf(
      runAdmissionStep(
        target(
          async (kind, body) => {
            sent.push(String((body.metadata as { name: string }).name));
            await refuseNegatives(kind, body);
          },
          { spec: { runtimeClassName: 'r', containers: [{ name: 'sandbox' }] } },
        ),
        signal,
      ),
    );
    // The fixture policy fails closed on the missing limits, so it refuses the control too.
    expect(failure.message).toBe(
      'control pod: refused, expected admitted; ' +
        'pod over the CPU cap: error, expected refused; pod over the memory cap: error, expected refused',
    );
    expect(failure.data.cases.find((c) => c.case === 'pod over the CPU cap')).toMatchObject({
      name: '',
      detail:
        'the template sets no readable CPU limit on the sandbox container, the cap this case exceeds',
    });
    expect(sent).toHaveLength(6);
  });

  it('fails when it cannot read an admitted name back', async () => {
    const t = target(refuseNegatives);
    t.exists.mockImplementation(async (kind: string) => {
      if (kind === 'pod') throw new KubeApiError(403, 'Forbidden', 'get refused');
      return false;
    });
    const failure = await failureOf(runAdmissionStep(t, signal));
    expect(failure.message).toMatch(/^could not read back pod pod-\d+ \(get refused\)$/);
    expect(failure.data.cases.every((c) => c.pass)).toBe(true);
  });

  it('fails when a dry run left an object behind', async () => {
    const t = target(refuseNegatives);
    t.exists.mockImplementation(async (kind: string) => kind === 'claim');
    const failure = await failureOf(runAdmissionStep(t, signal));
    expect(failure.data.persisted).toEqual([expect.stringMatching(/^claim claim-\d+$/)]);
    expect(failure.message).toMatch(/^a dry run persisted claim claim-\d+; delete it by hand$/);
  });
});
