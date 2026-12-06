import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckoutRecord } from '../../../src/domain/publication/checkouts.js';
import {
  checkPlan,
  renderPlanForImplementer,
  renderPlanForSlack,
  workspacePath,
  type PlanContract,
  type PlanSymbol,
} from '../../../src/domain/sandbox/plan-contract.js';
import { git } from '../publication/gitlab-fixtures.js';

const APP = 'group__app';
const WEB = 'group__web';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function commit(dir: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'change']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function workspace(repositories: Record<string, Record<string, string>>) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-contract-')));
  roots.push(root);
  const records: CheckoutRecord[] = Object.entries(repositories).map(([slug, files]) => {
    const dir = path.join(root, slug);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', '--initial-branch=main']);
    git(dir, ['config', 'user.email', 't@local']);
    git(dir, ['config', 'user.name', 't']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    return {
      host: '127.0.0.1',
      project: slug.replace('__', '/'),
      projectId: 1,
      slug,
      defaultBranch: 'main',
      baseBranch: 'main',
      taskBranch: 'support-agent/x',
      baseCommit: commit(dir, files),
      webUrl: null,
      clonedAtMs: 0,
      verifications: [],
    };
  });
  const dirOf = (slug: string) => path.join(root, slug);
  return {
    dirOf,
    check: (plan: PlanContract) => checkPlan(plan, records, dirOf),
  };
}

const FILES = {
  [APP]: {
    'src/price.ts': 'export function formatPrice(cents: number) {\n  return cents;\n}\n',
    'src/cart.ts': "import { formatPrice } from './price';\nformatPrice(1);\n",
    'logo.png': `\0binary formatPrice(\n`,
  },
  [WEB]: {
    'slot.js': 'api.formatPrice(2);\n',
  },
};

function plan(symbols: PlanSymbol[], extra: Partial<PlanContract> = {}): PlanContract {
  return {
    goal: 'Show prices in euros.',
    acceptance: ['The cart shows 1,00 €.'],
    changes: [{ file: `${APP}/src/price.ts`, what: 'Format cents as euros.', symbols }],
    checks: [{ cwd: APP, command: 'npm test' }],
    outOfScope: ['Other currencies.'],
    assumptions: ['Two decimals.'],
    ...extra,
  };
}

const formatPrice = (callers: PlanSymbol['callers'], search = 'formatPrice('): PlanSymbol => ({
  name: 'formatPrice',
  new: false,
  search,
  callers,
});

const caller = (file: string, needsChange = false) => ({
  path: file,
  needsChange,
  why: 'It formats the cart total.',
});

describe('checkPlan', () => {
  it('accepts a plan that lists every match outside its own file, across checkouts and binary-free', async () => {
    const w = workspace(FILES);
    const result = await w.check(
      plan([formatPrice([caller(`${APP}/src/cart.ts`), caller(`/workspace/${WEB}/slot.js`)])]),
    );
    expect(result).toEqual({
      problems: [],
      gaps: [],
      searches: [
        {
          file: `${APP}/src/price.ts`,
          symbol: 'formatPrice',
          search: 'formatPrice(',
          matches: 3,
          paths: [`${APP}/src/cart.ts`, `${APP}/src/price.ts`, `${WEB}/slot.js`],
        },
      ],
    });
  });

  it('names every match the callers miss', async () => {
    const w = workspace(FILES);
    const result = await w.check(plan([formatPrice([caller(`${APP}/src/cart.ts`)])]));
    expect(result.problems).toEqual([]);
    expect(result.gaps).toEqual([
      expect.stringMatching(/formatPrice.*also matches `group__web\/slot\.js`.*list it in callers/),
    ]);
  });

  it('searches the base commit, not later commits or the working tree', async () => {
    const w = workspace(FILES);
    commit(w.dirOf(APP), { 'src/later.ts': 'formatPrice(3);\n' });
    fs.writeFileSync(path.join(w.dirOf(WEB), 'untracked.js'), 'formatPrice(4);\n');
    const result = await w.check(
      plan([formatPrice([caller(`${APP}/src/cart.ts`), caller(`${WEB}/slot.js`)])]),
    );
    expect(result.gaps).toEqual([]);
  });

  it('a search that matches nothing is a gap, a missing search for an existing symbol a problem', async () => {
    const w = workspace(FILES);
    const none = await w.check(plan([formatPrice([], 'formatPriceEUR(')]));
    expect(none.gaps).toEqual([expect.stringMatching(/matches no file at the base commit/)]);
    expect(none.searches[0]).toMatchObject({ matches: 0, paths: [] });
    const missing = await w.check(plan([{ name: 'formatPrice', new: false, callers: [] }]));
    expect(missing.problems).toEqual([expect.stringMatching(/exists already, so give its search/)]);
    expect(missing.searches).toEqual([]);
  });

  it('a new symbol needs no search', async () => {
    const w = workspace(FILES);
    const result = await w.check(
      plan([{ name: 'formatEuro', new: true, search: 'formatEuro(', callers: [] }]),
    );
    expect(result).toEqual({ problems: [], gaps: [], searches: [] });
  });

  it('more matches than callers can list: accepted as broad with the count and the first 40 paths', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 45 }, (_, i) => [`use/${String(i).padStart(2, '0')}.ts`, 'log(1);\n']),
    );
    const w = workspace({ [APP]: { ...FILES[APP], ...many } });
    const result = await w.check(
      plan([{ name: 'log', new: false, search: 'log(1)', callers: [] }]),
    );
    expect(result.gaps).toEqual([]);
    expect(result.searches[0]).toMatchObject({ matches: 45 });
    expect(result.searches[0]!.paths).toHaveLength(40);
    expect(renderPlanForImplementer(plan([]), result.searches, [])).toMatch(
      /`log` \(search `log\(1\)`\) matches 45 files, too many to list as callers; the first 40: `group__app\/use\/00\.ts`/,
    );
  });

  it('a change without symbols needs a reason', async () => {
    const w = workspace(FILES);
    expect((await w.check(plan([]))).problems).toEqual([
      expect.stringMatching(/names no symbols.*noSymbolsBecause/),
    ]);
    const reasoned = plan([]);
    reasoned.changes[0]!.noSymbolsBecause = 'Only a comment in the file changes.';
    expect(await w.check(reasoned)).toEqual({ problems: [], gaps: [], searches: [] });
  });

  it('a caller that needs a change must be a change too', async () => {
    const w = workspace(FILES);
    const symbols = [
      formatPrice([caller(`${APP}/src/cart.ts`, true), caller(`${WEB}/slot.js`, false)]),
    ];
    expect((await w.check(plan(symbols))).gaps).toEqual([
      expect.stringMatching(
        /caller `group__app\/src\/cart\.ts` needs a change, so add it to changes/,
      ),
    ]);
    const both = plan(symbols);
    both.changes.push({
      file: `${APP}/src/cart.ts`,
      what: 'Show the euro total.',
      symbols: [],
      noSymbolsBecause: 'It only calls formatPrice, listed above.',
    });
    expect((await w.check(both)).gaps).toEqual([]);
  });

  it('paths outside the cloned checkouts are problems', async () => {
    const w = workspace(FILES);
    const result = await w.check(
      plan([], {
        changes: [
          {
            file: 'src/price.ts',
            what: 'x',
            symbols: [formatPrice([caller('other__repo/x.ts')])],
          },
          {
            file: `${APP}/../${WEB}/slot.js`,
            what: 'x',
            symbols: [],
            noSymbolsBecause: 'A path that normalizes into a checkout.',
          },
        ],
        checks: [{ cwd: 'nope', command: 'npm test' }],
      }),
    );
    expect(result.problems).toEqual([
      expect.stringMatching(
        /^change `src\/price\.ts` must be a path <checkout>\/<file>.*`group__app`, `group__web`/,
      ),
      expect.stringMatching(/^check cwd `nope`/),
      expect.stringMatching(
        /^caller of symbol `formatPrice` in `src\/price\.ts`: `other__repo\/x\.ts`/,
      ),
    ]);
    expect(result.searches).toEqual([]);
  });
});

describe('workspacePath', () => {
  it.each([
    ['/workspace/group__app/a.ts', 'group__app/a.ts'],
    ['group__app/./b/../a.ts', 'group__app/a.ts'],
    ['\\group__app\\a.ts', 'group__app/a.ts'],
    ['group__app/', 'group__app'],
  ])('%s → %s', (raw, expected) => expect(workspacePath(raw)).toBe(expected));
});

describe('rendering', () => {
  const full = plan([formatPrice([caller(`${APP}/src/cart.ts`, true), caller(`${WEB}/slot.js`)])], {
    notes: 'The cart test fixture lives in test/cart.ts.',
  });
  full.changes.push({
    file: `${APP}/src/cart.ts`,
    what: 'Show the euro total.',
    symbols: [],
    noSymbolsBecause: 'It only calls formatPrice, listed above.',
  });
  const searches = [
    {
      file: `${APP}/src/price.ts`,
      symbol: 'formatPrice',
      search: 'formatPrice(',
      matches: 3,
      paths: [`${APP}/src/cart.ts`, `${APP}/src/price.ts`, `${WEB}/slot.js`],
    },
  ];

  it('Slack shows decisions and the caller summary, not caller detail or notes', () => {
    expect(renderPlanForSlack(full, { searches }, [])).toBe(
      [
        '*Goal:* Show prices in euros.',
        '*Changes*',
        '• `group__app/src`: Format cents as euros.; Show the euro total.',
        '*Done when*',
        '• The cart shows 1,00 €.',
        '*Checks:* `npm test` in `group__app`',
        '*Not in scope:* Other currencies.',
        '*Defaults I chose (reply to change one):* Two decimals.',
        '*Callers checked:* 3 files for 1 symbols; changed with the plan: `group__app/src/cart.ts`.',
      ].join('\n'),
    );
    expect(renderPlanForSlack(full, { searches }, ['gap one', 'gap two'])).toMatch(
      /\n\*Not checked:\* gap one; gap two$/,
    );
  });

  it('the implementer gets every section with the callers table and the gaps', () => {
    const text = renderPlanForImplementer(full, searches, ['a gap']);
    for (const part of [
      '# Confirmed plan\n\nShow prices in euros.',
      '## Done when\n\n- The cart shows 1,00 €.',
      '### `group__app/src/price.ts`\n\nFormat cents as euros.',
      '- `formatPrice`: existing, search `formatPrice(`',
      '  | group__app/src/cart.ts | yes | It formats the cart total. |',
      '  | group__web/slot.js | no | It formats the cart total. |',
      'No symbols: It only calls formatPrice, listed above.',
      '## Checks\n\n- `npm test` in `group__app`',
      '## Not in scope\n\n- Other currencies.',
      '## Defaults chosen\n\n- Two decimals.',
      '## Notes\n\nThe cart test fixture lives in test/cart.ts.',
      '## Caller check\n\n- Not checked: a gap',
    ])
      expect(text).toContain(part);
  });
});
