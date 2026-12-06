import path from 'node:path';
import type { CheckoutRecord } from '../publication/checkouts.js';
import { grepCommit } from '../publication/publisher.js';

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

export interface PlanContract {
  goal: string;
  acceptance: string[];
  changes: PlanChange[];
  checks: Array<{ cwd: string; command: string }>;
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

export const MAX_LISTED_CALLERS = 25;
const STORED_PATHS = 40;

export function workspacePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const relative = trimmed.startsWith('workspace/') ? trimmed.slice('workspace/'.length) : trimmed;
  return path.posix.normalize(relative).replace(/\/+$/, '');
}

const checkoutOf = (file: string) => file.split('/')[0] ?? '';
const code = (value: string) => `\`${value.replace(/`/g, "'")}\``;

export async function searchBase(
  checkouts: CheckoutRecord[],
  dirOf: (slug: string) => string,
  search: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const matched: string[] = [];
  for (const record of checkouts)
    await grepCommit(
      dirOf(record.slug),
      record.baseCommit,
      search,
      (file) => matched.push(`${record.slug}/${file}`),
      signal,
    );
  return matched;
}

export async function checkPlan(
  plan: PlanContract,
  checkouts: CheckoutRecord[],
  dirOf: (slug: string) => string,
  signal?: AbortSignal,
): Promise<PlanCheck> {
  const problems: string[] = [];
  const gaps: string[] = [];
  const searches: SymbolSearch[] = [];
  const slugs = new Set(checkouts.map((record) => record.slug));
  const known = `the cloned checkouts are ${[...slugs].map(code).join(', ') || 'none'}`;
  const inCheckout = (raw: string, field: string, file = true) => {
    const value = workspacePath(raw);
    if (!slugs.has(checkoutOf(value)) || (file && !value.includes('/')))
      problems.push(
        `${field} ${code(raw)} must be a path <checkout>/<file> in a cloned checkout; ${known}.`,
      );
    return value;
  };
  const files = new Set(plan.changes.map((change) => inCheckout(change.file, 'change')));
  for (const check of plan.checks) inCheckout(check.cwd, 'check cwd', false);

  const found = new Map<string, string[]>();
  const grep = async (search: string) => {
    const cached = found.get(search);
    if (cached) return cached;
    const matched = await searchBase(checkouts, dirOf, search, signal);
    found.set(search, matched);
    return matched;
  };

  for (const change of plan.changes) {
    const file = workspacePath(change.file);
    if (change.symbols.length === 0 && !change.noSymbolsBecause)
      problems.push(
        `change ${code(file)} names no symbols: list the functions, types, exports, endpoints, routes, events or config keys it changes or adds, or say in noSymbolsBecause why it has none.`,
      );
    for (const symbol of change.symbols) {
      const label = `symbol ${code(symbol.name)} in ${code(file)}`;
      const listed = new Set(
        symbol.callers.map((caller) => inCheckout(caller.path, `caller of ${label}:`)),
      );
      for (const caller of symbol.callers)
        if (caller.needsChange && !files.has(workspacePath(caller.path)))
          gaps.push(
            `${label}: caller ${code(caller.path)} needs a change, so add it to changes with what changes there.`,
          );
      if (symbol.new) continue;
      if (!symbol.search) {
        problems.push(
          `${label} exists already, so give its search: the fixed string its callers write (a qualified name, a route path, an event or config key).`,
        );
        continue;
      }
      if (!slugs.has(checkoutOf(file))) continue;
      const matched = await grep(symbol.search);
      searches.push({
        file,
        symbol: symbol.name,
        search: symbol.search,
        matches: matched.length,
        paths: matched.slice(0, STORED_PATHS),
      });
      if (matched.length === 0) {
        gaps.push(
          `${label}: its search ${code(symbol.search)} matches no file at the base commit of the cloned checkouts. Write it exactly as the code does, or mark the symbol new.`,
        );
        continue;
      }
      if (matched.length > MAX_LISTED_CALLERS) continue;
      const missing = matched.filter((match) => match !== file && !listed.has(match));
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

export function renderPlanForSlack(
  plan: PlanContract,
  check: Pick<PlanCheck, 'searches'>,
  unchecked: string[],
): string {
  const lines = [`*Goal:* ${plan.goal}`, '*Changes*'];
  const areas = new Map<string, Set<string>>();
  for (const change of plan.changes) {
    const area = areaOf(workspacePath(change.file));
    areas.set(area, (areas.get(area) ?? new Set()).add(change.what));
  }
  for (const [area, whats] of areas) lines.push(`• ${code(area)}: ${sentence([...whats])}`);
  lines.push('*Done when*', ...plan.acceptance.map((item) => `• ${item}`));
  if (plan.checks.length > 0)
    lines.push(
      `*Checks:* ${sentence(plan.checks.map((c) => `${code(c.command)} in ${code(c.cwd)}`))}`,
    );
  if (plan.outOfScope?.length) lines.push(`*Not in scope:* ${sentence(plan.outOfScope)}`);
  if (plan.assumptions.length > 0)
    lines.push(`*Defaults I chose (reply to change one):* ${sentence(plan.assumptions)}`);
  const files = new Set(check.searches.flatMap((search) => search.paths));
  const changed = [
    ...new Set(
      plan.changes.flatMap((change) =>
        change.symbols.flatMap((symbol) =>
          symbol.callers.filter((caller) => caller.needsChange).map((caller) => caller.path),
        ),
      ),
    ),
  ];
  lines.push(
    `*Callers checked:* ${files.size} files for ${check.searches.length} symbols${changed.length > 0 ? `; changed with the plan: ${changed.map(code).join(', ')}` : ''}.`,
  );
  if (unchecked.length > 0) lines.push(`*Not checked:* ${sentence(unchecked)}`);
  return lines.join('\n');
}

const table = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderCallerCheck(searches: SymbolSearch[], unchecked: string[]): string {
  const lines: string[] = [];
  for (const search of searches)
    if (search.matches > MAX_LISTED_CALLERS)
      lines.push(
        `- ${code(search.symbol)} (search ${code(search.search)}) matches ${search.matches} files, too many to list as callers; the first ${search.paths.length}: ${search.paths.map(code).join(', ')}`,
      );
  for (const gap of unchecked) lines.push(`- Not checked: ${gap}`);
  return lines.length > 0 ? `## Caller check\n\n${lines.join('\n')}` : '';
}

export function renderAcceptance(plan: PlanContract): string {
  return `Acceptance criteria of the confirmed plan:\n${plan.acceptance.map((item) => `- ${item}`).join('\n')}`;
}

const REQUEST_CHARS = 20_000;

export function renderPlanForImplementer(
  plan: PlanContract,
  searches: SymbolSearch[],
  unchecked: string[],
  request?: string,
): string {
  const parts: string[] = [];
  if (request)
    parts.push(
      `# The request, in the requester's words\n\n${request.length > REQUEST_CHARS ? `${request.slice(0, REQUEST_CHARS)}\n[… ${request.length - REQUEST_CHARS} more characters]` : request}`,
    );
  parts.push(
    `# Confirmed plan\n\n${plan.goal}`,
    `## Done when\n\n${plan.acceptance.map((item) => `- ${item}`).join('\n')}`,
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
    if (items.length > 0) parts.push(`## ${title}\n\n${items.map((i) => `- ${i}`).join('\n')}`);
  };
  list(
    'Checks',
    plan.checks.map((c) => `${code(c.command)} in ${code(c.cwd)}`),
  );
  list('Not in scope', plan.outOfScope);
  list('Defaults chosen', plan.assumptions);
  if (plan.notes) parts.push(`## Notes\n\n${plan.notes}`);
  const callerCheck = renderCallerCheck(searches, unchecked);
  if (callerCheck) parts.push(callerCheck);
  return parts.join('\n\n');
}

export function planDrift(
  plan: PlanContract,
  slug: string,
  changed: string[],
  deviations: PlanDeviation[],
): { missing: string[]; section: string } {
  const planned = new Set(
    plan.changes
      .flatMap((change) => [
        change.file,
        ...change.symbols.flatMap((symbol) =>
          symbol.callers.filter((caller) => caller.needsChange).map((caller) => caller.path),
        ),
      ])
      .map(workspacePath)
      .filter((file) => checkoutOf(file) === slug),
  );
  const diff = new Set(changed.map((file) => `${slug}/${file}`));
  const reasons = new Map(
    deviations.map((deviation) => [workspacePath(deviation.file), deviation.reason.trim()]),
  );
  const missing: string[] = [];
  const lines: string[] = [];
  const account = (file: string, note: string) => {
    const reason = reasons.get(file);
    if (!reason) missing.push(`${code(file)} (${note})`);
    else lines.push(`- ${code(file)} (${note}): ${reason.replace(/\s+/g, ' ')}`);
  };
  for (const file of [...diff].sort()) if (!planned.has(file)) account(file, 'not in the plan');
  for (const file of [...planned].sort()) if (!diff.has(file)) account(file, 'planned, unchanged');
  return {
    missing,
    section: lines.length > 0 ? `## Changes beyond the plan\n\n${lines.join('\n')}` : '',
  };
}
