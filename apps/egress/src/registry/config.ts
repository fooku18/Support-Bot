/**
 * The registry proxy's settings (`registry-proxy` role). Every setting is
 * required except the port, and startup refuses an empty, wildcard or
 * malformed value: a misconfigured proxy must not serve. A refusal names the
 * setting, never a value read from a file.
 *
 *   REGISTRY_PROXY_HOST              the registry host name it serves (TLS name and authority)
 *   REGISTRY_PROXY_ALLOWED_PREFIXES  repository path prefixes, matched on whole path segments
 *   REGISTRY_PROXY_TOKEN_REALM       the token service URL the registry's challenge must name
 *   REGISTRY_PROXY_TOKEN_SERVICE     the service the registry's challenge must name
 *   REGISTRY_PROXY_REDIRECT_HOSTS    hosts blob downloads may be redirected to
 *   REGISTRY_PROXY_CREDENTIALS_FILE  Docker config JSON with the pull login under `auths`
 *   REGISTRY_PROXY_TLS_CERT_FILE     PEM leaf certificate for the host (chain may follow)
 *   REGISTRY_PROXY_TLS_KEY_FILE      PEM private key of the leaf
 *   REGISTRY_PROXY_PORT              listen port, default 8443
 */

import { createPrivateKey, type KeyObject, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { isHostName, normalizeHost } from '../policy.js';
import { parseRepositoryName } from './routes.js';

export const DEFAULT_REGISTRY_PROXY_PORT = 8443;
/** The leaf's remaining validity below which the proxy warns. */
export const LEAF_WARNING_DAYS = 30;

const DAY_MS = 86_400_000;

export interface RegistryEnv {
  (name: string): string | undefined;
}

export interface Leaf {
  cert: Buffer;
  key: Buffer;
  notAfter: Date;
}

export interface RegistryProxyConfig {
  host: string;
  /** Each prefix as its path segments. */
  prefixes: readonly (readonly string[])[];
  realm: URL;
  service: string;
  redirectHosts: ReadonlySet<string>;
  credentialsFile: string;
  leaf: Leaf;
  port: number;
}

function required(get: RegistryEnv, name: string): string {
  const value = (get(name) ?? '').trim();
  if (value.length === 0) throw new Error(`${name} is required`);
  return value;
}

function hostList(get: RegistryEnv, name: string): string[] {
  const entries = required(get, name)
    .split(',')
    .map((entry) => normalizeHost(entry))
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new Error(`${name} is required`);
  entries.forEach((entry, index) => {
    if (!isHostName(entry)) throw new Error(`${name}: entry ${index + 1} is not a host name`);
  });
  return entries;
}

function prefixes(get: RegistryEnv): string[][] {
  const name = 'REGISTRY_PROXY_ALLOWED_PREFIXES';
  const entries = required(get, name)
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new Error(`${name} is required`);
  return entries.map((entry, index) => {
    const segments = parseRepositoryName(entry);
    if (segments === null)
      throw new Error(
        `${name}: entry ${index + 1} is not a repository path (lower-case segments, no wildcard)`,
      );
    return segments;
  });
}

function realm(get: RegistryEnv): URL {
  const name = 'REGISTRY_PROXY_TOKEN_REALM';
  const value = required(get, name);
  if (!URL.canParse(value)) throw new Error(`${name}: not a URL`);
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error(`${name}: not an https URL`);
  if (url.username !== '' || url.password !== '') throw new Error(`${name}: carries credentials`);
  if (url.search !== '' || url.hash !== '') throw new Error(`${name}: carries a query or fragment`);
  if (!isHostName(normalizeHost(url.hostname))) throw new Error(`${name}: no host name`);
  return url;
}

function port(get: RegistryEnv): number {
  const raw = (get('REGISTRY_PROXY_PORT') ?? '').trim();
  if (raw.length === 0) return DEFAULT_REGISTRY_PROXY_PORT;
  const value = /^\d{1,5}$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  if (value < 1 || value > 65535) throw new Error('REGISTRY_PROXY_PORT: not a port (1-65535)');
  return value;
}

function absoluteFile(get: RegistryEnv, name: string): string {
  const file = required(get, name);
  if (!path.isAbsolute(file)) throw new Error(`${name}: not an absolute path`);
  return file;
}

function readFile(file: string, name: string): Buffer {
  try {
    return fs.readFileSync(file);
  } catch {
    throw new Error(`${name}: cannot be read`);
  }
}

/**
 * The leaf for `host`: an exact-name certificate (no wildcard, not the
 * subject's common name) that is valid now, and its matching key, both in
 * PEM as the TLS server loads them.
 */
export function loadLeaf(certFile: string, keyFile: string, host: string, now: Date): Leaf {
  const cert = readFile(certFile, 'REGISTRY_PROXY_TLS_CERT_FILE');
  const key = readFile(keyFile, 'REGISTRY_PROXY_TLS_KEY_FILE');
  // X509Certificate also takes DER, which the TLS server does not: check
  // the file the way the server will load it.
  try {
    tls.createSecureContext({ cert });
  } catch {
    throw new Error('REGISTRY_PROXY_TLS_CERT_FILE: not a PEM certificate');
  }
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    throw new Error('REGISTRY_PROXY_TLS_CERT_FILE: not a PEM certificate');
  }
  if (leaf.ca) throw new Error('REGISTRY_PROXY_TLS_CERT_FILE: the first certificate is a CA');
  if (leaf.checkHost(host, { subject: 'never', wildcards: false })?.toLowerCase() !== host)
    throw new Error(
      'REGISTRY_PROXY_TLS_CERT_FILE: the certificate does not name REGISTRY_PROXY_HOST exactly',
    );
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(key);
  } catch {
    throw new Error('REGISTRY_PROXY_TLS_KEY_FILE: not a PEM private key');
  }
  if (privateKey.asymmetricKeyType === undefined || !leaf.checkPrivateKey(privateKey))
    throw new Error('REGISTRY_PROXY_TLS_KEY_FILE: does not match REGISTRY_PROXY_TLS_CERT_FILE');
  const notBefore = new Date(leaf.validFrom);
  const notAfter = new Date(leaf.validTo);
  if (notBefore.getTime() > now.getTime())
    throw new Error('REGISTRY_PROXY_TLS_CERT_FILE: the certificate is not valid yet');
  if (notAfter.getTime() <= now.getTime())
    throw new Error('REGISTRY_PROXY_TLS_CERT_FILE: the certificate has expired');
  try {
    tls.createSecureContext({ cert, key });
  } catch {
    throw new Error('REGISTRY_PROXY_TLS_KEY_FILE: not usable with REGISTRY_PROXY_TLS_CERT_FILE');
  }
  return { cert, key, notAfter };
}

/** Whole days the leaf is still valid (0 on its last day). */
export function leafDaysLeft(leaf: Pick<Leaf, 'notAfter'>, now: Date): number {
  return Math.max(0, Math.floor((leaf.notAfter.getTime() - now.getTime()) / DAY_MS));
}

/**
 * The pull login for `host` from a Docker config JSON (`auths`, keyed by the
 * host, `https://<host>` or `https://<host>/`, with `auth` or `username` and `password`), read
 * on every token request so that a rotated Secret takes effect without a
 * restart. Throws without quoting the file.
 */
export function readCredentials(
  file: string,
  host: string,
): { username: string; password: string } {
  const name = 'REGISTRY_PROXY_CREDENTIALS_FILE';
  const text = readFile(file, name).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${name}: not JSON`);
  }
  const auths =
    parsed !== null && typeof parsed === 'object' && 'auths' in parsed ? parsed.auths : null;
  const keys = [host, `https://${host}`, `https://${host}/`];
  const entry =
    auths !== null && typeof auths === 'object'
      ? keys.map((key) => (auths as Record<string, unknown>)[key]).find((e) => e !== undefined)
      : undefined;
  if (entry === null || typeof entry !== 'object')
    throw new Error(`${name}: no auths entry for REGISTRY_PROXY_HOST`);
  const fields = entry as Record<string, unknown>;
  let username: unknown = fields.username;
  let password: unknown = fields.password;
  if (typeof fields.auth === 'string' && fields.auth.length > 0) {
    const decoded = Buffer.from(fields.auth, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon > 0) {
      username = decoded.slice(0, colon);
      password = decoded.slice(colon + 1);
    }
  }
  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    username.length === 0 ||
    password.length === 0 ||
    username.includes(':') ||
    /[\r\n]/.test(username + password)
  )
    throw new Error(`${name}: the auths entry has no username and password`);
  return { username, password };
}

/** Throws with the refusal reason when the proxy must not start. */
export function registryProxyConfigFromEnv(
  get: RegistryEnv,
  now: Date = new Date(),
): RegistryProxyConfig {
  const host = normalizeHost(required(get, 'REGISTRY_PROXY_HOST'));
  if (!isHostName(host)) throw new Error('REGISTRY_PROXY_HOST: not a host name');
  const config: Omit<RegistryProxyConfig, 'leaf'> = {
    host,
    prefixes: prefixes(get),
    realm: realm(get),
    service: required(get, 'REGISTRY_PROXY_TOKEN_SERVICE'),
    redirectHosts: new Set(hostList(get, 'REGISTRY_PROXY_REDIRECT_HOSTS')),
    credentialsFile: absoluteFile(get, 'REGISTRY_PROXY_CREDENTIALS_FILE'),
    port: port(get),
  };
  if (
    !/^[\x21-\x7e]{1,255}$/.test(config.service) ||
    config.service.includes('"') ||
    config.service.includes('*')
  )
    throw new Error('REGISTRY_PROXY_TOKEN_SERVICE: not a service name');
  readCredentials(config.credentialsFile, host);
  const leaf = loadLeaf(
    absoluteFile(get, 'REGISTRY_PROXY_TLS_CERT_FILE'),
    absoluteFile(get, 'REGISTRY_PROXY_TLS_KEY_FILE'),
    host,
    now,
  );
  return { ...config, leaf };
}
