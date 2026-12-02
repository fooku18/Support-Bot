/**
 * `sandbox-check --develop` (handover section 8a, develop level) at T1: the
 * Kubernetes provider over the fake API, the real daemon behind every pod,
 * the real egress proxy, the agent's mirror and the real Compose override
 * generator. Containers and Compose stacks of the check's imported image run
 * as host processes (`check-docker.mjs`); `npm ci` is the real npm through
 * the proxy against a local registry; the git dependency is a real bundle
 * cloned with the real git through the daemon's URL rewrite. What gVisor,
 * real Docker and Compose, Chromium and the cluster add is the staging
 * check's (handover section 6, PR B2).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SANDBOX_VIDEO_MAX_BYTES } from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses } from '../../../../sandbox/test/helpers.js';
import {
  DEFAULT_LONG_COMMAND_SECONDS,
  DEFAULT_SILENT_BOUND_MS,
} from '../../../src/infrastructure/sandbox/develop-check.js';
import { DEVELOP_FIXTURE } from '../../../src/infrastructure/sandbox/develop-fixture.js';
import {
  formatReport,
  runSandboxCheck,
  type CheckOptions,
  type CheckReport,
  type CheckSettings,
  type StepReport,
} from '../../../src/infrastructure/sandbox/self-check.js';
import { checkCluster, type CheckCluster } from './check-cluster.js';
import {
  certificate,
  cleanupFixtures,
  closedPort,
  egressProxy,
  freePort,
  httpServer,
  httpsFiles,
  httpsOrigin,
  tempDir,
  type Certificate,
} from './check-fixtures.js';

const REGISTRIES = ['registry.npmjs.org', 'registry.example.com'];
const DNS = {
  'allowed.example.com': '10.255.255.1',
  'denied.example.org': '10.255.255.2',
  'cluster.example.org': '127.0.0.1',
};
const ORDER = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  'd1',
  'd2',
  'd3',
  'd4',
  'd5',
  'd6',
  'd7',
  'd8',
  'd9',
  'd10',
  'd11',
  '6a',
  '7',
];

let cert: Certificate;
let allowed: number;
let clusterPort: number;
let tarball: Buffer;
let cluster: CheckCluster | undefined;

/** A tiny package as npm packs it: `package/` with a manifest and its code. */
function packTarball(): Buffer {
  const dir = tempDir('check-package-');
  fs.mkdirSync(path.join(dir, 'package'));
  fs.writeFileSync(
    path.join(dir, 'package', 'package.json'),
    JSON.stringify({ name: 'check-dep', version: '1.0.0', main: 'index.js', license: 'MIT' }),
  );
  fs.writeFileSync(path.join(dir, 'package', 'index.js'), 'module.exports = () => 42;\n');
  execFileSync('tar', ['-czf', path.join(dir, 'check-dep.tgz'), '-C', dir, 'package']);
  return fs.readFileSync(path.join(dir, 'check-dep.tgz'));
}

beforeAll(async () => {
  cert = certificate(['allowed.example.com', ...REGISTRIES]);
  allowed = await httpsOrigin(cert, 200);
  clusterPort = await httpServer(200);
  tarball = packTarball();
});
afterAll(cleanupFixtures);
afterEach(async () => {
  await cluster?.stop();
  cluster = undefined;
  await cleanupHarnesses();
});

/**
 * The shipped fixture with the test's package (the public one would need the
 * real registry) and ports free on this host. `edit` changes files further.
 */
async function testFixture(
  edit: (files: Record<string, string>) => void = () => undefined,
): Promise<Record<string, string>> {
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  const lock = JSON.parse(DEVELOP_FIXTURE['package-lock.json']!);
  lock.packages[''].dependencies = { 'check-dep': '1.0.0' };
  lock.packages['node_modules/check-dep'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/check-dep/-/check-dep-1.0.0.tgz',
    integrity,
    license: 'MIT',
  };
  delete lock.packages['node_modules/ms'];
  const manifest = JSON.parse(DEVELOP_FIXTURE['package.json']!);
  manifest.dependencies = { 'check-dep': '1.0.0' };
  const [web, api] = [await freePort(), await freePort()];
  const files: Record<string, string> = {
    ...DEVELOP_FIXTURE,
    'package.json': JSON.stringify(manifest, null, 2),
    'package-lock.json': JSON.stringify(lock, null, 2),
    'uses-dependency.cjs': DEVELOP_FIXTURE['uses-dependency.cjs']!.replace(
      "const ms = require('ms');",
      "const ms = () => require('check-dep')();",
    ),
    'compose.yaml': DEVELOP_FIXTURE['compose.yaml']!.replaceAll('24780', String(web)).replaceAll(
      '24781',
      String(api),
    ),
  };
  edit(files);
  return files;
}

async function start(
  options: {
    docker?: Parameters<typeof checkCluster>[0]['docker'];
    videoBytes?: number;
    failFirst?: number;
  } = {},
) {
  const registry = await httpsFiles(
    cert,
    { '/check-dep/-/check-dep-1.0.0.tgz': tarball },
    { failFirst: options.failFirst },
  );
  const proxy = await egressProxy({
    build: ['allowed.example.com', ...REGISTRIES],
    routes: {
      'allowed.example.com': allowed,
      'registry.npmjs.org': registry,
      'registry.example.com': registry,
    },
  });
  cluster = await checkCluster({
    proxy,
    ca: cert.file,
    dns: DNS,
    docker: options.docker,
    videoBytes: options.videoBytes,
  });
  return cluster;
}

function settings(overrides: Partial<CheckSettings> = {}): CheckSettings {
  return {
    owner: 'fixture-check-d3v3l0',
    allowedUrl: new URL('https://allowed.example.com/v1/ping?token=query-secret'),
    blockedUrl: new URL('https://blocked.example.org/'),
    runtimeUrl: null,
    deniedUrls: [new URL('https://denied.example.org/')],
    clusterUrl: new URL(`http://cluster.example.org:${clusterPort}/healthz`),
    registryImage: null,
    readyTimeoutSeconds: 300,
    commandTimeoutMs: 120_000,
    agentRevision: 'rev-agent',
    ...overrides,
  };
}

async function develop(
  overrides: Partial<CheckSettings> = {},
  options: CheckOptions = {},
): Promise<CheckReport> {
  return runSandboxCheck(cluster!.provider(settings(overrides).owner), settings(overrides), {
    connectTimeoutMs: 300,
    answerTimeoutMs: 3000,
    pollMs: 50,
    watchMs: 20,
    develop: true,
    developFixture: options.developFixture ?? (await testFixture()),
    longCommandSeconds: 1,
    ...options,
  });
}

const step = (report: CheckReport, id: string) =>
  report.steps.find((s) => s.step === id) as StepReport;
const statuses = (report: CheckReport) =>
  Object.fromEntries(report.steps.map((s) => [s.step, s.status]));
const closed = (c: CheckCluster, report: CheckReport) => {
  expect(step(report, '7').status).toBe('pass');
  expect([...c.kube.pods.keys(), ...c.kube.claims.keys()]).not.toContain(report.podName);
  expect([...c.kube.claims.keys()]).not.toContain(report.claimName);
};

describe('the develop level', () => {
  it('passes every develop step between step 6 and 6a, one entry each, and closes', async () => {
    const c = await start();
    const report = await develop();
    expect(report.result, formatReport(report)).toBe('pass');
    expect(report.steps.map((s) => s.step)).toEqual(ORDER);
    expect(report.steps.map((s) => s.name).slice(6, 17)).toEqual([
      'mirror',
      'npm-ci',
      'image',
      'compose-up',
      'compose-screenshot',
      'compose-cluster',
      'video',
      'compose-down',
      'docker-run-proxy',
      'git-dependency',
      'long-command',
    ]);
    for (const entry of report.steps) expect(entry.ms).toEqual(expect.any(Number));
    expect(step(report, 'd1')).toMatchObject({
      files: Object.keys(DEVELOP_FIXTURE).length,
      changed: 1,
      changedFiles: ['README.md'],
    });
    expect(step(report, 'd2')).toMatchObject({ retried: false, registry: 'default' });
    expect(step(report, 'd3')).toMatchObject({
      image: expect.stringMatching(/^sandbox-check\/develop:[0-9a-f]{16}$/),
      node: process.version,
    });
    expect(step(report, 'd4')).toMatchObject({
      // Stored by the daemon outside the checkout, under the stack's project name.
      override: expect.stringMatching(
        /\/\.sandbox\/compose-overrides\/sandbox-check-[0-9a-f]{16}\.yml$/,
      ),
      services: [
        { name: 'api', port: expect.any(Number) },
        { name: 'web', port: expect.any(Number) },
      ],
      extraHosts: ['api', 'web'],
      unanalysed: 0,
    });
    expect(step(report, 'd5')).toMatchObject({
      bytes: expect.any(Number),
      media: expect.stringMatching(/^screenshot-.*\.png$/),
    });
    expect(step(report, 'd6')).toMatchObject({
      service: 'api',
      checks: [
        {
          via: 'direct',
          target: `cluster.example.org:${clusterPort}`,
          expect: 'reachable',
          pass: true,
          detail: 'connected, answered HTTP 200',
        },
      ],
    });
    expect(step(report, 'd7')).toMatchObject({
      seconds: 3,
      bytes: 4096,
      media: expect.stringMatching(/^video-.*\.mp4$/),
    });
    expect(step(report, 'd9')).toMatchObject({
      checks: [
        {
          via: 'proxy',
          target: 'allowed.example.com:443',
          expect: 'success',
          pass: true,
          detail: 'origin answered 200',
        },
      ],
    });
    expect(step(report, 'd10')).toMatchObject({
      url: 'git@git.sandbox-check.invalid:sandbox-check/dependency.git',
      head: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(step(report, 'd11')).toMatchObject({ seconds: 1, polls: expect.any(Number) });
    expect(step(report, 'd11').elapsedMs).toBeGreaterThanOrEqual(1000);
    // 6a suspends and resumes with the develop state on the claim.
    expect(step(report, '6a').status).toBe('pass');
    // The image was built from the sandbox's own tools, with a resolver config.
    const [image] = Object.values(c.importedImages());
    const entries = image!.entries.map((entry) => entry.replace(/^\.\//, ''));
    expect(entries).toContain('etc/nsswitch.conf');
    for (const tool of ['/node', '/git', '/git-upload-pack', 'bin/sh'])
      expect(entries.some((entry) => entry.endsWith(tool))).toBe(true);
    // No secret and no full URL in the report.
    const text = formatReport(report);
    expect(text).not.toContain('query-secret');
    expect(text).not.toContain('/healthz');
    closed(c, report);
  });

  it('passes the defaults: a long command over five minutes, a 30 s poll bound', async () => {
    expect(DEFAULT_LONG_COMMAND_SECONDS).toBeGreaterThan(300);
    expect(DEFAULT_SILENT_BOUND_MS).toBe(30_000);
    // Without an override the check starts a command of that length.
    const c = await start();
    const controller = new AbortController();
    const lines: string[] = [];
    const report = await develop(
      {},
      {
        longCommandSeconds: undefined,
        signal: controller.signal,
        progress: (line) => {
          lines.push(line);
          if (line.startsWith('sandbox-check: step d11 long-command: a '))
            setTimeout(() => controller.abort(new Error('interrupted by SIGTERM')), 200);
        },
      },
    );
    expect(lines).toContain(
      `sandbox-check: step d11 long-command: a ${DEFAULT_LONG_COMMAND_SECONDS} s command, polled every 50 ms`,
    );
    expect(step(report, 'd11')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('interrupted by SIGTERM'),
    });
    expect(statuses(report)).toMatchObject({ '6a': 'not-run', '7': 'pass' });
    closed(c, report);
  });

  it('uses SANDBOX_CHECK_NPM_REGISTRY for npm ci', async () => {
    await start();
    const report = await develop({ npmRegistry: new URL('https://registry.example.com/') });
    expect(step(report, 'd2')).toMatchObject({ status: 'pass', registry: 'configured' });
  });

  it('skips the call from a Compose service without SANDBOX_CHECK_CLUSTER_URL', async () => {
    await start();
    const report = await develop({ clusterUrl: null });
    expect(report.result, formatReport(report)).toBe('pass');
    expect(step(report, 'd6')).toMatchObject({
      status: 'skipped',
      detail: 'SANDBOX_CHECK_CLUSTER_URL is not set',
    });
  });

  it('retries a failed npm ci once', async () => {
    await start({ failFirst: 1 });
    const report = await develop();
    expect(step(report, 'd2')).toMatchObject({ status: 'pass', retried: true });
  });
});

describe('a failing develop step fails and the close still runs', () => {
  it('d1: an ignored file that comes back', async () => {
    const c = await start();
    const report = await develop(
      {},
      {
        developFixture: await testFixture((files) => {
          files['.gitignore'] = 'node_modules/\n';
        }),
      },
    );
    expect(step(report, 'd1')).toMatchObject({
      status: 'fail',
      detail: 'the ignored file .env came back',
    });
    // The checkout is there: the other steps still run.
    expect(step(report, 'd2').status).toBe('pass');
    expect(report.result).toBe('fail');
    closed(c, report);
  });

  it('d2: a package whose integrity does not match, after one retry', async () => {
    const c = await start();
    const report = await develop(
      {},
      {
        developFixture: await testFixture((files) => {
          files['package-lock.json'] = files['package-lock.json']!.replace(
            /"integrity": "sha512-[^"]+"/,
            `"integrity": "sha512-${Buffer.alloc(64).toString('base64')}"`,
          );
        }),
      },
    );
    expect(step(report, 'd2')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^npm ci failed twice \(exit 1\): .*but got sha512-/s),
    });
    closed(c, report);
  });

  it('d4: a service name that does not resolve without extra_hosts; the stack still goes down', async () => {
    const c = await start({ docker: { ignoreExtraHosts: true } });
    const report = await develop();
    expect(step(report, 'd4')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(
        /^web did not reach api by its service name: .*api unreachable: ENOTFOUND/,
      ),
    });
    expect(statuses(report)).toMatchObject({
      d5: 'not-run',
      d6: 'not-run',
      d7: 'not-run',
      d8: 'pass',
      d9: 'pass',
    });
    expect(step(report, 'd5').detail).toBe('the fixture stack is not up (step d4 failed)');
    closed(c, report);
  });

  it('d6: an in-cluster service the Compose service cannot reach', async () => {
    const port = await closedPort();
    const c = await start();
    const report = await develop({ clusterUrl: new URL(`tcp://cluster.example.org:${port}`) });
    expect(step(report, 'd6')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(`cluster.example.org:${port}: no TCP connection`),
    });
    closed(c, report);
  });

  it('d7: a video above the bound', async () => {
    const c = await start({ videoBytes: SANDBOX_VIDEO_MAX_BYTES + 1 });
    const report = await develop();
    expect(step(report, 'd7')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('too-large'),
    });
    closed(c, report);
  });

  it('d9: a plain docker run without the proxy', async () => {
    const c = await start({ docker: { noProxyConfig: true } });
    const report = await develop();
    expect(step(report, 'd9')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^the container has no proxy variable; allowed\.example\.com/),
    });
    closed(c, report);
  });

  it('d10: a clone that does not resolve to the bundle', async () => {
    const c = await start();
    // The daemon never gets the bundle, but the check is told it did.
    c.intercept = async (method, route) =>
      method === 'PUT' && route.startsWith('/v1/git-deps/')
        ? {
            status: 200,
            body: `${JSON.stringify({
              result: {
                repository: '/workspace/.git-deps/x.git',
                urls: ['git@git.sandbox-check.invalid:sandbox-check/dependency.git'],
              },
            })}\n`,
          }
        : null;
    const report = await develop();
    expect(step(report, 'd10')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(
        /^the clone of git@git\.sandbox-check\.invalid:sandbox-check\/dependency\.git inside docker run did not resolve to the bundle \(exit [1-9]/,
      ),
    });
    closed(c, report);
  });

  it('d11: a poll of the long command that stays silent too long', async () => {
    const c = await start();
    let longCommand = false;
    c.intercept = async (method, route) => {
      if (longCommand && method === 'GET' && route.startsWith('/v1/processes/'))
        await new Promise((resolve) => setTimeout(resolve, 400));
      return null;
    };
    const report = await develop(
      {},
      {
        longCommandSeconds: 2,
        silentBoundMs: 300,
        progress: (line) => {
          if (line.startsWith('sandbox-check: step d11 long-command: a ')) longCommand = true;
        },
      },
    );
    expect(step(report, 'd11')).toMatchObject({
      status: 'fail',
      detail: expect.stringMatching(/^a poll was silent for \d+ ms \(bound 300 ms\)$/),
      polls: 1,
    });
    // The command was stopped, and the remaining steps and the close ran.
    expect(statuses(report)).toMatchObject({ '6a': 'pass', '7': 'pass' });
    closed(c, report);
  });

  it('marks the develop steps not run when step 1 fails, and closes', async () => {
    const c = await start();
    c.kube.podScripts.push(
      { nodeName: 'node-a', failAt: 4000, statusReason: 'Evicted' },
      { nodeName: 'node-b', failAt: 4000, statusReason: 'Evicted' },
    );
    const report = await develop();
    expect(report.steps.map((s) => s.step)).toEqual(ORDER);
    for (const id of ORDER.filter((id) => id.startsWith('d')))
      expect(step(report, id)).toMatchObject({
        status: 'not-run',
        detail: 'no sandbox: step 1 failed',
      });
    closed(c, report);
  });
});
