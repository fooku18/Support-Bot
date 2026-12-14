import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadLeaf } from '../src/registry/config.js';
import { createRegistryProxy, type RegistryProxy } from '../src/registry/server.js';
import {
  AUTH,
  loopback,
  makePki,
  OTHER,
  REALM,
  REGISTRY,
  SERVICE,
  SIGNATURE,
  STORAGE,
  syntheticRegistry,
  UPSTREAM_SECRET,
  type Pki,
  type SyntheticRegistry,
  type UpstreamBehaviour,
} from './registry-fixtures.js';

const USERNAME = 'pull-bot';
const PASSWORD = 'synthetic-pull-password-91c2';

let pki: Pki;
beforeAll(() => {
  pki = makePki({
    proxy: `DNS:${REGISTRY}`,
    upstream: `DNS:${REGISTRY},DNS:${AUTH},DNS:${STORAGE},DNS:${OTHER}`,
  });
});
afterAll(() => pki.cleanup());

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

interface Harness {
  port: number;
  upstream: SyntheticRegistry;
  proxy: RegistryProxy;
  lines: Record<string, unknown>[];
  credentialsFile: string;
  now: { ms: number };
}

function writeCredentials(file: string, username: string, password: string): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      auths: { [REGISTRY]: { auth: Buffer.from(`${username}:${password}`).toString('base64') } },
    }),
  );
}

async function harness(
  options: {
    behaviour?: Partial<UpstreamBehaviour>;
    prefixes?: string[][];
    maxInFlight?: number;
    bodyIdleMs?: number;
    upstreamTimeoutMs?: number;
    maxSockets?: number;
  } = {},
): Promise<Harness> {
  const upstream = await syntheticRegistry(pki, {
    login: `${USERNAME}:${PASSWORD}`,
    ...options.behaviour,
  });
  cleanup.push(() => upstream.close());
  const credentialsFile = path.join(
    pki.dir,
    `credentials-${Math.random().toString(16).slice(2)}.json`,
  );
  writeCredentials(credentialsFile, USERNAME, PASSWORD);
  const leaf = pki.leaf('proxy');
  const lines: Record<string, unknown>[] = [];
  const now = { ms: Date.now() };
  const proxy = createRegistryProxy({
    config: {
      host: REGISTRY,
      prefixes: options.prefixes ?? [['team', 'app'], ['base']],
      realm: new URL(REALM),
      service: SERVICE,
      redirectHosts: new Set([STORAGE]),
      credentialsFile,
      leaf: loadLeaf(leaf.cert, leaf.key, REGISTRY, new Date()),
    },
    log: (line) => lines.push(line),
    ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
    ...(options.bodyIdleMs === undefined ? {} : { bodyIdleMs: options.bodyIdleMs }),
    ...(options.upstreamTimeoutMs === undefined
      ? {}
      : { upstreamTimeoutMs: options.upstreamTimeoutMs }),
    upstream: {
      ca: pki.ca,
      lookup: loopback,
      port: upstream.port,
      now: () => now.ms,
      ...(options.maxSockets === undefined ? {} : { maxSockets: options.maxSockets }),
    },
  });
  await new Promise<void>((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => proxy.close());
  return {
    port: (proxy.server.address() as AddressInfo).port,
    upstream,
    proxy,
    lines,
    credentialsFile,
    now,
  };
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  raw: string;
}

function call(
  h: Pick<Harness, 'port'>,
  method: string,
  pathname: string,
  options: { headers?: Record<string, string>; servername?: string; host?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: '127.0.0.1',
        port: h.port,
        method,
        path: pathname,
        servername: options.servername ?? REGISTRY,
        ca: pki.ca,
        checkServerIdentity: (_host, cert) =>
          tls.checkServerIdentity(options.servername ?? REGISTRY, cert),
        headers: { host: options.host ?? REGISTRY, ...options.headers },
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks);
          const raw = `${response.statusCode} ${JSON.stringify(response.headers)} ${body.toString('latin1')}`;
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body, raw });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end();
  });
}

/** Nothing a client may see or a log may hold: the login, a token, a signature, upstream internals. */
function expectNoSecrets(text: string, upstream: SyntheticRegistry): void {
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain(Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64'));
  expect(text).not.toContain(UPSTREAM_SECRET);
  expect(text).not.toContain('deadbeefsignature');
  expect(text).not.toContain('X-Amz');
  for (const token of upstream.issued) expect(text).not.toContain(token);
}

function expectCleanHeaders(answer: Answer): void {
  for (const name of ['www-authenticate', 'set-cookie', 'location', 'x-internal'])
    expect(answer.headers, name).not.toHaveProperty(name);
}

describe('registry proxy: the pull flow', () => {
  it('serves a HEAD-first manifest pull and a redirected blob without any client credential', async () => {
    const h = await harness();
    const accept =
      'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json';
    // dockerd starts with HEAD on the tag, never with GET /v2/.
    const head = await call(h, 'HEAD', '/v2/team/app/web/manifests/latest', {
      headers: { accept },
    });
    expect(head.status).toBe(200);
    expect(head.headers['docker-content-digest']).toBe(h.upstream.manifestDigest);
    expect(head.headers['content-length']).toBe(String(h.upstream.manifest.length));
    expect(head.headers['content-type']).toBe('application/vnd.oci.image.manifest.v1+json');
    expect(head.headers['docker-distribution-api-version']).toBe('registry/2.0');
    expect(head.body.length).toBe(0);
    const manifest = await call(
      h,
      'GET',
      `/v2/team/app/web/manifests/${h.upstream.manifestDigest}`,
      {
        headers: { accept },
      },
    );
    expect(manifest.status).toBe(200);
    expect(manifest.body.equals(h.upstream.manifest)).toBe(true);
    const blob = await call(h, 'GET', `/v2/team/app/web/blobs/${h.upstream.blobDigest}`);
    expect(blob.status).toBe(200);
    expect(blob.body.equals(h.upstream.blob)).toBe(true);
    expect(blob.headers['content-length']).toBe(String(h.upstream.blob.length));

    // Upstream: one pull-scoped token exchange with the login, the token on
    // registry requests only, and the storage without any authorization.
    const tokenRequests = h.upstream.seen.filter((s) => s.host === AUTH);
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]).toMatchObject({
      path: '/jwt/auth',
      authorization: `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`,
    });
    const query = new URLSearchParams(tokenRequests[0]?.query ?? '');
    expect([...query]).toEqual([
      ['service', SERVICE],
      ['scope', 'repository:team/app/web:pull'],
    ]);
    const registry = h.upstream.seen.filter((s) => s.host === REGISTRY);
    expect(registry.map((s) => [s.method, s.path])).toEqual([
      ['HEAD', '/v2/team/app/web/manifests/latest'],
      ['GET', `/v2/team/app/web/manifests/${h.upstream.manifestDigest}`],
      ['GET', `/v2/team/app/web/blobs/${h.upstream.blobDigest}`],
    ]);
    for (const s of registry) expect(s.authorization).toBe(`Bearer ${h.upstream.issued[0]}`);
    const storage = h.upstream.seen.filter((s) => s.host === STORAGE);
    expect(storage).toEqual([
      {
        host: STORAGE,
        method: 'GET',
        path: `/blobs/${h.upstream.blobDigest}`,
        query: `?${SIGNATURE}`,
        acceptEncoding: 'identity',
      },
    ]);

    for (const answer of [head, manifest, blob]) {
      expectCleanHeaders(answer);
      expectNoSecrets(JSON.stringify(answer.headers), h.upstream);
    }
    await expect.poll(() => h.lines.length).toBe(3);
    expect(h.lines.map((l) => [l.method, l.kind, l.status, l.upstreamStatus])).toEqual([
      ['HEAD', 'manifest', 200, 200],
      ['GET', 'manifest', 200, 200],
      ['GET', 'blob', 200, 200],
    ]);
    expect(h.lines[2]).toMatchObject({
      repository: 'team/app/web',
      reference: h.upstream.blobDigest,
      redirectedTo: STORAGE,
      bytes: h.upstream.blob.length,
    });
    const logged = JSON.stringify(h.lines);
    expectNoSecrets(logged, h.upstream);
    expect(logged).not.toContain('?');
  });

  it('drops the client Authorization and Cookie and sends only its own token', async () => {
    const h = await harness();
    const answer = await call(h, 'GET', '/v2/base/manifests/1', {
      headers: { authorization: 'Basic Y2xpZW50OnNlY3JldA==', cookie: 'session=client' },
    });
    expect(answer.status).toBe(200);
    const registry = h.upstream.seen.filter((s) => s.host === REGISTRY);
    expect(registry.map((s) => s.authorization)).toEqual([`Bearer ${h.upstream.issued[0]}`]);
    expect(h.upstream.seen.some((s) => s.cookie !== undefined)).toBe(false);
    await expect.poll(() => h.lines.at(-1)?.strippedCredentials).toBe(true);
    expect(JSON.stringify(h.lines)).not.toContain('Y2xpZW50OnNlY3JldA');
  });

  it('answers /v2/ itself, for GET and HEAD, without going upstream', async () => {
    const h = await harness();
    const get = await call(h, 'GET', '/v2/');
    expect(get.status).toBe(200);
    expect(get.body.toString()).toBe('{}\n');
    expect(get.headers['docker-distribution-api-version']).toBe('registry/2.0');
    expect((await call(h, 'HEAD', '/v2/')).status).toBe(200);
    expect(h.upstream.seen).toEqual([]);
  });

  it('reuses a token until shortly before it expires, then fetches a new one', async () => {
    const h = await harness({ behaviour: { tokenLifetime: 60 } });
    await call(h, 'GET', '/v2/base/manifests/1');
    await call(h, 'GET', '/v2/base/manifests/1');
    expect(h.upstream.issued).toHaveLength(1);
    h.now.ms += 50_000;
    await call(h, 'GET', '/v2/base/manifests/1');
    expect(h.upstream.issued).toHaveLength(2);
    // Each repository has its own pull-scoped token.
    expect((await call(h, 'GET', '/v2/team/app/manifests/1')).status).toBe(200);
    expect(h.upstream.issued).toHaveLength(3);
    const scopes = h.upstream.seen
      .filter((s) => s.host === AUTH)
      .map((s) => new URLSearchParams(s.query).get('scope'));
    expect(scopes).toEqual([
      'repository:base:pull',
      'repository:base:pull',
      'repository:team/app:pull',
    ]);
  });

  it('takes a rotated login on the next token exchange', async () => {
    const h = await harness({ behaviour: { tokenLifetime: 1 } });
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    writeCredentials(h.credentialsFile, USERNAME, 'rotated-password-55');
    h.upstream.behaviour.login = `${USERNAME}:rotated-password-55`;
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    expect(h.upstream.issued).toHaveLength(2);
  });

  it('refreshes a token the registry rejects once, after a challenge for the configured realm', async () => {
    const h = await harness();
    await call(h, 'GET', '/v2/base/manifests/1');
    h.upstream.behaviour.rejectTokens = true;
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    // A second 401 after a fresh token: refused as 403, never passed on as 401.
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body.toString())).toEqual({
      errors: [{ code: 'DENIED', message: 'the registry refused the registry proxy' }],
    });
    expect(h.upstream.issued).toHaveLength(2);
    expectCleanHeaders(answer);
    expectNoSecrets(answer.raw, h.upstream);
  });

  it('decodes quoted pairs in the challenge before comparing its realm and service', async () => {
    const h = await harness();
    await call(h, 'GET', '/v2/base/manifests/1');
    h.upstream.behaviour.rejectTokens = true;
    const quoted = (value: string) => value.replace(/[a-z]/, (c) => `\\${c}`);
    h.upstream.behaviour.challenge = `Bearer realm="${quoted(REALM)}",service="${quoted(SERVICE)}"`;
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    // The challenge names the configured realm and service: a fresh token is fetched.
    expect(answer.status).toBe(403);
    expect(h.upstream.issued).toHaveLength(2);
  });

  it('retries a late 401 with the token a concurrent pull already refreshed', async () => {
    const h = await harness();
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    const [first] = h.upstream.issued;
    h.upstream.revoke(first ?? '');
    const registryRequests = () => h.upstream.seen.filter((s) => s.host === REGISTRY).length;
    const before = registryRequests();
    // The first pull's 401 is slow; the second pull's comes at once and refreshes the token.
    h.upstream.behaviour.slowRejectionMs = 400;
    const late = call(h, 'GET', '/v2/base/manifests/1');
    await expect.poll(registryRequests).toBe(before + 1);
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    expect(h.upstream.issued).toHaveLength(2);
    expect((await late).status).toBe(200);
    // The late 401 rejected the old token: the newer one is kept and reused.
    expect(h.upstream.issued).toHaveLength(2);
    const second = h.upstream.issued[1];
    const lastRegistry = h.upstream.seen.filter((s) => s.host === REGISTRY).at(-1);
    expect(lastRegistry?.authorization).toBe(`Bearer ${second}`);
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    expect(h.upstream.issued).toHaveLength(2);
  });
});

describe('registry proxy: refusals', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'refuses %s with 405 before anything goes upstream',
    async (method) => {
      const h = await harness();
      const answer = await call(h, method, '/v2/team/app/web/manifests/latest');
      expect(answer.status).toBe(405);
      expect(answer.headers.allow).toBe('GET, HEAD');
      expect(h.upstream.seen).toEqual([]);
    },
  );

  it.each([
    ['/v2', 404],
    ['/', 404],
    ['/v2/_catalog', 404],
    ['/v2/team/app/web/tags/list', 404],
    ['/v2/team/app/web/blobs/uploads/', 404],
    ['/v2/team/app/../secret/manifests/1', 404],
    ['/v2/team//app/manifests/1', 404],
    ['/v2/Team/App/manifests/1', 404],
    ['/v2/team%2fapp/manifests/1', 404],
    ['/v2/team/app/web/manifests/latest?ns=other.example.test', 400],
    ['/v2/?last=1', 400],
    ['/v2/team/app/web/blobs/latest', 400],
    ['/v2/team/app/web/blobs/sha256:abc', 400],
    ['/v2/team/app/web/manifests/-bad', 400],
    ['https://registry.example.test/v2/team/app/web/manifests/1', 404],
  ])('refuses %s with %i before anything goes upstream', async (target, status) => {
    const h = await harness();
    const answer = await call(h, 'GET', target);
    expect(answer.status).toBe(status);
    expect(answer.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(h.upstream.seen).toEqual([]);
    await expect.poll(() => h.lines.length).toBe(1);
    expect(JSON.stringify(h.lines)).not.toContain('ns=');
  });

  it.each([
    ['team/app', 200],
    ['team/app/web', 200],
    ['team/app/web/deep', 200],
    ['base', 200],
    ['team/apple', 403],
    ['team', 403],
    ['other/team/app', 403],
    ['base2', 403],
    ['basement/base', 403],
  ])('matches prefixes on whole path segments: %s → %i', async (repository, status) => {
    const h = await harness();
    const answer = await call(h, 'GET', `/v2/${repository}/manifests/1`);
    expect(answer.status).toBe(status);
    if (status === 403) {
      expect(JSON.parse(answer.body.toString()).errors[0].code).toBe('DENIED');
      expect(h.upstream.seen).toEqual([]);
    }
  });

  it.each([
    ['another realm', `Bearer realm="https://${OTHER}/jwt/auth",service="${SERVICE}"`],
    ['a realm on another path', `Bearer realm="https://${AUTH}/other",service="${SERVICE}"`],
    ['a plain-HTTP realm', `Bearer realm="http://${AUTH}/jwt/auth",service="${SERVICE}"`],
    ['another service', `Bearer realm="${REALM}",service="other"`],
    ['no service', `Bearer realm="${REALM}"`],
    ['a Basic challenge', `Basic realm="${REGISTRY}"`],
    ['a malformed challenge', `Bearer realm=${REALM}`],
  ])('refuses a challenge naming %s and sends the login nowhere else', async (_what, challenge) => {
    const h = await harness();
    await call(h, 'GET', '/v2/base/manifests/1');
    h.upstream.behaviour.rejectTokens = true;
    h.upstream.behaviour.challenge = challenge;
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.body.toString()).errors[0].code).toBe('UNAVAILABLE');
    expect(h.upstream.seen.filter((s) => s.host === AUTH)).toHaveLength(1);
    expect(h.upstream.seen.some((s) => s.host === OTHER)).toBe(false);
    expectCleanHeaders(answer);
    expectNoSecrets(answer.raw, h.upstream);
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('challenge');
  });

  it.each([
    ['another host', (d: string) => `https://${OTHER}/blobs/${d}?${SIGNATURE}`],
    ['plain HTTP', (d: string) => `http://${STORAGE}/blobs/${d}?${SIGNATURE}`],
    ['another port', (d: string) => `https://${STORAGE}:8443/blobs/${d}?${SIGNATURE}`],
    ['user info', (d: string) => `https://user:pw@${STORAGE}/blobs/${d}?${SIGNATURE}`],
    ['a subdomain', (d: string) => `https://eu.${STORAGE}/blobs/${d}?${SIGNATURE}`],
    ['the registry itself', (d: string) => `/v2/base/blobs/${d}`],
  ])('refuses a blob redirect to %s', async (_what, location) => {
    const h = await harness({ behaviour: { blobLocation: location } });
    const answer = await call(h, 'GET', `/v2/base/blobs/${h.upstream.blobDigest}`);
    expect(answer.status).toBe(502);
    expect(h.upstream.seen.filter((s) => s.host !== REGISTRY && s.host !== AUTH)).toEqual([]);
    expect(h.upstream.seen.filter((s) => s.host === REGISTRY)).toHaveLength(1);
    expectCleanHeaders(answer);
    expectNoSecrets(answer.raw, h.upstream);
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('redirect');
    expectNoSecrets(JSON.stringify(h.lines), h.upstream);
  });

  it.each(['GET', 'HEAD'])(
    'refuses a %s manifest redirect before contacting its target',
    async (method) => {
      const h = await harness({ behaviour: { manifestRedirect: true } });
      const answer = await call(h, method, '/v2/base/manifests/1');
      expect(answer.status).toBe(502);
      expect(h.upstream.seen.filter((s) => s.host === STORAGE)).toEqual([]);
      expect(h.upstream.seen.filter((s) => s.host === REGISTRY)).toHaveLength(1);
      expectCleanHeaders(answer);
      expectNoSecrets(answer.raw, h.upstream);
      await expect
        .poll(() => h.lines.at(-1))
        .toMatchObject({ reason: 'manifest-redirect', upstreamStatus: 307 });
    },
  );

  it('asks every upstream hop for the identity coding', async () => {
    const h = await harness();
    expect((await call(h, 'GET', `/v2/base/blobs/${h.upstream.blobDigest}`)).status).toBe(200);
    expect(h.upstream.seen.map((s) => s.host)).toEqual([AUTH, REGISTRY, STORAGE]);
    for (const s of h.upstream.seen) expect(s.acceptEncoding, s.host).toBe('identity');
  });

  it.each(['GET', 'HEAD'])(
    'refuses a %s of a content-coded manifest before any success header',
    async (method) => {
      const h = await harness({ behaviour: { gzipManifest: true } });
      const answer = await call(h, method, '/v2/base/manifests/1', {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(answer.status).toBe(502);
      expect(answer.headers).not.toHaveProperty('docker-content-digest');
      expect(answer.headers).not.toHaveProperty('content-encoding');
      await expect.poll(() => h.lines.at(-1)?.reason).toBe('content-coding');
    },
  );

  it('stops after three redirects', async () => {
    const h = await harness({
      behaviour: { blobLocation: (d) => `https://${STORAGE}/loop/${d}` },
    });
    // The storage redirects to itself without end.
    const answer = await call(h, 'GET', `/v2/base/blobs/${h.upstream.blobDigest}`);
    expect(answer.status).toBe(502);
    expect(h.upstream.seen.filter((s) => s.host === STORAGE)).toHaveLength(3);
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('redirect-limit');
  });

  it('replaces upstream errors with its own body and never passes them on', async () => {
    for (const [status, expected, code] of [
      [404, 404, 'MANIFEST_UNKNOWN'],
      [500, 502, 'UNAVAILABLE'],
      [403, 403, 'DENIED'],
      [429, 429, 'TOOMANYREQUESTS'],
    ] as const) {
      const h = await harness({ behaviour: { manifestStatus: status } });
      const answer = await call(h, 'GET', '/v2/base/manifests/1');
      expect(answer.status).toBe(expected);
      expect(JSON.parse(answer.body.toString()).errors[0].code).toBe(code);
      expectCleanHeaders(answer);
      expectNoSecrets(answer.raw, h.upstream);
    }
  });

  it('fails closed with 502 when the token service refuses the login', async () => {
    const h = await harness({ behaviour: { tokenStatus: 401 } });
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(502);
    expectNoSecrets(answer.raw, h.upstream);
    await expect.poll(() => h.lines.at(-1)).toMatchObject({ reason: 'token', upstreamStatus: 401 });
  });

  it('fails closed with 502 when the credentials file is gone, without naming it', async () => {
    const h = await harness();
    fs.rmSync(h.credentialsFile);
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(502);
    expect(answer.raw).not.toContain(h.credentialsFile);
    expect(h.upstream.seen).toEqual([]);
  });

  it('serves only its own authority', async () => {
    const h = await harness();
    for (const host of [OTHER, `${REGISTRY}:8443`, '127.0.0.1']) {
      const answer = await call(h, 'GET', '/v2/', { host });
      expect(answer.status, host).toBe(421);
    }
    expect((await call(h, 'GET', '/v2/', { host: `${REGISTRY}:443` })).status).toBe(200);
  });

  it('fails the TLS handshake for another server name', async () => {
    const h = await harness();
    await expect(call(h, 'GET', '/v2/', { servername: OTHER, host: OTHER })).rejects.toThrow();
    await expect.poll(() => h.lines.some((l) => l.event === 'tls-refused')).toBe(true);
  });

  it('closes a connection without a server name', async () => {
    const h = await harness();
    const socket = tls.connect({
      host: '127.0.0.1',
      port: h.port,
      ca: pki.ca,
      rejectUnauthorized: false,
    });
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) => socket.on('close', () => resolve()));
    expect(h.lines).toContainEqual({ event: 'tls-refused', reason: 'no-server-name' });
  });
});

describe('registry proxy: bounds', () => {
  it('refuses a manifest larger than 4 MiB by its length', async () => {
    const h = await harness({ behaviour: { hugeManifest: true } });
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(502);
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('too-large');
  });

  it('cuts a chunked manifest once it passes 4 MiB', async () => {
    const h = await harness({ behaviour: { chunkedHugeManifest: true } });
    await expect(call(h, 'GET', '/v2/base/manifests/1')).rejects.toThrow();
    await expect.poll(() => h.lines.at(-1)).toMatchObject({ reason: 'too-large' });
    expect(h.lines.at(-1)?.bytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(h.lines.at(-1)?.bytes).toBeLessThan(5 * 1024 * 1024);
  });

  it.each([
    ['a manifest 404', 'manifests', 404, 404],
    ['a 401 challenge', 'manifests', 401, 200],
    ['a blob redirect', 'blobs', 307, 200],
  ] as const)(
    'lets go of %s whose body stalls, so later pulls get the socket',
    async (_what, kind, status, expected) => {
      const h = await harness({ maxSockets: 1 });
      // A token first, so the stalled answer comes on the pooled registry socket.
      expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
      h.upstream.behaviour.stallOnce = { kind, status };
      const target =
        kind === 'blobs' ? `/v2/base/blobs/${h.upstream.blobDigest}` : '/v2/base/manifests/1';
      expect((await call(h, 'GET', target)).status).toBe(expected);
      for (let i = 0; i < 3; i += 1)
        expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
    },
    4000,
  );

  it('ends the wait for a pooled socket at the header deadline', async () => {
    const h = await harness({
      behaviour: { manifestBodyDelayMs: Infinity },
      maxSockets: 1,
      upstreamTimeoutMs: 300,
      bodyIdleMs: 10_000,
    });
    // The first pull holds the only registry socket with a stalled body.
    const stalled = call(h, 'GET', '/v2/base/manifests/1').catch(() => null);
    await expect.poll(() => h.upstream.seen.filter((s) => s.host === REGISTRY).length).toBe(1);
    const started = Date.now();
    const queued = await call(h, 'GET', '/v2/base/manifests/1');
    expect(queued.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2000);
    await expect.poll(() => h.lines.some((l) => l.reason === 'timeout')).toBe(true);
    void stalled;
  }, 4000);

  it('counts a request given up in the socket queue against the limit until it closes', async () => {
    const h = await harness({
      behaviour: { manifestBodyDelayMs: Infinity },
      maxSockets: 1,
      maxInFlight: 2,
      upstreamTimeoutMs: 300,
      bodyIdleMs: 1500,
    });
    // The first pull holds the only registry socket with a stalled body.
    const stalled = call(h, 'GET', '/v2/base/manifests/1').catch(() => null);
    await expect.poll(() => h.upstream.seen.filter((s) => s.host === REGISTRY).length).toBe(1);
    // The second waits for the socket, gets 502 at the deadline, and its
    // request stays in the Agent's queue.
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(502);
    expect(h.proxy.inFlight()).toBe(2);
    // So a third is refused at once instead of queueing behind it.
    const started = Date.now();
    const busy = await call(h, 'GET', '/v2/base/manifests/1');
    expect(busy.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(250);
    // Once the stalled body is cut, the socket frees, the queued request closes.
    await stalled;
    await expect.poll(() => h.proxy.inFlight()).toBe(0);
    delete h.upstream.behaviour.manifestBodyDelayMs;
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
  }, 5000);

  it('never cuts a body under way at the header deadline', async () => {
    const h = await harness({ behaviour: { manifestBodyDelayMs: 800 }, upstreamTimeoutMs: 300 });
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(200);
    expect(answer.body.equals(h.upstream.manifest)).toBe(true);
  }, 4000);

  it('ends response headers that trickle in at the deadline', async () => {
    const h = await harness({ behaviour: { dribbleHeaders: true }, upstreamTimeoutMs: 300 });
    const started = Date.now();
    const answer = await call(h, 'GET', '/v2/base/manifests/1');
    expect(answer.status).toBe(502);
    expect(Date.now() - started).toBeLessThan(2000);
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('timeout');
  }, 4000);

  it('cuts a blob body that stalls', async () => {
    const h = await harness({ behaviour: { stallBlob: true }, bodyIdleMs: 200 });
    await expect(call(h, 'GET', `/v2/base/blobs/${h.upstream.blobDigest}`)).rejects.toThrow();
    await expect.poll(() => h.lines.at(-1)?.reason).toBe('idle');
  });

  it('answers 503 beyond its upstream request limit and recovers', async () => {
    const h = await harness({ behaviour: { stallBlob: true }, bodyIdleMs: 1000, maxInFlight: 1 });
    const stalled = call(h, 'GET', `/v2/base/blobs/${h.upstream.blobDigest}`).catch(() => null);
    await expect.poll(() => h.proxy.inFlight()).toBe(1);
    const busy = await call(h, 'GET', '/v2/base/manifests/1');
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('1');
    await stalled;
    await expect.poll(() => h.proxy.inFlight()).toBe(0);
    expect((await call(h, 'GET', '/v2/base/manifests/1')).status).toBe(200);
  });
});
