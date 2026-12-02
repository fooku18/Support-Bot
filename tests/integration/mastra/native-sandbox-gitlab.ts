/**
 * The T3 `sandbox` suite's fake GitLab: one project served over HTTPS Git
 * (`git http-backend`, smart HTTP), adapted from `79f4c4a`'s
 * `native-coding-deployment-fixture.ts`. Adaptations: it serves a project
 * seeded from `tests/fixtures/repository` plus the suite's own files (two
 * apps that default to one port, a tiny Compose stack, an image script, a
 * probe and the run's CA); upload-pack only (B2 writes nothing to GitLab:
 * `receive-pack` answers 403); no CONNECT proxy and no Slack file routes
 * (the agent reaches it directly, the sandbox through the egress proxy);
 * and one unauthenticated route, `GET /-/t3-probe`, that a plain
 * `docker run` in the sandbox calls through the proxy.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DEVELOP_IMAGE_SCRIPT } from '../../../apps/agent/src/infrastructure/sandbox/develop-check.js';

/** The project's path and numeric ID. */
export const SANDBOX_PROJECT = { id: 4242, path: 't3/sandbox-fixture', branch: 'main' } as const;
/** What `GET /-/t3-probe` answers. */
export const PROBE_ANSWER = 'PROBE_FACT_t3_upstream';
/** What the backend answers, and the Compose stack's api. */
export const BACKEND_FACT = 'BACKEND_FACT_t3';
export const STACK_FACT = 'STACK_FACT_t3';
/** The image `t3/image.sh` builds in the sandbox from its own node, git and sh. */
export const T3_IMAGE = 't3/node:1';

/** Two apps on the same default port (spike 8.9): the env moves one and points the other at it. */
const BACKEND = `const http = require('node:http');
const port = Number(process.env.PORT || 3100);
http
  .createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'backend', port, fact: '${BACKEND_FACT}' }));
  })
  .listen(port, '127.0.0.1', () => console.log('backend listening on ' + port));
`;

const CALLER = `const http = require('node:http');
const port = Number(process.env.PORT || 3100);
const backend = process.env.BACKEND_URL || 'http://127.0.0.1:3100/';
http
  .createServer(async (_req, res) => {
    let body;
    try {
      body = await (await fetch(backend, { signal: AbortSignal.timeout(5000) })).text();
    } catch (error) {
      body = 'backend unreachable: ' + (error.cause?.code || error.message);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>caller</title><h1>caller on ' + port + '</h1><pre id="backend">' + body.replace(/[<&]/g, '') + '</pre>');
  })
  .listen(port, '127.0.0.1', () => console.log('caller listening on ' + port + ', backend ' + backend));
`;

const COMPOSE = `# T3: web calls api by its service name (the generated override maps it to 127.0.0.1).
services:
  api:
    image: ${T3_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, api.cjs]
    environment:
      PORT: "3301"
  web:
    image: ${T3_IMAGE}
    pull_policy: never
    working_dir: /app
    volumes:
      - .:/app:ro
    command: [node, web.cjs]
    environment:
      PORT: "3300"
      API_URL: http://api:3301/
`;

const STACK_API = `require('node:http')
  .createServer((_req, res) => res.end(JSON.stringify({ service: 'api', fact: '${STACK_FACT}' })))
  .listen(Number(process.env.PORT), '127.0.0.1');
`;

const STACK_WEB = `require('node:http')
  .createServer(async (_req, res) => {
    try {
      res.end('web saw ' + (await (await fetch(process.env.API_URL)).text()));
    } catch (error) {
      res.end('web: api unreachable ' + (error.cause?.code || error.message));
    }
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
`;

/** A plain \`docker run\` calls the upstream through the proxy the CLI injects. */
const PROBE = `const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
console.log('container proxy ' + (proxy ? 'set' : 'unset'));
(async () => {
  for (const url of ['https://gitlab.example.com/-/t3-probe', 'https://example.org/']) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(20000) });
      console.log(url + ' ' + answer.status + ' ' + (await answer.text()).trim().slice(0, 80));
    } catch (error) {
      console.log(url + ' failed ' + (error.cause?.code || error.cause?.message || error.message));
    }
  }
})();
`;

/** The suite's files on top of `tests/fixtures/repository`. */
export function sandboxFixtureFiles(caPem: string): Record<string, string> {
  return {
    't3/backend.cjs': BACKEND,
    't3/caller.cjs': CALLER,
    't3/image.sh': `${DEVELOP_IMAGE_SCRIPT}\n`,
    't3/probe.cjs': PROBE,
    't3/ca.pem': caPem,
    'stack/compose.yaml': COMPOSE,
    'stack/api.cjs': STACK_API,
    'stack/web.cjs': STACK_WEB,
  };
}

const gitEnv = {
  PATH: process.env.PATH,
  HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (args: string[], cwd: string) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

/** Seeds `<dir>/<project>.git` from the fixture tree plus the suite's files. */
export function seedRepository(dir: string, fixture: string, files: Record<string, string>) {
  const seed = path.join(dir, 'seed');
  fs.cpSync(fixture, seed, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    fs.writeFileSync(path.join(seed, file), content);
  }
  git(['init', '-q', '-b', SANDBOX_PROJECT.branch], seed);
  git(['add', '.'], seed);
  git(
    ['-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed'],
    seed,
  );
  const remote = path.join(dir, 'repos', `${SANDBOX_PROJECT.path}.git`);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(['clone', '-q', '--bare', seed, remote], dir);
  return { remote, commit: git(['rev-parse', 'HEAD'], seed) };
}

/**
 * Serves the seeded project on 443. Clones need the synthetic credential as
 * GitLab's `oauth2` Basic auth; every transfer path is recorded.
 */
export function serveGitlab(options: {
  dir: string;
  key: Buffer;
  cert: Buffer;
  credential: string;
  record(entry: Record<string, unknown>): void;
}) {
  const repos = path.join(options.dir, 'repos');
  const server = https.createServer({ key: options.key, cert: options.cert }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://gitlab.example.com');
    if (req.method === 'GET' && url.pathname === '/-/t3-probe') {
      options.record({ route: 'probe' });
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`${PROBE_ANSWER}\n`);
      return;
    }
    const authorized =
      req.headers.authorization ===
      `Basic ${Buffer.from(`oauth2:${options.credential}`).toString('base64')}`;
    options.record({ route: 'git', method: req.method, path: url.pathname, authorized });
    if (!authorized) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="GitLab"' }).end();
      return;
    }
    // Reads only: B2 never writes to GitLab.
    if (
      !url.pathname.startsWith(`/${SANDBOX_PROJECT.path}.git/`) ||
      url.searchParams.get('service') === 'git-receive-pack' ||
      url.pathname.endsWith('/git-receive-pack')
    ) {
      res.writeHead(403).end();
      return;
    }
    const child = spawn('git', ['http-backend'], {
      env: {
        ...gitEnv,
        GIT_PROJECT_ROOT: repos,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: 'synthetic',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.resume();
    child.on('close', (code) => {
      const data = Buffer.concat(chunks);
      const boundary = data.indexOf('\r\n\r\n');
      if (code !== 0 || boundary < 0) {
        res.writeHead(502).end();
        return;
      }
      let status = 200;
      for (const line of data.subarray(0, boundary).toString().split('\r\n')) {
        const i = line.indexOf(':');
        const name = line.slice(0, i);
        const value = line.slice(i + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else res.setHeader(name, value);
      }
      res.writeHead(status).end(data.subarray(boundary + 4));
    });
  });
  return server;
}
