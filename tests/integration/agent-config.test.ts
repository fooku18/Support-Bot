/** Exercise configured hooks with synthetic input; never execute the input commands. */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const scratch = mkdtempSync(path.join(os.tmpdir(), 'support-agent hooks '));
afterAll(() => {
  if (process.env.SUPPORT_AGENT_TEST_RETAIN_EVIDENCE !== '1')
    rmSync(scratch, { recursive: true, force: true });
});

type HookGroup = {
  matcher?: string;
  hooks: Array<{ type: string; command: string; timeout: number }>;
};
type HookConfig = {
  disableAllHooks?: boolean;
  allowManagedHooksOnly?: boolean;
  hooks: { Stop: HookGroup[] };
};
const readJson = (file: string) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));

it('exposes every shared skill to Claude through a relative directory link', () => {
  const shared = path.join(root, '.agents/skills');
  const claude = path.join(root, '.claude/skills');
  const list = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);
  const names = list(shared);
  expect(list(claude)).toEqual(names);
  for (const name of names) {
    const source = path.join(shared, name);
    const link = path.join(claude, name);
    expect(lstatSync(source).isDirectory()).toBe(true);
    expect(readlinkSync(link)).toBe(path.relative(claude, source));
    expect(realpathSync(path.join(link, 'SKILL.md'))).toBe(path.join(source, 'SKILL.md'));
  }
});

it('keeps AGENTS.md as the single project instruction entrypoint', () => {
  expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toContain('.agents/hooks/');
  // Claude Code supports AGENTS.md fallback. A competing file would shadow it.
  for (const file of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md']) {
    expect(existsSync(path.join(root, file)), `${file} would shadow AGENTS.md`).toBe(false);
  }
});

it('enables Codex hooks and the same Linear MCP server in both clients', () => {
  const linear = 'https://mcp.linear.app/mcp';
  expect(readFileSync(path.join(root, '.codex/config.toml'), 'utf8').trim()).toBe(
    `[features]\nhooks = true\n\n[mcp_servers.linear]\nurl = "${linear}"`,
  );
  expect(readJson('.mcp.json')).toEqual({ mcpServers: { linear: { type: 'http', url: linear } } });
  expect(readJson('.claude/settings.json').enabledMcpjsonServers).toEqual(['linear']);
});

it('registers the same synchronous Linear reminder as the only hook in both clients', () => {
  for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
    const config = readJson(file) as HookConfig;
    expect(config.disableAllHooks).not.toBe(true);
    expect(config.allowManagedHooksOnly).not.toBe(true);
    expect(Object.keys(config.hooks)).toEqual(['Stop']);
    const groups = config.hooks.Stop;
    expect(groups).toHaveLength(1);
    // Stop has no matcher in either client.
    expect(groups[0]).not.toHaveProperty('matcher');
    expect(groups[0]!.hooks).toHaveLength(1);
    expect(groups[0]!.hooks[0]).toMatchObject({ type: 'command', timeout: 10 });
    expect(groups[0]!.hooks[0]).not.toHaveProperty('async', true);
    expect(groups[0]!.hooks[0]!.command).toContain('/.agents/hooks/linear-reminder.mjs');
  }
  expect(existsSync(path.join(root, '.agents/hooks/linear-reminder.mjs'))).toBe(true);
});

describe.each([
  ['Claude', '.claude/settings.json'],
  ['Codex', '.codex/hooks.json'],
])('%s configured hooks', (provider, configPath) => {
  const config = readJson(configPath!) as HookConfig;
  const repo = path.join(scratch, provider!);
  const nested = path.join(repo, 'nested');
  mkdirSync(nested, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo]);
  mkdirSync(path.join(repo, '.agents'));
  symlinkSync(path.join(root, '.agents/hooks'), path.join(repo, '.agents/hooks'), 'dir');
  writeFileSync(path.join(repo, '.env'), 'COMPOSE_PROJECT_NAME=support-agent\n');
  writeFileSync(path.join(repo, '.env.testing'), 'COMPOSE_PROJECT_NAME=support-agent-test\n');

  function stopCommand(input: Record<string, unknown>) {
    const commands = config.hooks.Stop.flatMap(({ hooks }) => hooks.map(({ command }) => command));
    expect(commands).toHaveLength(1);
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    if (provider === 'Claude') env.CLAUDE_PROJECT_DIR = repo;
    return spawnSync('sh', ['-c', commands[0]!], {
      cwd: nested,
      env,
      encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: nested, ...input }),
      timeout: 10_000,
    });
  }

  it('reminds once about the Linear issue when a turn on an issue branch ends', () => {
    // The fixture repository has no commits; its untracked files are the work.
    execFileSync('git', ['-C', repo, 'symbolic-ref', 'HEAD', 'refs/heads/kau-5-config']);
    try {
      expect(stopCommand({ stop_hook_active: true }).stdout).toBe('');
      const first = stopCommand({ stop_hook_active: false });
      expect(first.status, first.stderr).toBe(0);
      expect(JSON.parse(first.stdout)).toMatchObject({ decision: 'block' });
      expect(JSON.parse(first.stdout).reason).toContain('update Linear issue KAU-5.');
      const again = stopCommand({ stop_hook_active: false });
      expect(again.status).toBe(0);
      expect(again.stdout).toBe('');
    } finally {
      execFileSync('git', ['-C', repo, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
      rmSync(path.join(repo, '.git/linear-reminder.json'), { force: true });
    }
  });
});
