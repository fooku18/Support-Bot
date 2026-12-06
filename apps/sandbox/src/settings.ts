import path from 'node:path';
import { SANDBOX_PORT } from './protocol.js';

/** The pod template's proxy settings; each set in both spellings (upper case wins). */
export interface ProxySettings {
  http: string | null;
  https: string | null;
  no: string | null;
}

export interface Settings {
  /** `SANDBOX_TOKEN`: the bearer token; never passed to a child. */
  token: string;
  /** `SANDBOX_WORKSPACE` (default `/workspace`): the claim's mount. */
  workspace: string;
  /** `SANDBOX_PORT` (default 8080). */
  port: number;
  /** `SANDBOX_REVISION`: the image's source commit; `unknown` when unset. */
  revision: string;
  goPrivate?: string;
  proxy: ProxySettings;
  /** `PATH` of the daemon, the base of every child's `PATH`. */
  path: string;
  /** `SANDBOX_SENTINEL_TAR`: the sentinel image tar the sandbox image ships. */
  sentinelTar: string;
}

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const DEFAULT_SENTINEL_TAR = '/usr/local/share/sandbox/sentinel.tar';

function proxyValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name.toUpperCase()] ?? env[name.toLowerCase()];
  return value === undefined || value.trim() === '' ? null : value.trim();
}

export function loadSettings(env: NodeJS.ProcessEnv): Settings {
  const token = env.SANDBOX_TOKEN ?? '';
  if (token.length < 32 || /\s/.test(token)) {
    throw new SettingsError('SANDBOX_TOKEN must be at least 32 characters without whitespace');
  }
  const workspace = env.SANDBOX_WORKSPACE?.trim() || '/workspace';
  if (!path.isAbsolute(workspace)) {
    throw new SettingsError('SANDBOX_WORKSPACE must be an absolute path');
  }
  const sentinelTar = env.SANDBOX_SENTINEL_TAR?.trim();
  if (sentinelTar && !path.isAbsolute(sentinelTar)) {
    throw new SettingsError('SANDBOX_SENTINEL_TAR must be an absolute path');
  }
  const rawPort = env.SANDBOX_PORT?.trim() || String(SANDBOX_PORT);
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) {
    throw new SettingsError('SANDBOX_PORT must be a port number');
  }
  return {
    token,
    workspace: path.resolve(workspace),
    port,
    revision: env.SANDBOX_REVISION?.trim() || 'unknown',
    goPrivate: env.GOPRIVATE,
    proxy: {
      http: proxyValue(env, 'http_proxy'),
      https: proxyValue(env, 'https_proxy'),
      no: proxyValue(env, 'no_proxy'),
    },
    path: env.PATH?.trim() || DEFAULT_PATH,
    sentinelTar: sentinelTar || DEFAULT_SENTINEL_TAR,
  };
}

/** The proxy variables in both spellings, for dockerd and commands. */
export function proxyVariables(proxy: ProxySettings): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (name: string, value: string | null) => {
    if (value === null) return;
    out[name.toUpperCase()] = value;
    out[name] = value;
  };
  set('http_proxy', proxy.http);
  set('https_proxy', proxy.https);
  set('no_proxy', proxy.no);
  return out;
}
