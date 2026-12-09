import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export interface FakeOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  claims: Record<string, unknown>;
  metadata: Record<string, unknown>;
  authorize(url: string): string;
  tokenRequests: number;
  close(): Promise<void>;
}

export async function fakeOidc(): Promise<FakeOidc> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>();
  let issuer = '';
  const fake: FakeOidc = {
    issuer: '',
    clientId: 'synthetic-client',
    clientSecret: 'synthetic-secret',
    claims: {},
    metadata: {},
    tokenRequests: 0,
    authorize(url: string) {
      const params = new URL(url).searchParams;
      const code = `code-${codes.size + 1}`;
      codes.set(code, {
        challenge: params.get('code_challenge') ?? '',
        nonce: params.get('nonce') ?? '',
        redirectUri: params.get('redirect_uri') ?? '',
      });
      return code;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/.well-known/openid-configuration') {
      return reply(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        ...fake.metadata,
      });
    }
    if (req.url === '/jwks') return reply(200, { keys: [jwk] });
    if (req.url === '/token' && req.method === 'POST') {
      fake.tokenRequests += 1;
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const form = new URLSearchParams(raw);
      const basic = `Basic ${Buffer.from(`${fake.clientId}:${fake.clientSecret}`).toString('base64')}`;
      if (req.headers.authorization !== basic) return reply(401, { error: 'invalid_client' });
      const grant = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      if (
        grant === undefined ||
        grant.challenge !== challenge ||
        grant.redirectUri !== form.get('redirect_uri')
      )
        return reply(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = {
        iss: issuer,
        aud: fake.clientId,
        sub: 'user-1',
        iat: now,
        exp: now + 300,
        nonce: grant.nonce,
        email: 'Jane.Doe@Example.com',
        email_verified: true,
        ...fake.claims,
      };
      for (const [name, value] of Object.entries(claims)) if (value === null) delete claims[name];
      const idToken = await new SignJWT(claims as JWTPayload)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .sign(privateKey);
      return reply(200, {
        access_token: 'synthetic-access',
        token_type: 'Bearer',
        id_token: idToken,
      });
    }
    reply(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.issuer = issuer;
  return fake;
}
