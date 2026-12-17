// Minimal stand-in for the registry-proxy role (KAU-320 spike, not the real role).
//
// Env: PROXY_HOST (the one TLS name and authority it serves), PROXY_CERT,
// PROXY_KEY, PROXY_UPSTREAM (registry base URL), PROXY_REALM and
// PROXY_SERVICE (the only token challenge it answers), PROXY_CREDENTIAL_FILE
// ("user:password" for the token service), PROXY_PREFIX (repository path
// prefix, matched on segments).
//
// Clients send no credentials: the proxy strips Authorization and Cookie,
// does the Bearer token exchange itself with pull scope, and never returns
// WWW-Authenticate, Set-Cookie or Location. GET and HEAD on /v2/ and on
// /v2/<repo>/(manifests|blobs)/<ref> only. Logs method, path, status and
// whether the client sent credentials; never tokens or query strings.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const env = (name) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const host = env('PROXY_HOST');
const upstream = new URL(env('PROXY_UPSTREAM'));
const realm = env('PROXY_REALM');
const service = env('PROXY_SERVICE');
const prefix = env('PROXY_PREFIX').replace(/\/+$/, '').split('/');
const credential = fs.readFileSync(env('PROXY_CREDENTIAL_FILE'), 'utf8').trim();
const tokens = new Map();

const log = (entry) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

function request(url, headers, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, resolve);
    req.on('error', reject);
    req.end();
  });
}

async function body(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function challenge(header) {
  const match = /^Bearer\s+(.*)$/i.exec(header ?? '');
  if (!match) return null;
  const params = {};
  for (const [, key, value] of match[1].matchAll(/(\w+)="([^"]*)"/g)) params[key] = value;
  return params;
}

async function token(repo, header) {
  const params = challenge(header);
  if (!params || params.realm !== realm || params.service !== service) {
    throw new Error('refused challenge: other realm or service');
  }
  const scope = `repository:${repo}:pull`;
  const cached = tokens.get(scope);
  if (cached && cached.expires > Date.now()) return cached.token;
  const url = new URL(realm);
  url.searchParams.set('service', service);
  url.searchParams.set('scope', scope);
  const res = await request(url, {
    authorization: `Basic ${Buffer.from(credential).toString('base64')}`,
  });
  const text = await body(res);
  if (res.statusCode !== 200) throw new Error(`token service answered ${res.statusCode}`);
  const parsed = JSON.parse(text);
  const value = parsed.token ?? parsed.access_token;
  tokens.set(scope, {
    token: value,
    expires: Date.now() + Math.max(30, (parsed.expires_in ?? 60) - 30) * 1000,
  });
  return value;
}

const PASS_HEADERS = [
  'content-type',
  'content-length',
  'docker-content-digest',
  'etag',
  'accept-ranges',
  'content-range',
];

function deny(res, status, code) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'docker-distribution-api-version': 'registry/2.0',
  });
  res.end(JSON.stringify({ errors: [{ code, message: code.toLowerCase() }] }));
  return status;
}

async function handle(req, res) {
  const path = (req.url ?? '').split('?')[0];
  const authority = (req.headers.host ?? '').toLowerCase();
  if (authority !== host && authority !== `${host}:443`) return deny(res, 421, 'MISDIRECTED');
  if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 405, 'UNSUPPORTED');
  if (path === '/v2/' || path === '/v2') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'docker-distribution-api-version': 'registry/2.0',
    });
    res.end('{}');
    return 200;
  }
  const match =
    /^\/v2\/((?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*)\/(manifests|blobs)\/([A-Za-z0-9_.:+-]+)$/.exec(
      path,
    );
  if (!match) return deny(res, 404, 'NAME_UNKNOWN');
  const repo = match[1];
  const segments = repo.split('/');
  if (segments.length <= prefix.length || prefix.some((segment, i) => segments[i] !== segment)) {
    return deny(res, 403, 'DENIED');
  }
  const url = new URL(`/v2/${repo}/${match[2]}/${match[3]}`, upstream);
  const headers = { accept: req.headers.accept ?? '*/*' };
  if (req.headers.range) headers.range = req.headers.range;
  let upstreamRes = await request(url, headers, req.method);
  if (upstreamRes.statusCode === 401) {
    const header = upstreamRes.headers['www-authenticate'];
    upstreamRes.resume();
    headers.authorization = `Bearer ${await token(repo, header)}`;
    upstreamRes = await request(url, headers, req.method);
  }
  if (upstreamRes.statusCode >= 300 && upstreamRes.statusCode < 400) {
    upstreamRes.resume();
    return deny(res, 502, 'UNAPPROVED_REDIRECT');
  }
  if (upstreamRes.statusCode === 401 || upstreamRes.statusCode === 403) {
    upstreamRes.resume();
    return deny(res, 403, 'DENIED');
  }
  const out = { 'docker-distribution-api-version': 'registry/2.0' };
  for (const name of PASS_HEADERS)
    if (upstreamRes.headers[name]) out[name] = upstreamRes.headers[name];
  res.writeHead(upstreamRes.statusCode, out);
  upstreamRes.pipe(res);
  await new Promise((resolve) => res.on('close', resolve));
  return upstreamRes.statusCode;
}

https
  .createServer(
    { cert: fs.readFileSync(env('PROXY_CERT')), key: fs.readFileSync(env('PROXY_KEY')) },
    (req, res) => {
      const clientCredentials = Boolean(req.headers.authorization || req.headers.cookie);
      handle(req, res).then(
        (status) =>
          log({
            method: req.method,
            path: (req.url ?? '').split('?')[0],
            status,
            clientCredentials,
            sni: req.socket.servername ?? null,
          }),
        (error) => {
          log({
            method: req.method,
            path: (req.url ?? '').split('?')[0],
            error: error.message,
            clientCredentials,
          });
          if (!res.headersSent) deny(res, 502, 'UPSTREAM');
          else res.destroy();
        },
      );
    },
  )
  .on('tlsClientError', (error) => log({ tlsClientError: error.code ?? error.message }))
  .listen(8443, () => log({ listening: 8443, host }));
