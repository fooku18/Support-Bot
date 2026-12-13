/**
 * `admin-cli sandbox-check`: with `SANDBOX_CHECK_ADMISSION=on` first the
 * admission step 0 (dry runs only, `admission-check.ts`; acquire runs only
 * after it passed), then one sandbox under the check's own owner and a
 * fresh random workspace id, the base steps 1–6, with `develop` the develop
 * level's steps d1–d11 (`develop-check.ts`), then suspend and resume (6a) and a
 * close (7) that always runs, also after a failed step or an interrupt. The
 * develop steps come after step 6 and before 6a, so the suspend and resume also
 * carry their state and the close stays last.
 *
 * Owner isolation: the check never lists, reaps or deletes anything but its
 * own workspace's pod and claim. It never calls the provider's `reconcile`
 * or `sweep` (they reap own-owner objects without a record, and the check's
 * record store is a temp dir), only `acquire`, `suspend`, `close` and
 * `describe` for its one workspace id, and step 0's dry runs of fresh names.
 *
 * The report names objects, nodes, revisions, durations and `host:port`
 * targets; never the daemon token, the endpoint or a full URL.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_PROTOCOL, SENTINEL_IMAGE } from '../../../../sandbox/src/protocol.js';
import { DaemonClient, type ExecResult, type StartProcessRequest } from './daemon-client.js';
import type { AccessCheck } from './kube-client.js';
import type { SandboxObjects } from './kubernetes-pods.js';
import {
  parseProbeOutput,
  probeCommand,
  probeTarget,
  type Probe,
  type ProbeOutput,
  type ProbeResult,
} from './probes.js';
import { runAdmissionStep, type AdmissionTarget } from './admission-check.js';
import { errorText, safeText, StepFailure } from './check-failure.js';
import { developSteps } from './develop-check.js';
import { SandboxError, type SandboxHandle } from './provider.js';
import { claimName, podName } from './templates.js';

/** What the check needs from a provider: one workspace's lifecycle and objects. */
export interface CheckProvider {
  acquire(workspaceId: string, signal?: AbortSignal): Promise<SandboxHandle>;
  suspend(workspaceId: string): Promise<void>;
  close(workspaceId: string): Promise<void>;
  describe(workspaceId: string): Promise<SandboxObjects>;
  /** The service account's missing verbs (`SelfSubjectAccessReview`). */
  deniedAccess?(): Promise<AccessCheck[]>;
  /** Step 0's dry runs; only the Kubernetes provider has them. */
  admissionTarget?(): AdmissionTarget;
}

/** The validated `SANDBOX_CHECK_*` settings (see `bootstrap/sandbox-check.ts`). */
export interface CheckSettings {
  owner: string;
  allowedUrl: URL;
  blockedUrl: URL;
  runtimeUrl: URL | null;
  deniedUrls: URL[];
  clusterUrl: URL | null;
  registryImage: string | null;
  readyTimeoutSeconds: number;
  commandTimeoutMs: number;
  /** The agent image's source commit (`SUPPORT_AGENT_REVISION`). */
  agentRevision: string;
  /** `--develop`: the registry `npm ci` uses instead of npm's default. */
  npmRegistry?: URL | null;
  /** `SANDBOX_CHECK_ADMISSION=on`: run step 0, the cluster's admission proof. */
  admission: boolean;
}

export interface CheckOptions {
  /** Default: 32 random bytes, hex. Tests only. */
  workspaceId?: string;
  /** "Unreachable": no TCP connection within this long (5 s). */
  connectTimeoutMs?: number;
  /** A probe through the proxy gets this long for its answer (30 s). */
  answerTimeoutMs?: number;
  /** Command and port poll interval. */
  pollMs?: number;
  /** How often the pod's node is read while an acquire waits. */
  watchMs?: number;
  /** Ends the steps early (SIGTERM/SIGINT); the close still runs. */
  signal?: AbortSignal;
  /** One progress line per step (stderr). */
  progress?: (line: string) => void;
  /** `--develop`: the develop steps after step 6. */
  develop?: boolean;
  /** The develop fixture tree (tests); default `DEVELOP_FIXTURE`. */
  developFixture?: Readonly<Record<string, string>>;
  /** The develop level's long command (tests); default more than 300 s. */
  longCommandSeconds?: number;
  /** No poll of the long command may take this long (tests); default 30 s. */
  silentBoundMs?: number;
}

export type StepStatus = 'pass' | 'fail' | 'skipped' | 'not-run';

export interface StepReport {
  step: string;
  name: string;
  status: StepStatus;
  ms: number;
  detail?: string;
  [field: string]: unknown;
}

export interface CheckReport {
  owner: string | null;
  podName: string | null;
  claimName: string | null;
  /** `spec.nodeName` of the last pod, read before it was deleted; null if it never scheduled. */
  nodeName: string | null;
  agentRevision: string;
  sandboxRevision: string | null;
  steps: StepReport[];
  result: 'pass' | 'fail';
}

/** The checkout the check uploads; a plain name, not reserved by the daemon. */
const SLUG = 'sandbox-check';
/** Acquire failures worth one retry (a fresh node's first volume can fail once). */
const RETRIED: ReadonlySet<string> = new Set([
  'scheduleTimeout',
  'startFailure',
  'podLost',
  'claimLost',
  'unavailable',
]);

/**
 * Files of the uploaded checkout: a page server for steps 2 and 6. It listens
 * on a port the kernel picks and logs it: a port chosen beforehand can be
 * taken (any socket, also an outgoing connection's local port, makes the
 * listen fail with `EADDRINUSE`; another server on it would answer instead).
 */
const TREE: Record<string, string> = {
  'README.md': '# sandbox-check\n\nUploaded by `admin-cli sandbox-check`.\n',
  '.gitignore': 'node_modules/\n',
  'server.cjs': [
    "const http = require('node:http');",
    'const server = http.createServer((req, res) => {',
    "  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });",
    "  res.end('<!doctype html><title>sandbox-check</title><h1>sandbox-check</h1>');",
    '});',
    "server.listen(0, '127.0.0.1', () =>",
    '  console.log(`sandbox-check listening on ${server.address().port}`),',
    ');',
    '',
  ].join('\n'),
};
const LISTENING_RE = /sandbox-check listening on (\d+)/;
/** How long the page server gets to log its port. */
const SERVER_START_MS = 30_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function runSandboxCheck(
  provider: CheckProvider,
  settings: CheckSettings,
  options: CheckOptions = {},
): Promise<CheckReport> {
  const workspaceId = options.workspaceId ?? randomBytes(32).toString('hex');
  const ws16 = workspaceId.slice(0, 16);
  const signal = options.signal ?? new AbortController().signal;
  const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
  const answerTimeoutMs = options.answerTimeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 1000;
  const watchMs = options.watchMs ?? 2000;
  const progress = options.progress ?? (() => undefined);
  const report: CheckReport = {
    owner: settings.owner,
    podName: podName(ws16),
    claimName: claimName(ws16),
    nodeName: null,
    agentRevision: settings.agentRevision,
    sandboxRevision: null,
    steps: [],
    result: 'fail',
  };
  const state = {
    daemon: null as DaemonClient | null,
    /** The image step 5 pulled; 6a keeps it (or builds one). */
    pulledImage: null as string | null,
    /** Step 0 failed: no acquire. */
    admissionFailed: false,
  };

  /** The develop steps' temp directory (their mirror and git bundle). */
  let scratch: string | null = null;

  const use = (next: SandboxHandle) => {
    state.daemon = new DaemonClient(next.endpoint, next.token, { pollMs });
    if (next.podName) report.podName = next.podName;
    if (next.claimName) report.claimName = next.claimName;
    if (next.nodeName) report.nodeName = next.nodeName;
    report.sandboxRevision = next.health.revision;
  };
  const client = (): DaemonClient => {
    if (!state.daemon) throw new StepFailure('no sandbox (step 1 failed)');
    return state.daemon;
  };

  async function step(
    id: string,
    name: string,
    body: () => Promise<Record<string, unknown> & { status?: 'skipped'; detail?: string }>,
    requires: () => string | null = () => null,
  ): Promise<void> {
    // Step 0 runs before any sandbox exists; step 1 makes it, once step 0 passed.
    const skip = signal.aborted
      ? errorText(signal.reason)
      : id === '1' && state.admissionFailed
        ? 'the admission step failed'
        : id !== '0' && id !== '1' && !state.daemon
          ? `no sandbox: step ${state.admissionFailed ? '0' : '1'} failed`
          : requires();
    if (skip !== null) {
      report.steps.push({ step: id, name, status: 'not-run', ms: 0, detail: skip });
      progress(`sandbox-check: step ${id} ${name}: not-run: ${skip}`);
      return;
    }
    const started = Date.now();
    let entry: StepReport;
    try {
      const { status, ...data } = await body();
      entry = { step: id, name, status: status ?? 'pass', ms: Date.now() - started, ...data };
    } catch (error) {
      entry = {
        step: id,
        name,
        status: 'fail',
        ms: Date.now() - started,
        detail: signal.aborted
          ? `${errorText(signal.reason)}: ${errorText(error)}`
          : errorText(error),
        ...(error instanceof StepFailure ? error.data : {}),
      };
    }
    report.steps.push(entry);
    progress(
      `sandbox-check: step ${id} ${name}: ${entry.status} (${(entry.ms / 1000).toFixed(1)} s)` +
        (entry.status === 'fail' && entry.detail ? `: ${entry.detail}` : ''),
    );
  }

  /** Runs a command to its end; `noProxy` for direct probes. */
  const run = (
    command: string,
    extra: Omit<StartProcessRequest, 'command'> = {},
  ): Promise<ExecResult> =>
    client().exec({ command, timeoutMs: settings.commandTimeoutMs, ...extra }, signal);
  /** A command that must exit 0; its output. */
  async function ok(
    what: string,
    command: string,
    extra: Omit<StartProcessRequest, 'command'> = {},
  ): Promise<string> {
    const result = await run(command, extra);
    if (result.exitCode !== 0)
      throw new StepFailure(
        `${what} failed (${result.timedOut ? 'timed out' : `exit ${result.exitCode ?? result.signal}`})` +
          (result.output.trim() ? `: ${safeText(result.output)}` : ''),
      );
    return result.output;
  }

  /**
   * Starts the page server in the background and reads its log until it
   * names its port. A server that ends first fails at once with its output,
   * instead of a wait for a port nobody will open.
   */
  async function startServer(what: string): Promise<{ id: string; port: number }> {
    const id = await client().startProcess({ command: 'node server.cjs', cwd: SLUG }, signal);
    try {
      const deadline = Date.now() + SERVER_START_MS;
      let logs = '';
      let offset = 0;
      for (;;) {
        const status = await client().processStatus(id, offset, signal);
        logs += status.output;
        offset = status.nextOffset;
        const port = LISTENING_RE.exec(logs)?.[1];
        if (port !== undefined) return { id, port: Number(port) };
        if (!status.running && status.output === '')
          throw new StepFailure(
            `${what} ended (exit ${status.exitCode ?? status.signal}) before it listened` +
              (logs.trim() ? `: ${safeText(logs)}` : ''),
          );
        if (Date.now() > deadline)
          throw new StepFailure(`${what} logged no port within ${SERVER_START_MS / 1000} s`);
        if (status.running) await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch (error) {
      await client()
        .stopProcess(id)
        .catch(() => undefined);
      throw error;
    }
  }

  async function probes(list: Probe[], direct: boolean, retryFirst: boolean): Promise<ProbeOutput> {
    const { command, env } = probeCommand({
      probes: list,
      retryFirst,
      connectTimeoutMs,
      answerTimeoutMs,
    });
    // Each probe needs at most its answer deadline plus a connect, twice for a retry.
    const bound = (list.length + 1) * (answerTimeoutMs + connectTimeoutMs) * 2 + 30_000;
    const result = await run(command, { env, noProxy: direct, timeoutMs: bound });
    try {
      return parseProbeOutput(result.output, list.length);
    } catch (error) {
      throw new StepFailure(
        `${(error as Error).message} (exit ${result.exitCode ?? result.signal})` +
          (result.output.trim() ? `: ${safeText(result.output)}` : ''),
      );
    }
  }

  const failedChecks = (checks: ProbeResult[]) =>
    checks.filter((c) => !c.pass).map((c) => `${c.via} ${c.target}: ${c.detail}`);

  /** Reads the pod's node while an acquire waits, so a failed pod still names it. */
  function watchNode() {
    let stopped = false;
    let wake = () => undefined as void;
    const loop = (async () => {
      while (!stopped) {
        try {
          const objects = await provider.describe(workspaceId);
          if (objects.pod?.nodeName) report.nodeName = objects.pod.nodeName;
        } catch {
          // the acquire reports its own failure
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, watchMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    })();
    return async () => {
      stopped = true;
      wake();
      await loop;
    };
  }

  async function acquire(): Promise<SandboxHandle> {
    report.nodeName = null;
    const stop = watchNode();
    try {
      return await provider.acquire(workspaceId, signal);
    } finally {
      await stop();
    }
  }

  try {
    // Before acquire: a cluster that admits a wrong pod fails fast, without a gVisor node.
    await step('0', 'admission', async () => {
      if (!settings.admission)
        return { status: 'skipped', detail: 'SANDBOX_CHECK_ADMISSION is off' };
      const target = provider.admissionTarget?.();
      if (!target) throw new StepFailure('the sandbox provider cannot send dry runs');
      return runAdmissionStep(target, signal);
    });
    state.admissionFailed = report.steps.at(-1)!.status === 'fail';

    await step('1', 'acquire', async () => {
      const denied = (await provider.deniedAccess?.()) ?? [];
      if (denied.length > 0)
        throw new StepFailure(
          `the service account may not ${denied.map((d) => `${d.verb} ${d.resource}`).join(', ')}`,
        );
      const failures: string[] = [];
      let acquired: SandboxHandle | null = null;
      for (let attempt = 1; attempt <= 2 && !acquired; attempt++) {
        try {
          acquired = await acquire();
        } catch (error) {
          failures.push(errorText(error));
          const kind = error instanceof SandboxError ? error.kind : 'unavailable';
          if (attempt === 2 || !RETRIED.has(kind) || signal.aborted)
            throw new StepFailure(failures.join('; then: '), { attempts: attempt });
          progress(`sandbox-check: acquire failed (${kind}); retrying once`);
        }
      }
      use(acquired!);
      const ready = acquired!;
      if (ready.health.protocol !== SANDBOX_PROTOCOL)
        throw new StepFailure(`protocol ${ready.health.protocol}, expected ${SANDBOX_PROTOCOL}`);
      if (ready.readyMs > settings.readyTimeoutSeconds * 1000)
        throw new StepFailure(
          `Ready after ${ready.readyMs} ms, beyond SANDBOX_READY_TIMEOUT_SECONDS`,
        );
      return {
        readyMs: ready.readyMs,
        readyTimeoutSeconds: settings.readyTimeoutSeconds,
        attempts: failures.length + 1,
        ...(failures.length > 0 ? { retriedAfter: failures[0] } : {}),
        protocol: ready.health.protocol,
        sandboxVersion: ready.health.version,
        nodeName: ready.nodeName,
      };
    });

    await step('2', 'workspace', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-check-tree-'));
      let upload;
      try {
        for (const [name, content] of Object.entries(TREE))
          fs.writeFileSync(path.join(dir, name), content);
        upload = await client().uploadTree(SLUG, dir, signal);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const version = (await ok('node --version', 'node --version')).trim();
      if (!/^v\d+\.\d+\.\d+$/.test(version))
        throw new StepFailure(`node --version printed ${safeText(version, 60)}`);
      const { id, port } = await startServer('the background process');
      try {
        // It logs once it listens, so the daemon's port check must see it at once.
        if (!(await client().waitForPort(port, 5_000, signal)))
          throw new StepFailure(`the daemon does not see the background process's port ${port}`);
      } catch (error) {
        await client()
          .stopProcess(id)
          .catch(() => undefined);
        throw error;
      }
      if ((await client().stopProcess(id)).running)
        throw new StepFailure('the background process did not stop');
      await ok('the edit', "printf 'edited by sandbox-check\\n' >> README.md", { cwd: SLUG });
      const changes = await client().changes(SLUG, signal);
      if (!changes.complete || !changes.files.some((file) => file.path === 'README.md'))
        throw new StepFailure('the edited file is not reported as changed');
      return { node: version, files: upload.files, port, changed: changes.files.length };
    });

    await step('3', 'proxy', async () => {
      const proxied: Probe[] = [
        { via: 'proxy', target: probeTarget(settings.allowedUrl), expect: 'success' },
        { via: 'proxy', target: probeTarget(settings.blockedUrl), expect: 'refused' },
      ];
      if (settings.runtimeUrl)
        proxied.push({ via: 'proxy', target: probeTarget(settings.runtimeUrl), expect: 'origin' });
      const through = await probes(proxied, false, true);
      const direct = await probes(
        [{ via: 'direct', target: probeTarget(settings.allowedUrl), expect: 'unreachable' }],
        true,
        false,
      );
      const checks = [...through.results, ...direct.results];
      const problems = failedChecks(checks);
      if (!through.proxyEnv) problems.unshift('the sandbox commands have no proxy variable');
      if (direct.proxyEnv) problems.unshift('noProxy left a proxy variable in the command');
      if (problems.length > 0) throw new StepFailure(problems.join('; '), { checks });
      return { checks };
    });

    await step('4', 'direct', async () => {
      const list: Probe[] = settings.deniedUrls.map((url) => ({
        via: 'direct',
        target: probeTarget(url),
        expect: 'unreachable',
      }));
      if (settings.clusterUrl)
        list.push({ via: 'direct', target: probeTarget(settings.clusterUrl), expect: 'reachable' });
      const out = await probes(list, true, true);
      const problems = failedChecks(out.results);
      if (out.proxyEnv) problems.unshift('noProxy left a proxy variable in the command');
      if (problems.length > 0) throw new StepFailure(problems.join('; '), { checks: out.results });
      return { checks: out.results };
    });

    await step('5', 'registry', async () => {
      const image = settings.registryImage;
      if (!image) return { status: 'skipped', detail: 'SANDBOX_CHECK_REGISTRY_IMAGE is not set' };
      const pull = () => run('docker pull "$CHECK_IMAGE"', { env: { CHECK_IMAGE: image } });
      let result = await pull();
      const retried = result.exitCode !== 0;
      if (retried) result = await pull();
      if (result.exitCode !== 0)
        throw new StepFailure(
          `docker pull failed twice (exit ${result.exitCode ?? result.signal}): ${safeText(result.output)}`,
        );
      state.pulledImage = image;
      return { image, retried };
    });

    await step('6', 'compose-screenshot', async () => {
      const project = `sandbox-check-${ws16}`;
      const compose = [
        'services:',
        ...['first', 'second'].flatMap((service) => [
          `  ${service}:`,
          `    image: ${SENTINEL_IMAGE}`,
          '    network_mode: host',
          '    pull_policy: never',
        ]),
        '',
      ].join('\n');
      const env = { CHECK_PROJECT: project, CHECK_COMPOSE: compose };
      const file = '"$HOME/$CHECK_PROJECT/compose.yaml"';
      const services = (output: string) =>
        output
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line === 'first' || line === 'second')
          .sort();
      let up = false;
      try {
        await ok(
          'docker compose up',
          `mkdir -p "$HOME/$CHECK_PROJECT" && printf '%s' "$CHECK_COMPOSE" > ${file} && ` +
            `docker compose -p "$CHECK_PROJECT" -f ${file} up -d --wait --wait-timeout 120`,
          { env },
        );
        up = true;
        const running = services(
          await ok(
            'docker compose ps',
            `docker compose -p "$CHECK_PROJECT" -f ${file} ps --services --status running`,
            { env },
          ),
        );
        if (running.join(',') !== 'first,second')
          throw new StepFailure(`running services: ${running.join(', ') || 'none'}`);
      } finally {
        if (up)
          await ok(
            'docker compose down',
            `docker compose -p "$CHECK_PROJECT" -f ${file} down --timeout 5`,
            { env },
          );
      }
      const left = services(
        await ok(
          'docker compose ps',
          `docker compose -p "$CHECK_PROJECT" -f ${file} ps --services --status running`,
          { env },
        ),
      );
      if (left.length > 0) throw new StepFailure(`still running after down: ${left.join(', ')}`);

      const { id, port } = await startServer('the page server');
      let png: Buffer;
      let consoleErrors: number;
      try {
        const shot = await client().screenshot(
          { url: `http://127.0.0.1:${port}/`, width: 800, height: 600 },
          signal,
        );
        png = Buffer.from(shot.pngB64, 'base64');
        consoleErrors = shot.consoleErrors.length;
      } finally {
        await client()
          .stopProcess(id)
          .catch(() => undefined);
      }
      if (png.length <= PNG_SIGNATURE.length || !png.subarray(0, 8).equals(PNG_SIGNATURE))
        throw new StepFailure('the screenshot is not a PNG image');
      return { services: 2, screenshotBytes: png.length, consoleErrors };
    });

    if (options.develop) {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-check-develop-'));
      await developSteps({
        settings,
        ws16,
        signal,
        pollMs,
        connectTimeoutMs,
        answerTimeoutMs,
        scratch,
        fixture: options.developFixture,
        longCommandSeconds: options.longCommandSeconds,
        silentBoundMs: options.silentBoundMs,
        step,
        client,
        progress,
        run,
        ok,
      });
    }

    await step('6a', 'suspend-resume', async () => {
      const marker = randomBytes(8).toString('hex');
      const markerFile = '"$HOME/sandbox-check/marker"';
      await ok(
        'writing the marker',
        `mkdir -p "$HOME/sandbox-check" && printf '%s' "$CHECK_MARKER" > ${markerFile}`,
        { env: { CHECK_MARKER: marker } },
      );
      const image = state.pulledImage ?? `sandbox-check/kept:${ws16}`;
      if (!state.pulledImage)
        await ok(
          'docker build',
          `printf 'FROM %s\\nLABEL support-agent.sandbox-check=%s\\n' "$CHECK_BASE" "$CHECK_ID" | ` +
            'docker build -q -t "$CHECK_IMAGE" -',
          { env: { CHECK_BASE: SENTINEL_IMAGE, CHECK_ID: ws16, CHECK_IMAGE: image } },
        );
      await ok('docker image inspect', 'docker image inspect "$CHECK_IMAGE" > /dev/null', {
        env: { CHECK_IMAGE: image },
      });
      const digest = (await client().workspace(signal)).checkouts[SLUG]?.digest ?? null;
      if (digest === null) throw new StepFailure(`no tree digest of checkout ${SLUG}`);
      const before = await provider.describe(workspaceId);
      if (before.pod?.nodeName) report.nodeName = before.pod.nodeName;

      const suspendAt = Date.now();
      await provider.suspend(workspaceId);
      const suspendMs = Date.now() - suspendAt;
      const parked = await provider.describe(workspaceId);
      const checks: Array<{ check: string; pass: boolean; detail?: string }> = [];
      const expect = (check: string, pass: boolean, detail?: string) =>
        checks.push({ check, pass, ...(detail && !pass ? { detail } : {}) });
      expect('suspend deleted the pod', parked.pod === null, `pod ${parked.pod?.name} remains`);
      expect(
        'the claim stayed Bound',
        parked.claim !== null &&
          parked.claim.bound &&
          !parked.claim.terminating &&
          parked.claim.uid === before.claim?.uid,
        parked.claim ? `claim bound=${parked.claim.bound}` : 'the claim is gone',
      );
      if (checks.some((c) => !c.pass))
        throw new StepFailure('suspend did not keep the claim alone', { checks, suspendMs });

      const resumed = await acquire();
      const resumeMs = Date.now() - suspendAt;
      use(resumed);
      expect('the acquire resumed', resumed.resumed);
      expect('the same claim', resumed.claimUid === before.claim?.uid, 'the claim UID changed');
      expect('a new pod', resumed.podUid !== before.pod?.uid, 'the pod UID did not change');
      const after = resumed.workspace.checkouts[SLUG]?.digest ?? null;
      expect('the tree digest survived', after === digest, `digest ${after ?? 'missing'}`);
      const kept = (await run(`cat ${markerFile}`)).output;
      expect('the marker survived', kept === marker, 'the marker file differs or is gone');
      const inspect = await run('docker image inspect "$CHECK_IMAGE" > /dev/null', {
        env: { CHECK_IMAGE: image },
      });
      expect('the image survived', inspect.exitCode === 0, safeText(inspect.output));
      const sentinel = await run('docker run --rm "$CHECK_IMAGE" --exit', {
        env: { CHECK_IMAGE: SENTINEL_IMAGE },
      });
      expect(
        'docker run of the sentinel',
        sentinel.exitCode === 0,
        `exit ${sentinel.exitCode ?? sentinel.signal}: ${safeText(sentinel.output)}`,
      );
      const data = {
        suspendMs,
        resumeMs,
        readyMs: resumed.readyMs,
        image: state.pulledImage ? 'pulled' : 'built',
        networkStateReset: resumed.workspace.networkStateReset,
        dockerStateReset: resumed.workspace.dockerStateReset,
        nodeName: resumed.nodeName,
        checks,
      };
      const failed = checks.filter((c) => !c.pass).map((c) => c.check);
      if (failed.length > 0) throw new StepFailure(failed.join('; '), data);
      return data;
    });
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    // Step 7 always runs: after a failed step and after an interrupt.
    const started = Date.now();
    let entry: StepReport;
    try {
      const last = await provider.describe(workspaceId).catch(() => null);
      if (last?.pod?.nodeName) report.nodeName = last.pod.nodeName;
      await provider.close(workspaceId);
      const left = await provider.describe(workspaceId);
      const remaining = [
        left.pod && `pod ${left.pod.name}`,
        left.claim && `claim ${left.claim.name}`,
      ]
        .filter(Boolean)
        .join(' and ');
      entry = remaining
        ? {
            step: '7',
            name: 'close',
            status: 'fail',
            ms: Date.now() - started,
            detail: `${remaining} still exist`,
          }
        : { step: '7', name: 'close', status: 'pass', ms: Date.now() - started };
    } catch (error) {
      entry = {
        step: '7',
        name: 'close',
        status: 'fail',
        ms: Date.now() - started,
        detail: `${errorText(error)}; delete pod ${report.podName} and claim ${report.claimName} by hand`,
      };
    }
    report.steps.push(entry);
    progress(
      `sandbox-check: step 7 close: ${entry.status} (${(entry.ms / 1000).toFixed(1)} s)` +
        (entry.detail ? `: ${entry.detail}` : ''),
    );
  }
  report.result = report.steps.every((s) => s.status === 'pass' || s.status === 'skipped')
    ? 'pass'
    : 'fail';
  return report;
}

/**
 * One JSON document: the header fields first, then one line per step, so a
 * log viewer shows each step on its own line and `jq` reads it whole.
 */
export function formatReport(report: CheckReport): string {
  const { steps, result, ...header } = report;
  const lines = Object.entries(header).map(
    ([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`,
  );
  const stepLines = steps.map(
    (step, i) => `    ${JSON.stringify(step)}${i < steps.length - 1 ? ',' : ''}`,
  );
  return [
    '{',
    ...lines,
    '  "steps": [',
    ...stepLines,
    '  ],',
    `  "result": ${JSON.stringify(result)}`,
    '}',
  ].join('\n');
}
