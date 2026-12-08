/**
 * `admin-cli sandbox-check`'s entry: its settings (the `SANDBOX_*` rules
 * without `CODING_MODE`, the `SANDBOX_CHECK_*` URLs, the owner), the
 * refusal report, the exit codes, and a whole run through the CLI with the
 * report on stdout and progress on stderr.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSandboxCheckCli, sandboxCheckSettings } from '../../src/bootstrap/sandbox-check.js';
import { DEVELOP_FIXTURE } from '../../src/infrastructure/sandbox/develop-fixture.js';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { checkCluster, type CheckCluster } from '../infrastructure/sandbox/check-cluster.js';
import {
  certificate,
  cleanupFixtures,
  egressProxy,
  freePorts,
  httpsOrigin,
} from '../infrastructure/sandbox/check-fixtures.js';
import { POD_YAML, PVC_YAML } from '../infrastructure/sandbox/template-fixtures.js';

const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

let dir: string;
let env: NodeJS.ProcessEnv;
let serviceAccountDir: string;
let cluster: CheckCluster | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-check-cli-'));
  fs.writeFileSync(path.join(dir, 'pod.yaml'), POD_YAML);
  fs.writeFileSync(path.join(dir, 'pvc.yaml'), PVC_YAML);
  serviceAccountDir = path.join(dir, 'sa');
  fs.mkdirSync(serviceAccountDir);
  fs.writeFileSync(path.join(serviceAccountDir, 'namespace'), 'agent-ns\n');
  // No CODING_MODE and no other agent setting: the check needs none.
  env = {
    SANDBOX_PROVIDER: 'kubernetes-pods',
    SUPPORT_AGENT_INSTANCE: 'instance-a',
    SANDBOX_IMAGE: 'registry.example.com/sandbox@sha256:0000',
    SANDBOX_TEMPLATE_FILE: path.join(dir, 'pod.yaml'),
    SANDBOX_CLAIM_TEMPLATE_FILE: path.join(dir, 'pvc.yaml'),
    SANDBOX_CHECK_ALLOWED_URL: 'https://allowed.example.com/',
    SANDBOX_CHECK_BLOCKED_URL: 'https://blocked.example.org/',
    SANDBOX_CHECK_DENIED_URLS: 'https://denied.example.org/, tcp://metadata.example.org:80',
    SUPPORT_AGENT_REVISION: 'rev-agent',
  };
});
afterEach(async () => {
  await cluster?.stop();
  cluster = undefined;
  await cleanupHarnesses();
  await cleanupFixtures();
  fs.rmSync(dir, { recursive: true, force: true });
});

const parse = (extra: NodeJS.ProcessEnv = {}) =>
  sandboxCheckSettings({ ...env, ...extra }, { serviceAccountDir });

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (l: string) => err.push(l) } };
}

describe('settings', () => {
  it('accepts the SANDBOX_* settings without CODING_MODE, and with it off', () => {
    const { config, check } = parse();
    expect(config.provider).toBe('kubernetes-pods');
    expect(check).toMatchObject({
      runtimeUrl: null,
      clusterUrl: null,
      registryImage: null,
      readyTimeoutSeconds: 300,
      commandTimeoutMs: 600_000,
      agentRevision: 'rev-agent',
    });
    expect(check.deniedUrls.map(String)).toEqual([
      'https://denied.example.org/',
      'tcp://metadata.example.org:80',
    ]);
    expect(parse({ CODING_MODE: 'off' }).check.owner).toMatch(/^instance-a-check-/);
  });

  it('runs under its own owner: the instance, -check- and a random suffix, a label value', () => {
    const a = parse().check.owner;
    const b = parse().check.owner;
    expect(a).toMatch(/^instance-a-check-[0-9a-f]{6}$/);
    expect(a).not.toBe(b);
    const long = parse({ SUPPORT_AGENT_INSTANCE: `${'x'.repeat(48)}--y${'z'.repeat(20)}` });
    expect(long.check.owner).toMatch(LABEL_VALUE);
    expect(long.check.owner.length).toBeLessThanOrEqual(63);
    expect(parse({ SANDBOX_CHECK_OWNER: 'deploy-canary' }).check.owner).toBe('deploy-canary');
    expect(() => parse({ SANDBOX_CHECK_OWNER: 'not a label' })).toThrow(
      'the sandbox owner must be a valid Kubernetes label value',
    );
    expect(() => parse({ SUPPORT_AGENT_INSTANCE: '' })).toThrow(
      'SANDBOX_CHECK_OWNER or SUPPORT_AGENT_INSTANCE required',
    );
    expect(parse({ SUPPORT_AGENT_INSTANCE: '', SANDBOX_CHECK_OWNER: 'c' }).check.owner).toBe('c');
  });

  it('reads the optional URLs and the registry image', () => {
    expect(parse().check.npmRegistry).toBeNull();
    const { check } = parse({
      SANDBOX_CHECK_RUNTIME_URL: 'https://shop.example.com/health',
      SANDBOX_CHECK_CLUSTER_URL: 'http://api.ns.svc.cluster.local:8080/',
      SANDBOX_CHECK_REGISTRY_IMAGE: 'registry.example.com/team/app@sha256:abcd',
      SANDBOX_CHECK_NPM_REGISTRY: 'https://npm.example.com/repository/npm/',
    });
    expect(check.npmRegistry?.href).toBe('https://npm.example.com/repository/npm/');
    expect(check.runtimeUrl?.host).toBe('shop.example.com');
    expect(check.clusterUrl?.port).toBe('8080');
    expect(check.registryImage).toBe('registry.example.com/team/app@sha256:abcd');
  });

  it.each([
    [{ SANDBOX_PROVIDER: '' }, 'SANDBOX_PROVIDER required'],
    [{ SANDBOX_PROVIDER: 'static' }, 'sandbox-check needs SANDBOX_PROVIDER=kubernetes-pods'],
    [{ SANDBOX_IMAGE: '' }, 'SANDBOX_IMAGE required'],
    [{ SANDBOX_CHECK_ALLOWED_URL: '' }, 'SANDBOX_CHECK_ALLOWED_URL required'],
    [{ SANDBOX_CHECK_ALLOWED_URL: 'http://allowed.example.com/' }, 'must be https://'],
    [
      { SANDBOX_CHECK_BLOCKED_URL: 'https://user:hunter2@blocked.example.org/' },
      'SANDBOX_CHECK_BLOCKED_URL must not carry credentials',
    ],
    [{ SANDBOX_CHECK_DENIED_URLS: ' , ' }, 'SANDBOX_CHECK_DENIED_URLS required'],
    [
      { SANDBOX_CHECK_DENIED_URLS: 'https://a.example.org/,tcp://b.example.org' },
      'SANDBOX_CHECK_DENIED_URLS entry 2: a tcp:// entry is tcp://host:port',
    ],
    [{ SANDBOX_CHECK_DENIED_URLS: 'ftp://a.example.org/' }, 'entry 1 must be http:// or https://'],
    [{ SANDBOX_CHECK_RUNTIME_URL: 'not a url' }, 'SANDBOX_CHECK_RUNTIME_URL must be a URL'],
    [{ SANDBOX_CHECK_NPM_REGISTRY: 'http://npm.example.com/' }, 'must be https://'],
    [
      { SANDBOX_CHECK_NPM_REGISTRY: 'https://user:hunter2@npm.example.com/' },
      'SANDBOX_CHECK_NPM_REGISTRY must not carry credentials',
    ],
    [
      { SANDBOX_CHECK_REGISTRY_IMAGE: 'image; rm -rf /' },
      'SANDBOX_CHECK_REGISTRY_IMAGE must be an image reference',
    ],
  ])('refuses %o', (extra, reason) => {
    let message = '';
    try {
      parse(extra);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(reason);
    expect(message).not.toContain('hunter2');
  });
});

describe('the command', () => {
  it('refuses missing settings with a JSON report and exit 1, without a stack', async () => {
    const { out, err, io: streams } = io();
    expect(await runSandboxCheckCli([], {}, streams)).toBe(1);
    expect(err).toEqual(['sandbox-check: refused: SANDBOX_PROVIDER required']);
    const report = JSON.parse(out.join('\n'));
    expect(report).toEqual({
      owner: null,
      podName: null,
      claimName: null,
      nodeName: null,
      agentRevision: 'unknown',
      sandboxRevision: null,
      steps: [
        {
          step: 'settings',
          name: 'settings',
          status: 'fail',
          ms: 0,
          detail: 'SANDBOX_PROVIDER required',
        },
      ],
      result: 'fail',
    });
  });

  it('refuses to run outside a pod without a Kubernetes connection', async () => {
    const { out, err, io: streams } = io();
    expect(await runSandboxCheckCli([], env, streams, { serviceAccountDir })).toBe(1);
    expect(err).toEqual([
      'sandbox-check: refused: no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset',
    ]);
    expect(JSON.parse(out.join('\n')).steps[0]).toMatchObject({
      step: 'connection',
      status: 'fail',
    });
  });

  it.each([['--bogus'], ['--develop', 'extra'], ['--develop=yes']])(
    'answers the usage error %o with 64',
    async (...argv) => {
      const { out, err, io: streams } = io();
      expect(await runSandboxCheckCli(argv, env, streams)).toBe(64);
      expect(out).toEqual([]);
      expect(err).toEqual(['sandbox-check: usage: admin-cli sandbox-check [--develop]']);
    },
  );

  it('refuses --develop like the base level without a Kubernetes connection', async () => {
    const { out, err, io: streams } = io();
    expect(await runSandboxCheckCli(['--develop'], env, streams, { serviceAccountDir })).toBe(1);
    expect(err).toEqual([
      'sandbox-check: refused: no Kubernetes connection: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset',
    ]);
    expect(JSON.parse(out.join('\n')).steps).toHaveLength(1);
  });

  it('runs every step without CODING_MODE: report on stdout, progress on stderr, exit 0', async () => {
    const cert = certificate(['allowed.example.com']);
    const egress = await egressProxy({
      build: ['allowed.example.com'],
      routes: { 'allowed.example.com': await httpsOrigin(cert, 200) },
    });
    cluster = await checkCluster({
      proxy: egress,
      ca: cert.file,
      dns: {
        'allowed.example.com': '10.255.255.1',
        'denied.example.org': '10.255.255.2',
        'metadata.example.org': '10.255.255.3',
      },
    });
    const { out, err, io: streams } = io();
    let storageDir = '';
    const code = await runSandboxCheckCli([], env, streams, {
      serviceAccountDir,
      provider: (config, dir) => {
        storageDir = dir;
        expect(config.owner).toMatch(/^instance-a-check-[0-9a-f]{6}$/);
        return cluster!.provider(config.owner);
      },
      options: { connectTimeoutMs: 300, answerTimeoutMs: 3000, pollMs: 50, watchMs: 20 },
    });
    expect(code, out.join('\n')).toBe(0);
    expect(out).toHaveLength(1);
    const text = out[0]!;
    // One JSON document; the header first, then one line per step.
    const report = JSON.parse(text);
    expect(Object.keys(report)).toEqual([
      'owner',
      'podName',
      'claimName',
      'nodeName',
      'agentRevision',
      'sandboxRevision',
      'steps',
      'result',
    ]);
    expect(report).toMatchObject({ agentRevision: 'rev-agent', result: 'pass' });
    const lines = text.split('\n');
    const stepLines = lines.filter((line) => line.startsWith('    {"step":'));
    expect(stepLines).toHaveLength(report.steps.length);
    expect(err[0]).toBe(`sandbox-check: owner ${report.owner}`);
    for (const { step, name, status } of report.steps) {
      expect(err.join('\n')).toContain(`sandbox-check: step ${step} ${name}: ${status}`);
    }
    // The temp record store (it held the daemon token) is gone.
    expect(fs.existsSync(storageDir)).toBe(false);
    expect(cluster.kube.pods.size + cluster.kube.claims.size).toBe(0);
  });

  it('runs the develop level with --develop: its steps between 6 and 6a', async () => {
    const cert = certificate(['allowed.example.com']);
    const egress = await egressProxy({
      build: ['allowed.example.com'],
      routes: { 'allowed.example.com': await httpsOrigin(cert, 200) },
    });
    cluster = await checkCluster({
      proxy: egress,
      ca: cert.file,
      dns: {
        'allowed.example.com': '10.255.255.1',
        'denied.example.org': '10.255.255.2',
        'metadata.example.org': '10.255.255.3',
      },
    });
    // No dependency (npm ci offline) and ports free here; the steps are the develop tests'.
    const [web, api] = await freePorts(2);
    const lock = JSON.parse(DEVELOP_FIXTURE['package-lock.json']!);
    lock.packages = { '': { name: lock.name, version: lock.version } };
    const fixture = {
      ...DEVELOP_FIXTURE,
      'package.json': JSON.stringify({ name: lock.name, version: lock.version, private: true }),
      'package-lock.json': JSON.stringify(lock),
      'uses-dependency.cjs': "console.log('sandbox-check dependency ok');\n",
      'compose.yaml': DEVELOP_FIXTURE['compose.yaml']!.replaceAll('24780', String(web)).replaceAll(
        '24781',
        String(api),
      ),
    };
    const { out, err, io: streams } = io();
    const code = await runSandboxCheckCli(['--develop'], env, streams, {
      serviceAccountDir,
      provider: (config) => cluster!.provider(config.owner),
      options: {
        connectTimeoutMs: 300,
        answerTimeoutMs: 3000,
        pollMs: 50,
        watchMs: 20,
        developFixture: fixture,
        longCommandSeconds: 1,
      },
    });
    expect(code, out.join('\n')).toBe(0);
    const report = JSON.parse(out[0]!);
    expect(report.steps.map((s: { step: string }) => s.step)).toEqual([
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
    ]);
    expect(err[0]).toBe(`sandbox-check: owner ${report.owner}, develop level`);
    // The optional settings are unset: registry (5) and the Compose service's call (d6) skip.
    const steps: { step: string; status: string }[] = report.steps;
    expect(steps.filter((s) => s.status === 'skipped').map((s) => s.step)).toEqual(['5', 'd6']);
    expect(cluster.kube.pods.size + cluster.kube.claims.size).toBe(0);
  });
});
