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
import {
  createExploreBinding,
  EXPLORE_WORKSPACE_TOOLS,
  MAX_READ_BYTES,
} from '../../src/mastra/tools/coding.js';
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

/** Projects the fake GitLab serves, by path and by ID; `readable` hides the rest. */
const PROJECTS = [
  { id: 7, path_with_namespace: 'group/app' },
  { id: 8, path_with_namespace: 'a/b__c' },
  { id: 9, path_with_namespace: 'a__b/c' },
];
let readable = new Set([7, 8, 9]);

const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => {
  const wanted = String((validated as { project?: unknown }).project);
  const project = PROJECTS.find(
    (p) => readable.has(p.id) && (String(p.id) === wanted || p.path_with_namespace === wanted),
  );
  return {
    ok: project !== undefined,
    operation: validated.kind,
    project: wanted,
    data: project ? { ...project, default_branch: 'main', web_url: null } : null,
    pagination: {},
    truncated: false,
    warnings: [],
    ...(project ? {} : { errorCategory: 'not_found' as never, error: 'not found' }),
  };
};

beforeEach(() => {
  readable = new Set([7, 8, 9]);
});

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

async function binding(
  pinned: { instanceId: string; credentialVersion: number } = {
    instanceId: 'ti_1150000000000001',
    credentialVersion: 1,
  },
  bare = remote(),
) {
  const explore = await createExploreBinding({
    transportUrl: () => `file://${bare}`,
    storageDir: path.join(root, 'store'),
    gitlabHost: '127.0.0.1',
    binding: pinned,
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
  const cloned = await clone(explore, 'group/app');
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

const checkoutsDir = () => path.join(root, 'store', 'workspaces', WORKSPACE, 'checkouts');
const clone = (explore: Awaited<ReturnType<typeof binding>>['explore'], project: string) =>
  (explore.tools.clone_repository as unknown as Executable).execute({ project }, {}) as Promise<{
    output: string;
  }>;

it('gives projects whose slugs collide separate checkouts', async () => {
  const { explore } = await binding();
  expect((await clone(explore, 'a/b__c')).output).toContain('into a__b__c/');
  expect((await clone(explore, 'a__b/c')).output).toContain('into a__b__c--9/');
  expect(fs.readdirSync(checkoutsDir()).sort()).toEqual(['a__b__c', 'a__b__c--9']);
  // Cloning the first again keeps both.
  expect((await clone(explore, 'a/b__c')).output).toContain('already cloned');
  expect(fs.readdirSync(checkoutsDir()).sort()).toEqual(['a__b__c', 'a__b__c--9']);
});

it('runs concurrent clones of one project one at a time and keeps the clone', async () => {
  const { explore } = await binding();
  const results = await Promise.all([clone(explore, 'group/app'), clone(explore, 'group/app')]);
  expect(results.map((r) => r.output.split(' ')[0]).sort()).toEqual(['already', 'cloned']);
  expect(
    fs.readFileSync(path.join(checkoutsDir(), 'group__app', 'src', 'pricing.ts'), 'utf8'),
  ).toBe('export const vat = 0.19;\n');
  expect(fs.readdirSync(path.join(root, 'store', 'workspaces', WORKSPACE, 'tmp'))).toEqual([]);
});

it('drops checkouts of another GitLab binding before a run reads them', async () => {
  const bare = remote();
  const v1 = { instanceId: 'ti_1150000000000001', credentialVersion: 1 };
  const v2 = { instanceId: 'ti_1150000000000001', credentialVersion: 2 };
  const other = { instanceId: 'ti_1150000000000002', credentialVersion: 2 };
  await clone((await binding(v1, bare)).explore, 'group/app');
  await binding(v1, bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual(['group__app']);
  // A rotated credential.
  await clone((await binding(v2, bare)).explore, 'group/app');
  await binding({ ...v2, credentialVersion: 3 }, bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual([]);
  // Another instance.
  await clone((await binding(v2, bare)).explore, 'group/app');
  await binding(other, bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual([]);
  // A workspace without the binding record (older layout).
  await clone((await binding(v1, bare)).explore, 'group/app');
  fs.rmSync(path.join(root, 'store', 'workspaces', WORKSPACE, 'binding.json'));
  await binding(v1, bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual([]);
});

it('drops a checkout the current credential can no longer read', async () => {
  const bare = remote();
  const first = await binding(undefined, bare);
  await clone(first.explore, 'group/app');
  await clone(first.explore, 'a/b__c');
  readable = new Set([8]);
  const next = await binding(undefined, bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual(['a__b__c']);
  const tools = (await createWorkspaceTools(next.explore.workspace)) as Record<string, Executable>;
  await expect(
    tools.mastra_workspace_read_file!.execute({ path: 'group__app/src/pricing.ts' }, {}),
  ).rejects.toThrow();
});

it('refuses to load a file above the read limit, in read_file and grep', async () => {
  const { explore } = await binding();
  await clone(explore, 'group/app');
  const big = path.join(checkoutsDir(), 'group__app', 'src', 'big.ts');
  fs.writeFileSync(big, `// needle\n${'x'.repeat(MAX_READ_BYTES)}\n`);
  const tools = (await createWorkspaceTools(explore.workspace)) as Record<string, Executable>;
  for (const args of [
    { path: 'group__app/src/big.ts', limit: 1 },
    { path: 'group__app/src/big.ts', encoding: 'base64' },
  ])
    await expect(tools.mastra_workspace_read_file!.execute(args, {})).rejects.toThrow(
      /above the \d+ byte read limit/,
    );
  const grep = JSON.stringify(
    await tools.mastra_workspace_grep!.execute({ pattern: 'needle' }, {}),
  );
  expect(grep).toContain('0 matches');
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
  expect(explore).toContain('Channels without a ready GitLab instance have no clone_repository');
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
