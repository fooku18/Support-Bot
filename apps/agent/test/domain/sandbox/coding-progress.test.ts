import { describe, expect, it } from 'vitest';
import type {
  CheckoutRecord,
  VerificationRecord,
} from '../../../src/domain/publication/checkouts.js';
import type { AcceptanceRun, AcceptanceState } from '../../../src/domain/sandbox/acceptance.js';
import {
  codingChecklist,
  derivePublishedState,
  validateCodingPlan,
  type CodingProgressFacts,
} from '../../../src/domain/sandbox/coding-progress.js';
import type { PlanContract } from '../../../src/domain/sandbox/plan-contract.js';

const SLUG = 'group__app';
const PROJECT = 'group/app';
const SLUG2 = 'group__web';
const PROJECT2 = 'group/web';

function makePlan(overrides: Partial<PlanContract> = {}): PlanContract {
  return {
    goal: 'Fix discount calculation',
    deliverable: 'merge_request',
    acceptance: {
      case: 'Discounted price renders correctly',
      fixture: 'product 42',
      services: ['api'],
      projects: [PROJECT],
      expected: '9.00 EUR',
      interface: 'api',
      comparison: { applies: true },
    },
    changes: [
      {
        file: `${SLUG}/src/price.ts`,
        what: 'Apply discount rounding',
        symbols: [{ name: 'price', new: false, search: 'price(', callers: [] }],
      },
      {
        file: `${SLUG}/test/price.test.ts`,
        what: 'Add regression test',
        symbols: [],
        noSymbolsBecause: 'test file',
      },
    ],
    checks: [{ cwd: SLUG, command: 'npm test' }],
    assumptions: [],
    ...overrides,
  };
}

function makeCheckout(overrides: Partial<CheckoutRecord> = {}): CheckoutRecord {
  return {
    slug: SLUG,
    host: 'gitlab.example.com',
    project: PROJECT,
    projectId: 42,
    defaultBranch: 'main',
    baseBranch: 'main',
    baseCommit: 'a'.repeat(40),
    taskBranch: 'support-agent/0123456789abcdef',
    webUrl: null,
    clonedAtMs: 1_000,
    verifications: [],
    ...overrides,
  };
}

function makeVerification(overrides: Partial<VerificationRecord> = {}): VerificationRecord {
  return {
    command: 'npm test',
    cwd: '',
    status: 'passed',
    exitCode: 0,
    treeDigest: 'd1',
    durationMs: 100,
    runSeq: 1,
    atMs: 2_000,
    ...overrides,
  };
}

function makeAcceptanceRun(overrides: Partial<AcceptanceRun> = {}): AcceptanceRun {
  return {
    command: 'npm run acceptance',
    slug: SLUG,
    cwd: '',
    status: 'passed',
    exitCode: 0,
    revisions: [{ slug: SLUG, project: PROJECT, baseCommit: 'a'.repeat(40), treeDigest: 'd1' }],
    atBase: false,
    video: null,
    runSeq: 1,
    atMs: 3_000,
    ...overrides,
  };
}

function makeAcceptance(
  plan: PlanContract,
  overrides: Partial<AcceptanceState> = {},
): AcceptanceState {
  return {
    version: 1,
    planSha256: 'hash-1',
    case: plan.acceptance,
    baseline: null,
    candidate: null,
    blocked: null,
    ...overrides,
  };
}

function makeFacts(overrides: Partial<CodingProgressFacts> = {}): CodingProgressFacts {
  return {
    publishEnabled: true,
    activePhase: 'none',
    edited: false,
    changedSlugs: new Set(),
    currentDigests: new Map([[SLUG, 'd0']]),
    checkouts: [makeCheckout()],
    acceptance: null,
    publishedSlugs: new Set(),
    publishFailed: false,
    ...overrides,
  };
}

describe('validateCodingPlan', () => {
  it('accepts a valid PlanContract and rejects missing, damaged, or structurally incomplete inputs', () => {
    const valid = makePlan();
    expect(validateCodingPlan(valid)).toEqual(valid);
    expect(validateCodingPlan(undefined)).toBeNull();
    expect(validateCodingPlan(null)).toBeNull();
    expect(validateCodingPlan('not-an-object')).toBeNull();
    expect(validateCodingPlan({ ...valid, goal: '   ' })).toBeNull();
    expect(validateCodingPlan({ ...valid, deliverable: 'invalid' })).toBeNull();
    expect(validateCodingPlan({ ...valid, acceptance: {} })).toBeNull();
    expect(
      validateCodingPlan({ ...valid, acceptance: { ...valid.acceptance, expected: '' } }),
    ).toBeNull();
    expect(
      validateCodingPlan({ ...valid, acceptance: { ...valid.acceptance, projects: [] } }),
    ).toBeNull();
    expect(
      validateCodingPlan({
        ...valid,
        acceptance: { ...valid.acceptance, interface: 'unknown' },
      }),
    ).toBeNull();
    expect(
      validateCodingPlan({
        ...valid,
        acceptance: { ...valid.acceptance, comparison: { applies: false } },
      }),
    ).toBeNull();
    expect(validateCodingPlan({ ...valid, changes: [] })).toBeNull();
    expect(validateCodingPlan({ ...valid, changes: [{ file: 'a', symbols: 'bad' }] })).toBeNull();
    expect(
      validateCodingPlan({
        ...valid,
        changes: [{ file: 'a', what: 'x', symbols: [{ name: 'x', callers: [{ path: 123 }] }] }],
      }),
    ).toBeNull();
    expect(validateCodingPlan({ ...valid, checks: [{ cwd: SLUG }] })).toBeNull();
    // A plan stored before ciOnly existed has none.
    const check = { cwd: SLUG, command: 'npm test' };
    for (const ciOnly of [undefined, true, false]) {
      const marked = { ...valid, checks: [ciOnly === undefined ? check : { ...check, ciOnly }] };
      expect(validateCodingPlan(marked)).toEqual(marked);
    }
    expect(validateCodingPlan({ ...valid, checks: [{ ...check, ciOnly: 'yes' }] })).toBeNull();
    expect(validateCodingPlan({ ...valid, assumptions: undefined })).toBeNull();
  });
});

describe('derivePublishedState', () => {
  const checkouts = [
    makeCheckout(),
    makeCheckout({ slug: SLUG2, project: PROJECT2, projectId: 43 }),
  ];

  it('filters strictly to the current run, maps projects to slugs, and clears confirmed slugs on failure/uncertainty', () => {
    const state = derivePublishedState(
      [
        { run_id: 'other-run', project: PROJECT, outcome: 'confirmed' },
        { run_id: 'other-run', project: PROJECT2, outcome: 'uncertain' },
        { run_id: 'run-1', project: PROJECT, outcome: 'confirmed' },
      ],
      'run-1',
      checkouts,
    );
    expect([...state.publishedSlugs]).toEqual([SLUG]);
    expect(state.publishFailed).toBe(false);

    const replaced = derivePublishedState(
      [
        { run_id: 'run-1', project: PROJECT, outcome: 'confirmed' },
        { run_id: 'run-1', project: PROJECT, outcome: 'uncertain' },
      ],
      'run-1',
      checkouts,
    );
    expect([...replaced.publishedSlugs]).toEqual([]);
    expect(replaced.publishFailed).toBe(true);

    const failed = derivePublishedState(
      [{ run_id: 'run-1', project: PROJECT, outcome: 'failed' }],
      'run-1',
      checkouts,
    );
    expect([...failed.publishedSlugs]).toEqual([]);
    expect(failed.publishFailed).toBe(true);
  });
});

describe('codingChecklist', () => {
  it('handles missing acceptance record (null) cleanly without false done or failed states', () => {
    const plan = makePlan();
    const list = codingChecklist(plan, makeFacts({ acceptance: null }));
    expect(list.steps).toEqual([
      { title: 'Reproduce baseline', status: 'pending' },
      { title: 'Implement changes (2 files)', status: 'pending' },
      { title: 'Verify changes', status: 'pending' },
      { title: 'Publish merge request', status: 'pending' },
    ]);
  });

  it('omits Baseline when comparison.applies is false and starts Implement in_progress', () => {
    const plan = makePlan({
      acceptance: {
        ...makePlan().acceptance,
        comparison: { applies: false, reason: 'internal refactor' },
      },
    });
    const list = codingChecklist(plan, makeFacts({ acceptance: makeAcceptance(plan) }));
    expect(list.steps).toEqual([
      { title: 'Implement changes (2 files)', status: 'in_progress' },
      { title: 'Verify changes', status: 'pending' },
      { title: 'Publish merge request', status: 'pending' },
    ]);
  });

  it('treats a recorded failing baseline as done (valid reproduction) and supports re-running baseline', () => {
    const plan = makePlan();
    const acceptance = makeAcceptance(plan, {
      baseline: makeAcceptanceRun({ status: 'failed', exitCode: 1, atBase: true }),
    });
    expect(codingChecklist(plan, makeFacts({ acceptance })).steps.slice(0, 2)).toEqual([
      { title: 'Reproduce baseline', status: 'done' },
      { title: 'Implement changes (2 files)', status: 'in_progress' },
    ]);
    // Active phase beats recorded baseline on re-run.
    expect(
      codingChecklist(plan, makeFacts({ acceptance, activePhase: 'baseline' })).steps[0],
    ).toEqual({ title: 'Reproduce baseline', status: 'in_progress' });
  });

  it('marks Baseline skipped once edited even if acceptance is blocked, and shows blocked on Verify', () => {
    const plan = makePlan();
    const blocked = { reason: 'staging fixture unavailable', runSeq: 1, atMs: 4_000 };
    const beforeEdit = codingChecklist(
      plan,
      makeFacts({ acceptance: makeAcceptance(plan, { blocked }), edited: false }),
    );
    expect(beforeEdit.steps.map((s) => s.status)).toEqual([
      'failed',
      'pending',
      'failed',
      'pending',
    ]);

    const afterEdit = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, { blocked }),
        edited: true,
        changedSlugs: new Set([SLUG]),
      }),
    );
    expect(afterEdit.steps.map((s) => s.status)).toEqual([
      'skipped',
      'in_progress',
      'failed',
      'pending',
    ]);
  });

  it('keeps Verify pending on pre-edit checks and ignores timed-out CI jobs like verificationReadiness', () => {
    const plan = makePlan();
    const acceptance = makeAcceptance(plan, {
      baseline: makeAcceptanceRun({ status: 'failed', atBase: true }),
      candidate: makeAcceptanceRun({ status: 'passed' }),
    });

    // Pre-edit: changedSlugs empty, even with a base check recorded.
    const preEdit = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, { baseline: makeAcceptanceRun({ status: 'failed' }) }),
        edited: false,
        changedSlugs: new Set(),
        checkouts: [makeCheckout({ verifications: [makeVerification({ treeDigest: 'd0' })] })],
      }),
    );
    expect(preEdit.steps[2]).toEqual({ title: 'Verify changes', status: 'pending' });
    expect(preEdit.steps[1]).toEqual({
      title: 'Implement changes (2 files)',
      status: 'in_progress',
    });

    // Post-edit with a passing check + a timed-out CI job (excluded by verificationReadiness):
    const timedOutCi = makeVerification({
      command: 'ci-lint',
      status: 'timed_out',
      treeDigest: 'd1',
      ciJob: { name: 'lint', scriptHash: 'abc' },
    });
    const withTimedOutCi = codingChecklist(
      plan,
      makeFacts({
        acceptance,
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd1']]),
        checkouts: [
          makeCheckout({ verifications: [makeVerification({ treeDigest: 'd1' }), timedOutCi] }),
        ],
      }),
    );
    expect(withTimedOutCi.steps[1]).toEqual({
      title: 'Implement changes (2 files)',
      status: 'done',
    });
    expect(withTimedOutCi.steps[2]).toEqual({ title: 'Verify changes', status: 'done' });

    // Timed-out ordinary verify check still marks Verify failed.
    const withTimedOutVerify = codingChecklist(
      plan,
      makeFacts({
        acceptance,
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd1']]),
        checkouts: [
          makeCheckout({
            verifications: [
              makeVerification({ treeDigest: 'd1' }),
              makeVerification({ command: 'npm run lint', status: 'timed_out', treeDigest: 'd1' }),
            ],
          }),
        ],
      }),
    );
    expect(withTimedOutVerify.steps[2]).toEqual({ title: 'Verify changes', status: 'failed' });
  });

  it('respects pre-existing declared check failures and timed-out/failed candidates', () => {
    const plan = makePlan();
    const checkoutWithPreexisting = makeCheckout({
      verifications: [
        makeVerification({ command: 'npm test', status: 'passed', treeDigest: 'd1' }),
        makeVerification({
          command: 'npm run legacy',
          status: 'failed',
          exitCode: 1,
          treeDigest: 'd1',
          preexisting: 'Known failure on main pipeline #400',
        }),
      ],
    });
    const ok = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, {
          baseline: makeAcceptanceRun({ status: 'failed' }),
          candidate: makeAcceptanceRun({ status: 'passed' }),
        }),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd1']]),
        checkouts: [checkoutWithPreexisting],
      }),
    );
    expect(ok.steps[2]).toEqual({ title: 'Verify changes', status: 'done' });

    const candidateTimedOut = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, {
          baseline: makeAcceptanceRun({ status: 'failed' }),
          candidate: makeAcceptanceRun({ status: 'timed_out' }),
        }),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd1']]),
        checkouts: [checkoutWithPreexisting],
      }),
    );
    expect(candidateTimedOut.steps[2]).toEqual({ title: 'Verify changes', status: 'failed' });

    // Unresolved exec failedCheck at current digest marks Verify failed.
    const withExecFailedCheck = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, {
          baseline: makeAcceptanceRun({ status: 'failed' }),
          candidate: makeAcceptanceRun({ status: 'passed' }),
        }),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd1']]),
        checkouts: [
          makeCheckout({
            verifications: [makeVerification({ treeDigest: 'd1' })],
            failedChecks: [
              { command: 'npm run lint', cwd: '', treeDigest: 'd1', runSeq: 1, atMs: 2_500 },
            ],
          }),
        ],
      }),
    );
    expect(withExecFailedCheck.steps[2]).toEqual({ title: 'Verify changes', status: 'failed' });
  });

  it('tracks candidate and check freshness independently after re-edits (partial -> in_progress)', () => {
    const plan = makePlan();
    // Candidate passed at d1, then re-edited to d2, then verify passed at d2 -> candidate is stale!
    const staleCandidate = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, {
          baseline: makeAcceptanceRun({ status: 'failed' }),
          candidate: makeAcceptanceRun({
            status: 'passed',
            revisions: [
              { slug: SLUG, project: PROJECT, baseCommit: 'a'.repeat(40), treeDigest: 'd1' },
            ],
          }),
        }),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd2']]),
        checkouts: [makeCheckout({ verifications: [makeVerification({ treeDigest: 'd2' })] })],
      }),
    );
    expect(staleCandidate.steps[2]).toEqual({ title: 'Verify changes', status: 'in_progress' });
    expect(staleCandidate.steps[1]).toEqual({
      title: 'Implement changes (2 files)',
      status: 'in_progress',
    });

    // Verify passed at d1, then re-edited to d2, then candidate passed at d2 -> checks are stale!
    const staleChecks = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan, {
          baseline: makeAcceptanceRun({ status: 'failed' }),
          candidate: makeAcceptanceRun({
            status: 'passed',
            revisions: [
              { slug: SLUG, project: PROJECT, baseCommit: 'a'.repeat(40), treeDigest: 'd2' },
            ],
          }),
        }),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd2']]),
        checkouts: [makeCheckout({ verifications: [makeVerification({ treeDigest: 'd1' })] })],
      }),
    );
    expect(staleChecks.steps[2]).toEqual({ title: 'Verify changes', status: 'in_progress' });

    // One check fails while another passes -> failed beats partial progress.
    const mixed = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan),
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd2']]),
        checkouts: [
          makeCheckout({
            verifications: [
              makeVerification({ command: 'npm test', status: 'passed', treeDigest: 'd2' }),
              makeVerification({
                command: 'npm run lint',
                status: 'failed',
                exitCode: 1,
                treeDigest: 'd2',
              }),
            ],
          }),
        ],
      }),
    );
    expect(mixed.steps[2]).toEqual({ title: 'Verify changes', status: 'failed' });

    // Active retry beats previous failure.
    const retrying = codingChecklist(
      plan,
      makeFacts({
        acceptance: makeAcceptance(plan),
        activePhase: 'checking',
        edited: true,
        changedSlugs: new Set([SLUG]),
        currentDigests: new Map([[SLUG, 'd2']]),
        checkouts: [
          makeCheckout({
            verifications: [
              makeVerification({
                command: 'npm run lint',
                status: 'failed',
                exitCode: 1,
                treeDigest: 'd2',
              }),
            ],
          }),
        ],
      }),
    );
    expect(retrying.steps[2]).toEqual({ title: 'Verify changes', status: 'in_progress' });
  });

  it('handles multi-repo partial publish, repeat publish failure precedence, sandbox_only, publish=off, and generated-only plans', () => {
    const multiPlan = makePlan({
      changes: [
        { file: `${SLUG}/src/a.ts`, what: 'A', symbols: [], noSymbolsBecause: 'x' },
        { file: `${SLUG2}/src/b.ts`, what: 'B', symbols: [], noSymbolsBecause: 'x' },
      ],
    });
    const partial = codingChecklist(
      multiPlan,
      makeFacts({ edited: true, publishedSlugs: new Set([SLUG]) }),
    );
    expect(partial.steps[3]).toEqual({ title: 'Publish merge requests', status: 'in_progress' });

    // 1 confirmed + 1 failed/refused -> Publish is failed, never in_progress or done.
    const partialFailed = codingChecklist(
      multiPlan,
      makeFacts({ edited: true, publishedSlugs: new Set([SLUG]), publishFailed: true }),
    );
    expect(partialFailed.steps[3]).toEqual({ title: 'Publish merge requests', status: 'failed' });

    // Confirmed then repeat publish failed -> failed beats allPlannedPublished.
    const repeatFailed = codingChecklist(
      makePlan(),
      makeFacts({ edited: true, publishedSlugs: new Set([SLUG]), publishFailed: true }),
    );
    expect(repeatFailed.steps[3]).toEqual({ title: 'Publish merge request', status: 'failed' });
    expect(repeatFailed.steps[1]).toEqual({
      title: 'Implement changes (2 files)',
      status: 'in_progress',
    });

    // Both confirmed -> done.
    const allPublished = codingChecklist(
      multiPlan,
      makeFacts({ edited: true, publishedSlugs: new Set([SLUG, SLUG2]) }),
    );
    expect(allPublished.steps[3]).toEqual({ title: 'Publish merge requests', status: 'done' });
    expect(allPublished.steps[1]).toEqual({ title: 'Implement changes (2 files)', status: 'done' });

    // sandbox_only omits Publish.
    const sandboxOnly = codingChecklist(
      makePlan({ deliverable: 'sandbox_only' }),
      makeFacts({ publishEnabled: true }),
    );
    expect(sandboxOnly.steps.map((s) => s.title)).toEqual([
      'Reproduce baseline',
      'Implement changes (2 files)',
      'Verify changes',
    ]);

    // publishEnabled: false omits Publish.
    const publishOff = codingChecklist(makePlan(), makeFacts({ publishEnabled: false }));
    expect(publishOff.steps.map((s) => s.title)).toEqual([
      'Reproduce baseline',
      'Implement changes (2 files)',
      'Verify changes',
    ]);

    // Only generated files -> plannedCheckouts is empty, Publish omitted and not vacuously published.
    const generatedOnly = codingChecklist(
      makePlan({
        changes: [
          {
            file: `${SLUG}/package-lock.json`,
            what: 'lockfile',
            symbols: [],
            noSymbolsBecause: 'lock',
          },
        ],
      }),
      makeFacts({ publishEnabled: true }),
    );
    expect(generatedOnly.steps).toEqual([
      { title: 'Reproduce baseline', status: 'pending' },
      { title: 'Implement changes (1 file)', status: 'pending' },
      { title: 'Verify changes', status: 'pending' },
    ]);
  });
});
