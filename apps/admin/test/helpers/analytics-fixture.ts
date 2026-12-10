import type { AnalyticsFilter, AnalyticsView } from '../../src/analytics.js';
import type { CostRequestRow, CostStepRow } from '../../src/costs.js';
import type { AdminStore } from '../../src/store.js';

export const TEAM = 'T0123456789';
export const ALERTS = 'C0123456789';
export const TESTING = 'C0TEST00001';
export const UNSAVED = 'C0UNSAVED01';
export const RANGE = { from: '2026-11-01', to: '2026-11-03' };

const VERTEX = 'vertex:fixture:global:account';
const at = (day: string, time = '12:00:00'): number => Date.parse(`${day}T${time}Z`);

export function analyticsFilter(overrides: Partial<AnalyticsFilter> = {}): AnalyticsFilter {
  return { ...RANGE, channel: null, includeTests: false, ...overrides };
}

function analyticsBatch(): { requests: CostRequestRow[]; steps: CostStepRow[] } {
  let seq = 0;
  const id = (): string => `10000000-0000-4000-8000-${String((seq += 1)).padStart(12, '0')}`;
  const call = (
    runId: string,
    completedAt: number,
    overrides: Partial<CostRequestRow> = {},
  ): CostRequestRow => ({
    id: id(),
    instance: 'fixture',
    completedAt,
    teamId: TEAM,
    channelId: ALERTS,
    rootTs: '1000.000100',
    runId,
    runSeq: 1,
    attempt: 1,
    mode: 'answer',
    requesterUserId: 'U0AAAAAAAA1',
    model: 'model-one',
    route: 'anthropic',
    connection: 'anthropic',
    status: 200,
    durationMs: 100,
    outcome: 'completed',
    inputTokens: 100,
    outputTokens: 10,
    ...overrides,
  });
  const step = (request: CostRequestRow, estimateUsd: number | null): CostStepRow => ({
    id: id(),
    instance: request.instance,
    completedAt: request.completedAt,
    teamId: request.teamId,
    channelId: request.channelId,
    requesterUserId: request.requesterUserId,
    runId: request.runId!,
    mode: request.mode,
    route: request.route,
    model: request.model,
    connection: request.connection,
    estimateUsd,
  });
  const two = { model: 'model-two', route: 'vertex-claude', connection: VERTEX } as const;
  const bob = { ...two, requesterUserId: 'U0BBBBBBBB1' };

  const crossesMidnight = [
    call('run-a', at('2026-11-01', '23:58:00'), { durationMs: 100 }),
    call('run-a', at('2026-11-01', '23:59:00'), { durationMs: 200 }),
    call('run-a', at('2026-11-02', '00:01:00'), { durationMs: 300 }),
  ] as const;
  const partlyPriced = [
    call('run-b', at('2026-11-02', '10:00:00'), { ...bob, durationMs: 400 }),
    call('run-b', at('2026-11-02', '10:01:00'), {
      ...bob,
      durationMs: 50,
      status: 500,
      outcome: 'failed',
      outputTokens: null,
    }),
  ] as const;
  const noStep = call('run-c', at('2026-11-03'), {
    rootTs: '2000.000200',
    durationMs: 1000,
    outcome: 'interrupted',
    outputTokens: 5,
  });
  const testChannel = call('run-d', at('2026-11-02'), {
    channelId: TESTING,
    rootTs: '3000.000300',
    requesterUserId: 'U0CCCCCCCC1',
  });
  const unsavedChannel = call('run-e', at('2026-11-03'), {
    ...two,
    channelId: UNSAVED,
    rootTs: '4000.000400',
    requesterUserId: 'B0BOT000001',
    durationMs: 600,
  });
  const noChannel = call('run-f', at('2026-11-01'), {
    teamId: null,
    channelId: null,
    rootTs: null,
    requesterUserId: null,
    durationMs: 500,
  });
  const studio = call('run-g', at('2026-11-02'), { mode: 'studio' });
  const afterRange = call('run-h', at('2026-11-04'));
  const startsBeforeRange = [
    call('run-i', at('2026-10-31', '23:59:00'), { rootTs: '5000.000500' }),
    call('run-i', at('2026-11-01', '00:01:00'), { rootTs: null, durationMs: 700 }),
  ] as const;

  return {
    requests: [
      ...crossesMidnight,
      ...partlyPriced,
      noStep,
      testChannel,
      unsavedChannel,
      noChannel,
      studio,
      afterRange,
      ...startsBeforeRange,
    ],
    steps: [
      step(crossesMidnight[0], 0.5),
      step(crossesMidnight[1], 0.25),
      step(crossesMidnight[2], 0.125),
      step(partlyPriced[0], 0.25),
      step(partlyPriced[1], null),
      step(testChannel, 2),
      step(unsavedChannel, 0.5),
      step(studio, 4),
      step(afterRange, 8),
      step(startsBeforeRange[0], 16),
      step(startsBeforeRange[1], 1),
    ],
  };
}

export async function seedAnalytics(store: AdminStore): Promise<void> {
  await store.saveInstallation('fixture', {
    teamId: TEAM,
    teamName: 'Example',
    botUserId: 'U0BOT000001',
    botId: 'B0BOT000002',
    botToken: 'xoxb-analytics-fixture',
    scopes: '',
  });
  for (const [channelId, name] of [
    [ALERTS, 'alerts'],
    [TESTING, 'bot-tests'],
  ] as const) {
    await store.setChannel('fixture', {
      teamId: TEAM,
      channelId,
      name,
      isPrivate: false,
      botMember: true,
      enabled: true,
    });
  }
  await store.setChannelTest('fixture', TEAM, TESTING, true);
  await store.recordCostRows(analyticsBatch());
}

export function expectedAnalytics(): AnalyticsView {
  const one = { route: 'anthropic', model: 'model-one', connection: 'anthropic' };
  const two = { route: 'vertex-claude', model: 'model-two', connection: VERTEX };
  return {
    filter: analyticsFilter(),
    totals: {
      runs: 6,
      threads: 4,
      runsInThreads: 5,
      requesters: 3,
      calls: 9,
      notCompleted: 2,
      outputTokens: 75,
      cost: { steps: 7, pricedSteps: 6, usd: 2.625 },
    },
    runsPerDay: [
      { day: '2026-11-01', runs: 3 },
      { day: '2026-11-02', runs: 1 },
      { day: '2026-11-03', runs: 2 },
    ],
    channels: [
      {
        teamId: TEAM,
        channelId: ALERTS,
        name: 'alerts',
        isTest: false,
        runs: 4,
        threads: 3,
        requesters: 2,
        activeDays: 3,
        lastDay: '2026-11-03',
        cost: { steps: 6, pricedSteps: 5, usd: 2.125 },
        costPerRun: 0.9375,
      },
      {
        teamId: TEAM,
        channelId: UNSAVED,
        name: null,
        isTest: false,
        runs: 1,
        threads: 1,
        requesters: 1,
        activeDays: 1,
        lastDay: '2026-11-03',
        cost: { steps: 1, pricedSteps: 1, usd: 0.5 },
        costPerRun: 0.5,
      },
      {
        teamId: null,
        channelId: null,
        name: null,
        isTest: false,
        runs: 1,
        threads: 0,
        requesters: 0,
        activeDays: 1,
        lastDay: '2026-11-01',
        cost: { steps: 0, pricedSteps: 0, usd: null },
        costPerRun: null,
      },
    ],
    costPerRun: { count: 3, median: 0.875, p90: null, max: 1, excluded: 3 },
    costPerDay: {
      models: ['model-one', 'model-two'],
      other: false,
      days: [
        { day: '2026-11-01', usd: [1.75, 0], other: 0 },
        { day: '2026-11-02', usd: [0.125, 0.25], other: 0 },
        { day: '2026-11-03', usd: [0, 0.5], other: 0 },
      ],
    },
    models: [
      {
        ...one,
        calls: 6,
        runs: 4,
        notCompleted: 1,
        outputTokens: 55,
        cost: { steps: 4, pricedSteps: 4, usd: 1.875 },
        costPerStep: 0.46875,
        callTime: { count: 6, median: 400, p90: null, max: 1000 },
      },
      {
        ...two,
        calls: 3,
        runs: 2,
        notCompleted: 1,
        outputTokens: 20,
        cost: { steps: 3, pricedSteps: 2, usd: 0.75 },
        costPerStep: 0.375,
        callTime: { count: 3, median: 400, p90: null, max: 600 },
      },
    ],
    threads: [
      {
        teamId: TEAM,
        channelId: ALERTS,
        name: 'alerts',
        rootTs: '1000.000100',
        firstAt: at('2026-11-01', '23:58:00'),
        runs: 2,
        calls: 5,
        cost: { steps: 5, pricedSteps: 4, usd: 1.125 },
      },
      {
        teamId: TEAM,
        channelId: ALERTS,
        name: 'alerts',
        rootTs: '5000.000500',
        firstAt: at('2026-11-01', '00:01:00'),
        runs: 1,
        calls: 1,
        cost: { steps: 1, pricedSteps: 1, usd: 1 },
      },
      {
        teamId: TEAM,
        channelId: UNSAVED,
        name: null,
        rootTs: '4000.000400',
        firstAt: at('2026-11-03'),
        runs: 1,
        calls: 1,
        cost: { steps: 1, pricedSteps: 1, usd: 0.5 },
      },
    ],
  };
}
