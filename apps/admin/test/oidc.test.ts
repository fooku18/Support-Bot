import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth.js';
import { emailAllowed, hostedDomainAllowed, OidcClient } from '../src/oidc.js';
import type { AdminStore } from '../src/store.js';
import { fakeOidc, type FakeOidc } from './helpers/fake-oidc.js';

const REDIRECT = 'https://admin.example.test/login/oidc/callback';

describe('single sign-on client', () => {
  let idp: FakeOidc;
  let client: OidcClient;

  beforeEach(async () => {
    idp = await fakeOidc();
    client = new OidcClient(
      {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        emailDomains: ['example.com'],
      },
      REDIRECT,
    );
  });
  afterEach(() => idp.close().catch(() => undefined));

  const signIn = async () => {
    const { url, flow } = await client.start();
    return client.finish(idp.authorize(url), flow);
  };

  it('sends a PKCE code flow and returns the verified email in lower case', async () => {
    const { url } = await client.start();
    const params = new URL(url).searchParams;
    expect(params.get('redirect_uri')).toBe(REDIRECT);
    expect(params.get('scope')).toBe('openid email');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('state')).not.toBe(params.get('nonce'));
    await expect(signIn()).resolves.toBe('jane.doe@example.com');
  });

  it.each([
    ['an unverified email', { email_verified: false }, 'email_unverified'],
    ['a string verification flag', { email_verified: 'true' }, 'email_unverified'],
    ['no email', { email: null }, 'email_domain'],
    ['a foreign domain', { email: 'jane@example.org' }, 'email_domain'],
    ['a subdomain', { email: 'jane@mail.example.com' }, 'email_domain'],
    ['another audience', { aud: 'someone-else' }, 'id_token_ERR_JWT_CLAIM_VALIDATION_FAILED'],
    ['another issuer', { iss: 'https://evil.example' }, 'id_token_ERR_JWT_CLAIM_VALIDATION_FAILED'],
    ['an expired token', { exp: 1, iat: 0 }, 'id_token_ERR_JWT_EXPIRED'],
    ['another nonce', { nonce: 'replayed' }, 'id_token_nonce'],
    ['several audiences without azp', { aud: ['synthetic-client', 'other'] }, 'id_token_azp'],
    ['another authorized party', { azp: 'other' }, 'id_token_azp'],
    ['a hosted domain outside the list', { hd: 'example.org' }, 'hosted_domain'],
  ])('refuses %s', async (_name, claims, reason) => {
    idp.claims = claims;
    await expect(signIn()).rejects.toMatchObject({ reason });
  });

  it('refuses a code redeemed with another flow', async () => {
    const first = await client.start();
    const second = await client.start();
    await expect(client.finish(idp.authorize(first.url), second.flow)).rejects.toMatchObject({
      reason: 'token_endpoint_400',
    });
  });

  it('refuses discovery metadata for another issuer', async () => {
    const other = new OidcClient(
      { issuer: `${idp.issuer}/`, clientId: 'c', clientSecret: 's', emailDomains: ['example.com'] },
      REDIRECT,
    );
    await expect(other.start()).rejects.toMatchObject({ reason: 'discovery_issuer' });
  });

  it('accepts a hosted domain in the list and a matching authorized party', async () => {
    idp.claims = { hd: 'Example.com', azp: idp.clientId };
    await expect(signIn()).resolves.toBe('jane.doe@example.com');
  });

  it('requires a listed hosted domain from Google, where any address can back an account', () => {
    const google = { issuer: 'https://accounts.google.com', emailDomains: ['example.com'] };
    expect(hostedDomainAllowed(google, {})).toBe(false);
    expect(hostedDomainAllowed(google, { hd: 'example.org' })).toBe(false);
    expect(hostedDomainAllowed(google, { hd: 'example.com' })).toBe(true);
    expect(hostedDomainAllowed({ ...google, issuer: 'https://idp.example.com' }, {})).toBe(true);
  });

  it('retries discovery after a failure', async () => {
    idp.metadata = { issuer: 'https://evil.example' };
    await expect(client.start()).rejects.toMatchObject({ reason: 'discovery_issuer' });
    idp.metadata = {};
    await expect(signIn()).resolves.toBe('jane.doe@example.com');
  });

  it('refuses endpoints on another scheme than the issuer', async () => {
    idp.metadata = { token_endpoint: 'javascript:alert(1)' };
    await expect(client.start()).rejects.toMatchObject({ reason: 'discovery_token_endpoint' });
  });

  it('reports an unreachable provider as a refusal', async () => {
    await idp.close();
    await expect(client.start()).rejects.toMatchObject({ reason: 'discovery_failed' });
  });

  it('matches email domains exactly', () => {
    expect(emailAllowed('a@example.com', ['example.com'])).toBe(true);
    expect(emailAllowed('a@EXAMPLE.com', ['example.com'])).toBe(true);
    expect(emailAllowed('a@example.com.evil', ['example.com'])).toBe(false);
    expect(emailAllowed('example.com', ['example.com'])).toBe(false);
  });
});

describe('single sign-on cookies', () => {
  const sessions = new Sessions({} as AdminStore, Buffer.alloc(32, 3));

  it('round-trips the flow and the member and refuses tampering', () => {
    const flow = { state: 's'.repeat(43), nonce: 'n'.repeat(43), verifier: 'v'.repeat(43) };
    const cookie = sessions.createOidcFlow(flow);
    expect(sessions.resolveOidcFlow(cookie)).toEqual(flow);
    expect(sessions.resolveMember(cookie)).toBeNull();
    expect(sessions.resolveOidcFlow(cookie.replace('oidc:', 'oidc:9'))).toBeNull();
    const member = sessions.createMember('jane@example.com');
    expect(sessions.resolveMember(member)).toMatchObject({
      admin: null,
      member: 'jane@example.com',
    });
    expect(sessions.resolveOidcFlow(member)).toBeNull();
    const [value, mac] = member.split('.');
    const forged = value!.replace(/[^:]+$/, Buffer.from('eve@example.com').toString('base64url'));
    expect(sessions.resolveMember(`${forged}.${mac}`)).toBeNull();
    expect(sessions.resolveVisitor(member)).toBeNull();
  });

  it('expires the flow after 10 minutes and the member after 12 hours', () => {
    vi.useFakeTimers();
    try {
      const flow = sessions.createOidcFlow({ state: 's', nonce: 'n', verifier: 'v' });
      const member = sessions.createMember('jane@example.com');
      vi.advanceTimersByTime(10 * 60_000 - 1);
      expect(sessions.resolveOidcFlow(flow)).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(sessions.resolveOidcFlow(flow)).toBeNull();
      vi.advanceTimersByTime(12 * 3_600_000 - 10 * 60_000 - 1);
      expect(sessions.resolveMember(member)).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(sessions.resolveMember(member)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
