/** Monthly cost budgets of a workspace and of a channel: parsing, the UTC month and exhaustion. */

/** Largest budget accepted: $1,000,000 in cents. */
export const MAX_BUDGET_CENTS = 100_000_000;
/** Microdollars per cent. Spend is compared in integer microdollars, never as floats. */
const MICROS_PER_CENT = 10_000;
const USD = /^(\d{1,7})(?:\.(\d{1,2}))?$/;

export class BudgetInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetInputError';
  }
}

/**
 * A budget in USD as an admin types it (`50`, `50.5`, `50.00`) to integer cents,
 * without floating point. Only `null` or a blank string clears the budget. `0` is a budget that
 * is used up at once.
 */
export function parseBudgetUsd(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new BudgetInputError('monthlyUsd must be a string or null');
  // Blank clears; only an explicit blank does, never a lone currency sign.
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const text = trimmed.replace(/^\$/, '');
  const match = USD.exec(text);
  if (match === null) {
    throw new BudgetInputError('monthlyUsd must be a USD amount with at most two decimals');
  }
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  if (cents > MAX_BUDGET_CENTS) throw new BudgetInputError('monthlyUsd must be at most 1000000');
  return cents;
}

/** `12345` cents → `123.45`. */
export function centsText(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export interface BudgetMonth {
  /** `YYYY-MM` in UTC. */
  month: string;
  /** First day of the month, inclusive (`YYYY-MM-01`). */
  from: string;
  /** First day of the next month, exclusive. */
  until: string;
  /** When the month ends, as an ISO time. */
  resetsAt: string;
}

export function budgetMonth(now = Date.now()): BudgetMonth {
  const date = new Date(now);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return {
    month: day(start).slice(0, 7),
    from: day(start),
    until: day(next),
    resetsAt: new Date(next).toISOString().replace('.000Z', 'Z'),
  };
}

/** Sum of priced step estimates in USD → integer microdollars. */
export function spentMicros(usd: number): number {
  const micros = Math.round(usd * 1_000_000);
  if (!Number.isSafeInteger(micros) || micros < 0) {
    throw new Error('budget spend is out of range');
  }
  return micros;
}

export function budgetReached(limitCents: number, micros: number): boolean {
  return micros >= limitCents * MICROS_PER_CENT;
}

export interface ScopeBudget {
  limitCents: number;
  spentMicros: number;
  /** Agent model steps of the month in this scope, priced or not. */
  steps: number;
  /** Steps with a price; the rest add nothing to `spentMicros`. */
  pricedSteps: number;
}

/** `GET /internal/costs/budget`: the budgets that apply to one channel this month. */
export interface BudgetStatus {
  month: string;
  resetsAt: string;
  workspace: ScopeBudget | null;
  channel: ScopeBudget | null;
  /** The used-up budget; the channel's when both are. */
  exhausted: 'channel' | 'workspace' | null;
}

export function exhaustedScope(
  workspace: ScopeBudget | null,
  channel: ScopeBudget | null,
): BudgetStatus['exhausted'] {
  if (channel !== null && budgetReached(channel.limitCents, channel.spentMicros)) return 'channel';
  if (workspace !== null && budgetReached(workspace.limitCents, workspace.spentMicros)) {
    return 'workspace';
  }
  return null;
}

/** One configured budget with this month's spend, for the Analytics panel. */
export interface BudgetRow extends ScopeBudget {
  teamId: string;
  /** `null` for the workspace budget. */
  channelId: string | null;
  exhausted: boolean;
}

/** One scope's budget and this month's spend, for the settings pages and the REST API. */
export interface BudgetView {
  /** `null` when the scope has no budget. */
  limitCents: number | null;
  month: string;
  resetsAt: string;
  spentMicros: number;
  steps: number;
  pricedSteps: number;
  exhausted: boolean;
}

/** The REST shape: amounts as USD, the budget as the string an admin types. */
export function budgetJson(view: BudgetView) {
  return {
    monthlyUsd: view.limitCents === null ? null : centsText(view.limitCents),
    month: view.month,
    resetsAt: view.resetsAt,
    spentUsd: view.spentMicros / 1_000_000,
    steps: view.steps,
    pricedSteps: view.pricedSteps,
    exhausted: view.exhausted,
  };
}
