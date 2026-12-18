/**
 * Publication of one checkout: the verified tree of its mirror becomes a
 * commit on the task branch (`support-agent/<ws16>`), pushed with `git`
 * (`ls-remote` + `--force-with-lease`), and one task merge request per
 * (workspace, project) is found or created through the typed GitLab
 * operations in the tool runtime and updated on follow-ups.
 *
 * Durability (GitLab and the agent share no transaction): the intent
 * (`publication/<slug>.json`) is persisted before remote writes. A retry
 * after a lost push reuses the same commit; a lost MR acknowledgment finds
 * the task MR by source branch plus the `[task:<workspaceId>]` marker
 * before creating one. A merged, closed, or retargeted task MR stops
 * publication with an explicit state. A failure that may have changed
 * GitLab (a push or a write without a definite answer) is `uncertain`: its
 * receipt is never replayed (`publication-record.ts`).
 *
 * Restored from 79f4c4a (publish-project.ts). Adaptations:
 * - What is published is the checkout's mirror (`domain/sandbox/mirror.ts`),
 *   captured under the mirror's lock (`mirrorLock`) so no sync changes a
 *   byte between the verification check and the copy; the copy's digest
 *   must equal the verified digest.
 * - Media (PNG, MP4) the sandbox's screenshot and video tools kept are
 *   fetched and checked before any remote write, uploaded with
 *   `upload_project_file` to the task MR's project only after the receipt is
 *   written, and their Markdown goes into the bot section.
 * - The model's description lives in the bot section, so follow-ups update
 *   it, and a follow-up updates the title while it is still the agent's.
 *   The update sends only the section: the tool runtime puts it into the
 *   description it reads whole and unredacted, so a person's text around it
 *   is never cut or rewritten.
 * - Once GitLab acknowledged a merge request write, an answer that doesn't
 *   match or a final branch check that fails is uncertain, never replayed.
 * - No completed-publication shortcut and no per-checkout publication
 *   record: an unchanged tree reuses the task branch's head (no push), and
 *   the intent journal is the workspace's publication record.
 * - The staging repository lives in the workspace
 *   (`publication/staging/<slug>/run-<seq>`); earlier runs' are removed.
 */

import type { ComparisonAnchor } from './ci-watch.js';
import type { PublicationPhases } from './publication-phases.js';
import type { AcceptanceVerdict } from '../sandbox/acceptance.js';
import fs from 'node:fs';
import path from 'node:path';
import type { StageLogger } from '../../infrastructure/logger.js';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import {
  GitlabOperationError,
  isDraftMergeRequest,
  validateGitlabOperation,
  withoutDraftPrefix,
  type ValidatedGitlabArgs,
} from '../../integrations/gitlab/gitlab-operations.js';
import type { GitlabNormalizedResult } from '../../integrations/gitlab/gitlab-rest-adapter.js';
import {
  BOT_END,
  BOT_START,
  neutralizeMarkers,
  publicationMarker,
  PIPELINE_RUNNING_LINE,
  OPEN_ITEMS_LINE,
} from '../../integrations/gitlab/mr-bot-section.js';
import type { WorkspacePaths } from '../sandbox/workspace-paths.js';
import { buildCandidateManifestAsync } from './candidate-manifest.js';
import { candidateScopeForProject, captureCandidate, dropCandidates } from './candidate-store.js';
import {
  activeVerifications,
  CheckoutError,
  ciJobFailure,
  preexistingAt,
  readCheckouts,
  refuseUnverified,
  type CheckoutManager,
  type CheckoutRecord,
  type TrustedGitlab,
  type VerificationRecord,
} from './checkouts.js';
import { checkoutCiJobs, ciEvidence } from './ci-jobs.js';
import { readGitDependencies } from '../sandbox/git-dependencies.js';
import { identityFromProject, taskBranchName, validateTargetBranch } from './gitlab-policy.js';
import { resolveWithin } from './guard.js';
import { firstProjectWithoutAccess } from './mentions.js';
import { readPublicationItems, type PublicationItem } from './requirements.js';
import type { PublishRecord } from './publication-record.js';
import {
  buildStagingCommit,
  listIntents,
  lsRemoteHead,
  pushTaskBranch,
  readIntent,
  snapshotTreeHash,
  writeIntent,
  PublisherError,
  type CommitIdentity,
  type GitBrokerTarget,
  type PublicationAssignment,
  type PublicationIntent,
} from './publisher.js';

/** Most media files one publication attaches. */
export const MAX_PUBLISH_MEDIA = 4;
/** Longest model description of a task MR (its bot section must stay readable whole). */
export const MAX_PUBLISH_DESCRIPTION = 8000;
/** Longest model title (a draft's MR title adds GitLab's `Draft: ` prefix). */
export const MAX_PUBLISH_TITLE = 240;

/** One media file fetched from the sandbox for the task MR. */
export interface MediaFile {
  name: string;
  content: Buffer;
  /** Shown before it in the description (the acceptance case's Before and After). */
  label?: string;
}

/**
 * The acceptance case's check of a checkout's tree (`acceptanceVerdict`),
 * called under the mirror's lock with the digest being published.
 */
export type AcceptanceCheck = (
  record: CheckoutRecord,
  digest: string,
) => Promise<AcceptanceVerdict>;

/**
 * A trusted GitLab call that was refused before it was sent (the tool
 * runtime's `not_run`): it changed nothing, so it is never uncertain.
 */
export class GitlabNotSentError extends Error {
  constructor(
    message: string,
    readonly final = false,
  ) {
    super(message);
    this.name = 'GitlabNotSentError';
  }
}

export interface PublishProjectOptions {
  paths: WorkspacePaths;
  storageDir: string;
  workspaceId: string;
  gitlabHost: string;
  /** Remote Git goes through the CLI runtime's Git broker (no GitLab credential here). */
  gitBroker: GitBrokerTarget;
  gitlab: TrustedGitlab;
  /** The run's GitLab assignment, recorded in the intent for the task-completion sweep. */
  assignment: PublicationAssignment;
  /** The workspace's checkout records (the mirror's). */
  checkouts: CheckoutManager;
  run: { runId: string; runSeq: number };
  /** Redacts deployment secrets from model-written text before it reaches GitLab. */
  redact(text: string): string;
  log: StageLogger;
  signal?: AbortSignal;
  authorize?(): Promise<void>;
  /** Runs `work` while no sync can change a mirror of this workspace. */
  mirrorLock<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The media to attach (the model's, then the acceptance case's labelled
   * recordings), fetched after the tree is captured and before any remote
   * write.
   */
  fetchMedia?(acceptance: AcceptanceVerdict | null): Promise<MediaFile[]>;
  /** The acceptance case's evidence check; its refusal stops publication before any remote write. */
  acceptance?: AcceptanceCheck;
  phases: PublicationPhases;
  begin?(items: PublicationItem[], target: ComparisonAnchor): void;
  /** Persists the run's `uncertain` receipt; called before the first remote effect. */
  beforeRemote?(publicationId: string): Promise<void>;
  draft?: boolean;
  /**
   * A mention run (`CODING_MR_MENTIONS=on`): a ready merge request stays
   * ready, also with open publication items; a draft stays a draft.
   */
  keepReady?: boolean;
  /** Deterministic tests only (loopback GITLAB_HOST): local push transport. */
  transportUrl?: (canonicalPath: string) => string;
}

interface MrData {
  iid: number;
  project_id: number;
  web_url: string;
  source_branch: string;
  target_branch: string;
  /** Both the checkout's project: a fork's MR shows another repository's changes. */
  source_project_id: number;
  target_project_id: number;
  state: string;
  title: string;
  draft: boolean;
  description: string;
  /**
   * GitLab's read cut the description (12,000 characters): a marker beyond
   * the cut isn't visible here. The tool runtime checks it on the whole
   * description before an update.
   */
  truncated: boolean;
}

function asMr(data: unknown): MrData {
  const record = (data ?? {}) as Record<string, unknown>;
  if (
    !Number.isSafeInteger(record.iid) ||
    Number(record.iid) <= 0 ||
    !Number.isSafeInteger(record.project_id) ||
    Number(record.project_id) <= 0 ||
    typeof record.web_url !== 'string' ||
    typeof record.source_branch !== 'string' ||
    typeof record.target_branch !== 'string' ||
    !Number.isSafeInteger(record.source_project_id) ||
    !Number.isSafeInteger(record.target_project_id) ||
    typeof record.state !== 'string'
  ) {
    throw new PublisherError('GitLab returned an unreadable merge request', true);
  }
  return {
    iid: record.iid as number,
    project_id: record.project_id as number,
    web_url: record.web_url,
    source_branch: record.source_branch,
    target_branch: record.target_branch,
    source_project_id: record.source_project_id as number,
    target_project_id: record.target_project_id as number,
    state: record.state,
    title: typeof record.title === 'string' ? record.title : '',
    draft: isDraftMergeRequest(record),
    description: typeof record.description === 'string' ? record.description : '',
    truncated: record.description_truncated === true,
  };
}

async function read(
  gitlab: TrustedGitlab,
  operation: string,
  args: Record<string, unknown>,
): Promise<GitlabNormalizedResult> {
  return gitlab(validateGitlabOperation(operation, args));
}

/**
 * A GitLab write: a failed answer without a definite refusal, or no answer
 * at all, is uncertain (it may have reached GitLab; never resent).
 */
async function write(
  gitlab: TrustedGitlab,
  validated: ValidatedGitlabArgs,
  what: string,
  phases: PublicationPhases,
  target?: MrData,
): Promise<GitlabNormalizedResult> {
  const mrEffect: 'draft' | 'restore' | 'update' =
    validated.kind === 'mark_merge_request_draft'
      ? 'draft'
      : validated.kind === 'mark_merge_request_ready'
        ? 'restore'
        : 'update';
  const effect =
    validated.kind === 'upload_project_file'
      ? { kind: 'upload' as const, name: validated.file_name }
      : target
        ? { kind: mrEffect, mr: { iid: target.iid, url: target.web_url } }
        : { kind: 'create' as const };
  phases.sent(effect);
  let result: GitlabNormalizedResult;
  try {
    result = await gitlab(validated);
  } catch (err) {
    if (err instanceof GitlabNotSentError) {
      phases.settle('refused');
      throw new PublisherError(`${what} refused: ${err.message.slice(0, 300)}`, true);
    }
    throw new PublisherError(
      `${what} outcome uncertain: ${err instanceof Error ? err.message.slice(0, 200) : 'no answer'}`,
      false,
      null,
      true,
    );
  }
  if (!result.ok && result.uncertain === true)
    throw new PublisherError(
      `${what} outcome uncertain: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'no definite answer'}`,
      false,
      result.detail ?? null,
      true,
    );
  if (!result.ok) phases.settle('refused');
  return result;
}

function requireOk(
  result: GitlabNormalizedResult,
  what: string,
  /** Appended to the failure: what the remote holds now. */
  after?: string,
): GitlabNormalizedResult {
  if (!result.ok) {
    const terminal = ['authentication', 'forbidden', 'invalid_input'].includes(
      result.errorCategory ?? '',
    );
    // GitLab's excerpt rides along as detail: runner log only, never the
    // model-visible message.
    throw new PublisherError(
      `${what} failed: [${result.errorCategory ?? 'upstream'}] ${result.error ?? 'request failed'}${after ? `; ${after}` : ''}`,
      terminal,
      result.detail ?? null,
    );
  }
  return result;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+$/;

/**
 * The GitLab token's own user authors and commits the publication: GitLab
 * push rules ("commit author is a GitLab user") decline any other address.
 * No usable e-mail stops publication instead of inventing one.
 */
async function resolveCommitIdentity(gitlab: TrustedGitlab): Promise<CommitIdentity> {
  const result = requireOk(await read(gitlab, 'get_current_user', {}), 'GitLab token user lookup');
  const user = (result.data ?? {}) as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const email = [user.email, user.commit_email, user.public_email]
    .map(text)
    .find((value) => EMAIL.test(value));
  if (email === undefined)
    throw new PublisherError(
      `the GitLab token's user${text(user.username) ? ` @${text(user.username)}` : ''} has no usable e-mail address (GitLab returned no email, commit_email or public_email), so the commit cannot be authored as a GitLab user; the operator must give that user an e-mail address or use a token whose user has one`,
      true,
    );
  const name = (text(user.name) || text(user.username) || email).replace(/[<>\r\n]/g, '');
  return { name: name.slice(0, 200), email };
}

/** The open task MR must still be ours: same branches, open, carrying the marker. */
function validateTaskMr(
  mr: MrData,
  options: PublishProjectOptions,
  record: CheckoutRecord,
  targetBranch: string,
  marker: string,
  expectedIid: number | null = null,
): MrData {
  if (
    mr.project_id !== record.projectId ||
    mr.source_project_id !== record.projectId ||
    mr.target_project_id !== record.projectId ||
    (expectedIid !== null && mr.iid !== expectedIid) ||
    mr.web_url !==
      `https://${options.gitlabHost.trim().toLowerCase()}/${record.project}/-/merge_requests/${mr.iid}` ||
    mr.state !== 'opened' ||
    mr.source_branch !== record.taskBranch ||
    mr.target_branch !== targetBranch ||
    (!mr.description.includes(marker) && !mr.truncated)
  ) {
    const state =
      mr.state === 'merged'
        ? 'merged'
        : mr.state === 'closed'
          ? 'closed'
          : 'retargeted or replaced';
    throw new PublisherError(
      `the task MR !${mr.iid} was ${state}; publication stopped (a person decides how to go on: a new thread starts a new task MR)`,
      true,
    );
  }
  return mr;
}

async function findTaskMr(
  options: PublishProjectOptions,
  record: CheckoutRecord,
  targetBranch: string,
  marker: string,
  savedIid: number | null,
): Promise<MrData | null> {
  if (savedIid !== null) {
    const found = await read(options.gitlab, 'get_merge_request', {
      project: String(record.projectId),
      merge_request_iid: savedIid,
    });
    if (!found.ok && found.errorCategory === 'not_found')
      throw new PublisherError(
        `the task MR !${savedIid} was deleted; publication stopped (a person decides how to go on)`,
        true,
      );
    return validateTaskMr(
      asMr(requireOk(found, 'task MR lookup').data),
      options,
      record,
      targetBranch,
      marker,
      savedIid,
    );
  }
  const listed = requireOk(
    await read(options.gitlab, 'list_merge_requests', {
      project: String(record.projectId),
      state: 'all',
      source_branch: record.taskBranch,
      per_page: 100,
    }),
    'task MR lookup',
  );
  const items = (Array.isArray(listed.data) ? listed.data : []).map((entry) => asMr(entry));
  // A description GitLab's read cut may carry the marker beyond the cut; the
  // tool runtime checks it on the whole description before any update.
  const ours = items.filter((mr) => mr.description.includes(marker) || mr.truncated);
  if (ours.length > 1)
    throw new PublisherError('ambiguous task MR lookup; operator decision required', true);
  if (ours.length === 0) return null;
  return validateTaskMr(ours[0] as MrData, options, record, targetBranch, marker);
}

/**
 * Reads the answer of a write GitLab acknowledged. The write changed GitLab,
 * so an answer that can't be read or doesn't match is uncertain: never replayed.
 */
function acknowledged<T>(
  what: string,
  interpret: () => T,
  /** Appended to the failure: what the remote holds now. */
  after?: string,
): T {
  try {
    return interpret();
  } catch (err) {
    throw new PublisherError(
      `${what} outcome uncertain: ${err instanceof Error ? err.message.slice(0, 200) : 'unreadable answer'}${after ? `; ${after}` : ''}`,
      false,
      null,
      true,
    );
  }
}

/**
 * The upload's Markdown, if GitLab placed it in the task MR's project. An
 * upload GitLab accepted but placed elsewhere changed GitLab in a way nobody
 * asked for: the outcome is uncertain (an operator looks; never replayed).
 */
function uploadedMarkdown(result: GitlabNormalizedResult, record: CheckoutRecord): string {
  const data = (result.data ?? {}) as { markdown?: unknown; full_path?: unknown };
  const fullPath = typeof data.full_path === 'string' ? data.full_path : '';
  const ours = [`/-/project/${record.projectId}/uploads/`, `/${record.project}/uploads/`];
  if (typeof data.markdown !== 'string' || !ours.some((prefix) => fullPath.startsWith(prefix)))
    throw new PublisherError(
      'GitLab placed a media upload outside the task MR project; it was not attached',
      false,
      null,
      true,
    );
  return data.markdown;
}

function cell(text: string, limit = 120): string {
  return text.replace(/\s+/g, ' ').replace(/`/g, "'").slice(0, limit).replace(/\|/g, '\\|');
}

export const VERIFICATION_SECTION_BUDGET = 8000;

export async function publishCiEvidence(
  dir: string,
  record: CheckoutRecord,
  digest: string,
  signal?: AbortSignal,
) {
  const runs = activeVerifications(record);
  const unresolved = new Set<string>();
  const seen = new Set<string>();
  for (const run of runs.toReversed()) {
    if (!run.ciJob || run.status === 'timed_out') continue;
    const definition = `${run.ciJob.scriptHash}:${run.ciJob.name}`;
    if (
      run.status === 'failed' &&
      !preexistingAt(run, digest) &&
      (run.treeDigest === digest || !seen.has(definition))
    )
      unresolved.add(run.ciJob.name);
    seen.add(definition);
  }
  const { jobs } = await checkoutCiJobs(dir, record.baseCommit, signal, [...unresolved]);
  const evidence = ciEvidence(jobs, runs, digest);
  const failed = evidence.find((item) => item.status === 'failed');
  if (failed)
    throw new CheckoutError(
      `publication refused: ${ciJobFailure(failed.job.name!, failed.status, failed.reason)}`,
    );
  const prior = unresolved.values().next().value;
  const discoveryError = jobs.find((job) => job.discoveryFailed && !job.base);
  if (prior && discoveryError)
    throw new CheckoutError(
      `publication refused: CI job ${prior} failed, and ${discoveryError.reason}. Restore CI job discovery and rerun ci_job.`,
    );
  const deleted = jobs.find(
    (job) =>
      job.reason === 'removed by this change' && job.name !== null && unresolved.has(job.name),
  );
  if (deleted)
    throw new CheckoutError(
      `publication refused: CI job ${deleted.name} failed and was removed by this change. Restore its definition and rerun ci_job.`,
    );
  return evidence;
}

export function verificationSection(
  record: CheckoutRecord,
  digest: string,
  draft: boolean,
  redact: (text: string) => string,
  jobs: ReturnType<typeof ciEvidence> = [],
  hasOpenItems = false,
): string {
  const failing = (entry: VerificationRecord) => Number(entry.status !== 'passed');
  const checks = activeVerifications(record)
    .filter((entry) => !entry.ciJob)
    .sort((a, b) => failing(b) - failing(a) || b.atMs - a.atMs);
  const label = (entry: VerificationRecord) =>
    `\`${cell(redact(entry.command))}\`${entry.cwd ? ` in \`${cell(redact(entry.cwd))}\`` : ''}`;
  const row = (entry: VerificationRecord) =>
    `| ${label(entry)} | ${preexistingAt(entry, digest) ? 'failed (pre-existing)' : entry.status} | ${entry.treeDigest.slice(0, 12)} |`;
  const reason = (entry: VerificationRecord) =>
    `- ${label(entry)}: ${redact(entry.preexisting ?? '').replace(/\s+/g, ' ')}`;
  const head = ['## How I verified', '', '| Check | Result | Tree |', '| --- | --- | --- |'];
  const tail = draft ? ['', hasOpenItems ? OPEN_ITEMS_LINE : PIPELINE_RUNNING_LINE] : [];
  let room =
    VERIFICATION_SECTION_BUDGET -
    [
      ...head,
      '',
      `… and ${checks.length + jobs.length} more checks`,
      '',
      'Pre-existing failures:',
      ...tail,
    ].join('\n').length;
  const shown: VerificationRecord[] = [];
  const addManualChecks = (preexisting: boolean) => {
    for (const entry of checks) {
      if (preexistingAt(entry, digest) !== preexisting) continue;
      const size = row(entry).length + 1 + (preexisting ? reason(entry).length + 1 : 0);
      if (size > room) break;
      room -= size;
      shown.push(entry);
    }
  };
  addManualChecks(true);
  const jobRows: string[] = [];
  const orderedJobs = jobs.toSorted(
    (a, b) => Number(b.status === 'preexisting') - Number(a.status === 'preexisting'),
  );
  for (const { job, status, reason, treeDigest } of orderedJobs) {
    const detail = reason
      ? ` (${cell(redact(reason), status === 'preexisting' ? Infinity : 120)})`
      : '';
    const line = `| CI job \`${cell(redact(job.name ?? '.gitlab-ci.yml'))}\`${job.base ? ' (base definition)' : ''} | ${status}${detail} | ${(treeDigest ?? digest).slice(0, 12)} |`;
    if (line.length + 1 > room) break;
    jobRows.push(line);
    room -= line.length + 1;
  }
  addManualChecks(false);
  const reasons = shown.filter((entry) => preexistingAt(entry, digest));
  const more = checks.length - shown.length + jobs.length - jobRows.length;
  return [
    ...head,
    ...jobRows,
    ...shown.map(row),
    ...(more > 0 ? ['', `… and ${more} more checks`] : []),
    ...(reasons.length > 0 ? ['', 'Pre-existing failures:', ...reasons.map(reason)] : []),
    ...tail,
  ].join('\n');
}

export function refuseUnpublishable(args: Record<string, unknown>): void {
  try {
    validateGitlabOperation('create_merge_request', args);
  } catch (err) {
    if (!(err instanceof GitlabOperationError)) throw err;
    throw new CheckoutError(`publication refused before anything was pushed: ${err.message}`);
  }
}

function publishedTitle(title: string): string {
  const firstLine = title.trim().split('\n')[0] ?? '';
  return withoutDraftPrefix(firstLine).trim().slice(0, 120) || 'task update';
}

/**
 * The media to attach, each checked as `upload_project_file` will be (a PNG
 * or MP4 by its magic bytes, the size bound) for the task MR's project.
 */
async function preparedMedia(
  options: PublishProjectOptions,
  record: CheckoutRecord,
  acceptance: AcceptanceVerdict | null,
): Promise<Array<ValidatedGitlabArgs & { kind: 'upload_project_file'; label?: string }>> {
  if (options.fetchMedia === undefined) return [];
  const files = await options.fetchMedia(acceptance);
  return files.map((file) => {
    try {
      return {
        ...(validateGitlabOperation('upload_project_file', {
          project: String(record.projectId),
          file_name: file.name,
          content_base64: file.content.toString('base64'),
        }) as ValidatedGitlabArgs & { kind: 'upload_project_file' }),
        ...(file.label ? { label: file.label } : {}),
      };
    } catch (err) {
      if (!(err instanceof GitlabOperationError)) throw err;
      throw new CheckoutError(
        `publication refused: the media file ${file.name.slice(0, 100)} can't be attached (${err.message.replace(/^upload_project_file: /, '')})`,
      );
    }
  });
}

/**
 * Publishes the verified tree of one checkout's mirror. Throws CheckoutError
 * for a refusal before any remote write (unverified or stale tree, a target
 * that is not a branch, unusable media), PublisherError for remote failures (the intent
 * keeps the state; `uncertain` when GitLab may have changed). The candidate
 * copy is a full copy of the tree in the workspace: a completed, refused or
 * terminally stopped publication drops it; a retryable failure keeps it for
 * the retry of the same tree, and the next publication drops it if the tree
 * changed meanwhile.
 */
export async function publishCheckout(
  options: PublishProjectOptions,
  args: { project?: unknown; title: string; description?: string },
): Promise<PublishRecord> {
  const record = options.checkouts.resolve(args.project);
  const scope = candidateScopeForProject(record.projectId);
  let retry = false;
  try {
    return await publishVerifiedTree(options, record, args);
  } catch (err) {
    retry = err instanceof PublisherError && !err.terminal && !err.uncertain;
    throw err;
  } finally {
    if (!retry)
      await dropCandidates(options.paths.root, scope).catch((err: unknown) =>
        options.log.warn(
          `publication candidate cleanup failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`,
        ),
      );
  }
}

async function timedPhase<T>(
  log: PublishProjectOptions['log'],
  phase: string,
  project: string,
  work: () => Promise<T>,
  detail: (result: T) => string = () => '',
): Promise<T> {
  const started = Date.now();
  log.info(`publication phase=${phase} started project=${project}`);
  try {
    const result = await work();
    log.info(
      `publication phase=${phase} done project=${project} ms=${Date.now() - started}${detail(result)}`,
    );
    return result;
  } catch (err) {
    log.warn(`publication phase=${phase} failed project=${project} ms=${Date.now() - started}`);
    throw err;
  }
}

async function publishVerifiedTree(
  options: PublishProjectOptions,
  record: CheckoutRecord,
  args: { title: string; description?: string },
): Promise<PublishRecord> {
  // The merge request target must be a branch (a tag base or a branch deleted
  // since the clone): one lookup before the manifest, capture, commit and push.
  const destination = identityFromProject(
    options.gitlabHost,
    { id: record.projectId, path_with_namespace: record.project },
    record.baseBranch,
    options.transportUrl,
  );
  const base = await lsRemoteHead(
    destination,
    destination.targetBranch,
    options.gitBroker,
    undefined,
    options.signal,
  );
  if (base === null)
    throw new CheckoutError(
      `publication refused: ${record.baseBranch}, the base of this checkout and the merge request target, is not a branch of ${record.project} (a tag, or a branch deleted since the clone). This thread cannot change the base of its checkout; a change against a branch needs a new thread.`,
    );
  const dir = path.join(options.paths.checkouts, record.slug);
  const scope = candidateScopeForProject(record.projectId);
  // Under the mirror's lock: the digest verified is the digest copied.
  const captured = await options.mirrorLock(async () => {
    const current = options.checkouts.resolve(record.projectId);
    const { manifest, digest } = await timedPhase(
      options.log,
      'manifest',
      current.project,
      () => buildCandidateManifestAsync(dir, SANDBOX_TREE_POLICY),
      (built) =>
        ` files=${built.manifest.files.length} bytes=${built.manifest.files.reduce((total, file) => total + file.size, 0)}`,
    );
    const evidence = await publishCiEvidence(dir, current, digest, options.signal);
    refuseUnverified(current, digest);
    // The acceptance case's evidence, at exactly the trees this lock holds.
    const accepted = options.acceptance ? await options.acceptance(current, digest) : null;
    if (accepted?.refusal)
      throw new CheckoutError(`publication refused: ${options.redact(accepted.refusal)}`);
    await dropCandidates(options.paths.root, scope, digest);
    try {
      return {
        digest,
        record: current,
        evidence,
        accepted,
        ...(await timedPhase(options.log, 'capture', current.project, () =>
          captureCandidate(options.paths.root, dir, manifest, SANDBOX_TREE_POLICY, digest, scope),
        )),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOSPC')
        throw new CheckoutError(
          `publication refused: the coding store is full (the published tree needs ${manifest.files.reduce((total, file) => total + file.size, 0)} bytes for its copy)`,
        );
      throw err;
    }
  });
  const { digest, manifest: retained, directory, accepted } = captured;
  const verified = captured.record;
  // The task branch is built on the branch the checkout was cloned from, so
  // that branch is the only sound merge-request target (clone with `ref` to
  // target another existing branch).
  const targetBranch = validateTargetBranch(verified.baseBranch);
  const items: PublicationItem[] = [];
  for (const { job, status, reason } of captured.evidence) {
    if (status === 'passed' || status === 'failed') continue;
    if (status === 'unknown' && job.reason !== 'removed by this change') continue;
    const kind = status === 'not_run' ? 'not run' : status;
    items.push({
      id: `ci${items.length + 1}`,
      kind,
      job: job.name === null ? null : options.redact(job.name),
      reason: options.redact(
        [job.base ? 'base definition' : '', kind, reason].filter(Boolean).join(': '),
      ),
      state: { kind: 'open' },
    });
  }
  const previous = readPublicationItems(options.paths, verified.slug);
  if (
    accepted?.missingCase ||
    (!accepted?.passedCase &&
      previous?.items.some((item) => item.kind === 'missing-case' && item.state.kind === 'open'))
  )
    items.push({
      id: 'case',
      kind: 'missing-case',
      job: null,
      reason: 'no acceptance case',
      state: { kind: 'open' },
    });
  options.begin?.(items, { branch: targetBranch, sha: verified.baseCommit });
  const identity = identityFromProject(
    options.gitlabHost,
    { id: verified.projectId, path_with_namespace: verified.project },
    targetBranch,
    options.transportUrl,
  );
  const media = await preparedMedia(options, verified, accepted);
  const marker = `[task:${options.workspaceId}]`;
  const prior = readIntent(options.storageDir, options.workspaceId, verified.slug);
  if (
    prior !== null &&
    (prior.projectId !== identity.projectId ||
      prior.host !== identity.host ||
      prior.transportUrl !== identity.transportUrl ||
      prior.taskBranch !== verified.taskBranch)
  )
    throw new PublisherError('retained publication destination changed', true);
  const testedTreeHash = snapshotTreeHash(retained.files);
  const existing = await findTaskMr(options, verified, targetBranch, marker, prior?.mrIid ?? null);
  if (existing) options.phases.foundMr({ iid: existing.iid, url: existing.web_url });
  const expectedRemoteHead =
    prior?.taskBranch === verified.taskBranch ? (prior.expectedRemoteHead ?? null) : null;
  const intent: PublicationIntent = {
    version: 1,
    assignment: options.assignment,
    projectId: identity.projectId,
    canonicalPath: identity.canonicalPath,
    host: identity.host,
    taskBranch: verified.taskBranch,
    targetBranch,
    transportUrl: identity.transportUrl,
    expectedRemoteHead,
    testedTreeHash,
    commit: prior?.testedTreeHash === testedTreeHash ? (prior.commit ?? null) : null,
    tree: prior?.testedTreeHash === testedTreeHash ? (prior.tree ?? null) : null,
    operationId: `task-${options.workspaceId}-${verified.slug}-run-${options.run.runSeq}`,
    runId: options.run.runId,
    runSeq: options.run.runSeq,
    state: 'publication_pending',
    mrIid: prior?.mrIid ?? null,
    mrUrl: prior?.mrUrl ?? null,
    mrTitle: prior?.mrTitle ?? null,
    lastError: null,
    updatedAtMs: Date.now(),
  };
  const persist = (patch: Partial<PublicationIntent>): void => {
    Object.assign(intent, patch);
    writeIntent(options.storageDir, options.workspaceId, verified.slug, intent);
  };
  persist({});
  const stagingParent = path.join(options.paths.root, 'publication', 'staging', verified.slug);
  const stagingDir = path.join(stagingParent, `run-${options.run.runSeq}`);
  for (const entry of fs.existsSync(stagingParent) ? fs.readdirSync(stagingParent) : [])
    if (entry !== path.basename(stagingDir))
      fs.rmSync(path.join(stagingParent, entry), { recursive: true, force: true });
  try {
    const title = publishedTitle(options.redact(args.title));
    let commit: string;
    let tree: string;
    if (fs.existsSync(path.join(stagingDir, '.git')) && intent.commit !== null) {
      commit = intent.commit;
      tree = intent.tree ?? '';
      options.log.info(`reusing staged commit ${commit.slice(0, 12)} for ${verified.project}`);
    } else {
      await fs.promises.rm(stagingDir, { recursive: true, force: true });
      const author = await resolveCommitIdentity(options.gitlab);
      // Before the first publication, a task branch already there is a lost push's.
      const remoteHead =
        expectedRemoteHead === null
          ? await lsRemoteHead(
              identity,
              verified.taskBranch,
              options.gitBroker,
              undefined,
              options.signal,
            )
          : null;
      const built = await timedPhase(options.log, 'commit', verified.project, () =>
        buildStagingCommit({
          identity,
          broker: options.gitBroker,
          stagingDir,
          snapshot: {
            manifest: retained,
            // Regular files only (links come from the manifest), never through a link.
            read: (relative) => {
              let fd: number;
              try {
                fd = fs.openSync(
                  resolveWithin(directory, relative),
                  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
                );
              } catch {
                throw new PublisherError(
                  'candidate file could not be read; publication stopped',
                  true,
                );
              }
              return fs.createReadStream('', { fd });
            },
          },
          message: `${title}\n\n${marker} run-${options.run.runSeq} tree:${testedTreeHash}`,
          taskBranch: verified.taskBranch,
          author,
          parentCommit: expectedRemoteHead,
          baseCommit: verified.baseCommit,
          // The clone's own `.git` (the mirror never touches it) holds the base at its HEAD.
          baseRepository: dir,
          remoteHead,
          signal: options.signal,
        }),
      );
      commit = built.commit;
      tree = built.tree;
      if (built.reused)
        options.log.info(
          `task branch already holds the verified tree at ${commit.slice(0, 12)} for ${verified.project}; continuing with the merge request`,
        );
    }
    persist({ commit, tree });
    const description = options.redact(args.description ?? '').trim();
    const botSection = (draft: boolean, attached: string[]) =>
      [
        BOT_START,
        // Model and upload text can't open or close the section.
        ...(description
          ? [neutralizeMarkers(description.slice(0, MAX_PUBLISH_DESCRIPTION)), '']
          : []),
        ...(accepted ? [neutralizeMarkers(options.redact(accepted.section.join('\n'))), ''] : []),
        ...(attached.length > 0 ? [neutralizeMarkers(attached.join('\n')), ''] : []),
        `Task: ${options.workspaceId} | Run: ${options.run.runSeq} | Commit: ${commit} | Tree: ${testedTreeHash}`,
        '',
        neutralizeMarkers(
          verificationSection(
            verified,
            digest,
            draft && (options.draft === true || items.length > 0),
            options.redact,
            captured.evidence,
            items.length > 0,
          ),
        ),
        '',
        publicationMarker(options.phases.publicationId),
        marker,
        BOT_END,
      ].join('\n');
    refuseUnpublishable({
      project: String(verified.projectId),
      source_branch: verified.taskBranch,
      target_branch: targetBranch,
      title,
      description: botSection(
        true,
        media.map(
          (upload) =>
            `${upload.label ? `**${upload.label}:** ` : ''}![${upload.file_name}](/uploads/${'0'.repeat(32)}/${upload.file_name})`,
        ),
      ),
    });
    await options.authorize?.();
    await options.beforeRemote?.(options.phases.publicationId);
    const setDraft = async (target: MrData, head: string, draft: boolean) => {
      const iid = target.iid;
      await options.authorize?.();
      const operation = draft ? 'mark_merge_request_draft' : 'mark_merge_request_ready';
      requireOk(
        await write(
          options.gitlab,
          validateGitlabOperation(operation, {
            project: String(verified.projectId),
            merge_request_iid: iid,
            task: options.workspaceId,
            expected_target_branch: targetBranch,
            expected_sha: head,
            ...(draft ? {} : { restore: true }),
          }),
          operation,
          options.phases,
          target,
        ),
        operation,
      );
      try {
        const result = requireOk(
          await read(options.gitlab, 'get_merge_request', {
            project: String(verified.projectId),
            merge_request_iid: iid,
          }),
          'draft state confirmation',
        ).data as Record<string, unknown>;
        const confirmed = validateTaskMr(
          asMr(result),
          options,
          verified,
          targetBranch,
          marker,
          iid,
        );
        const state = result.draft ?? (confirmed.title.trim() ? confirmed.draft : null);
        if (
          state !== confirmed.draft ||
          typeof result.sha !== 'string' ||
          !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(result.sha)
        )
          throw new Error('GitLab did not confirm the draft state and head');
        if (result.sha !== head || confirmed.draft !== draft)
          throw new Error(
            `GitLab reports !${iid} ${confirmed.draft ? 'draft' : 'ready'} at ${result.sha}`,
          );
      } catch (error) {
        throw new PublisherError(
          `draft state of !${iid} at ${head} is unconfirmed (${error instanceof Error ? error.message : 'unavailable'})`,
          false,
          null,
          true,
        );
      }
      options.phases.settle('confirmed');
    };
    const beforePush =
      existing && items.length && !options.keepReady
        ? await findTaskMr(options, verified, targetBranch, marker, existing.iid)
        : null;
    const transition = beforePush && !beforePush.draft ? beforePush : null;
    if (transition) {
      if (!expectedRemoteHead)
        throw new PublisherError('cannot confirm the old head to set the MR to draft', true);
      try {
        await setDraft(transition, expectedRemoteHead, true);
      } catch (error) {
        const uncertain = error instanceof PublisherError && error.uncertain;
        throw new PublisherError(
          `draft transition for !${transition.iid} was not confirmed; no push was sent (${error instanceof Error ? error.message : 'unavailable'})`,
          !uncertain,
          null,
          uncertain,
        );
      }
    }
    let pushed;
    try {
      await options.authorize?.();
      pushed =
        expectedRemoteHead === commit
          ? { remoteHead: commit, alreadyPresent: true }
          : await timedPhase(options.log, 'push', verified.project, () =>
              pushTaskBranch({
                identity,
                broker: options.gitBroker,
                stagingDir,
                taskBranch: verified.taskBranch,
                workspaceId: options.workspaceId,
                expectedRemoteHead,
                beforePush: () => options.phases.sent({ kind: 'push', commit }),
                refusedPush: () => options.phases.settle('refused'),
                signal: options.signal,
              }),
            );
    } catch (error) {
      if (!transition || !expectedRemoteHead) throw error;
      const mr = `!${transition.iid}`;
      if (error instanceof PublisherError && error.uncertain)
        throw new PublisherError(
          `${mr} was set to draft; the push of commit ${commit} is unconfirmed; check GitLab before retrying`,
          false,
          error.detail,
          true,
        );
      const refused = `${mr} was set to draft; the push was refused, so nothing new was published`;
      try {
        await setDraft(transition, expectedRemoteHead, false);
      } catch (restore) {
        const uncertain = restore instanceof PublisherError && restore.uncertain;
        throw new PublisherError(
          `${refused}. Ready restoration for ${mr} was ${uncertain ? 'unconfirmed' : 'refused'} (${restore instanceof Error ? restore.message : 'unavailable'}). Check GitLab before retrying.`,
          !uncertain,
          null,
          uncertain,
        );
      }
      throw new PublisherError(
        `${refused}. ${mr} is ready again (${error instanceof Error ? error.message : 'push refused'})`,
        true,
      );
    }
    if (pushed.alreadyPresent) options.phases.alreadyPresent(commit);
    else options.phases.settle('confirmed');
    persist({ expectedRemoteHead: pushed.remoteHead, state: 'branch_confirmed' });
    const attached: string[] = [];
    for (const { label, ...upload } of media) {
      await options.authorize?.();
      const uploaded = requireOk(
        await write(options.gitlab, upload, `upload of ${upload.file_name}`, options.phases),
        `upload of ${upload.file_name}`,
      );
      const markdown = uploadedMarkdown(uploaded, verified);
      options.phases.settle('confirmed');
      attached.push(label ? `**${label}:** ${markdown}` : markdown);
    }
    await options.authorize?.();
    const checked = await findTaskMr(
      options,
      verified,
      targetBranch,
      marker,
      existing?.iid ?? intent.mrIid,
    );
    let mr!: MrData;
    // GitLab acknowledged a merge request write: from then on every failure is uncertain.
    let wrote = false;
    let createdMr = false;
    // The MR to update: the one found, or one that appeared while creating.
    let target: MrData | null = checked;
    if (target === null) {
      persist({ state: 'mr_outcome_uncertain' });
      // A failure here leaves the task branch on GitLab (pushed now or by an earlier call). A
      // retry skips the push by its saved head, so the commit is only the last one confirmed.
      const onGitlab = `task branch ${verified.taskBranch} was last confirmed on GitLab at commit ${commit}`;
      const created = await write(
        options.gitlab,
        validateGitlabOperation('create_merge_request', {
          project: String(verified.projectId),
          source_branch: verified.taskBranch,
          target_branch: targetBranch,
          title,
          description: botSection(true, attached),
          ...(options.draft === true || items.length > 0 ? { draft: true } : {}),
        }),
        'task MR creation',
        options.phases,
      ).catch((err: unknown) => {
        if (!(err instanceof PublisherError)) throw err;
        throw new PublisherError(
          `${err.message}; ${onGitlab}; ${err.uncertain ? 'whether a merge request was created is uncertain' : 'no merge request was created'}`,
          err.terminal,
          err.detail,
          err.uncertain,
        );
      });
      if (!created.ok && created.errorCategory === 'conflict') {
        // An open MR on the task branch appeared since the lookup. It is
        // updated like a found one: the tool runtime checks its whole
        // description for the task marker, and the update writes this run's
        // section, before anything is confirmed.
        target = await findTaskMr(options, verified, targetBranch, marker, null);
        if (target === null)
          throw new PublisherError(
            `an open MR for the task branch exists without the task marker; operator decision required; ${onGitlab}`,
            true,
          );
      } else {
        const ok = requireOk(
          created,
          'task MR creation',
          `${onGitlab}; no merge request was created`,
        );
        wrote = true;
        createdMr = true;
        mr = acknowledged(
          'task MR creation',
          () => validateTaskMr(asMr(ok.data), options, verified, targetBranch, marker),
          `${onGitlab}; whether a merge request was created is uncertain`,
        );
      }
    }
    if (target !== null) {
      const updateTarget = target;
      const iid = target.iid;
      if (items.length && !target.draft && !options.keepReady) {
        await setDraft(target, commit, true);
        target = { ...target, draft: true };
      }
      const section = botSection(target.draft, attached);
      const update = () =>
        write(
          options.gitlab,
          validateGitlabOperation('update_merge_request', {
            project: String(verified.projectId),
            merge_request_iid: iid,
            bot_section: section,
            // The runtime checks this against the MR it reads right before the write.
            expected_target_branch: targetBranch,
            // A title a person changed stays theirs: the runtime sets it only
            // while it is still the agent's last one.
            ...(intent.mrTitle !== null ? { title, expected_title: intent.mrTitle } : {}),
          }),
          'task MR update',
          options.phases,
          updateTarget,
        );
      let answer = await update();
      // GitLab refused the write (409, `stale`): a person saved the title
      // or description after the runtime's read. Nothing was written; the
      // runtime reads again and writes once more.
      if (!answer.ok && answer.errorCategory === 'stale') {
        await options.authorize?.();
        answer = await update();
      }
      const updated = requireOk(answer, 'task MR update');
      wrote = true;
      mr = acknowledged('task MR update', () =>
        validateTaskMr(asMr(updated.data), options, verified, targetBranch, marker, iid),
      );
    }
    if (items.length && !mr.draft && !options.keepReady)
      throw new PublisherError(
        `publication of ${commit} on !${mr.iid} did not confirm the requested draft state`,
        false,
        null,
        true,
      );
    try {
      // The task MR is known before the final check: a failure from here on
      // leaves its identity in the intent (and an uncertain receipt).
      persist({
        mrIid: mr.iid,
        mrUrl: mr.web_url,
        mrTitle: createdMr || withoutDraftPrefix(mr.title) === title ? title : intent.mrTitle,
      });
      options.phases.settle('confirmed', { iid: mr.iid, url: mr.web_url });
      let finalHead: string | null;
      try {
        finalHead = await lsRemoteHead(
          identity,
          verified.taskBranch,
          options.gitBroker,
          undefined,
          options.signal,
        );
      } catch (err) {
        throw new PublisherError(
          `task branch check after the MR write outcome uncertain: ${err instanceof Error ? err.message.slice(0, 200) : 'no answer'}`,
          false,
          null,
          true,
        );
      }
      if (finalHead !== commit)
        throw new PublisherError(
          'remote task branch changed externally after the MR write; explicit recovery required',
          false,
          null,
          true,
        );
      persist({ state: 'completed', lastError: null });
      options.phases.complete();
    } catch (err) {
      // A journal write (a full disk, say) fails after GitLab took the write.
      if (!wrote || (err instanceof PublisherError && err.uncertain)) throw err;
      throw new PublisherError(
        `publication after the MR write outcome uncertain: ${err instanceof Error ? err.message.slice(0, 200) : 'failed'}`,
        false,
        null,
        true,
      );
    }
    options.log.info(
      `publication confirmed project=${verified.project} branch=${verified.taskBranch} commit=${commit.slice(0, 12)} mr=${mr.iid} media=${attached.length} tree=${digest.slice(0, 12)}`,
    );
    return {
      state: 'completed',
      publicationId: options.phases.publicationId,
      project: verified.project,
      commit,
      tree,
      branch: verified.taskBranch,
      targetBranch,
      projectId: verified.projectId,
      mrIid: mr.iid,
      mrUrl: mr.web_url,
      media: media.map((upload) => upload.file_name),
      created: createdMr,
      draft: mr.draft,
      lastError: null,
    };
  } catch (err) {
    if (err instanceof PublisherError && err.detail !== null)
      options.log.warn(
        `publication failure project=${verified.project} branch=${verified.taskBranch}: ${err.message} | detail: ${err.detail.replace(/\s*\n\s*/g, ' | ').slice(0, 2000)}`,
      );
    const message = err instanceof Error ? err.message.slice(0, 500) : 'publication failed';
    try {
      persist({ state: 'failed', lastError: message });
    } catch {
      // The visible failure below is authoritative.
    }
    throw err;
  }
}

/**
 * Why a mention run is refused with a fixed reply, before it changes
 * anything:
 *
 * - `access`: the comment's author has less than the Developer role on the
 *   merge request's project now (`MENTION_REFUSALS.access`).
 * - `workspace_access`: the author has less than the Developer role on
 *   another project the thread's workspace holds, as a checkout or a git
 *   dependency (`MENTION_REFUSALS.workspace_access`). The sandbox holds
 *   every repository of the thread.
 * - `workspace_unreadable`: the workspace's records can't be read, or one
 *   names another GitLab host or no valid project, so no one's access to it
 *   can be checked.
 * - `access_unconfirmed`: GitLab didn't answer a membership read (a timeout,
 *   a rate limit, a `5xx`).
 * - `unconfirmed_publication`: the checkout's last publication of this merge
 *   request isn't confirmed (it failed, or its outcome is open), so nothing
 *   proves which tree was published.
 * - `unpublished_changes`: the checkout holds changes its last confirmed
 *   publication didn't publish (a later Slack run left them). They go on in
 *   the Slack thread; the checkout stays as it is.
 *
 * All but the first two give the fixed `unavailable` reply.
 */
export type MentionRefusalReason =
  | 'access'
  | 'workspace_access'
  | 'workspace_unreadable'
  | 'access_unconfirmed'
  | 'unconfirmed_publication'
  | 'unpublished_changes';

export class MentionUnavailable extends CheckoutError {
  /** The fixed reply the refusal gives. */
  readonly refusal: 'access' | 'workspace_access' | 'unavailable';
  constructor(
    readonly reason: MentionRefusalReason,
    detail: string,
  ) {
    super(detail);
    this.name = 'MentionUnavailable';
    this.refusal = reason === 'access' || reason === 'workspace_access' ? reason : 'unavailable';
  }
}

/**
 * The distinct projects the thread's workspace holds a repository of: its
 * checkouts (`checkouts`, read when not given) and its git dependencies.
 * Throws (`CheckoutError`) when their records can't be read, or when one
 * names a GitLab host other than `host` or a project ID that is not
 * positive: no one's access to such a repository can be checked.
 */
export function workspaceProjects(
  paths: WorkspacePaths,
  host: string,
  checkouts: ReadonlyArray<{ host: string; projectId: number }> = readCheckouts(paths),
): number[] {
  const expected = host.trim().toLowerCase();
  const projects = new Set<number>();
  for (const record of [...checkouts, ...readGitDependencies(paths)]) {
    if (record.host.trim().toLowerCase() !== expected)
      throw new CheckoutError("this thread's workspace holds a repository of another GitLab host");
    if (!Number.isSafeInteger(record.projectId) || record.projectId <= 0)
      throw new CheckoutError("this thread's workspace holds a record without a valid project");
    projects.add(record.projectId);
  }
  return [...projects];
}

/**
 * The workspace's checkouts, once the comment's author has the Developer
 * role or higher on the merge request's project and on every other project
 * the workspace holds (`workspaceProjects`), asked of GitLab one after
 * another, the merge request's project first. Throws `MentionUnavailable`
 * otherwise, also when the checkout list or the other records can't be
 * read (`workspace_unreadable`).
 */
async function checkMentionAccess(
  options: Pick<PublishProjectOptions, 'gitlab' | 'gitlabHost' | 'paths' | 'checkouts'>,
  mr: { projectId: number; userId: number },
): Promise<CheckoutRecord[]> {
  let checkouts: CheckoutRecord[];
  let projects: number[];
  try {
    checkouts = options.checkouts.list();
    projects = workspaceProjects(options.paths, options.gitlabHost, checkouts);
  } catch (error) {
    throw new MentionUnavailable(
      'workspace_unreadable',
      error instanceof Error
        ? error.message.slice(0, 300)
        : "the workspace's records can't be read",
    );
  }
  let denied: number | null;
  try {
    denied = await firstProjectWithoutAccess([mr.projectId, ...projects], mr.userId, (projectId) =>
      read(options.gitlab, 'get_project_member', { project: projectId, user_id: mr.userId }),
    );
  } catch (error) {
    throw new MentionUnavailable(
      'access_unconfirmed',
      error instanceof Error ? error.message.slice(0, 300) : 'the membership could not be read',
    );
  }
  if (denied === mr.projectId)
    throw new MentionUnavailable(
      'access',
      "the comment's author has less than the Developer role on the merge request's project",
    );
  if (denied !== null)
    throw new MentionUnavailable(
      'workspace_access',
      "the comment's author has less than the Developer role on another project of this thread",
    );
  return checkouts;
}

/** The tree hash a publication records (`testedTreeHash`) of a checkout as it is now. */
async function checkoutTreeHash(dir: string): Promise<string> {
  const { manifest } = await buildCandidateManifestAsync(dir, SANDBOX_TREE_POLICY);
  return snapshotTreeHash(manifest.files);
}

/**
 * `CODING_MR_MENTIONS=on`: the checkout a mention run changes. Refused
 * (`MentionUnavailable`) before anything is read or changed unless the
 * comment's author `mr.userId` has the Developer role or higher on every
 * project the workspace holds, the merge request's included (asked again:
 * a role may have been withdrawn, or a project added, since admission). An
 * existing checkout is trusted only against its last
 * confirmed publication of this merge request (a `completed` record whose
 * commit is the head it pushed): without one, or with a tree that differs
 * from the one it published, it is refused and kept. A surviving record that
 * is no confirmed publication (failed or open) is refused and kept as well,
 * also when the checkout's directory is gone. A checkout at the merge
 * request's head goes on. Otherwise (the workspace is gone, or someone
 * pushed to the branch since) the checkout is cloned again from the task
 * branch at the head, and the publication record adopts the head and its
 * tree, so `publish` builds on it. Refused unless the merge request is open
 * on this workspace's task branch and still targets `targetBranch`, the
 * branch its task merge request was opened for.
 */
export async function resumeTaskMergeRequest(
  options: Pick<
    PublishProjectOptions,
    | 'storageDir'
    | 'workspaceId'
    | 'gitlabHost'
    | 'gitlab'
    | 'assignment'
    | 'checkouts'
    | 'run'
    | 'mirrorLock'
    | 'transportUrl'
    | 'paths'
  >,
  mr: { projectId: number; mrIid: number; targetBranch: string; userId: number },
): Promise<{ slug: string; rehydrated: boolean }> {
  // Before any other read: the sandbox holds every repository of the
  // thread, so the comment's author needs the Developer role on each.
  const checkouts = await checkMentionAccess(options, mr);
  const found = requireOk(
    await read(options.gitlab, 'get_merge_request', {
      project: String(mr.projectId),
      merge_request_iid: mr.mrIid,
    }),
    `the read of !${mr.mrIid}`,
  ).data as Record<string, unknown>;
  const taskBranch = taskBranchName(options.workspaceId);
  const head = found.sha;
  if (found.state !== 'opened')
    throw new CheckoutError(`the merge request !${mr.mrIid} is ${String(found.state)}`);
  if (
    found.source_branch !== taskBranch ||
    found.source_project_id !== mr.projectId ||
    typeof found.target_branch !== 'string' ||
    typeof head !== 'string' ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)
  )
    throw new CheckoutError(`the merge request !${mr.mrIid} is not on this thread's task branch`);
  // Retargeted since it was opened: the checkout and the record stay as they are.
  if (found.target_branch !== mr.targetBranch)
    throw new CheckoutError(
      `the merge request !${mr.mrIid} targets ${found.target_branch.slice(0, 200)} now, not ${mr.targetBranch.slice(0, 200)} as when it was opened`,
    );
  const checkout = checkouts.find((entry) => entry.projectId === mr.projectId);
  const existing = checkout ? path.join(options.paths.checkouts, checkout.slug) : null;
  // The checkout's own publication record; without a checkout, this merge request's.
  const prior = checkout
    ? {
        slug: checkout.slug,
        intent: readIntent(options.storageDir, options.workspaceId, checkout.slug),
      }
    : listIntents(options.storageDir, options.workspaceId).find(
        ({ intent }) => intent?.projectId === mr.projectId && intent.mrIid === mr.mrIid,
      );
  const prepared = await options.mirrorLock(async () => {
    // The last confirmed publication: a failed or open one left its
    // attempted tree in the record, never a published one.
    const intent = prior?.intent ?? null;
    const confirmed =
      intent !== null &&
      intent.projectId === mr.projectId &&
      intent.mrIid === mr.mrIid &&
      intent.state === 'completed' &&
      intent.commit !== null &&
      intent.expectedRemoteHead === intent.commit;
    const present = !!(checkout && existing && fs.existsSync(existing));
    // Checked before the checkout's directory: a surviving record that is not
    // a confirmed publication is kept for its recovery in the Slack thread,
    // never replaced by a clone of the remote head, also when the directory
    // is gone.
    if ((intent !== null || present) && !confirmed)
      throw new MentionUnavailable(
        'unconfirmed_publication',
        `the checkout ${prior?.slug ?? checkout?.slug ?? 'of the project'} has no confirmed publication of !${mr.mrIid}`,
      );
    if (present && intent !== null) {
      if ((await checkoutTreeHash(existing!)) !== intent.testedTreeHash)
        throw new MentionUnavailable(
          'unpublished_changes',
          `the checkout ${checkout!.slug} has changes that were never published; they go on in the Slack thread`,
        );
      // At the head: it goes on. Else someone pushed since; it is cloned again.
      if (intent.commit === head) return null;
    }
    const record = await options.checkouts.rehydrate({
      projectId: mr.projectId,
      targetBranch: mr.targetBranch,
      head,
      ...(prior ? { slug: prior.slug } : {}),
    });
    return {
      record,
      tree: await checkoutTreeHash(path.join(options.paths.checkouts, record.slug)),
    };
  });
  if (prepared === null) return { slug: checkout!.slug, rehydrated: false };
  const { record, tree } = prepared;
  const identity = identityFromProject(
    options.gitlabHost,
    { id: record.projectId, path_with_namespace: record.project },
    record.baseBranch,
    options.transportUrl,
  );
  writeIntent(options.storageDir, options.workspaceId, record.slug, {
    version: 1,
    assignment: options.assignment,
    projectId: identity.projectId,
    canonicalPath: identity.canonicalPath,
    host: identity.host,
    taskBranch,
    targetBranch: record.baseBranch,
    transportUrl: identity.transportUrl,
    expectedRemoteHead: head,
    // The head's tree: a later mention finds the checkout unchanged.
    testedTreeHash: tree,
    commit: head,
    tree: null,
    operationId: `task-${options.workspaceId}-${record.slug}-run-${options.run.runSeq}`,
    runId: options.run.runId,
    runSeq: options.run.runSeq,
    state: 'completed',
    mrIid: mr.mrIid,
    mrUrl: typeof found.web_url === 'string' ? found.web_url : (prior?.intent?.mrUrl ?? null),
    mrTitle: prior?.intent?.mrTitle ?? null,
    lastError: null,
    updatedAtMs: Date.now(),
  });
  return { slug: record.slug, rehydrated: true };
}
