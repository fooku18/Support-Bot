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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BoundedFilesystem,
  createExploreBinding,
  EXPLORE_WORKSPACE_TOOLS,
  MAX_READ_BYTES,
  readOnlyWorkspace,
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

/** A nested project path whose slug exceeds a file name component. */
// 251 characters (GitLab allows 255): the flattened slug has 253, and the
// former staging name `clone-<slug>` would have exceeded 255 bytes.
const LONG_PATH = `group-${'a'.repeat(80)}/team-${'b'.repeat(78)}/project-${'c'.repeat(72)}`;

/** Projects the fake GitLab serves, by path and by ID. */
const PROJECTS = [
  { id: 7, path_with_namespace: 'group/app' },
  { id: 8, path_with_namespace: 'a/b__c' },
  { id: 9, path_with_namespace: 'a__b/c' },
  { id: 10, path_with_namespace: LONG_PATH },
];

const gitlab = async (validated: ValidatedGitlabArgs): Promise<GitlabNormalizedResult> => {
  const wanted = String((validated as { project?: unknown }).project);
  const project = PROJECTS.find((p) => String(p.id) === wanted || p.path_with_namespace === wanted);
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

type Executable = { execute(args: unknown, context: unknown): Promise<unknown> };

async function binding(bare = remote()) {
  const explore = await createExploreBinding({
    transportUrl: () => `file://${bare}`,
    storageDir: path.join(root, 'store'),
    gitlabHost: '127.0.0.1',
    gitlabToken: 'synthetic-token',
    gitlabAssignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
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

const threadDir = () => path.join(root, 'store', 'workspaces', WORKSPACE);
/** Explore's own subtree of the thread workspace. */
const exploreDir = () => path.join(threadDir(), 'explore');
const checkoutsDir = () => path.join(exploreDir(), 'checkouts');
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

it('bounds the checkout name of a long nested project path', async () => {
  const { explore } = await binding();
  const output = (await clone(explore, LONG_PATH)).output;
  const [slug] = fs.readdirSync(checkoutsDir());
  expect(Buffer.byteLength(slug!)).toBeLessThanOrEqual(200);
  expect(slug).toBe(`${LONG_PATH.replaceAll('/', '__').slice(0, 178)}--10`);
  expect(output).toContain(`into ${slug}/`);
  // The clone is readable under its bounded name.
  const tools = (await createWorkspaceTools(explore.workspace)) as Record<string, Executable>;
  const text = JSON.stringify(
    await tools.mastra_workspace_read_file!.execute({ path: `${slug}/src/pricing.ts` }, {}),
  );
  expect(text).toContain('export const vat = 0.19;');
});

it('runs concurrent clones of one project one at a time and keeps the clone', async () => {
  const { explore } = await binding();
  const results = await Promise.all([clone(explore, 'group/app'), clone(explore, 'group/app')]);
  expect(results.map((r) => r.output.split(' ')[0]).sort()).toEqual(['already', 'cloned']);
  expect(
    fs.readFileSync(path.join(checkoutsDir(), 'group__app', 'src', 'pricing.ts'), 'utf8'),
  ).toBe('export const vat = 0.19;\n');
  expect(fs.readdirSync(path.join(exploreDir(), 'tmp'))).toEqual([]);
});

it('starts every run with no checkouts, whatever an earlier run left', async () => {
  const bare = remote();
  const workspaceRoot = exploreDir();
  await clone((await binding(bare)).explore, 'group/app');
  expect(fs.readdirSync(checkoutsDir())).toEqual(['group__app']);
  // An unrecorded clone (a crash after the rename), a damaged record and a
  // staged clone: the next run sees none of them.
  fs.mkdirSync(path.join(checkoutsDir(), 'unrecorded__clone'));
  fs.writeFileSync(path.join(workspaceRoot, 'checkouts.json'), '{broken');
  fs.mkdirSync(path.join(workspaceRoot, 'tmp', 'clone-group__app'), { recursive: true });
  const next = await binding(bare);
  expect(fs.readdirSync(checkoutsDir())).toEqual([]);
  expect(fs.existsSync(path.join(workspaceRoot, 'checkouts.json'))).toBe(false);
  expect(fs.existsSync(path.join(workspaceRoot, 'tmp'))).toBe(false);
  const tools = (await createWorkspaceTools(next.explore.workspace)) as Record<string, Executable>;
  await expect(
    tools.mastra_workspace_read_file!.execute({ path: 'group__app/src/pricing.ts' }, {}),
  ).rejects.toThrow();
  // Cloning again in the new run works and is a fresh clone.
  expect((await clone(next.explore, 'group/app')).output).toContain('cloned group/app');
});

it("never touches or shows a sandbox's mirror in the thread workspace", async () => {
  // A suspended sandbox with unpublished edits: its mirror and records sit
  // at the thread root. Explore must keep them and must not see them.
  const thread = threadDir();
  fs.mkdirSync(path.join(thread, 'checkouts', 'group__app'), { recursive: true });
  fs.writeFileSync(path.join(thread, 'checkouts', 'group__app', 'EDITED.md'), 'unpublished\n');
  fs.writeFileSync(path.join(thread, 'checkouts.json'), '{"version":1,"checkouts":[]}');
  fs.writeFileSync(path.join(thread, 'sandbox.json'), '{"state":"suspended"}');
  const bare = remote();
  const { explore } = await binding(bare);
  await clone(explore, 'group/app');
  await binding(bare);
  expect(fs.readFileSync(path.join(thread, 'checkouts', 'group__app', 'EDITED.md'), 'utf8')).toBe(
    'unpublished\n',
  );
  expect(fs.readFileSync(path.join(thread, 'checkouts.json'), 'utf8')).toContain('"version":1');
  expect(fs.existsSync(path.join(thread, 'sandbox.json'))).toBe(true);
  const tools = (await createWorkspaceTools(explore.workspace)) as Record<string, Executable>;
  for (const target of ['../../checkouts/group__app/EDITED.md', '../../sandbox.json'])
    await expect(tools.mastra_workspace_read_file!.execute({ path: target }, {})).rejects.toThrow();
  const grep = JSON.stringify(
    await tools.mastra_workspace_grep!.execute({ pattern: 'unpublished' }, {}),
  );
  expect(grep).toContain('0 matches');
});

it('removes a clone whose record cannot be written', async () => {
  const { explore } = await binding();
  const workspaceRoot = exploreDir();
  // A directory where the record file goes makes the record write fail.
  fs.mkdirSync(path.join(workspaceRoot, 'checkouts.json.writing'));
  await expect(clone(explore, 'group/app')).rejects.toThrow('could not be recorded');
  expect(fs.readdirSync(checkoutsDir())).toEqual([]);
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

it('ends a grep that exceeds its deadline and rechecks authorization', async () => {
  const filesystem = new BoundedFilesystem({ basePath: root, contained: true, allowedPaths: [] });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseRead!: () => void;
  const resumeRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const readdir = filesystem.readdir.bind(filesystem);
  const listing = vi.spyOn(filesystem, 'readdir').mockImplementation(async (...args) => {
    markStarted();
    await resumeRead;
    return readdir(...args);
  });
  const authorize = vi.fn(async () => {});
  const workspace = readOnlyWorkspace('grep-deadline', filesystem, authorize);
  const tools = (await createWorkspaceTools(workspace)) as Record<string, Executable>;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const search = tools.mastra_workspace_grep!.execute({ pattern: 'example' }, {});
    const timedOut = expect(search).rejects.toThrow('Workspace search timed out');
    await started;
    await vi.advanceTimersByTimeAsync(10_000);
    await timedOut;
    expect(authorize).toHaveBeenCalledTimes(2);
  } finally {
    releaseRead();
    listing.mockRestore();
    vi.useRealTimers();
  }
});

it('names the explore tools in the instructions only in explore mode', () => {
  const limits = { maxSteps: 40, timeoutMs: 600000 };
  const off = nativeInstructions(limits);
  expect(nativeInstructions(limits, {})).toBe(off);
  expect(off).not.toContain('clone_repository');
  expect(nativeInstructions(limits, { coding: 'explore' })).toContain('clone_repository');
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
    timeoutMs: 600000,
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
