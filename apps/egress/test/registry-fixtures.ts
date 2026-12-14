/**
 * Disposable key material and a synthetic registry for the registry proxy's
 * tests: a CA made per run with openssl, leaves for the synthetic names, and
 * one HTTPS server that plays the registry, its token service and its blob
 * storage by host name. Nothing here is a real credential.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const REGISTRY = 'registry.example.test';
export const AUTH = 'auth.example.test';
export const STORAGE = 'storage.example.test';
export const OTHER = 'other.example.test';
export const REALM = `https://${AUTH}/jwt/auth`;
export const SERVICE = 'container_registry';

export interface Pki {
  dir: string;
  ca: string;
  /** A leaf and key per name: `<name>.crt`, `<name>.key`. */
  leaf(name: string): { cert: string; key: string };
  cleanup(): void;
}

function openssl(dir: string, args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
}

/** A CA and a leaf for each entry of `leaves` (file stem to subjectAltName). */
export function makePki(leaves: Record<string, string>): Pki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-proxy-pki-'));
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl(dir, [
    'req',
    '-x509',
    ...ec,
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
    '-days',
    '2',
    '-subj',
    '/CN=Registry proxy test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign',
  ]);
  for (const [stem, san] of Object.entries(leaves)) {
    openssl(dir, [
      'req',
      ...ec,
      '-keyout',
      `${stem}.key`,
      '-out',
      `${stem}.csr`,
      '-subj',
      '/CN=leaf',
    ]);
    fs.writeFileSync(
      path.join(dir, `${stem}.ext`),
      `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`,
    );
    openssl(dir, [
      'x509',
      '-req',
      '-in',
      `${stem}.csr`,
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      `${stem}.ext`,
      '-out',
      `${stem}.crt`,
    ]);
  }
  return {
    dir,
    ca: fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8'),
    leaf: (stem) => ({
      cert: path.join(dir, `${stem}.crt`),
      key: path.join(dir, `${stem}.key`),
    }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Every synthetic name resolves to loopback. */
export const loopback: LookupFunction = (_host, options, callback) => {
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
};

export function digest(content: Buffer | string): string {
  return `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
}

export interface Seen {
  host: string;
  method: string;
  /** Path only; the query is kept apart. */
  path: string;
  query: string;
  authorization?: string;
  cookie?: string;
  range?: string;
}

/** The synthetic registry's behaviour; tests change it between requests. */
export interface UpstreamBehaviour {
  /** username:password the token service accepts. */
  login: string;
  /** Overrides the registry's 401 challenge. */
  challenge?: string;
  /** Rejects every token (the registry answers 401 to all). */
  rejectTokens?: boolean;
  /** Where blob GETs redirect (default storage, signed URL). */
  blobLocation?: (digest: string) => string;
  /** Answers the token service with this status. */
  tokenStatus?: number;
  tokenLifetime?: number;
  /** Answers manifests with this status and a body naming a secret. */
  manifestStatus?: number;
  /** The storage stalls after the first bytes. */
  stallBlob?: boolean;
  /** A manifest bigger than the proxy's bound, by its Content-Length. */
  hugeManifest?: boolean;
}

export const SIGNATURE = 'X-Amz-Signature=deadbeefsignature';
/** A string the upstream puts into headers and bodies that must never reach a client. */
export const UPSTREAM_SECRET = 'upstream-internal-secret-7f3a';

export interface SyntheticRegistry {
  port: number;
  seen: Seen[];
  issued: string[];
  behaviour: UpstreamBehaviour;
  manifest: Buffer;
  manifestDigest: string;
  blob: Buffer;
  blobDigest: string;
  close(): Promise<void>;
}

export async function syntheticRegistry(
  pki: Pki,
  behaviour: UpstreamBehaviour,
): Promise<SyntheticRegistry> {
  const blob = crypto.randomBytes(256 * 1024);
  const blobDigest = digest(blob);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: blobDigest,
        size: blob.length,
      },
      layers: [],
    }),
  );
  const manifestDigest = digest(manifest);
  const seen: Seen[] = [];
  const issued: string[] = [];
  const valid = new Set<string>();
  const leaf = pki.leaf('upstream');
  const server = https.createServer(
    { cert: fs.readFileSync(leaf.cert), key: fs.readFileSync(leaf.key) },
    (req, res) => {
      const url = new URL(req.url ?? '/', 'https://x');
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      seen.push({
        host,
        method: req.method ?? '',
        path: url.pathname,
        query: url.search,
        ...(req.headers.authorization === undefined
          ? {}
          : { authorization: req.headers.authorization }),
        ...(req.headers.cookie === undefined ? {} : { cookie: req.headers.cookie }),
        ...(req.headers.range === undefined ? {} : { range: req.headers.range }),
      });
      const secretHeaders = {
        'set-cookie': `session=${UPSTREAM_SECRET}`,
        'x-internal': UPSTREAM_SECRET,
      };
      if (host === AUTH) {
        const expected = `Basic ${Buffer.from(behaviour.login).toString('base64')}`;
        if (behaviour.tokenStatus !== undefined || req.headers.authorization !== expected) {
          res.writeHead(behaviour.tokenStatus ?? 401, secretHeaders).end(UPSTREAM_SECRET);
          return;
        }
        const token = `tok.${crypto.randomBytes(12).toString('hex')}.${issued.length}`;
        issued.push(token);
        valid.add(token);
        res.writeHead(200, { 'content-type': 'application/json', ...secretHeaders });
        res.end(
          JSON.stringify({
            token,
            access_token: token,
            expires_in: behaviour.tokenLifetime ?? 300,
          }),
        );
        return;
      }
      if (host === STORAGE) {
        if (url.pathname.startsWith('/loop/')) {
          res.writeHead(302, { location: `${url.pathname}x` }).end();
          return;
        }
        if (url.search !== `?${SIGNATURE}`) {
          res.writeHead(403).end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(blob.length),
          ...secretHeaders,
        });
        if (behaviour.stallBlob) {
          res.write(blob.subarray(0, 1024));
          return;
        }
        res.end(req.method === 'HEAD' ? undefined : blob);
        return;
      }
      if (host !== REGISTRY) {
        res.writeHead(404).end();
        return;
      }
      const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (match === null) {
        res.writeHead(404).end();
        return;
      }
      if (bearer === undefined || !valid.has(bearer) || behaviour.rejectTokens) {
        res.writeHead(401, {
          'www-authenticate':
            behaviour.challenge ??
            `Bearer realm="${REALM}",service="${SERVICE}",scope="repository:${match[1]}:pull"`,
          'content-type': 'application/json',
        });
        res.end(JSON.stringify({ errors: [{ code: 'UNAUTHORIZED', message: UPSTREAM_SECRET }] }));
        return;
      }
      if (match[2] === 'manifests') {
        if (behaviour.manifestStatus !== undefined) {
          res.writeHead(behaviour.manifestStatus, {
            'content-type': 'application/json',
            ...secretHeaders,
          });
          res.end(JSON.stringify({ errors: [{ code: 'X', message: UPSTREAM_SECRET }] }));
          return;
        }
        if (match[3] !== 'latest' && match[3] !== '1' && match[3] !== manifestDigest) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ errors: [{ code: 'MANIFEST_UNKNOWN', message: UPSTREAM_SECRET }] }),
          );
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/vnd.oci.image.manifest.v1+json',
          'content-length': behaviour.hugeManifest
            ? String(5 * 1024 * 1024)
            : String(manifest.length),
          'docker-content-digest': manifestDigest,
          etag: `"${manifestDigest}"`,
          ...secretHeaders,
        });
        res.end(req.method === 'HEAD' || behaviour.hugeManifest ? undefined : manifest);
        return;
      }
      res.writeHead(307, {
        location: (behaviour.blobLocation ?? ((d) => `https://${STORAGE}/blobs/${d}?${SIGNATURE}`))(
          match[3] ?? '',
        ),
        ...secretHeaders,
      });
      res.end();
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    issued,
    behaviour,
    manifest,
    manifestDigest,
    blob,
    blobDigest,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
