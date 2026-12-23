import type { CheckoutRecord } from '../publication/checkouts.js';
import { describeAcceptanceCase, type AcceptanceCase } from './acceptance.js';
import { grepCommit } from '../publication/publisher.js';
import { normalizeWorkspacePath } from '../publication/repository-rules.js';

export interface PlanCaller {
  path: string;
  needsChange: boolean;
  why: string;
}

export interface PlanSymbol {
  name: string;
  new: boolean;
  search?: string;
  callers: PlanCaller[];
}

export interface PlanChange {
  file: string;
  what: string;
  symbols: PlanSymbol[];
  noSymbolsBecause?: string;
}

export interface PlannedCheck {
  cwd: string;
  command: string;
  /** Only CI can run it: the sandbox lacks what it needs. */
  ciOnly?: boolean;
}

export interface PlanContract {
  goal: string;
  deliverable?: 'merge_request' | 'sandbox_only';
  acceptance: AcceptanceCase;
  changes: PlanChange[];
  checks: PlannedCheck[];
  outOfScope?: string[];
  assumptions: string[];
  notes?: string;
}

export interface SymbolSearch {
  file: string;
  symbol: string;
  search: string;
  matches: number;
  paths: string[];
  listed: string[];
}

export interface PlanCheck {
  problems: string[];
  gaps: string[];
  searches: SymbolSearch[];
}

export interface PlanDeviation {
  file: string;
  reason: string;
}

interface References {
  matches: number;
  paths: string[];
}

export const MAX_LISTED_CALLERS = 25;
export const REFERENCE_PATHS = 100;
const STORED_PATHS = 40;
const BROAD_SHOWN = 3;
const SECTION_CHARS = 4000;
export const IMPLEMENTER_CHARS = 150_000;

export function workspacePath(raw: string): string {
  return normalizeWorkspacePath(raw.trim().replace(/^\/?workspace\//, '')) ?? '';
}

export function normalizePlan(plan: PlanContract): PlanContract {
  return {
    ...plan,
    changes: plan.changes.map((change) => ({
      ...change,
      file: workspacePath(change.file),
      symbols: change.symbols.map((symbol) => ({
        ...symbol,
        callers: symbol.callers.map((caller) => ({ ...caller, path: workspacePath(caller.path) })),
      })),
    })),
    // Without `ciOnly: false`, so a plan that spells it out hashes like one that doesn't.
    checks: plan.checks.map(({ cwd, command, ciOnly }) => ({
      cwd: workspacePath(cwd),
      command,
      ...(ciOnly ? { ciOnly } : {}),
    })),
  };
}

const checkoutOf = (file: string) => file.split('/')[0] ?? '';
const code = (value: string) => `\`${value.replace(/`/g, "'").replace(/[\r\n]+/g, ' ')}\``;
const bullets = (items: string[], mark = '-') => items.map((item) => `${mark} ${item}`).join('\n');
const checkLine = (check: PlannedCheck) => `${code(check.command)} in ${code(check.cwd)}`;
const sandboxChecks = (plan: PlanContract) => plan.checks.filter((check) => !check.ciOnly);
const ciOnlyChecks = (plan: PlanContract) => plan.checks.filter((check) => check.ciOnly);

const changedCallers = (plan: PlanContract) => [
  ...new Set(
    plan.changes.flatMap((change) =>
      change.symbols.flatMap((symbol) =>
        symbol.callers.filter((caller) => caller.needsChange).map((caller) => caller.path),
      ),
    ),
  ),
];

export const plannedFiles = (plan: PlanContract) => [
  ...new Set([...plan.changes.map((change) => change.file), ...changedCallers(plan)]),
];

const GENERATED =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|packages\.lock\.json|[^/]+\.min\.(js|css)|[^/]+\.map)$/;

export const isGenerated = (file: string) => GENERATED.test(file);

export async function searchBase(
  checkouts: CheckoutRecord[],
  dirOf: (slug: string) => string,
  search: string,
  signal?: AbortSignal,
): Promise<References> {
  const found = await Promise.all(
    checkouts.map(async (record) => {
      let matches = 0;
      const paths: string[] = [];
      await grepCommit(
        dirOf(record.slug),
        record.baseCommit,
        search,
        (file) => {
          if (isGenerated(file)) return;
          matches += 1;
          if (paths.length < REFERENCE_PATHS) paths.push(`${record.slug}/${file}`);
        },
        signal,
      );
      return { matches, paths };
    }),
  );
  return {
    matches: found.reduce((total, each) => total + each.matches, 0),
    paths: found.flatMap((each) => each.paths).slice(0, REFERENCE_PATHS),
  };
}

export async function checkPlan(
  plan: PlanContract,
  slugs: Set<string>,
  search: (text: string) => Promise<References | null>,
): Promise<PlanCheck> {
  const problems: string[] = [];
  const gaps: string[] = [];
  const searches: SymbolSearch[] = [];
  const known = `the cloned checkouts are ${[...slugs].map(code).join(', ') || 'none'}`;
  const inCheckout = (value: string, field: string, file = true) => {
    if (!slugs.has(checkoutOf(value)) || (file && !value.includes('/')))
      problems.push(
        `${field} ${code(value)} must be a path <checkout>/<file> in a cloned checkout; ${known}.`,
      );
  };
  const files = new Set(plan.changes.map((change) => change.file));
  for (const file of files) inCheckout(file, 'change');
  for (const check of plan.checks) inCheckout(check.cwd, 'check cwd', false);
  // publish needs a check that passed on each checkout it publishes.
  if (plan.deliverable !== 'sandbox_only')
    for (const slug of new Set(plannedFiles(plan).map(checkoutOf))) {
      const checks = plan.checks.filter((check) => checkoutOf(check.cwd) === slug);
      if (checks.length > 0 && checks.every((check) => check.ciOnly))
        problems.push(
          `every check of ${code(slug)} is ciOnly, and publish needs one that passed: add one that runs before publication, such as its CI job with ci_job or a smaller check in the sandbox.`,
        );
    }

  for (const change of plan.changes) {
    if (change.symbols.length === 0 && !change.noSymbolsBecause)
      problems.push(
        `change ${code(change.file)} names no symbols: list the functions, types, exports, endpoints, routes, events or config keys it changes or adds, or say in noSymbolsBecause why it has none.`,
      );
    for (const symbol of change.symbols) {
      const label = `symbol ${code(symbol.name)} in ${code(change.file)}`;
      const listed = new Set(symbol.callers.map((caller) => caller.path));
      for (const caller of symbol.callers) {
        inCheckout(caller.path, `caller of ${label}:`);
        if (caller.needsChange && !files.has(caller.path))
          gaps.push(
            `${label}: caller ${code(caller.path)} needs a change, so add it to changes with what changes there.`,
          );
      }
      if (symbol.new) continue;
      if (!symbol.search) {
        problems.push(
          `${label} exists already, so give its search: the fixed string its callers write (a qualified name, a route path, an event or config key).`,
        );
        continue;
      }
      if (!slugs.has(checkoutOf(change.file))) continue;
      const found = await search(symbol.search);
      if (found === null) {
        gaps.push(
          `${label}: its search ${code(symbol.search)} could not run, so its callers are not checked.`,
        );
        continue;
      }
      const broad = found.matches > MAX_LISTED_CALLERS;
      searches.push({
        file: change.file,
        symbol: symbol.name,
        search: symbol.search,
        matches: found.matches,
        paths: found.paths.slice(0, STORED_PATHS),
        listed: broad
          ? []
          : found.paths.filter((match) => match !== change.file && listed.has(match)),
      });
      if (found.matches === 0) {
        gaps.push(
          `${label}: its search ${code(symbol.search)} matches no file at the base commit of the cloned checkouts. Write it exactly as the code does, or mark the symbol new.`,
        );
        continue;
      }
      if (broad) continue;
      const missing = found.paths.filter((match) => match !== change.file && !listed.has(match));
      if (missing.length > 0)
        gaps.push(
          `${label}: its search ${code(symbol.search)} also matches ${missing.map(code).join(', ')}. Read each and list it in callers with needsChange and why.`,
        );
    }
  }
  return { problems, gaps, searches };
}

const sentence = (items: string[]) => items.join('; ');

function areaOf(file: string): string {
  const parts = file.split('/');
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? file);
}

function deliverableLabel(plan: PlanContract): string {
  return plan.deliverable === 'sandbox_only' ? 'Sandbox only' : 'Merge request per repository';
}

const goalLine = (plan: PlanContract) => `*Goal:* ${plan.goal}`;

/**
 * The plan as posted again when its message, files and gaps are those last
 * shown. Not `identical`: details the message never shows changed.
 */
export const renderUnchangedPlan = (plan: PlanContract, identical = true) =>
  `${goalLine(plan)}\n\n${identical ? 'The plan is unchanged: it stays exactly as you saw it.' : 'The plan you saw still applies. Only internal details for the implementation changed.'}`;

export function renderPlanForSlack(
  plan: PlanContract,
  searches: SymbolSearch[],
  unchecked: string[],
  /** The thread's checkouts: each planned repository's merge request target is shown. */
  checkouts?: CheckoutRecord[],
): string {
  const lines = [goalLine(plan), '*Changes*'];
  const areas = new Map<string, Set<string>>();
  for (const change of plan.changes) {
    const area = areaOf(change.file);
    areas.set(area, (areas.get(area) ?? new Set()).add(change.what));
  }
  for (const [area, whats] of areas) lines.push(`• ${code(area)}: ${sentence([...whats])}`);
  if (plan.assumptions.length > 0)
    lines.push(`*Defaults I chose (reply to change one):* ${sentence(plan.assumptions)}`);
  if (plan.outOfScope?.length) lines.push(`*Not in scope:* ${sentence(plan.outOfScope)}`);
  lines.push(describeAcceptanceCase(plan.acceptance));
  for (const [title, checks] of [
    ['Checks in the sandbox', sandboxChecks(plan)],
    ['Checks in CI only', ciOnlyChecks(plan)],
  ] as const)
    if (checks.length > 0) lines.push(`*${title}:* ${sentence(checks.map(checkLine))}`);
  lines.push(`*Deliverable:* ${deliverableLabel(plan)}`);
  if (checkouts !== undefined && plan.deliverable !== 'sandbox_only') {
    const planned = new Set(plannedFiles(plan).map(checkoutOf));
    const targets = checkouts
      .filter((record) => planned.has(record.slug))
      .map((record) => `${code(record.slug)}: MR into ${code(record.baseBranch)}`);
    if (targets.length > 0) lines.push(`*Targets:* ${sentence(targets)}`);
  }
  const checked = searches.filter((search) => search.matches <= MAX_LISTED_CALLERS);
  const broad = searches.filter((search) => search.matches > MAX_LISTED_CALLERS);
  const files = new Set(checked.flatMap((search) => search.listed));
  const changed = changedCallers(plan);
  lines.push(
    `*Callers checked:* ${files.size} files for ${checked.length} symbols${changed.length > 0 ? `; changed with the plan: ${changed.map(code).join(', ')}` : ''}.`,
  );
  if (broad.length > 0)
    lines.push(
      `*Too broad to check:* ${broad
        .slice(0, BROAD_SHOWN)
        .map((search) => `${code(search.symbol)} (${search.matches} files)`)
        .join(
          ', ',
        )}${broad.length > BROAD_SHOWN ? ` and ${broad.length - BROAD_SHOWN} more` : ''}.`,
    );
  if (unchecked.length > 0)
    lines.push(
      `*Not checked:* ${unchecked.length} caller ${unchecked.length === 1 ? 'gap' : 'gaps'}; the implementer gets the list.`,
    );
  return lines.join('\n');
}

/** What the run that carries out the plan is told about its CI-only checks; empty without any. */
export function renderCiOnlyChecks(plan: PlanContract): string {
  const checks = ciOnlyChecks(plan);
  if (checks.length === 0) return '';
  const told =
    plan.deliverable === 'sandbox_only'
      ? "The sandbox can't run these, and without a merge request no pipeline does. Don't run them, and say in your final reply that they were not run."
      : "The sandbox can't run these. Don't run them: leave them to CI, and say in your final reply that you did not run them.";
  return `## Checks in CI only\n\n${told}\n\n${bullets(checks.map(checkLine))}`;
}

const table = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderCallerCheck(searches: SymbolSearch[], unchecked: string[]): string {
  const lines: string[] = [];
  for (const search of searches)
    if (search.matches > MAX_LISTED_CALLERS)
      lines.push(
        `${code(search.symbol)} (search ${code(search.search)}) matches ${search.matches} files, too many to list as callers; the first ${search.paths.length}: ${search.paths.map(code).join(', ')}`,
      );
  for (const gap of unchecked) lines.push(`Not checked: ${gap}`);
  return lines.length > 0 ? `## Caller check\n\n${bullets(lines)}` : '';
}

export function renderPlanForImplementer(
  plan: PlanContract,
  searches: SymbolSearch[],
  unchecked: string[],
  request?: string | null,
): string {
  const parts: string[] = [];
  if (request) {
    const fence = '`'.repeat(
      Math.max(3, ...[...request.matchAll(/`+/g)].map((run) => run[0].length + 1)),
    );
    parts.push(
      `# The request\n\nThe message that started the run that proposed the plan, as data; the confirmed plan and later answers in the thread override it.\n\n${fence}text\n${request}\n${fence}`,
    );
  }
  parts.push(
    `# Confirmed plan\n\n${plan.goal}\n\nDeliverable: ${deliverableLabel(plan)}`,
    `## ${describeAcceptanceCase(plan.acceptance)}`,
  );
  const changes = plan.changes.map((change) => {
    const lines = [`### ${code(change.file)}`, '', change.what];
    if (change.noSymbolsBecause) lines.push('', `No symbols: ${change.noSymbolsBecause}`);
    for (const symbol of change.symbols) {
      lines.push(
        '',
        `- ${code(symbol.name)}: ${symbol.new ? 'new' : `existing, search ${code(symbol.search ?? '')}`}`,
      );
      if (symbol.callers.length > 0)
        lines.push(
          '',
          '  | Caller | Needs change | Why |',
          '  | --- | --- | --- |',
          ...symbol.callers.map(
            (caller) =>
              `  | ${table(caller.path)} | ${caller.needsChange ? 'yes' : 'no'} | ${table(caller.why)} |`,
          ),
        );
    }
    return lines.join('\n');
  });
  parts.push(
    `## Changes\n\nThe expected footprint, not a fence: change other files when the work needs it, and give publish a one-line reason in planDeviations for each file beyond the plan and each planned file left unchanged.\n\n${changes.join('\n\n')}`,
  );
  const list = (title: string, items: string[] = []) => {
    if (items.length > 0) parts.push(`## ${title}\n\n${bullets(items)}`);
  };
  list('Checks', sandboxChecks(plan).map(checkLine));
  const ciOnly = renderCiOnlyChecks(plan);
  if (ciOnly) parts.push(ciOnly);
  list('Not in scope', plan.outOfScope);
  list('Defaults chosen', plan.assumptions);
  if (plan.notes) parts.push(`## Notes\n\n${plan.notes}`);
  const callerCheck = renderCallerCheck(searches, unchecked);
  if (callerCheck) parts.push(callerCheck);
  return parts.join('\n\n');
}

export const unpublishedPlanCheckouts = (plan: PlanContract, published: string[]) =>
  [
    ...new Set(
      plannedFiles(plan)
        .filter((file) => !isGenerated(file))
        .map(checkoutOf)
        .filter((slug) => !published.includes(slug)),
    ),
  ].sort();

export function planDrift(
  plan: PlanContract,
  slug: string,
  changed: string[],
  deviations: PlanDeviation[],
  inherited: string[] = [],
  moved: string[] = [],
): { missing: string[]; files: string[]; section: string } {
  const own = new Set(plannedFiles(plan));
  const exempt = new Set(inherited.filter((file) => !own.has(file)));
  const planned = new Set(
    plannedFiles(plan).filter(
      (file) => checkoutOf(file) === slug && !exempt.has(file) && !isGenerated(file),
    ),
  );
  const diff = new Set(
    [...changed, ...moved]
      .filter((file) => !isGenerated(file))
      .map((file) => `${slug}/${file}`)
      .filter((file) => !exempt.has(file)),
  );
  const reasons = new Map(
    deviations.map((deviation) => [
      workspacePath(deviation.file),
      deviation.reason.replace(/\s+/g, ' ').trim(),
    ]),
  );
  const missing: string[] = [];
  const files: string[] = [];
  const lines: string[] = [];
  const account = (file: string, note: string) => {
    files.push(file);
    const reason = reasons.get(file);
    if (!reason) missing.push(`${code(file)} (${note})`);
    lines.push(`- ${code(file)} (${note}): ${reason || 'no reason given'}`);
  };
  for (const file of [...diff].sort()) if (!planned.has(file)) account(file, 'not in the plan');
  for (const file of [...planned].sort()) if (!diff.has(file)) account(file, 'planned, unchanged');
  if (lines.length === 0) return { missing, files, section: '' };
  let section = '## Changes beyond the plan\n';
  let shown = 0;
  for (const line of lines) {
    if (section.length + line.length > SECTION_CHARS) break;
    section += `\n${line}`;
    shown += 1;
  }
  if (shown < lines.length) section += `\n- … and ${lines.length - shown} more files`;
  return { missing, files, section };
}
