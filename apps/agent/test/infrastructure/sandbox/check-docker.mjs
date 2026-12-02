// The container side of `sandbox-check --develop` at T1: a Docker CLI in
// front of the daemon harness's fake CLI (`apps/sandbox/test/fakes`). It runs
// the containers of images made with `docker import` as host processes:
//
// - `import … - TAG`: records the tag and the tar's entries (`images` in the
//   state file); the tar itself is dropped.
// - `run [options] TAG cmd…`: runs cmd with the environment a container gets:
//   the `-e` options and the Docker CLI's `proxies` from `$DOCKER_CONFIG`
//   (unless `noProxyConfig`), a fresh TMPDIR, the caller's PATH.
// - `compose -p P -f F… up -d|ps|down|exec|logs` of a project whose services
//   use such an image: Compose's merge of the files (maps merged, lists
//   appended), its interpolation, each service as a detached process group
//   whose cwd is its `working_dir` through the bind mounts and whose DNS has
//   its `extra_hosts` (a preload). With `ignoreExtraHosts` those names don't
//   resolve: the preload fails their lookup with `ENOTFOUND` at once, as a
//   sandbox's Docker network without them does, instead of asking the host's
//   resolver (whose answer, or timeout, would depend on the machine).
//
// Everything else goes to the fake CLI unchanged. Usage:
//   check-docker.mjs <fake CLI> <state dir> <docker args…>
// `<state dir>/config.json` holds the test's switches; `<state dir>/state.json`
// the images and stacks (the test's cleanup kills the stacks' process groups).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const [realCli, stateDir, ...args] = process.argv.slice(2);
const HOSTS_PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-hosts.mjs');
const stateFile = path.join(stateDir, 'state.json');
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const config = readJson(path.join(stateDir, 'config.json'), {});
const state = readJson(stateFile, { images: {}, projects: {} });
const save = () => {
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 1));
  fs.renameSync(`${stateFile}.tmp`, stateFile);
};

function passThrough() {
  const result = spawnSync(realCli, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

/** The Docker CLI's `proxies.default` from its configuration, as container variables. */
function proxyEnv() {
  if (config.noProxyConfig) return {};
  const file = path.join(process.env.DOCKER_CONFIG ?? '', 'config.json');
  const proxies = readJson(file, {}).proxies?.default ?? {};
  const env = {};
  for (const [key, names] of [
    ['httpProxy', ['HTTP_PROXY', 'http_proxy']],
    ['httpsProxy', ['HTTPS_PROXY', 'https_proxy']],
    ['noProxy', ['NO_PROXY', 'no_proxy']],
  ])
    if (proxies[key]) for (const name of names) env[name] = proxies[key];
  return env;
}

/** `-e NAME=value` or `-e NAME` (from the CLI's own environment). */
function envOption(value, env) {
  const at = value.indexOf('=');
  if (at > 0) env[value.slice(0, at)] = value.slice(at + 1);
  else if (process.env[value] !== undefined) env[value] = process.env[value];
}

function importImage() {
  const tag = args.at(-1);
  if (args.at(-2) !== '-') fail('check-docker: import reads the tar from stdin');
  const tar = fs.readFileSync(0);
  const listed = spawnSync('tar', ['-t'], { input: tar, encoding: 'utf8' });
  if (listed.status !== 0) fail(`check-docker: not a tar: ${listed.stderr}`);
  state.images[tag] = { entries: listed.stdout.split('\n').filter(Boolean) };
  save();
  process.stdout.write(`sha256:${'1'.repeat(64)}\n`);
}

const RUN_VALUE_OPTIONS = new Set([
  '-e',
  '--env',
  '--network',
  '--net',
  '--mount',
  '-v',
  '--volume',
  '-w',
  '--workdir',
  '--entrypoint',
  '--name',
]);

function runContainer() {
  const rest = args.slice(1);
  const env = {};
  let entrypoint = null;
  let workdir = null;
  let i = 0;
  for (; i < rest.length && rest[i].startsWith('-'); i += 1) {
    const option = rest[i];
    if (!RUN_VALUE_OPTIONS.has(option)) continue;
    const value = rest[(i += 1)];
    if (option === '-e' || option === '--env') envOption(value, env);
    if (option === '--entrypoint') entrypoint = value;
    if (option === '-w' || option === '--workdir') workdir = value;
  }
  const image = rest[i];
  if (!state.images[image]) return passThrough();
  const argv = [...(entrypoint ? [entrypoint] : []), ...rest.slice(i + 1)];
  if (argv.length === 0) fail('docker: Error response from daemon: no command specified', 125);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-container-'));
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: workdir ?? tmp,
    env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, ...proxyEnv(), ...env },
    stdio: 'inherit',
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(result.status ?? 1);
}

/** Compose's interpolation: `${X}`, `${X:-d}`, `${X-d}`, `${X:+a}`, `${X+a}`, `$$`, nested. */
function interpolate(text, env) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '$') {
      out += text[i];
      continue;
    }
    if (text[i + 1] === '$') {
      out += '$';
      i += 1;
      continue;
    }
    if (text[i + 1] !== '{') {
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1))?.[0];
      if (!name) {
        out += '$';
        continue;
      }
      out += env[name] ?? '';
      i += name.length;
      continue;
    }
    let depth = 0;
    let end = i + 1;
    for (; end < text.length; end += 1) {
      if (text[end] === '{') depth += 1;
      if (text[end] === '}' && --depth === 0) break;
    }
    const inner = text.slice(i + 2, end);
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+?])([\s\S]*))?$/.exec(inner);
    if (!match) fail(`check-docker: invalid interpolation \${${inner}}`, 15);
    const [, name, op, word = ''] = match;
    const value = env[name];
    const set = op?.startsWith(':') ? value !== undefined && value !== '' : value !== undefined;
    if (!op) out += value ?? '';
    else if (op.endsWith('-')) out += set ? value : interpolate(word, env);
    else if (op.endsWith('+')) out += set ? interpolate(word, env) : '';
    else if (!set) fail(`check-docker: ${name}: ${interpolate(word, env)}`, 15);
    else out += value;
    i = end;
  }
  return out;
}

function interpolateAll(value, env) {
  if (typeof value === 'string') return interpolate(value, env);
  if (Array.isArray(value)) return value.map((item) => interpolateAll(item, env));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolateAll(item, env)]),
    );
  return value;
}

function merge(base, extra) {
  if (Array.isArray(base) && Array.isArray(extra)) return [...base, ...extra];
  if (base && extra && typeof base === 'object' && typeof extra === 'object') {
    const out = { ...base };
    for (const [key, value] of Object.entries(extra))
      out[key] = key in out ? merge(out[key], value) : value;
    return out;
  }
  return extra === undefined ? base : extra;
}

function composeArgs() {
  const rest = args.slice(1);
  const files = [];
  let project = null;
  let i = 0;
  for (; i < rest.length && rest[i].startsWith('-'); i += 2) {
    if (rest[i] === '-p') project = rest[i + 1];
    else if (rest[i] === '-f') files.push(rest[i + 1]);
  }
  return { project, files, sub: rest[i], subArgs: rest.slice(i + 1) };
}

function loadProject(files) {
  let merged = {};
  for (const file of files)
    merged = merge(merged, parse(fs.readFileSync(file, 'utf8'), { logLevel: 'error' }) ?? {});
  const model = interpolateAll(merged, process.env);
  const dir = path.resolve(path.dirname(files[0]));
  const services = {};
  for (const [name, service] of Object.entries(model.services ?? {})) {
    const environment = {};
    for (const [key, value] of Object.entries(service.environment ?? {})) {
      // A variable without a value comes from Compose's own environment.
      if (value === null || value === undefined) {
        if (process.env[key] !== undefined) environment[key] = process.env[key];
      } else environment[key] = String(value);
    }
    const hosts = {};
    for (const entry of service.extra_hosts ?? []) {
      const [host, address] = entry.split(/[=:]/);
      hosts[host] = address;
    }
    let cwd = dir;
    for (const volume of service.volumes ?? []) {
      const [source, target] = volume.split(':');
      if (target === service.working_dir) cwd = path.resolve(dir, source);
    }
    const command = Array.isArray(service.command)
      ? service.command.map(String)
      : ['sh', '-c', String(service.command)];
    services[name] = {
      image: service.image,
      command,
      cwd,
      env: environment,
      hosts: config.ignoreExtraHosts ? {} : hosts,
      unresolved: config.ignoreExtraHosts ? Object.keys(hosts) : [],
    };
  }
  return services;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function serviceEnv(service, tmp) {
  return {
    PATH: process.env.PATH,
    HOME: tmp,
    TMPDIR: tmp,
    ...service.env,
    CHECK_FAKE_HOSTS: JSON.stringify(service.hosts),
    CHECK_FAKE_UNRESOLVED: JSON.stringify(service.unresolved),
    NODE_OPTIONS: `--import ${HOSTS_PRELOAD}`,
  };
}

function composeUp(project, files) {
  const services = loadProject(files);
  if (!Object.values(services).some((service) => state.images[service.image])) return passThrough();
  for (const [name, service] of Object.entries(services))
    if (!state.images[service.image]) fail(`check-docker: ${name}: no such image ${service.image}`);
  const running = (state.projects[project] ??= { services: {} });
  for (const [name, service] of Object.entries(services)) {
    if (running.services[name] && alive(running.services[name].pid)) continue;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `check-service-${name}-`));
    const log = path.join(tmp, 'output.log');
    const fd = fs.openSync(log, 'a');
    const child = spawn(service.command[0], service.command.slice(1), {
      cwd: service.cwd,
      env: serviceEnv(service, tmp),
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    fs.closeSync(fd);
    child.unref();
    running.services[name] = { pid: child.pid, log, tmp, ...service };
  }
  save();
}

async function composeDown(project) {
  const running = state.projects[project];
  for (const service of Object.values(running.services)) {
    try {
      process.kill(-service.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  const deadline = Date.now() + 3000;
  while (Object.values(running.services).some((s) => alive(s.pid)) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  for (const service of Object.values(running.services)) {
    try {
      process.kill(-service.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    fs.rmSync(service.tmp, { recursive: true, force: true });
  }
  delete state.projects[project];
  save();
}

function composeExec(project, subArgs) {
  const env = {};
  let i = 0;
  for (; i < subArgs.length && subArgs[i].startsWith('-'); i += 1)
    if (subArgs[i] === '-e') envOption(subArgs[(i += 1)], env);
  const service = state.projects[project].services[subArgs[i]];
  if (!service || !alive(service.pid)) fail(`service "${subArgs[i]}" is not running`);
  const argv = subArgs.slice(i + 1);
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: service.cwd,
    env: { ...serviceEnv(service, service.tmp), ...env },
    stdio: 'inherit',
  });
  process.exit(result.status ?? 1);
}

async function composeCommand() {
  const { project, files, sub, subArgs } = composeArgs();
  if (sub === 'up') return composeUp(project, files);
  if (!state.projects[project]) return passThrough();
  const services = Object.entries(state.projects[project].services);
  if (sub === 'ps') {
    for (const [name, service] of services)
      if (alive(service.pid)) process.stdout.write(`${name}\n`);
  } else if (sub === 'down') {
    await composeDown(project);
  } else if (sub === 'exec') {
    composeExec(project, subArgs);
  } else if (sub === 'logs') {
    for (const [name, service] of services)
      process.stdout.write(`${name}: ${fs.readFileSync(service.log, 'utf8')}`);
  } else fail(`check-docker: unsupported: compose ${sub}`);
}

if (args[0] === 'import') importImage();
else if (args[0] === 'run') runContainer();
else if (args[0] === 'compose') await composeCommand();
else passThrough();
