/**
 * Real Git remotes (file:// on a loopback host) and a fake typed GitLab for
 * the checkout tests and the sandbox session's clone tests.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  operationScopeLabel,
  type ValidatedGitlabArgs,
} from '../../../src/integrations/gitlab/gitlab-operations.js';
import {
  normalizeGitlabOutput,
  type GitlabNormalizedResult,
} from '../../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { trustedRuntimeRead } from '../../integrations/helpers/gitlab.js';

export function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export function makeRemote(root: string, name: string, files: Record<string, string>): string {
  const remote = path.join(root, 'remotes', `${name}.git`);
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare', '-q', '--initial-branch=main']);
  const seed = path.join(root, 'seed', name);
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '--initial-branch=main']);
  git(seed, ['config', 'user.email', 't@local']);
  git(seed, ['config', 'user.name', 't']);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    fs.writeFileSync(path.join(seed, file), content);
  }
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', 'seed']);
  git(seed, ['push', '-q', remote, 'main']);
  return remote;
}

/**
 * In-memory typed GitLab: the project reads a clone makes. A project
 * answer reaches the reader through the tool runtime's redaction.
 */
export function fakeGitlab(projects: Array<{ id: number; path: string; defaultBranch?: string }>) {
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
    return trustedRuntimeRead(validated, {
      id: target.id,
      path_with_namespace: target.path,
      default_branch: target.defaultBranch ?? 'main',
      web_url: `https://127.0.0.1/${target.path}`,
    });
  };
  return { gitlab, calls };
}
