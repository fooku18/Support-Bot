/** Native deployment authority. No legacy runtime or store fallback. */
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from './env-contract.mjs';
import { composeHostEnvironment } from './compose-environment.mjs';
import {
  activeModelConnections,
  parseModelCatalog,
  vertexModelLocation,
} from './model-catalog.mjs';

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** The mode of the last test:stack:up. Env files never select stub mode. */
export const MODEL_MODE_FILE = 'model-mode';
export const MODEL_MODES = ['gateway', 'stub'];
/** The coding mode of the last test:stack:up (`off` unless asked for). Env files never select it. */
export const CODING_MODE_FILE = 'coding-mode';
export const CODING_MODES = ['off', 'explore', 'sandbox', 'publish', 'babysit', 'review'];
/**
 * `publish` is sandbox mode with `CODING_PUBLISH=on` on the agent and the CLI
 * runtime: the pipeline watch reports each task MR's pipeline, with no fix
 * run (`CI_FIX_MAX_ATTEMPTS=0`); `babysit` is `publish` with a repair budget
 * (`CI_FIX_MAX_ATTEMPTS=1`: at most one fix run per watch) and draft task
 * merge requests (`CODING_MR_DRAFT=on`), which the watch marks ready, and
 * one status message per task merge request (`CODING_MR_STATUS=on`);
 * `review` is `publish` with the reviewer run before each push
 * (`CODING_REVIEW=advise`).
 */
export const usesSandbox = (mode) =>
  mode === 'sandbox' || mode === 'publish' || mode === 'babysit' || mode === 'review';
/** The fix runs a babysit test stack allows per watch. */
export const BABYSIT_FIX_ATTEMPTS = 1;
export function readCodingMode(dir) {
  const file = path.join(dir, CODING_MODE_FILE);
  if (!fs.existsSync(file)) return 'off';
  const mode = fs.readFileSync(file, 'utf8').trim();
  if (!CODING_MODES.includes(mode))
    throw new Error(`${CODING_MODE_FILE} is invalid; restart with test:stack:up`);
  return mode;
}
export function writeCodingMode(dir, mode) {
  if (!CODING_MODES.includes(mode))
    throw new Error('--coding-mode must be off, explore, sandbox, publish or babysit');
  fs.writeFileSync(path.join(dir, CODING_MODE_FILE), `${mode}\n`, { mode: 0o644 });
}
/** The recorded model mode of a test instance, or null before the first start. */
export function readModelMode(dir) {
  const file = path.join(dir, MODEL_MODE_FILE);
  if (!fs.existsSync(file)) return null;
  const mode = fs.readFileSync(file, 'utf8').trim();
  if (!MODEL_MODES.includes(mode))
    throw new Error(`${MODEL_MODE_FILE} is invalid; restart with test:stack:up`);
  return mode;
}
export function writeModelMode(dir, mode) {
  if (!MODEL_MODES.includes(mode)) throw new Error('--model-mode must be stub or gateway');
  fs.writeFileSync(path.join(dir, MODEL_MODE_FILE), `${mode}\n`, { mode: 0o644 });
}
const PROVIDER_FILE = {
  anthropic: 'NATIVE_ANTHROPIC_API_KEY_FILE',
  openai: 'NATIVE_OPENAI_API_KEY_FILE',
  vertex: 'NATIVE_VERTEX_CREDENTIALS_FILE',
};

/** The native-answer image's user (`USER node` in deploy/Dockerfile). It holds
 * no DAC_OVERRIDE, and Compose secrets keep their host owner and mode. */
const AGENT_UID = 1000,
  AGENT_GID = 1000;
function readableByAgent(file) {
  const secret = fs.statSync(file);
  const readBit = secret.uid === AGENT_UID ? 0o400 : secret.gid === AGENT_GID ? 0o040 : 0o004;
  return (secret.mode & readBit) !== 0;
}
const WEB_RUNTIME_KEYS = ['NATIVE_WEB_RUNTIME_URL', 'WEB_RUNTIME_TOKEN', 'NATIVE_WEB_NETWORK'];
const WEB_READER_KEYS = [
  'NATIVE_WEB_FETCH_MODEL',
  'NATIVE_WEB_FETCH_API_KEY_FILE',
  'NATIVE_WEB_FETCH_BASE_URL',
];
/** Validates the Gemini page reader settings (the agent's webReaderFromEnv
 * rules); true when the reader overlay applies. */
function webReader(env, { webRuntime, modelMode }) {
  // Keys come from files only: the plain key would sit in the env file.
  if ('NATIVE_WEB_FETCH_API_KEY' in env)
    throw new Error('NATIVE_WEB_FETCH_API_KEY is forbidden; use NATIVE_WEB_FETCH_API_KEY_FILE');
  if (!WEB_READER_KEYS.some((key) => env[key]?.trim())) return false;
  if (webRuntime)
    throw new Error('configure either NATIVE_WEB_FETCH_* or the web runtime, not both');
  for (const key of WEB_READER_KEYS) {
    if (key === 'NATIVE_WEB_FETCH_BASE_URL' && !env[key]?.trim()) continue;
    if (!env[key]?.trim() || /<operator:|placeholder/i.test(env[key]))
      throw new Error(`${key} is required for the page reader`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(env.NATIVE_WEB_FETCH_MODEL.trim()))
    throw new Error('NATIVE_WEB_FETCH_MODEL must name a Gemini model');
  if (env.NATIVE_WEB_FETCH_BASE_URL?.trim()) {
    const base = URL.parse(env.NATIVE_WEB_FETCH_BASE_URL.trim());
    if (
      !base ||
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      !base.hostname.includes('.') ||
      isIP(base.hostname)
    )
      throw new Error('NATIVE_WEB_FETCH_BASE_URL must name an HTTPS API');
    // The agent reaches the reader through the egress proxy, which tunnels
    // port 443 only; URL drops an explicit :443, so any port left is another.
    if (base.port)
      throw new Error(
        `NATIVE_WEB_FETCH_BASE_URL must use the default HTTPS port 443, not ${base.port}: the egress proxy admits no other port`,
      );
  }
  if (modelMode === 'stub') return false;
  const file = env.NATIVE_WEB_FETCH_API_KEY_FILE;
  if (!path.isAbsolute(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error('NATIVE_WEB_FETCH_API_KEY_FILE must name an existing secret file');
  if (!readableByAgent(file))
    throw new Error('page reader key is unreadable by the selected container user');
  return true;
}

const SANDBOX_HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** The opt-in test sandbox (`--coding-mode sandbox|publish|babysit`, deploy/compose.sandbox.yaml):
 * its daemon token and its proxy's allowlist, checked before Docker. */
function sandboxSettings(env) {
  const token = env.NATIVE_SANDBOX_TOKEN?.trim() ?? '';
  if (token.length < 32 || /\s/.test(token) || /<operator:|placeholder/i.test(token))
    throw new Error('NATIVE_SANDBOX_TOKEN of at least 32 characters is required for the sandbox');
  const hosts = ['NATIVE_SANDBOX_EGRESS_HOSTS', 'NATIVE_SANDBOX_EGRESS_RUNTIME_HOSTS'].flatMap(
    (key) => {
      const list = (env[key] ?? '')
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean);
      for (const host of list)
        if (!SANDBOX_HOST.test(host)) throw new Error(`${key} must list host names`);
      return list;
    },
  );
  if (hosts.length === 0)
    throw new Error(
      'NATIVE_SANDBOX_EGRESS_HOSTS or NATIVE_SANDBOX_EGRESS_RUNTIME_HOSTS must name a host the sandbox may reach',
    );
}
/** Validate a deployment and select the execution service's secret overlays. */
export function deployment(file, { modelMode = 'gateway', codingMode = 'off' } = {}) {
  if (!file) throw new Error('--env-file is required');
  if (!MODEL_MODES.includes(modelMode)) throw new Error('--model-mode must be stub or gateway');
  if (!CODING_MODES.includes(codingMode))
    throw new Error('--coding-mode must be off, explore, sandbox, publish or babysit');
  const envFile = path.resolve(file),
    env = readEnvFile(envFile);
  const socketMode = env.SLACK_SOCKET_MODE?.trim() || 'on';
  if (!['on', 'off'].includes(socketMode)) throw new Error('SLACK_SOCKET_MODE is invalid');
  if (socketMode === 'off' && env.SLACK_APP_TOKEN?.trim())
    throw new Error('SLACK_APP_TOKEN must be empty when SLACK_SOCKET_MODE is off');
  for (const key of [
    'COMPOSE_PROJECT_NAME',
    'SUPPORT_AGENT_INSTANCE',
    'NATIVE_IMAGE_TAG',
    'NATIVE_FRONTEND_SUBNET',
    'NATIVE_TOOLS_SUBNET',
    'NATIVE_DB_SUBNET',
    'NATIVE_MCP_SUBNET',
    'NATIVE_MCP_ADMIN_SUBNET',
    'SUPPORT_AGENT_SERVICE_TOKEN',
    'ADMIN_INTERNAL_TOKEN',
    'ADMIN_ADAPTER_TOKEN',
    'CLI_RUNTIME_TOKEN',
    'GITLAB_HOSTS',
    'ADMIN_PUBLIC_URL',
    'ADMIN_HOST_PORT',
    'ADMIN_STORE_DIR',
    'ADMIN_STORE_KEY',
    'ADMIN_SESSION_KEY',
    'SLACK_CLIENT_ID',
    'SLACK_CLIENT_SECRET',
    ...(socketMode === 'on' ? ['SLACK_APP_TOKEN'] : []),
  ]) {
    if (!env[key]?.trim() || /<operator:|placeholder/i.test(env[key]))
      throw new Error(`${key} is required`);
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(env.COMPOSE_PROJECT_NAME))
    throw new Error('COMPOSE_PROJECT_NAME is invalid');
  const subnets = [
    'NATIVE_FRONTEND_SUBNET',
    'NATIVE_TOOLS_SUBNET',
    'NATIVE_DB_SUBNET',
    'NATIVE_MCP_SUBNET',
    'NATIVE_MCP_ADMIN_SUBNET',
  ];
  for (const key of subnets)
    if (!/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(env[key])) throw new Error(`${key} is invalid`);
  for (const key of ['NATIVE_MCP_SUBNET', 'NATIVE_MCP_ADMIN_SUBNET']) {
    const [address, bits] = env[key].split('/');
    const [a, b] = address.split('.').map(Number);
    const prefix = Number(bits);
    const privateRange =
      (a === 10 && prefix >= 8) ||
      (a === 172 && b >= 16 && b <= 31 && prefix >= 12) ||
      (a === 192 && b === 168 && prefix >= 16);
    if (isIP(address) !== 4 || prefix > 32 || !privateRange)
      throw new Error(`${key} must name a private IPv4 subnet`);
  }
  const ranges = [];
  for (const key of subnets) {
    const [address, bits] = env[key].split('/');
    if (isIP(address) !== 4 || Number(bits) > 32) throw new Error(`${key} is invalid`);
    const ip = address.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
    const size = 2 ** (32 - Number(bits));
    const start = Math.floor(ip / size) * size;
    const end = start + size - 1;
    const overlap = ranges.find((other) => start <= other.end && other.start <= end);
    if (overlap) throw new Error(`${key} overlaps ${overlap.key}`);
    ranges.push({ key, start, end });
  }
  if (!/^[1-9][0-9]{0,4}$/.test(env.ADMIN_HOST_PORT) || Number(env.ADMIN_HOST_PORT) > 65535)
    throw new Error('ADMIN_HOST_PORT is invalid');
  if (
    !path.isAbsolute(env.ADMIN_STORE_DIR) ||
    !fs.statSync(env.ADMIN_STORE_DIR, { throwIfNoEntry: false })?.isDirectory()
  )
    throw new Error('ADMIN_STORE_DIR must name an existing directory');
  if (
    env.NATIVE_OBSERVABILITY_SOURCE &&
    !['off', 'native'].includes(env.NATIVE_OBSERVABILITY_SOURCE)
  )
    throw new Error('NATIVE_OBSERVABILITY_SOURCE is invalid');
  if (env.NATIVE_OBSERVABILITY_SOURCE === 'native') {
    const file = env.NATIVE_OBSERVABILITY_PASSWORD_FILE;
    if (
      !path.isAbsolute(file ?? '') ||
      !fs.statSync(file, { throwIfNoEntry: false })?.isFile() ||
      fs.realpathSync(file) === fs.realpathSync(env.NATIVE_RUNTIME_PASSWORD_FILE)
    )
      throw new Error('separate NATIVE_OBSERVABILITY_PASSWORD_FILE required');
    if (!readableByAgent(file))
      throw new Error('telemetry secret is unreadable by the selected container user');
  }
  const webRuntime = WEB_RUNTIME_KEYS.some((key) => env[key]?.trim());
  if (webRuntime) {
    for (const key of WEB_RUNTIME_KEYS)
      if (!env[key]?.trim() || /<operator:|placeholder/i.test(env[key]))
        throw new Error(`${key} is required for direct web fetch`);
  }
  const reader = webReader(env, { webRuntime, modelMode });
  for (const key of [
    'ADMIN_PUBLIC_URL',
    ...(env.NATIVE_WEB_RUNTIME_URL ? ['NATIVE_WEB_RUNTIME_URL'] : []),
  ]) {
    let u;
    try {
      u = new URL(env[key]);
    } catch {
      throw new Error(`${key} is invalid`);
    }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
      throw new Error(`${key} is invalid`);
    if (key === 'ADMIN_PUBLIC_URL' && (u.protocol !== 'https:' || u.pathname !== '/'))
      throw new Error('ADMIN_PUBLIC_URL must be an HTTPS origin');
  }
  const catalog = parseModelCatalog(env.MODEL_CATALOG, env.MODEL_DEFAULT_KEY);
  if (
    Object.keys(env).some(
      (key) =>
        key.startsWith('AI_GATEWAY_') ||
        [
          'NATIVE_MODEL_STUB',
          'NATIVE_TEST_CODING_MODE',
          'NATIVE_TEST_CODING_PUBLISH',
          'NATIVE_TEST_CI_FIX_MAX_ATTEMPTS',
          'NATIVE_TEST_CODING_MR_DRAFT',
          'NATIVE_TEST_CODING_MR_STATUS',
          'NATIVE_TEST_CODING_REVIEW',
          'NATIVE_GATEWAY_KEYS_FILE',
          'CLAUDE_MODELS',
          'CLAUDE_DEFAULT_MODEL',
        ].includes(key),
    )
  )
    throw new Error('obsolete or synthetic model settings are forbidden in deployment env files');
  const connections = modelMode === 'stub' ? [] : activeModelConnections(catalog);
  if (connections.includes('vertex'))
    vertexModelLocation(env.NATIVE_VERTEX_PROJECT, env.NATIVE_VERTEX_LOCATION);
  for (const key of [
    'NATIVE_RUNTIME_PASSWORD_FILE',
    ...connections.map((connection) => PROVIDER_FILE[connection]),
  ]) {
    const filename = env[key];
    if (
      !path.isAbsolute(filename ?? '') ||
      !fs.statSync(filename, { throwIfNoEntry: false })?.isFile()
    )
      throw new Error(`${key} must name an existing secret file`);
  }
  if (usesSandbox(codingMode)) sandboxSettings(env);
  if (['E2E_SLACK_SENDER_TOKEN', 'TEST_SLACK_SENDER_TOKEN'].some((k) => k in env))
    throw new Error('harness credentials are forbidden in application env');
  return {
    envFile,
    env,
    catalog,
    connections,
    overrides: {
      ...(modelMode === 'stub' ? { NATIVE_MODEL_STUB: '1' } : {}),
      // The test stack's coding mode comes from the command, never the env file.
      ...(codingMode === 'publish' || codingMode === 'babysit' || codingMode === 'review'
        ? { NATIVE_TEST_CODING_MODE: 'sandbox', NATIVE_TEST_CODING_PUBLISH: 'on' }
        : codingMode !== 'off'
          ? { NATIVE_TEST_CODING_MODE: codingMode }
          : {}),
      ...(codingMode === 'babysit'
        ? {
            NATIVE_TEST_CI_FIX_MAX_ATTEMPTS: String(BABYSIT_FIX_ATTEMPTS),
            NATIVE_TEST_CODING_MR_DRAFT: 'on',
            NATIVE_TEST_CODING_MR_STATUS: 'on',
          }
        : {}),
      ...(codingMode === 'review' ? { NATIVE_TEST_CODING_REVIEW: 'advise' } : {}),
    },
    // How web_fetch reaches pages: the isolated web runtime, the Gemini page
    // reader (gateway mode only: stub mode mounts no model credentials), or none.
    webFetch: webRuntime ? 'runtime' : reader ? 'reader' : null,
    project: env.COMPOSE_PROJECT_NAME,
    modelMode,
    codingMode,
    socketMode,
  };
}
/** `extra` adds explicit interpolation values (they take precedence over the env file). */
export function docker(args, extra = {}) {
  const result = spawnSync('docker', args, {
    env: { ...composeHostEnvironment(), ...extra },
    encoding: 'utf8',
    maxBuffer: 4 * 1024 ** 2,
    timeout: 240000,
  });
  // Docker errors/config can contain interpolated values: never print them.
  if (result.status !== 0) {
    const causes = [
      [/address pools|fully subnetted/i, 'Docker address pools exhausted'],
      [/pool overlaps/i, 'an instance subnet is already used by another Docker network'],
      [/no space left/i, 'Docker storage exhausted'],
      [/pull access denied|No such image|manifest unknown/i, 'required image unavailable'],
      [/permission denied/i, 'Docker permission refused'],
    ];
    const cause = causes.find(([pattern]) => pattern.test(result.stderr ?? ''))?.[1];
    throw new Error(cause ?? 'Docker operation failed; inspect the designated instance privately');
  }
  return result.stdout;
}
export function compose(d, args) {
  return docker(
    [
      'compose',
      '--env-file',
      d.envFile,
      '-p',
      d.project,
      '-f',
      path.join(repo, 'deploy/compose.yaml'),
      ...(d.modelMode === 'stub' ? ['--profile', 'stub'] : []),
      ...d.connections.flatMap((connection) => [
        '-f',
        path.join(repo, `deploy/compose.model-${connection}.yaml`),
      ]),
      ...(d.webFetch === 'runtime' ? ['-f', path.join(repo, 'deploy/compose.web-fetch.yaml')] : []),
      ...(d.webFetch === 'reader' ? ['-f', path.join(repo, 'deploy/compose.web-reader.yaml')] : []),
      ...(d.env.NATIVE_OBSERVABILITY_SOURCE === 'native'
        ? ['-f', path.join(repo, 'deploy/compose.observability.yaml')]
        : []),
      ...(usesSandbox(d.codingMode) ? ['-f', path.join(repo, 'deploy/compose.sandbox.yaml')] : []),
      ...args,
    ],
    d.overrides,
  );
}
export function services(d) {
  const ids = docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${d.project}`])
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return ids.length
    ? JSON.parse(docker(['inspect', ...ids])).map((c) => ({
        id: c.Id,
        service: c.Config.Labels['com.docker.compose.service'],
        running: c.State.Running,
        image: c.Image,
      }))
    : [];
}
export function requireNativeProject(d) {
  const found = services(d);
  if (
    found.some(
      (c) =>
        ![
          'native-answer',
          'adapter',
          'native-postgres',
          'native-provision',
          'native-upgrade',
          'native-observability',
          'native-cli-runtime',
          'code-mode',
          'admin',
          'egress',
          'mcp-egress',
          'model-stub',
          'sandbox',
          'sandbox-egress',
        ].includes(c.service),
    )
  )
    throw new Error('project contains legacy or unrelated services; automatic adoption refused');
  return found;
}
export function status(d) {
  const result = compose(d, [
    'exec',
    '-T',
    'native-answer',
    'node',
    '-e',
    "fetch('http://127.0.0.1:9879/native/status',{headers:{authorization:'Bearer '+process.env.SERVICE_TOKEN}}).then(async r=>{if(!r.ok)process.exit(1);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(1))",
  ]);
  const value = JSON.parse(result);
  if (
    value.runtime !== 'native-answer' ||
    typeof value.idle !== 'boolean' ||
    !Number.isSafeInteger(value.admitted) ||
    !Array.isArray(value.waits)
  )
    throw new Error('native status unavailable; drain refused');
  return value;
}
export async function drain(d, waitMs = 90_000) {
  const end = Date.now() + waitMs;
  for (;;) {
    const value = status(d);
    if (value.idle) return value;
    if (Date.now() >= end) {
      const active = Array.isArray(value.active) ? value.active.length : 'unknown';
      throw new Error(
        `native execution or uncertain delivery is not idle (admitted=${value.admitted} active=${active})`,
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
  }
}
export function marker(d, value) {
  const file = path.join(path.dirname(d.envFile), 'artifacts', 'deploy-drain', `${d.project}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      at: new Date().toISOString(),
      project: d.project,
      runtime: 'native-answer',
      activeRuns: 0,
      waits: value.waits.length,
    }),
    { mode: 0o600 },
  );
}
