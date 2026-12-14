import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  leafDaysLeft,
  readCredentials,
  registryProxyConfigFromEnv,
} from '../src/registry/config.js';
import { allowedRepository, parseRepositoryName, route } from '../src/registry/routes.js';
import { parseBearerChallenge } from '../src/registry/upstream.js';
import { makePki, REALM, REGISTRY, SERVICE, type Pki } from './registry-fixtures.js';

const PASSWORD = 'synthetic-config-password-4411';
let pki: Pki;
let env: Record<string, string>;

beforeAll(() => {
  pki = makePki({
    proxy: `DNS:${REGISTRY}`,
    wildcard: 'DNS:*.example.test',
    other: 'DNS:other.example.test',
    both: `DNS:${REGISTRY},DNS:mirror.${REGISTRY}`,
  });
  const credentials = path.join(pki.dir, 'config.json');
  fs.writeFileSync(
    credentials,
    JSON.stringify({ auths: { [REGISTRY]: { username: 'pull-bot', password: PASSWORD } } }),
  );
  env = {
    REGISTRY_PROXY_HOST: REGISTRY,
    REGISTRY_PROXY_ALLOWED_PREFIXES: 'team/shared-images/, base',
    REGISTRY_PROXY_TOKEN_REALM: REALM,
    REGISTRY_PROXY_TOKEN_SERVICE: SERVICE,
    REGISTRY_PROXY_REDIRECT_HOSTS: 'storage.example.test, Blobs.Example.test.',
    REGISTRY_PROXY_CREDENTIALS_FILE: credentials,
    REGISTRY_PROXY_TLS_CERT_FILE: pki.leaf('proxy').cert,
    REGISTRY_PROXY_TLS_KEY_FILE: pki.leaf('proxy').key,
  };
});
afterAll(() => pki.cleanup());

function config(overrides: Record<string, string | undefined> = {}, now = new Date()) {
  const merged = { ...env, ...overrides };
  return registryProxyConfigFromEnv((name) => merged[name], now);
}

function refusal(overrides: Record<string, string | undefined>, now = new Date()): string {
  try {
    config(overrides, now);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('accepted');
}

function file(name: string, content: string): string {
  const target = path.join(pki.dir, name);
  fs.writeFileSync(target, content);
  return target;
}

describe('registryProxyConfigFromEnv', () => {
  it('accepts a complete configuration on the default port 8443', () => {
    const c = config();
    expect(c.host).toBe(REGISTRY);
    expect(c.port).toBe(8443);
    expect(c.prefixes).toEqual([['team', 'shared-images'], ['base']]);
    expect(c.realm.href).toBe(REALM);
    expect(c.service).toBe(SERVICE);
    expect([...c.redirectHosts]).toEqual(['storage.example.test', 'blobs.example.test']);
    expect(c.leaf.notAfter.getTime()).toBeGreaterThan(Date.now());
    expect(config({ REGISTRY_PROXY_PORT: ' 9443 ' }).port).toBe(9443);
    expect(config({ REGISTRY_PROXY_HOST: 'Registry.Example.Test.' }).host).toBe(REGISTRY);
  });

  it.each([
    'REGISTRY_PROXY_HOST',
    'REGISTRY_PROXY_ALLOWED_PREFIXES',
    'REGISTRY_PROXY_TOKEN_REALM',
    'REGISTRY_PROXY_TOKEN_SERVICE',
    'REGISTRY_PROXY_REDIRECT_HOSTS',
    'REGISTRY_PROXY_CREDENTIALS_FILE',
    'REGISTRY_PROXY_TLS_CERT_FILE',
    'REGISTRY_PROXY_TLS_KEY_FILE',
  ])('refuses startup without %s, also when blank', (name) => {
    expect(refusal({ [name]: undefined })).toBe(`${name} is required`);
    expect(refusal({ [name]: '  ' })).toBe(`${name} is required`);
  });

  it.each([
    [{ REGISTRY_PROXY_HOST: '*.example.test' }, 'REGISTRY_PROXY_HOST: not a host name'],
    [{ REGISTRY_PROXY_HOST: 'registry' }, 'REGISTRY_PROXY_HOST: not a host name'],
    [{ REGISTRY_PROXY_HOST: '10.0.0.1' }, 'REGISTRY_PROXY_HOST: not a host name'],
    [{ REGISTRY_PROXY_HOST: `${REGISTRY}:443` }, 'REGISTRY_PROXY_HOST: not a host name'],
    [{ REGISTRY_PROXY_ALLOWED_PREFIXES: ' , /' }, 'REGISTRY_PROXY_ALLOWED_PREFIXES is required'],
    [{ REGISTRY_PROXY_ALLOWED_PREFIXES: '*' }, 'REGISTRY_PROXY_ALLOWED_PREFIXES: entry 1 is not'],
    [
      { REGISTRY_PROXY_ALLOWED_PREFIXES: 'base,team/*' },
      'REGISTRY_PROXY_ALLOWED_PREFIXES: entry 2',
    ],
    [{ REGISTRY_PROXY_ALLOWED_PREFIXES: 'Team/App' }, 'REGISTRY_PROXY_ALLOWED_PREFIXES: entry 1'],
    [{ REGISTRY_PROXY_ALLOWED_PREFIXES: '/team' }, 'REGISTRY_PROXY_ALLOWED_PREFIXES: entry 1'],
    [{ REGISTRY_PROXY_ALLOWED_PREFIXES: 'team//app' }, 'REGISTRY_PROXY_ALLOWED_PREFIXES: entry 1'],
    [{ REGISTRY_PROXY_TOKEN_REALM: 'not a url' }, 'REGISTRY_PROXY_TOKEN_REALM: not a URL'],
    [
      { REGISTRY_PROXY_TOKEN_REALM: 'http://auth.example.test/jwt/auth' },
      'REGISTRY_PROXY_TOKEN_REALM: not an https URL',
    ],
    [
      { REGISTRY_PROXY_TOKEN_REALM: 'https://u:p@auth.example.test/jwt/auth' },
      'REGISTRY_PROXY_TOKEN_REALM: carries credentials',
    ],
    [
      { REGISTRY_PROXY_TOKEN_REALM: 'https://auth.example.test/jwt/auth?x=1' },
      'REGISTRY_PROXY_TOKEN_REALM: carries a query or fragment',
    ],
    [
      { REGISTRY_PROXY_TOKEN_SERVICE: 'two words' },
      'REGISTRY_PROXY_TOKEN_SERVICE: not a service name',
    ],
    [{ REGISTRY_PROXY_TOKEN_SERVICE: '*' }, 'REGISTRY_PROXY_TOKEN_SERVICE: not a service name'],
    [
      { REGISTRY_PROXY_TOKEN_SERVICE: 'container_*' },
      'REGISTRY_PROXY_TOKEN_SERVICE: not a service name',
    ],
    [{ REGISTRY_PROXY_REDIRECT_HOSTS: ',' }, 'REGISTRY_PROXY_REDIRECT_HOSTS is required'],
    [
      { REGISTRY_PROXY_REDIRECT_HOSTS: 'storage.example.test,*.example.test' },
      'REGISTRY_PROXY_REDIRECT_HOSTS: entry 2 is not a host name',
    ],
    [
      { REGISTRY_PROXY_REDIRECT_HOSTS: 'https://storage.example.test' },
      'REGISTRY_PROXY_REDIRECT_HOSTS: entry 1 is not a host name',
    ],
    [{ REGISTRY_PROXY_PORT: '0' }, 'REGISTRY_PROXY_PORT: not a port (1-65535)'],
    [{ REGISTRY_PROXY_PORT: '70000' }, 'REGISTRY_PROXY_PORT: not a port'],
    [{ REGISTRY_PROXY_PORT: '84 43' }, 'REGISTRY_PROXY_PORT: not a port'],
    [
      { REGISTRY_PROXY_CREDENTIALS_FILE: 'relative/config.json' },
      'REGISTRY_PROXY_CREDENTIALS_FILE: not an absolute path',
    ],
    [
      { REGISTRY_PROXY_CREDENTIALS_FILE: '/nonexistent/config.json' },
      'REGISTRY_PROXY_CREDENTIALS_FILE: cannot be read',
    ],
    [
      { REGISTRY_PROXY_TLS_CERT_FILE: '/nonexistent/leaf.crt' },
      'REGISTRY_PROXY_TLS_CERT_FILE: cannot be read',
    ],
  ])('refuses startup: %j', (overrides, message) => {
    expect(refusal(overrides)).toContain(message);
  });

  it('refuses a leaf that does not name the host exactly', () => {
    for (const stem of ['other', 'wildcard']) {
      expect(
        refusal({
          REGISTRY_PROXY_TLS_CERT_FILE: pki.leaf(stem).cert,
          REGISTRY_PROXY_TLS_KEY_FILE: pki.leaf(stem).key,
        }),
        stem,
      ).toBe(
        'REGISTRY_PROXY_TLS_CERT_FILE: the certificate does not name REGISTRY_PROXY_HOST exactly',
      );
    }
    // A leaf with more names than the host is accepted for that host.
    expect(
      config({
        REGISTRY_PROXY_TLS_CERT_FILE: pki.leaf('both').cert,
        REGISTRY_PROXY_TLS_KEY_FILE: pki.leaf('both').key,
      }).host,
    ).toBe(REGISTRY);
  });

  it('refuses a key that does not match, a CA as leaf and files that are not PEM', () => {
    expect(refusal({ REGISTRY_PROXY_TLS_KEY_FILE: pki.leaf('other').key })).toBe(
      'REGISTRY_PROXY_TLS_KEY_FILE: does not match REGISTRY_PROXY_TLS_CERT_FILE',
    );
    expect(refusal({ REGISTRY_PROXY_TLS_CERT_FILE: path.join(pki.dir, 'ca.crt') })).toBe(
      'REGISTRY_PROXY_TLS_CERT_FILE: the first certificate is a CA',
    );
    const secretish = file('garbage.pem', `not a certificate ${PASSWORD}`);
    expect(refusal({ REGISTRY_PROXY_TLS_CERT_FILE: secretish })).toBe(
      'REGISTRY_PROXY_TLS_CERT_FILE: not a PEM certificate',
    );
    expect(refusal({ REGISTRY_PROXY_TLS_KEY_FILE: secretish })).toBe(
      'REGISTRY_PROXY_TLS_KEY_FILE: not a PEM private key',
    );
    // The certificate alone is no private key.
    expect(refusal({ REGISTRY_PROXY_TLS_KEY_FILE: pki.leaf('proxy').cert })).toBe(
      'REGISTRY_PROXY_TLS_KEY_FILE: not a PEM private key',
    );
  });

  it('refuses a DER leaf, which the TLS server cannot load, and keeps a PEM chain', () => {
    const der = path.join(pki.dir, 'proxy.der');
    execFileSync('openssl', [
      'x509',
      '-in',
      pki.leaf('proxy').cert,
      '-outform',
      'der',
      '-out',
      der,
    ]);
    expect(refusal({ REGISTRY_PROXY_TLS_CERT_FILE: der })).toBe(
      'REGISTRY_PROXY_TLS_CERT_FILE: not a PEM certificate',
    );
    const chain = file(
      'chain.pem',
      fs.readFileSync(pki.leaf('proxy').cert, 'utf8') +
        fs.readFileSync(path.join(pki.dir, 'ca.crt'), 'utf8'),
    );
    // The whole file, the intermediate included, is what the server presents.
    expect(
      Buffer.from(config({ REGISTRY_PROXY_TLS_CERT_FILE: chain }).leaf.cert).equals(
        fs.readFileSync(chain),
      ),
    ).toBe(true);
  });

  it('refuses an expired leaf and one not valid yet', () => {
    const inTwoDays = new Date(Date.now() + 2 * 86_400_000);
    expect(refusal({}, inTwoDays)).toBe(
      'REGISTRY_PROXY_TLS_CERT_FILE: the certificate has expired',
    );
    const yesterday = new Date(Date.now() - 86_400_000);
    expect(refusal({}, yesterday)).toBe(
      'REGISTRY_PROXY_TLS_CERT_FILE: the certificate is not valid yet',
    );
  });

  it('counts the days the leaf has left', () => {
    const notAfter = new Date('2027-01-31T12:00:00Z');
    expect(leafDaysLeft({ notAfter }, new Date('2027-01-01T12:00:00Z'))).toBe(30);
    expect(leafDaysLeft({ notAfter }, new Date('2027-01-02T12:00:01Z'))).toBe(28);
    expect(leafDaysLeft({ notAfter }, new Date('2027-02-01T00:00:00Z'))).toBe(0);
  });

  it('never quotes the credentials file in a refusal', () => {
    for (const [name, content] of <Array<[string, string]>>[
      ['not-json.json', `{"auths": ${PASSWORD}`],
      ['no-entry.json', JSON.stringify({ auths: { 'other.example.test': { auth: PASSWORD } } })],
      ['no-password.json', JSON.stringify({ auths: { [REGISTRY]: { username: PASSWORD } } })],
      ['helpers-only.json', JSON.stringify({ credsStore: PASSWORD })],
    ]) {
      const message = refusal({ REGISTRY_PROXY_CREDENTIALS_FILE: file(name, content) });
      expect(message, name).toMatch(/^REGISTRY_PROXY_CREDENTIALS_FILE: /);
      expect(message, name).not.toContain(PASSWORD);
    }
  });
});

describe('readCredentials', () => {
  it('reads auth or username and password, under the host or its https URL', () => {
    const auth = Buffer.from(`pull-bot:${PASSWORD}`).toString('base64');
    expect(
      readCredentials(
        file('a.json', JSON.stringify({ auths: { [REGISTRY]: { auth } } })),
        REGISTRY,
      ),
    ).toEqual({ username: 'pull-bot', password: PASSWORD });
    expect(
      readCredentials(
        file(
          'b.json',
          JSON.stringify({
            auths: { [`https://${REGISTRY}`]: { username: 'u', password: 'p:q' } },
          }),
        ),
        REGISTRY,
      ),
    ).toEqual({ username: 'u', password: 'p:q' });
    expect(
      readCredentials(
        file(
          'c.json',
          JSON.stringify({
            auths: { [`https://${REGISTRY}/`]: { username: 'v', password: 'w' } },
          }),
        ),
        REGISTRY,
      ),
    ).toEqual({ username: 'v', password: 'w' });
  });
});

describe('routes', () => {
  it('parses repository names by the reference grammar', () => {
    expect(parseRepositoryName('team/app-1/web_ui/a.b')).toEqual([
      'team',
      'app-1',
      'web_ui',
      'a.b',
    ]);
    expect(parseRepositoryName('a__b/c--d')).toEqual(['a__b', 'c--d']);
    for (const bad of [
      '',
      'Team',
      'a/',
      '/a',
      'a//b',
      'a/../b',
      'a/./b',
      '-a',
      'a_',
      'a b',
      'a%2fb',
      '*',
    ])
      expect(parseRepositoryName(bad), bad).toBeNull();
    expect(parseRepositoryName('a'.repeat(256))).toBeNull();
  });

  it('matches prefixes on whole segments', () => {
    const prefixes = [['team', 'app'], ['base']];
    expect(allowedRepository(['team', 'app'], prefixes)).toBe(true);
    expect(allowedRepository(['team', 'app', 'x'], prefixes)).toBe(true);
    expect(allowedRepository(['team', 'apple'], prefixes)).toBe(false);
    expect(allowedRepository(['team'], prefixes)).toBe(false);
  });

  it('accepts tags and digests for manifests and digests only for blobs', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(route('HEAD', '/v2/base/manifests/v1.2_3-rc', [['base']])).toMatchObject({
      kind: 'manifest',
      reference: 'v1.2_3-rc',
    });
    expect(route('GET', `/v2/base/blobs/${digest}`, [['base']])).toMatchObject({ kind: 'blob' });
    expect(route('GET', `/v2/base/blobs/sha256:${'A'.repeat(64)}`, [['base']])).toMatchObject({
      status: 400,
    });
    expect(route('GET', `/v2/base/manifests/${'t'.repeat(129)}`, [['base']])).toMatchObject({
      status: 400,
    });
  });
});

describe('parseBearerChallenge', () => {
  it('reads the quoted parameters of a Bearer challenge only', () => {
    expect(
      parseBearerChallenge(
        `Bearer realm="${REALM}",service="${SERVICE}",scope="repository:a/b:pull"`,
      ),
    ).toEqual(
      new Map([
        ['realm', REALM],
        ['service', SERVICE],
        ['scope', 'repository:a/b:pull'],
      ]),
    );
    expect(parseBearerChallenge(`bearer Realm="${REALM}", service="x"`)?.get('realm')).toBe(REALM);
    // Quoted pairs are decoded before any comparison.
    expect(
      parseBearerChallenge(`Bearer realm="${REALM}",service="team\\\\registry"`)?.get('service'),
    ).toBe('team\\registry');
    expect(parseBearerChallenge(`Bearer realm="${REALM}",service="a\\"b\\c"`)?.get('service')).toBe(
      'a"bc',
    );
    for (const bad of [
      undefined,
      '',
      `Basic realm="${REALM}"`,
      `Bearer realm=${REALM}`,
      `Bearer realm="${REALM}",realm="https://other.example.test/"`,
      `Bearer realm="${REALM}" service="x"`,
    ])
      expect(parseBearerChallenge(bad), String(bad)).toBeNull();
  });
});
