/**
 * Clone and lookup of several GitLab checkouts per thread, restored from
 * 79f4c4a's checkouts tests (the clone half; commands and verification are
 * in `verification.test.ts`). Real Git remotes (file:// on a loopback host)
 * and a fake typed GitLab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CheckoutError,
  CheckoutManager,
  readCheckouts,
  resolveCheckout,
} from '../../../src/domain/publication/checkouts.js';
import {
  cloneApprovedProject,
  lsRemoteHead,
  PublisherError,
  trustedGitEnv,
} from '../../../src/domain/publication/publisher.js';
import { identityFromProject } from '../../../src/domain/publication/gitlab-policy.js';
import {
  workspacePaths,
  type WorkspacePaths,
} from '../../../src/domain/sandbox/workspace-paths.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { fakeGitlab, makeRemote } from './gitlab-fixtures.js';
import { git } from '../../git-fixture.js';
import { SYNTHETIC_GIT_BROKER } from '../../git-broker-fixture.js';
import {
  SYNTHETIC_GITLAB_CREDENTIAL,
  SYNTHETIC_HOST,
  SYNTHETIC_INSTANCE,
  SYNTHETIC_RUNTIME_TOKEN,
  SYNTHETIC_TEAM,
  seedProject,
  startBroker,
  startSmartHttpUpstream,
} from '../../integrations/helpers/git-smart-http.js';

// The real lookup, counted: a clone of the default branch needs none.
vi.mock('../../../src/domain/publication/publisher.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/domain/publication/publisher.js')>();
  return { ...actual, lsRemoteHead: vi.fn(actual.lsRemoteHead) };
});

const WORKSPACE_ID = '0123456789abcdef';
const TASK_BRANCH = 'support-agent/0123456789abcdef';
/** The pinned identity of a test's local remote (`ls-remote` on it, no broker). */
const urlIdentity = (url: string) =>
  identityFromProject(
    '127.0.0.1',
    { id: 1, path_with_namespace: 'example-group/test' },
    'main',
    () => url,
  );

describe('multi-repository checkouts', () => {
  let root: string;
  let paths: WorkspacePaths;
  let remotes: Record<string, string>;
  let fake: ReturnType<typeof fakeGitlab>;
  const transportUrl = (canonicalPath: string): string =>
    `file://${remotes[canonicalPath] ?? '/nonexistent'}`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkouts-'));
    remotes = {
      'example-group/test': makeRemote(root, 'test', { hello: 'amber-falcon-3102\n' }),
      'example-group/test2': makeRemote(root, 'test2', { hello: 'cobalt-heron-4417\n' }),
    };
    paths = workspacePaths(path.join(root, 'store'), WORKSPACE_ID);
    fs.mkdirSync(paths.checkouts, { recursive: true });
    fake = fakeGitlab([
      { id: 100001, path: 'example-group/test' },
      { id: 100002, path: 'example-group/test2' },
    ]);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const manager = () =>
    new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
    });

  it('clones several projects by path or ID into separate checkouts on the task branch', async () => {
    const checkouts = manager();
    const first = await checkouts.clone('example-group/test');
    expect(first.output).toContain(
      'cloned example-group/test (project 100001) into example-group__test/',
    );
    const second = await checkouts.clone(100002);
    expect(second.ok).toBe(true);
    const records = readCheckouts(paths);
    expect(records.map((record) => [record.project, record.slug, record.baseBranch])).toEqual([
      ['example-group/test', 'example-group__test', 'main'],
      ['example-group/test2', 'example-group__test2', 'main'],
    ]);
    for (const record of records) {
      const dir = path.join(paths.checkouts, record.slug);
      expect(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(TASK_BRANCH);
      expect(record.baseCommit).toBe(git(dir, ['rev-parse', 'HEAD']));
    }
    expect(fs.readFileSync(path.join(paths.checkouts, 'example-group__test2/hello'), 'utf8')).toBe(
      'cobalt-heron-4417\n',
    );
    // Re-cloning without a ref or with the checkout's base is a no-op reporting the checkout.
    expect((await checkouts.clone('example-group/test')).output).toMatch(/^already cloned/);
    const again = await checkouts.clone('example-group/test', 'main');
    expect(again.output).toMatch(/^already cloned/);
    // Another ref is refused: one checkout per project. (Sandbox mode names the thread's base.)
    await expect(checkouts.clone('example-group/test', 'support-agent/x')).rejects.toThrow(
      new CheckoutError(
        'example-group/test is already cloned in this run from main; one checkout per project, so it was not cloned from support-agent/x. Omit ref or use main.',
      ),
    );
    expect(readCheckouts(paths)).toHaveLength(2);
    expect(readCheckouts(paths)[0]!.baseBranch).toBe('main');
    // Unknown or unreadable projects are explicit.
    await expect(checkouts.clone('group/missing')).rejects.toThrow(/not readable: \[not_found\]/);
    await expect(checkouts.clone('other-group/test2')).rejects.toThrow(
      'GitLab project other-group/test2 is not readable: [not_found] GitLab project was not found (or is not visible to this token). Projects named "test2" this token can reach: example-group/test2. Use the full path, starting at the top-level group.',
    );
    await expect(checkouts.clone('https://evil/x/y')).rejects.toThrow(/project/);
    // Addressing: path, ID, slug; ambiguity when omitted.
    expect(resolveCheckout(records, 100002).slug).toBe('example-group__test2');
    expect(resolveCheckout(records, 'EXAMPLE-GROUP/TEST').slug).toBe('example-group__test');
    expect(() => resolveCheckout(records, undefined)).toThrow(/several repositories are cloned/);
    expect(() => resolveCheckout([], undefined)).toThrow(/clone_repository first/);
    expect(() => resolveCheckout(records, 'group/other')).toThrow(/not cloned/);
    expect(resolveCheckout([records[0]!], undefined).slug).toBe('example-group__test');
  });

  it('reads no records as none, and records it cannot read as an error, never as none', async () => {
    expect(readCheckouts(paths)).toEqual([]);
    await manager().clone('example-group/test');
    const file = path.join(paths.root, 'checkouts.json');
    const valid = fs.readFileSync(file, 'utf8');
    for (const [content, why] of [
      ['{"version":1,"checkouts":[', 'not JSON'],
      ['{"version":999,"checkouts":[]}', 'an unknown format'],
      ['{"version":1,"checkouts":[{"project":"example-group/test"}]}', 'an incomplete record'],
    ]) {
      fs.writeFileSync(file, content!);
      expect(() => readCheckouts(paths), why).toThrow(
        new RegExp(`checkout records can't be read \\(${why}\\)`),
      );
      // Nothing that reads the records goes on without them.
      await expect(manager().clone('example-group/test2'), why).rejects.toThrow(/can't be read/);
    }
    fs.writeFileSync(file, valid);
    expect(readCheckouts(paths)).toHaveLength(1);
  });

  it('in sandbox mode, refuses a ref that is not a branch before cloning; explore reads a tag', async () => {
    const remote = remotes['example-group/test']!;
    git(remote, ['tag', 'v1', 'main']);
    git(remote, ['branch', 'develop', 'main']);
    const sandbox = new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
      requireBranchRef: true,
    });
    await expect(sandbox.clone('example-group/test', 'v1')).rejects.toThrow(
      new CheckoutError(
        'v1 is not a branch of example-group/test (a tag or commit?). A merge request needs a branch. Omit ref for the default branch main, or name a branch.',
      ),
    );
    expect(fs.existsSync(path.join(paths.checkouts, 'example-group__test'))).toBe(false);
    expect(fs.existsSync(path.join(paths.tmp, 'clone-100001'))).toBe(false);
    expect(readCheckouts(paths)).toEqual([]);
    // A branch is cloned as before.
    await sandbox.clone('example-group/test', 'develop');
    expect(readCheckouts(paths)).toMatchObject([{ baseBranch: 'develop', defaultBranch: 'main' }]);
    // Explore (no flag) reads the tag.
    const explore = workspacePaths(path.join(root, 'explore'), WORKSPACE_ID);
    fs.mkdirSync(explore.checkouts, { recursive: true });
    const reader = new CheckoutManager({
      paths: explore,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
    });
    expect((await reader.clone('example-group/test', 'v1')).output).toContain('from v1 at');
  });

  it('in sandbox mode, takes only the exact branch: a branch ending in refs/heads/<tag> does not make the tag one', async () => {
    const remote = remotes['example-group/test']!;
    git(remote, ['tag', 'v1', 'main']);
    git(remote, ['branch', 'foo/refs/heads/v1', 'main']);
    // `git ls-remote <url> refs/heads/v1` lists refs/heads/foo/refs/heads/v1 too.
    const url = transportUrl('example-group/test');
    expect(git(root, ['ls-remote', url, 'refs/heads/v1'])).toContain(
      'refs/heads/foo/refs/heads/v1',
    );
    expect(await lsRemoteHead(urlIdentity(url), 'v1', SYNTHETIC_GIT_BROKER)).toBeNull();
    expect(await lsRemoteHead(urlIdentity(url), 'foo/refs/heads/v1', SYNTHETIC_GIT_BROKER)).toBe(
      git(remote, ['rev-parse', 'main']),
    );
    const sandbox = new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
      requireBranchRef: true,
    });
    await expect(sandbox.clone('example-group/test', 'v1')).rejects.toThrow(
      new CheckoutError(
        'v1 is not a branch of example-group/test (a tag or commit?). A merge request needs a branch. Omit ref for the default branch main, or name a branch.',
      ),
    );
    expect(readCheckouts(paths)).toEqual([]);
  });

  it('in sandbox mode, clones the default branch named as ref without a branch lookup', async () => {
    const sandbox = new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
      requireBranchRef: true,
    });
    vi.mocked(lsRemoteHead).mockClear();
    expect((await sandbox.clone('example-group/test', 'main')).output).toContain('from main at');
    expect(lsRemoteHead).not.toHaveBeenCalled();
    expect(readCheckouts(paths)).toMatchObject([{ baseBranch: 'main', defaultBranch: 'main' }]);
    // Another branch is looked up.
    git(remotes['example-group/test2']!, ['branch', 'develop', 'main']);
    await sandbox.clone('example-group/test2', 'develop');
    expect(lsRemoteHead).toHaveBeenCalledTimes(1);
  });

  it('in sandbox mode, passes a failed branch lookup on as the transport error', async () => {
    fake = fakeGitlab([{ id: 100009, path: 'example-group/gone' }]);
    const sandbox = new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
      requireBranchRef: true,
    });
    const failure = await sandbox
      .clone('example-group/gone', 'develop')
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublisherError);
    expect((failure as Error).message).toMatch(/^Git operation failed/);
    expect(readCheckouts(paths)).toEqual([]);
  });

  it('refuses a missing ref and cleans interrupted clones', async () => {
    const checkouts = manager();
    await expect(checkouts.clone('example-group/test', 'no-such-branch')).rejects.toThrow(
      /clone of example-group\/test \(no-such-branch\) failed/,
    );
    expect(fs.existsSync(path.join(paths.checkouts, 'example-group__test'))).toBe(false);
    expect(readCheckouts(paths)).toEqual([]);
  });

  it('records an unknown default branch as unknown, never as the cloned branch', async () => {
    const checkouts = new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: async (validated) => {
        const result = await fake.gitlab(validated);
        return validated.kind === 'get_project'
          ? { ...result, data: { ...(result.data as object), default_branch: null } }
          : result;
      },
      log: createStageLogger('checkouts-test'),
      transportUrl,
    });
    const cloned = await checkouts.clone('example-group/test', 'main');
    expect(cloned.output).toContain('from main at');
    expect(cloned.output).toContain('(default branch unknown)');
    expect(readCheckouts(paths)[0]).toMatchObject({ baseBranch: 'main', defaultBranch: '' });
  });

  it('clones and rehydrates a project whose path and default branch look like secrets', async () => {
    // Valid names that start like a GitLab runner token and a Slack app token:
    // identity fields of the runtime's project answer, read exactly.
    const project = ['example-group/glrt', 'deploy-tools'].join('-');
    const branch = ['release/xapp', 'integration-v2'].join('-');
    const remote = makeRemote(root, 'secret-looking', { hello: 'teal-otter-5520\n' });
    git(remote, ['branch', branch, 'main']);
    remotes[project] = remote;
    fake = fakeGitlab([{ id: 100003, path: project, defaultBranch: branch }]);
    const checkouts = manager();
    const cloned = await checkouts.clone(project);
    expect(cloned.output).toContain(`cloned ${project} (project 100003)`);
    expect(readCheckouts(paths)).toEqual([
      expect.objectContaining({
        project,
        projectId: 100003,
        baseBranch: branch,
        defaultBranch: branch,
      }),
    ]);
    // A mention run's checkout of the task branch at its merge request's head.
    git(remote, ['branch', TASK_BRANCH, branch]);
    const head = git(remote, ['rev-parse', TASK_BRANCH]);
    const record = await checkouts.rehydrate({ projectId: 100003, targetBranch: branch, head });
    expect(record).toMatchObject({
      project,
      slug: 'example-group__glrt-deploy-tools',
      baseBranch: branch,
    });
    const dir = path.join(paths.checkouts, record.slug);
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('clones through the Git broker: no credential in URLs, argv, the checkout or its records', async () => {
    const upstream = await startSmartHttpUpstream();
    const broker = await startBroker(upstream);
    try {
      const head = seedProject(upstream.root, 'example-group/test', {
        hello: 'amber-falcon-3102\n',
      });
      upstream.projects.set('example-group/test', 100001);
      const checkouts = new CheckoutManager({
        paths,
        workspaceId: WORKSPACE_ID,
        gitlabHost: SYNTHETIC_HOST,
        gitBroker: {
          url: broker.url,
          token: SYNTHETIC_RUNTIME_TOKEN,
          instanceId: SYNTHETIC_INSTANCE,
          teamId: SYNTHETIC_TEAM,
          credentialVersion: 3,
        },
        gitlab: fake.gitlab,
        log: createStageLogger('checkouts-test'),
      });
      await checkouts.clone('example-group/test');
      const dir = path.join(paths.checkouts, 'example-group__test');
      expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
      expect(git(dir, ['remote', 'get-url', 'origin'])).toBe(
        `${broker.url}/git/${SYNTHETIC_INSTANCE}/example-group/test.git`,
      );
      const basic = Buffer.from(`oauth2:${SYNTHETIC_GITLAB_CREDENTIAL}`).toString('base64');
      const stack = [paths.root];
      while (stack.length > 0) {
        const current = stack.pop()!;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const file = path.join(current, entry.name);
          if (entry.isDirectory()) stack.push(file);
          else if (entry.isFile()) {
            const content = fs.readFileSync(file).toString('latin1');
            for (const secret of [SYNTHETIC_GITLAB_CREDENTIAL, basic, SYNTHETIC_RUNTIME_TOKEN])
              expect(content.includes(secret), file).toBe(false);
          }
        }
      }
      // The broker added the credential upstream; the runtime bearer stayed with it.
      const gitRequests = upstream.requests.filter((r) => !r.url.startsWith('/api/'));
      expect(gitRequests.length).toBeGreaterThan(1);
      for (const request of gitRequests) {
        expect(request.authorization).toBe(`Basic ${basic}`);
        expect(request.protocol).toBe('https:');
        expect(request.host).toBe(SYNTHETIC_HOST);
        expect(JSON.stringify(request.headers)).not.toContain(SYNTHETIC_RUNTIME_TOKEN);
        expect(request.headers).not.toHaveProperty('x-support-agent-team');
      }
    } finally {
      await broker.close();
      await upstream.close();
    }
  });
});

it('runs git packing on one thread', () => {
  const env = trustedGitEnv(null);
  const keys = Object.entries(env).filter(([key]) => key.startsWith('GIT_CONFIG_KEY_'));
  const index = keys
    .find(([, value]) => value === 'pack.threads')?.[0]
    .slice('GIT_CONFIG_KEY_'.length);
  expect(index).toBeDefined();
  expect(env[`GIT_CONFIG_VALUE_${index}`]).toBe('1');
});

it('refuses a transport that does not match the pinned project', async () => {
  const identity = identityFromProject(
    'gitlab.example.com',
    { id: 1, path_with_namespace: 'group/app' },
    'main',
    () => 'https://gitlab.example.com/other/app.git',
  );
  await expect(
    cloneApprovedProject({
      identity,
      broker: SYNTHETIC_GIT_BROKER,
      checkoutDir: path.join(os.tmpdir(), 'checkouts-refused'),
      taskBranch: TASK_BRANCH,
    }),
  ).rejects.toThrow('transport does not match the pinned project');
});
