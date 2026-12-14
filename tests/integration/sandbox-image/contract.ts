/**
 * The sandbox image's contract test, driven from the host:
 * `tests/integration/sandbox-image.sh` builds the image, bundles this file
 * with esbuild and runs it. It starts the image as the pod would (the 17
 * capabilities, not privileged, Docker's default seccomp profile, a named
 * volume at /workspace and its `.tmp` at /tmp, a token and an HTTP CONNECT
 * proxy in the proxy variables) under `runc` or `runsc` (gVisor) and drives the daemon over
 * HTTP with the agent's own client. Then the lifecycle checks of the
 * daemon's README ("Tests"): start, stop and start on one volume, a
 * truncated containerd store after a clean and an unclean stop, a reset with
 * busy mounts, and the termination message of a failed reset.
 *
 * Everything runs offline: the nested images are the daemon's sentinel and
 * two imported from the sandbox's own tools (git; `sandbox-check --develop`'s
 * node, git and sh). Containers, volumes and the
 * network it creates carry one random prefix and are removed at the end.
 * Exit 0 only if every check passed.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { generateComposeOverride } from '../../../apps/agent/src/domain/sandbox/compose-override.js';
import {
  DaemonClient,
  DaemonError,
} from '../../../apps/agent/src/infrastructure/sandbox/daemon-client.js';
import { DEVELOP_IMAGE_SCRIPT } from '../../../apps/agent/src/infrastructure/sandbox/develop-check.js';
import { DEVELOP_FIXTURE } from '../../../apps/agent/src/infrastructure/sandbox/develop-fixture.js';
import {
  GIT_BUNDLE_MEDIA_TYPE,
  SANDBOX_PROTOCOL,
  SENTINEL_CONTAINER,
  SENTINEL_IMAGE,
  SENTINEL_LABEL,
  type DockerCheckResult,
  type DockerResetStatus,
  type GitDependencyResult,
} from '../../../apps/sandbox/src/protocol.js';

/** The pod template's capabilities; nothing else. */
const CAPABILITIES = [
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_ADMIN',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_ADMIN',
  'SYS_CHROOT',
  'SYS_PTRACE',
];
const META_DB = 'docker/containerd/daemon/io.containerd.metadata.v1.bolt/meta.db';
const REGISTRY_HOST = 'registry.example.test';
/** A registry the sandbox reaches directly: its login stays in the commands' configuration. */
const OTHER_REGISTRY_HOST = 'other-registry.example.test';
const REGISTRY_ALIAS = 'contract-registry';
const REGISTRY_IMAGE = `${REGISTRY_HOST}/team/app/hello:1`;
const READY_MS = 240_000;
const GIT_IMAGE = 'contract/git:1';

const { values: args } = parseArgs({
  options: {
    image: { type: 'string' },
    runtime: { type: 'string', default: 'runc' },
    revision: { type: 'string' },
  },
});
const image = args.image ?? '';
const runtime = args.runtime ?? 'runc';
const revision = args.revision ?? '';
if (!image || !revision || (runtime !== 'runc' && runtime !== 'runsc')) {
  console.error('usage: contract.mjs --image <image> --runtime runc|runsc --revision <commit>');
  process.exit(64);
}

const prefix = `sandbox-contract-${crypto.randomBytes(3).toString('hex')}`;
const token = crypto.randomBytes(24).toString('hex');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
const created = { containers: new Set<string>(), volumes: new Set<string>(), network: '' };

// --- docker on the host -----------------------------------------------------

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

function docker(argv: string[], options: { input?: string; timeoutMs?: number } = {}): Run {
  const result = spawnSync('docker', argv, {
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 180_000,
    maxBuffer: 64 * 1024 ** 2,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error ? String(result.error) : ''}`,
  };
}

function tail(text: string, max = 600): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

function dockerOk(argv: string[], options: { input?: string; timeoutMs?: number } = {}): string {
  const result = docker(argv, options);
  if (result.status !== 0)
    throw new Error(
      `docker ${argv.slice(0, 2).join(' ')} exited ${result.status}: ${tail(result.stderr || result.stdout)}`,
    );
  return result.stdout.trim();
}

/** A one-off container from the sandbox image on a volume, without the daemon. */
function onVolume(volume: string, argv: string[]): string {
  return dockerOk([
    'run',
    '--rm',
    '--network',
    'none',
    '--mount',
    `type=volume,src=${volume},dst=/w`,
    '--entrypoint',
    argv[0]!,
    image,
    ...argv.slice(1),
  ]);
}

function inspect(container: string, format: string): string {
  return dockerOk(['inspect', '--format', format, container]);
}

// Docker's AppArmor profile forbids mounts; runc applies it, gVisor does not.
const appArmor =
  runtime === 'runc' &&
  dockerOk(['info', '--format', '{{json .SecurityOptions}}']).includes('apparmor');

// --- the sandbox container --------------------------------------------------

let proxyAddress = '';

function createSandbox(name: string, volume: string, extra: string[] = []): void {
  created.volumes.add(volume);
  // The template mounts the claim's `.tmp` at /tmp (a subPath mount), which
  // must exist before the container is created; the daemon empties it on
  // every start, and dockerd and containerd write under /tmp.
  onVolume(volume, ['mkdir', '-p', '/w/.tmp']);
  const argv = ['run', '--detach', '--name', name, '--runtime', runtime, '--cap-drop', 'ALL'];
  for (const capability of CAPABILITIES) argv.push('--cap-add', capability);
  if (appArmor) argv.push('--security-opt', 'apparmor=unconfined');
  // runc only: a writable cgroup and nested runc without pivot_root and keyctl
  // (deploy/sandbox/entrypoint.sh); gVisor runs the image as the pod does.
  if (runtime === 'runc') argv.push('--env', 'SANDBOX_RUNC_COMPAT=1');
  const proxy = `http://${proxyAddress}:3128`;
  argv.push(
    '--network',
    created.network,
    '--mount',
    `type=volume,src=${volume},dst=/workspace`,
    '--mount',
    `type=volume,src=${volume},dst=/tmp,volume-subpath=.tmp`,
    '--env',
    `SANDBOX_TOKEN=${token}`,
    '--env',
    `HTTPS_PROXY=${proxy}`,
    '--env',
    `HTTP_PROXY=${proxy}`,
    '--env',
    'NO_PROXY=localhost,127.0.0.1,.svc,.cluster.local',
    ...extra,
    image,
  );
  created.containers.add(name);
  dockerOk(argv);
}

function address(name: string): string {
  return inspect(name, `{{(index .NetworkSettings.Networks "${created.network}").IPAddress}}`);
}

function running(name: string): boolean {
  return docker(['inspect', '--format', '{{.State.Running}}', name]).stdout.trim() === 'true';
}

function logs(name: string): string {
  const result = docker(['logs', name]);
  return `${result.stdout}${result.stderr}`;
}

/** Waits until the daemon answers an authenticated health check. */
async function ready(name: string): Promise<DaemonClient> {
  const deadline = Date.now() + READY_MS;
  for (;;) {
    if (!running(name)) throw new Error(`the sandbox exited: ${tail(logs(name))}`);
    const ip = address(name);
    if (ip) {
      const client = new DaemonClient(`http://${ip}:8080/`, token, { pollMs: 500 });
      try {
        await client.health();
        return client;
      } catch {
        // not listening yet: dockerd is still starting
      }
    }
    if (Date.now() > deadline)
      throw new Error(`no health within ${READY_MS} ms: ${tail(logs(name))}`);
    await sleep(1000);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function eventually<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(`${what} not within ${timeoutMs} ms${last ? `: ${String(last)}` : ''}`);
    await sleep(500);
  }
}

/** A command in the sandbox (uid 1000, the fixed environment); its output on exit 0. */
async function sh(
  client: DaemonClient,
  command: string,
  options: {
    env?: Record<string, string>;
    timeoutMs?: number;
    noProxy?: boolean;
    cwd?: string;
  } = {},
): Promise<string> {
  const result = await client.exec({
    command,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 120_000,
    env: options.env,
    noProxy: options.noProxy,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `\`${command.slice(0, 80)}\` ended ${result.exitCode ?? result.signal}: ${tail(result.output)}`,
    );
  return result.output.trim();
}

/** A kept video's length in seconds, as this test's own `ffprobe` reads the stored MP4. */
async function probedSeconds(client: DaemonClient, name: string): Promise<number> {
  const out = await sh(
    client,
    `ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 /workspace/.media/${name}`,
  );
  const seconds = Number(out);
  expect(out !== '' && Number.isFinite(seconds), `ffprobe printed ${JSON.stringify(out)}`);
  return seconds;
}

/** Waits for a started process's port; on a timeout, says whether it still runs and what it printed. */
async function listening(client: DaemonClient, id: string, port: number) {
  if (await client.waitForPort(port, 60_000)) return;
  const status = await client.processStatus(id).catch((error: unknown) => ({
    running: 'unknown',
    output: `no status: ${error instanceof Error ? error.message : String(error)}`,
  }));
  throw new Error(
    `port ${port} never opened (process running: ${status.running}, output: ${tail(status.output) || 'none'})`,
  );
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function equal(actual: unknown, expected: unknown, what: string): void {
  expect(
    actual === expected,
    `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

// --- raw daemon calls the agent's client does not make -----------------------

async function raw(
  client: DaemonClient,
  method: string,
  pathname: string,
  options: { token?: string | null; body?: Buffer; contentType?: string } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {};
  const bearer = options.token === undefined ? token : options.token;
  if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
  if (options.contentType) headers['content-type'] = options.contentType;
  const response = await fetch(new URL(pathname, client.endpoint), {
    method,
    headers,
    body: options.body,
    signal: AbortSignal.timeout(180_000),
  });
  return { status: response.status, text: await response.text() };
}

/** The final `{"result"}` line of an NDJSON answer. */
async function ndjson<T>(
  client: DaemonClient,
  method: string,
  pathname: string,
  options: { body?: Buffer; contentType?: string } = {},
): Promise<T> {
  const { status, text } = await raw(client, method, pathname, options);
  equal(status, 200, `${method} ${pathname} status`);
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== '{}');
  const final = JSON.parse(lines.at(-1) ?? '{}') as { result?: T; error?: unknown };
  expect('result' in final, `${method} ${pathname}: ${tail(text)}`);
  return final.result as T;
}

async function json<T>(client: DaemonClient, method: string, pathname: string): Promise<T> {
  const { status, text } = await raw(client, method, pathname);
  equal(status, 200, `${method} ${pathname} status (${tail(text, 200)})`);
  return JSON.parse(text) as T;
}

/** `POST /v1/docker/reset`, then polls it to its end; the final status. */
async function reset(client: DaemonClient): Promise<DockerResetStatus> {
  await json<{ id: string }>(client, 'POST', 'v1/docker/reset');
  return eventually(
    'the reset to end',
    async () => {
      const status = await json<DockerResetStatus>(client, 'GET', 'v1/docker/reset');
      return status.running ? undefined : status;
    },
    300_000,
  );
}

// --- checks -------------------------------------------------------------------

interface Result {
  name: string;
  status: 'pass' | 'fail' | 'not run';
  ms: number;
  detail: string;
}
const results: Result[] = [];
let stopped: string | null = null;

/** Runs one check; a failed `essential` check marks every later one `not run`. */
async function check(
  name: string,
  run: () => Promise<string | void>,
  essential = false,
): Promise<void> {
  if (stopped !== null) {
    results.push({ name, status: 'not run', ms: 0, detail: `after: ${stopped}` });
    return;
  }
  const started = Date.now();
  try {
    const detail = await run();
    results.push({ name, status: 'pass', ms: Date.now() - started, detail: detail ?? '' });
    console.error(`pass  ${name}${detail ? ` (${detail})` : ''}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, status: 'fail', ms: Date.now() - started, detail });
    console.error(`FAIL  ${name}: ${detail}`);
    if (essential) stopped = name;
  }
}

// The CONNECT proxy: logs each request line and refuses it with its own 403,
// so a client that reached it fails in a recognizable way. No route out. The
// one exception is the synthetic registry's name, which it splices to the
// registry stand-in without looking into the tunnel, as the egress proxy's
// passthrough does for the registry proxy.
const PROXY_SCRIPT = `
const net = require('node:net');
net.createServer((socket) => {
  let head = Buffer.alloc(0);
  socket.on('error', () => {});
  const onData = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    socket.off('data', onData);
    socket.pause();
    const [method, target] = head.subarray(0, end).toString('latin1').split(' ');
    console.log(JSON.stringify({ method, target }));
    if (method === 'CONNECT' && target === '${REGISTRY_HOST}:443') {
      const upstream = net.connect(8443, '${REGISTRY_ALIAS}', () => {
        socket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
        upstream.write(head.subarray(end + 4));
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      return;
    }
    socket.end('HTTP/1.1 403 Forbidden (contract proxy denied ' + target + ')\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n');
  };
  socket.on('data', onData);
}).listen(3128, '0.0.0.0', () => console.log(JSON.stringify({ listening: 3128 })));
`;

// A pull-only registry stand-in for one image under the synthetic registry
// name, with a leaf from the contract's disposable CA: what dockerd sees
// behind the registry proxy. It logs each request and whether it carried
// credentials.
const REGISTRY_SCRIPT = `
const fs = require('node:fs');
const https = require('node:https');
const dir = '/registry';
const manifest = fs.readFileSync(dir + '/manifest.json');
const manifestDigest = fs.readFileSync(dir + '/manifest.digest', 'utf8').trim();
https.createServer({ cert: fs.readFileSync(dir + '/leaf.crt'), key: fs.readFileSync(dir + '/leaf.key') }, (req, res) => {
  console.log(JSON.stringify({ method: req.method, path: req.url, credentials: Boolean(req.headers.authorization || req.headers.cookie) }));
  const m = /^\\/v2\\/team\\/app\\/hello\\/(manifests|blobs)\\/([^/]+)$/.exec(req.url);
  if (m && m[1] === 'manifests' && (m[2] === '1' || m[2] === manifestDigest)) {
    res.writeHead(200, { 'content-type': 'application/vnd.oci.image.manifest.v1+json', 'content-length': manifest.length, 'docker-content-digest': manifestDigest });
    return res.end(req.method === 'HEAD' ? undefined : manifest);
  }
  if (m && m[1] === 'blobs' && /^sha256:[a-f0-9]{64}$/.test(m[2]) && fs.existsSync(dir + '/blobs/' + m[2])) {
    const blob = fs.readFileSync(dir + '/blobs/' + m[2]);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': blob.length, 'docker-content-digest': m[2] });
    return res.end(req.method === 'HEAD' ? undefined : blob);
  }
  res.writeHead(req.url === '/v2/' ? 200 : 404, { 'content-type': 'application/json' }).end('{}');
}).listen(8443, '0.0.0.0', () => console.log(JSON.stringify({ listening: 8443 })));
`;

// Builds a minimal image from the sandbox's own git (with git-remote-https,
// git-upload-pack and sh) and its libraries: an image with git, offline.
const GIT_IMAGE_SCRIPT = `set -eu
root="$TMPDIR/git-image"
rm -rf "$root"
mkdir -p "$root/tmp" "$root/data"
for file in /usr/bin/git /usr/lib/git-core/git-remote-https /usr/lib/git-core/git-upload-pack /bin/sh; do
  cp --parents -L "$file" "$root"
  ldd "$file" | awk '$2 == "=>" && $3 ~ /^\\// { print $3 } $1 ~ /^\\// { print $1 }' | while read -r lib; do
    cp --parents -L "$lib" "$root"
  done
done
tar -C "$root" -c . | docker import --change 'ENTRYPOINT ["/usr/bin/git"]' - ${GIT_IMAGE}
rm -rf "$root"`;

// Records a short Playwright video of an animated local page with the
// image's Chromium, then converts it to H.264 MP4 with the system ffmpeg.
const VIDEO_SCRIPT = `
const http = require('node:http');
const { chromium } = require('/app/node_modules/playwright-core');
const page = '<html><body style="margin:0;background:#fff"><div id="box" style="position:absolute;width:80px;height:80px;background:#c33"></div>' +
  '<script>let x = 0; setInterval(() => { x = (x + 9) % 560; box.style.left = x + "px"; }, 40);</script></body></html>';
const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(page); });
server.listen(0, '127.0.0.1', async () => {
  const browser = await chromium.launch();
  const size = { width: 640, height: 360 };
  const context = await browser.newContext({ viewport: size, recordVideo: { dir: process.env.TMPDIR + '/video', size } });
  const tab = await context.newPage();
  await tab.goto('http://127.0.0.1:' + server.address().port + '/');
  await tab.waitForTimeout(2000);
  const video = tab.video();
  await context.close();
  console.log(await video.path());
  await browser.close();
  server.close();
});
`;

/** A page that moves a box, so a video of it has frames that differ. */
const ANIMATED_PAGE =
  '<html><body style="margin:0;background:#fff"><div id="box" style="position:absolute;width:80px;height:80px;background:#c33"></div>' +
  '<script>let x = 0; setInterval(() => { x = (x + 9) % 560; box.style.left = x + "px"; }, 40);</script></body></html>';

/** A server of one page; with `delayMs`, every answer waits that long (a slow page load). */
const SERVER_SCRIPT = (port: number, body: string, delayMs = 0) =>
  `require('node:http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); setTimeout(() => s.end(${JSON.stringify(body)}), ${delayMs}); })` +
  `.listen(${port}, '127.0.0.1', () => console.log('listening on ${port}'));`;

function b64(text: string): string {
  return Buffer.from(text).toString('base64');
}

function hostGit(cwd: string, argv: string[]): void {
  const result = spawnSync('git', argv, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'contract',
      GIT_AUTHOR_EMAIL: 'contract@example.com',
      GIT_COMMITTER_NAME: 'contract',
      GIT_COMMITTER_EMAIL: 'contract@example.com',
    },
  });
  if (result.status !== 0) throw new Error(`git ${argv[0]} failed: ${tail(result.stderr)}`);
}

async function main(): Promise<void> {
  console.error(`sandbox image contract: ${image} under ${runtime} (${prefix})`);

  await check('image contents', async () => {
    const out = dockerOk([
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      'bash',
      image,
      '-ec',
      `# set -e ignores a negated command: each refusal exits explicitly.
       if command -v ssh || ls /usr/bin/ssh* /usr/lib/openssh 2>/dev/null; then echo 'an ssh client'; exit 1; fi
       test "$(id -u sandbox):$(id -g sandbox)" = 1000:1000
       test -s /usr/local/share/sandbox/sentinel.tar
       test -d /tmp && test ! -L /tmp
       ls /ms-playwright | grep -q '^chromium_headless_shell-'
       if ls -d /ms-playwright/chromium-* /ms-playwright/firefox* /ms-playwright/webkit* 2>/dev/null; then exit 1; fi
       dpkg -s libatomic1 >/dev/null
       ffmpeg -hide_banner -encoders | grep -q libx264
       for tool in git jq ip umount bash tini docker dockerd containerd; do command -v "$tool" >/dev/null; done
       docker compose version >/dev/null
       docker buildx version >/dev/null
       task_version=$(task --version | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -1)
       test "$(printf '%s\\n' 3.53.0 "$task_version" | sort -V | head -1)" = 3.53.0
       echo "node $(node --version), task $task_version, $(git --version)"`,
    ]);
    return out;
  });

  created.network = `${prefix}-net`;
  dockerOk(['network', 'create', created.network]);
  const proxy = `${prefix}-proxy`;
  created.containers.add(proxy);
  await check(
    'proxy up',
    async () => {
      dockerOk([
        'run',
        '--detach',
        '--name',
        proxy,
        '--network',
        created.network,
        '--cap-drop',
        'ALL',
        '--user',
        '1000:1000',
        '--entrypoint',
        'node',
        image,
        '-e',
        PROXY_SCRIPT,
      ]);
      await eventually('the proxy to listen', () =>
        logs(proxy).includes('"listening":3128') ? true : undefined,
      );
      proxyAddress = address(proxy);
      return proxyAddress;
    },
    true,
  );
  const proxyLog = () => logs(proxy);

  const name = `${prefix}-sandbox`;
  const volume = `${prefix}-workspace`;
  let client!: DaemonClient;

  await check(
    'start: the daemon listens after dockerd',
    async () => {
      createSandbox(name, volume);
      const started = Date.now();
      client = await ready(name);
      expect(logs(name).includes('"event":"dockerd-ready"'), 'no dockerd-ready before listening');
      return `${Date.now() - started} ms`;
    },
    true,
  );

  await check('health: protocol and revision', async () => {
    const health = await client.health();
    equal(health.protocol, SANDBOX_PROTOCOL, 'protocol');
    equal(health.revision, revision, 'revision');
    expect(typeof health.version === 'string' && health.version.length > 0, 'no version');
    return `protocol ${health.protocol}, version ${health.version}`;
  });

  await check('auth: refused without or with a wrong token', async () => {
    equal((await raw(client, 'GET', 'v1/health', { token: null })).status, 401, 'no token');
    equal(
      (await raw(client, 'GET', 'v1/health', { token: 'x'.repeat(48) })).status,
      401,
      'wrong token',
    );
    equal((await raw(client, 'GET', 'v1/workspace', { token: null })).status, 401, 'workspace');
  });

  await check('exec: node, uid 1000, the fixed environment', async () => {
    const node = await sh(client, 'node --version');
    expect(/^v26\./.test(node), `node ${node}`);
    equal(await sh(client, 'echo "$(id -u):$(id -g)"'), '1000:1000', 'uid:gid');
    equal(await sh(client, 'type -P docker'), '/usr/local/lib/sandbox/bin/docker', 'docker');
    // Not a login shell: no profile can put another PATH before the shim.
    expect(
      (await sh(client, 'echo "$PATH"')).startsWith('/usr/local/lib/sandbox/bin:'),
      'PATH does not start with the shim',
    );
    equal(await sh(client, 'echo "$HOME $TMPDIR"'), '/workspace/.home /workspace/.tmp', 'dirs');
    equal(await sh(client, 'env | grep -c "^SANDBOX_" || true'), '0', 'SANDBOX_ variables');
    equal(
      await sh(client, 'echo "$HTTPS_PROXY $https_proxy $NODE_USE_ENV_PROXY"'),
      `http://${proxyAddress}:3128 http://${proxyAddress}:3128 1`,
      'proxy',
    );
    equal(await sh(client, 'echo "${HTTPS_PROXY:-none}"', { noProxy: true }), 'none', 'noProxy');
    // TMPDIR is the volume's .tmp, owned by uid 1000, and /tmp is a mount of
    // the same directory (as the template may mount it).
    await sh(
      client,
      'touch "$TMPDIR/contract" && test -e /workspace/.tmp/contract && test "$(stat -c %u /workspace/.tmp)" = 1000',
    );
    await tmpIsTheClaims(client);
    return node;
  });

  const tree = path.join(scratch, 'tree');
  await check('upload and changes', async () => {
    fs.mkdirSync(path.join(tree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'package.json'), '{"name":"contract","private":true}\n');
    fs.writeFileSync(path.join(tree, 'src/index.js'), 'console.log("contract");\n');
    fs.writeFileSync(path.join(tree, '.gitignore'), 'ignored.txt\n');
    const upload = await client.uploadTree('demo', tree);
    equal(upload.files, 3, 'uploaded files');
    equal(
      await sh(client, 'stat -c %u:%g /workspace/demo/src/index.js /workspace/demo'),
      '1000:1000\n1000:1000',
      'owners',
    );
    equal(await sh(client, 'git status --porcelain', { cwd: 'demo' }), '', 'git status');
    await sh(
      client,
      'echo "// edited" >> src/index.js && echo x > ignored.txt && rm package.json',
      {
        cwd: 'demo',
      },
    );
    const changes = await client.changes('demo');
    equal(changes.complete, true, 'complete');
    equal(changes.files.map((file) => file.path).join(','), 'src/index.js', 'changed');
    equal(changes.deleted.join(','), 'package.json', 'deleted');
    return `digest ${upload.digest.slice(0, 19)}…`;
  });

  await check('file API: write, read, edit, list, stat, grep, delete; no link escape', async () => {
    const written = await client.writeFile('demo/api/notes.txt', 'one\n');
    equal(written.size, 4, 'written size');
    // Owned by the command account like an uploaded checkout; the new directory too.
    equal(
      await sh(client, 'stat -c %u:%g:%a /workspace/demo/api/notes.txt /workspace/demo/api'),
      '1000:1000:644\n1000:1000:755',
      'owners and modes',
    );
    const read = await client.readFile('demo/api/notes.txt');
    equal(read.content.toString(), 'one\n', 'read back');
    // An edit as Mastra's edit_file does it: read, change, write with the mtime it read.
    await client.writeFile('demo/api/notes.txt', 'two\n', { expectedMtimeMs: read.mtimeMs });
    equal(await sh(client, 'cat /workspace/demo/api/notes.txt'), 'two', 'edited on disk');
    const stale = await client
      .writeFile('demo/api/notes.txt', 'three\n', { expectedMtimeMs: 1 })
      .catch((error: DaemonError) => error.code);
    equal(stale, 'stale', 'a stale edit');
    equal(
      (await client.listFiles('demo/api')).map((entry) => entry.path).join(','),
      'notes.txt',
      'list',
    );
    equal((await client.stat('demo/api/notes.txt')).size, 4, 'stat size');
    // The grep worker runs from the bundle.
    const found = await client.grep({ pattern: 'tw(o)', path: 'demo/api' });
    equal(
      JSON.stringify(found.files),
      '[{"path":"notes.txt","matches":[{"line":1,"column":0,"text":"two"}]}]',
      'grep',
    );
    await client.remove({ path: 'demo/api/notes.txt', directory: false });
    const gone = await client.stat('demo/api/notes.txt').catch((error: DaemonError) => error.code);
    equal(gone, 'no-such-path', 'deleted');
    // A link a command planted out of the checkout is never followed.
    await sh(client, 'ln -s /etc /workspace/demo/escape && ln -s /etc/passwd /workspace/demo/pw');
    const escapes = await Promise.all([
      client.readFile('demo/escape/passwd').catch((error: DaemonError) => error.code),
      client.readFile('demo/pw').catch((error: DaemonError) => error.code),
      client.writeFile('demo/escape/contract.txt', 'x').catch((error: DaemonError) => error.code),
      client.writeFile('demo/pw', 'x').catch((error: DaemonError) => error.code),
    ]);
    equal(escapes.join(','), 'refused,refused,refused,refused', 'link escapes');
    equal(
      await sh(client, 'test ! -e /etc/contract.txt && head -c 5 /etc/passwd'),
      'root:',
      '/etc untouched',
    );
    await sh(client, 'rm /workspace/demo/escape /workspace/demo/pw && rmdir /workspace/demo/api');
  });

  await check('background process: port, logs, stop', async () => {
    const id = await client.startProcess({
      command: `node -e ${shellQuote(SERVER_SCRIPT(34567, 'ok'))}`,
    });
    await listening(client, id, 34567);
    const status = await eventually('the log line', async () => {
      const value = await client.processStatus(id);
      return value.output.includes('listening on 34567') ? value : undefined;
    });
    expect(status.running, 'not running');
    const end = await client.stopProcess(id);
    equal(end.running, false, 'running after stop');
    equal(await client.portOpen(34567), false, 'port after stop');
  });

  await check('dockerd and the sentinel', async () => {
    const version = await sh(client, "docker version --format '{{.Server.Version}}'");
    equal(
      await sh(client, `docker inspect --format '{{.State.Running}}' ${SENTINEL_CONTAINER}`),
      'true',
      'sentinel running',
    );
    equal(
      await sh(
        client,
        `docker image inspect --format '{{index .Config.Labels "${SENTINEL_LABEL}"}}' ${SENTINEL_IMAGE}`,
      ),
      '1',
      'sentinel label',
    );
    await sh(client, `docker run --rm ${SENTINEL_IMAGE} --exit`);
    // As PID 1 the sentinel handles SIGTERM: docker stop needs no timeout.
    const exit = await sh(
      client,
      `docker run -d --name contract-sentinel ${SENTINEL_IMAGE} >/dev/null
       docker stop -t 30 contract-sentinel >/dev/null
       docker inspect --format '{{.State.ExitCode}}' contract-sentinel
       docker rm contract-sentinel >/dev/null`,
    );
    equal(exit, '0', 'sentinel exit code after docker stop');
    const driver = await sh(client, "docker info --format '{{.Driver}}'");
    return `Docker ${version}, storage ${driver}`;
  });

  await check('sentinel: survives a prune, comes back after stop, prune and rm', async () => {
    await sh(client, 'docker system prune -af >/dev/null');
    equal(
      await sh(client, `docker inspect --format '{{.State.Running}}' ${SENTINEL_CONTAINER}`),
      'true',
      'running after prune',
    );
    const back = (what: string) =>
      eventually(
        `the sentinel back after ${what}`,
        async () =>
          (
            await client.exec({
              command: `docker inspect --format '{{.State.Running}}' ${SENTINEL_CONTAINER}`,
              timeoutMs: 30_000,
            })
          ).output.trim() === 'true'
            ? true
            : undefined,
        30_000,
      );
    await sh(
      client,
      `docker stop ${SENTINEL_CONTAINER} >/dev/null && docker system prune -af >/dev/null`,
    );
    await back('stop and prune');
    await sh(client, `docker image inspect ${SENTINEL_IMAGE} >/dev/null`);
    await sh(client, `docker rm -f ${SENTINEL_CONTAINER} >/dev/null`);
    await back('rm -f');
  });

  await check('compose: a two-service stack with host networking', async () => {
    const compose = [
      'services:',
      ...['one', 'two'].flatMap((service) => [
        `  ${service}:`,
        `    image: ${SENTINEL_IMAGE}`,
        '    network_mode: host',
        '    pull_policy: never',
      ]),
    ].join('\n');
    const out = await sh(
      client,
      `mkdir -p "$TMPDIR/compose" && cd "$TMPDIR/compose" && echo ${b64(compose)} | base64 -d > compose.yaml
       docker compose -p contract up -d --wait >/dev/null 2>&1
       docker compose -p contract ps --format '{{.Service}}={{.State}}' | sort | tr '\\n' ' '
       docker compose -p contract down --timeout 10 >/dev/null 2>&1`,
    );
    equal(out, 'one=running two=running', 'services');
  });

  await check('docker run: the shim reaches the proxy', async () => {
    await sh(client, GIT_IMAGE_SCRIPT, { timeoutMs: 180_000 });
    const before = proxyLog();
    const result = await client.exec({
      command: `docker run --rm ${GIT_IMAGE} ls-remote https://allowed.example.com/team/repo.git`,
      timeoutMs: 60_000,
    });
    expect(result.exitCode !== 0, 'ls-remote succeeded without a route');
    expect(/403/.test(result.output), `no proxy refusal: ${tail(result.output)}`);
    const after = proxyLog().slice(before.length);
    expect(
      after.includes('"target":"allowed.example.com:443"'),
      `the proxy saw no CONNECT: ${tail(after)}`,
    );
    // The CLI's proxies setting and the shim's SSH guard reach the container.
    const env = await sh(
      client,
      `docker run --rm --entrypoint /bin/sh ${GIT_IMAGE} -c 'echo "$HTTPS_PROXY|$GIT_SSH_COMMAND|$GIT_CONFIG_GLOBAL"'`,
    );
    equal(
      env,
      `http://${proxyAddress}:3128|ssh -o BatchMode=yes -o ConnectTimeout=5|/workspace/.git-deps/gitconfig`,
      'container environment',
    );
  });

  await check('git dependency: a clone inside docker run resolves to the bundle', async () => {
    const repo = path.join(scratch, 'lib');
    fs.mkdirSync(repo, { recursive: true });
    hostGit(repo, ['init', '-q', '--initial-branch=main']);
    fs.writeFileSync(path.join(repo, 'README'), 'contract-dependency\n');
    hostGit(repo, ['add', 'README']);
    hostGit(repo, ['commit', '-qm', 'dependency']);
    hostGit(repo, ['bundle', 'create', '-q', path.join(scratch, 'lib.bundle'), '--all']);
    const provided = await ndjson<GitDependencyResult>(
      client,
      'PUT',
      'v1/git-deps/git.example.com/team/lib',
      {
        body: fs.readFileSync(path.join(scratch, 'lib.bundle')),
        contentType: GIT_BUNDLE_MEDIA_TYPE,
      },
    );
    expect(provided.urls.includes('git@git.example.com:team/lib.git'), JSON.stringify(provided));
    const content = await sh(
      client,
      `docker run --rm --entrypoint /bin/sh ${GIT_IMAGE} -c 'git clone -q git@git.example.com:team/lib.git /tmp/lib 2>/dev/null && read -r line < /tmp/lib/README && echo "$line"'`,
    );
    equal(content, 'contract-dependency', 'cloned content');
    // An SSH URL that was not provided fails at once (no ssh client; port 22 is dropped anyway).
    const started = Date.now();
    const other = await client.exec({
      command: `docker run --rm ${GIT_IMAGE} clone -q git@git.example.com:team/other.git /tmp/other`,
      timeoutMs: 60_000,
    });
    expect(other.exitCode !== 0, 'unprovided SSH clone succeeded');
    expect(Date.now() - started < 15_000, `unprovided SSH clone took ${Date.now() - started} ms`);
  });

  // sandbox-check --develop's own parts, offline: its image script, its
  // fixture stack through the generated override, a clone in its image.
  await check(
    'registry proxy CA: installed for dockerd, no login for its host, a cold pull through it',
    async () => {
      const registry = registryFixture();
      const standIn = `${prefix}-registry`;
      created.containers.add(standIn);
      dockerOk([
        'run',
        '--detach',
        '--name',
        standIn,
        '--network',
        created.network,
        '--network-alias',
        REGISTRY_ALIAS,
        '--cap-drop',
        'ALL',
        '--user',
        '1000:1000',
        '--mount',
        `type=bind,src=${registry.dir},dst=/registry,readonly`,
        '--entrypoint',
        'node',
        image,
        '-e',
        REGISTRY_SCRIPT,
      ]);
      await eventually('the registry stand-in to listen', () =>
        logs(standIn).includes('"listening":8443') ? true : undefined,
      );
      // Without the CA the same pull fails on the certificate.
      const untrusted = await client.exec({
        command: `docker pull ${REGISTRY_IMAGE}`,
        timeoutMs: 120_000,
      });
      expect(untrusted.exitCode !== 0, 'a pull without the CA succeeded');
      expect(
        /x509|certificate/i.test(untrusted.output),
        `no certificate error: ${tail(untrusted.output)}`,
      );

      const trusted = `${prefix}-trusted`;
      createSandbox(trusted, `${prefix}-trusted-workspace`, [
        '--mount',
        `type=bind,src=${registry.certs},dst=/etc/sandbox/certs.d,readonly`,
        '--mount',
        `type=bind,src=${registry.login},dst=/etc/sandbox/docker/config.json,readonly`,
      ]);
      const trustedClient = await ready(trusted);
      expect(
        logs(trusted).includes(
          `"event":"registry-trust","caHosts":["${REGISTRY_HOST}"],"registryConfig":"filtered"`,
        ),
        'no registry-trust line',
      );
      equal(
        await sh(trustedClient, `stat -c '%u:%g %a' /etc/docker/certs.d/${REGISTRY_HOST}/ca.crt`),
        '0:0 644',
        'installed CA',
      );
      equal(
        await sh(
          trustedClient,
          `node -p 'const c = JSON.parse(require("node:fs").readFileSync(process.env.DOCKER_CONFIG + "/config.json", "utf8")); Object.keys(c).join(",") + " " + Object.keys(c.auths).join(",")'`,
        ),
        `auths,proxies ${OTHER_REGISTRY_HOST}`,
        'command Docker config',
      );
      const before = logs(standIn).length;
      await sh(
        trustedClient,
        `docker pull ${REGISTRY_IMAGE} && docker image inspect ${REGISTRY_IMAGE} >/dev/null`,
        {
          timeoutMs: 180_000,
        },
      );
      const requests = logs(standIn)
        .slice(before)
        .split('\n')
        .filter((line) => line.startsWith('{"method"'))
        .map((line) => JSON.parse(line) as { method: string; path: string; credentials: boolean });
      expect(requests.length >= 3, `the stand-in saw ${requests.length} requests`);
      expect(
        requests.every((r) => !r.credentials),
        'a request carried credentials',
      );
      return requests
        .map((r) => `${r.method} ${r.path.replace(/sha256:[a-f0-9]{64}/, 'sha256:…')}`)
        .join(', ');
    },
  );

  await check('develop: the check image, its stack by service name, a clone in it', async () => {
    const tag = 'contract/develop:1';
    await sh(client, DEVELOP_IMAGE_SCRIPT, {
      env: { CHECK_IMAGE: tag, CHECK_ID: 'contract' },
      timeoutMs: 180_000,
    });
    const versions = await sh(
      client,
      `docker run --rm ${tag} node --version && docker run --rm ${tag} git --version`,
    );
    expect(/^v\d+\.\d+\.\d+\ngit version /.test(versions), `the image's tools: ${versions}`);
    const dir = path.join(scratch, 'develop');
    for (const [name, content] of Object.entries(DEVELOP_FIXTURE)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    await client.uploadTree('develop', dir);
    const override = generateComposeOverride(
      [{ path: 'compose.yaml', content: DEVELOP_FIXTURE['compose.yaml']! }],
      { projectName: 'contract-develop' },
    );
    // As compose_up does: the daemon stores the override outside the checkout. A
    // command's file of the name the override once had is neither changed nor used.
    const theirs = 'services:\n  web:\n    environment:\n      THEIRS: "1"\n';
    await sh(client, `printf '%b' ${shellQuote(theirs)} > docker-compose.support-agent.yml`, {
      cwd: 'develop',
    });
    const stored = await client.storeComposeOverride('contract-develop', override.yaml);
    const { baseArgv, upArgv, downArgv } = override.commands(stored);
    equal(stored, '/workspace/.sandbox/compose-overrides/contract-develop.yml', 'stored override');
    const env = { CHECK_IMAGE: tag, CHECK_MARKER: 'contract-marker', GOPRIVATE: 'contract.test' };
    equal(
      await sh(client, `docker run --rm ${tag} printenv GOPRIVATE`, { env }),
      'contract.test',
      'docker run GOPRIVATE',
    );
    const base = baseArgv.map(shellQuote).join(' ');
    try {
      await sh(client, `${upArgv.map(shellQuote).join(' ')} >/dev/null 2>&1`, {
        cwd: 'develop',
        env,
      });
      for (const service of override.report.services) {
        const port = service.listens[0]!.port;
        expect(await client.waitForPort(port, 60_000), `${service.name} never listened on ${port}`);
      }
      const web = override.report.services.find((s) => s.name === 'web')!.listens[0]!.port;
      const page = await sh(
        client,
        `node -e "fetch('http://127.0.0.1:${web}/').then(async (r) => console.log(r.status, await r.text()))"`,
        { noProxy: true },
      );
      expect(
        page.startsWith('200 ') && page.includes('api answered: contract-marker'),
        `web did not reach api by name: ${tail(page)}`,
      );
      equal(
        await sh(client, `${base} exec -T api printenv GOPRIVATE`, { cwd: 'develop', env }),
        'contract.test',
        'Compose service GOPRIVATE',
      );
      const resolved = await sh(
        client,
        `${base} exec -T api node -e "require('node:dns').lookup('web', (e, a) => console.log(e ? e.code : a))"`,
        { cwd: 'develop', env },
      );
      equal(resolved, '127.0.0.1', 'web inside api');
      // Compose merged the stored override, never the checkout's file.
      const merged = await sh(client, `${base} config --format json`, { cwd: 'develop', env });
      expect(!merged.includes('THEIRS'), 'the checkout file was used as an override');
      const services = (JSON.parse(merged) as { services: Record<string, Record<string, unknown>> })
        .services;
      for (const [name, service] of Object.entries(services))
        equal(service.network_mode, 'host', `${name}'s network mode`);
    } finally {
      await sh(client, `${downArgv.join(' ')} >/dev/null 2>&1`, { cwd: 'develop', env });
    }
    equal(
      await sh(client, 'cat docker-compose.support-agent.yml', { cwd: 'develop' }),
      theirs.trim(),
      "the command's file",
    );
    // The bundle of the previous check, cloned inside the check image.
    const cloned = await sh(
      client,
      `docker run --rm ${tag} sh -c 'git clone -q git@git.example.com:team/lib.git /tmp/lib && read -r line < /tmp/lib/README && echo "$line"'`,
    );
    equal(cloned, 'contract-dependency', 'cloned content in the check image');
    return versions.replace('\n', ', ');
  });

  await check(
    'compose overrides: outside the checkouts, readable but not writable by commands',
    async () => {
      const dir = '/workspace/.sandbox/compose-overrides';
      const stored = await client.storeComposeOverride('contract-owner', 'services: {}\n');
      equal(stored, `${dir}/contract-owner.yml`, 'stored path');
      equal(
        await sh(client, `stat -c %u:%a ${dir} ${stored} && cat ${stored}`),
        '0:755\n0:644\nservices: {}',
        'owners, modes and content',
      );
      // A command (uid 1000) can neither plant a link or file there nor change one.
      for (const command of [
        `ln -s /tmp/elsewhere ${dir}/planted.yml`,
        `touch ${dir}/planted.yml`,
        `printf x > ${stored}`,
        `rm -f ${stored}`,
        `ln -sf /tmp/elsewhere ${stored}`,
      ]) {
        const result = await client.exec({ command, timeoutMs: 10_000 });
        expect(result.exitCode !== 0, `a command could: ${command}`);
      }
      equal(
        await sh(client, `ls -A ${dir} && cat ${stored}`),
        'contract-develop.yml\ncontract-owner.yml\nservices: {}',
        'the directory',
      );
      return stored;
    },
  );

  await check(
    'compose overrides: a claim root commands could write is the daemon’s before it listens',
    async () => {
      // A claim as a provisioner may hand it over: root 0777, owned by uid 1000.
      const open = `${prefix}-open`;
      const openVolume = `${prefix}-open-workspace`;
      created.volumes.add(openVolume);
      onVolume(openVolume, ['sh', '-c', 'mkdir -p /w/.tmp && chmod 0777 /w && chown 1000:1000 /w']);
      createSandbox(open, openVolume);
      const openClient = await ready(open);
      equal(
        await sh(openClient, 'stat -c %u:%g:%a /workspace /workspace/.sandbox'),
        '0:0:755\n0:0:755',
        'the root and .sandbox',
      );
      // A command (uid 1000) can't add anything at the top level, nor rename
      // `.sandbox` or substitute the override directory.
      for (const command of [
        'mkdir /workspace/planted',
        'mv /workspace/.sandbox /workspace/.sandbox-moved',
        'mv /workspace/.sandbox/compose-overrides /workspace/.sandbox/moved',
        'mkdir /workspace/.sandbox/planted',
        'ln -s /tmp /workspace/.sandbox/compose-overrides-planted',
      ]) {
        const result = await openClient.exec({ command, timeoutMs: 10_000 });
        expect(result.exitCode !== 0, `a command could: ${command}`);
      }
      // The normal flows: an upload, a command in it, and a Compose stack with a stored override.
      const openTree = path.join(scratch, 'open-tree');
      fs.mkdirSync(openTree);
      fs.writeFileSync(
        path.join(openTree, 'compose.yaml'),
        `services:\n  one:\n    image: ${SENTINEL_IMAGE}\n    pull_policy: never\n`,
      );
      equal((await openClient.uploadTree('open', openTree)).files, 1, 'uploaded files');
      equal(await sh(openClient, 'id -u && ls', { cwd: 'open' }), '1000\ncompose.yaml', 'command');
      const stored = await openClient.storeComposeOverride(
        'contract-open',
        'services:\n  one:\n    network_mode: host\n',
      );
      const compose = `docker compose -p contract-open -f compose.yaml -f ${stored}`;
      equal(
        await sh(
          openClient,
          `${compose} up -d --wait >/dev/null 2>&1 && ${compose} ps --format '{{.Service}}={{.State}}' && ` +
            `docker inspect --format '{{.HostConfig.NetworkMode}}' contract-open-one-1 && ` +
            `${compose} down --timeout 5 >/dev/null 2>&1`,
          { cwd: 'open' },
        ),
        'one=running\nhost',
        'compose up with the stored override',
      );
      dockerOk(['stop', '--time', '60', open], { timeoutMs: 120_000 });
      // A `.sandbox` a command could have made there (uid 1000) is never trusted: the start fails.
      onVolume(openVolume, ['chown', '1000:1000', '/w/.sandbox']);
      const message = path.join(scratch, 'open-termination-log');
      fs.writeFileSync(message, '');
      fs.chmodSync(message, 0o666);
      const refused = `${prefix}-open-refused`;
      createSandbox(refused, openVolume, [
        '--mount',
        `type=bind,src=${message},dst=/dev/termination-log`,
      ]);
      await eventually(
        'the refused sandbox to exit',
        () => (running(refused) ? undefined : true),
        READY_MS,
      );
      equal(inspect(refused, '{{.State.ExitCode}}'), '1', 'exit code');
      expect(!logs(refused).includes('"event":"listening"'), 'it listened');
      expect(!logs(refused).includes('"event":"dockerd-ready"'), 'it started dockerd');
      const text = fs.readFileSync(message, 'utf8');
      equal(
        text,
        "workspace-unsafe: /workspace/.sandbox belongs to uid 1000, not the daemon's uid 0",
        'termination message',
      );
      for (const container of [open, refused]) {
        docker(['rm', '--force', '--volumes', container]);
        created.containers.delete(container);
      }
      return text;
    },
  );

  await check('screenshot: real Chromium, a PNG', async () => {
    const id = await client.startProcess({
      command: `node -e ${shellQuote(SERVER_SCRIPT(34568, '<html><body style="background:#2a6"><h1>contract</h1></body></html>'))}`,
    });
    try {
      await listening(client, id, 34568);
      const shot = await client.screenshot({
        url: 'http://127.0.0.1:34568/',
        width: 800,
        height: 600,
      });
      const png = Buffer.from(shot.pngB64, 'base64');
      equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
      equal(png.readUInt32BE(16), 800, 'width');
      equal(png.readUInt32BE(20), 600, 'height');
      // The copy in the media directory, which belongs to the daemon.
      const copy = await client.media(shot.name);
      equal(copy.contentType, 'image/png', 'media type');
      expect(copy.content.equals(png), 'the media copy differs from the answered PNG');
      equal(
        await sh(client, `stat -c %u:%a /workspace/.media /workspace/.media/${shot.name}`),
        '0:755\n0:644',
        'media owners',
      );
      const planted = await client.exec({
        command: 'touch /workspace/.media/x',
        timeoutMs: 10_000,
      });
      expect(planted.exitCode !== 0, 'a command could write into the media directory');
      return `${png.length} bytes, ${shot.consoleErrors.length} console errors, ${shot.name}`;
    } finally {
      await client.stopProcess(id).catch(() => undefined);
    }
  });

  await check('video: POST /v1/video keeps an H.264 MP4 in the media directory', async () => {
    const id = await client.startProcess({
      command: `node -e ${shellQuote(SERVER_SCRIPT(34569, ANIMATED_PAGE))}`,
    });
    try {
      await listening(client, id, 34569);
      const video = await client.video({
        url: 'http://127.0.0.1:34569/',
        seconds: 2,
        width: 640,
        height: 360,
      });
      const file = `/workspace/.media/${video.name}`;
      // ffprobe prints the fields in its own order: codec, width, height, pixel format.
      const [stream, box] = (
        await sh(
          client,
          `ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,pix_fmt -of csv=p=0 ${file} | tr , ' '; ` +
            `dd if=${file} bs=1 skip=4 count=4 2>/dev/null`,
        )
      ).split('\n');
      equal(stream, 'h264 640 360 yuv420p', 'codec, size and pixel format');
      equal(box, 'ftyp', 'MP4 header');
      const fetched = await client.media(video.name);
      equal(fetched.contentType, 'video/mp4', 'media type');
      equal(fetched.content.length, video.bytes, 'bytes');
      const measured = await probedSeconds(client, video.name);
      expect(
        Math.abs(video.durationMs - measured * 1000) <= 0.5,
        `the result says ${video.durationMs} ms, ffprobe ${measured} s`,
      );
      const tooLong = await client
        .video({ url: 'http://127.0.0.1:34569/', seconds: 31 })
        .catch((error: DaemonError) => error.code);
      equal(tooLong, 'invalid-video', 'over the length bound');
      return `${video.bytes} bytes, ${video.durationMs} ms`;
    } finally {
      await client.stopProcess(id).catch(() => undefined);
    }
  });

  await check('video: a page that loads for 5 s gives 2 s of the loaded page', async () => {
    // A dark page, so its frames differ from the white one Chromium shows while it loads.
    const page = ANIMATED_PAGE.replace('background:#fff', 'background:#036');
    const id = await client.startProcess({
      command: `node -e ${shellQuote(SERVER_SCRIPT(34570, page, 5000))}`,
    });
    try {
      await listening(client, id, 34570);
      const video = await client.video({
        url: 'http://127.0.0.1:34570/',
        seconds: 2,
        width: 320,
        height: 240,
      });
      const seconds = await probedSeconds(client, video.name);
      // The encoder may end a frame or two early, never later than the request.
      expect(seconds > 1.5 && seconds <= 2.05, `the MP4 lasts ${seconds} s, not 2 s`);
      // The result reports the measured length, within the rounding to milliseconds.
      expect(
        Math.abs(video.durationMs - seconds * 1000) <= 0.5,
        `the result says ${video.durationMs} ms, ffprobe ${seconds} s`,
      );
      // The MP4 is the recording's last 2 s: its first frame already shows the
      // loaded page (dark), not the load (white). Red channel of the mean colour.
      const pixel = await sh(
        client,
        `ffmpeg -v error -nostdin -i /workspace/.media/${video.name} -frames:v 1 -vf scale=1:1 ` +
          `-f rawvideo -pix_fmt rgb24 - | od -An -tu1`,
      );
      const red = Number(pixel.split(/\s+/)[0]);
      expect(/^\d+\s+\d+\s+\d+$/.test(pixel), `no first frame: ${JSON.stringify(pixel)}`);
      expect(red < 128, `the first frame is the page's load (red channel ${red}), not the page`);
      return `${seconds} s, reported ${video.durationMs} ms, first frame red ${red}`;
    } finally {
      await client.stopProcess(id).catch(() => undefined);
    }
  });

  await check('video: Playwright recordVideo, then H.264 MP4 with ffmpeg', async () => {
    const out = await sh(
      client,
      `set -e
       echo ${b64(VIDEO_SCRIPT)} | base64 -d > "$TMPDIR/video.cjs"
       webm=$(node "$TMPDIR/video.cjs" | tail -1)
       ffmpeg -loglevel error -y -i "$webm" -c:v libx264 -pix_fmt yuv420p "$TMPDIR/video.mp4"
       printf '%s %s %s' "$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of default=nw=1:nk=1 "$TMPDIR/video.mp4")" \\
         "$(dd if="$TMPDIR/video.mp4" bs=1 skip=4 count=4 2>/dev/null)" "$(stat -c %s "$TMPDIR/video.mp4")"`,
      { env: { PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright' }, noProxy: true, timeoutMs: 180_000 },
    );
    const [codec, box, bytes] = out.split(' ');
    equal(codec, 'h264', 'codec');
    equal(box, 'ftyp', 'MP4 header');
    return `${bytes} bytes`;
  });

  // --- lifecycle (the daemon README's "Tests"; required under gVisor) --------

  await check(
    'start, stop, start: network reset, containers and images kept',
    async () => {
      await sh(
        client,
        `docker run --rm -v contract-data:/data --entrypoint /bin/sh ${GIT_IMAGE} -c 'echo kept > /data/kept'
         mkdir -p "$TMPDIR/kept" && cd "$TMPDIR/kept"
         printf 'services:\\n  kept:\\n    image: ${SENTINEL_IMAGE}\\n    network_mode: host\\n    pull_policy: never\\n    restart: unless-stopped\\n' > compose.yaml
         docker compose -p kept up -d --wait >/dev/null 2>&1`,
      );
      // The path the truncation checks below damage, on this Docker version.
      dockerOk(['exec', name, 'test', '-f', `/workspace/${META_DB}`]);
      dockerOk(['stop', '--time', '60', name], { timeoutMs: 120_000 });
      equal(inspect(name, '{{.State.ExitCode}}'), '0', 'exit code of a clean stop');
      expect(logs(name).includes('"signal":"SIGTERM"'), 'the daemon saw no SIGTERM');
      onVolume(volume, ['test', '-e', '/w/.sandbox/clean-stop']);
      dockerOk(['start', name]);
      client = await ready(name);
      const report = await client.workspace();
      equal(report.networkStateReset, true, 'networkStateReset');
      equal(report.dockerStateReset, false, 'dockerStateReset');
      equal(report.dockerStoreSuspect, false, 'dockerStoreSuspect');
      expect(logs(name).includes('"previousStop":"clean"'), 'no clean previous stop logged');
      await eventually('the restart-policy container and the sentinel running', async () =>
        (
          await client.exec({
            command: `docker inspect --format '{{.State.Running}}' kept-kept-1 ${SENTINEL_CONTAINER} | sort -u`,
            timeoutMs: 30_000,
          })
        ).output.trim() === 'true'
          ? true
          : undefined,
      );
      await sh(client, `docker image inspect ${GIT_IMAGE} >/dev/null`);
      // The restart emptied the existing `.tmp`: the /tmp mount must still
      // be that directory, or dockerd can't create a container.
      await tmpIsTheClaims(client);
      await sh(client, `docker run --rm ${SENTINEL_IMAGE} --exit`);
    },
    true,
  );

  const damaged = async (how: 'clean' | 'unclean') => {
    if (how === 'clean') dockerOk(['stop', '--time', '60', name], { timeoutMs: 120_000 });
    else dockerOk(['kill', name]);
    onVolume(volume, ['truncate', '-s', '0', `/w/${META_DB}`]);
    dockerOk(['start', name]);
    client = await ready(name);
    const report = await client.workspace();
    equal(report.dockerStoreSuspect, true, 'dockerStoreSuspect');
    equal(report.dockerStateReset, false, 'dockerStateReset');
    const checked = await ndjson<DockerCheckResult>(client, 'POST', 'v1/docker/check');
    equal(JSON.stringify(checked), '{"ok":false,"reason":"store-suspect"}', 'docker check');
    const status = await reset(client);
    equal(status.ok, true, `reset (${status.error})`);
    equal(
      dockerOk(['exec', name, 'cat', '/workspace/docker/volumes/contract-data/_data/kept']),
      'kept',
      'the named volume',
    );
    const after = await eventually('the reset record removed', async () => {
      const value = await client.workspace();
      return value.dockerReset === null ? value : undefined;
    });
    equal(after.dockerStoreSuspect, false, 'dockerStoreSuspect after the reset');
    equal(after.volumesReset, false, 'volumesReset');
    await eventually('the sentinel running', async () =>
      (
        await client.exec({
          command: `docker inspect --format '{{.State.Running}}' ${SENTINEL_CONTAINER}`,
          timeoutMs: 30_000,
        })
      ).output.trim() === 'true'
        ? true
        : undefined,
    );
  };
  await check(
    'truncated meta.db after a clean stop: suspect, check fails, reset keeps volumes',
    () => damaged('clean'),
  );
  await check(
    'truncated meta.db after an unclean stop: suspect, check fails, reset keeps volumes',
    () => damaged('unclean'),
  );

  await check('reset with busy mounts after dockerd was killed', async () => {
    await sh(client, `docker run -d --name busy ${SENTINEL_IMAGE} >/dev/null`);
    dockerOk(['exec', name, 'pkill', '-9', '-x', 'dockerd']);
    const status = await reset(client);
    equal(status.ok, true, `reset (${status.error})`);
    equal(
      dockerOk(['exec', name, 'sh', '-c', 'ls -d /workspace/docker.aside-* 2>/dev/null | wc -l']),
      '0',
      'aside roots left',
    );
    await sh(client, 'docker info >/dev/null');
  });

  await check('termination message: a failed reset ends the start', async () => {
    const failing = `${prefix}-failing`;
    const failingVolume = `${prefix}-failing-workspace`;
    const message = path.join(scratch, 'termination-log');
    fs.writeFileSync(message, '');
    fs.chmodSync(message, 0o666);
    const broken = path.join(scratch, 'daemon.json');
    fs.writeFileSync(broken, '{"this is": not json');
    createSandbox(failing, failingVolume, [
      '--mount',
      `type=bind,src=${message},dst=/dev/termination-log`,
      '--mount',
      `type=bind,src=${broken},dst=/etc/docker/daemon.json,readonly`,
    ]);
    await eventually(
      'the failing sandbox to exit',
      () => (running(failing) ? undefined : true),
      READY_MS,
    );
    equal(inspect(failing, '{{.State.ExitCode}}'), '1', 'exit code');
    expect(!logs(failing).includes('"event":"listening"'), 'it listened');
    const text = fs.readFileSync(message, 'utf8');
    expect(
      text.startsWith('docker-reset-failed: dockerd failed on the fresh root: '),
      `termination message: ${tail(text, 300)}`,
    );
    equal(
      onVolume(failingVolume, [
        'node',
        '-p',
        'JSON.parse(require("node:fs").readFileSync("/w/.sandbox/docker-reset.json", "utf8")).phase',
      ]),
      'requested',
      'reset record',
    );
    // Without the broken file the next start finishes the reset before it listens.
    const healed = `${prefix}-healed`;
    createSandbox(healed, failingVolume);
    const healedClient = await ready(healed);
    const report = await healedClient.workspace();
    equal(report.dockerStateReset, true, 'dockerStateReset');
    return tail(text, 160);
  });
}

/** /tmp is the claim's `.tmp`: a file written through one shows through the other. */
async function tmpIsTheClaims(client: DaemonClient): Promise<void> {
  const marker = `tmp-mount-${crypto.randomBytes(4).toString('hex')}`;
  await sh(
    client,
    `echo ${marker} > /tmp/${marker} && test "$(cat /workspace/.tmp/${marker})" = ${marker} && rm /workspace/.tmp/${marker}`,
  );
}

/** One tar entry (a regular file) and the end-of-archive blocks. */
function tarFile(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}

function sha256(content: Buffer | string): string {
  return `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
}

/**
 * The registry check's disposable material in the scratch directory: a CA
 * and a leaf for the synthetic registry name (openssl), the CA mount as the
 * deployment would lay it out, a synthetic registry login, and one image
 * (manifest, config and a one-file layer) for the stand-in to serve.
 */
function registryFixture(): { dir: string; certs: string; login: string } {
  const dir = path.join(scratch, 'registry');
  fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
  const openssl = (args: string[]) => {
    const result = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`openssl ${args[0]}: ${tail(result.stderr)}`);
  };
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl([
    'req',
    '-x509',
    ...ec,
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
    '-days',
    '1',
    '-subj',
    '/CN=contract registry CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign',
    '-addext',
    `nameConstraints=critical,permitted;DNS:${REGISTRY_HOST}`,
  ]);
  openssl(['req', ...ec, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=leaf']);
  fs.writeFileSync(
    path.join(dir, 'leaf.ext'),
    `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${REGISTRY_HOST}\n`,
  );
  openssl([
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    '1',
    '-extfile',
    'leaf.ext',
    '-out',
    'leaf.crt',
  ]);
  fs.rmSync(path.join(dir, 'ca.key'));
  const certs = path.join(scratch, 'certs.d');
  fs.mkdirSync(path.join(certs, REGISTRY_HOST), { recursive: true });
  fs.copyFileSync(path.join(dir, 'ca.crt'), path.join(certs, REGISTRY_HOST, 'ca.crt'));
  const login = path.join(scratch, 'registry-login.json');
  fs.writeFileSync(
    login,
    JSON.stringify({
      auths: {
        [REGISTRY_HOST]: { auth: Buffer.from(`contract:${token}`).toString('base64') },
        [OTHER_REGISTRY_HOST]: { auth: Buffer.from('contract:other').toString('base64') },
      },
    }),
  );
  const layerTar = tarFile('hello.txt', Buffer.from('contract-registry\n'));
  const layer = zlib.gzipSync(layerTar);
  const config = Buffer.from(
    JSON.stringify({
      architecture: os.arch() === 'arm64' ? 'arm64' : 'amd64',
      os: 'linux',
      config: {},
      rootfs: { type: 'layers', diff_ids: [sha256(layerTar)] },
    }),
  );
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: sha256(config),
        size: config.length,
      },
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
          digest: sha256(layer),
          size: layer.length,
        },
      ],
    }),
  );
  for (const blob of [config, layer]) fs.writeFileSync(path.join(dir, 'blobs', sha256(blob)), blob);
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(dir, 'manifest.digest'), sha256(manifest));
  // The stand-in runs as uid 1000 and reads its files through the bind mount.
  const readable = (target: string): void => {
    const directory = fs.statSync(target).isDirectory();
    fs.chmodSync(target, directory ? 0o755 : 0o644);
    if (directory) for (const name of fs.readdirSync(target)) readable(path.join(target, name));
  };
  fs.chmodSync(scratch, 0o755);
  readable(dir);
  readable(certs);
  fs.chmodSync(login, 0o644);
  return { dir, certs, login };
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

function cleanup(): void {
  for (const container of created.containers) docker(['rm', '--force', '--volumes', container]);
  for (const volume of created.volumes) docker(['volume', 'rm', '--force', volume]);
  if (created.network) docker(['network', 'rm', created.network]);
  fs.rmSync(scratch, { recursive: true, force: true });
}

function summary(): number {
  const failed = results.filter((result) => result.status !== 'pass');
  console.log(`\nSandbox image contract (${runtime}): ${image}`);
  for (const result of results) {
    const seconds = (result.ms / 1000).toFixed(1).padStart(6);
    console.log(
      `${result.status.toUpperCase().padEnd(8)}${seconds}s  ${result.name}${
        result.status === 'pass' ? '' : `: ${result.detail}`
      }`,
    );
  }
  console.log(
    `${results.length - failed.length}/${results.length} checks passed under ${runtime}.`,
  );
  return failed.length === 0 ? 0 : 1;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
}

let code = 1;
try {
  await main();
  code = summary();
} catch (error) {
  console.error(`contract test aborted: ${error instanceof Error ? error.message : String(error)}`);
  summary();
} finally {
  if (code !== 0 && created.containers.size > 0) {
    for (const container of created.containers)
      console.error(`--- logs of ${container} ---\n${tail(logs(container), 4000)}`);
  }
  cleanup();
}
process.exit(code);
