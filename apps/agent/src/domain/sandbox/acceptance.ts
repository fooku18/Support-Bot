/**
 * The confirmed plan's acceptance case and its evidence
 * (`workspaces/<id>/acceptance.json`, plan "Sandbox end-to-end verification
 * and frontend recordings"). The plan names one observable case: what to
 * observe, its fixture, the participating services and checkouts, the
 * expected result and the interface it is observed through. Confirming the
 * plan records the case. The `acceptance` tool records two runs of the
 * case's command:
 *
 * - the **baseline** on the base revisions (every participating checkout
 *   without a change against its clone), which for a defect demonstrates the
 *   reported behaviour: a failing assertion is the expected outcome there,
 *   kept apart from the candidate's verification;
 * - the **candidate** on the changed trees, which must pass.
 *
 * Each run records the revisions of every participating checkout (the base
 * commit and the mirror's tree digest), so a change to any of them makes the
 * candidate stale, also a backend-only edit in another repository of a
 * multi-repository case. A browser case keeps the recording a command made
 * of the same scripted flow on each side (Before and After). A case may say
 * why a base comparison doesn't apply (an internal refactor), and the
 * `acceptance` tool records a case that can't run (a missing service or
 * fixture) as blocked: different outcomes, both shown in the merge request.
 *
 * `publish` checks the evidence of a participating checkout before anything
 * reaches GitLab (`acceptanceVerdict`): a missing, failed, stale or blocked
 * candidate, or a browser case with a base comparison but no After recording, refuses; a
 * missing or unexpected baseline is surfaced in the merge request.
 */
import fs from 'node:fs';
import { readPlanConfirmation } from './plan.js';
import { findCheckout, type CheckoutRecord } from '../publication/checkouts.js';
import path from 'node:path';
import type { WorkspacePaths } from '../../infrastructure/storage/workspace-paths.js';

export const ACCEPTANCE_INTERFACES = ['browser', 'api', 'worker', 'cli', 'library'] as const;
export type AcceptanceInterface = (typeof ACCEPTANCE_INTERFACES)[number];

/** The plan's one observable acceptance case. */
export interface AcceptanceCase {
  /** The behaviour to observe, as a reviewer would check it. */
  case: string;
  /** The data and setup the case runs with. */
  fixture: string;
  /** The participating apps and services. */
  services: string[];
  /** The checkouts the case runs across (project paths, IDs or checkout names). */
  projects: string[];
  /** What the candidate must show. */
  expected: string;
  /** How the case is observed: a browser flow is recorded on both sides. */
  interface: AcceptanceInterface;
  /** Whether a base reproduction and comparison apply; otherwise why not. */
  comparison: { applies: true } | { applies: false; reason: string };
}

/** One checkout's revision in a run. */
export interface AcceptanceRevision {
  slug: string;
  project: string;
  baseCommit: string;
  /** The mirror's tree digest when the run ended. */
  treeDigest: string;
}

export interface AcceptanceRun {
  command: string;
  /** The checkout the command ran in, and its directory there. */
  slug: string;
  cwd: string | null;
  status: 'passed' | 'failed' | 'timed_out';
  exitCode: number | null;
  /** Every participating checkout (sorted by slug). */
  revisions: AcceptanceRevision[];
  /** Baseline only: every participating checkout had no change against its clone. */
  atBase: boolean;
  /** The recording in the sandbox's media directory, if one was imported. */
  video: string | null;
  runSeq: number;
  atMs: number;
}

export interface AcceptanceState {
  version: 1;
  /** The confirmed plan the case belongs to. */
  planSha256: string;
  case: AcceptanceCase;
  baseline: AcceptanceRun | null;
  candidate: AcceptanceRun | null;
  /** A prerequisite is missing: the case can't run until it exists. */
  blocked: { reason: string; atMs: number; runSeq: number } | null;
}

const file = (paths: WorkspacePaths) => path.join(paths.root, 'acceptance.json');

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

function asCase(value: unknown): AcceptanceCase | null {
  if (value === null || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  const comparison = c.comparison as Record<string, unknown> | null | undefined;
  if (
    !text(c.case, 1000) ||
    !text(c.fixture, 1000) ||
    !text(c.expected, 1000) ||
    !Array.isArray(c.services) ||
    !c.services.every((s) => text(s, 200)) ||
    !Array.isArray(c.projects) ||
    c.projects.length === 0 ||
    !c.projects.every((p) => text(p, 300)) ||
    !ACCEPTANCE_INTERFACES.includes(c.interface as AcceptanceInterface) ||
    comparison === null ||
    typeof comparison !== 'object' ||
    !(
      comparison.applies === true ||
      (comparison.applies === false && text(comparison.reason, 1000))
    )
  )
    return null;
  return value as AcceptanceCase;
}

function asRun(value: unknown): AcceptanceRun | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const r = value as Record<string, unknown>;
  return typeof r.command === 'string' &&
    typeof r.slug === 'string' &&
    (r.cwd === null || typeof r.cwd === 'string') &&
    ['passed', 'failed', 'timed_out'].includes(r.status as string) &&
    (r.exitCode === null || typeof r.exitCode === 'number') &&
    Array.isArray(r.revisions) &&
    r.revisions.every(
      (v: Record<string, unknown>) =>
        typeof v?.slug === 'string' &&
        typeof v.project === 'string' &&
        typeof v.baseCommit === 'string' &&
        typeof v.treeDigest === 'string',
    ) &&
    typeof r.atBase === 'boolean' &&
    (r.video === null || typeof r.video === 'string') &&
    typeof r.runSeq === 'number' &&
    typeof r.atMs === 'number'
    ? (value as AcceptanceRun)
    : undefined;
}

/**
 * The workspace's acceptance record: null when there is none. A record that
 * can't be read or isn't one throws: publication never treats lost evidence
 * as "no case".
 */
export function readAcceptance(paths: WorkspacePaths): AcceptanceState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value = JSON.parse(raw) as Record<string, unknown>;
  const acceptance = asCase(value?.case);
  const baseline = asRun(value?.baseline);
  const candidate = asRun(value?.candidate);
  const blocked = value?.blocked as AcceptanceState['blocked'] | undefined;
  if (
    value?.version !== 1 ||
    typeof value.planSha256 !== 'string' ||
    acceptance === null ||
    baseline === undefined ||
    candidate === undefined ||
    !(
      blocked === null ||
      (typeof blocked === 'object' &&
        typeof blocked?.reason === 'string' &&
        typeof blocked.atMs === 'number')
    )
  )
    throw new Error('the acceptance record is damaged');
  return value as unknown as AcceptanceState;
}

export function readConfirmedAcceptance(paths: WorkspacePaths): AcceptanceState | null {
  const state = readAcceptance(paths);
  const plan = readPlanConfirmation(paths);
  if (plan?.requiresAcceptance && state?.planSha256 !== plan.planSha256)
    throw new Error('the acceptance case of the confirmed plan is missing; confirm the plan again');
  return state;
}

function write(paths: WorkspacePaths, state: AcceptanceState): void {
  fs.mkdirSync(paths.root, { recursive: true });
  const target = file(paths);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

const sameCase = (a: AcceptanceCase, b: AcceptanceCase) => JSON.stringify(a) === JSON.stringify(b);

/**
 * At the plan's confirmation: the case of the confirmed plan. A revised plan
 * with the same case keeps its runs (a baseline can only be taken before the
 * first edit); another case starts without any.
 */
export function recordAcceptanceCase(
  paths: WorkspacePaths,
  acceptance: AcceptanceCase,
  planSha256: string,
): void {
  const previous = (() => {
    try {
      return readAcceptance(paths);
    } catch {
      return null;
    }
  })();
  const keep = previous !== null && sameCase(previous.case, acceptance);
  write(paths, {
    version: 1,
    planSha256,
    case: acceptance,
    baseline: keep ? previous.baseline : null,
    candidate: keep ? previous.candidate : null,
    blocked: keep ? previous.blocked : null,
  });
}

export function clearAcceptanceCandidate(paths: WorkspacePaths): (() => void) | undefined {
  const state = readAcceptance(paths);
  if (!state?.candidate) return;
  write(paths, { ...state, candidate: null });
  return () => write(paths, state);
}

/** Records a baseline or candidate run; a run that took place clears a blocker. */
export function recordAcceptanceRun(
  paths: WorkspacePaths,
  phase: 'baseline' | 'candidate',
  run: AcceptanceRun,
): AcceptanceState {
  const state = readAcceptance(paths);
  if (state === null) throw new Error('no acceptance case is recorded');
  const next: AcceptanceState = { ...state, [phase]: run, blocked: null };
  write(paths, next);
  return next;
}

export function recordAcceptanceBlocked(
  paths: WorkspacePaths,
  reason: string,
  runSeq: number,
): AcceptanceState {
  const state = readAcceptance(paths);
  if (state === null) throw new Error('no acceptance case is recorded');
  const next: AcceptanceState = {
    ...state,
    candidate: null,
    blocked: { reason, atMs: Date.now(), runSeq },
  };
  write(paths, next);
  return next;
}

const inline = (value: string) => value.replace(/\s+/g, ' ').trim();
const oneLine = (value: string, max = 300) => inline(value).slice(0, max);

/** The case as the plan's question and the coding run's prompt show it. */
export function describeAcceptanceCase(acceptance: AcceptanceCase): string {
  return [
    `Acceptance case: ${inline(acceptance.case)}`,
    `- Fixture: ${inline(acceptance.fixture)}`,
    `- Services: ${acceptance.services.map(inline).join(', ') || 'none'}; checkouts: ${acceptance.projects.map(inline).join(', ')}`,
    `- Expected: ${inline(acceptance.expected)}`,
    `- Observed through: ${acceptance.interface}${acceptance.interface === 'browser' ? (acceptance.comparison.applies ? ' (recorded Before and After)' : ' (recorded After)') : ''}`,
    acceptance.comparison.applies
      ? '- Base comparison: reproduce it on the base revisions before the first edit'
      : `- Base comparison: not applicable (${inline(acceptance.comparison.reason)})`,
  ].join('\n');
}

const revisionsText = (run: AcceptanceRun, which: 'base' | 'tree') =>
  run.revisions
    .map((r) =>
      which === 'base'
        ? `${r.project}@${r.baseCommit.slice(0, 12)}`
        : `${r.project} tree ${r.treeDigest.slice(0, 12)}`,
    )
    .join(', ');

const commandText = (run: AcceptanceRun) =>
  `\`${run.command.replace(/`/g, "'").slice(0, 160)}\` (exit ${run.exitCode ?? 'n/a'})`;

/** What publication does with a checkout's acceptance evidence. */
export interface AcceptanceVerdict {
  missingCase?: true;
  passedCase?: true;
  /** Why publication is refused; null when it may go on. */
  refusal: string | null;
  /** The merge request's acceptance lines (also for a checkout outside the case). */
  section: string[];
  /** The recordings to attach, labelled. */
  media: Array<{ name: string; label: string; ifMissing?: string }>;
}

/**
 * The evidence check of `publish` for the checkout `slug`, with `digests`
 * the mirror's current tree digest of every recorded checkout (taken under
 * the mirror's lock). Only the candidate gates: it is the case's passing
 * verification and can always run again. A baseline can only be taken
 * before the first edit, so a missing or unexpected one is shown, never
 * refused.
 */
export function acceptanceVerdict(
  state: AcceptanceState | null,
  slug: string,
  digests: Map<string, string>,
  checkouts: readonly Pick<CheckoutRecord, 'project' | 'projectId' | 'slug'>[],
): AcceptanceVerdict {
  if (state === null)
    return {
      refusal: null,
      missingCase: true,
      section: ['Acceptance: no acceptance case was declared with the confirmed plan.'],
      media: [],
    };
  const { case: acceptance, baseline, candidate, blocked } = state;
  const header = [
    `Acceptance case: ${oneLine(acceptance.case)}`,
    `Expected: ${oneLine(acceptance.expected)} | Fixture: ${oneLine(acceptance.fixture, 200)} | Services: ${acceptance.services.map((s) => oneLine(s, 80)).join(', ') || 'none'}`,
  ];
  const refuse = (reason: string): AcceptanceVerdict => ({
    refusal: reason,
    section: header,
    media: [],
  });
  const participants = new Set(
    acceptance.projects
      .map((project) => findCheckout(checkouts, project)?.slug)
      .filter((value) => value !== undefined),
  );
  if (!participants.size)
    return refuse(
      `no checkout resolves the confirmed acceptance projects: ${acceptance.projects.join(', ')}. Clone them or propose the plan again with the correct projects.`,
    );
  if (!participants.has(slug))
    return {
      refusal: null,
      section: ['Acceptance: this repository is not part of the acceptance case.'],
      media: [],
    };
  if (blocked !== null)
    return refuse(
      `the acceptance case is blocked: ${oneLine(blocked.reason)}. Tell the user what is missing; publication waits until the case can run (then record it with acceptance again).`,
    );
  if (candidate === null)
    return refuse(
      'the acceptance case has no candidate run. Run it with the acceptance tool (phase candidate) on the changed trees first; if a service or fixture it needs is unavailable, record that with phase blocked and tell the user.',
    );
  if (candidate.status !== 'passed')
    return refuse(
      `the acceptance case's candidate run ${candidate.status === 'timed_out' ? 'timed out' : 'failed'} (${commandText(candidate)}). Fix the change and run the candidate again.`,
    );
  const stale = candidate.revisions.filter((r) => digests.get(r.slug) !== r.treeDigest);
  if (stale.length > 0)
    return refuse(
      `the acceptance case's candidate run is stale: ${stale.map((r) => r.project).join(', ')} changed since it ran. Run the candidate again on the current trees.`,
    );
  const browser = acceptance.interface === 'browser' && acceptance.comparison.applies;
  if (browser && candidate.video === null)
    return refuse(
      "the acceptance case is a browser flow, but its candidate run kept no recording. Run the candidate again with video: the path of the recording the flow's command wrote (the same steps, fixture and viewport as the baseline).",
    );

  const lines = [...header];
  const exceptions: string[] = [];
  const media: AcceptanceVerdict['media'] = [];
  if (!acceptance.comparison.applies) {
    exceptions.push(`base comparison not applicable: ${oneLine(acceptance.comparison.reason)}`);
  } else if (baseline === null) {
    exceptions.push('no baseline was recorded on the base revisions');
  } else {
    const sameParticipants =
      baseline.revisions.map((r) => r.slug).join(',') ===
      candidate.revisions.map((r) => r.slug).join(',');
    const outcome =
      baseline.status === 'passed'
        ? 'passed: the reported behaviour was not reproduced'
        : `${baseline.status === 'timed_out' ? 'timed out' : 'failed'} as expected`;
    lines.push(
      `Baseline (${revisionsText(baseline, baseline.atBase ? 'base' : 'tree')}): ${outcome}, ${commandText(baseline)}`,
    );
    if (baseline.status === 'passed')
      exceptions.push('the baseline passed: the defect was not reproduced');
    if (!baseline.atBase) exceptions.push('the baseline did not run on unchanged base revisions');
    if (!sameParticipants)
      exceptions.push('the baseline ran across other checkouts than the candidate');
    if (baseline.slug !== candidate.slug || baseline.cwd !== candidate.cwd)
      exceptions.push(
        'the baseline ran in a different checkout or working directory than the candidate',
      );
    if (baseline.command !== candidate.command)
      exceptions.push('the baseline ran another command than the candidate');
    if (browser) {
      if (baseline.video === null) exceptions.push('no Before recording was kept');
      else
        media.push({
          name: baseline.video,
          label: baseline.atBase ? 'Before (base revisions)' : 'Before (modified checkout)',
          ifMissing: 'no Before recording was kept',
        });
    }
  }
  lines.push(`Candidate (${revisionsText(candidate, 'tree')}): passed, ${commandText(candidate)}`);
  if (acceptance.interface === 'browser' && candidate.video !== null)
    media.push({
      name: candidate.video,
      label: 'After (this change)',
      ...(acceptance.comparison.applies ? {} : { ifMissing: 'no After recording was kept' }),
    });
  else if (acceptance.interface === 'browser' && !acceptance.comparison.applies)
    exceptions.push('no After recording was kept');
  if (exceptions.length > 0) lines.push(`Acceptance exceptions: ${exceptions.join('; ')}.`);
  return { refusal: null, passedCase: true, section: lines, media };
}
