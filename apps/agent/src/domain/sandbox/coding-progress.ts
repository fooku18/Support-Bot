/**
 * Deterministic coding plan checklist derived from a confirmed `PlanContract`,
 * durable workspace state (`readAcceptance`, `verificationReadiness`, tree
 * digests, current-run publication receipts), and the in-flight sandbox tool
 * phase.
 */
import type { RunChecklist, RunStep, RunStepStatus } from '../../contracts/run-status.js';
import {
  activeVerifications,
  findCheckout,
  preexistingAt,
  verificationReadiness,
  type CheckoutRecord,
} from '../publication/checkouts.js';
import { ACCEPTANCE_INTERFACES, type AcceptanceState } from './acceptance.js';
import { plannedFiles, unpublishedPlanCheckouts, type PlanContract } from './plan-contract.js';

export type CodingActivePhase = 'none' | 'baseline' | 'editing' | 'checking' | 'publishing';

export interface PublicationReceiptSummary {
  run_id: string;
  project: string;
  outcome: string;
}

export interface CodingProgressFacts {
  publishEnabled: boolean;
  activePhase: CodingActivePhase;
  edited: boolean;
  changedSlugs: ReadonlySet<string>;
  currentDigests: ReadonlyMap<string, string>;
  checkouts: readonly CheckoutRecord[];
  acceptance: AcceptanceState | null;
  publishedSlugs: ReadonlySet<string>;
  publishFailed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isStringArray = (value: unknown, nonEmptyItems = false): value is string[] =>
  Array.isArray(value) &&
  value.every((item) => (nonEmptyItems ? isNonEmptyString(item) : typeof item === 'string'));

/**
 * Defensively validates a stored `PlanConfirmation.plan` before using it for
 * progress rendering. Returns `null` on missing, legacy, or structurally
 * incomplete/damaged data so progress tracking falls back to the ordinary
 * status line without ever failing execution.
 */
export function validateCodingPlan(plan: unknown): PlanContract | null {
  if (!isRecord(plan)) return null;
  if (!isNonEmptyString(plan.goal)) return null;
  if (
    plan.deliverable !== undefined &&
    plan.deliverable !== 'merge_request' &&
    plan.deliverable !== 'sandbox_only'
  )
    return null;

  if (!isRecord(plan.acceptance)) return null;
  const acceptance = plan.acceptance;
  if (
    !isNonEmptyString(acceptance.case) ||
    !isNonEmptyString(acceptance.fixture) ||
    !isNonEmptyString(acceptance.expected) ||
    !isStringArray(acceptance.services, true) ||
    !isStringArray(acceptance.projects, true) ||
    acceptance.projects.length === 0 ||
    typeof acceptance.interface !== 'string' ||
    !(ACCEPTANCE_INTERFACES as readonly string[]).includes(acceptance.interface) ||
    !isRecord(acceptance.comparison) ||
    typeof acceptance.comparison.applies !== 'boolean' ||
    (acceptance.comparison.applies === false && !isNonEmptyString(acceptance.comparison.reason))
  )
    return null;

  if (!Array.isArray(plan.changes) || plan.changes.length === 0) return null;
  for (const change of plan.changes) {
    if (
      !isRecord(change) ||
      !isNonEmptyString(change.file) ||
      !isNonEmptyString(change.what) ||
      !Array.isArray(change.symbols) ||
      (change.noSymbolsBecause !== undefined && !isNonEmptyString(change.noSymbolsBecause))
    )
      return null;
    for (const symbol of change.symbols) {
      if (
        !isRecord(symbol) ||
        !isNonEmptyString(symbol.name) ||
        typeof symbol.new !== 'boolean' ||
        (symbol.search !== undefined && !isNonEmptyString(symbol.search)) ||
        !Array.isArray(symbol.callers)
      )
        return null;
      for (const caller of symbol.callers) {
        if (
          !isRecord(caller) ||
          !isNonEmptyString(caller.path) ||
          typeof caller.needsChange !== 'boolean' ||
          !isNonEmptyString(caller.why)
        )
          return null;
      }
    }
  }

  if (!Array.isArray(plan.checks)) return null;
  for (const check of plan.checks) {
    if (
      !isRecord(check) ||
      !isNonEmptyString(check.cwd) ||
      !isNonEmptyString(check.command) ||
      (check.ciOnly !== undefined && typeof check.ciOnly !== 'boolean')
    )
      return null;
  }
  if (!isStringArray(plan.assumptions, true)) return null;
  if (plan.outOfScope !== undefined && !isStringArray(plan.outOfScope, true)) return null;
  if (plan.notes !== undefined && typeof plan.notes !== 'string') return null;

  return plan as unknown as PlanContract;
}

/**
 * Reconstructs confirmed checkout slugs and failure state strictly from the
 * current run's authoritative publication receipts (never from workspace-wide
 * intents or earlier runs).
 */
export function derivePublishedState(
  receipts: readonly PublicationReceiptSummary[],
  runId: string,
  checkouts: readonly Pick<CheckoutRecord, 'project' | 'projectId' | 'slug'>[],
): { publishedSlugs: Set<string>; publishFailed: boolean } {
  const publishedSlugs = new Set<string>();
  let publishFailed = false;
  for (const receipt of receipts) {
    if (receipt.run_id !== runId) continue;
    const slug = findCheckout(checkouts, receipt.project)?.slug;
    if (receipt.outcome === 'confirmed') {
      if (slug !== undefined) publishedSlugs.add(slug);
    } else if (receipt.outcome === 'uncertain' || receipt.outcome === 'failed') {
      if (slug !== undefined) publishedSlugs.delete(slug);
      publishFailed = true;
    }
  }
  return { publishedSlugs, publishFailed };
}

function verificationFacts(facts: CodingProgressFacts): {
  checksReady: boolean;
  hasCurrentCheckFailure: boolean;
  hasCurrentCheckProgress: boolean;
} {
  if (facts.changedSlugs.size === 0)
    return { checksReady: false, hasCurrentCheckFailure: false, hasCurrentCheckProgress: false };

  const checkoutBySlug = new Map(facts.checkouts.map((record) => [record.slug, record]));
  let checksReady = true;
  let hasCurrentCheckFailure = false;
  let hasCurrentCheckProgress = false;

  for (const slug of facts.changedSlugs) {
    const record = checkoutBySlug.get(slug);
    const digest = facts.currentDigests.get(slug);
    if (!record || digest === undefined) {
      checksReady = false;
      continue;
    }
    if (!verificationReadiness(record, digest).ready) checksReady = false;
    // Match `verificationReadiness`'s exact CI eligibility filter so timed-out
    // CI jobs never disagree with publication readiness, while timed-out
    // ordinary `verify` checks still count as failures.
    const eligible = activeVerifications(record).filter(
      (entry) => !entry.ciJob || (entry.treeDigest === digest && entry.status !== 'timed_out'),
    );
    for (const entry of eligible) {
      if (entry.treeDigest !== digest) continue;
      if (entry.status === 'passed') hasCurrentCheckProgress = true;
      else if (!preexistingAt(entry, digest)) hasCurrentCheckFailure = true;
    }
    if ((record.failedChecks ?? []).some((failed) => failed.treeDigest === digest))
      hasCurrentCheckFailure = true;
  }

  return { checksReady, hasCurrentCheckFailure, hasCurrentCheckProgress };
}

function candidateFacts(facts: CodingProgressFacts): {
  candidateCurrentPassed: boolean;
  candidateCurrentFailed: boolean;
} {
  const candidate = facts.acceptance?.candidate ?? null;
  if (candidate === null || candidate.revisions.length === 0)
    return { candidateCurrentPassed: false, candidateCurrentFailed: false };
  const current = candidate.revisions.every((revision) => {
    const slug = findCheckout(facts.checkouts, revision.project)?.slug;
    return slug !== undefined && facts.currentDigests.get(slug) === revision.treeDigest;
  });
  if (!current) return { candidateCurrentPassed: false, candidateCurrentFailed: false };
  return {
    candidateCurrentPassed: candidate.status === 'passed',
    candidateCurrentFailed: candidate.status !== 'passed',
  };
}

/**
 * Pure deterministic checklist derivation for an implementing coding run.
 * Every row follows an explicit ordered predicate list (first match wins).
 */
export function codingChecklist(plan: PlanContract, facts: CodingProgressFacts): RunChecklist {
  const plannedCheckouts = unpublishedPlanCheckouts(plan, []);
  const allPlannedPublished =
    plannedCheckouts.length > 0 &&
    unpublishedPlanCheckouts(plan, [...facts.publishedSlugs]).length === 0;
  const somePublished = facts.publishedSlugs.size > 0;
  const showBaseline = plan.acceptance.comparison.applies === true;
  const showPublish =
    plan.deliverable !== 'sandbox_only' && facts.publishEnabled && plannedCheckouts.length > 0;

  const { checksReady, hasCurrentCheckFailure, hasCurrentCheckProgress } = verificationFacts(facts);
  const { candidateCurrentPassed, candidateCurrentFailed } = candidateFacts(facts);

  // 1. Baseline (when included)
  let baselineStatus: RunStepStatus | undefined;
  if (showBaseline) {
    if (facts.activePhase === 'baseline') baselineStatus = 'in_progress';
    else if (facts.acceptance?.baseline != null) baselineStatus = 'done';
    else if (facts.edited) baselineStatus = 'skipped';
    else if (facts.acceptance?.blocked != null) baselineStatus = 'failed';
    else baselineStatus = 'pending';
  }

  // 2. Verify (evaluated before Implement so Implement can reference `verifyStatus`)
  let verifyStatus: RunStepStatus;
  if (facts.activePhase === 'checking') verifyStatus = 'in_progress';
  else if (facts.acceptance?.blocked != null) verifyStatus = 'failed';
  else if (hasCurrentCheckFailure || candidateCurrentFailed) verifyStatus = 'failed';
  else if (checksReady && candidateCurrentPassed) verifyStatus = 'done';
  else if (checksReady || candidateCurrentPassed || hasCurrentCheckProgress)
    verifyStatus = 'in_progress';
  else verifyStatus = 'pending';

  // 3. Implement
  let implementStatus: RunStepStatus;
  if (facts.activePhase === 'editing') implementStatus = 'in_progress';
  else if ((!facts.publishFailed && allPlannedPublished) || verifyStatus === 'done')
    implementStatus = 'done';
  else if (facts.edited) implementStatus = 'in_progress';
  else if (!showBaseline || baselineStatus === 'done' || baselineStatus === 'skipped')
    implementStatus = 'in_progress';
  else implementStatus = 'pending';

  // 4. Publish (when included)
  let publishStatus: RunStepStatus | undefined;
  if (showPublish) {
    if (facts.activePhase === 'publishing') publishStatus = 'in_progress';
    else if (facts.publishFailed) publishStatus = 'failed';
    else if (allPlannedPublished) publishStatus = 'done';
    else if (somePublished) publishStatus = 'in_progress';
    else publishStatus = 'pending';
  }

  const fileCount = plannedFiles(plan).length;
  const implementTitle =
    fileCount > 0
      ? `Implement changes (${fileCount} ${fileCount === 1 ? 'file' : 'files'})`
      : 'Implement changes';
  const steps: RunStep[] = [];
  if (showBaseline && baselineStatus !== undefined)
    steps.push({ title: 'Reproduce baseline', status: baselineStatus });
  steps.push({ title: implementTitle, status: implementStatus });
  steps.push({ title: 'Verify changes', status: verifyStatus });
  if (showPublish && publishStatus !== undefined)
    steps.push({
      title: plannedCheckouts.length > 1 ? 'Publish merge requests' : 'Publish merge request',
      status: publishStatus,
    });

  return { steps };
}
