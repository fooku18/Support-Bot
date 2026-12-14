import { spawnSync } from 'node:child_process';

/** Fixture git's environment, isolated from the developer's own configuration (signing, hooks). */
export function fixtureGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

export function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: fixtureGitEnv(),
  });
  if (result.status !== 0)
    throw new Error(
      `git ${args.join(' ')}: ${result.stderr || result.error?.message || result.signal}`,
    );
  return result.stdout.trim();
}
