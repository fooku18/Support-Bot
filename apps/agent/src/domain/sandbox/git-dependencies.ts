/**
 * The git dependencies a thread's sandbox was given (`provide_git_dependency`),
 * recorded in `workspaces/<id>/git-deps.json` before each upload: the trusted
 * origin (GitLab host, project ID, canonical path) of every repository whose
 * history the workspace may hold, so each run re-authorizes them with its
 * current GitLab access, like its checkouts, before it exposes the workspace.
 *
 * The provenance lasts as long as the workspace. A lost sandbox takes the
 * bare repositories in `/workspace/.git-deps` with it, but what a build made
 * from them (generated code, vendored files) can live on in a checkout and
 * so in the mirror, which the next claim gets back; so no claim loss drops a
 * record. A record that outlived a failed upload only costs a re-check.
 *
 * Fails closed like the checkout records: a file that exists but can't be
 * read throws instead of answering "no dependencies", and so does a missing
 * one once sandbox mode has used the workspace (`workspace-records.ts`): the
 * empty inventory is created before anything could be provided, so a missing
 * file is a loss, never a workspace without dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspacePaths } from './workspace-paths.js';
import { CheckoutError } from '../publication/checkouts.js';
import { createRecordFile, sandboxWorkspaceEstablished } from './workspace-records.js';

const STATE_VERSION = 1;

export interface GitDependencyRecord {
  /** The normalized GITLAB_HOST it was cloned from (project IDs are per instance). */
  host: string;
  projectId: number;
  /** Canonical `path_with_namespace`. */
  project: string;
  providedAtMs: number;
}

const stateFile = (paths: WorkspacePaths) => path.join(paths.root, 'git-deps.json');

export function readGitDependencies(paths: WorkspacePaths): GitDependencyRecord[] {
  const unreadable = (why: string) =>
    new CheckoutError(
      `this thread's git dependency records can't be read (${why}), so its workspace can't be used. Tell the user; a new thread starts from scratch.`,
    );
  let raw: string;
  try {
    raw = fs.readFileSync(stateFile(paths), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw unreadable(code ?? 'read failed');
    if (sandboxWorkspaceEstablished(paths)) throw unreadable('the file is missing');
    return [];
  }
  let parsed: { version?: unknown; dependencies?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw unreadable('not JSON');
  }
  // `null`, an array or a scalar: no record of this kind.
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    parsed.version !== STATE_VERSION ||
    !Array.isArray(parsed.dependencies)
  )
    throw unreadable('an unknown format');
  for (const entry of parsed.dependencies as Array<Partial<GitDependencyRecord> | null>)
    if (
      typeof entry?.host !== 'string' ||
      typeof entry.project !== 'string' ||
      !Number.isSafeInteger(entry.projectId)
    )
      throw unreadable('an incomplete record');
  return parsed.dependencies as GitDependencyRecord[];
}

/** Sandbox mode's initialization: an empty inventory unless one exists. */
export function createGitDependencyRecords(paths: WorkspacePaths): void {
  createRecordFile(stateFile(paths), JSON.stringify({ version: STATE_VERSION, dependencies: [] }));
}

function write(paths: WorkspacePaths, dependencies: GitDependencyRecord[]): void {
  const file = stateFile(paths);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.writing`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ version: STATE_VERSION, dependencies }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

/** Records a dependency (replacing an earlier record of it) before it is uploaded. */
export function recordGitDependency(paths: WorkspacePaths, record: GitDependencyRecord): void {
  const others = readGitDependencies(paths).filter(
    (entry) => entry.host !== record.host || entry.projectId !== record.projectId,
  );
  write(paths, [...others, record]);
}
