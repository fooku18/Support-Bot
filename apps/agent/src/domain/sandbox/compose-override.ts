/**
 * The Compose override behind `compose_up` / `compose_down`. Pure:
 * it reads the repository's compose file(s) as text and returns the override
 * YAML, the directory to run `docker compose` in, its argv for a stored
 * override and a report. The tool package does the I/O.
 *
 * Why an override: under gVisor bridge networks have no outbound access
 * (dockerd runs with `--iptables=false`), so every service runs on the
 * sandbox's host network. Per service the override
 *
 * - sets `network_mode: host`, and `build.network: host` where it builds;
 * - resets `networks`, `ports`, `links`, `external_links` and `mac_address`
 *   with `!reset` (they conflict with host networking or no longer apply);
 * - maps the other services' names, `container_name`, `hostname` and network
 *   aliases (and its own `links` aliases) to 127.0.0.1 with `extra_hosts`,
 *   so URLs like `redis:6379` keep working;
 * - passes the proxy settings from the sandbox's own environment at
 *   `docker compose` time: `HTTP(S)_PROXY`/`http(s)_proxy` without a value
 *   (Compose takes them from its environment and leaves them unset when they
 *   are unset), `NO_PROXY`/`no_proxy` by interpolation that appends the
 *   repo's own entries, localhost and every service name (an unset variable
 *   adds nothing), all as service environment and as build args. The agent
 *   never knows the proxy values: the deployment's template carries them;
 * - sets `NODE_USE_ENV_PROXY=1`, `NX_NATIVE_COMMAND_RUNNER=false` and
 *   `NX_TUI=false` (Nx's native runner fails without output under gVisor)
 *   in the environment and as build args (they only reach a
 *   build step whose Dockerfile declares the `ARG`).
 *
 * Everything else, including the repo's own environment values, stays as
 * the repository has it: Compose merges the override by key.
 *
 * Under host networking a service listens on its container port, not on the
 * published one, and two services on one port clash. The report lists the
 * ports each service will listen on, the conflicts and what it could not
 * analyse; the YAML header repeats the conflicts so the model sees them.
 *
 * Requirements on the tool package: the override is stored outside the
 * checkout (the sandbox daemon's `PUT /v1/compose-overrides/<id>`) and passed
 * by its absolute path after the repository's files (`commands`); it holds
 * no relative path, so nothing in it depends on where it is stored (Compose
 * resolves relative paths against the project directory, the first file's
 * directory). `-f` disables Compose's automatic `compose.override.yaml`, so
 * pass a repository's override file explicitly.
 *
 * `!reset` and nested interpolation need Compose 2.24 or later; the sandbox
 * image pins the Compose plugin 5.8.1 (`deploy/Dockerfile`, target
 * `sandbox`).
 */
import path from 'node:path';
import { Document, parseDocument, Scalar, visit, type Node, type YAMLMap } from 'yaml';
import { SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES } from '../../../../sandbox/src/protocol.js';

export const MAX_COMPOSE_FILES = 8;
export const MAX_COMPOSE_FILE_BYTES = 512 * 1024;
export const MAX_COMPOSE_SERVICES = 64;
/** Ports per service; a range beyond it is reported, not expanded. */
const MAX_SERVICE_PORTS = 1024;
/** Charge one unit per declaration and per port visited, even for duplicates. */
const MAX_SERVICE_PORT_WORK = 4 * MAX_SERVICE_PORTS;
/** Lines per list in the YAML header; the report has all of them. */
const MAX_HEADER_LINES = 40;
/** Anchors make sense in compose files; a billion-laughs file does not. */
const MAX_ALIAS_COUNT = 100;

/** Environment variables whose literal value (or `${X:-N}` default) is a listening port. */
export const LISTEN_PORT_VARIABLES = ['PORT', 'APP_PORT', 'HTTP_PORT', 'SERVER_PORT'] as const;

/**
 * Default ports of well-known images, used only for a service that builds
 * nothing and declares no port at all (an internal database reached by
 * service name clashes with a second one under host networking).
 */
const IMAGE_DEFAULT_PORTS: Readonly<Record<string, readonly number[]>> = {
  elasticsearch: [9200],
  httpd: [80],
  localstack: [4566],
  mailhog: [1025, 8025],
  mailpit: [1025, 8025],
  mariadb: [3306],
  memcached: [11211],
  minio: [9000],
  mongo: [27017],
  mysql: [3306],
  nginx: [80],
  opensearch: [9200],
  postgis: [5432],
  postgres: [5432],
  rabbitmq: [5672],
  redis: [6379],
  valkey: [6379],
};

const PROXY_PASS_THROUGH = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'] as const;
const NO_PROXY_VARIABLES = ['NO_PROXY', 'no_proxy'] as const;
const FIXED_ENVIRONMENT: Readonly<Record<string, string>> = {
  NODE_USE_ENV_PROXY: '1',
  NX_NATIVE_COMMAND_RUNNER: 'false',
  NX_TUI: 'false',
};
const NO_PROXY_LOCAL = ['localhost', '127.0.0.1'];

export type ComposeOverrideErrorCode =
  'invalid-input' | 'too-large' | 'invalid-yaml' | 'invalid-compose' | 'too-many-services';

/** Why no override was generated; the message names the file and the problem. */
export class ComposeOverrideError extends Error {
  constructor(
    readonly code: ComposeOverrideErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ComposeOverrideError';
  }
}

export interface ComposeFileInput {
  /** Relative to the checkout, POSIX separators; the order of `-f`. */
  path: string;
  content: string;
}

export type PortProtocol = 'tcp' | 'udp' | 'sctp';

/** A port something outside this stack already holds (another repo's stack, a dev server). */
export interface ReservedPort {
  port: number;
  protocol?: PortProtocol;
  owner: string;
}

export interface ComposeOverrideOptions {
  /** `docker compose -p`; distinct per checkout so two repos' stacks never share a project. */
  projectName: string;
  /** Profiles to enable (`--profile`); services gated by other profiles don't start. */
  profiles?: readonly string[];
  reservedPorts?: readonly ReservedPort[];
}

export interface ListenPort {
  port: number;
  protocol: PortProtocol;
  /** `ports`, `expose`, `env:<NAME>` or `image:<name>` (a well-known default). */
  sources: string[];
}

export interface MovedPort {
  /** The published host port as written (it may be interpolated). */
  published: string;
  /** The container port the service listens on instead. */
  port: number;
  protocol: PortProtocol;
}

export interface ComposeServiceReport {
  name: string;
  /** False when a profile that isn't enabled gates the service. */
  active: boolean;
  replicas: number;
  listens: ListenPort[];
  /** Published ports that no longer apply: the service is reached on `port` instead. */
  moved: MovedPort[];
  /** Names the other services reach it by (all map to 127.0.0.1). */
  hostnames: string[];
  /** What the override replaces or resets, in words. */
  changes: string[];
}

export interface PortHolder {
  name: string;
  kind: 'service' | 'reserved';
  sources: string[];
  replicas: number;
}

export interface PortConflict {
  port: number;
  protocol: PortProtocol;
  holders: PortHolder[];
}

export interface ComposeUnanalysed {
  /** `null` for the whole stack. */
  service: string | null;
  reason: string;
}

export interface ComposeReport {
  services: ComposeServiceReport[];
  conflicts: PortConflict[];
  unanalysed: ComposeUnanalysed[];
}

// Use the same resolved model for the GOPRIVATE decision and startup. Its
// environment values stay in the local pipeline, outside reports and stored overrides.
const COMPOSE_WITH_GOPRIVATE = `set -eo pipefail
project=$1
count=$2
shift 2
base=("\${@:1:count}")
shift "$count"
if [[ -z $GOPRIVATE ]]; then exec "\${base[@]}" "$@"; fi
"\${base[@]}" config --format json | jq -c '
  def defaults: {GOPRIVATE: "\${GOPRIVATE}"} + .;
  .services as $active |
  .services[] |= (
    if .depends_on then
      .depends_on |= with_entries(select(.value.required != false or (.key as $dep | $active | has($dep))))
    else . end |
    .environment |= defaults |
    if .build then .build.args |= defaults else . end
  )
' | docker compose -p "$project" --project-directory . --profile "*" -f - "$@"`;

export interface ComposeCommands {
  baseArgv: string[];
  /** `up -d --build --remove-orphans`: detached (poll with `wait_for_port`), rebuilt from the changed tree. */
  upArgv: string[];
  /** `down --remove-orphans`, never `-v`: named volumes survive. */
  downArgv: string[];
}

export interface ComposeOverride {
  /** The directory to run `docker compose` in, relative to the checkout (`.` for its root). */
  cwd: string;
  yaml: string;
  /**
   * The argv with the override stored at `overrideFile` (absolute): the
   * repository's files relative to `cwd`, then the override.
   */
  commands(overrideFile: string): ComposeCommands;
  report: ComposeReport;
}

type Json = Record<string, unknown>;

const RESET = Symbol('compose !reset');

class OverrideValue {
  constructor(readonly value: unknown) {}
}

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof OverrideValue);

const record = (value: unknown): Json => (isRecord(value) ? value : {});

/** Code-unit order: deterministic, unlike `localeCompare`. */
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/** Generates the override; throws {@link ComposeOverrideError} on input it refuses. */
export function generateComposeOverride(
  files: readonly ComposeFileInput[],
  options: ComposeOverrideOptions,
): ComposeOverride {
  const paths = validateInput(files, options);
  const unanalysed: ComposeUnanalysed[] = [];
  const merged: Json = {};
  for (const [index, file] of files.entries()) {
    const parsed = parseComposeFile(file, paths[index]!);
    mergeInto(merged, normaliseFile(parsed, paths[index]!));
  }
  if (merged.include !== undefined)
    unanalysed.push({
      service: null,
      reason:
        'top-level `include` pulls in services from other files; the override does not cover them',
    });
  const rawServices = record(merged.services);
  const names = Object.keys(rawServices).sort();
  if (names.length === 0)
    throw new ComposeOverrideError('invalid-compose', 'the compose files define no services');
  if (names.length > MAX_COMPOSE_SERVICES)
    throw new ComposeOverrideError(
      'too-many-services',
      `the compose files define ${names.length} services; at most ${MAX_COMPOSE_SERVICES} are supported`,
    );
  for (const name of names) {
    if (!NAME_PATTERN.test(name))
      throw new ComposeOverrideError('invalid-compose', `invalid service name "${name}"`);
    if (!isRecord(rawServices[name]))
      throw new ComposeOverrideError('invalid-compose', `service "${name}" is not a mapping`);
  }
  const services = new Map(
    names.map((name) => [name, resolveExtends(name, rawServices, unanalysed)] as const),
  );

  const enabledProfiles = new Set(options.profiles ?? []);
  const analyses = names.map((name) =>
    analyseService(name, services.get(name)!, enabledProfiles, unanalysed),
  );
  const allNames = budgetedHostnames(analyses, services);

  const cwd = path.posix.dirname(paths[0]!);
  const commands = (overrideFile: string): ComposeCommands => {
    if (!path.posix.isAbsolute(overrideFile))
      throw new ComposeOverrideError('invalid-input', 'the stored override needs an absolute path');
    const base = ['docker', 'compose', '-p', options.projectName];
    for (const file of paths) base.push('-f', path.posix.relative(cwd, file));
    base.push('-f', overrideFile);
    for (const profile of [...enabledProfiles].sort()) base.push('--profile', profile);
    const upBase = [
      'bash',
      '-c',
      COMPOSE_WITH_GOPRIVATE,
      'compose-up',
      options.projectName,
      String(base.length),
      ...base,
    ];
    return {
      baseArgv: base,
      upArgv: [...upBase, 'up', '-d', '--build', '--remove-orphans'],
      downArgv: [...base, 'down', '--remove-orphans'],
    };
  };

  const reports: ComposeServiceReport[] = [];
  const overrides = new Map<string, ServiceOverride>();
  for (const analysis of analyses) {
    const extraHosts = new Set<string>();
    for (const other of analyses)
      if (other.name !== analysis.name) for (const host of other.hostnames) extraHosts.add(host);
    for (const alias of analysis.linkAliases) extraHosts.add(alias);
    const { override, changes } = buildServiceOverride(
      services.get(analysis.name)!,
      [...extraHosts].sort(),
      allNames,
    );
    overrides.set(analysis.name, override);
    reports.push({
      name: analysis.name,
      active: analysis.active,
      replicas: analysis.replicas,
      listens: analysis.listens,
      moved: analysis.moved,
      hostnames: analysis.hostnames,
      changes,
    });
  }
  const conflicts = findConflicts(analyses, options.reservedPorts ?? []);
  // Stable sort: per service in the order found, the stack's own notes first.
  unanalysed.sort((a, b) => compareText(a.service ?? '', b.service ?? ''));
  const report: ComposeReport = { services: reports, conflicts, unanalysed };
  return { cwd, yaml: renderOverride(overrides, report), commands, report };
}

// ---------------------------------------------------------------- input

function validateInput(
  files: readonly ComposeFileInput[],
  options: ComposeOverrideOptions,
): string[] {
  if (files.length === 0)
    throw new ComposeOverrideError('invalid-input', 'at least one compose file is required');
  if (files.length > MAX_COMPOSE_FILES)
    throw new ComposeOverrideError(
      'too-large',
      `${files.length} compose files; at most ${MAX_COMPOSE_FILES} are supported`,
    );
  if (!PROJECT_PATTERN.test(options.projectName))
    throw new ComposeOverrideError(
      'invalid-input',
      'the project name must match [a-z0-9][a-z0-9_-]* (at most 63 characters)',
    );
  for (const profile of options.profiles ?? [])
    if (!PROFILE_PATTERN.test(profile))
      throw new ComposeOverrideError('invalid-input', `invalid profile name "${profile}"`);
  for (const reserved of options.reservedPorts ?? []) {
    if (!Number.isInteger(reserved.port) || reserved.port < 1 || reserved.port > 65535)
      throw new ComposeOverrideError('invalid-input', `invalid reserved port ${reserved.port}`);
    if (reserved.owner.trim() === '' || reserved.owner.length > 200)
      throw new ComposeOverrideError('invalid-input', 'a reserved port needs a short owner name');
  }
  const paths = files.map((file) => checkoutPath(file.path));
  if (new Set(paths).size !== paths.length)
    throw new ComposeOverrideError('invalid-input', 'a compose file is listed twice');
  for (const [index, file] of files.entries()) {
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_COMPOSE_FILE_BYTES)
      throw new ComposeOverrideError(
        'too-large',
        `${paths[index]} has ${bytes} bytes; at most ${MAX_COMPOSE_FILE_BYTES} are supported`,
      );
  }
  return paths;
}

function checkoutPath(raw: string): string {
  const invalid = (why: string) =>
    new ComposeOverrideError('invalid-input', `compose file path "${raw}" ${why}`);
  if (raw === '' || raw.includes('\0') || raw.includes('\\')) throw invalid('is not a valid path');
  if (raw.startsWith('/')) throw invalid('must be relative to the checkout');
  const normalised = path.posix.normalize(raw);
  if (normalised === '.' || normalised.endsWith('/')) throw invalid('names a directory');
  if (normalised === '..' || normalised.startsWith('../')) throw invalid('leaves the checkout');
  return normalised;
}

function parseComposeFile(file: ComposeFileInput, filePath: string): Json {
  const doc = parseDocument(file.content, { merge: true, uniqueKeys: true });
  const error = doc.errors[0];
  if (error)
    throw new ComposeOverrideError(
      'invalid-yaml',
      `${filePath} is not valid YAML: ${error.message.split('\n')[0]}`,
    );
  // Compose's merge tags: `!reset` drops the value, `!override` replaces it.
  visit(doc, {
    Node(_key, node: Node) {
      if (node.tag === '!reset') return new Scalar(RESET);
      if (node.tag === '!override')
        return new Scalar(new OverrideValue(node.toJS(doc, { maxAliasCount: MAX_ALIAS_COUNT })));
      return undefined;
    },
  });
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch {
    throw new ComposeOverrideError(
      'invalid-yaml',
      `${filePath} uses too many YAML aliases (at most ${MAX_ALIAS_COUNT})`,
    );
  }
  if (!isRecord(value))
    throw new ComposeOverrideError('invalid-compose', `${filePath} is not a compose mapping`);
  if (value.services !== undefined && value.services !== null && !isRecord(value.services))
    throw new ComposeOverrideError('invalid-compose', `${filePath}: \`services\` is not a mapping`);
  return value;
}

// ---------------------------------------------------------------- merging

/** Applies `fn` through Compose's merge markers. */
function through(value: unknown, fn: (inner: unknown) => unknown): unknown {
  if (value === RESET) return RESET;
  if (value instanceof OverrideValue) return new OverrideValue(fn(value.value));
  return fn(value);
}

const asText = (value: unknown): string | null =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : null;

/** `KEY=VALUE` / `KEY` lists become mappings, as Compose does before merging. */
function keyValueMapping(value: unknown, separator: '=' | ':='): unknown {
  if (!Array.isArray(value)) return value;
  const out: Json = {};
  for (const item of value) {
    const text = asText(item);
    if (text === null) continue;
    const at = separator === '=' ? text.indexOf('=') : firstOf(text, ':', '=');
    if (at < 0) out[text] = null;
    else out[text.slice(0, at)] = text.slice(at + 1);
  }
  return out;
}

function firstOf(text: string, ...chars: string[]): number {
  const positions = chars.map((c) => text.indexOf(c)).filter((p) => p >= 0);
  return positions.length === 0 ? -1 : Math.min(...positions);
}

function normaliseService(service: unknown): unknown {
  return through(service, (inner) => {
    if (!isRecord(inner)) return inner;
    const out: Json = { ...inner };
    if ('environment' in out)
      out.environment = through(out.environment, (env) => keyValueMapping(env, '='));
    if ('extra_hosts' in out)
      out.extra_hosts = through(out.extra_hosts, (hosts) => keyValueMapping(hosts, ':='));
    if ('networks' in out)
      out.networks = through(out.networks, (networks) =>
        Array.isArray(networks)
          ? Object.fromEntries(networks.map((n) => [asText(n) ?? '', null]))
          : networks,
      );
    if ('build' in out)
      out.build = through(out.build, (build) => {
        if (typeof build === 'string') return { context: build };
        if (!isRecord(build)) return build;
        return 'args' in build
          ? { ...build, args: through(build.args, (args) => keyValueMapping(args, '=')) }
          : build;
      });
    return out;
  });
}

function normaliseFile(file: Json, filePath: string): Json {
  const services = record(file.services);
  const out: Json = { ...file, services: {} };
  for (const [name, service] of Object.entries(services)) {
    if (service !== RESET && !(service instanceof OverrideValue) && !isRecord(service))
      throw new ComposeOverrideError(
        'invalid-compose',
        `${filePath}: service "${name}" is not a mapping`,
      );
    (out.services as Json)[name] = normaliseService(service);
  }
  return out;
}

function strip(value: unknown): unknown {
  if (value instanceof OverrideValue) return strip(value.value);
  if (Array.isArray(value)) return value.filter((v) => v !== RESET).map(strip);
  if (isRecord(value)) {
    const out: Json = {};
    for (const [key, inner] of Object.entries(value)) if (inner !== RESET) out[key] = strip(inner);
    return out;
  }
  return value;
}

/** Compose's merge for the keys this module reads: mappings by key, sequences appended. */
function mergeValue(base: unknown, over: unknown): unknown {
  if (over === RESET) return RESET;
  if (over instanceof OverrideValue) return strip(over.value);
  if (isRecord(base) && isRecord(over)) {
    const out: Json = { ...base };
    mergeInto(out, over);
    return out;
  }
  if (Array.isArray(base) && Array.isArray(over)) {
    const seen = new Set(base.map((item) => JSON.stringify(item)));
    const added = (strip(over) as unknown[]).filter((item) => !seen.has(JSON.stringify(item)));
    return [...base, ...added];
  }
  return strip(over);
}

function mergeInto(target: Json, over: Json): void {
  for (const [key, value] of Object.entries(over)) {
    const next = key in target ? mergeValue(target[key], value) : mergeValue(undefined, value);
    if (next === RESET) delete target[key];
    else target[key] = next;
  }
}

/** Resolves `extends` within the merged files; another file's service is reported instead. */
function resolveExtends(
  name: string,
  services: Json,
  unanalysed: ComposeUnanalysed[],
  seen: readonly string[] = [],
): Json {
  const service = record(services[name]);
  const extendsValue = service.extends;
  if (extendsValue === undefined) return service;
  const own: Json = { ...service };
  delete own.extends;
  const spec = typeof extendsValue === 'string' ? { service: extendsValue } : record(extendsValue);
  const parent = asText(spec.service);
  if (spec.file !== undefined) {
    if (seen.length === 0)
      unanalysed.push({
        service: name,
        reason: `extends "${parent ?? '?'}" from ${asText(spec.file) ?? 'another file'}, which is not read: inherited ports, names and environment are not analysed`,
      });
    return own;
  }
  if (parent === null || !isRecord(services[parent]) || seen.includes(parent) || parent === name) {
    if (seen.length === 0)
      unanalysed.push({
        service: name,
        reason: `extends "${parent ?? '?'}", which is missing or circular`,
      });
    return own;
  }
  const inherited = resolveExtends(parent, services, unanalysed, [...seen, name]);
  const out: Json = { ...inherited };
  mergeInto(out, own);
  return out;
}

// ---------------------------------------------------------------- analysis

interface ServiceAnalysis {
  name: string;
  active: boolean;
  replicas: number;
  listens: ListenPort[];
  moved: MovedPort[];
  hostnames: string[];
  /** `links` aliases this service uses. */
  linkAliases: Set<string>;
}

/** Bound hostname expansion before building any per-service lists or YAML nodes. */
function budgetedHostnames(
  analyses: readonly ServiceAnalysis[],
  services: ReadonlyMap<string, Json>,
): string[] {
  const names = new Set<string>();
  // Use the daemon's size limit as a work budget, with a minimum charge per
  // entry to also bound list operations and YAML nodes for short names.
  let remaining = SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES;
  const charge = (work: number) => {
    remaining -= work;
    if (remaining < 0)
      throw new ComposeOverrideError(
        'too-large',
        'the compose files exceed the hostname expansion budget; reduce service names or aliases',
      );
  };
  let proxyCopies = 0;
  for (const { name } of analyses) {
    const service = services.get(name)!;
    proxyCopies += NO_PROXY_VARIABLES.length * (service.build === undefined ? 1 : 2);
  }
  const add = (host: string, hostCopies: number) => {
    // Charge each peer visit even if the hostname is shared or Compose keeps
    // a repository-provided extra_hosts entry. Allow for indentation and the IP.
    charge(Math.max(32, host.length + 20) * hostCopies);
    if (!names.has(host)) {
      charge(Math.max(32, host.length + 1) * proxyCopies);
      names.add(host);
    }
  };
  for (const analysis of analyses) {
    for (const host of analysis.hostnames) add(host, analyses.length - 1);
    for (const alias of analysis.linkAliases) add(alias, 1);
  }
  return [...names].sort();
}

function analyseService(
  name: string,
  service: Json,
  enabledProfiles: ReadonlySet<string>,
  unanalysed: ComposeUnanalysed[],
): ServiceAnalysis {
  const profiles = Array.isArray(service.profiles)
    ? service.profiles.map(asText).filter((p): p is string => p !== null)
    : [];
  const active = profiles.length === 0 || profiles.some((p) => enabledProfiles.has(p));
  if (!active)
    unanalysed.push({
      service: name,
      reason: `starts only with profile ${profiles.join(' or ')}; left out of the conflict check`,
    });

  const hostnames = new Set<string>([name]);
  const addName = (value: unknown, what: string) => {
    const text = asText(value);
    if (text === null) return;
    if (text.includes('$'))
      unanalysed.push({
        service: name,
        reason: `${what} "${text}" is interpolated; it is not mapped in extra_hosts`,
      });
    else if (NAME_PATTERN.test(text) && text !== 'localhost') hostnames.add(text);
  };
  addName(service.container_name, 'container_name');
  addName(service.hostname, 'hostname');
  for (const network of Object.values(record(service.networks))) {
    const aliases = record(network).aliases;
    if (Array.isArray(aliases)) for (const alias of aliases) addName(alias, 'network alias');
  }

  const linkAliases = new Set<string>();
  if (Array.isArray(service.links))
    for (const link of service.links) {
      const alias = asText(link)?.split(':')[1];
      if (alias && NAME_PATTERN.test(alias)) linkAliases.add(alias);
    }
  if (Array.isArray(service.external_links) && service.external_links.length > 0)
    unanalysed.push({
      service: name,
      reason:
        'external_links are reset under host networking; containers outside this stack are not mapped',
    });

  const note = (reason: string) => unanalysed.push({ service: name, reason });
  const ports = new Map<string, ListenPort>();
  const addPort = (port: number, protocol: PortProtocol, source: string) => {
    const key = `${port}/${protocol}`;
    const entry = ports.get(key) ?? { port, protocol, sources: [] };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    ports.set(key, entry);
  };
  const withinPortLimit = (count: number, source: string, spec: unknown) => {
    if (ports.size + count <= MAX_SERVICE_PORTS) return true;
    note(`${source} ${show(spec)} would exceed ${MAX_SERVICE_PORTS} ports for one service`);
    return false;
  };
  let remainingPortWork = MAX_SERVICE_PORT_WORK;
  const spendPortWork = (count: number) => {
    if (remainingPortWork < 0) return false;
    if (count > remainingPortWork) {
      remainingPortWork = -1;
      note(
        'port analysis work limit reached; remaining ports and expose entries were not analysed',
      );
      return false;
    }
    remainingPortWork -= count;
    return true;
  };
  const addRange = (
    { start, end }: PortRange,
    protocol: PortProtocol,
    source: string,
    spec: unknown,
  ) => {
    const count = end - start + 1;
    if (!withinPortLimit(count, source, spec) || !spendPortWork(count)) return false;
    for (let port = start; port <= end; port++) addPort(port, protocol, source);
    return true;
  };
  const moved: MovedPort[] = [];

  if (Array.isArray(service.ports))
    for (const spec of service.ports) {
      if (!spendPortWork(1)) break;
      const parsed = parsePortSpec(spec);
      if (parsed === null) {
        note(`port spec ${show(spec)} could not be read`);
        continue;
      }
      if (parsed.targets === null) {
        note(`port spec ${show(spec)} has a target that depends on variables`);
        continue;
      }
      if (!addRange(parsed.targets, parsed.protocol, 'ports', spec)) continue;
      if (parsed.published !== null && parsed.published !== parsed.targetText)
        moved.push({
          published: parsed.published,
          port: parsed.targets.start,
          protocol: parsed.protocol,
        });
    }
  if (Array.isArray(service.expose))
    for (const spec of service.expose) {
      if (!spendPortWork(1)) break;
      const text = asText(spec);
      const { body, protocol } = splitProtocol(text ?? '');
      const targets = text === null ? null : parsePortRange(body);
      if (targets === null) note(`expose entry ${show(spec)} could not be read`);
      else addRange(targets, protocol, 'expose', spec);
    }
  const environment = record(service.environment);
  for (const variable of LISTEN_PORT_VARIABLES) {
    if (!(variable in environment)) continue;
    const port = parsePortNumber(environment[variable]);
    if (port === null)
      note(`environment ${variable}=${show(environment[variable])} is not a literal port`);
    else if (withinPortLimit(1, `env:${variable}`, environment[variable]))
      addPort(port, 'tcp', `env:${variable}`);
  }
  if (ports.size === 0 && service.build === undefined) {
    const image = imageName(service.image);
    const defaults = image === null ? undefined : IMAGE_DEFAULT_PORTS[image];
    if (defaults) for (const port of defaults) addPort(port, 'tcp', `image:${image}`);
  }

  return {
    name,
    active,
    replicas: replicaCount(service),
    listens: [...ports.values()].sort(comparePorts),
    moved,
    hostnames: [...hostnames].sort(),
    linkAliases,
  };
}

/** A repository value in a message, quoted and bounded. */
function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

const comparePorts = (
  a: { port: number; protocol: string },
  b: { port: number; protocol: string },
) => a.port - b.port || compareText(a.protocol, b.protocol);

function replicaCount(service: Json): number {
  const value = service.scale ?? record(service.deploy).replicas;
  return typeof value === 'number' && Number.isInteger(value) && value > 1 ? value : 1;
}

function imageName(image: unknown): string | null {
  const text = asText(image);
  if (text === null || text.includes('$')) return null;
  const withoutDigest = text.split('@')[0]!;
  const lastSlash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.indexOf(':', lastSlash + 1);
  const repository = colon < 0 ? withoutDigest : withoutDigest.slice(0, colon);
  return repository.slice(repository.lastIndexOf('/') + 1).toLowerCase();
}

/** A literal port or the default of `${VAR:-N}` / `${VAR-N}`. */
function parsePortNumber(value: unknown): number | null {
  const text = asText(value)?.trim();
  if (text === undefined) return null;
  const match = /^(?:(\d{1,5})|\$\{[A-Za-z_][A-Za-z0-9_]*:?-(\d{1,5})\})$/.exec(text);
  const digits = match?.[1] ?? match?.[2];
  if (digits === undefined) return null;
  const port = Number(digits);
  return port >= 1 && port <= 65535 ? port : null;
}

interface PortRange {
  start: number;
  end: number;
}

function parsePortRange(text: string): PortRange | null {
  const range = /^(\d{1,5})-(\d{1,5})$/.exec(text.trim());
  if (range) {
    const start = parsePortNumber(range[1]);
    const end = parsePortNumber(range[2]);
    if (start === null || end === null || end < start) return null;
    return { start, end };
  }
  const port = parsePortNumber(text);
  return port === null ? null : { start: port, end: port };
}

function splitProtocol(text: string): { body: string; protocol: PortProtocol } {
  const match = /^(.*)\/(tcp|udp|sctp)$/i.exec(text);
  return match
    ? { body: match[1]!, protocol: match[2]!.toLowerCase() as PortProtocol }
    : { body: text, protocol: 'tcp' };
}

/** Splits on `separator` outside `${…}`. */
function splitOutside(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '$' && text[i + 1] === '{') {
      depth++;
      current += '${';
      i++;
      continue;
    }
    if (char === '}' && depth > 0) depth--;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  return parts;
}

interface ParsedPort {
  published: string | null;
  targetText: string;
  /** `null` when the target depends on a variable without a default. */
  targets: PortRange | null;
  protocol: PortProtocol;
}

/** Short (`[ip:][published:]target[/protocol]`) or long (`{target, published, protocol}`) syntax. */
function parsePortSpec(spec: unknown): ParsedPort | null {
  if (isRecord(spec)) {
    const targetText = asText(spec.target);
    if (targetText === null) return null;
    const protocolText = (asText(spec.protocol) ?? 'tcp').toLowerCase();
    if (!['tcp', 'udp', 'sctp'].includes(protocolText)) return null;
    return {
      published: asText(spec.published),
      targetText,
      targets: targetText.includes('$') ? null : parsePortRange(targetText),
      protocol: protocolText as PortProtocol,
    };
  }
  const text = asText(spec)?.trim();
  if (!text) return null;
  const { body, protocol } = splitProtocol(text);
  let rest = body;
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end < 0) return null;
    rest = rest.slice(end + 1).replace(/^:/, '');
  }
  const parts = splitOutside(rest, ':');
  if (parts.length > 3) return null;
  const targetText = parts[parts.length - 1]!;
  const published = parts.length >= 2 ? parts[parts.length - 2]! : null;
  const targets = parsePortRange(targetText);
  if (targets === null && !targetText.includes('$')) return null;
  return { published: published || null, targetText, targets, protocol };
}

function findConflicts(
  analyses: readonly ServiceAnalysis[],
  reserved: readonly ReservedPort[],
): PortConflict[] {
  const byPort = new Map<string, PortConflict>();
  const holderFor = (port: number, protocol: PortProtocol) => {
    const key = `${port}/${protocol}`;
    const entry = byPort.get(key) ?? { port, protocol, holders: [] };
    byPort.set(key, entry);
    return entry.holders;
  };
  for (const analysis of analyses) {
    if (!analysis.active) continue;
    for (const listen of analysis.listens)
      holderFor(listen.port, listen.protocol).push({
        name: analysis.name,
        kind: 'service',
        sources: listen.sources,
        replicas: analysis.replicas,
      });
  }
  for (const entry of reserved)
    holderFor(entry.port, entry.protocol ?? 'tcp').push({
      name: entry.owner,
      kind: 'reserved',
      sources: ['reserved'],
      replicas: 1,
    });
  return [...byPort.values()]
    .filter((entry) => entry.holders.reduce((sum, holder) => sum + holder.replicas, 0) > 1)
    .sort(comparePorts);
}

// ---------------------------------------------------------------- override

interface ServiceOverride {
  resets: string[];
  extraHosts: string[];
  environment: Json;
  buildArgs: Json | null;
}

function buildServiceOverride(
  service: Json,
  extraHosts: readonly string[],
  allNames: readonly string[],
): { override: ServiceOverride; changes: string[] } {
  const changes: string[] = [];
  const networkMode = asText(service.network_mode);
  if (networkMode !== null && networkMode !== 'host')
    changes.push(`network_mode "${networkMode}" replaced by host`);
  const resets: string[] = [];
  if (service.networks !== undefined) {
    resets.push('networks');
    changes.push(`networks reset (${Object.keys(record(service.networks)).sort().join(', ')})`);
  }
  if (service.ports !== undefined) {
    resets.push('ports');
    changes.push('ports reset: published mappings do not apply under host networking');
  }
  if (service.links !== undefined) {
    resets.push('links');
    changes.push('links reset; their aliases are in extra_hosts');
  }
  if (service.external_links !== undefined) {
    resets.push('external_links');
    changes.push('external_links reset');
  }
  if (service.mac_address !== undefined) {
    resets.push('mac_address');
    changes.push('mac_address reset (not allowed with host networking)');
  }

  const repoHosts = record(service.extra_hosts);
  const hosts = extraHosts.filter((host) => {
    if (!(host in repoHosts)) return true;
    changes.push(`extra_hosts keeps the repository's own entry for "${host}"`);
    return false;
  });

  const repoEnvironment = record(service.environment);
  const environment = proxyValues(repoEnvironment, allNames);
  for (const key of [...PROXY_PASS_THROUGH, ...Object.keys(FIXED_ENVIRONMENT)]) {
    const repoValue = repoEnvironment[key];
    if (repoValue !== undefined && repoValue !== null && asText(repoValue) !== environment[key])
      changes.push(`environment ${key} replaced (the repository sets it)`);
  }

  let buildArgs: Json | null = null;
  if (service.build !== undefined) {
    const repoArgs = record(record(service.build).args);
    buildArgs = proxyValues(repoArgs, allNames);
    for (const key of PROXY_PASS_THROUGH)
      if (repoArgs[key] !== undefined && repoArgs[key] !== null)
        changes.push(`build arg ${key} replaced (the repository sets it)`);
  }
  return {
    override: { resets, extraHosts: hosts, environment, buildArgs },
    changes,
  };
}

/** Proxy pass-through, NO_PROXY with the repo's entries and the stack's names, and the fixed values. */
function proxyValues(repoValues: Json, allNames: readonly string[]): Json {
  const repoNoProxy = NO_PROXY_VARIABLES.flatMap((key) =>
    (asText(repoValues[key]) ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  const entries = [...new Set([...repoNoProxy, ...NO_PROXY_LOCAL, ...allNames])].join(',');
  const out: Json = {};
  for (const key of PROXY_PASS_THROUGH) out[key] = null;
  for (const key of NO_PROXY_VARIABLES) out[key] = `\${${key}:+\${${key}},}${entries}`;
  Object.assign(out, FIXED_ENVIRONMENT);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => compareText(a, b)));
}

function headerComment(report: ComposeReport): string {
  const lines = [
    "Generated by the support agent's compose_up and compose_down, which store it again on every call.",
    'The sandbox keeps it outside the checkout; docker compose gets it with -f after the',
    "repository's compose files.",
    '',
    'Bridge networks have no outbound access in this sandbox, so every service runs on the',
    'host network: published `ports:` do not apply and each service listens on its',
    'container port. extra_hosts map the other services to 127.0.0.1. Proxy variables',
    'without a value come from the sandbox environment when docker compose runs.',
    '',
  ];
  /** A titled list, cut at {@link MAX_HEADER_LINES}; the report keeps everything. */
  const section = (title: string, items: readonly string[]) => {
    if (items.length === 0) return;
    lines.push(title, ...items.slice(0, MAX_HEADER_LINES).map((item) => `  ${item}`));
    if (items.length > MAX_HEADER_LINES)
      lines.push(`  ... and ${items.length - MAX_HEADER_LINES} more`);
  };
  if (report.conflicts.length === 0) lines.push('Port conflicts: none detected.');
  section(
    'Port conflicts (two listeners on one host port; remap one through its own settings,\n' +
      'e.g. `PORT` in its environment below):',
    report.conflicts.map((conflict) => {
      const holders = conflict.holders.map(
        (h) =>
          `${h.name} (${h.sources.join(', ')}${h.replicas > 1 ? `, ${h.replicas} replicas` : ''})`,
      );
      return `${conflict.port}/${conflict.protocol}: ${holders.join(', ')}`;
    }),
  );
  section(
    'Published ports that no longer apply (the service listens on the second):',
    report.services.flatMap((service) =>
      service.moved.map(
        (entry) => `${service.name}: ${entry.published} -> ${entry.port}/${entry.protocol}`,
      ),
    ),
  );
  section(
    'Not analysed:',
    report.unanalysed.map((entry) => `${entry.service ?? '(stack)'}: ${entry.reason}`),
  );
  lines.push(
    '',
    "To change a setting, change the repository's compose files or environment, or put the",
    'change in a file outside the checkout (for example in $TMPDIR) and run the docker compose',
    'command compose_up reported with exec, adding -f <that file> after this one.',
    'That command skips the sandbox GOPRIVATE defaults; set GOPRIVATE in your file for the',
    'services and build args that need it.',
  );
  return lines
    .join('\n')
    .split('\n')
    .map((line) => (line === '' ? '' : ` ${line}`))
    .join('\n');
}

function renderOverride(
  overrides: ReadonlyMap<string, ServiceOverride>,
  report: ComposeReport,
): string {
  const doc = new Document({});
  const services = doc.createNode({}) as YAMLMap;
  for (const name of [...overrides.keys()].sort()) {
    const override = overrides.get(name)!;
    const node = doc.createNode({}) as YAMLMap;
    node.set('network_mode', 'host');
    for (const key of override.resets) {
      const reset = doc.createNode(key === 'networks' ? {} : key === 'mac_address' ? '' : []);
      reset.tag = '!reset';
      node.set(key, reset);
    }
    if (override.extraHosts.length > 0)
      node.set(
        'extra_hosts',
        doc.createNode(override.extraHosts.map((host) => `${host}=127.0.0.1`)),
      );
    node.set('environment', doc.createNode(override.environment));
    if (override.buildArgs !== null)
      node.set('build', doc.createNode({ network: 'host', args: override.buildArgs }));
    services.set(name, node);
  }
  doc.contents = doc.createNode({}) as YAMLMap;
  doc.contents.set('services', services);
  doc.commentBefore = headerComment(report);
  return doc.toString({ lineWidth: 0, nullStr: '' });
}
