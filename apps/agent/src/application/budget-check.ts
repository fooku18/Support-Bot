/**
 * Monthly cost budgets: before a new run starts, the agent asks the settings
 * service whether the channel's or its workspace's budget for the UTC month is
 * used up. Each admission asks again (no cache), so a raised or cleared budget
 * and a new month apply to the next request. A run that is already running is
 * never stopped: budgets gate new work only.
 */
import { ConfigUnavailable } from '../contracts/config-unavailable.js';
import { fail } from './agent-support.js';

export const CHANNEL_BUDGET_EXHAUSTED = 'channel_budget_exhausted';
export const WORKSPACE_BUDGET_EXHAUSTED = 'workspace_budget_exhausted';
/** The refusal codes of a used-up budget. */
export const BUDGET_REFUSALS: ReadonlySet<string> = new Set([
  CHANNEL_BUDGET_EXHAUSTED,
  WORKSPACE_BUDGET_EXHAUSTED,
]);

/**
 * The action that records a coding handoff a used-up budget refused: it
 * sends the thread message once and keeps recovery from starting the route.
 */
export const BUDGET_HANDOFF_ACTION = {
  plan: 'plan-handoff-budget-refused',
  route: 'coding-route-budget-refused',
} as const;

/** The thread message for a used-up budget. No amounts. */
export function budgetRefusalText(code: string): string {
  const scope = code === CHANNEL_BUDGET_EXHAUSTED ? 'This channel' : 'This workspace';
  return `${scope} has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.`;
}

const TIMEOUT_MS = 5_000;

/** Refuses (409) when a budget of the scope is used up; throws `ConfigUnavailable` when unknown. */
export type BudgetCheck = (scope: { teamId: string; channelId: string }) => Promise<void>;

interface ScopeBudget {
  limitCents: number;
  spentMicros: number;
  steps: number;
  pricedSteps: number;
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function scope(value: unknown): value is ScopeBudget | null {
  if (value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    count(row.limitCents) && count(row.spentMicros) && count(row.steps) && count(row.pricedSteps)
  );
}

/** The used-up scope from a `GET /internal/costs/budget` body; undefined when the body is invalid. */
export function exhaustedBudget(body: unknown): 'channel' | 'workspace' | null | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const status = body as Record<string, unknown>;
  if (
    typeof status.month !== 'string' ||
    !/^\d{4}-\d{2}$/.test(status.month) ||
    typeof status.resetsAt !== 'string' ||
    !scope(status.workspace) ||
    !scope(status.channel)
  )
    return undefined;
  const exhausted = status.exhausted;
  if (exhausted === null) return null;
  if (exhausted === 'channel' && status.channel !== null) return 'channel';
  if (exhausted === 'workspace' && status.workspace !== null) return 'workspace';
  return undefined;
}

export function createBudgetCheck(options: {
  adminUrl: string;
  adminToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): BudgetCheck {
  const request = options.fetch ?? fetch;
  const base = options.adminUrl.replace(/\/+$/, '');
  const unavailable = (code: string, transient: boolean): never => {
    throw new ConfigUnavailable(`BUDGET_${code}`.slice(0, 32), transient);
  };
  return async ({ teamId, channelId }) => {
    const query = new URLSearchParams({ teamId, channelId });
    let response: Response;
    try {
      response = await request(`${base}/internal/costs/budget?${query}`, {
        headers: { authorization: `Bearer ${options.adminToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (error) {
      return unavailable(
        error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH',
        true,
      );
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      // 404: a settings service from before budgets, during a rollout.
      return unavailable(
        `HTTP_${response.status}`,
        response.status >= 500 || response.status === 404,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return unavailable('DOCUMENT', false);
    }
    const exhausted = exhaustedBudget(body);
    if (exhausted === undefined) return unavailable('DOCUMENT', false);
    if (exhausted === 'channel') fail(CHANNEL_BUDGET_EXHAUSTED);
    if (exhausted === 'workspace') fail(WORKSPACE_BUDGET_EXHAUSTED);
  };
}
