import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { OidcConfig } from './config.js';

const REQUEST_TIMEOUT_MS = 10_000;
const GOOGLE_ISSUER = 'https://accounts.google.com';
const ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
];

export interface OidcFlow {
  state: string;
  nonce: string;
  verifier: string;
}

export class OidcError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'OidcError';
  }
}

interface Provider {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  keys: JWTVerifyGetKey;
}

export function emailAllowed(email: string, domains: readonly string[]): boolean {
  const at = email.lastIndexOf('@');
  return at > 0 && domains.includes(email.slice(at + 1).toLowerCase());
}

export function hostedDomainAllowed(
  config: Pick<OidcConfig, 'issuer' | 'emailDomains'>,
  payload: JWTPayload,
): boolean {
  if (payload.hd === undefined && config.issuer !== GOOGLE_ISSUER) return true;
  return typeof payload.hd === 'string' && config.emailDomains.includes(payload.hd.toLowerCase());
}

export class OidcClient {
  private provider: Promise<Provider> | null = null;

  constructor(
    private readonly config: OidcConfig,
    private readonly redirectUri: string,
  ) {}

  async start(): Promise<{ url: string; flow: OidcFlow }> {
    const provider = await this.discover();
    const flow: OidcFlow = { state: random(), nonce: random(), verifier: random() };
    const url = new URL(provider.authorizationEndpoint);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri,
      scope: 'openid email',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }))
      url.searchParams.set(name, value);
    return { url: url.href, flow };
  }

  async finish(code: string, flow: OidcFlow): Promise<string> {
    const provider = await this.discover();
    const idToken = await this.redeem(provider, code, flow);
    const { payload } = await jwtVerify(idToken, provider.keys, {
      issuer: this.config.issuer,
      audience: this.config.clientId,
      algorithms: ALGORITHMS,
      requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
      clockTolerance: 30,
    }).catch((err: unknown) => {
      throw new OidcError(`id_token_${(err as { code?: string }).code ?? 'invalid'}`);
    });
    const multipleAudiences = Array.isArray(payload.aud) && payload.aud.length > 1;
    if ((multipleAudiences || payload.azp !== undefined) && payload.azp !== this.config.clientId)
      throw new OidcError('id_token_azp');
    if (payload.nonce !== flow.nonce) throw new OidcError('id_token_nonce');
    if (payload.email_verified !== true) throw new OidcError('email_unverified');
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    if (!emailAllowed(email, this.config.emailDomains)) throw new OidcError('email_domain');
    if (!hostedDomainAllowed(this.config, payload)) throw new OidcError('hosted_domain');
    return email;
  }

  private async redeem(provider: Provider, code: string, flow: OidcFlow): Promise<string> {
    const credentials = [this.config.clientId, this.config.clientSecret]
      .map((value) => new URLSearchParams({ v: value }).toString().slice(2))
      .join(':');
    const response = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(credentials).toString('base64')}`,
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        code_verifier: flow.verifier,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => {
      throw new OidcError('token_endpoint_unreachable');
    });
    if (!response.ok) throw new OidcError(`token_endpoint_${response.status}`);
    const body = (await response.json().catch(() => ({}))) as { id_token?: unknown };
    if (typeof body.id_token !== 'string') throw new OidcError('no_id_token');
    return body.id_token;
  }

  private discover(): Promise<Provider> {
    this.provider ??= (async () => {
      const response = await fetch(
        `${this.config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`,
        { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      );
      if (!response.ok) throw new OidcError(`discovery_${response.status}`);
      const metadata = (await response.json()) as Record<string, unknown>;
      if (metadata.issuer !== this.config.issuer) throw new OidcError('discovery_issuer');
      const protocol = new URL(this.config.issuer).protocol;
      const url = (name: string): string => {
        const value = metadata[name];
        if (typeof value !== 'string' || URL.parse(value)?.protocol !== protocol)
          throw new OidcError(`discovery_${name}`);
        return value;
      };
      return {
        authorizationEndpoint: url('authorization_endpoint'),
        tokenEndpoint: url('token_endpoint'),
        keys: createRemoteJWKSet(new URL(url('jwks_uri'))),
      };
    })().catch((err: unknown) => {
      this.provider = null;
      throw err instanceof OidcError ? err : new OidcError('discovery_failed');
    });
    return this.provider;
  }
}

function random(): string {
  return randomBytes(32).toString('base64url');
}
