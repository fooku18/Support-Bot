/**
 * Explore tools: clone_repository plus the Workspace read tools on the
 * thread's checkouts, nothing that writes or runs. A repository's own link
 * can never lead a read outside the checkouts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createExploreBinding, EXPLORE_WORKSPACE_TOOLS } from '../../src/mastra/tools/coding.js';
import { createStageLogger } from '../../src/infrastructure/logger.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import type { ValidatedGitlabArgs } from '../../src/integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';

const WORKSPACE = '0123456789abcdef0123456789abcdef';
let root: string;
let secretFile: string;
let checks = 0;

function git(cwd: string, args: string[]) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'explore-'));
  secretFile = path.join(root, 'outside-secret');
  fs.writeFileSync(secretFile, 'outside-the-workspace\n');
  checks = 0;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function remote() {
  const bare = path.join(root, 'remote.git');
  git(root, ['init', '-q', '--bare', '--initial-branch=main', bare]);
  const seed = path.join(root, 'seed');
  git(root, ['init', '-q', '--initial-branch=main', seed]);
  fs.mkdirSync(path.join(seed, 'src'));
  fs.writeFileSync(path.join(seed, 'src', 'pricing.ts'), 'export const vat = 0.19;\n');
  fs.symlinkSync(secretFile, path.join(seed, 'escape'));
  git(seed, ['add', '-A']);
  git(seed, ['-c', 'user.name=t', '-c', 'user.email=t@local', 'commit', '-qm', 'seed']);
  git(seed, ['push', '-q', bare, 'main']);
  return bare;
}

const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => ({
  ok: true,
  operation: validated.kind,
  project: 'group/app',
  data: { id: 7, path_with_namespace: 'group/app', default_branch: 'main', web_url: null },
  pagination: {},
  truncated: false,
  warnings: [],
});

async function binding() {
  const bare = remote();
  const explore = await createExploreBinding({
    transportUrl: () => `file://${bare}`,
    storageDir: path.join(root, 'store'),
    gitlabHost: '127.0.0.1',
    gitlabToken: 'synthetic-token',
    redact: (text) => text,
    log: createStageLogger('explore-test'),
    gitlab,
    workspaceId: WORKSPACE,
    signal: new AbortController().signal,
    authorize: async () => {
      checks += 1;
    },
  });
  return { explore, bare };
}

it('offers clone_repository and exactly the read tools, nothing that writes or runs', async () => {
  const { explore } = await binding();
  expect(Object.keys(explore.tools)).toEqual(['clone_repository']);
  const tools = await createWorkspaceTools(explore.workspace);
  expect(Object.keys(tools).sort()).toEqual([...EXPLORE_WORKSPACE_TOOLS].sort());
});

it('clones into the thread workspace and reads, but never through an escaping link', async () => {
  const { explore } = await binding();
  type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };
  const clone = explore.tools.clone_repository as unknown as Executable;
  const cloned = (await clone.execute({ project: 'group/app' }, {})) as { output: string };
  expect(cloned.output).toContain('cloned group/app (project 7) into group__app/');
  expect(checks).toBe(2);
  const tools = (await createWorkspaceTools(explore.workspace)) as Record<string, Executable>;
  const read = tools.mastra_workspace_read_file!;
  const text = JSON.stringify(await read.execute({ path: 'group__app/src/pricing.ts' }, {}));
  expect(text).toContain('export const vat = 0.19;');
  for (const target of ['group__app/escape', secretFile, '../outside-secret'])
    await expect(
      Promise.resolve()
        .then(() => read.execute({ path: target }, {}))
        .then((result) => JSON.stringify(result)),
    ).rejects.toThrow();
  const grep = async (pattern: string) =>
    JSON.stringify(await tools.mastra_workspace_grep!.execute({ pattern }, {}));
  // Grep searches the clone (positive control) but never follows the link out.
  expect(await grep('const vat')).toContain('pricing.ts');
  expect(await grep('outside-the-workspace')).toContain('0 matches');
});

it('adds the explore sentences only in explore mode', () => {
  const limits = { maxSteps: 40, timeoutMs: 600000 };
  const off = nativeInstructions(limits);
  expect(nativeInstructions(limits, { explore: false })).toBe(off);
  const explore = nativeInstructions(limits, { explore: true });
  expect(off).not.toContain('clone_repository');
  expect(explore).toContain('clone_repository clones a GitLab project');
  expect(explore).toContain('Say that carrying out the plan is not available yet.');
  expect(explore).toContain('Do not ask the user to list repositories.');
});

it('gives the agent the explore tools and workspace only with a coding binding', async () => {
  const { InMemoryStore } = await import('@mastra/core/storage');
  const { createNativeRuntime } = await import('../../src/mastra/runtime/agent.js');
  const { testModel, testSelection } = await import('../model-fixture.js');
  const { explore } = await binding();
  const base = {
    storage: new InMemoryStore(),
    instructions: 'system',
    model: testModel('http://127.0.0.1:9', 'fixture', testSelection('test', 'fixture')),
    tools: {},
    beforeDispatch: async () => {},
    contextTokens: 200_000,
    outputTokens: 64,
    maxSteps: 3,
  };
  const names = async (runtime: ReturnType<typeof createNativeRuntime>) => {
    const agent = runtime.mastra.getAgentById('coding');
    const tools = Object.keys(await agent.listTools()).sort();
    const workspace = await agent.getWorkspace();
    await runtime.mastra.shutdown();
    return { tools, workspace: workspace?.id ?? null };
  };
  const off = await names(createNativeRuntime(base));
  const on = await names(createNativeRuntime({ ...base, coding: explore }));
  expect(off.workspace).toBeNull();
  expect(off.tools).not.toContain('clone_repository');
  expect(on.workspace).toBe(`coding-${WORKSPACE}`);
  expect(on.tools).toEqual([...off.tools, 'clone_repository'].sort());
});
