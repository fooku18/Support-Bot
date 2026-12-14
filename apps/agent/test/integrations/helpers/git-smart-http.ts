/**
 * A synthetic GitLab for the Git broker: `git http-backend` (real Smart HTTP)
 * over bare repositories in a temporary directory, the `get_project` read of
 * the REST API, and a record of every request. It listens on loopback over
 * plain HTTP; the broker reaches it through `fetchImpl`, which maps the
 * broker's `https://<host>/...` upstream URLs to it and records what was
 * asked. Plus the broker itself in front of a CLI runtime registry, on
 * another loopback port, as the agent's git reaches it.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Transform, type Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import {
  CliInstanceRegistry,
  gitBrokerFor,
  initialGitlabState,
} from '../../../../tool-runtime/src/main.js';
import type { GitBroker, GitBrokerLimits } from '../../../../tool-runtime/src/git-broker.js';
import type { GitlabFetch } from '../../../src/integrations/gitlab/gitlab-rest-adapter.js';

export const SYNTHETIC_HOST = 'gitlab.example.test';
export const SYNTHETIC_TEAM = 'T0123456789';
export const SYNTHETIC_INSTANCE = 'ti_0123456789abcdef';
/** Synthetic values only: never a real credential. */
export const SYNTHETIC_GITLAB_CREDENTIAL = 'synthetic-gitlab-credential-0123456789';
export const SYNTHETIC_RUNTIME_TOKEN = 'synthetic-runtime-token-0123456789abcdef';

export interface UpstreamRequest {
  method: string;
  /** Path and query as the broker sent them. */
  url: string;
  protocol: string;
  host: string;
  authorization: string | null;
  headers: Record<string, string>;
  /** Request body bytes the upstream received (decoded as sent). */
  bodyBytes: number;
  /** The first bytes of the body (the command section of a push). */
  bodyHead: string;
}

export interface SmartHttpUpstream {
  root: string;
  url: string;
  requests: UpstreamRequest[];
  /** Answers a request before `git http-backend` sees it (redirects, stalls, errors). */
  intercept?: (
    req: UpstreamRequest,
  ) => Response | null | undefined | Promise<Response | null | undefined>;
  /** Canonical paths the fake API knows (path → numeric ID); others are 404. */
  projects: Map<string, number>;
  fetchImpl: GitlabFetch;
  bare(project: string): string;
  close(): Promise<void>;
}

/** Fixture git's environment, isolated from the developer's own configuration (signing, hooks). */
export function fixtureGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function run(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: fixtureGitEnv(),
  });
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr).slice(0, 400)}`);
  return String(result.stdout).trim();
}

/** A bare repository at `<root>/<project>.git` with one commit on `main`. */
export function seedProject(root: string, project: string, files: Record<string, string>): string {
  const bare = path.join(root, `${project}.git`);
  fs.mkdirSync(bare, { recursive: true });
  run(bare, ['init', '--bare', '-q', '--initial-branch=main']);
  run(bare, ['config', 'http.receivepack', 'true']);
  const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-seed-'));
  try {
    run(seed, ['init', '-q', '--initial-branch=main']);
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true });
      fs.writeFileSync(path.join(seed, name), content);
    }
    run(seed, ['add', '-A']);
    run(seed, [
      '-c',
      'user.name=Seed',
      '-c',
      'user.email=seed@example.test',
      'commit',
      '-qm',
      'seed',
    ]);
    run(seed, ['push', '-q', bare, 'main']);
    return run(seed, ['rev-parse', 'HEAD']);
  } finally {
    fs.rmSync(seed, { recursive: true, force: true });
  }
}

/** Runs `git http-backend` as CGI for one request, streaming both ways. */
function cgi(
  root: string,
  req: IncomingMessage,
  body: Readable,
  res: ServerResponse,
  pathInfo: string,
  query: string,
) {
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      HOME: root,
      REQUEST_METHOD: req.method ?? 'GET',
      PATH_INFO: pathInfo,
      QUERY_STRING: query,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}),
      ...(req.headers['content-encoding']
        ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) }
        : {}),
      ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
      REMOTE_USER: 'synthetic',
      REMOTE_ADDR: '127.0.0.1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  body.pipe(child.stdin);
  child.stdin.on('error', () => {});
  let head = Buffer.alloc(0);
  let parsed = false;
  child.stdout.on('data', (chunk: Buffer) => {
    if (parsed) {
      res.write(chunk);
      return;
    }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end === -1) return;
    parsed = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
      const colon = line.indexOf(':');
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (name === 'status') status = Number(value.split(' ')[0]);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
  });
  child.stdout.on('end', () => res.end());
  child.on('error', () => res.destroy());
}

export async function startSmartHttpUpstream(): Promise<SmartHttpUpstream> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-upstream-'));
  const upstream: SmartHttpUpstream = {
    root,
    url: '',
    requests: [],
    projects: new Map(),
    fetchImpl: async () => {
      throw new Error('not started');
    },
    bare: (project) => path.join(root, `${project}.git`),
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const record: UpstreamRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      protocol: String(req.headers['x-test-protocol'] ?? ''),
      host: String(req.headers['x-test-host'] ?? ''),
      authorization: (req.headers.authorization as string | undefined) ?? null,
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([key, value]) => [key, String(value)]),
      ),
      bodyBytes: 0,
      bodyHead: '',
    };
    upstream.requests.push(record);
    // Counted on the way through: the body still reaches `git http-backend`.
    let head = Buffer.alloc(0);
    const body = req.pipe(
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          record.bodyBytes += chunk.length;
          if (head.length < 4096) head = Buffer.concat([head, chunk]).subarray(0, 4096);
          record.bodyHead = head.toString('latin1');
          done(null, chunk);
        },
      }),
    );
    void (async () => {
      const intercepted = await upstream.intercept?.(record);
      if (intercepted) {
        body.resume();
        const headers: Record<string, string> = {};
        intercepted.headers.forEach((value, key) => {
          headers[key] = value;
        });
        res.writeHead(intercepted.status, headers);
        if (intercepted.body) {
          for await (const chunk of intercepted.body as unknown as AsyncIterable<Uint8Array>)
            res.write(chunk);
        }
        res.end();
        return;
      }
      const url = new URL(record.url, 'http://upstream');
      const api = /^\/api\/v4\/projects\/([^/]+)$/.exec(url.pathname);
      if (api) {
        body.resume();
        const project = decodeURIComponent(api[1]!);
        // GitLab matches a project path case-insensitively; its answer is canonical.
        const canonical = [...upstream.projects.keys()].find(
          (known) => known.toLowerCase() === project.toLowerCase(),
        );
        if (
          record.headers['private-token'] !== SYNTHETIC_GITLAB_CREDENTIAL ||
          canonical === undefined
        ) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{"message":"404 Project Not Found"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ id: upstream.projects.get(canonical), path_with_namespace: canonical }),
        );
        return;
      }
      const expected = `Basic ${Buffer.from(`oauth2:${SYNTHETIC_GITLAB_CREDENTIAL}`).toString('base64')}`;
      if (record.authorization !== expected) {
        body.resume();
        res.writeHead(401, { 'www-authenticate': 'Basic realm="GitLab"' });
        res.end('HTTP Basic: Access denied');
        return;
      }
      cgi(root, req, body, res, url.pathname, url.search.replace(/^\?/, ''));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  upstream.url = `http://127.0.0.1:${port}`;
  upstream.fetchImpl = (input, init) => {
    const target = new URL(`${input.pathname}${input.search}`, upstream.url);
    const headers = new Headers(init.headers);
    headers.set('x-test-protocol', input.protocol);
    headers.set('x-test-host', input.host);
    return fetch(target, { ...init, headers });
  };
  upstream.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  };
  return upstream;
}

export interface BrokerHarness {
  url: string;
  broker: GitBroker;
  registry: CliInstanceRegistry;
  logs: string[];
  /** Installs the synthetic instance again with another credential (a rotation). */
  rotate(credential: string, credentialVersion: number): void;
  /** Drops the synthetic instance, as a listing without it does. */
  remove(): Promise<void>;
  close(): Promise<void>;
}

/** The broker over one ready synthetic GitLab instance, on a loopback port. */
export async function startBroker(
  upstream: SmartHttpUpstream,
  options: {
    codingPublish?: boolean;
    limits?: Partial<GitBrokerLimits>;
    admitted?: string[];
    ready?: boolean;
    /** Serves another route next to the broker (responsiveness checks). */
    other?: (req: IncomingMessage, res: ServerResponse) => void;
    /** Sees each broker response as it starts (listener checks). */
    observe?: (res: ServerResponse) => void;
  } = {},
): Promise<BrokerHarness> {
  const registry = new CliInstanceRegistry({
    admitted: {
      gitlab: new Set(options.admitted ?? [SYNTHETIC_HOST]),
      atlassian: new Set(),
      datadog: new Set(),
      cloudflare: new Set(),
    },
    codingPublish: options.codingPublish ?? false,
  });
  const install = (credential: string, credentialVersion: number) =>
    registry.install({
      instance: {
        id: SYNTHETIC_INSTANCE,
        teamId: SYNTHETIC_TEAM,
        kind: 'gitlab',
        label: 'Synthetic GitLab',
        host: SYNTHETIC_HOST,
        settings: {},
        credentialVersion,
        hasCredential: true,
      },
      unusable: null,
      gitlab: {
        credential,
        state: {
          ...initialGitlabState(SYNTHETIC_HOST),
          ready: options.ready ?? true,
          status: options.ready === false ? 'pending' : 'ready',
          detail: 'synthetic',
        },
        fetchImpl: upstream.fetchImpl,
      },
    });
  install(SYNTHETIC_GITLAB_CREDENTIAL, 3);
  const logs: string[] = [];
  const broker = gitBrokerFor(() => registry, {
    token: () => SYNTHETIC_RUNTIME_TOKEN,
    ...(options.limits ? { limits: options.limits } : {}),
    log: (line) => logs.push(line),
  });
  const server = http.createServer((req, res) => {
    if ((req.url ?? '').startsWith('/git/')) {
      options.observe?.(res);
      void broker.handle(req, res);
    } else if (options.other) options.other(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    broker,
    registry,
    logs,
    rotate: install,
    remove: () => registry.apply(new Map()),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
