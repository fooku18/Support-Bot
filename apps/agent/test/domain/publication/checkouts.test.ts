/**
 * Clone and lookup of several GitLab checkouts per thread, restored from
 * 79f4c4a's checkouts tests (the clone half). Real Git remotes (file:// on a
 * loopback host) and a fake typed GitLab.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CheckoutManager,
  readCheckouts,
  resolveCheckout,
} from '../../../src/domain/publication/checkouts.js';
import { cloneApprovedProject, trustedGitEnv } from '../../../src/domain/publication/publisher.js';
import { identityFromProject } from '../../../src/domain/publication/gitlab-policy.js';
import {
  operationScopeLabel,
  type ValidatedGitlabArgs,
} from '../../../src/integrations/gitlab/gitlab-operations.js';
import {
  normalizeGitlabOutput,
  type GitlabNormalizedResult,
} from '../../../src/integrations/gitlab/gitlab-rest-adapter.js';
import {
  workspacePaths,
  type WorkspacePaths,
} from '../../../src/infrastructure/storage/workspace-paths.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';

const WORKSPACE_ID = '0123456789abcdef';
const TASK_BRANCH = 'support-agent/0123456789abcdef';
const TOKEN = 'synthetic-token-0123456789';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function makeRemote(root: string, name: string, files: Record<string, string>): string {
  const remote = path.join(root, 'remotes', `${name}.git`);
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare', '-q', '--initial-branch=main']);
  const seed = path.join(root, 'seed', name);
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '--initial-branch=main']);
  git(seed, ['config', 'user.email', 't@local']);
  git(seed, ['config', 'user.name', 't']);
  for (const [file, content] of Object.entries(files))
    fs.writeFileSync(path.join(seed, file), content);
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', 'seed']);
  git(seed, ['push', '-q', remote, 'main']);
  return remote;
}

/** In-memory typed GitLab: the project reads a clone makes. */
function fakeGitlab(projects: Array<{ id: number; path: string }>) {
  const calls: string[] = [];
  const project = (ref: string) =>
    projects.find((entry) => String(entry.id) === ref || entry.path === ref);
  const ok = (validated: ValidatedGitlabArgs, data: unknown): GitlabNormalizedResult => ({
    ok: true,
    operation: validated.kind,
    project: operationScopeLabel(validated),
    data,
    pagination: {},
    truncated: false,
    warnings: [],
  });
  const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => {
    calls.push(validated.kind);
    if (validated.kind === 'list_projects')
      return ok(
        validated,
        projects
          .filter((entry) => entry.path.includes(validated.search ?? ''))
          .map((entry) => ({ id: entry.id, path_with_namespace: entry.path })),
      );
    const target = 'project' in validated ? project(String(validated.project)) : undefined;
    if (target === undefined || validated.kind !== 'get_project')
      return normalizeGitlabOutput({
        operation: validated.kind,
        project: operationScopeLabel(validated),
        status: 'failed',
        httpStatus: 404,
        output: '{"message":"404 Project Not Found"}',
      });
    return ok(validated, {
      id: target.id,
      path_with_namespace: target.path,
      default_branch: 'main',
      web_url: `https://127.0.0.1/${target.path}`,
    });
  };
  return { gitlab, calls };
}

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
      gitlabToken: TOKEN,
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
    // Re-cloning is a no-op reporting the checkout.
    const again = await checkouts.clone('example-group/test');
    expect(again.output).toMatch(/^already cloned/);
    expect(readCheckouts(paths)).toHaveLength(2);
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

  it('refuses a missing ref and cleans interrupted clones', async () => {
    const checkouts = manager();
    await expect(checkouts.clone('example-group/test', 'no-such-branch')).rejects.toThrow(
      /clone of example-group\/test \(no-such-branch\) failed/,
    );
    expect(fs.existsSync(path.join(paths.checkouts, 'example-group__test'))).toBe(false);
    expect(readCheckouts(paths)).toEqual([]);
  });

  it('returns an existing checkout on a re-clone without validating the ref', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const again = await checkouts.clone('example-group/test', 'support-agent/x');
    expect(again.output).toMatch(/^already cloned/);
    expect(readCheckouts(paths)).toHaveLength(1);
  });

  it('keeps the token out of URLs, argv, the checkout and its records', async () => {
    await manager().clone('example-group/test');
    const dir = path.join(paths.checkouts, 'example-group__test');
    const remote = git(dir, ['remote', 'get-url', 'origin']);
    expect(remote).not.toContain(TOKEN);
    const encoded = Buffer.from(`oauth2:${TOKEN}`).toString('base64');
    const stack = [paths.root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) stack.push(file);
        else if (entry.isFile()) {
          const content = fs.readFileSync(file).toString('latin1');
          expect(content.includes(TOKEN), file).toBe(false);
          expect(content.includes(encoded), file).toBe(false);
        }
      }
    }
    // The credential travels only as process-local Git configuration.
    const env = trustedGitEnv(TOKEN);
    const values = Object.entries(env).filter(([, value]) => value.includes(encoded));
    expect(values.map(([key]) => key)).toEqual([expect.stringMatching(/^GIT_CONFIG_VALUE_\d+$/)]);
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(Object.values(trustedGitEnv(null))).not.toContain('http.extraHeader');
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
        token: TOKEN,
        checkoutDir: path.join(root, 'refused'),
        taskBranch: TASK_BRANCH,
      }),
    ).rejects.toThrow('transport does not match the pinned project');
  });
});
