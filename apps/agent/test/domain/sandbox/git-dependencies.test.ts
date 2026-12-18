/**
 * The git dependency records fail closed: a file that exists but holds no
 * readable inventory throws `CheckoutError`, never a programming error and
 * never "no dependencies".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CheckoutError } from '../../../src/domain/publication/checkouts.js';
import {
  createGitDependencyRecords,
  readGitDependencies,
  recordGitDependency,
} from '../../../src/domain/sandbox/git-dependencies.js';
import { workspacePaths } from '../../../src/domain/sandbox/workspace-paths.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-deps-'));
  dirs.push(dir);
  const paths = workspacePaths(dir, 'a'.repeat(64));
  fs.mkdirSync(paths.root, { recursive: true });
  return paths;
}

it('reads its records, and none without the file', () => {
  const paths = workspace();
  expect(readGitDependencies(paths)).toEqual([]);
  createGitDependencyRecords(paths);
  recordGitDependency(paths, {
    host: 'gitlab.example.com',
    projectId: 90,
    project: 'group/api',
    providedAtMs: 0,
  });
  expect(readGitDependencies(paths)).toMatchObject([{ projectId: 90, project: 'group/api' }]);
});

it.each([
  ['{"version":1,"dependencies":[', 'not JSON'],
  ['null', 'an unknown format'],
  ['[]', 'an unknown format'],
  ['7', 'an unknown format'],
  ['{"version":2,"dependencies":[]}', 'an unknown format'],
  ['{"version":1,"dependencies":[null]}', 'an incomplete record'],
])('throws a CheckoutError for %s', (content, why) => {
  const paths = workspace();
  fs.writeFileSync(path.join(paths.root, 'git-deps.json'), content);
  const read = () => readGitDependencies(paths);
  expect(read).toThrow(CheckoutError);
  expect(read).toThrow(new RegExp(`git dependency records can't be read \\(${why}\\)`));
});
