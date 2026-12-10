import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAnalytics,
  distribution,
  loadAnalytics,
  parseAnalyticsQuery,
  type AnalyticsRows,
} from '../src/analytics.js';
import { CostInputError } from '../src/costs.js';
import { AdminStore } from '../src/store.js';
import {
  ALERTS,
  analyticsFilter,
  expectedAnalytics,
  seedAnalytics,
  TEAM,
  TESTING,
} from './helpers/analytics-fixture.js';

const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);

describe('analytics queries', () => {
  let store: AdminStore;
  beforeEach(async () => {
    store = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 1));
  });
  afterEach(async () => await store.close());

  it('returns zeros and no rows for an empty ledger', async () => {
    const view = await loadAnalytics(store, analyticsFilter());
    expect(view.totals).toEqual({
      runs: 0,
      threads: 0,
      runsInThreads: 0,
      requesters: 0,
      calls: 0,
      notCompleted: 0,
      outputTokens: 0,
      cost: { steps: 0, pricedSteps: 0, usd: null },
    });
    expect(view.costPerRun).toEqual({ count: 0, median: null, p90: null, max: null, excluded: 0 });
    expect([view.runsPerDay, view.channels, view.models, view.threads]).toEqual([[], [], [], []]);
    expect(view.costPerDay).toEqual({ models: [], other: false, days: [] });
  });

  it('matches the hand-counted fixture with test channels left out', async () => {
    await seedAnalytics(store);
    expect(await loadAnalytics(store, analyticsFilter())).toEqual(expectedAnalytics());
  });

  it('counts a run with calls on two UTC days once, on the day of its first call in the range', async () => {
    await seedAnalytics(store);
    const rows = await store.analyticsRows(analyticsFilter());
    expect(rows.runs.find((run) => run.runId === 'run-a')).toMatchObject({
      firstDay: '2026-11-01',
      calls: 3,
    });
    expect(rows.runs.find((run) => run.runId === 'run-i')).toMatchObject({
      firstDay: '2026-11-01',
      calls: 1,
      rootTs: '5000.000500',
    });
    const oneDay = await loadAnalytics(
      store,
      analyticsFilter({ from: '2026-11-02', to: '2026-11-02' }),
    );
    expect(oneDay.runsPerDay).toEqual([{ day: '2026-11-02', runs: 2 }]);
    expect(oneDay.totals).toMatchObject({ runs: 2, threads: 1, calls: 3 });
  });

  it('ignores studio rows and rows outside the range', async () => {
    await seedAnalytics(store);
    const rows = await store.analyticsRows(analyticsFilter({ includeTests: true }));
    const runIds = rows.runs.map((run) => run.runId).sort();
    expect(runIds).toEqual(['run-a', 'run-b', 'run-c', 'run-d', 'run-e', 'run-f', 'run-i']);
    expect(rows.runSteps.map((run) => run.runId).sort()).toEqual([
      'run-a',
      'run-b',
      'run-d',
      'run-e',
      'run-i',
    ]);
  });

  it('includes a test channel on request and when it is the chosen channel', async () => {
    await seedAnalytics(store);
    const all = await loadAnalytics(store, analyticsFilter({ includeTests: true }));
    expect(all.totals).toEqual({
      runs: 7,
      threads: 5,
      runsInThreads: 6,
      requesters: 4,
      calls: 10,
      notCompleted: 2,
      outputTokens: 85,
      cost: { steps: 8, pricedSteps: 7, usd: 4.625 },
    });
    expect(all.channels.find((row) => row.channelId === TESTING)).toMatchObject({
      name: 'bot-tests',
      isTest: true,
      runs: 1,
      cost: { steps: 1, pricedSteps: 1, usd: 2 },
    });
    expect(all.threads[0]).toMatchObject({ channelId: TESTING, cost: { usd: 2 } });

    const chosen = await loadAnalytics(
      store,
      analyticsFilter({ channel: { teamId: TEAM, channelId: TESTING } }),
    );
    expect(chosen.totals).toMatchObject({ runs: 1, threads: 1, requesters: 1, calls: 1 });
    expect(chosen.channels.map((row) => row.channelId)).toEqual([TESTING]);
    expect(chosen.models).toMatchObject([{ model: 'model-one', calls: 1, runs: 1 }]);
    expect(chosen.costPerDay.days).toEqual([{ day: '2026-11-02', usd: [2], other: 0 }]);
  });

  it('tells open pages when a channel becomes a test channel', async () => {
    await seedAnalytics(store);
    const topics: string[] = [];
    store.onCommitted = (changed) => topics.push(...changed);
    await store.setChannelTest('alice', TEAM, ALERTS, true);
    expect(topics).toEqual(expect.arrayContaining(['audit', 'costs']));
  });

  it('scopes every figure to one chosen channel', async () => {
    await seedAnalytics(store);
    const view = await loadAnalytics(
      store,
      analyticsFilter({ channel: { teamId: TEAM, channelId: ALERTS } }),
    );
    expect(view.totals).toEqual({
      runs: 4,
      threads: 3,
      runsInThreads: 4,
      requesters: 2,
      calls: 7,
      notCompleted: 2,
      outputTokens: 55,
      cost: { steps: 6, pricedSteps: 5, usd: 2.125 },
    });
    expect(view.channels).toEqual([expectedAnalytics().channels[0]]);
    expect(view.costPerRun).toEqual({
      count: 2,
      median: 0.9375,
      p90: null,
      max: 1,
      excluded: 2,
    });
    expect(view.models.map((row) => [row.model, row.calls])).toEqual([
      ['model-one', 5],
      ['model-two', 2],
    ]);
    expect(view.threads.map((row) => row.rootTs)).toEqual(['1000.000100', '5000.000500']);
  });
});

describe('analytics figures', () => {
  it('gives a 90th percentile only from 20 samples', () => {
    const values = (length: number) => Array.from({ length }, (_, index) => index + 1);
    expect(distribution(values(19))).toEqual({ count: 19, median: 10, p90: null, max: 19 });
    expect(distribution(values(20))).toEqual({ count: 20, median: 10.5, p90: 18.1, max: 20 });
    expect(distribution([])).toEqual({ count: 0, median: null, p90: null, max: null });
  });

  it('gives the three most expensive models a series and folds the rest into other', () => {
    const step = (day: string, model: string, usd: number): AnalyticsRows['steps'][number] => ({
      day,
      teamId: TEAM,
      channelId: ALERTS,
      route: 'anthropic',
      model,
      connection: 'anthropic',
      steps: 1,
      pricedSteps: 1,
      usd,
    });
    const view = buildAnalytics(
      {
        runs: [],
        runSteps: [],
        models: [],
        channels: [],
        requesters: 0,
        steps: [
          step('2026-11-01', 'model-a', 1),
          step('2026-11-01', 'model-b', 4),
          step('2026-11-01', 'model-c', 0.5),
          step('2026-11-02', 'model-d', 2),
          step('2026-11-02', 'model-e', 0.25),
          step('2026-11-02', 'model-a', 8),
        ],
        callTimes: [],
      },
      analyticsFilter(),
      [],
    );
    expect(view.costPerDay).toEqual({
      models: ['model-a', 'model-b', 'model-d'],
      other: true,
      days: [
        { day: '2026-11-01', usd: [1, 4, 0], other: 0.5 },
        { day: '2026-11-02', usd: [8, 0, 2], other: 0.25 },
      ],
    });
  });
});

describe('analytics query string', () => {
  const parse = (query: Record<string, string>) =>
    parseAnalyticsQuery(new URLSearchParams(query), NOW);

  it('defaults to the overview of the last 30 days without test channels', () => {
    expect(parse({})).toEqual({
      tab: 'overview',
      filter: { from: '2026-10-05', to: '2026-11-03', channel: null, includeTests: false },
    });
  });

  it('reads the range, one channel, the test switch and the tab', () => {
    expect(
      parse({
        from: '2026-11-01',
        to: '2026-11-03',
        channel: `${TEAM}/${ALERTS}`,
        tests: '1',
        tab: 'models',
      }),
    ).toEqual({
      tab: 'models',
      filter: {
        from: '2026-11-01',
        to: '2026-11-03',
        channel: { teamId: TEAM, channelId: ALERTS },
        includeTests: true,
      },
    });
    expect(parse({ channel: '' }).filter.channel).toBeNull();
  });

  it('refuses an unknown tab, a malformed channel and a malformed range', () => {
    const queries: Record<string, string>[] = [
      { tab: 'channels' },
      { channel: ALERTS },
      { from: 'yesterday' },
    ];
    for (const query of queries) {
      expect(() => parse(query), JSON.stringify(query)).toThrow(CostInputError);
    }
  });
});
