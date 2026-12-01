export const DATADOG_LOG_QUERY_TOOLS: ReadonlySet<string> = new Set([
  'search_datadog_logs',
  'analyze_datadog_logs',
]);
export const DATADOG_LOG_INDEX_TOOL = 'list_datadog_log_indexes';

export interface DatadogLogIndexRetention {
  name: string;
  days: number;
}

const DAY_MS = 86_400_000;
const MAX_INDEXES = 200;
const MAX_LISTED_NAMES = 12;
const INDEX_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
  w: 7 * DAY_MS,
  mo: 30 * DAY_MS,
};

export function parseDatadogLogIndexes(text: string): DatadogLogIndexRetention[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_INDEXES) return null;
  const indexes: DatadogLogIndexRetention[] = [];
  for (const entry of parsed) {
    const record = entry as { name?: unknown; num_retention_days?: unknown } | null;
    const name = record?.name;
    const days = record?.num_retention_days;
    if (
      typeof name !== 'string' ||
      !INDEX_NAME_PATTERN.test(name) ||
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 10_000
    )
      return null;
    indexes.push({ name, days });
  }
  return indexes.length > 0 ? indexes : null;
}

const epochMs = (n: number) => (n >= 1e12 ? n : n * 1000);

export function parseDatadogTime(value: unknown, now: number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? epochMs(value) : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === 'now') return now;
  const relative = /^now\s*([-+])\s*(\d{1,7})\s*(mo|s|m|h|d|w)$/.exec(text);
  if (relative) {
    const delta = Number(relative[2]) * UNIT_MS[relative[3]!]!;
    return relative[1] === '-' ? now - delta : now + delta;
  }
  if (/^\d{9,13}$/.test(text)) return epochMs(Number(text));
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const ms = Date.parse(/T.*(?:Z|[+-]\d{2}:?\d{2})$|^[^T]*$/i.test(text) ? text : `${text}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

export type DatadogRetentionCheck =
  { kind: 'expired'; detail: string } | { kind: 'partial'; note: string } | null;

function groupByDays(indexes: readonly DatadogLogIndexRetention[]): string {
  const groups = new Map<number, string[]>();
  for (const index of indexes) {
    const names = groups.get(index.days) ?? [];
    names.push(index.name);
    groups.set(index.days, names);
  }
  return [...groups.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([days, names]) => {
      const shown = names.slice(0, MAX_LISTED_NAMES).join(', ');
      const more =
        names.length > MAX_LISTED_NAMES ? ` and ${names.length - MAX_LISTED_NAMES} more` : '';
      return `${shown}${more} (${days} days)`;
    })
    .join('; ');
}

function age(ms: number): string {
  const days = Math.floor(ms / DAY_MS);
  return days >= 1 ? `${days} days` : `${Math.max(1, Math.floor(ms / 3_600_000))} hours`;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function checkDatadogLogRetention(
  args: Record<string, unknown>,
  indexes: readonly DatadogLogIndexRetention[],
  now: number,
): DatadogRetentionCheck {
  if (args.storage_tier !== undefined && args.storage_tier !== 'indexes') return null;
  const from = parseDatadogTime(args.from ?? 'now-1h', now);
  const to = parseDatadogTime(args.to ?? 'now', now);
  if (from === null || to === null) return null;
  let relevant: readonly DatadogLogIndexRetention[] = indexes;
  if (Array.isArray(args.indexes) && args.indexes.length > 0) {
    const named = indexes.filter((index) => (args.indexes as unknown[]).includes(index.name));
    if (
      named.length === args.indexes.length &&
      args.indexes.every((name) => typeof name === 'string' && !name.includes('*'))
    )
      relevant = named;
  }
  if (relevant.length === 0) return null;
  const covers = (index: DatadogLogIndexRetention, at: number) => at >= now - index.days * DAY_MS;
  if (!relevant.some((index) => covers(index, to))) {
    const longest = Math.max(...relevant.map((index) => index.days));
    return {
      kind: 'expired',
      detail: `Datadog no longer keeps logs for this time window. The window ends ${iso(to)}, ${age(now - to)} ago, but the log indexes keep logs for at most ${longest} days: ${groupByDays(relevant)}. Datadog would answer with an empty result, which would not mean that nothing happened: the evidence has expired. Older logs exist only in Datadog log archives, which this tool cannot read. Say that the logs for this time have expired, and look in sources with longer history instead, such as Datadog metrics, deployments, merge requests, tickets or chat history.`,
    };
  }
  const expired: DatadogLogIndexRetention[] = [];
  const covering: DatadogLogIndexRetention[] = [];
  for (const index of relevant) (covers(index, from) ? covering : expired).push(index);
  if (expired.length === 0) return null;
  return {
    kind: 'partial',
    note: `[log retention: the window starts ${iso(from)}, ${age(now - from)} ago. These indexes no longer hold logs from its start: ${groupByDays(expired)}. ${
      covering.length > 0 ? `Only ${groupByDays(covering)} still do.` : 'No index still does.'
    } Missing or low results for the expired part do not mean that nothing happened.]`,
  };
}
