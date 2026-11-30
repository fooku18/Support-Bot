/**
 * Several GitLab checkouts per task workspace. Restored from 79f4c4a
 * (checkouts.ts): this is the clone half for explore; commands, verification
 * records and their tree digests return with the sandbox.
 *
 * Layout (inside the thread's storage allocation):
 *
 *   workspaces/<id>/checkouts/<project-slug>/   one clone per project (task branch)
 *   workspaces/<id>/checkouts.json              checkout records (this module)
 *
 * The slug is the canonical project path with `/` → `__`. A thread may clone
 * any project the GitLab token can read; identity (numeric ID, canonical
 * path, default branch) always comes from GitLab's `get_project` answer.
 *
 * Adaptations: two project paths can share a slug (`a/b__c`, `a__b/c`), so a
 * slug another project already holds gets the project ID appended. Clones of
 * one workspace run one at a time, and each clones into `tmp/` first and is
 * renamed into `checkouts/` complete, so the read tools never see a partial
 * clone and a concurrent call never removes one.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { StageLogger } from '../../infrastructure/logger.js';
import {
  parseProjectRef,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import {
  hintProjectPaths,
  type GitlabNormalizedResult,
} from '../../integrations/gitlab/gitlab-rest-adapter.js';
import {
  checkoutSlug,
  identityFromProject,
  taskBranchName,
  validateTargetBranch,
} from './gitlab-policy.js';
import { cloneApprovedProject } from './publisher.js';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';

export const CHECKOUTS_STATE_VERSION = 1;

export interface CheckoutRecord {
  /** Canonical `path_with_namespace`. */
  project: string;
  projectId: number;
  slug: string;
  defaultBranch: string;
  /** Branch the clone started from; the default merge-request target. */
  baseBranch: string;
  taskBranch: string;
  baseCommit: string;
  webUrl: string | null;
  clonedAtMs: number;
}

interface CheckoutsState {
  version: typeof CHECKOUTS_STATE_VERSION;
  checkouts: CheckoutRecord[];
}

/** Serializes changes to one workspace's checkouts within this process. */
const workspaceLocks = new Map<string, Promise<unknown>>();

export async function withCheckoutsLock<T>(paths: WorkspacePaths, work: () => Promise<T>) {
  const previous = workspaceLocks.get(paths.root) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(work);
  const settled = current.catch(() => {});
  workspaceLocks.set(paths.root, settled);
  try {
    return await current;
  } finally {
    if (workspaceLocks.get(paths.root) === settled) workspaceLocks.delete(paths.root);
  }
}

/** The project's slug, or with its ID appended when another project holds it. */
function freeSlug(checkouts: CheckoutRecord[], canonicalPath: string, projectId: number): string {
  let slug = checkoutSlug(canonicalPath);
  while (checkouts.some((entry) => entry.slug === slug && entry.projectId !== projectId))
    slug = `${slug}--${projectId}`;
  return slug;
}

export class CheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckoutError';
  }
}

function stateFile(paths: WorkspacePaths): string {
  return path.join(paths.root, 'checkouts.json');
}

export function readCheckouts(paths: WorkspacePaths): CheckoutRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(paths), 'utf8')) as Partial<CheckoutsState>;
    if (parsed.version !== CHECKOUTS_STATE_VERSION || !Array.isArray(parsed.checkouts)) return [];
    return parsed.checkouts;
  } catch {
    return [];
  }
}

function writeCheckouts(paths: WorkspacePaths, checkouts: CheckoutRecord[]): void {
  const file = stateFile(paths);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.writing`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify({ version: CHECKOUTS_STATE_VERSION, checkouts } satisfies CheckoutsState),
    );
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * Finds the checkout a tool call addresses: by project path (any case), ID,
 * or slug; without `project` the only checkout. Ambiguity and unknown
 * projects are explicit errors naming the cloned projects.
 */
export function resolveCheckout(checkouts: CheckoutRecord[], project: unknown): CheckoutRecord {
  const cloned = checkouts.map((entry) => entry.project).join(', ') || 'none';
  if (project === undefined || project === null || project === '') {
    if (checkouts.length === 1) return checkouts[0] as CheckoutRecord;
    if (checkouts.length === 0)
      throw new CheckoutError('no repository is cloned yet: call clone_repository first');
    throw new CheckoutError(
      `several repositories are cloned (${cloned}); pass project to choose one`,
    );
  }
  const wanted = typeof project === 'number' ? String(project) : String(project).trim();
  const match = checkouts.find(
    (entry) =>
      String(entry.projectId) === wanted ||
      entry.project.toLowerCase() === wanted.toLowerCase() ||
      entry.slug === wanted,
  );
  if (match === undefined) {
    throw new CheckoutError(
      `${wanted.slice(0, 120)} is not cloned in this task (cloned: ${cloned}); call clone_repository first`,
    );
  }
  return match;
}

export interface CommandOutcome {
  ok: boolean;
  output: string;
  evidence: string;
}

export type TrustedGitlab = (validated: ValidatedGitlabArgs) => Promise<GitlabNormalizedResult>;

export interface CheckoutManagerOptions {
  paths: WorkspacePaths;
  workspaceId: string;
  gitlabHost: string;
  gitlabToken: string;
  gitlab: TrustedGitlab;
  log: StageLogger;
  signal?: AbortSignal;
  /** Deterministic tests only (loopback GITLAB_HOST): local clone transport. */
  transportUrl?: (canonicalPath: string) => string;
}

/** Clone and lookup for a workspace's GitLab checkouts. */
export class CheckoutManager {
  constructor(private readonly options: CheckoutManagerOptions) {}

  list(): CheckoutRecord[] {
    return readCheckouts(this.options.paths);
  }

  private update(record: CheckoutRecord): void {
    const all = this.list().filter((entry) => entry.projectId !== record.projectId);
    all.push(record);
    all.sort((a, b) => a.clonedAtMs - b.clonedAtMs);
    writeCheckouts(this.options.paths, all);
  }

  /**
   * Removes the checkouts whose project the current GitLab binding can no
   * longer read (`get_project` by ID fails for any reason), before a run's
   * read tools see them. Returns the removed projects.
   */
  prune(): Promise<string[]> {
    return withCheckoutsLock(this.options.paths, async () => {
      const kept: CheckoutRecord[] = [];
      const removed: string[] = [];
      for (const record of this.list()) {
        let readable = false;
        try {
          const lookup = await this.options.gitlab({
            kind: 'get_project',
            project: String(record.projectId),
          });
          readable = lookup.ok && (lookup.data as { id?: unknown } | null)?.id === record.projectId;
        } catch {
          // Unreadable for this run: removed (it can be cloned again). An
          // aborted run stops without touching the checkouts.
          this.options.signal?.throwIfAborted();
        }
        if (readable) kept.push(record);
        else {
          fs.rmSync(path.join(this.options.paths.checkouts, record.slug), {
            recursive: true,
            force: true,
          });
          removed.push(record.project);
        }
      }
      if (removed.length > 0) {
        writeCheckouts(this.options.paths, kept);
        this.options.log.info(`checkouts pruned count=${removed.length}`);
      }
      return removed;
    });
  }

  resolve(project: unknown): CheckoutRecord {
    return resolveCheckout(this.list(), project);
  }

  /**
   * Clones a project (identity from GitLab) onto the task branch. Re-cloning
   * an existing checkout is a no-op that reports its state.
   */
  clone(project: unknown, ref?: unknown): Promise<CommandOutcome> {
    return withCheckoutsLock(this.options.paths, () => this.cloneLocked(project, ref));
  }

  private async cloneLocked(project: unknown, ref?: unknown): Promise<CommandOutcome> {
    const reference = parseProjectRef(project, 'clone_repository');
    const lookup = await hintProjectPaths(
      await this.options.gitlab({ kind: 'get_project', project: reference }),
      this.options.gitlab,
    );
    if (!lookup.ok) {
      throw new CheckoutError(
        `GitLab project ${reference.slice(0, 120)} is not readable: [${lookup.errorCategory ?? 'upstream'}] ${lookup.error ?? 'lookup failed'}`,
      );
    }
    const data = lookup.data as Record<string, unknown>;
    const existing = this.list().find((entry) => entry.projectId === data.id);
    if (existing !== undefined) {
      return {
        ok: true,
        output: this.describe(existing, 'already cloned'),
        evidence: `${existing.project}@${existing.baseCommit.slice(0, 12)}`,
      };
    }
    const defaultBranch = typeof data.default_branch === 'string' ? data.default_branch : '';
    let baseBranch: string;
    if (ref !== undefined && ref !== null && ref !== '') {
      if (typeof ref !== 'string') throw new CheckoutError('ref must be a branch name');
      baseBranch = validateTargetBranch(ref);
    } else {
      if (defaultBranch.length === 0)
        throw new CheckoutError('the project has no default branch (empty repository?)');
      baseBranch = defaultBranch;
    }
    const identity = identityFromProject(
      this.options.gitlabHost,
      { id: data.id, path_with_namespace: data.path_with_namespace },
      baseBranch,
      this.options.transportUrl,
    );
    const slug = freeSlug(this.list(), identity.canonicalPath, identity.projectId);
    const dir = path.join(this.options.paths.checkouts, slug);
    const staging = path.join(this.options.paths.tmp, `clone-${slug}`);
    // A directory without a record is an interrupted clone: never retained work.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
    const taskBranch = taskBranchName(this.options.workspaceId);
    let cloned: { baseCommit: string };
    try {
      cloned = await cloneApprovedProject({
        identity,
        token: this.options.gitlabToken,
        checkoutDir: staging,
        taskBranch,
        signal: this.options.signal,
      });
      fs.mkdirSync(this.options.paths.checkouts, { recursive: true });
      fs.renameSync(staging, dir);
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
      const nospace = err instanceof Error && /ENOSPC|No space left/i.test(err.message);
      throw new CheckoutError(
        nospace
          ? `the thread's storage is full while cloning ${identity.canonicalPath}; start a new thread`
          : `clone of ${identity.canonicalPath} (${baseBranch}) failed: ${err instanceof Error ? err.message.slice(0, 200) : 'git failed'}`,
      );
    }
    const record: CheckoutRecord = {
      project: identity.canonicalPath,
      projectId: identity.projectId,
      slug,
      defaultBranch: defaultBranch || baseBranch,
      baseBranch,
      taskBranch,
      baseCommit: cloned.baseCommit,
      webUrl: typeof data.web_url === 'string' ? data.web_url : null,
      clonedAtMs: Date.now(),
    };
    this.update(record);
    this.options.log.info(
      `checkout cloned project=${record.project} id=${record.projectId} base=${record.baseCommit.slice(0, 12)} branch=${taskBranch}`,
    );
    return {
      ok: true,
      output: this.describe(record, 'cloned'),
      evidence: `${record.project}@${record.baseCommit.slice(0, 12)}`,
    };
  }

  private describe(record: CheckoutRecord, verb: string): string {
    return (
      `${verb} ${record.project} (project ${record.projectId}) into ${record.slug}/ ` +
      `from ${record.baseBranch} at ${record.baseCommit.slice(0, 12)} ` +
      `(default branch ${record.defaultBranch}). Read its files under ${record.slug}/.`
    );
  }
}
