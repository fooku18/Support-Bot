/**
 * The checkouts' clone half and the read-only Workspace over them: a
 * repository's own link can never lead a read outside the checkouts, and a
 * file above the read limit is never loaded.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceTools } from '@mastra/core/workspace';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  BoundedFilesystem,
  MAX_READ_BYTES,
  READ_WORKSPACE_TOOLS,
  readOnlyWorkspace,
} from '../../src/mastra/tools/coding.js';
import { CheckoutManager } from '../../src/domain/publication/checkouts.js';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';
import { createStageLogger } from '../../src/infrastructure/logger.js';
import type { ValidatedGitlabArgs } from '../../src/integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { SYNTHETIC_GIT_BROKER } from '../git-broker-fixture.js';
import { git } from '../domain/publication/gitlab-fixtures.js';

const WORKSPACE = '0123456789abcdef0123456789abcdef';
let root: string;
let secretFile: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-workspace-'));
  secretFile = path.join(root, 'outside-secret');
  fs.writeFileSync(secretFile, 'outside-the-workspace\n');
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

const paths = () => workspacePaths(path.join(root, 'store'), WORKSPACE);

async function fixture() {
  const bare = remote();
  const at = paths();
  fs.mkdirSync(at.checkouts, { recursive: true });
  const checkouts = new CheckoutManager({
    paths: at,
    workspaceId: WORKSPACE,
    gitlabHost: '127.0.0.1',
    gitBroker: SYNTHETIC_GIT_BROKER,
    gitlab,
    log: createStageLogger('read-workspace-test'),
    transportUrl: () => `file://${bare}`,
  });
  const workspace = readOnlyWorkspace(
    `read-${WORKSPACE}`,
    new BoundedFilesystem({ basePath: at.checkouts, contained: true, allowedPaths: [] }),
  );
  const tools = (await createWorkspaceTools(workspace)) as Record<string, Executable>;
  const clone = (project: string) => checkouts.clone(project) as Promise<{ output: string }>;
  return { tools, clone };
}

it('offers exactly the read tools, nothing that writes or runs', async () => {
  const { tools } = await fixture();
  expect(Object.keys(tools).sort()).toEqual([...READ_WORKSPACE_TOOLS].sort());
});

it('clones into the thread workspace and reads, but never through an escaping link', async () => {
  const { tools, clone } = await fixture();
  expect((await clone('group/app')).output).toContain(
    'cloned group/app (project 7) into group__app/',
  );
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

it('gives projects whose slugs collide separate checkouts', async () => {
  const { clone } = await fixture();
  expect((await clone('a/b__c')).output).toContain('into a__b__c/');
  expect((await clone('a__b/c')).output).toContain('into a__b__c--9/');
  expect(fs.readdirSync(paths().checkouts).sort()).toEqual(['a__b__c', 'a__b__c--9']);
  // Cloning the first again keeps both.
  expect((await clone('a/b__c')).output).toContain('already cloned');
  expect(fs.readdirSync(paths().checkouts).sort()).toEqual(['a__b__c', 'a__b__c--9']);
});

it('bounds the checkout name of a long nested project path', async () => {
  const { tools, clone } = await fixture();
  const output = (await clone(LONG_PATH)).output;
  const [slug] = fs.readdirSync(paths().checkouts);
  expect(Buffer.byteLength(slug!)).toBeLessThanOrEqual(200);
  expect(slug).toBe(`${LONG_PATH.replaceAll('/', '__').slice(0, 178)}--10`);
  expect(output).toContain(`into ${slug}/`);
  // The clone is readable under its bounded name.
  const text = JSON.stringify(
    await tools.mastra_workspace_read_file!.execute({ path: `${slug}/src/pricing.ts` }, {}),
  );
  expect(text).toContain('export const vat = 0.19;');
});

it('runs concurrent clones of one project one at a time and keeps the clone', async () => {
  const { clone } = await fixture();
  const results = await Promise.all([clone('group/app'), clone('group/app')]);
  expect(results.map((r) => r.output.split(' ')[0]).sort()).toEqual(['already', 'cloned']);
  expect(
    fs.readFileSync(path.join(paths().checkouts, 'group__app', 'src', 'pricing.ts'), 'utf8'),
  ).toBe('export const vat = 0.19;\n');
  expect(fs.readdirSync(paths().tmp)).toEqual([]);
});

it('removes a clone whose record cannot be written', async () => {
  const { clone } = await fixture();
  // A directory where the record file goes makes the record write fail.
  fs.mkdirSync(path.join(paths().root, 'checkouts.json.writing'));
  await expect(clone('group/app')).rejects.toThrow('could not be recorded');
  expect(fs.readdirSync(paths().checkouts)).toEqual([]);
});

it('refuses to load a file above the read limit, in read_file and grep', async () => {
  const { tools, clone } = await fixture();
  await clone('group/app');
  const big = path.join(paths().checkouts, 'group__app', 'src', 'big.ts');
  fs.writeFileSync(big, `// needle\n${'x'.repeat(MAX_READ_BYTES)}\n`);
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

it('limits context on the generated grep tool', async () => {
  const { tools } = await fixture();
  await expect(
    tools.mastra_workspace_grep!.execute({ pattern: 'needle', contextLines: 21 }, {}),
  ).resolves.toMatch(/^Error: grep supports at most 20 context lines/);
});
