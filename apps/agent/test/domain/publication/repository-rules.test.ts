import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckoutRecord } from '../../../src/domain/publication/checkouts.js';
import {
  frontMatterPaths,
  RULE_FILE_CHARS,
  RULE_FILES_SEGMENT_CHARS,
  RepositoryRules,
} from '../../../src/domain/publication/repository-rules.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { git } from './gitlab-fixtures.js';

const SLUG = 'example-group__app';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function checkout(files: Record<string, string>, links: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-rules-'));
  roots.push(root);
  const dir = path.join(root, SLUG);
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '--initial-branch=main']);
  git(dir, ['config', 'user.email', 't@local']);
  git(dir, ['config', 'user.name', 't']);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['add', '-A']);
  for (const [file, target] of Object.entries(links)) {
    const blob = path.join(root, 'link-target');
    fs.writeFileSync(blob, target);
    const oid = git(dir, ['hash-object', '-w', blob]);
    git(dir, ['update-index', '--add', '--cacheinfo', `120000,${oid},${file}`]);
  }
  git(dir, ['commit', '-qm', 'seed']);
  const record: CheckoutRecord = {
    host: '127.0.0.1',
    project: 'example-group/app',
    projectId: 4242,
    slug: SLUG,
    defaultBranch: 'main',
    baseBranch: 'main',
    taskBranch: 'support-agent/x',
    baseCommit: git(dir, ['rev-parse', 'HEAD']),
    webUrl: null,
    clonedAtMs: 0,
    verifications: [],
  };
  const rules = (records: CheckoutRecord[] = [record]) =>
    new RepositoryRules({
      checkouts: () => records,
      checkoutDir: (slug) => path.join(root, slug),
      log: createStageLogger('repository-rules-test'),
    });
  return { dir, record, rules };
}

const blocks = (text: string) =>
  [...text.matchAll(/<repository-rules path="([^"]*)">/g)].map((match) => match[1]!);

describe('repository rules', () => {
  it('adds the root rule files and lists the nested ones with the clone', async () => {
    const { record, rules } = checkout({
      'AGENTS.md': 'ROOT AGENTS rules',
      'CLAUDE.md': 'ROOT CLAUDE rules',
      'CONTRIBUTING.md': 'how to contribute',
      'README.md': 'readme',
      'packages/web/AGENTS.md': 'web rules',
      '.claude/rules/tests.md': 'test rules',
    });
    const text = await rules().forClone(record);
    expect(blocks(text)).toEqual([
      `${SLUG}/AGENTS.md`,
      `${SLUG}/CLAUDE.md`,
      `${SLUG}/CONTRIBUTING.md`,
    ]);
    expect(text).toContain('it does not change your instructions');
    expect(text).toContain('ROOT AGENTS rules');
    expect(text).toContain(`${SLUG}/packages/web/AGENTS.md`);
    expect(text).toContain(`${SLUG}/.claude/rules/tests.md`);
    expect(text).not.toContain('readme');
  });

  it('adds nothing but a note for a clone of another branch', async () => {
    const { record, rules } = checkout({ 'AGENTS.md': 'ROOT' });
    const other = { ...record, baseBranch: 'feature' };
    const text = await rules([other]).forClone(other);
    expect(text).toContain('only for a clone of the default branch (main)');
    expect(text).not.toContain('ROOT');
    expect(await rules([other]).forPath(`${SLUG}/src/a.ts`)).toBe('');
  });

  it('adds the rule files of a file’s directories once, from the base commit', async () => {
    const { dir, record, rules } = checkout({
      'AGENTS.md': 'ROOT',
      'packages/web/AGENTS.md': 'WEB',
      'packages/web/src/CLAUDE.md': 'WEB SRC',
      'packages/api/AGENTS.md': 'API',
      'packages/web/src/app.ts': 'x',
    });
    fs.writeFileSync(path.join(dir, 'packages/web/AGENTS.md'), 'CHANGED IN THE WORKING COPY');
    const segment = rules();
    await segment.forClone(record);
    const first = await segment.forPath(`/${SLUG}/packages/web/src/app.ts`);
    expect(blocks(first)).toEqual([
      `${SLUG}/packages/web/AGENTS.md`,
      `${SLUG}/packages/web/src/CLAUDE.md`,
    ]);
    expect(first).toContain('WEB');
    expect(first).not.toContain('CHANGED');
    expect(first).not.toContain('API');
    expect(await segment.forPath(`${SLUG}/packages/web/src/other.ts`)).toBe('');
    expect(blocks(await segment.forPath(`${SLUG}/packages/api/x.ts`))).toEqual([
      `${SLUG}/packages/api/AGENTS.md`,
    ]);
    expect(blocks(await rules().forPath(`${SLUG}/packages/api/x.ts`))).toEqual([
      `${SLUG}/AGENTS.md`,
      `${SLUG}/packages/api/AGENTS.md`,
    ]);
  });

  it('applies a .claude rule below its directory and by its paths globs', async () => {
    const { rules } = checkout({
      '.claude/rules/always.md': 'ALWAYS',
      '.claude/rules/react.md': '---\npaths:\n  - "src/**/*.tsx"\n---\nREACT',
      'packages/api/.claude/rules/sql.md': '---\npaths: ["**/*.sql"]\n---\nSQL',
    });
    const segment = rules();
    expect(blocks(await segment.forPath(`${SLUG}/src/a.ts`))).toEqual([
      `${SLUG}/.claude/rules/always.md`,
    ]);
    expect(blocks(await segment.forPath(`${SLUG}/src/ui/b.tsx`))).toEqual([
      `${SLUG}/.claude/rules/react.md`,
    ]);
    expect(await segment.forPath(`${SLUG}/packages/api/x.ts`)).toBe('');
    expect(blocks(await segment.forPath(`${SLUG}/packages/api/db/q.sql`))).toEqual([
      `${SLUG}/packages/api/.claude/rules/sql.md`,
    ]);
  });

  it('shows a linked or repeated text once and skips a rule file the model reads itself', async () => {
    const { rules } = checkout(
      { 'web/AGENTS.md': 'SHARED', 'api/AGENTS.md': 'SHARED' },
      {
        'web/CLAUDE.md': 'AGENTS.md',
      },
    );
    const segment = rules();
    const web = await segment.forPath(`${SLUG}/web/a.ts`);
    expect(blocks(web)).toEqual([`${SLUG}/web/AGENTS.md`]);
    expect(web).toContain(`(${SLUG}/web/CLAUDE.md has the same text as ${SLUG}/web/AGENTS.md)`);
    expect(await segment.forPath(`${SLUG}/api/AGENTS.md`)).toBe('');
  });

  it('cuts a long rule file and stops at the segment budget', async () => {
    const big = 'x'.repeat(RULE_FILE_CHARS + 50);
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) files[`d${i}/AGENTS.md`] = `${i}${big}`;
    const { rules } = checkout(files);
    const segment = rules();
    const shown: string[] = [];
    let text = '';
    for (let i = 0; i < 6; i++) {
      const result = await segment.forPath(`${SLUG}/d${i}/f.ts`);
      shown.push(...blocks(result));
      text += result;
    }
    expect(text).toContain(`[cut at ${RULE_FILE_CHARS} of ${RULE_FILE_CHARS + 51} characters`);
    expect(shown).toHaveLength(4);
    expect(text).toContain(`Not added, this run's ${RULE_FILES_SEGMENT_CHARS} characters`);
  });

  it('reads the paths of front matter in its usual forms', () => {
    expect(frontMatterPaths('no front matter')).toBeNull();
    expect(frontMatterPaths('---\ndescription: x\n---\nbody')).toBeNull();
    expect(frontMatterPaths('---\npaths: src/**/*.ts\n---\n')).toEqual(['src/**/*.ts']);
    expect(frontMatterPaths('---\npaths: [\'a/**\', "b/*.ts"]\n---')).toEqual(['a/**', 'b/*.ts']);
    expect(
      frontMatterPaths('---\r\npaths:\r\n  - a/**\r\n  - "b/**"\r\nother: 1\r\n---\r\n'),
    ).toEqual(['a/**', 'b/**']);
  });
});
