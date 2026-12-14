import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, X509Certificate } from 'node:crypto';
import { writeNewFile, type RunAs } from '../identity.js';
import { realDirectory } from '../layout.js';
import type { ProxySettings } from '../settings.js';

/** Where the deployment mounts the registry configuration (read-only). */
export const REGISTRY_CONFIG = '/etc/sandbox/docker/config.json';
/** Where the deployment mounts registry proxy CAs (read-only), as `<host>/ca.crt`. */
export const REGISTRY_CA_SOURCE = '/etc/sandbox/certs.d';
/** Where dockerd, and the BuildKit inside it, read a registry's extra trust. */
export const DOCKER_CERTS_DIR = '/etc/docker/certs.d';

const HOST_NAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_CA_BYTES = 64 * 1024;
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/** The CA certificates of a mounted `ca.crt`; throws without quoting it. */
function caCertificates(file: string, host: string): string {
  const where = `the registry CA for ${host}`;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) throw new Error(`${where}: no ca.crt file`);
  if (stat.size > MAX_CA_BYTES) throw new Error(`${where}: ca.crt is over 64 KiB`);
  const text = fs.readFileSync(file, 'utf8');
  const blocks = [...text.matchAll(PEM_BLOCK)];
  if (blocks.length === 0) throw new Error(`${where}: ca.crt holds no PEM certificate`);
  for (const [block, type] of blocks) {
    if (type !== 'CERTIFICATE')
      throw new Error(`${where}: ca.crt holds something else than certificates`);
    let certificate: X509Certificate;
    try {
      certificate = new X509Certificate(block);
    } catch {
      throw new Error(`${where}: ca.crt holds an unreadable certificate`);
    }
    if (!certificate.ca) throw new Error(`${where}: ca.crt holds a certificate that is not a CA`);
  }
  return `${blocks.map(([block]) => block).join('\n')}\n`;
}

/**
 * Installs the registry proxy CAs the deployment mounts at `source`
 * (`<host>/ca.crt`, entries starting with `.` are the volume's own) as
 * `<target>/<host>/ca.crt`, readable by everyone, so dockerd and its
 * BuildKit trust the proxy that serves that registry's name. Returns the
 * hosts; none when nothing is mounted, and then nothing changes. A mount
 * without a CA, an entry that is not a host directory, or a `ca.crt` that is
 * not CA certificates stops the start.
 */
export function installRegistryCas(options: { source: string; target: string }): string[] {
  const mounted = fs.statSync(options.source, { throwIfNoEntry: false });
  if (mounted === undefined) return [];
  if (!mounted.isDirectory()) throw new Error(`${options.source} is not a directory`);
  const hosts = fs
    .readdirSync(options.source)
    .filter((name) => !name.startsWith('.'))
    .sort();
  if (hosts.length === 0) throw new Error(`${options.source} holds no <host>/ca.crt`);
  const certificates = hosts.map((host) => {
    if (!HOST_NAME.test(host) || /\.\d+$/.test(host))
      throw new Error(`${options.source} has an entry that is not a host name`);
    return caCertificates(path.join(options.source, host, 'ca.crt'), host);
  });
  fs.mkdirSync(options.target, { recursive: true, mode: 0o755 });
  hosts.forEach((host, index) => {
    const dir = path.join(options.target, host);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { mode: 0o755 });
    const temp = path.join(dir, `.ca-${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(temp, certificates[index] ?? '', { mode: 0o644, flag: 'wx' });
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, path.join(dir, 'ca.crt'));
  });
  return hosts;
}

/** What the commands' Docker configuration got of the mounted one. */
export type RegistryConfigCopy = 'none' | 'copied' | 'filtered' | 'skipped';

/** The registry host a Docker configuration key names: no scheme, path or port, lower case. */
function keyHost(key: string): string {
  const authority = key.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0] ?? '';
  return authority.replace(/:\d*$/, '').toLowerCase();
}

/** `entries` without the keys that name one of `hosts`. */
function withoutHosts(entries: unknown, hosts: ReadonlySet<string>): Record<string, unknown> {
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return {};
  return Object.fromEntries(
    Object.entries(entries as Record<string, unknown>).filter(([key]) => !hosts.has(keyHost(key))),
  );
}

/**
 * The mounted configuration without any login for a proxied host: its
 * `auths` and `credHelpers` entries (bare host, with scheme, path or port)
 * and the `credsStore`, which would answer for every host. Null when no
 * login for another registry remains.
 */
function withoutProxiedLogins(
  config: Record<string, unknown>,
  proxiedHosts: readonly string[],
): Record<string, unknown> | null {
  const hosts = new Set(proxiedHosts.map((host) => host.toLowerCase()));
  const { auths, credHelpers, ...rest } = config;
  delete rest.credsStore;
  const keptAuths = withoutHosts(auths, hosts);
  const keptHelpers = withoutHosts(credHelpers, hosts);
  if (Object.keys(keptAuths).length === 0 && Object.keys(keptHelpers).length === 0) return null;
  return {
    ...rest,
    ...(auths === undefined ? {} : { auths: keptAuths }),
    ...(credHelpers === undefined ? {} : { credHelpers: keptHelpers }),
  };
}

/**
 * Writes `DOCKER_CONFIG/config.json` (the command account's
 * `/workspace/.home/.docker`, writable: the CLI plugins keep state there):
 * the mounted registry configuration, if any, plus the Docker CLI `proxies`
 * section from the proxy settings, so a plain `docker run` or `docker build`
 * gets the proxy too. Rewritten on every start; a copied file that is not
 * a JSON object stops the start, with an error that does not quote it. For
 * the `proxiedHosts`, those with a registry proxy CA installed, the copy
 * keeps no login: the proxy pulls with its own. Logins
 * for other registries stay (`filtered`); with none left nothing is copied
 * (`skipped`).
 */
export function writeDockerConfig(options: {
  source: string;
  proxiedHosts: readonly string[];
  dir: string;
  proxy: ProxySettings;
  runAs: RunAs;
}): RegistryConfigCopy {
  let copy: RegistryConfigCopy = 'none';
  let config: Record<string, unknown> = {};
  if (fs.existsSync(options.source)) {
    const text = fs.readFileSync(options.source, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // The parser's message can quote the file, which holds registry logins.
      throw new Error(`${options.source} is not valid JSON`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${options.source} is not a JSON object`);
    }
    if (options.proxiedHosts.length === 0) {
      config = parsed as Record<string, unknown>;
      copy = 'copied';
    } else {
      const kept = withoutProxiedLogins(parsed as Record<string, unknown>, options.proxiedHosts);
      config = kept ?? {};
      copy = kept === null ? 'skipped' : 'filtered';
    }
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
  writeNewFile(temp, `${JSON.stringify(config, null, 2)}\n`, 0o600, options.runAs);
  fs.renameSync(temp, path.join(options.dir, 'config.json'));
  return copy;
}
