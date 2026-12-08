/**
 * `admin-cli sandbox-check --develop` (handover section 8a, PR B2): the steps
 * that follow the base level's step 6, before 6a and the close. They drive
 * the sandbox the way the coding tools do, without a model or a GitLab
 * token: the agent's mirror of a checkout, the Compose override generator,
 * the daemon's processes, ports, screenshots, videos and git dependencies,
 * all through the `DaemonClient`.
 *
 * Containers run an image the check builds in the sandbox from the sandbox's
 * own `node`, `git` and `sh` (`docker import`, as the image contract test
 * does), so no registry or image setting is needed and nothing is pulled.
 *
 * Each step is one report entry. The network calls (`npm ci`, the probe
 * from a Compose service and the one from a plain `docker run`) are retried
 * once; the rest is local to the sandbox.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { SANDBOX_VIDEO_MAX_BYTES, type ProcessStatus } from '../../../../sandbox/src/protocol.js';
import {
  generateComposeOverride,
  type ComposeCommands,
  type ComposeOverride,
} from '../../domain/sandbox/compose-override.js';
import { CheckoutMirror } from '../../domain/sandbox/mirror.js';
import { safeText, StepFailure } from './check-failure.js';
import type { DaemonClient, ExecResult, StartProcessRequest } from './daemon-client.js';
import { API_ANSWERED, DEPENDENCY_OK, DEVELOP_FIXTURE } from './develop-fixture.js';
import {
  parseProbeOutput,
  probeCommand,
  probeTarget,
  type Probe,
  type ProbeOutput,
} from './probes.js';
import type { CheckSettings } from './self-check.js';

/** Longer than 5 minutes: a request silent that long is cut by Node's fetch (handover section 9). */
export const DEFAULT_LONG_COMMAND_SECONDS = 330;
/** No request of the long command's polling may take this long. */
export const DEFAULT_SILENT_BOUND_MS = 30_000;
/** The checkout the develop steps upload; distinct from the base level's. */
export const DEVELOP_SLUG = 'sandbox-check-develop';
/** The git dependency's host: reserved (RFC 2606), so a clone that misses the bundle fails. */
export const DEPENDENCY_HOST = 'git.sandbox-check.invalid';
export const DEPENDENCY_PATH = 'sandbox-check/dependency';
const VIDEO_SECONDS = 3;
/**
 * The measured MP4 may end a few frames before the requested length (the
 * encoder stops on a frame boundary); more than this short is a failure.
 */
const VIDEO_SHORTFALL_MS = 200;
/** The ignored file of the mirror round trip. */
const IGNORED = '.env';
/** How long a service of the fixture stack gets to listen. */
const SERVICE_PORT_MS = 120_000;
/** How long the daemon gets to compute a checkout's digest. */
const DIGEST_WAIT_MS = 60_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type StepResult = Record<string, unknown> & { status?: 'skipped'; detail?: string };
type RunExtra = Omit<StartProcessRequest, 'command'>;

/** What the develop steps get from `runSandboxCheck`. */
export interface DevelopContext {
  settings: CheckSettings;
  ws16: string;
  signal: AbortSignal;
  pollMs: number;
  connectTimeoutMs: number;
  answerTimeoutMs: number;
  /** A temp directory of the run (the mirror, the bundle); removed by the caller. */
  scratch: string;
  fixture?: Readonly<Record<string, string>>;
  longCommandSeconds?: number;
  silentBoundMs?: number;
  /** Runs one report entry; `requires` names why it cannot run (then `not-run`). */
  step(
    id: string,
    name: string,
    body: () => Promise<StepResult>,
    requires?: () => string | null,
  ): Promise<void>;
  client(): DaemonClient;
  /** A progress line (stderr). */
  progress(line: string): void;
  run(command: string, extra?: RunExtra): Promise<ExecResult>;
  ok(what: string, command: string, extra?: RunExtra): Promise<string>;
}

/** One word for bash, in single quotes. */
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      },
      { once: true },
    );
  });

const git = promisify(execFile);

/**
 * Builds the image the containers run: the sandbox's own `node`, `git` (with
 * `git-upload-pack` for a local clone) and `sh`, with their libraries, and an
 * `nsswitch.conf` so `extra_hosts` names resolve from `/etc/hosts`. The
 * image contract test runs it in the real sandbox image.
 */
export const DEVELOP_IMAGE_SCRIPT = `set -eu
root="$TMPDIR/sandbox-check-image-$CHECK_ID"
rm -rf "$root"
# git warns on every clone without its (empty) template directory.
mkdir -p "$root/tmp" "$root/etc" "$root/usr/share/git-core/templates"
chmod 1777 "$root/tmp"
printf 'hosts: files dns\\n' > "$root/etc/nsswitch.conf"
for file in "$(command -v node)" "$(command -v git)" "$(git --exec-path)/git-upload-pack" "$(command -v printenv)" /bin/sh; do
  cp --parents -L "$file" "$root"
  { ldd "$file" 2>/dev/null || true; } | awk '$2 == "=>" && $3 ~ /^\\// { print $3 } $1 ~ /^\\// { print $1 }' | while read -r lib; do
    cp --parents -L "$lib" "$root"
  done
done
tar -C "$root" -c . | docker import --change 'ENV PATH=/usr/local/bin:/usr/bin:/bin' - "$CHECK_IMAGE"
rm -rf "$root"`;

export async function developSteps(ctx: DevelopContext): Promise<void> {
  const { settings, ws16, signal, step, client, run, ok } = ctx;
  const fixture = ctx.fixture ?? DEVELOP_FIXTURE;
  const image = `sandbox-check/develop:${ws16}`;
  const project = `sandbox-check-${ws16}`;
  const marker = randomBytes(8).toString('hex');
  const state = {
    uploaded: false,
    image: false,
    /** `compose up` was sent: the stack needs a `down`. */
    composeStarted: false,
    stackUp: false,
    webPort: 0,
    override: null as ComposeOverride | null,
    /** The argv with the override the daemon stored. */
    commands: null as ComposeCommands | null,
  };
  const needsCheckout = () => (state.uploaded ? null : 'no fixture checkout (step d1 failed)');
  const needsImage = () =>
    needsCheckout() ?? (state.image ? null : 'no container image (step d3 failed)');
  const needsStack = () => (state.stackUp ? null : 'the fixture stack is not up (step d4 failed)');

  /** A probe run inside a container; the command gets the script and spec in its environment. */
  async function containerProbe(
    what: string,
    probe: Probe,
    command: (run: string) => string,
    extra: RunExtra = {},
  ): Promise<ProbeOutput> {
    const { command: node, env } = probeCommand({
      probes: [probe],
      retryFirst: true,
      connectTimeoutMs: ctx.connectTimeoutMs,
      answerTimeoutMs: ctx.answerTimeoutMs,
    });
    // The spec reaches the container as a `-e NAME=value` option, the script as an argument.
    const result = await run(command(node), {
      ...extra,
      env: { ...extra.env, ...env },
      timeoutMs: 4 * (ctx.answerTimeoutMs + ctx.connectTimeoutMs) + 60_000,
    });
    try {
      return parseProbeOutput(result.output, 1);
    } catch (error) {
      throw new StepFailure(
        `${what}: ${(error as Error).message} (exit ${result.exitCode ?? result.signal})` +
          (result.output.trim() ? `: ${safeText(result.output)}` : ''),
      );
    }
  }

  /** The daemon's digest of a checkout, once computed. */
  async function settledDigest(slug: string): Promise<string> {
    const deadline = Date.now() + DIGEST_WAIT_MS;
    for (;;) {
      const report = await client().workspace(signal);
      const digest = report.checkouts[slug]?.digest ?? null;
      if (digest !== null && !report.digestsPending) return digest;
      if (Date.now() > deadline)
        throw new StepFailure(`the daemon reported no digest of ${slug} within 60 s`);
      await sleep(ctx.pollMs, signal);
    }
  }

  const composeEnv = { CHECK_IMAGE: image, CHECK_MARKER: marker };
  const compose = (argv: string[]) => argv.map(quote).join(' ');
  const composeCwd = () => path.posix.join(DEVELOP_SLUG, state.override!.cwd);
  const composeBase = () => state.commands!.baseArgv;

  await step('d1', 'mirror', async () => {
    const dir = path.join(ctx.scratch, 'checkouts', DEVELOP_SLUG);
    for (const [relative, content] of Object.entries(fixture)) {
      fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
      fs.writeFileSync(path.join(dir, relative), content);
    }
    const mirror = new CheckoutMirror({
      slug: DEVELOP_SLUG,
      dir,
      stateDir: path.join(ctx.scratch, 'mirror', DEVELOP_SLUG),
    });
    // The session's upload: no base while it runs, the mirror's digest must be the upload's.
    mirror.invalidate();
    const upload = await client().uploadTree(DEVELOP_SLUG, dir, signal);
    state.uploaded = true;
    if ((await mirror.digest()) !== upload.digest)
      throw new StepFailure('the uploaded digest differs from the mirror');
    mirror.rebaseline(upload.digest);

    await ok(
      'the edits in the sandbox',
      `printf '%s\\n' "$CHECK_MARKER" >> README.md && printf 'CHECK_MARKER=%s\\n' "$CHECK_MARKER" > ${IGNORED}`,
      { cwd: DEVELOP_SLUG, env: { CHECK_MARKER: marker } },
    );
    // The session's sync: the change set, then the daemon's digest it must reach.
    const changes = await client().changes(DEVELOP_SLUG, signal);
    const daemonDigest = await settledDigest(DEVELOP_SLUG);
    const applied = await mirror.apply(changes, daemonDigest);
    const problems: string[] = [];
    if (!fs.readFileSync(path.join(dir, 'README.md'), 'utf8').includes(marker))
      problems.push('the change to README.md did not come back');
    if (fs.existsSync(path.join(dir, IGNORED)))
      problems.push(`the ignored file ${IGNORED} came back`);
    const mirrorDigest = await mirror.digest();
    if (mirrorDigest !== daemonDigest || applied.digest !== daemonDigest)
      problems.push("the mirror's digest differs from the daemon's");
    if (changes.digest !== daemonDigest)
      problems.push("the change set's digest differs from the daemon's");
    if (problems.length > 0) throw new StepFailure(problems.join('; '));
    return {
      files: upload.files,
      changed: applied.changed,
      changedFiles: changes.files.map((file) => file.path).sort(),
    };
  });

  await step(
    'd2',
    'npm-ci',
    async () => {
      const cache = `"$TMPDIR/sandbox-check-npm-${ws16}"`;
      const env: Record<string, string> = {};
      if (settings.npmRegistry) env.npm_config_registry = settings.npmRegistry.href;
      const install = () =>
        run(
          `rm -rf ${cache} node_modules && npm ci --no-audit --no-fund --no-update-notifier --prefer-online --cache ${cache}`,
          { cwd: DEVELOP_SLUG, env },
        );
      try {
        let result = await install();
        const retried = result.exitCode !== 0;
        if (retried) result = await install();
        if (result.exitCode !== 0)
          throw new StepFailure(
            `npm ci failed twice (exit ${result.exitCode ?? result.signal}): ${safeText(result.output)}`,
          );
        const used = await ok('the installed dependency', 'node uses-dependency.cjs', {
          cwd: DEVELOP_SLUG,
        });
        if (!used.includes(DEPENDENCY_OK))
          throw new StepFailure(`the installed dependency did not load: ${safeText(used)}`);
        return { retried, registry: settings.npmRegistry ? 'configured' : 'default' };
      } finally {
        await run(`rm -rf ${cache}`).catch(() => undefined);
      }
    },
    needsCheckout,
  );

  await step(
    'd3',
    'image',
    async () => {
      await ok('docker import of the check image', DEVELOP_IMAGE_SCRIPT, {
        env: { CHECK_IMAGE: image, CHECK_ID: ws16 },
      });
      const versions = await ok(
        'docker run of the check image',
        `docker run --rm "$CHECK_IMAGE" node --version && docker run --rm "$CHECK_IMAGE" git --version`,
        { env: { CHECK_IMAGE: image } },
      );
      const [node, gitVersion] = versions.trim().split('\n');
      if (!/^v\d+\./.test(node ?? '') || !/^git version /.test(gitVersion ?? ''))
        throw new StepFailure(`the image's tools answered: ${safeText(versions)}`);
      state.image = true;
      return { image, node, git: gitVersion?.slice('git version '.length) };
    },
    needsCheckout,
  );

  await step(
    'd4',
    'compose-up',
    async () => {
      const content = fixture['compose.yaml'];
      if (content === undefined) throw new StepFailure('the fixture has no compose.yaml');
      const override = generateComposeOverride([{ path: 'compose.yaml', content }], {
        projectName: project,
      });
      state.override = override;
      const ports = override.report.services
        .filter((service) => service.active)
        .map((service) => ({ name: service.name, port: service.listens[0]?.port ?? null }));
      if (override.report.conflicts.length > 0 || ports.some((p) => p.port === null))
        throw new StepFailure(
          `the override's report: ${override.report.conflicts.length} port conflicts, ` +
            `services without a port: ${
              ports
                .filter((p) => p.port === null)
                .map((p) => p.name)
                .join(', ') || 'none'
            }`,
        );
      // As the tool does: the daemon stores it outside the checkout, under the project name.
      const stored = await client().storeComposeOverride(project, override.yaml, signal);
      state.commands = override.commands(stored);
      state.composeStarted = true;
      await ok('docker compose up', compose(state.commands.upArgv), {
        cwd: composeCwd(),
        env: composeEnv,
      });
      for (const { name, port } of ports) {
        if (!(await client().waitForPort(port!, SERVICE_PORT_MS, signal))) {
          const logs = await run(`${compose(composeBase())} logs --no-color --tail 20`, {
            cwd: composeCwd(),
            env: composeEnv,
          });
          throw new StepFailure(
            `service ${name} did not listen on ${port} within ${SERVICE_PORT_MS / 1000} s: ${safeText(logs.output)}`,
          );
        }
      }
      const web = ports.find((p) => p.name === 'web')?.port;
      if (!web) throw new StepFailure('the fixture stack has no web service');
      state.webPort = web;
      // web answers only after it reached api by its service name (extra_hosts).
      const page = await ok(
        'the stack page',
        `node -e "fetch(process.argv[1]).then(async (r) => console.log(r.status + ' ' + (await r.text())), (e) => { console.log('0 ' + e.message); })" ${quote(`http://127.0.0.1:${web}/`)}`,
        { noProxy: true },
      );
      if (!page.startsWith('200 ') || !page.includes(`${API_ANSWERED}${marker}`))
        throw new StepFailure(
          `web did not reach api by its service name: ${safeText(page.replace(/<[^>]+>/g, ' '))}`,
        );
      state.stackUp = true;
      return {
        project,
        override: stored,
        services: ports,
        extraHosts: override.report.services.map((s) => s.hostnames).flat(),
        unanalysed: override.report.unanalysed.length,
      };
    },
    needsImage,
  );

  await step(
    'd5',
    'compose-screenshot',
    async () => {
      const shot = await client().screenshot(
        { url: `http://127.0.0.1:${state.webPort}/`, width: 800, height: 600 },
        signal,
      );
      const png = Buffer.from(shot.pngB64, 'base64');
      if (png.length <= PNG_SIGNATURE.length || !png.subarray(0, 8).equals(PNG_SIGNATURE))
        throw new StepFailure('the screenshot is not a PNG image');
      const kept = await client().media(shot.name, signal);
      if (kept.contentType !== 'image/png' || !kept.content.equals(png))
        throw new StepFailure('the media copy of the screenshot differs');
      return { bytes: png.length, consoleErrors: shot.consoleErrors.length, media: shot.name };
    },
    needsStack,
  );

  await step(
    'd6',
    'compose-cluster',
    async () => {
      if (!settings.clusterUrl)
        return { status: 'skipped', detail: 'SANDBOX_CHECK_CLUSTER_URL is not set' };
      const out = await containerProbe(
        'the probe from the api service',
        { via: 'direct', target: probeTarget(settings.clusterUrl), expect: 'reachable' },
        (node) =>
          `${compose(composeBase())} exec -T -e "CHECK_PROBE_SPEC=$CHECK_PROBE_SPEC" api ${node}`,
        { cwd: composeCwd(), env: composeEnv },
      );
      const failed = out.results.filter((c) => !c.pass);
      if (failed.length > 0)
        throw new StepFailure(failed.map((c) => `${c.target}: ${c.detail}`).join('; '), {
          checks: out.results,
        });
      return { service: 'api', checks: out.results };
    },
    needsStack,
  );

  await step(
    'd7',
    'video',
    async () => {
      const video = await client().video(
        {
          url: `http://127.0.0.1:${state.webPort}/`,
          seconds: VIDEO_SECONDS,
          width: 640,
          height: 360,
        },
        signal,
      );
      const kept = await client().media(video.name, signal);
      const problems: string[] = [];
      if (video.bytes <= 0 || video.bytes > SANDBOX_VIDEO_MAX_BYTES)
        problems.push(`${video.bytes} bytes, beyond the ${SANDBOX_VIDEO_MAX_BYTES} byte bound`);
      if (kept.contentType !== 'video/mp4') problems.push(`media type ${kept.contentType}`);
      if (kept.content.length !== video.bytes)
        problems.push(`the media file has ${kept.content.length} bytes, the result ${video.bytes}`);
      if (kept.content.subarray(4, 8).toString('latin1') !== 'ftyp')
        problems.push('not an MP4 file');
      if (video.durationMs < VIDEO_SECONDS * 1000 - VIDEO_SHORTFALL_MS)
        problems.push(`recorded ${video.durationMs} ms of the requested ${VIDEO_SECONDS} s`);
      if (video.durationMs > VIDEO_SECONDS * 1000)
        problems.push(
          `recorded ${video.durationMs} ms, more than the requested ${VIDEO_SECONDS} s`,
        );
      if (problems.length > 0) throw new StepFailure(`the video: ${problems.join('; ')}`);
      return {
        seconds: VIDEO_SECONDS,
        bytes: video.bytes,
        durationMs: video.durationMs,
        consoleErrors: video.consoleErrors.length,
        media: video.name,
      };
    },
    needsStack,
  );

  await step(
    'd8',
    'compose-down',
    async () => {
      const base = compose(composeBase());
      await ok('docker compose down', compose(state.commands!.downArgv), {
        cwd: composeCwd(),
        env: composeEnv,
      });
      const left = (
        await ok('docker compose ps', `${base} ps --services --status running`, {
          cwd: composeCwd(),
          env: composeEnv,
        })
      )
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (left.length > 0) throw new StepFailure(`still running after down: ${left.join(', ')}`);
      return { project };
    },
    () => (state.composeStarted ? null : 'no fixture stack was started'),
  );

  await step(
    'd9',
    'docker-run-proxy',
    async () => {
      const out = await containerProbe(
        'the probe in docker run',
        { via: 'proxy', target: probeTarget(settings.allowedUrl), expect: 'success' },
        (node) => `docker run --rm -e "CHECK_PROBE_SPEC=$CHECK_PROBE_SPEC" "$CHECK_IMAGE" ${node}`,
        { env: { CHECK_IMAGE: image } },
      );
      const problems = out.results.filter((c) => !c.pass).map((c) => `${c.target}: ${c.detail}`);
      if (!out.proxyEnv) problems.unshift('the container has no proxy variable');
      if (problems.length > 0) throw new StepFailure(problems.join('; '), { checks: out.results });
      return { checks: out.results };
    },
    needsImage,
  );

  await step(
    'd10',
    'git-dependency',
    async () => {
      // Made agent-side and uploaded as a bundle, as provide_git_dependency does.
      const repo = path.join(ctx.scratch, 'dependency');
      const bundle = path.join(ctx.scratch, 'dependency.bundle');
      fs.mkdirSync(repo, { recursive: true });
      fs.writeFileSync(path.join(repo, 'MARKER'), `${marker}\n`);
      const gitEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: ctx.scratch,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const inRepo = (...args: string[]) => git('git', args, { cwd: repo, env: gitEnv });
      await inRepo('init', '-q', '--initial-branch=main');
      await inRepo('add', 'MARKER');
      await inRepo(
        '-c',
        'user.name=sandbox-check',
        '-c',
        'user.email=sandbox-check@example.invalid',
        'commit',
        '-qm',
        'sandbox-check dependency',
      );
      await inRepo('bundle', 'create', '-q', bundle, '--all');
      const head = (await inRepo('rev-parse', 'HEAD')).stdout.trim();
      const url = `git@${DEPENDENCY_HOST}:${DEPENDENCY_PATH}.git`;
      const provided = await client().provideGitDependency(
        DEPENDENCY_HOST,
        DEPENDENCY_PATH,
        bundle,
        signal,
      );
      if (!provided.urls.includes(url)) throw new StepFailure(`the daemon does not rewrite ${url}`);
      const result = await run(
        `docker run --rm -e "CHECK_GIT_URL=$CHECK_GIT_URL" "$CHECK_IMAGE" sh -c ` +
          quote(
            'd="${TMPDIR:-/tmp}/dependency-$$" && git clone -q "$CHECK_GIT_URL" "$d" && ' +
              'read -r m < "$d/MARKER" && echo "marker=$m" && echo "head=$(git -C "$d" rev-parse HEAD)"',
          ),
        { env: { CHECK_IMAGE: image, CHECK_GIT_URL: url } },
      );
      const cloned = Object.fromEntries(
        result.output
          .split('\n')
          .map((line) => /^(marker|head)=(.*)$/.exec(line.trim()))
          .filter((m): m is RegExpExecArray => m !== null)
          .map((m) => [m[1], m[2]]),
      );
      if (result.exitCode !== 0 || cloned.marker !== marker || cloned.head !== head)
        throw new StepFailure(
          `the clone of ${url} inside docker run did not resolve to the bundle ` +
            `(exit ${result.exitCode ?? result.signal}): ${safeText(result.output)}`,
        );
      return { url, head };
    },
    needsImage,
  );

  await step('d11', 'long-command', async () => {
    const seconds = ctx.longCommandSeconds ?? DEFAULT_LONG_COMMAND_SECONDS;
    const bound = ctx.silentBoundMs ?? DEFAULT_SILENT_BOUND_MS;
    const done = `sandbox-check long command done ${ws16}`;
    const started = Date.now();
    const id = await client().startProcess(
      {
        command: 'sleep "$CHECK_SECONDS" && printf \'%s\\n\' "$CHECK_DONE"',
        env: { CHECK_SECONDS: String(seconds), CHECK_DONE: done },
        timeoutMs: (seconds + 120) * 1000,
      },
      signal,
    );
    ctx.progress(
      `sandbox-check: step d11 long-command: a ${seconds} s command, polled every ${ctx.pollMs} ms`,
    );
    let output = '';
    let offset = 0;
    let polls = 0;
    let longest = 0;
    let failures = 0;
    let final: ProcessStatus | undefined;
    try {
      for (;;) {
        const asked = Date.now();
        let status;
        try {
          status = await client().processStatus(id, offset, signal);
          failures = 0;
        } catch (error) {
          // One failed poll is tolerated, as the client's exec does.
          if (signal.aborted || ++failures >= 2) throw error;
          continue;
        }
        const took = Date.now() - asked;
        polls += 1;
        longest = Math.max(longest, took);
        if (took >= bound)
          throw new StepFailure(`a poll was silent for ${took} ms (bound ${bound} ms)`, {
            polls,
            longestRequestMs: longest,
          });
        output += status.output;
        offset = status.nextOffset;
        if (!status.running && status.output === '') {
          final = status;
          break;
        }
        if (status.running) await sleep(ctx.pollMs, signal);
      }
    } catch (error) {
      await client()
        .stopProcess(id)
        .catch(() => undefined);
      throw error;
    }
    if (!final) throw new StepFailure('the command reported no end');
    const elapsedMs = Date.now() - started;
    const data = { seconds, elapsedMs, polls, longestRequestMs: longest };
    if (final.exitCode !== 0 || final.timedOut || !output.includes(done))
      throw new StepFailure(
        `the command ended ${final.timedOut ? 'by its timeout' : `with exit ${final.exitCode ?? final.signal}`}` +
          (output.trim() ? `: ${safeText(output)}` : ''),
        data,
      );
    if (elapsedMs < seconds * 1000)
      throw new StepFailure(`the command ended after ${elapsedMs} ms, before its sleep`, data);
    return data;
  });
}
