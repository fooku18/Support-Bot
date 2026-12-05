import { RequestError } from './errors.js';
import { proxyVariables, type ProxySettings } from './settings.js';

/** What every command's environment is built from. */
export interface CommandEnvironment {
  /** `PATH`: the docker shim's directory first, then the daemon's own. */
  path: string;
  home: string;
  tmp: string;
  gitConfig: string;
  dockerConfig: string;
  goPrivate?: string;
  proxy: ProxySettings;
}

const PROXY_NAMES = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
];
/** Names a request may not set: the fixed environment and the daemon's own settings. */
const FIXED_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'GIT_CONFIG_GLOBAL',
  'DOCKER_CONFIG',
  ...PROXY_NAMES,
]);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ENTRIES = 100;
const MAX_VALUE_BYTES = 32 * 1024;

/** Validates a request's `env`: plain names, string values, never a fixed or `SANDBOX_` name. */
export function validateRequestEnv(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RequestError(400, 'invalid-env', 'env must be an object of strings');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ENTRIES) {
    throw new RequestError(400, 'invalid-env', `env has more than ${MAX_ENTRIES} entries`);
  }
  // No prototype: a name such as `__proto__` is a variable like any other.
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of entries) {
    if (!NAME_RE.test(name) || FIXED_NAMES.has(name) || name.toUpperCase().startsWith('SANDBOX_')) {
      throw new RequestError(400, 'invalid-env', `env name not allowed: ${name.slice(0, 128)}`);
    }
    if (
      typeof value !== 'string' ||
      value.includes('\0') ||
      Buffer.byteLength(value) > MAX_VALUE_BYTES
    ) {
      throw new RequestError(400, 'invalid-env', `env value not allowed: ${name}`);
    }
    env[name] = value;
  }
  return env;
}

/**
 * A command's whole environment: nothing is inherited from the daemon (so
 * never `SANDBOX_TOKEN`). The proxy settings come in both spellings plus
 * `NODE_USE_ENV_PROXY=1` (Node's own fetch honours them only then);
 * `noProxy` leaves all of them out for that one command.
 */
export function commandEnv(
  base: CommandEnvironment,
  request: { env?: Record<string, string>; noProxy?: boolean } = {},
): Record<string, string> {
  const proxy = request.noProxy === true ? {} : proxyVariables(base.proxy);
  const { GOPRIVATE, ...env } = request.env ?? {};
  const patterns = [base.goPrivate, GOPRIVATE].flatMap((value) => value?.split(',') ?? []);
  const goPrivate = [...new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean))].join(
    ',',
  );
  return {
    ...env,
    PATH: base.path,
    HOME: base.home,
    TMPDIR: base.tmp,
    LANG: 'C.UTF-8',
    GIT_CONFIG_GLOBAL: base.gitConfig,
    DOCKER_CONFIG: base.dockerConfig,
    ...(goPrivate ? { GOPRIVATE: goPrivate } : {}),
    ...proxy,
    ...(Object.keys(proxy).length > 0 ? { NODE_USE_ENV_PROXY: '1' } : {}),
  };
}
