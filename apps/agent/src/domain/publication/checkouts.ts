/**
 * Several GitLab checkouts per task workspace. Restored from 79f4c4a
 * (checkouts.ts): the clone half serves explore and the sandbox's mirror;
 * commands and verification records run through a `CommandExecutor` (the
 * sandbox session's remote executor) and bind a verification to the
 * mirror's tree digest after the command's changes were mirrored.
 *
 * Layout (inside the thread's storage allocation):
 *
 *   <root>/checkouts/<project-slug>/   one clone per project (task branch)
 *   <root>/checkouts.json              checkout records (this module)
 *
 * `<root>` is the thread workspace `workspaces/<id>/`; explore uses its own
 * `workspaces/<id>/explore/` (`explorePaths` in mastra/tools/coding.ts).
 *
 * The slug is the canonical project path with `/` → `__`. A thread may clone
 * any project the GitLab token can read; identity (numeric ID, canonical
 * path, default branch) always comes from GitLab's `get_project` answer.
 *
 * Adaptations: two project paths can share a slug (`a/b__c`, `a__b/c`), so a
 * slug another project already holds gets the project ID appended. Clones of
 * one workspace run one at a time, and each clones into `tmp/` first and is
 * renamed into `checkouts/` complete, so the read tools never see a partial
 * clone and a concurrent call never removes one; a clone whose record can't
 * be written is removed again. Explore empties the checkouts at the start of
 * every run (`resetCheckouts` in mastra/tools/coding.ts).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ToolFailureClass } from '../../contracts/protocol.js';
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
import { buildCandidateManifestAsync, type WorkExecResult } from './candidate-manifest.js';
import type { TransferPolicy } from '../../../../tree-transfer/src/transfer.js';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';
import { createRecordFile, sandboxWorkspaceEstablished } from '../sandbox/workspace-records.js';

export const CHECKOUTS_STATE_VERSION = 1;

export interface VerificationReplacement {
  command: string;
  reason: string;
}

/** One declared verification command and its latest result for a checkout. */
export interface VerificationRecord {
  command: string;
  /** Retained evidence of an explicit replacement; never an active requirement. */
  supersededBy?: VerificationReplacement & { treeDigest: string; runSeq: number; atMs: number };
  status: 'passed' | 'failed' | 'timed_out' | 'not_run';
  exitCode: number | null;
  /** The mirror's tree digest after the command (and its mirrored changes). */
  treeDigest: string;
  /** Why a command that exited 0 still failed (its changes were not mirrored). */
  reason?: string | null;
  durationMs: number;
  runSeq: number;
  atMs: number;
}

/** Historical failures remain inspectable but cannot satisfy or block active requirements. */
export function activeVerifications(record: CheckoutRecord): VerificationRecord[] {
  return record.verifications.filter((entry) => entry.supersededBy === undefined);
}

export interface CheckoutRecord {
  /**
   * The normalized GITLAB_HOST it was cloned from: a project ID and path are
   * only unique on one instance, so a re-check compares the host first.
   */
  host: string;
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
  verifications: VerificationRecord[];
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

/** Longest slug kept as is: with a collision suffix it stays below 255 bytes. */
const MAX_SLUG = 200;

/**
 * The project's slug, or with its ID appended when another project holds it.
 * A slug above `MAX_SLUG` (GitLab paths are ASCII) is cut and gets the ID, so
 * every checkout name fits one file name component.
 */
function freeSlug(checkouts: CheckoutRecord[], canonicalPath: string, projectId: number): string {
  let slug = checkoutSlug(canonicalPath);
  if (slug.length > MAX_SLUG) slug = `${slug.slice(0, MAX_SLUG - 22)}--${projectId}`;
  while (checkouts.some((entry) => entry.slug === slug && entry.projectId !== projectId))
    slug = `${slug}--${projectId}`;
  return slug;
}

export class CheckoutError extends Error {
  /**
   * A refusal before anything ran that the model can correct at once (e.g. a
   * wrong cwd): the call does not count against the run's tool-call limit.
   */
  readonly uncounted: boolean;
  constructor(message: string, options: { uncounted?: boolean } = {}) {
    super(message);
    this.name = 'CheckoutError';
    this.uncounted = options.uncounted === true;
  }
}

function stateFile(paths: WorkspacePaths): string {
  return path.join(paths.root, 'checkouts.json');
}

/**
 * The workspace's checkout records: none without `checkouts.json`, unless
 * sandbox mode has used the workspace (`workspace-records.ts`): there the
 * file was created empty first, so its absence is a loss and throws. A file
 * that exists but can't be read (damaged, another version, a record without
 * its slug, path or ID) fails closed too: it throws instead of answering an
 * empty list, so no caller mistakes it for a workspace without checkouts.
 */
export function readCheckouts(paths: WorkspacePaths): CheckoutRecord[] {
  const unreadable = (why: string) =>
    new CheckoutError(
      `this thread's checkout records can't be read (${why}), so its checkouts can't be used. Tell the user; a new thread starts from scratch.`,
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
  let parsed: Partial<CheckoutsState>;
  try {
    parsed = JSON.parse(raw) as Partial<CheckoutsState>;
  } catch {
    throw unreadable('not JSON');
  }
  if (parsed.version !== CHECKOUTS_STATE_VERSION || !Array.isArray(parsed.checkouts))
    throw unreadable('an unknown format');
  for (const record of parsed.checkouts as unknown[]) {
    const entry = record as Partial<CheckoutRecord> | null;
    if (
      typeof entry?.slug !== 'string' ||
      entry.slug === '' ||
      typeof entry.host !== 'string' ||
      typeof entry.project !== 'string' ||
      !Number.isSafeInteger(entry.projectId) ||
      !Array.isArray(entry.verifications)
    )
      throw unreadable('an incomplete record');
  }
  return parsed.checkouts;
}

/** Sandbox mode's initialization: an empty `checkouts.json` unless one exists. */
export function createCheckoutRecords(paths: WorkspacePaths): void {
  createRecordFile(
    stateFile(paths),
    JSON.stringify({ version: CHECKOUTS_STATE_VERSION, checkouts: [] } satisfies CheckoutsState),
  );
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

export function findCheckout<T extends Pick<CheckoutRecord, 'project' | 'projectId' | 'slug'>>(
  checkouts: readonly T[],
  project: unknown,
): T | undefined {
  const wanted = typeof project === 'number' ? String(project) : String(project).trim();
  return checkouts.find(
    (entry) =>
      String(entry.projectId) === wanted ||
      entry.project.toLowerCase() === wanted.toLowerCase() ||
      entry.slug === wanted,
  );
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
  const match = findCheckout(checkouts, project);
  if (match === undefined) {
    throw new CheckoutError(
      `${String(project).trim().slice(0, 120)} is not cloned in this task (cloned: ${cloned}); call clone_repository first`,
    );
  }
  return match;
}

/** Tree digest of a checkout (content manifest, `.git` excluded). */
export async function checkoutDigest(dir: string, transfer: TransferPolicy): Promise<string> {
  return (await buildCandidateManifestAsync(dir, transfer)).digest;
}

/**
 * Publication readiness of a checkout at its current tree: every declared
 * verification command must have passed at exactly this tree.
 */
export function verificationReadiness(
  record: CheckoutRecord,
  digest: string,
): { ready: boolean; detail: string } {
  if (activeVerifications(record).length === 0) {
    return {
      ready: false,
      detail: `${record.project} has no verification: run the repository's own test/lint commands with verify first`,
    };
  }
  const problems: string[] = [];
  for (const entry of activeVerifications(record)) {
    const command = entry.command.slice(0, 120);
    if (entry.status !== 'passed')
      problems.push(
        `\`${command}\` ${entry.status}${entry.reason ? ` (${entry.reason.slice(0, 200)})` : ''}`,
      );
    else if (entry.treeDigest !== digest)
      problems.push(`\`${command}\` passed on an older tree (re-run it)`);
  }
  if (problems.length > 0) {
    return {
      ready: false,
      detail: `${record.project} is not verified at its current tree: ${problems.join('; ')}`,
    };
  }
  return { ready: true, detail: `${record.project} verified` };
}

/** Summary used for the completion's verification field. */
export function verificationSummary(
  records: CheckoutRecord[],
  digests: Map<string, string>,
): {
  status: 'passed' | 'failed' | 'timed_out' | 'not_run';
  command: string;
  exitCode: number | null;
  durationMs: number;
} {
  const relevant = records.filter((record) => digests.has(record.slug));
  if (
    relevant.length === 0 ||
    relevant.every((record) => activeVerifications(record).length === 0)
  ) {
    return { status: 'not_run', command: 'repository verification', exitCode: null, durationMs: 0 };
  }
  let status: 'passed' | 'failed' | 'timed_out' | 'not_run' = 'passed';
  let exitCode: number | null = 0;
  let durationMs = 0;
  const commands: string[] = [];
  for (const record of relevant) {
    const readiness = verificationReadiness(record, digests.get(record.slug) ?? '');
    for (const entry of activeVerifications(record)) {
      commands.push(`${record.project}: ${entry.command}`);
      durationMs += entry.durationMs;
      if (entry.status !== 'passed' && status === 'passed') {
        status = entry.status;
        exitCode = entry.exitCode;
      }
    }
    if (!readiness.ready && status === 'passed') {
      status = 'not_run';
      exitCode = null;
    }
  }
  return {
    status,
    command: commands.join('; ').slice(0, 256) || 'repository verification',
    exitCode: status === 'passed' ? 0 : exitCode,
    durationMs: Math.min(durationMs, 3_600_000),
  };
}

export interface CommandOutcome {
  ok: boolean;
  output: string;
  evidence: string;
  uncertain?: boolean;
  /** Why a command did not succeed (tool trace). */
  failureClass?: ToolFailureClass;
  /**
   * The command's own output when its process exited non-zero (or was
   * killed, not timed out): decision 89 scans this raw output, never the
   * result text with the command, the mirror's diagnostics or the
   * verification line. Absent after exit 0, also when a refused mirror made
   * the verification fail.
   */
  failedOutput?: string;
}

/** The raw output of a command whose process failed (`CommandOutcome.failedOutput`). */
function failedOutput(result: WorkExecResult): { failedOutput?: string } {
  return result.status !== 'timed_out' && result.exitCode !== 0
    ? { failedOutput: result.output }
    : {};
}

/** A finished command's failure class: none on exit 0, `timeout`, else `exit`. */
export function commandFailureClass(
  status: string,
  exitCode: number | null,
): { failureClass?: ToolFailureClass } {
  if (status === 'timed_out') return { failureClass: 'timeout' };
  if (status === 'completed' && exitCode === 0) return {};
  return { failureClass: 'exit' };
}

/**
 * Where commands run: the sandbox session's remote executor. `run` runs the
 * command to its end (bounded by `timeoutMs`), then mirrors the changes of
 * every checkout and answers this checkout's mirror digest; `refused` says
 * why this checkout's changes were not mirrored (the mirror then keeps its
 * last accepted state and `digest` is that state's).
 */
export interface CommandExecutor {
  run(input: {
    record: CheckoutRecord;
    command: string;
    /** Relative to the checkout; validated lexically before. */
    cwd?: string;
    beforeStart?: () => (() => void) | undefined;
    timeoutMs: number;
  }): Promise<{
    result: WorkExecResult;
    digest: string;
    refused: string | null;
    notes: string;
    synced: { digests: Record<string, string>; refused: Record<string, string> };
  }>;
  /** The checkout's mirror digest now (its last accepted state). */
  digest(record: CheckoutRecord): Promise<string>;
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
  /** Commands (`exec`, `verify`): the sandbox's remote executor; absent in explore. */
  executor?: CommandExecutor;
  /** The run's sequence number, recorded with each verification. */
  runSeq?: number;
}

/** A cwd relative to the checkout without `..`, `.git` or an absolute path; '' is the root. */
export function relativeCwd(cwd: string | undefined): string | null {
  if (cwd === undefined) return '';
  const trimmed = cwd.replace(/\/+$/, '');
  if (trimmed === '' || trimmed === '.') return '';
  if (trimmed.startsWith('/') || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  const parts = trimmed.split('/').filter((part) => part !== '.' && part !== '');
  if (parts.some((part) => part === '..' || part.toLowerCase() === '.git')) return null;
  return parts.join('/');
}

/** Clone, commands and verification for a workspace's GitLab checkouts. */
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

  resolve(project: unknown): CheckoutRecord {
    return resolveCheckout(this.list(), project);
  }

  /**
   * Clones a project (identity from GitLab) onto the task branch. Re-cloning
   * an existing checkout is a no-op that reports its state.
   */
  async clone(project: unknown, ref?: unknown): Promise<CommandOutcome> {
    return (await this.cloneRecord(project, ref)).outcome;
  }

  /** `clone`, with the record of the (new or existing) checkout. */
  cloneRecord(
    project: unknown,
    ref?: unknown,
  ): Promise<{ outcome: CommandOutcome; record: CheckoutRecord }> {
    return withCheckoutsLock(this.options.paths, () => this.cloneLocked(project, ref));
  }

  private async cloneLocked(
    project: unknown,
    ref?: unknown,
  ): Promise<{ outcome: CommandOutcome; record: CheckoutRecord }> {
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
        outcome: {
          ok: true,
          output: this.describe(existing, 'already cloned'),
          evidence: `${existing.project}@${existing.baseCommit.slice(0, 12)}`,
        },
        record: existing,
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
    // Named by the project ID, so a long path never makes it too long.
    const staging = path.join(this.options.paths.tmp, `clone-${identity.projectId}`);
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
      host: identity.host,
      project: identity.canonicalPath,
      projectId: identity.projectId,
      slug,
      defaultBranch,
      baseBranch,
      taskBranch,
      baseCommit: cloned.baseCommit,
      webUrl: typeof data.web_url === 'string' ? data.web_url : null,
      clonedAtMs: Date.now(),
      verifications: [],
    };
    try {
      this.update(record);
    } catch (err) {
      // No record, no readable clone: the read tools never see an unrecorded one.
      fs.rmSync(dir, { recursive: true, force: true });
      throw new CheckoutError(
        `clone of ${identity.canonicalPath} could not be recorded: ${err instanceof Error ? err.name : 'error'}`,
      );
    }
    this.options.log.info(
      `checkout cloned project=${record.project} id=${record.projectId} base=${record.baseCommit.slice(0, 12)} branch=${taskBranch}`,
    );
    return {
      outcome: {
        ok: true,
        output: this.describe(record, 'cloned'),
        evidence: `${record.project}@${record.baseCommit.slice(0, 12)}`,
      },
      record,
    };
  }

  private describe(record: CheckoutRecord, verb: string): string {
    return (
      `${verb} ${record.project} (project ${record.projectId}) into ${record.slug}/ ` +
      `from ${record.baseBranch} at ${record.baseCommit.slice(0, 12)} ` +
      `(default branch ${record.defaultBranch || 'unknown'}). Read its files under ${record.slug}/.`
    );
  }

  private executor(): CommandExecutor {
    if (this.options.executor === undefined)
      throw new CheckoutError('commands run only in the coding sandbox');
    return this.options.executor;
  }

  /** A cwd must stay inside the checkout; the executor checks that it is a directory. */
  private cwd(record: CheckoutRecord, cwd: string | undefined): string | undefined {
    const relative = relativeCwd(cwd);
    if (relative === null)
      throw new CheckoutError(
        `cwd "${String(cwd).slice(0, 120)}" is not a directory of ${record.project}; cwd is relative to its checkout ${record.slug}/ (no "..", ".git" or absolute path). This refusal did not count as a tool call.`,
        { uncounted: true },
      );
    return relative === '' ? undefined : relative;
  }

  async exec(args: {
    project?: unknown;
    command: string;
    cwd?: string;
    timeoutMs: number;
  }): Promise<CommandOutcome> {
    const record = this.resolve(args.project);
    const cwd = this.cwd(record, args.cwd);
    const { result, refused, notes } = await this.executor().run({
      record,
      command: args.command,
      cwd,
      timeoutMs: args.timeoutMs,
    });
    if (result.status === 'not_run') {
      throw new CheckoutError(`the sandbox refused the command: ${result.output.slice(0, 200)}`);
    }
    const mirrored = refused === null ? '' : `\n[changes not mirrored: ${refused}]`;
    return {
      ok: result.status === 'completed' && result.exitCode === 0,
      output: `${result.output}${mirrored}${notes}`,
      evidence: `${record.project} exit=${result.exitCode ?? 'n/a'}${result.status === 'timed_out' ? ' timed_out' : ''}`,
      uncertain: result.status === 'timed_out',
      ...commandFailureClass(result.status, result.exitCode),
      ...failedOutput(result),
    };
  }

  /**
   * Runs the acceptance case's command in `project` and answers its outcome
   * with the revision of every participating checkout once it ended (the
   * base commit and the mirror's digest after the command's changes were
   * mirrored). Recording it is the caller's.
   */
  async acceptance(args: {
    project?: unknown;
    command: string;
    cwd?: string;
    timeoutMs: number;
    beforeStart?: () => (() => void) | undefined;
    participants: CheckoutRecord[];
  }): Promise<
    | { mirrorRefusal: string; failedOutput?: string }
    | {
        outcome: CommandOutcome;
        status: 'passed' | 'failed' | 'timed_out';
        exitCode: number | null;
        record: CheckoutRecord;
        cwd: string | null;
        revisions: Array<{ slug: string; project: string; baseCommit: string; treeDigest: string }>;
      }
  > {
    const record = this.resolve(args.project);
    const cwd = this.cwd(record, args.cwd);
    const executor = this.executor();
    const { result, synced, refused, notes } = await executor.run({
      record,
      command: args.command,
      cwd,
      beforeStart: args.beforeStart,
      timeoutMs: args.timeoutMs,
    });
    if (result.status === 'not_run')
      throw new CheckoutError(`the sandbox refused the command: ${result.output.slice(0, 200)}`);
    for (const participant of args.participants) {
      if (!synced.digests[participant.slug])
        return {
          ...failedOutput(result),
          mirrorRefusal:
            synced.refused[participant.slug] ??
            `no synchronized revision for ${participant.project}`,
        };
    }
    const status =
      result.status === 'timed_out'
        ? ('timed_out' as const)
        : result.status === 'completed' && result.exitCode === 0
          ? ('passed' as const)
          : ('failed' as const);
    const revisions = [];
    for (const participant of [...args.participants].sort((a, b) => a.slug.localeCompare(b.slug)))
      revisions.push({
        slug: participant.slug,
        project: participant.project,
        baseCommit: participant.baseCommit,
        treeDigest: synced.digests[participant.slug]!,
      });
    const mirrored = refused === null ? '' : `\n[changes not mirrored: ${refused}]`;
    return {
      outcome: {
        ok: status === 'passed',
        output: `${result.output}${mirrored}${notes}`,
        evidence: `${record.project} acceptance exit=${result.exitCode ?? 'n/a'}${result.status === 'timed_out' ? ' timed_out' : ''}`,
        uncertain: false,
        ...commandFailureClass(result.status, result.exitCode),
        ...failedOutput(result),
      },
      status,
      exitCode: result.exitCode,
      record,
      cwd: cwd ?? null,
      revisions,
    };
  }

  /**
   * Runs one declared verification command and records its result against
   * the checkout's mirror digest (after mirroring the command's own changes).
   */
  async verify(args: {
    project?: unknown;
    command: string;
    cwd?: string;
    timeoutMs: number;
    replaces?: VerificationReplacement;
  }): Promise<CommandOutcome> {
    const record = this.resolve(args.project);
    const cwd = this.cwd(record, args.cwd);
    const executor = this.executor();
    const previous =
      args.replaces === undefined
        ? undefined
        : activeVerifications(record).find((entry) => entry.command === args.replaces?.command);
    if (args.replaces !== undefined) {
      if (
        typeof args.replaces.reason !== 'string' ||
        !args.replaces.reason.trim() ||
        args.replaces.reason.length > 240
      )
        throw new CheckoutError('replacement requires a reason of 1–240 characters');
      if (!previous || previous.command === args.command)
        throw new CheckoutError(
          'replacement must name a different active verification in this project',
        );
      if (previous.treeDigest === (await executor.digest(record)))
        throw new CheckoutError(
          'replacement requires a changed tree: fix failing checks instead of retiring them',
        );
    }
    // Never silently evict a requirement (or retained replacement evidence).
    if (
      record.verifications.length >= 20 &&
      !activeVerifications(record).some((entry) => entry.command === args.command)
    )
      throw new CheckoutError('verification record limit reached (20); reuse an existing command');
    const { result, digest, refused, notes } = await executor.run({
      record,
      command: args.command,
      cwd,
      timeoutMs: args.timeoutMs,
    });
    if (result.status === 'not_run') {
      throw new CheckoutError(`the sandbox refused the command: ${result.output.slice(0, 200)}`);
    }
    // A command whose changes were not mirrored never verified this tree.
    const status: VerificationRecord['status'] =
      result.status === 'timed_out'
        ? 'timed_out'
        : result.status === 'completed' && result.exitCode === 0 && refused === null
          ? 'passed'
          : 'failed';
    const reason =
      refused !== null && status === 'failed'
        ? `changes not mirrored: ${refused.slice(0, 300)}`
        : null;
    const runSeq = this.options.runSeq ?? 0;
    // Read, change and write the records under the clone lock: a concurrent clone keeps its record.
    const current = await withCheckoutsLock(this.options.paths, async () => {
      const current = this.resolve(record.projectId);
      if (previous && status === 'passed' && digest !== previous.treeDigest) {
        const retired = activeVerifications(current).find(
          (entry) => entry.command === previous.command,
        );
        if (retired)
          retired.supersededBy = {
            command: args.command,
            reason: args.replaces!.reason.trim(),
            treeDigest: digest,
            runSeq,
            atMs: Date.now(),
          };
      }
      current.verifications = [
        ...current.verifications.filter(
          (entry) => entry.supersededBy !== undefined || entry.command !== args.command,
        ),
        {
          command: args.command,
          status,
          exitCode: result.exitCode,
          treeDigest: digest,
          reason,
          durationMs: result.durationMs,
          runSeq,
          atMs: Date.now(),
        },
      ];
      this.update(current);
      return current;
    });
    const readiness = verificationReadiness(current, digest);
    return {
      ok: status === 'passed',
      output: `${result.output}${notes}\n[verification ${status}: ${args.command.slice(0, 120)} on ${record.project}${reason !== null ? ` (${reason})` : ''}; ${readiness.ready ? 'all declared verification commands pass at this tree' : readiness.detail}]`,
      evidence: `${record.project} verify ${status} exit=${result.exitCode ?? 'n/a'} tree=${digest.slice(0, 12)}`,
      uncertain: false,
      ...(refused !== null && status === 'failed'
        ? { failureClass: 'exit' as const }
        : commandFailureClass(result.status, result.exitCode)),
      ...failedOutput(result),
    };
  }
}
