// Minimal token service for registry:2 token auth (KAU-320 spike).
//
// Env: TOKEN_KEY and TOKEN_CERT (the signing key and its self-signed
// certificate, which the registry trusts as its root bundle), TOKEN_ISSUER,
// TOKEN_SERVICE, TOKEN_CREDENTIAL_FILE ("user:password"). Grants only the
// pull action on the requested repository, to that one Basic credential.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const key = crypto.createPrivateKey(fs.readFileSync(process.env.TOKEN_KEY));
const certDer = new crypto.X509Certificate(fs.readFileSync(process.env.TOKEN_CERT)).raw;
const issuer = process.env.TOKEN_ISSUER;
const service = process.env.TOKEN_SERVICE;
const expected = Buffer.from(fs.readFileSync(process.env.TOKEN_CREDENTIAL_FILE, 'utf8').trim());
const b64url = (value) => Buffer.from(value).toString('base64url');
const log = (entry) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://token');
    const auth = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
    const given = auth ? Buffer.from(auth[1], 'base64') : Buffer.alloc(0);
    const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    const scope = url.searchParams.get('scope') ?? '';
    const match = /^repository:([a-z0-9._/-]+):([a-z,*]+)$/.exec(scope);
    if (!ok || url.pathname !== '/token' || url.searchParams.get('service') !== service || !match) {
      log({ path: url.pathname, status: 401, authenticated: ok });
      res.writeHead(401).end();
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', x5c: [certDer.toString('base64')] };
    const claims = {
      iss: issuer,
      sub: 'spike-proxy',
      aud: service,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      jti: crypto.randomUUID(),
      access: [{ type: 'repository', name: match[1], actions: ['pull'] }],
    };
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const signature = crypto.sign('sha256', Buffer.from(input), key).toString('base64url');
    const token = `${input}.${signature}`;
    log({ path: url.pathname, status: 200, repository: match[1], actions: ['pull'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        token,
        access_token: token,
        expires_in: 300,
        issued_at: new Date().toISOString(),
      }),
    );
  })
  .listen(5001, () => log({ listening: 5001 }));
