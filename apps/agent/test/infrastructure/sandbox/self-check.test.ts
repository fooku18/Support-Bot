/**
 * `sandbox-check`'s steps (handover section 8a, base level) end to end at T1:
 * the Kubernetes provider over the fake API, the real sandbox daemon behind
 * every pod, the real egress proxy in sandbox mode (and a stub proxy), TLS
 * origins and local ports, and the probes run inside the "sandbox" as plain
 * Node. What a real cluster, gVisor or Docker adds is the staging check's.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { checkCluster, type CheckCluster } from './check-cluster.js';
import {
  certificate,
  cleanupFixtures,
  closedPort,
  egressProxy,
  httpServer,
  httpsOrigin,
  stubProxy,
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
  it('passes every step and closes, reporting names, node, revisions and times', async () => {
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
      protocol: 1,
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
  });

  it('probes through the proxy and direct, and reports targets without secrets', async () => {
    const c = await start();
    const report = await check();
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

  it('runs the direct probes with noProxy and the proxied ones with the proxy', async () => {
    const c = await start();
    const report = await check();
    expect(report.result).toBe('pass');
    // Every probe command went through the daemon's process API.
    expect(c.daemonRequests.filter((r) => r.includes('POST /v1/processes')).length).toBeGreaterThan(
      5,
    );
  });

  it('builds an image to keep when no registry image is set (step 5 skipped)', async () => {
    await start();
    const report = await check({ registryImage: null });
    expect(report.result, formatReport(report)).toBe('pass');
    expect(step(report, '5')).toMatchObject({
      status: 'skipped',
      detail: 'SANDBOX_CHECK_REGISTRY_IMAGE is not set',
    });
    expect(step(report, '6a')).toMatchObject({ image: 'built' });
  });

  it('runs without the optional runtime and cluster URLs', async () => {
    await start();
    const report = await check({ runtimeUrl: null, clusterUrl: null });
    expect(report.result).toBe('pass');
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

  it('fails a denied host that does not resolve (the DNS control)', async () => {
    await start();
    const report = await check({ deniedUrls: [new URL('https://gone.example.org/')] });
    expect(step(report, '4')).toMatchObject({
      status: 'fail',
      detail:
        'direct gone.example.org:443: DNS control failed: gone.example.org does not resolve (ENOTFOUND)',
    });
  });

  it('fails a runtime URL on a proxy 403 as unreachable through the proxy', async () => {
    await start();
    const report = await check({ runtimeUrl: new URL('https://unlisted.example.com/') });
    expect(step(report, '3')).toMatchObject({
      status: 'fail',
      detail:
        'proxy unlisted.example.com:443: runtime host unreachable through the proxy ' +
        '(proxy answered 403 Forbidden (egress denied unlisted.example.com:443))',
    });
  });

  it('fails the blocked URL when the 403 is not the proxy refusal', async () => {
    const stub = await stubProxy(['HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n']);
    await start(stub);
    const report = await check({ runtimeUrl: null });
    expect(step(report, '3').status).toBe('fail');
    expect(step(report, '3').detail).toContain(
      "proxy blocked.example.org:443: not the proxy's own refusal: 403 Forbidden",
    );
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
    for (const list of c.kube.requests.filter(
      (r) => r.method === 'GET' && /\/(pods|persistentvolumeclaims)\?/.test(r.path),
    ))
      expect(decodeURIComponent(list.path)).toContain(
        'support-agent/sandbox-owner=fixture-check-a1b2c3',
      );
  });

  it('reports a closed port as unreachable without a proxy', async () => {
    const port = await closedPort();
    await start();
    const report = await check({ deniedUrls: [new URL(`tcp://cluster.example.org:${port}`)] });
    expect(step(report, '4').status).toBe('pass');
  });
});
