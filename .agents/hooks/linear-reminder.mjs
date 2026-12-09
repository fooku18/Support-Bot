#!/usr/bin/env node
// Stop hook: before an agent ends its turn on an issue branch (`kau-123` or
// `kau-123-short-slug`) after doing work, block the stop once and ask it to
// update the Linear issue.
//
// Work is fingerprinted as HEAD plus a hash of `git status --porcelain` and
// `git diff HEAD`. The last fingerprint the hook reminded about is stored per
// branch in <git-dir>/linear-reminder.json, so the agent is reminded once per
// state: after it acts on the reminder (or ends the next turn without new
// work), the stop is allowed. A branch with no commits beyond origin/main and a
// clean tree is not work.
//
// Both Claude Code and Codex read `{"decision":"block","reason":…}` on stdout
// with exit 0 as "continue with this reason as the prompt", and both send
// `stop_hook_active` when the turn already continues because of a Stop hook;
// then the stop is always allowed, so the hook never loops. Any error of the
// hook itself allows the stop: it never breaks a session.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ISSUE = /\bkau-(\d+)\b/i;
const STATE_FILE = 'linear-reminder.json';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

function tryGit(dir, args) {
  try {
    return git(dir, args);
  } catch {
    return undefined;
  }
}

function reason(issue) {
  return (
    `Before you finish: update Linear issue ${issue}. ` +
    'Set the status (In Progress while implementing; Agent Review is set automatically when the PR opens; ' +
    'Human Review only when a person must decide or act, assigned to that person, saying exactly what is needed). ' +
    'Bring the description up to date (what landed, verification, open items), ' +
    'and add a comment with what you did, starting with your signature line. ' +
    'If the Linear MCP is unavailable, say so in your final message instead.'
  );
}

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input === null || typeof input !== 'object' || input.stop_hook_active === true) return;
  const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  const projectDir =
    process.env.CLAUDE_PROJECT_DIR || git(cwd, ['rev-parse', '--show-toplevel']).trim();

  const branch = git(projectDir, ['branch', '--show-current']).trim();
  const match = ISSUE.exec(branch);
  if (match === null) return;

  const head = tryGit(projectDir, ['rev-parse', '--verify', '--quiet', 'HEAD'])?.trim() ?? '';
  const status = git(projectDir, ['status', '--porcelain', '--untracked-files=all']);
  const diff = head === '' ? '' : git(projectDir, ['diff', '--no-ext-diff', '--no-color', 'HEAD']);
  const base =
    head === ''
      ? undefined
      : tryGit(projectDir, ['merge-base', 'refs/remotes/origin/main', 'HEAD'])?.trim();
  const ahead =
    base === undefined || base === ''
      ? 0
      : Number(git(projectDir, ['rev-list', '--count', `${base}..HEAD`]));
  if (ahead === 0 && status.trim() === '') return;

  const fingerprint = `${head}:${createHash('sha256').update(status).update('\0').update(diff).digest('hex')}`;
  const gitDir = git(projectDir, ['rev-parse', '--absolute-git-dir']).trim();
  const stateFile = path.join(gitDir, STATE_FILE);
  let state = {};
  if (existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) state = parsed;
    } catch {
      // A corrupt state file only costs one extra reminder.
    }
  }
  if (state[branch] === fingerprint) return;
  state[branch] = fingerprint;
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);

  process.stdout.write(JSON.stringify({ decision: 'block', reason: reason(`KAU-${match[1]}`) }));
}

try {
  main();
} catch {
  // Fail open.
}
process.exitCode = 0;
