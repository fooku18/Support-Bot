import { CostInputError, parseCostRange, type CostRange } from './costs.js';

const ANALYTICS_TABS = ['overview', 'models'] as const;
export type AnalyticsTab = (typeof ANALYTICS_TABS)[number];

const P90_MIN_SAMPLES = 20;
const SERIES_MODELS = 3;
const TOP_THREADS = 10;
const CHANNEL_REF = /^(T[A-Z0-9]{1,31})\/([CGD][A-Z0-9]{1,31})$/;

export interface ChannelRef {
  teamId: string;
  channelId: string;
}

export interface AnalyticsFilter extends CostRange {
  channel: ChannelRef | null;
  includeTests: boolean;
}

type ChannelKey = { teamId: string | null; channelId: string | null };
type ModelKey = { route: string; model: string; connection: string };
type StepSums = { steps: number; pricedSteps: number; usd: number };

export interface AnalyticsRows {
  runs: Array<
    ChannelKey & {
      runId: string;
      firstDay: string;
      firstAt: number;
      calls: number;
      rootTs: string | null;
    }
  >;
  runSteps: Array<StepSums & { runId: string }>;
  models: Array<
    ModelKey & { calls: number; notCompleted: number; runs: number; outputTokens: number }
  >;
  channels: Array<ChannelKey & { activeDays: number; lastDay: string; requesters: number }>;
  requesters: number;
  steps: Array<ChannelKey & ModelKey & StepSums & { day: string }>;
  callTimes: Array<ModelKey & { durationMs: number }>;
}

export interface Priced {
  steps: number;
  pricedSteps: number;
  usd: number | null;
}

export interface Distribution {
  count: number;
  median: number | null;
  p90: number | null;
  max: number | null;
}

export interface AnalyticsChannel extends ChannelKey {
  name: string | null;
  isTest: boolean;
  runs: number;
  threads: number;
  requesters: number;
  activeDays: number;
  lastDay: string | null;
  cost: Priced;
  costPerRun: number | null;
}

export interface AnalyticsModel extends ModelKey {
  calls: number;
  runs: number;
  notCompleted: number;
  outputTokens: number;
  cost: Priced;
  costPerStep: number | null;
  callTime: Distribution;
}

export interface AnalyticsThread extends ChannelRef {
  name: string | null;
  rootTs: string;
  firstAt: number;
  runs: number;
  calls: number;
  cost: Priced;
}

export interface AnalyticsView {
  filter: AnalyticsFilter;
  totals: {
    runs: number;
    threads: number;
    runsInThreads: number;
    requesters: number;
    calls: number;
    notCompleted: number;
    outputTokens: number;
    cost: Priced;
  };
  runsPerDay: Array<{ day: string; runs: number }>;
  channels: AnalyticsChannel[];
  costPerRun: Distribution & { excluded: number };
  costPerDay: {
    models: string[];
    other: boolean;
    days: Array<{ day: string; usd: number[]; other: number }>;
  };
  models: AnalyticsModel[];
  threads: AnalyticsThread[];
}

export interface AnalyticsChannelInfo extends ChannelRef {
  name: string;
  isTest: boolean;
}

export interface AnalyticsSource {
  analyticsRows(filter: AnalyticsFilter): Promise<AnalyticsRows>;
  listChannels(): Promise<AnalyticsChannelInfo[]>;
}

export function parseAnalyticsQuery(
  query: URLSearchParams,
  now = Date.now(),
): { filter: AnalyticsFilter; tab: AnalyticsTab } {
  const tab = ANALYTICS_TABS.find((name) => name === (query.get('tab') || 'overview'));
  if (tab === undefined) {
    throw new CostInputError(`tab must be one of ${ANALYTICS_TABS.join(', ')}`);
  }
  const chosen = query.get('channel') || '';
  const match = CHANNEL_REF.exec(chosen);
  if (chosen !== '' && match === null) {
    throw new CostInputError('channel must be <workspace ID>/<channel ID>');
  }
  return {
    tab,
    filter: {
      ...parseCostRange(query, now),
      channel: match === null ? null : { teamId: match[1]!, channelId: match[2]! },
      includeTests: query.get('tests') === '1',
    },
  };
}

export function analyticsQuery(filter: AnalyticsFilter, tab: AnalyticsTab): string {
  const query = new URLSearchParams({ from: filter.from, to: filter.to });
  if (filter.channel !== null) {
    query.set('channel', `${filter.channel.teamId}/${filter.channel.channelId}`);
  }
  if (filter.includeTests) query.set('tests', '1');
  if (tab !== 'overview') query.set('tab', tab);
  return query.toString();
}

function quantile(sorted: number[], share: number): number {
  const position = (sorted.length - 1) * share;
  const below = Math.floor(position);
  const above = Math.ceil(position);
  return sorted[below]! + (sorted[above]! - sorted[below]!) * (position - below);
}

export function distribution(values: number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, median: null, p90: null, max: null };
  return {
    count: sorted.length,
    median: quantile(sorted, 0.5),
    p90: sorted.length >= P90_MIN_SAMPLES ? quantile(sorted, 0.9) : null,
    max: sorted[sorted.length - 1]!,
  };
}

const NO_STEPS: StepSums = { steps: 0, pricedSteps: 0, usd: 0 };

function plus(a: StepSums, b: StepSums): StepSums {
  return {
    steps: a.steps + b.steps,
    pricedSteps: a.pricedSteps + b.pricedSteps,
    usd: a.usd + b.usd,
  };
}

function addSteps(sums: Map<string, StepSums>, key: string, row: StepSums): void {
  sums.set(key, plus(sums.get(key) ?? NO_STEPS, row));
}

function priced(sums: StepSums | undefined): Priced {
  const { steps, pricedSteps, usd } = sums ?? NO_STEPS;
  return { steps, pricedSteps, usd: pricedSteps > 0 ? usd : null };
}

const channelKey = (row: ChannelKey): string => `${row.teamId ?? ''}/${row.channelId ?? ''}`;
const modelKey = (row: ModelKey): string => [row.route, row.model, row.connection].join('\u0000');

export function buildAnalytics(
  rows: AnalyticsRows,
  filter: AnalyticsFilter,
  channels: AnalyticsChannelInfo[],
): AnalyticsView {
  const saved = new Map(channels.map((row) => [channelKey(row), row]));
  const stepsOfRun = new Map(rows.runSteps.map((row) => [row.runId, row]));
  const fullCost = (runId: string): number | null => {
    const sums = stepsOfRun.get(runId);
    return sums !== undefined && sums.pricedSteps === sums.steps ? sums.usd : null;
  };

  const byChannel = new Map<string, StepSums>();
  const byModel = new Map<string, StepSums>();
  const byModelName = new Map<string, number>();
  const byDay = new Map<string, Map<string, number>>();
  for (const row of rows.steps) {
    addSteps(byChannel, channelKey(row), row);
    addSteps(byModel, modelKey(row), row);
    byModelName.set(row.model, (byModelName.get(row.model) ?? 0) + row.usd);
    const day = byDay.get(row.day) ?? new Map<string, number>();
    day.set(row.model, (day.get(row.model) ?? 0) + row.usd);
    byDay.set(row.day, day);
  }

  const runsPerDay = new Map<string, number>();
  const threadKeys = new Set<string>();
  const threads = new Map<string, AnalyticsThread & { runIds: string[] }>();
  const perChannel = new Map<
    string,
    ChannelKey & { runs: number; threads: number; costs: number[] }
  >();
  const channelEntry = (row: ChannelKey) => {
    const key = channelKey(row);
    let entry = perChannel.get(key);
    if (entry === undefined) {
      entry = {
        teamId: row.teamId,
        channelId: row.channelId,
        runs: 0,
        threads: 0,
        costs: [],
      };
      perChannel.set(key, entry);
    }
    return entry;
  };
  const runCosts: number[] = [];
  let runsInThreads = 0;
  for (const run of rows.runs) {
    runsPerDay.set(run.firstDay, (runsPerDay.get(run.firstDay) ?? 0) + 1);
    const channel = channelEntry(run);
    channel.runs += 1;
    const cost = fullCost(run.runId);
    if (cost !== null) {
      runCosts.push(cost);
      channel.costs.push(cost);
    }
    if (run.rootTs === null) continue;
    runsInThreads += 1;
    const key = `${channelKey(run)}/${run.rootTs}`;
    if (!threadKeys.has(key)) channel.threads += 1;
    threadKeys.add(key);
    const thread = threads.get(key);
    if (thread !== undefined) {
      thread.runs += 1;
      thread.calls += run.calls;
      thread.firstAt = Math.min(thread.firstAt, run.firstAt);
      thread.runIds.push(run.runId);
    } else if (run.teamId !== null && run.channelId !== null) {
      threads.set(key, {
        teamId: run.teamId,
        channelId: run.channelId,
        name: saved.get(channelKey(run))?.name || null,
        rootTs: run.rootTs,
        firstAt: run.firstAt,
        runs: 1,
        calls: run.calls,
        cost: priced(undefined),
        runIds: [run.runId],
      });
    }
  }

  const activity = new Map(rows.channels.map((row) => [channelKey(row), row]));
  for (const row of [...rows.channels, ...rows.steps]) channelEntry(row);
  const channelRows = [...perChannel.entries()]
    .map(([key, entry]): AnalyticsChannel => {
      const active = activity.get(key);
      return {
        teamId: entry.teamId,
        channelId: entry.channelId,
        name: saved.get(key)?.name || null,
        isTest: saved.get(key)?.isTest ?? false,
        runs: entry.runs,
        threads: entry.threads,
        requesters: active?.requesters ?? 0,
        activeDays: active?.activeDays ?? 0,
        lastDay: active?.lastDay ?? null,
        cost: priced(byChannel.get(key)),
        costPerRun: distribution(entry.costs).median,
      };
    })
    .sort(
      (a, b) =>
        b.runs - a.runs ||
        Number(a.channelId === null) - Number(b.channelId === null) ||
        channelKey(a).localeCompare(channelKey(b)),
    );

  const times = new Map<string, number[]>();
  for (const row of rows.callTimes) {
    const list = times.get(modelKey(row)) ?? [];
    list.push(row.durationMs);
    times.set(modelKey(row), list);
  }
  const modelRows = new Map(rows.models.map((row) => [modelKey(row), row]));
  for (const { route, model, connection } of rows.steps) {
    const key = modelKey({ route, model, connection });
    if (modelRows.has(key)) continue;
    modelRows.set(key, {
      route,
      model,
      connection,
      calls: 0,
      notCompleted: 0,
      runs: 0,
      outputTokens: 0,
    });
  }
  const models = [...modelRows.values()]
    .map((row): AnalyticsModel => {
      const cost = priced(byModel.get(modelKey(row)));
      return {
        route: row.route,
        model: row.model,
        connection: row.connection,
        calls: row.calls,
        runs: row.runs,
        notCompleted: row.notCompleted,
        outputTokens: row.outputTokens,
        cost,
        costPerStep: cost.usd === null ? null : cost.usd / cost.pricedSteps,
        callTime: distribution(times.get(modelKey(row)) ?? []),
      };
    })
    .sort((a, b) => b.calls - a.calls || modelKey(a).localeCompare(modelKey(b)));

  const series = [...byModelName.entries()]
    .filter(([, usd]) => usd > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([model]) => model);
  const seriesModels = series.slice(0, SERIES_MODELS);
  const costDays = [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, usd]) => ({
      day,
      usd: seriesModels.map((model) => usd.get(model) ?? 0),
      other: series.slice(SERIES_MODELS).reduce((sum, model) => sum + (usd.get(model) ?? 0), 0),
    }));

  const expensive = [...threads.values()]
    .map(({ runIds, ...thread }): AnalyticsThread => ({
      ...thread,
      cost: priced(runIds.map((runId) => stepsOfRun.get(runId) ?? NO_STEPS).reduce(plus, NO_STEPS)),
    }))
    .filter((thread) => (thread.cost.usd ?? 0) > 0)
    .sort((a, b) => b.cost.usd! - a.cost.usd! || a.firstAt - b.firstAt)
    .slice(0, TOP_THREADS);

  const sum = (pick: (row: AnalyticsRows['models'][number]) => number): number =>
    rows.models.reduce((value, row) => value + pick(row), 0);
  return {
    filter,
    totals: {
      runs: rows.runs.length,
      threads: threadKeys.size,
      runsInThreads,
      requesters: rows.requesters,
      calls: sum((row) => row.calls),
      notCompleted: sum((row) => row.notCompleted),
      outputTokens: sum((row) => row.outputTokens),
      cost: priced(rows.steps.reduce(plus, NO_STEPS)),
    },
    runsPerDay: [...runsPerDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, runs]) => ({ day, runs })),
    channels: channelRows,
    costPerRun: { ...distribution(runCosts), excluded: rows.runs.length - runCosts.length },
    costPerDay: {
      models: seriesModels,
      other: series.length > SERIES_MODELS,
      days: costDays,
    },
    models,
    threads: expensive,
  };
}

export async function loadAnalytics(
  source: AnalyticsSource,
  filter: AnalyticsFilter,
): Promise<AnalyticsView> {
  return buildAnalytics(await source.analyticsRows(filter), filter, await source.listChannels());
}
