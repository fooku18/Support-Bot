import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ownPath, type RunAs } from '../identity.js';
import { realDirectory } from '../layout.js';
import type { ProxySettings } from '../settings.js';

/** Where the deployment mounts the registry configuration (read-only). */
export const REGISTRY_CONFIG = '/etc/sandbox/docker/config.json';

/**
 * Writes `DOCKER_CONFIG/config.json` (the command account's
 * `/workspace/.home/.docker`, writable: the CLI plugins keep state there):
 * the mounted registry configuration, if any, plus the Docker CLI
 * `proxies` section from the proxy settings, so a plain `docker run` or
 * `docker build` gets the proxy too. Rewritten on every start; a mounted
 * file that is not JSON stops the start.
 */
export function writeDockerConfig(options: {
  source: string;
  dir: string;
  proxy: ProxySettings;
  runAs: RunAs;
}): void {
  let config: Record<string, unknown> = {};
  if (fs.existsSync(options.source)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(options.source, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${options.source} is not a JSON object`);
    }
    config = parsed as Record<string, unknown>;
  }
  const { http, https, no } = options.proxy;
  const proxies: Record<string, string> = {
    ...(http === null ? {} : { httpProxy: http }),
    ...(https === null ? {} : { httpsProxy: https }),
    ...(no === null ? {} : { noProxy: no }),
  };
  if (Object.keys(proxies).length > 0) {
    const existing =
      typeof config.proxies === 'object' && config.proxies !== null ? config.proxies : {};
    config.proxies = { ...existing, default: proxies };
  }
  realDirectory(options.dir, options.runAs);
  // Registry credentials: readable by the command account only.
  const temp = path.join(options.dir, `.config-${randomBytes(6).toString('hex')}`);
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  ownPath(temp, options.runAs);
  fs.renameSync(temp, path.join(options.dir, 'config.json'));
}
