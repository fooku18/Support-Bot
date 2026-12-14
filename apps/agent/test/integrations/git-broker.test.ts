/**
 * The CLI runtime's Git broker with real git clients in front of a synthetic
 * Smart HTTP GitLab (`git http-backend` over bare repositories). The agent's
 * git holds the runtime bearer and the pins; the GitLab credential appears
 * only on the upstream side. Every refusal is decided before an upstream
 * git request.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { checkReceivePackCommands } from '../../../tool-runtime/src/git-broker.js';
import {
  GIT_BROKER_HEADERS,
  GIT_BROKER_NOT_SENT_MARKER,
  gitBrokerRepositoryUrl,
} from '../../src/contracts/git-broker.js';
import { classifyGitFailure, trustedGitEnv } from '../../src/domain/publication/publisher.js';
import {
  SYNTHETIC_GITLAB_CREDENTIAL,
  SYNTHETIC_HOST,
  SYNTHETIC_INSTANCE,
  SYNTHETIC_RUNTIME_TOKEN,
  SYNTHETIC_TEAM,
  seedProject,
  startBroker,
  startSmartHttpUpstream,
  type BrokerHarness,
  type SmartHttpUpstream,
} from './helpers/git-smart-http.js';
import { fixtureGitEnv } from '../git-fixture.js';

const PROJECT = 'example-group/app';
const WORKSPACE = '0123456789abcdef0123456789abcdef';
const BRANCH = 'support-agent/0123456789abcdef';
const ZERO = '0'.repeat(40);
const BASIC = `Basic ${Buffer.from(`oauth2:${SYNTHETIC_GITLAB_CREDENTIAL}`).toString('base64')}`;
/** A synthetic credential the instance rotates to. */
const ROTATED_CREDENTIAL = 'synthetic-gitlab-credential-rotated-9876543210';
const MiB = 1024 * 1024;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Rig {
  upstream: SmartHttpUpstream;
  broker: BrokerHarness;
  head: string;
  repo: string;
  bare: string;
}

async function rig(options: Parameters<typeof startBroker>[1] = {}): Promise<Rig> {
  const upstream = await startSmartHttpUpstream();
  cleanups.push(upstream.close);
  const head = seedProject(upstream.root, PROJECT, { 'README.md': 'synthetic\n' });
  upstream.projects.set(PROJECT, 7);
  const broker = await startBroker(upstream, options);
  cleanups.push(broker.close);
  return {
    upstream,
    broker,
    head,
    repo: `${broker.url}/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git`,
    bare: upstream.bare(PROJECT),
  };
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-broker-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The agent's git environment: the runtime bearer and the pins, as `gitRemote` builds it. */
function pinnedEnv(r: Rig, workspaceId?: string): Record<string, string> {
  return trustedGitEnv({
    broker: {
      url: r.broker.url,
      token: SYNTHETIC_RUNTIME_TOKEN,
      instanceId: SYNTHETIC_INSTANCE,
      teamId: SYNTHETIC_TEAM,
      credentialVersion: 3,
    },
    host: SYNTHETIC_HOST,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
  });
}

/** Asynchronous: the broker runs in this process. */
function git(
  cwd: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });
}

function bareRef(bare: string, ref: string): string | null {
  const result = spawnSync('git', ['rev-parse', '--verify', '-q', ref], {
    cwd: bare,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function bareGit(bare: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd: bare, encoding: 'utf8', env: fixtureGitEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

const gitRequests = (r: Rig) => r.upstream.requests.filter((req) => !req.url.startsWith('/api/'));
const pushPosts = (r: Rig) =>
  r.upstream.requests.filter(
    (req) => req.method === 'POST' && req.url.endsWith('/git-receive-pack'),
  );

/** A clone (no workspace pin) with one new commit on top. */
async function cloneWithCommit(r: Rig): Promise<string> {
  const dir = path.join(tempDir(), 'clone');
  const clone = await git(os.tmpdir(), ['clone', '-q', r.repo, dir], pinnedEnv(r));
  expect(clone.stderr).toBe('');
  expect(clone.code).toBe(0);
  fs.writeFileSync(path.join(dir, 'fix.txt'), 'synthetic fix\n');
  const env = pinnedEnv(r);
  await git(dir, ['add', 'fix.txt'], env);
  const commit = await git(
    dir,
    ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '-qm', 'fix'],
    env,
  );
  expect(commit.code).toBe(0);
  return dir;
}

const pkt = (line: string) =>
  `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, '0')}${line}`;

/** An empty pack: a push of a commit the repository already holds. */
function emptyPack(): Buffer {
  const header = Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  return Buffer.concat([header, createHash('sha1').update(header).digest()]);
}

function pinHeaders(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const headers: Record<string, string | undefined> = {
    authorization: `Bearer ${SYNTHETIC_RUNTIME_TOKEN}`,
    [GIT_BROKER_HEADERS.team]: SYNTHETIC_TEAM,
    [GIT_BROKER_HEADERS.credentialVersion]: '3',
    [GIT_BROKER_HEADERS.host]: SYNTHETIC_HOST,
    ...extra,
  };
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

type RawAnswer =
  { status: number; headers: http.IncomingHttpHeaders; body: string } | { error: string };

/** A request with the target sent exactly as given (no URL normalization). */
function raw(
  base: string,
  method: string,
  target: string,
  headers: Record<string, string>,
  body?: Buffer | ((req: http.ClientRequest) => void),
): Promise<RawAnswer> {
  const url = new URL(base);
  return new Promise((resolve) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method, path: target, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', (error) => resolve({ error: error.message }));
        res.on('aborted', () => resolve({ error: 'aborted' }));
      },
    );
    req.on('error', (error) => resolve({ error: error.message }));
    if (typeof body === 'function') body(req);
    else req.end(body);
  });
}

const advertisement = (service = 'git-upload-pack') =>
  `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/info/refs?service=${service}`;
const rpc = (service: string) => `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/${service}`;

function status(answer: RawAnswer): number | string {
  return 'error' in answer ? answer.error : answer.status;
}

describe('the Git broker with real git clients', () => {
  it('clones and lists refs; the credential is added only upstream', async () => {
    const r = await rig();
    const dir = path.join(tempDir(), 'clone');
    const clone = await git(os.tmpdir(), ['clone', '-q', r.repo, dir], pinnedEnv(r));
    expect(clone.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('synthetic\n');
    const listed = await git(dir, ['ls-remote', r.repo, 'refs/heads/main'], pinnedEnv(r));
    expect(listed.stdout.trim()).toBe(`${r.head}\trefs/heads/main`);

    const upstreamGit = gitRequests(r);
    expect(upstreamGit.length).toBeGreaterThanOrEqual(3);
    for (const request of upstreamGit) {
      expect(request.protocol).toBe('https:');
      expect(request.host).toBe(SYNTHETIC_HOST);
      expect(request.authorization).toBe(BASIC);
      // Neither the runtime bearer nor a pin goes upstream.
      expect(JSON.stringify(request.headers)).not.toContain(SYNTHETIC_RUNTIME_TOKEN);
      expect(
        Object.keys(request.headers).filter((name) => name.startsWith('x-support-agent')),
      ).toEqual([]);
    }
    // Protocol v2 passes through.
    expect(upstreamGit.some((request) => request.headers['git-protocol'] === 'version=2')).toBe(
      true,
    );
    // The project resolved through the instance's own read, cached across the clone.
    expect(r.upstream.requests.filter((request) => request.url.startsWith('/api/'))).toHaveLength(
      1,
    );

    expect(r.broker.logs).toContain(
      `git broker allowed service=git-upload-pack advertisement instance=${SYNTHETIC_INSTANCE} project=${PROJECT}`,
    );
    expect(r.broker.logs).toContain(
      `git broker allowed service=git-upload-pack rpc instance=${SYNTHETIC_INSTANCE} project=${PROJECT}`,
    );
    expect(
      r.broker.logs.some((line) => /stream end .* outcome=ok request_bytes=\d+/.test(line)),
    ).toBe(true);
    // The checkout's origin is the broker; nothing credential-shaped on disk.
    const config = fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8');
    expect(config).toContain(r.repo);
    for (const secret of [SYNTHETIC_GITLAB_CREDENTIAL, SYNTHETIC_RUNTIME_TOKEN])
      expect(config + r.broker.logs.join('\n')).not.toContain(secret);
  });

  it('pushes the task branch, also a large pack after git probes with a flush packet', async () => {
    const r = await rig({ codingPublish: true });
    const dir = await cloneWithCommit(r);
    const first = await git(
      dir,
      ['push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`],
      pinnedEnv(r, WORKSPACE),
    );
    expect(first.stderr).toBe('');
    expect(first.code).toBe(0);
    const pushed = (await git(dir, ['rev-parse', 'HEAD'], pinnedEnv(r))).stdout.trim();
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBe(pushed);
    expect(r.broker.logs).toContain(
      `git broker allowed service=git-receive-pack rpc instance=${SYNTHETIC_INSTANCE} project=${PROJECT} branch=${BRANCH}`,
    );

    // Over `http.postBuffer` (1 MiB): git sends `0000` first, then the pack.
    fs.writeFileSync(path.join(dir, 'large.bin'), randomBytes(3 * 1024 * 1024));
    await git(dir, ['add', 'large.bin'], pinnedEnv(r));
    await git(
      dir,
      ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '-qm', 'large'],
      pinnedEnv(r),
    );
    const before = pushPosts(r).length;
    const second = await git(
      dir,
      [
        'push',
        '-q',
        `--force-with-lease=refs/heads/${BRANCH}:${pushed}`,
        'origin',
        `HEAD:refs/heads/${BRANCH}`,
      ],
      pinnedEnv(r, WORKSPACE),
    );
    expect(second.stderr).toBe('');
    expect(second.code).toBe(0);
    const large = (await git(dir, ['rev-parse', 'HEAD'], pinnedEnv(r))).stdout.trim();
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBe(large);
    const posts = pushPosts(r).slice(before);
    expect(posts.map((post) => post.bodyBytes)).toEqual([4, expect.any(Number)]);
    expect(posts[1]!.bodyBytes).toBeGreaterThan(3 * 1024 * 1024);
  });

  it('pushes a gzip-encoded request, decoded and checked before it goes upstream', async () => {
    const r = await rig({ codingPublish: true });
    const body = Buffer.concat([
      Buffer.from(pkt(`${ZERO} ${r.head} refs/heads/${BRANCH}\0report-status agent=git/2.0`)),
      Buffer.from('0000'),
      emptyPack(),
    ]);
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
        'content-encoding': 'gzip',
      }),
      gzipSync(body),
    );
    expect(status(answer)).toBe(200);
    expect('body' in answer && answer.body).toContain(`ok refs/heads/${BRANCH}`);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBe(r.head);
    const [post] = pushPosts(r);
    expect(post!.headers['content-encoding']).toBeUndefined();
    expect(post!.bodyBytes).toBe(body.length);

    // A refused command hidden in gzip is still refused.
    const hidden = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
        'content-encoding': 'gzip',
      }),
      gzipSync(
        Buffer.concat([
          Buffer.from(pkt(`${ZERO} ${r.head} refs/heads/main\0report-status`)),
          Buffer.from('0000'),
          emptyPack(),
        ]),
      ),
    );
    expect(status(hidden)).toBe(403);
    expect(pushPosts(r)).toHaveLength(1);
  });

  interface PushCase {
    name: string;
    publish?: boolean;
    workspace?: string | null;
    prepare?(r: Rig, dir: string): Promise<void> | void;
    args: string[];
    reason: RegExp;
  }

  const pushCases: PushCase[] = [
    {
      name: 'publishing is off in the runtime',
      publish: false,
      args: ['origin', `HEAD:refs/heads/${BRANCH}`],
      reason: /status=403 reason=git push refused: CODING_PUBLISH is not on/,
    },
    {
      name: 'the push names no workspace',
      workspace: null,
      args: ['origin', `HEAD:refs/heads/${BRANCH}`],
      reason: /status=403 reason=git push refused: no workspace/,
    },
    {
      name: 'another branch',
      args: ['origin', 'HEAD:refs/heads/main'],
      reason: /reason=push updates a ref other than the task branch/,
    },
    {
      name: 'a branch the task branch is a prefix of',
      args: ['origin', `HEAD:refs/heads/${BRANCH}-other`],
      reason: /reason=push updates a ref other than the task branch/,
    },
    {
      name: 'a branch below the task branch',
      args: ['origin', `HEAD:refs/heads/support-agent/0123456789abcdef0`],
      reason: /reason=push updates a ref other than the task branch/,
    },
    {
      name: 'a delete of the task branch',
      prepare: (r) => bareGit(r.bare, ['update-ref', `refs/heads/${BRANCH}`, r.head]),
      args: ['origin', `:refs/heads/${BRANCH}`],
      reason: /reason=push deletes the task branch/,
    },
    {
      name: 'a tag',
      prepare: async (r, dir) => {
        await git(dir, ['tag', 'v1'], pinnedEnv(r));
      },
      args: ['origin', 'refs/tags/v1'],
      reason: /reason=push updates a ref other than the task branch/,
    },
    {
      name: 'an extra ref next to the task branch',
      args: ['origin', `HEAD:refs/heads/${BRANCH}`, 'HEAD:refs/heads/zz-extra'],
      reason: /reason=push updates (more than one ref|a ref other than the task branch)/,
    },
    {
      name: 'push options',
      prepare: (r) => bareGit(r.bare, ['config', 'receive.advertisePushOptions', 'true']),
      args: ['-o', 'merge_request.create', 'origin', `HEAD:refs/heads/${BRANCH}`],
      reason: /status=403 reason=push capability refused: push-options/,
    },
  ];

  it.each(pushCases)('refuses a push before any upstream write: $name', async (c) => {
    const r = await rig({ codingPublish: c.publish ?? true });
    const dir = await cloneWithCommit(r);
    await c.prepare?.(r, dir);
    const refsBefore = spawnSync('git', ['for-each-ref'], { cwd: r.bare, encoding: 'utf8' }).stdout;
    const workspace = c.workspace === undefined ? WORKSPACE : (c.workspace ?? undefined);
    const push = await git(dir, ['push', ...c.args], pinnedEnv(r, workspace));
    expect(push.code).not.toBe(0);
    expect(pushPosts(r)).toEqual([]);
    expect(spawnSync('git', ['for-each-ref'], { cwd: r.bare, encoding: 'utf8' }).stdout).toBe(
      refsBefore,
    );
    expect(
      r.broker.logs.some((line) => line.startsWith('git broker refused') && c.reason.test(line)),
    ).toBe(true);
    // The client sees the refusal, never a credential.
    expect(push.stderr).not.toContain(SYNTHETIC_GITLAB_CREDENTIAL);
  });

  it('refuses a malformed workspace before any upstream request', async () => {
    const r = await rig({ codingPublish: true });
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: 'not-a-workspace',
        'content-type': 'application/x-git-receive-pack-request',
      }),
      Buffer.from('0000'),
    );
    expect(status(answer)).toBe(400);
    expect(r.upstream.requests).toEqual([]);
  });

  it('serves the receive-pack advertisement as a read, without a workspace or publishing', async () => {
    const r = await rig({ codingPublish: false });
    const listed = await git(os.tmpdir(), ['ls-remote', '--heads', r.repo], {
      ...pinnedEnv(r),
      GIT_TRACE: '0',
    });
    expect(listed.code).toBe(0);
    const answer = await raw(r.broker.url, 'GET', advertisement('git-receive-pack'), pinHeaders());
    expect(status(answer)).toBe(200);
    expect('headers' in answer && answer.headers['content-type']).toBe(
      'application/x-git-receive-pack-advertisement',
    );
  });
});

describe('the Git broker pins and routes', () => {
  interface PinCase {
    name: string;
    method?: string;
    target?: string;
    headers?: Record<string, string | undefined>;
    rig?: Parameters<typeof startBroker>[1];
    status: number;
    /** The fake API was asked (project resolution), but no git request went upstream. */
    lookedUp?: boolean;
  }

  const cases: PinCase[] = [
    { name: 'no bearer', headers: { authorization: undefined }, status: 401 },
    {
      name: 'another bearer',
      headers: { authorization: 'Bearer another-token-0123456789' },
      status: 401,
    },
    {
      name: 'another workspace',
      headers: { [GIT_BROKER_HEADERS.team]: 'T9999999999' },
      status: 403,
    },
    { name: 'no team pin', headers: { [GIT_BROKER_HEADERS.team]: undefined }, status: 403 },
    {
      name: 'a stale credential version',
      headers: { [GIT_BROKER_HEADERS.credentialVersion]: '2' },
      status: 403,
    },
    {
      name: 'a malformed credential version',
      headers: { [GIT_BROKER_HEADERS.credentialVersion]: '3.0' },
      status: 403,
    },
    {
      name: 'another GitLab host',
      headers: { [GIT_BROKER_HEADERS.host]: 'gitlab.other.example.test' },
      status: 403,
    },
    {
      name: 'a host outside GITLAB_HOSTS',
      rig: { admitted: ['gitlab.other.example.test'] },
      status: 403,
    },
    { name: 'an instance not ready', rig: { ready: false }, status: 503 },
    {
      name: 'an unknown instance',
      target: `/git/ti_ffffffffffffffff/${PROJECT}.git/info/refs?service=git-upload-pack`,
      status: 404,
    },
    {
      name: 'a percent-encoded path',
      target: `/git/${SYNTHETIC_INSTANCE}/example-group/%2e%2e/app.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'a traversal segment',
      target: `/git/${SYNTHETIC_INSTANCE}/example-group/../app.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'an empty segment',
      target: `/git/${SYNTHETIC_INSTANCE}/example-group//app.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'a backslash',
      target: `/git/${SYNTHETIC_INSTANCE}/example-group\\app.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'a project at the top level',
      target: `/git/${SYNTHETIC_INSTANCE}/app.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      // Longer than the GitLab operations' bound: refused here, not at the lookup.
      name: 'a project path over 255 characters',
      target: `/git/${SYNTHETIC_INSTANCE}/example-group/${'a'.repeat(242)}.git/info/refs?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'an unsupported service',
      target: `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/info/refs?service=git-upload-archive`,
      status: 403,
    },
    {
      name: 'a dumb HTTP request',
      target: `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/info/refs`,
      status: 403,
    },
    {
      name: 'an extra query parameter',
      target: `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/info/refs?service=git-upload-pack&x=1`,
      status: 403,
    },
    {
      name: 'another repository file',
      target: `/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git/HEAD`,
      status: 404,
    },
    { name: 'a POST to the advertisement', method: 'POST', status: 405 },
    { name: 'a GET of an RPC', target: rpc('git-upload-pack'), status: 405 },
    {
      name: 'a query on an RPC',
      method: 'POST',
      target: `${rpc('git-upload-pack')}?service=git-upload-pack`,
      status: 400,
    },
    {
      name: 'another spelling of the project path',
      target: `/git/${SYNTHETIC_INSTANCE}/Example-Group/App.git/info/refs?service=git-upload-pack`,
      status: 403,
      lookedUp: true,
    },
    {
      name: 'a project the instance cannot see',
      target: `/git/${SYNTHETIC_INSTANCE}/other-group/app.git/info/refs?service=git-upload-pack`,
      status: 404,
      lookedUp: true,
    },
  ];

  it.each(cases)('refuses $name with $status before any upstream git request', async (c) => {
    const r = await rig(c.rig);
    const answer = await raw(
      r.broker.url,
      c.method ?? 'GET',
      c.target ?? advertisement(),
      pinHeaders(c.headers),
    );
    expect(status(answer)).toBe(c.status);
    expect(gitRequests(r)).toEqual([]);
    expect(r.upstream.requests.length > 0).toBe(c.lookedUp === true);
    expect('headers' in answer && answer.headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('builds repository URLs only for project paths the GitLab operations accept', () => {
    const at = (length: number) => `example-group/${'a'.repeat(length - 'example-group/'.length)}`;
    expect(
      gitBrokerRepositoryUrl('http://cli-runtime.example.test:9877', SYNTHETIC_INSTANCE, at(255)),
    ).toBe(`http://cli-runtime.example.test:9877/git/${SYNTHETIC_INSTANCE}/${at(255)}.git`);
    expect(() =>
      gitBrokerRepositoryUrl('http://cli-runtime.example.test:9877', SYNTHETIC_INSTANCE, at(256)),
    ).toThrow('invalid GitLab project path');
  });

  it('caches project resolution per instance, credential version and path', async () => {
    const r = await rig();
    for (let i = 0; i < 3; i += 1)
      expect(status(await raw(r.broker.url, 'GET', advertisement(), pinHeaders()))).toBe(200);
    expect(r.upstream.requests.filter((request) => request.url.startsWith('/api/'))).toHaveLength(
      1,
    );
  });
});

describe('the Git broker and upstream answers', () => {
  it('never follows a redirect and never returns its Location', async () => {
    const r = await rig();
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/')
        ? null
        : new Response('moved', {
            status: 302,
            headers: { location: 'https://elsewhere.example.test/steal' },
          });
    const answer = await raw(r.broker.url, 'GET', advertisement(), pinHeaders());
    expect(status(answer)).toBe(502);
    expect('headers' in answer && answer.headers.location).toBeUndefined();
    expect('body' in answer && answer.body).not.toContain('elsewhere');
    expect(gitRequests(r)).toHaveLength(1);
  });

  it('maps an upstream 401 to 403 without its auth headers, and redacts the body', async () => {
    const r = await rig();
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/')
        ? null
        : new Response(`denied for ${SYNTHETIC_GITLAB_CREDENTIAL} (${BASIC})`, {
            status: 401,
            headers: {
              'www-authenticate': 'Basic realm="GitLab"',
              'set-cookie': 'session=synthetic-session-cookie',
            },
          });
    const answer = await raw(r.broker.url, 'GET', advertisement(), pinHeaders());
    expect(status(answer)).toBe(403);
    if (!('headers' in answer)) throw new Error('no answer');
    expect(answer.headers['www-authenticate']).toBeUndefined();
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.body).toContain('GitLab refused the request (HTTP 401)');
    expect(answer.body).toContain('[redacted]');
    expect(answer.body).not.toContain(SYNTHETIC_GITLAB_CREDENTIAL);
    expect(answer.body).not.toContain(BASIC.slice('Basic '.length));
    expect(r.broker.logs.join('\n')).not.toContain(SYNTHETIC_GITLAB_CREDENTIAL);
  });

  it.each([
    [500, 'text/plain', 502],
    [200, 'text/html', 502],
    [429, 'text/plain', 429],
  ])('answers an upstream %i (%s) with %i', async (upstreamStatus, type, expected) => {
    const r = await rig();
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/')
        ? null
        : new Response('<html>synthetic</html>', {
            status: upstreamStatus,
            headers: { 'content-type': type },
          });
    expect(status(await raw(r.broker.url, 'GET', advertisement(), pinHeaders()))).toBe(expected);
  });
});

describe('the Git broker limits', () => {
  it('ends a stalled upstream at the idle timeout with 504', async () => {
    const r = await rig({ limits: { advertisementMs: 300 } });
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/') ? null : new Promise<Response>(() => {});
    expect(status(await raw(r.broker.url, 'GET', advertisement(), pinHeaders()))).toBe(504);
    expect(r.broker.logs.some((line) => /stream end .* outcome=(idle|deadline)/.test(line))).toBe(
      true,
    );
  });

  it('ends a stalled push command section with 504 and closes the connection', async () => {
    const r = await rig({ codingPublish: true, limits: { receivePackIdleMs: 300 } });
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
      }),
      (req) => req.write(pkt(`${ZERO} ${r.head} refs/heads/${BRANCH}\0report-status`)),
    );
    expect(status(answer)).toBe(504);
    expect('headers' in answer && answer.headers.connection).toBe('close');
    expect(r.upstream.requests).toEqual([]);
  });

  // `git http-backend` answers its headers before it reads the body: the
  // broker can then only cut the stream.
  it('ends a stalled upload-pack request body at the idle timeout', async () => {
    const r = await rig({ limits: { uploadPackIdleMs: 300 } });
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-upload-pack'),
      pinHeaders({ 'content-type': 'application/x-git-upload-pack-request' }),
      (req) => req.write(pkt('command=ls-refs\n')),
    );
    expect([504, 'socket hang up', 'aborted']).toContain(status(answer));
    expect(r.broker.logs.some((line) => /stream end .* outcome=idle/.test(line))).toBe(true);
  });

  it('ends an upload-pack that runs past its deadline', async () => {
    const r = await rig({ limits: { uploadPackMs: 400 } });
    r.upstream.intercept = (request) => {
      if (!request.url.endsWith('/git-upload-pack')) return null;
      let timer: NodeJS.Timeout | undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            timer = setInterval(() => controller.enqueue(new TextEncoder().encode('0004')), 50);
          },
          cancel() {
            clearInterval(timer);
          },
        }),
        { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' } },
      );
    };
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-upload-pack'),
      pinHeaders({ 'content-type': 'application/x-git-upload-pack-request' }),
      Buffer.from('0000'),
    );
    expect('error' in answer).toBe(true);
    expect(r.broker.logs.some((line) => /stream end .* outcome=deadline/.test(line))).toBe(true);
  });

  it('refuses a request beyond its bound with 413', async () => {
    const r = await rig({ limits: { uploadPackRequestBytes: 1000 } });
    r.upstream.intercept = (request) =>
      request.url.endsWith('/git-upload-pack') ? new Promise<Response>(() => {}) : null;
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-upload-pack'),
      pinHeaders({ 'content-type': 'application/x-git-upload-pack-request' }),
      Buffer.alloc(8000, 0x30),
    );
    expect(status(answer)).toBe(413);
  });

  it('refuses a push command section beyond its bound before any upstream request', async () => {
    const r = await rig({ codingPublish: true, limits: { receivePackCommandBytes: 1024 } });
    const shallow = pkt(`shallow ${r.head}\n`).repeat(40);
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
      }),
      Buffer.from(shallow),
    );
    expect(status(answer)).toBe(413);
    expect(r.upstream.requests).toEqual([]);
  });

  it('cuts a response beyond its bound', async () => {
    const r = await rig({ limits: { advertisementBytes: 64 } });
    const answer = await raw(r.broker.url, 'GET', advertisement(), pinHeaders());
    expect('error' in answer || ('body' in answer && answer.body.length <= 64)).toBe(true);
    expect(r.broker.logs.some((line) => /stream end .* outcome=response bound/.test(line))).toBe(
      true,
    );
  });

  it("tells git's push a busy broker refused it before GitLab", async () => {
    const r = await rig({ codingPublish: true, limits: { maxStreams: 1 } });
    const dir = await cloneWithCommit(r);
    let release = () => {};
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/')
        ? null
        : new Promise<Response>((resolve) => {
            release = () => resolve(new Response('', { status: 404 }));
          });
    const held = raw(r.broker.url, 'GET', advertisement(), pinHeaders());
    await expect.poll(() => r.broker.broker.streams).toBe(1);
    const push = await git(
      dir,
      ['push', r.repo, `HEAD:refs/heads/${BRANCH}`],
      pinnedEnv(r, WORKSPACE),
    );
    release();
    await held;
    expect(push.code).not.toBe(0);
    // Git stopped at the advertisement and shows the broker's marked body.
    const lines = push.stderr.split('\n');
    expect(lines).toContain(`remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy`);
    expect(lines).toContain(
      `fatal: unable to access '${r.repo}/': The requested URL returned error: 503`,
    );
    expect(push.stderr).not.toMatch(/RPC failed/);
    expect(classifyGitFailure(push.stderr)).toMatchObject({ notSent: true, uncertain: false });
    expect(pushPosts(r)).toEqual([]);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBeNull();
  });
});

describe("a failed push's receive-pack request is never taken as not sent", () => {
  /**
   * The agent's mesh in front of the broker: it forwards the push, the
   * broker updates the branch upstream, and the mesh answers 503 in place
   * of the lost answer (the runtime went away before its response headers).
   */
  async function meshLosingThePushAnswer(r: Rig): Promise<string> {
    const target = new URL(r.broker.url);
    const server = http.createServer((req, res) => {
      const forwarded = http.request(
        {
          host: target.hostname,
          port: target.port,
          method: req.method,
          path: req.url,
          headers: req.headers,
          agent: false,
        },
        (answer) => {
          if (req.method === 'POST' && (req.url ?? '').endsWith('/git-receive-pack')) {
            answer.resume();
            answer.on('end', () => {
              const body =
                'upstream connect error or disconnect/reset before headers. reset reason: connection termination';
              res.writeHead(503, {
                'content-type': 'text/plain',
                'content-length': Buffer.byteLength(body),
              });
              res.end(body);
            });
            return;
          }
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      forwarded.on('error', () => res.destroy());
      req.pipe(forwarded);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as { port: number };
    return `http://127.0.0.1:${port}`;
  }

  it('keeps a 503 on the receive-pack request uncertain: the push may have landed', async () => {
    const r = await rig({ codingPublish: true });
    const dir = await cloneWithCommit(r);
    const mesh = await meshLosingThePushAnswer(r);
    const env = trustedGitEnv({
      broker: {
        url: mesh,
        token: SYNTHETIC_RUNTIME_TOKEN,
        instanceId: SYNTHETIC_INSTANCE,
        teamId: SYNTHETIC_TEAM,
        credentialVersion: 3,
      },
      host: SYNTHETIC_HOST,
      workspaceId: WORKSPACE,
    });
    const push = await git(
      dir,
      ['push', `${mesh}/git/${SYNTHETIC_INSTANCE}/${PROJECT}.git`, `HEAD:refs/heads/${BRANCH}`],
      env,
    );
    const pushed = (await git(dir, ['rev-parse', 'HEAD'], pinnedEnv(r))).stdout.trim();
    expect(push.code).not.toBe(0);
    expect(push.stderr).toMatch(/RPC failed; HTTP 503/);
    // The branch moved although git saw a 503.
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBe(pushed);
    expect(classifyGitFailure(push.stderr)).toMatchObject({ notSent: false, terminal: false });
  });

  it('keeps a lost push uncertain after a GitLab message about HTTP 503 or the broker marker', async () => {
    const r = await rig({ codingPublish: true, limits: { receivePackIdleMs: 300 } });
    const dir = await cloneWithCommit(r);
    const band = (text: string) => pkt(`\u0002${text}\n`);
    r.upstream.intercept = (request) =>
      request.method === 'POST' && request.url.endsWith('/git-receive-pack')
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  Buffer.from(
                    band('webhook delivery failed: HTTP 503') +
                      band(`${GIT_BROKER_NOT_SENT_MARKER}: git broker busy`) +
                      band("fatal: unable to access 'x': The requested URL returned error: 503"),
                  ),
                );
                // Then GitLab's answer stalls and the broker cuts the lost exchange.
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/x-git-receive-pack-result' },
            },
          )
        : null;
    const push = await git(
      dir,
      ['push', r.repo, `HEAD:refs/heads/${BRANCH}`],
      pinnedEnv(r, WORKSPACE),
    );
    expect(push.code).not.toBe(0);
    expect(push.stderr).toMatch(/^remote: webhook delivery failed: HTTP 503/m);
    expect(push.stderr).toMatch(new RegExp(`^remote: ${GIT_BROKER_NOT_SENT_MARKER}: `, 'm'));
    expect(pushPosts(r)).toHaveLength(1);
    expect(classifyGitFailure(push.stderr)).toMatchObject({ notSent: false, terminal: false });
  });

  it('runs at most maxStreams git requests at once; other routes stay responsive', async () => {
    const releases: Array<() => void> = [];
    const r = await rig({
      limits: { maxStreams: 2 },
      other: (_req, res) => {
        res.writeHead(200);
        res.end('ok');
      },
    });
    r.upstream.intercept = (request) =>
      request.url.startsWith('/api/')
        ? null
        : new Promise<Response>((resolve) =>
            releases.push(() =>
              resolve(
                new Response('0000', {
                  status: 200,
                  headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
                }),
              ),
            ),
          );
    const held = [
      raw(r.broker.url, 'GET', advertisement(), pinHeaders()),
      raw(r.broker.url, 'GET', advertisement(), pinHeaders()),
    ];
    await expect.poll(() => releases.length).toBe(2);
    expect(r.broker.broker.streams).toBe(2);
    const busy = await raw(r.broker.url, 'GET', advertisement(), pinHeaders());
    expect(status(busy)).toBe(503);
    expect('headers' in busy && busy.headers['retry-after']).toBe('5');
    expect(status(await raw(r.broker.url, 'GET', '/healthz', {}))).toBe(200);
    for (const release of releases) release();
    expect((await Promise.all(held)).map(status)).toEqual([200, 200]);
    await expect.poll(() => r.broker.broker.streams).toBe(0);
    r.upstream.intercept = undefined;
    expect(status(await raw(r.broker.url, 'GET', advertisement(), pinHeaders()))).toBe(200);
  });
});

describe('the Git broker and changes while a request is outstanding', () => {
  /** A push request whose command section arrives in two parts, `between` running in the gap. */
  async function splitPush(r: Rig, between: () => Promise<void> | void): Promise<RawAnswer> {
    const section = pkt(`${ZERO} ${r.head} refs/heads/${BRANCH}\0report-status`);
    return raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
      }),
      (req) => {
        req.write(section.slice(0, 20));
        void (async () => {
          while (r.broker.broker.streams === 0) await new Promise((done) => setTimeout(done, 5));
          // The broker holds the first part and waits for the rest of the section.
          await new Promise((done) => setTimeout(done, 50));
          await between();
          req.end(Buffer.concat([Buffer.from(`${section.slice(20)}0000`), emptyPack()]));
        })();
      },
    );
  }

  it('refuses a push whose credential rotated while its command section was read', async () => {
    const r = await rig({ codingPublish: true });
    const answer = await splitPush(r, () => r.broker.rotate(ROTATED_CREDENTIAL, 4));
    expect(status(answer)).toBe(403);
    expect('body' in answer && answer.body).toContain('GitLab credential binding changed');
    expect(r.upstream.requests).toEqual([]);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBeNull();
  });

  it('refuses a push whose instance was removed while its command section was read', async () => {
    const r = await rig({ codingPublish: true });
    const answer = await splitPush(r, () => r.broker.remove());
    expect(status(answer)).toBe(404);
    expect(r.upstream.requests).toEqual([]);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBeNull();
  });

  it('refuses a push whose credential rotated during the project lookup', async () => {
    const r = await rig({ codingPublish: true });
    r.upstream.intercept = (request) => {
      if (request.url.startsWith('/api/')) r.broker.rotate(ROTATED_CREDENTIAL, 4);
      return null;
    };
    const answer = await raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
      }),
      Buffer.concat([
        Buffer.from(`${pkt(`${ZERO} ${r.head} refs/heads/${BRANCH}\0report-status`)}0000`),
        emptyPack(),
      ]),
    );
    expect(status(answer)).toBe(403);
    expect(pushPosts(r)).toEqual([]);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBeNull();
  });

  it.each([
    ['rotated', (r: Rig) => r.broker.rotate(ROTATED_CREDENTIAL, 4)],
    ['removed', (r: Rig) => r.broker.remove()],
  ])(
    'redacts the credential it used from an upstream error after the instance was %s',
    async (_name, change) => {
      const r = await rig();
      r.upstream.intercept = async (request) => {
        if (request.url.startsWith('/api/')) return null;
        await change(r);
        return new Response(`denied for ${SYNTHETIC_GITLAB_CREDENTIAL} (${BASIC})`, {
          status: 401,
        });
      };
      const answer = await raw(r.broker.url, 'GET', advertisement(), pinHeaders());
      expect(status(answer)).toBe(403);
      if (!('body' in answer)) throw new Error('no answer');
      expect(answer.body).toContain('[redacted]');
      expect(answer.body).not.toContain(SYNTHETIC_GITLAB_CREDENTIAL);
      expect(answer.body).not.toContain(BASIC.slice('Basic '.length));
      const logs = r.broker.logs.join('\n');
      expect(logs).not.toContain(SYNTHETIC_GITLAB_CREDENTIAL);
      expect(logs).not.toContain(BASIC.slice('Basic '.length));
    },
  );
});

describe('the Git broker and a client that reads slowly', () => {
  /** An upload-pack result of `total` bytes, produced as it is read. */
  function largeResult(total: number): Response {
    const chunk = new Uint8Array(64 * 1024).fill(0x30);
    let sent = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (sent >= total) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
          sent += chunk.byteLength;
        },
      }),
      { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' } },
    );
  }

  function uploadPack(
    r: Rig,
    onResponse: (res: http.IncomingMessage, req: http.ClientRequest) => void,
  ): http.ClientRequest {
    const url = new URL(r.broker.url);
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        method: 'POST',
        path: rpc('git-upload-pack'),
        headers: pinHeaders({ 'content-type': 'application/x-git-upload-pack-request' }),
        agent: false,
      },
      (res) => onResponse(res, req),
    );
    req.on('error', () => {});
    req.end('0000');
    return req;
  }

  it('cuts a client that stops reading at the idle timeout and frees its stream slot', async () => {
    const responses: ServerResponse[] = [];
    const r = await rig({
      limits: { uploadPackIdleMs: 300 },
      observe: (res) => responses.push(res),
    });
    r.upstream.intercept = (request) =>
      request.url.endsWith('/git-upload-pack') ? largeResult(64 * MiB) : null;
    let received = 0;
    // Reads the first chunk, then stops reading without closing the connection.
    const req = uploadPack(r, (res) => {
      res.once('data', (chunk: Buffer) => {
        received += chunk.length;
        res.pause();
      });
      res.on('error', () => {});
    });
    cleanups.push(() => void req.destroy());
    await expect
      .poll(() => r.broker.logs.some((line) => /stream end .* outcome=idle/.test(line)), {
        timeout: 10_000,
      })
      .toBe(true);
    await expect.poll(() => r.broker.broker.streams).toBe(0);
    // The broker cut the connection; the paused client cannot see it until it reads.
    expect(responses).toHaveLength(1);
    expect(responses[0]!.destroyed).toBe(true);
    expect(responses[0]!.writableFinished).toBe(false);
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(64 * MiB);
  });

  it('cuts a client that stops reading after the last chunk at the idle timeout', async () => {
    const responses: ServerResponse[] = [];
    // The payload bytes the broker handed to its response.
    let written = 0;
    const r = await rig({
      limits: { uploadPackIdleMs: 300 },
      observe: (res) => {
        responses.push(res);
        const write = res.write.bind(res) as (chunk: Uint8Array) => boolean;
        res.write = ((chunk: Uint8Array) => {
          written += chunk.byteLength;
          return write(chunk);
        }) as typeof res.write;
      },
    });
    // One small chunk at a time, each once the broker wrote the one before,
    // until its socket holds unsent bytes: every write still succeeded, and
    // the result ends there, so the broker ends its response with that tail
    // unflushed.
    const chunk = new Uint8Array(4 * 1024).fill(0x30);
    let produced = 0;
    r.upstream.intercept = (request) =>
      request.url.endsWith('/git-upload-pack')
        ? new Response(
            new ReadableStream({
              async pull(controller) {
                while (written < produced) await new Promise((done) => setTimeout(done, 1));
                if ((responses[0]?.writableLength ?? 0) > 0 || produced >= 256 * MiB) {
                  controller.close();
                  return;
                }
                controller.enqueue(chunk);
                produced += chunk.byteLength;
              },
            }),
            { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' } },
          )
        : null;
    // Takes the response headers, then never reads.
    const req = uploadPack(r, (res) => {
      res.pause();
      res.on('error', () => {});
    });
    cleanups.push(() => void req.destroy());
    await expect.poll(() => responses[0]?.writableEnded, { timeout: 20_000 }).toBe(true);
    expect(produced).toBeLessThan(256 * MiB);
    expect(responses[0]!.writableFinished).toBe(false);
    await expect
      .poll(() => r.broker.logs.some((line) => /stream end .* outcome=idle/.test(line)), {
        timeout: 5_000,
      })
      .toBe(true);
    await expect.poll(() => r.broker.broker.streams).toBe(0);
    expect(responses[0]!.destroyed).toBe(true);
    expect(responses[0]!.writableFinished).toBe(false);
  }, 30_000);

  it('waits out backpressure without piling up listeners', async () => {
    const responses: ServerResponse[] = [];
    const r = await rig({ observe: (res) => responses.push(res) });
    const total = 48 * MiB;
    r.upstream.intercept = (request) =>
      request.url.endsWith('/git-upload-pack') ? largeResult(total) : null;
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on('warning', onWarning);
    cleanups.push(() => void process.off('warning', onWarning));
    let peak = 0;
    const sample = setInterval(() => {
      for (const res of responses)
        peak = Math.max(peak, res.listenerCount('close'), res.listenerCount('error'));
    }, 1);
    cleanups.push(() => clearInterval(sample));
    // Reads every chunk after a pause: the broker meets backpressure many times.
    const received = await new Promise<number>((resolve, reject) => {
      let bytes = 0;
      uploadPack(r, (res) => {
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          res.pause();
          setTimeout(() => res.resume(), 1);
        });
        res.on('end', () => resolve(bytes));
        res.on('error', reject);
      });
    });
    clearInterval(sample);
    expect(received).toBe(total);
    expect(peak).toBeLessThanOrEqual(4);
    expect(warnings).not.toContain('MaxListenersExceededWarning');
    await expect.poll(() => r.broker.broker.streams).toBe(0);
  }, 30_000);
});

describe('the Git broker command section bounds', () => {
  /** A command section of exactly `size` bytes with its flush, then an empty pack. */
  function sectionOf(r: Rig, size: number): Buffer {
    const base = `${ZERO} ${r.head} refs/heads/${BRANCH}\0report-status agent=git/`;
    const padding = size - (Buffer.byteLength(base) + 8);
    const section = `${pkt(`${base}${'x'.repeat(padding)}`)}0000`;
    expect(Buffer.byteLength(section)).toBe(size);
    return Buffer.concat([Buffer.from(section), emptyPack()]);
  }

  const push = (r: Rig, body: Buffer) =>
    raw(
      r.broker.url,
      'POST',
      rpc('git-receive-pack'),
      pinHeaders({
        [GIT_BROKER_HEADERS.workspace]: WORKSPACE,
        'content-type': 'application/x-git-receive-pack-request',
      }),
      body,
    );

  it('accepts a command section that ends exactly at its bound', async () => {
    const r = await rig({ codingPublish: true, limits: { receivePackCommandBytes: 256 } });
    expect(status(await push(r, sectionOf(r, 256)))).toBe(200);
    expect(pushPosts(r)).toHaveLength(1);
    expect(bareRef(r.bare, `refs/heads/${BRANCH}`)).toBe(r.head);
  });

  it.each([257, 260])(
    'refuses a command section of %i bytes over a 256-byte bound',
    async (size) => {
      const r = await rig({ codingPublish: true, limits: { receivePackCommandBytes: 256 } });
      const answer = await push(r, sectionOf(r, size));
      expect(status(answer)).toBe(413);
      expect(r.upstream.requests).toEqual([]);
    },
  );

  it('refuses shallow lines without a command, before any upstream request', async () => {
    const r = await rig({ codingPublish: true });
    const answer = await push(r, Buffer.from(`${pkt(`shallow ${r.head}\n`)}0000`));
    expect(status(answer)).toBe(403);
    expect('body' in answer && answer.body).toContain('push data without a ref update');
    expect(r.upstream.requests).toEqual([]);
  });
});

describe('checkReceivePackCommands', () => {
  const head = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const section = (...lines: string[]) => Buffer.from(`${lines.map(pkt).join('')}0000`);
  const check = (buffer: Buffer) => {
    try {
      return checkReceivePackCommands(buffer, BRANCH);
    } catch (error) {
      return { refused: (error as Error).message };
    }
  };

  it('accepts one update of the task branch, after shallow lines', () => {
    const ok = section(
      `shallow ${head}`,
      `${head} ${next} refs/heads/${BRANCH}\0report-status-v2 side-band-64k quiet object-format=sha1 agent=git/2.47.0`,
    );
    expect(check(ok)).toEqual({ consumed: ok.length, commands: 1 });
    const created = section(`${ZERO} ${next} refs/heads/${BRANCH}\n`);
    expect(check(Buffer.concat([created, Buffer.from('PACK')]))).toEqual({
      consumed: created.length,
      commands: 1,
    });
  });

  it('reads a probe (flush only) and waits for an incomplete section', () => {
    expect(check(Buffer.from('0000'))).toEqual({ consumed: 4, commands: 0 });
    expect(check(Buffer.from('00'))).toEqual({ incomplete: true });
    expect(check(Buffer.from(pkt(`${head} ${next} refs/heads/${BRANCH}`)))).toEqual({
      incomplete: true,
    });
  });

  it.each([
    ['a delete', `${head} ${ZERO} refs/heads/${BRANCH}`, /deletes/],
    ['a tag', `${ZERO} ${next} refs/tags/v1`, /other than the task branch/],
    ['a prefix', `${head} ${next} refs/heads/${BRANCH}x`, /other than the task branch/],
    ['a sub-branch', `${head} ${next} refs/heads/${BRANCH}/x`, /other than the task branch/],
    ['an unqualified ref', `${head} ${next} ${BRANCH}`, /other than the task branch/],
    ['an unknown command', `push ${head} refs/heads/${BRANCH}`, /unknown push command/],
    ['short object IDs', `abc def refs/heads/${BRANCH}`, /unknown push command/],
    [
      'push options',
      `${head} ${next} refs/heads/${BRANCH}\0report-status push-options`,
      /push-options/,
    ],
    ['a push certificate', `${head} ${next} refs/heads/${BRANCH}\0push-cert=1-abc`, /push-cert/],
    ['a malformed shallow line', `shallow nothing`, /malformed shallow/],
  ])('refuses %s', (_name, line, reason) => {
    expect(check(section(line))).toEqual({ refused: expect.stringMatching(reason) });
  });

  it('refuses extra refs, late capabilities and special packets', () => {
    expect(
      check(
        section(`${head} ${next} refs/heads/${BRANCH}`, `${head} ${next} refs/heads/${BRANCH}`),
      ),
    ).toEqual({ refused: 'push updates more than one ref' });
    expect(
      check(
        section(`${head} ${next} refs/heads/${BRANCH}`, `${head} ${next} refs/heads/other\0quiet`),
      ),
    ).toEqual({ refused: 'capabilities after the first command' });
    expect(check(Buffer.from('0001'))).toEqual({
      refused: 'unexpected special packet in the command section',
    });
    expect(check(Buffer.from('zzzz'))).toEqual({ refused: 'malformed pkt-line' });
  });
});
