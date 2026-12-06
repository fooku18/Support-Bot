/**
 * The acceptance case's record and publication's check of it
 * (`domain/sandbox/acceptance.ts`): a UI defect with a base reproduction and
 * a passing candidate, stale evidence after a backend-only edit to a
 * multi-repository case, an API-only change, an unavailable fixture, and
 * the exceptions the merge request names.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptanceVerdict as verdict,
  describeAcceptanceCase,
  readAcceptance,
  readConfirmedAcceptance,
  recordAcceptanceBlocked,
  recordAcceptanceCase,
  recordAcceptanceRun,
  type AcceptanceCase,
  type AcceptanceRun,
} from '../../../src/domain/sandbox/acceptance.js';
import { recordPlanConfirmation } from '../../../src/domain/sandbox/plan.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function paths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-'));
  dirs.push(dir);
  return workspacePaths(dir, 'a'.repeat(64));
}

const UI: AcceptanceCase = {
  case: 'The checkout button stays disabled for an empty cart',
  fixture: 'an empty cart for the test account',
  services: ['web', 'api'],
  projects: ['shop/web', 'shop/api'],
  expected: 'The button is disabled and reads "Add items first"',
  interface: 'browser',
  comparison: { applies: true },
};

const WEB = { slug: 'shop-web', project: 'shop/web', baseCommit: 'a'.repeat(40) };
const API = { slug: 'shop-api', project: 'shop/api', baseCommit: 'b'.repeat(40) };

function run(overrides: Partial<AcceptanceRun> & { trees: Record<string, string> }): AcceptanceRun {
  const { trees, ...rest } = overrides;
  return {
    command: 'node e2e/empty-cart.mjs',
    slug: WEB.slug,
    cwd: null,
    status: 'passed',
    exitCode: 0,
    revisions: [API, WEB].map((r) => ({ ...r, treeDigest: trees[r.slug] ?? 'missing' })),
    atBase: false,
    video: null,
    runSeq: 1,
    atMs: 1,
    ...rest,
  };
}

const BASE = { 'shop-web': 'web-base', 'shop-api': 'api-base' };
const CHANGED = { 'shop-web': 'web-fixed', 'shop-api': 'api-base' };
const digests = (trees: Record<string, string>) => new Map(Object.entries(trees));

function acceptanceVerdict(
  state: ReturnType<typeof readAcceptance>,
  slug: string,
  trees: Map<string, string>,
) {
  return verdict(state, slug, trees, [
    { ...WEB, projectId: 1 },
    { ...API, projectId: 2 },
  ]);
}

describe('the acceptance record', () => {
  it('requires evidence of this plan after a new confirmation, including after an interrupted write', () => {
    const p = paths();
    const confirmation = {
      confirmedBy: 'U1',
      confirmedAtMs: 1,
      runId: 'run',
      via: 'button' as const,
      planSha256: 'new',
    };
    recordPlanConfirmation(p, confirmation);
    expect(readConfirmedAcceptance(p)).toBeNull();
    recordPlanConfirmation(p, { ...confirmation, requiresAcceptance: true });
    expect(() => readConfirmedAcceptance(p)).toThrow(/confirmed plan is missing/);
    recordAcceptanceCase(p, UI, 'old');
    expect(() => readConfirmedAcceptance(p)).toThrow(/confirmed plan is missing/);
    recordAcceptanceCase(p, UI, 'new');
    expect(readConfirmedAcceptance(p)?.case).toEqual(UI);
  });

  it('is kept with its runs while a revised plan keeps the case, and starts over for another case', () => {
    const p = paths();
    expect(readAcceptance(p)).toBeNull();
    recordAcceptanceCase(p, UI, 'plan-1');
    recordAcceptanceRun(p, 'baseline', run({ trees: BASE, status: 'failed', exitCode: 1 }));
    recordAcceptanceCase(p, UI, 'plan-2');
    expect(readAcceptance(p)).toMatchObject({ planSha256: 'plan-2', baseline: { exitCode: 1 } });
    recordAcceptanceCase(p, { ...UI, expected: 'something else' }, 'plan-3');
    expect(readAcceptance(p)).toMatchObject({ planSha256: 'plan-3', baseline: null });
  });

  it('refuses to read a damaged record instead of treating it as no case', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan-1');
    fs.writeFileSync(path.join(p.root, 'acceptance.json'), '{"version":1}');
    expect(() => readAcceptance(p)).toThrow(/damaged/);
  });

  it('describes the case as the plan question shows it', () => {
    expect(describeAcceptanceCase(UI)).toBe(
      [
        'Acceptance case: The checkout button stays disabled for an empty cart',
        '- Fixture: an empty cart for the test account',
        '- Services: web, api; checkouts: shop/web, shop/api',
        '- Expected: The button is disabled and reads "Add items first"',
        '- Observed through: browser (recorded Before and After)',
        '- Base comparison: reproduce it on the base revisions before the first edit',
      ].join('\n'),
    );
  });
});

describe('acceptanceVerdict', () => {
  it('a UI defect reproduced on the base and passing on the candidate publishes with Before and After', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(
      p,
      'baseline',
      run({
        trees: BASE,
        status: 'failed',
        exitCode: 1,
        atBase: true,
        video: 'video-20261204T120000Z-00000001.mp4',
      }),
    );
    recordAcceptanceRun(
      p,
      'candidate',
      run({ trees: CHANGED, video: 'video-20261204T121000Z-00000002.mp4' }),
    );
    const verdict = acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED));
    expect(verdict.refusal).toBeNull();
    expect(verdict.media).toEqual([
      {
        name: 'video-20261204T120000Z-00000001.mp4',
        label: 'Before (base revisions)',
        ifMissing: 'no Before recording was kept',
      },
      { name: 'video-20261204T121000Z-00000002.mp4', label: 'After (this change)' },
    ]);
    expect(verdict.section.join('\n')).toBe(
      [
        'Acceptance case: The checkout button stays disabled for an empty cart',
        'Expected: The button is disabled and reads "Add items first" | Fixture: an empty cart for the test account | Services: web, api',
        `Baseline (shop/api@${'b'.repeat(12)}, shop/web@${'a'.repeat(12)}): failed as expected, \`node e2e/empty-cart.mjs\` (exit 1)`,
        'Candidate (shop/api tree api-base, shop/web tree web-fixed): passed, `node e2e/empty-cart.mjs` (exit 0)',
      ].join('\n'),
    );
  });

  it("a backend-only edit in the case's other repository makes the candidate stale, for either checkout", () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'video-a.mp4' }));
    const edited = { ...CHANGED, 'shop-api': 'api-edited' };
    for (const slug of [WEB.slug, API.slug]) {
      const verdict = acceptanceVerdict(readAcceptance(p), slug, digests(edited));
      expect(verdict.refusal).toMatch(/candidate run is stale: shop\/api changed/);
      expect(verdict.media).toEqual([]);
    }
  });

  it('without a base comparison an API case needs no recording and a browser case attaches its After video', () => {
    const p = paths();
    const api: AcceptanceCase = {
      ...UI,
      projects: ['shop/api'],
      interface: 'api',
      comparison: { applies: false, reason: 'a new endpoint: the base has nothing to compare' },
    };
    recordAcceptanceCase(p, api, 'plan');
    const candidate = run({
      trees: { 'shop-api': 'api-new' },
      slug: API.slug,
      revisions: [{ ...API, treeDigest: 'api-new' }],
    });
    recordAcceptanceRun(p, 'candidate', candidate);
    const verdict = acceptanceVerdict(
      readAcceptance(p),
      API.slug,
      digests({ 'shop-api': 'api-new' }),
    );
    expect(verdict.refusal).toBeNull();
    expect(verdict.media).toEqual([]);
    expect(verdict.section.at(-1)).toBe(
      'Acceptance exceptions: base comparison not applicable: a new endpoint: the base has nothing to compare.',
    );
    const browser = { ...api, interface: 'browser' as const };
    expect(describeAcceptanceCase(browser)).toContain('browser (recorded After)');
    recordAcceptanceCase(p, browser, 'browser-plan');
    recordAcceptanceRun(p, 'candidate', { ...candidate, video: null });
    const withoutVideo = acceptanceVerdict(
      readAcceptance(p),
      API.slug,
      digests({ 'shop-api': 'api-new' }),
    );
    expect(withoutVideo.refusal).toBeNull();
    expect(withoutVideo.section.at(-1)).toContain('no After recording was kept');
    recordAcceptanceRun(p, 'candidate', { ...candidate, video: 'after.mp4' });
    expect(
      acceptanceVerdict(readAcceptance(p), API.slug, digests({ 'shop-api': 'api-new' })),
    ).toMatchObject({
      refusal: null,
      media: [{ name: 'after.mp4', label: 'After (this change)' }],
    });
  });

  it('an unavailable fixture is blocked, not missing: publication refuses with the blocker until the case runs', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'old.mp4' }));
    recordAcceptanceBlocked(p, 'the payment sandbox the cart needs is not reachable', 3);
    const blocked = acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED));
    expect(blocked.refusal).toMatch(
      /blocked: the payment sandbox the cart needs is not reachable\. Tell the user/,
    );
    expect(readAcceptance(p)?.candidate).toBeNull();
    recordAcceptanceRun(p, 'baseline', run({ trees: BASE, status: 'failed', exitCode: 1 }));
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toMatch(
      /no candidate run/,
    );
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'video-a.mp4' }));
    expect(readAcceptance(p)?.blocked).toBeNull();
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toBeNull();
  });

  it('refuses a missing or failed candidate and a browser candidate without its recording', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toMatch(
      /no candidate run/,
    );
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, status: 'failed', exitCode: 1 }));
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toMatch(
      /candidate run failed .*exit 1/,
    );
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED }));
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toMatch(
      /kept no recording/,
    );
  });

  it('discloses a comparison that ran the same command in another directory', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(p, 'baseline', run({ trees: BASE, cwd: 'api', status: 'failed' }));
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'after.mp4' }));
    expect(
      acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).section.join(' '),
    ).toContain('different checkout or working directory');
  });

  it('names a missing, unexpected or off-base baseline in the merge request instead of refusing', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'video-b.mp4' }));
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED))).toMatchObject({
      refusal: null,
      media: [{ name: 'video-b.mp4', label: 'After (this change)' }],
    });
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).section.at(-1)).toBe(
      'Acceptance exceptions: no baseline was recorded on the base revisions.',
    );
    recordAcceptanceRun(p, 'baseline', run({ trees: BASE, command: 'npm test', atBase: false }));
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).section.at(-1)).toBe(
      'Acceptance exceptions: the baseline passed: the defect was not reproduced; the baseline did not run on unchanged base revisions; the baseline ran another command than the candidate; no Before recording was kept.',
    );
  });

  it('labels an off-base recording with the checkout state that produced it', () => {
    const p = paths();
    recordAcceptanceCase(p, UI, 'plan');
    recordAcceptanceRun(
      p,
      'baseline',
      run({ trees: BASE, atBase: false, video: 'video-before.mp4' }),
    );
    recordAcceptanceRun(p, 'candidate', run({ trees: CHANGED, video: 'video-after.mp4' }));
    const result = acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED));
    expect(result.refusal).toBeNull();
    expect(result.media[0]?.label).toBe('Before (modified checkout)');
    expect(
      result.section.some((line) => line.startsWith('Baseline (') && line.includes(' tree ')),
    ).toBe(true);
  });

  it('refuses when none of the confirmed projects resolves to a checkout', () => {
    const p = paths();
    recordAcceptanceCase(p, { ...UI, projects: ['missing/a', 'missing/b'] }, 'plan');
    expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toMatch(
      /missing\/a, missing\/b.*Clone them or propose the plan again/,
    );
  });

  it.each(['blocked', 'without a candidate'])(
    'allows a checkout outside a case that is %s',
    (condition) => {
      const p = paths();
      recordAcceptanceCase(p, { ...UI, projects: ['SHOP/WEB'] }, 'plan');
      if (condition === 'blocked') recordAcceptanceBlocked(p, 'fixture unavailable', 1);
      const result = acceptanceVerdict(readAcceptance(p), API.slug, digests(CHANGED));
      expect(result.refusal).toBeNull();
      expect(result.section[0]).toContain('not part of the acceptance case');
      expect(acceptanceVerdict(readAcceptance(p), WEB.slug, digests(CHANGED)).refusal).toContain(
        condition === 'blocked' ? 'blocked' : 'no candidate',
      );
    },
  );

  it('a repository outside the case publishes without a check, and says so; no case at all is named too', () => {
    const p = paths();
    recordAcceptanceCase(p, { ...UI, projects: ['shop/web'] }, 'plan');
    recordAcceptanceRun(
      p,
      'candidate',
      run({ trees: CHANGED, revisions: [{ ...WEB, treeDigest: 'web-fixed' }], video: 'v.mp4' }),
    );
    const other = acceptanceVerdict(readAcceptance(p), 'shop-docs', digests(CHANGED));
    expect(other.refusal).toBeNull();
    expect(other.section).toEqual([
      'Acceptance: this repository is not part of the acceptance case.',
    ]);
    expect(acceptanceVerdict(null, WEB.slug, digests(CHANGED))).toEqual({
      refusal: null,
      section: ['Acceptance: no acceptance case was declared with the confirmed plan.'],
      media: [],
    });
  });
});
