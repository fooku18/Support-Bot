/** The Linear reminder Stop hook against temporary Git repositories. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

const hook = fileURLToPath(new URL('../../.agents/hooks/linear-reminder.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(os.tmpdir(), 'support-agent linear-reminder '));
afterAll(() => {
  if (process.env.SUPPORT_AGENT_TEST_RETAIN_EVIDENCE !== '1')
    rmSync(scratch, { recursive: true, force: true });
});

// Git and hook processes see only the fixture repository, never the checkout
// that runs the tests (a pre-commit hook exports GIT_DIR and friends).
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'CLAUDE_PROJECT_DIR',
  ),
);
const gitEnv = {
  ...cleanEnv,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let counter = 0;
let repo = '';

function git(...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8' });
}

/** A repository whose `origin/main` is its first commit, on `branch`. */
function fixture(branch: string) {
  repo = path.join(scratch, `repo ${(counter += 1)}`);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env: gitEnv });
  writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  git('add', 'README.md');
  git('commit', '--quiet', '-m', 'initial');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (branch !== 'main') git('checkout', '--quiet', '-b', branch);
}

function stop(input: unknown = { hook_event_name: 'Stop', stop_hook_active: false }) {
  const result = spawnSync(process.execPath, [hook], {
    cwd: repo,
    env: { ...gitEnv, CLAUDE_PROJECT_DIR: repo },
    encoding: 'utf8',
    input: typeof input === 'string' ? input : JSON.stringify(input),
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function expectBlock(stdout: string, issue: string) {
  const output = JSON.parse(stdout) as { decision: string; reason: string };
  expect(output.decision).toBe('block');
  expect(output.reason).toMatch(new RegExp(`^Before you finish: update Linear issue ${issue}\\. `));
  expect(output.reason).toContain('Agent Review is set automatically when the PR opens');
  expect(output.reason).toContain('If the Linear MCP is unavailable');
}

describe('linear-reminder Stop hook', () => {
  beforeEach(() => fixture('kau-42-reminder-test'));

  it('allows the stop on a branch without an issue ID', () => {
    for (const branch of ['main', 'feature-kau42', 'chore/no-issue']) {
      fixture(branch);
      writeFileSync(path.join(repo, 'change.txt'), 'work\n');
      expect(stop()).toBe('');
    }
  });

  it('allows the stop on a clean issue branch with nothing beyond origin/main', () => {
    expect(stop()).toBe('');
  });

  it('allows the stop on a clean issue branch when origin/main is missing', () => {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    expect(stop()).toBe('');
  });

  it('blocks once per state of the work on an issue branch', () => {
    writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    expectBlock(stop(), 'KAU-42');
    // The same state again: the agent was already reminded about it.
    expect(stop()).toBe('');
    // New work reminds again.
    writeFileSync(path.join(repo, 'new.txt'), 'more\n');
    expectBlock(stop(), 'KAU-42');
    expect(stop()).toBe('');
    // A commit with a clean tree is work too.
    git('add', '-A');
    git('commit', '--quiet', '-m', 'work');
    expect(git('status', '--porcelain')).toBe('');
    expectBlock(stop(), 'KAU-42');
    expect(stop()).toBe('');
  });

  it('keeps its state per branch in the Git directory', () => {
    writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    expectBlock(stop(), 'KAU-42');
    const state = JSON.parse(readFileSync(path.join(repo, '.git/linear-reminder.json'), 'utf8'));
    expect(Object.keys(state)).toEqual(['kau-42-reminder-test']);
    expect(git('status', '--porcelain')).toBe(' M README.md\n');
    git('checkout', '--quiet', '-b', 'KAU-7');
    expectBlock(stop(), 'KAU-7');
  });

  it('finds the issue ID in a bare or prefixed branch name', () => {
    for (const [branch, issue] of [
      ['kau-123', 'KAU-123'],
      ['user/kau-9-slug', 'KAU-9'],
    ] as const) {
      fixture(branch);
      writeFileSync(path.join(repo, 'change.txt'), 'work\n');
      expectBlock(stop(), issue);
    }
  });

  it('allows the stop while a Stop hook already continues the turn', () => {
    writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    expect(stop({ hook_event_name: 'Stop', stop_hook_active: true })).toBe('');
    expect(existsSync(path.join(repo, '.git/linear-reminder.json'))).toBe(false);
  });

  it('fails open on broken input or outside a Git repository', () => {
    writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    expect(stop('not json')).toBe('');
    expect(stop('')).toBe('');
    expect(stop('null')).toBe('');
    const outside = mkdtempSync(path.join(scratch, 'no-git '));
    const result = spawnSync(process.execPath, [hook], {
      cwd: outside,
      env: { ...gitEnv, GIT_CEILING_DIRECTORIES: scratch },
      encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false, cwd: outside }),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});
