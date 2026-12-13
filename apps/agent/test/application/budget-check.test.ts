import { describe, expect, it, vi } from 'vitest';
import {
  budgetRefusalText,
  createBudgetCheck,
  exhaustedBudget,
} from '../../src/application/budget-check.js';
import { ConfigUnavailable } from '../../src/contracts/config-unavailable.js';
import { CoordinatorError } from '../../src/application/errors.js';

const scope = { teamId: 'T0123456789', channelId: 'C0123456789' };
const limit = (limitCents: number, spentMicros: number) => ({
  limitCents,
  spentMicros,
  steps: 3,
  pricedSteps: 2,
});
const status = (overrides: Record<string, unknown> = {}) => ({
  month: '2026-12',
  resetsAt: '2027-01-01T00:00:00Z',
  workspace: null,
  channel: null,
  exhausted: null,
  ...overrides,
});

type Answer = (init?: RequestInit) => Response | Promise<Response>;

function check(response: Answer) {
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => response(init));
  return {
    fetch,
    budget: createBudgetCheck({
      adminUrl: 'http://admin.example.test:8080/',
      adminToken: 'internal-token',
      fetch: fetch as unknown as typeof globalThis.fetch,
      timeoutMs: 50,
    }),
  };
}

async function refusal(promise: Promise<void>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('budget check', () => {
  it('asks the settings service for the channel on every admission and lets work start', async () => {
    const { fetch, budget } = check(() => Response.json(status()));
    await budget(scope);
    await budget(scope);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(
      'http://admin.example.test:8080/internal/costs/budget?teamId=T0123456789&channelId=C0123456789',
    );
    expect(init?.headers).toEqual({ authorization: 'Bearer internal-token' });
    expect(init?.redirect).toBe('manual');
  });

  it('refuses with the used-up scope, the channel first', async () => {
    const channel = await refusal(
      check(() =>
        Response.json(
          status({ channel: limit(0, 0), workspace: limit(1, 10_000), exhausted: 'channel' }),
        ),
      ).budget(scope),
    );
    expect(channel).toBeInstanceOf(CoordinatorError);
    expect(channel).toMatchObject({ status: 409, code: 'channel_budget_exhausted' });
    const workspace = await refusal(
      check(() =>
        Response.json(status({ workspace: limit(100, 1_000_000), exhausted: 'workspace' })),
      ).budget(scope),
    );
    expect(workspace).toMatchObject({ status: 409, code: 'workspace_budget_exhausted' });
    expect(
      await refusal(
        check(() => Response.json(status({ channel: limit(100, 999_999) }))).budget(scope),
      ),
    ).toBeUndefined();
  });

  it('treats a failed, slow or malformed lookup as unavailable, never as no budget', async () => {
    const cases: Array<[Answer, string, boolean]> = [
      [() => Promise.reject(new TypeError('connect ECONNREFUSED')), 'BUDGET_FETCH', true],
      [
        // Like fetch, a hung request ends only when the check's timeout aborts it.
        (init) =>
          new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
          ),
        'BUDGET_TIMEOUT',
        true,
      ],
      [() => new Response('down', { status: 503 }), 'BUDGET_HTTP_503', true],
      [() => new Response('not found', { status: 404 }), 'BUDGET_HTTP_404', true],
      [() => new Response('no', { status: 401 }), 'BUDGET_HTTP_401', false],
      [
        () => new Response('', { status: 302, headers: { location: '/' } }),
        'BUDGET_HTTP_302',
        false,
      ],
      [() => new Response('{', { status: 200 }), 'BUDGET_DOCUMENT', false],
      [
        // Headers in time, then the body stalls until the check's timeout.
        (init) =>
          new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener('abort', () =>
                  controller.error(init.signal!.reason),
                );
              },
            }),
            { status: 200 },
          ),
        'BUDGET_TIMEOUT',
        true,
      ],
      [
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('socket closed'));
              },
            }),
            { status: 200 },
          ),
        'BUDGET_FETCH',
        true,
      ],
      // Amounts and the reported scope disagree: never read as "no limits".
      [() => Response.json(status({ channel: limit(0, 0) })), 'BUDGET_DOCUMENT', false],
      [
        () =>
          Response.json(
            status({
              channel: limit(1, 10_000),
              workspace: limit(1, 10_000),
              exhausted: 'workspace',
            }),
          ),
        'BUDGET_DOCUMENT',
        false,
      ],
      [
        () => Response.json(status({ channel: limit(100, 999_999), exhausted: 'channel' })),
        'BUDGET_DOCUMENT',
        false,
      ],
      [() => Response.json({}), 'BUDGET_DOCUMENT', false],
      [() => Response.json(status({ exhausted: 'channel' })), 'BUDGET_DOCUMENT', false],
      [() => Response.json(status({ channel: limit(-1, 0) })), 'BUDGET_DOCUMENT', false],
      // Above the settings service's maximum, where the comparison would lose precision.
      [
        () => Response.json(status({ channel: limit(Number.MAX_SAFE_INTEGER, 0) })),
        'BUDGET_DOCUMENT',
        false,
      ],
      [() => Response.json(status({ channel: { limitCents: 1 } })), 'BUDGET_DOCUMENT', false],
    ];
    for (const [response, code, transient] of cases) {
      const { budget } = check(response);
      const error = await refusal(budget(scope));
      expect(error, code).toBeInstanceOf(ConfigUnavailable);
      expect(error, code).toMatchObject({ code, transient });
    }
  });

  it('reads only well-formed statuses', () => {
    expect(exhaustedBudget(status())).toBeNull();
    expect(exhaustedBudget(status({ month: '2026-1' }))).toBeUndefined();
    expect(exhaustedBudget(status({ workspace: [] }))).toBeUndefined();
    expect(exhaustedBudget(status({ exhausted: 'thread', channel: limit(1, 1) }))).toBeUndefined();
    expect(exhaustedBudget(null)).toBeUndefined();
  });

  it('names the scope in the thread message without amounts', () => {
    expect(budgetRefusalText('channel_budget_exhausted')).toBe(
      'This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.',
    );
    expect(budgetRefusalText('workspace_budget_exhausted')).toMatch(/^This workspace has used/);
  });
});
