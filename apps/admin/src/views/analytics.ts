import {
  analyticsQuery,
  type AnalyticsChannelInfo,
  type AnalyticsFilter,
  type AnalyticsTab,
  type AnalyticsView,
  type ChannelRef,
  type Priced,
} from '../analytics.js';
import { costPresets, type CostLedgerStatus } from '../costs.js';
import type { BudgetRow } from '../budgets.js';
import type { AnswerFeedback, FeedbackReport } from '../store.js';
import { FEEDBACK_REASONS } from '../generated/answer-feedback.js';
import {
  confirmButton,
  count,
  html,
  icon,
  page,
  raw,
  time,
  type IconName,
  type PageContext,
  type Raw,
} from './html.js';
import { grouped, percent, rangeDays, type LiveRegion } from './pages.js';

export interface AnalyticsPageData {
  view: AnalyticsView;
  tab: AnalyticsTab;
  channels: AnalyticsChannelInfo[];
  feedback: AnswerFeedback[];
  /** One page of written `!feedback` reports, newest first. */
  reports: FeedbackReport[];
  /** Where `reports` starts, its page size and whether older reports follow. */
  reportPage?: { offset: number; size: number; more: boolean };
  ledger: CostLedgerStatus & { retentionDays: number };
  /** Configured monthly budgets with this UTC month's spend; empty hides the panel. */
  budgets?: Array<BudgetRow & { label: string }>;
  now: number;
}

const TABS: Array<[AnalyticsTab, string]> = [
  ['overview', 'Overview'],
  ['models', 'Cost and models'],
];
const SERIES = ['s1', 's2', 's3'] as const;
const PLOT_PX = 180;
const SEGMENT_GAP = (2 / PLOT_PX) * 100;
const SEGMENT_MIN = (1 / PLOT_PX) * 100;

function usd(value: number): string {
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: value > 0 && value < 1 ? 2 - Math.floor(Math.log10(value)) : 2,
  });
}

function duration(ms: number): string {
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1_000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function plural(value: number, one: string, many = `${one}s`): string {
  return `${grouped(value)} ${value === 1 ? one : many}`;
}

function coverage(cost: Priced): string {
  return `${grouped(cost.pricedSteps)} of ${plural(cost.steps, 'step')} priced`;
}

function costCell(cost: Priced): Raw {
  if (cost.steps === 0) return html`—`;
  return html`${cost.usd === null ? 'Unavailable' : usd(cost.usd)}${
    cost.pricedSteps < cost.steps ? html`<span class="sub">${coverage(cost)}</span>` : ''
  }`;
}

function analyticsHref(filter: AnalyticsFilter, tab: AnalyticsTab): string {
  return `/analytics?${analyticsQuery(filter, tab)}`;
}

function stat(name: IconName, label: string, value: Raw | string, sub: Raw | string): Raw {
  return html`<div class="stat">
    <div class="stat-l">${icon(name)}${label}</div>
    <div class="stat-v">${value}</div>
    <div class="stat-s">${sub}</div>
  </div>`;
}

function costStat(cost: Priced): Raw {
  return stat(
    'analytics',
    'Estimated cost',
    cost.usd === null ? '—' : usd(cost.usd),
    cost.steps === 0
      ? 'No model steps'
      : cost.pricedSteps < cost.steps
        ? coverage(cost)
        : 'All steps priced',
  );
}

function niceTop(value: number, least: number): number {
  if (value <= least) return least;
  const power = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 4, 6, 8, 10].map((factor) => factor * power).find((top) => top >= value)!;
}

interface ChartColumn {
  title: string;
  segments: Array<{ series: string; value: number }>;
}

function columnChart(
  filter: AnalyticsFilter,
  label: string,
  least: number,
  axis: (value: number) => string,
  column: (day: string) => ChartColumn,
): Raw {
  const days = rangeDays(filter.from, filter.to);
  if (days === null) {
    return html`<p class="muted small">Choose a range of 92 days or less to see the chart.</p>`;
  }
  const columns = days.map(column);
  const top = niceTop(
    Math.max(
      ...columns.map((entry) => entry.segments.reduce((sum, segment) => sum + segment.value, 0)),
    ),
    least,
  );
  const labelEvery = Math.ceil(days.length / 8);
  return html`<div class="chart">
    <div class="chart-plot">
      ${[1, 0.5, 0].map(
        (share) =>
          html`<span class="chart-y" style="top:${(1 - share) * 100}%">${axis(share * top)}</span>`,
      )}
      <svg viewBox="0 0 10 100" preserveAspectRatio="none" aria-hidden="true">
        ${[0, 50, 100].map((y) => html`<line class="grid" x1="0" x2="10" y1="${y}" y2="${y}" />`)}
      </svg>
      <div class="chart-cols" role="img" aria-label="${label}, ${filter.from} to ${filter.to}">
        ${columns.map((entry) => {
          const shown = entry.segments.filter((segment) => segment.value > 0);
          let y = 100;
          return html`<span class="chart-col"
            ><svg viewBox="0 0 10 100" preserveAspectRatio="none">
              <title>${entry.title}</title>
              <rect x="0" y="0" width="10" height="100" fill="transparent" />
              ${shown.map((segment, index) => {
                const full = (segment.value / top) * 100;
                const height = Math.max(
                  full - (index === shown.length - 1 ? 0 : SEGMENT_GAP),
                  SEGMENT_MIN,
                );
                y -= full;
                return html`<rect
                  class="${segment.series}"
                  x="0"
                  y="${(y + full - height).toFixed(2)}"
                  width="10"
                  height="${height.toFixed(2)}"
                />`;
              })}
            </svg></span
          >`;
        })}
      </div>
    </div>
    <div class="chart-x" aria-hidden="true">
      ${days.map(
        (day, index) => html`<span>${index % labelEvery === 0 ? day.slice(5) : ''}</span>`,
      )}
    </div>
  </div>`;
}

function channelLabel(row: { channelId: string | null; name: string | null }): string {
  return row.channelId === null ? 'No channel' : row.name === null ? row.channelId : `#${row.name}`;
}

function filterForm(context: PageContext, data: AnalyticsPageData): Raw {
  const { view, tab } = data;
  const filter = view.filter;
  const names = new Map(
    (context.workspaces ?? []).map((row) => [row.teamId, row.teamName || row.teamId]),
  );
  const value = (row: ChannelRef): string => `${row.teamId}/${row.channelId}`;
  const chosen = filter.channel === null ? '' : value(filter.channel);
  const options = [...data.channels]
    .sort(
      (a, b) =>
        a.teamId.localeCompare(b.teamId) ||
        (a.name || a.channelId).localeCompare(b.name || b.channelId),
    )
    .map((row) => ({
      value: value(row),
      label: `${names.size > 1 ? `${names.get(row.teamId) ?? row.teamId} · ` : ''}${
        row.name === '' ? row.channelId : `#${row.name}`
      }${row.isTest ? ' (test)' : ''}`,
    }));
  if (filter.channel !== null && !options.some((option) => option.value === chosen)) {
    options.unshift({ value: chosen, label: filter.channel.channelId });
  }
  return html`<form class="toolbar" method="get" action="/analytics">
    <nav class="seg" aria-label="Range">
      ${costPresets(data.now).map(
        (preset) =>
          html`<a
            href="${analyticsHref({ ...filter, ...preset.range }, tab)}"
            ${
              preset.range.from === filter.from && preset.range.to === filter.to
                ? raw('aria-current="page"')
                : ''
            }
            >${preset.label}</a
          >`,
      )}
    </nav>
    <label class="field"
      ><span class="sr">From</span
      ><input type="date" name="from" value="${filter.from}" aria-label="From"
    /></label>
    <label class="field"
      ><span class="sr">To</span><input type="date" name="to" value="${filter.to}" aria-label="To"
    /></label>
    <label class="field"
      ><span class="sr">Channel</span
      ><select name="channel" aria-label="Channel">
        <option value="">All channels</option>
        ${options.map(
          (option) =>
            html`<option value="${option.value}" ${option.value === chosen ? raw('selected') : ''}>
              ${option.label}
            </option>`,
        )}
      </select></label
    >
    <label class="check"
      ><input type="checkbox" name="tests" value="1" ${filter.includeTests ? raw('checked') : ''} />
      Include test channels</label
    >
    ${tab === 'overview' ? '' : html`<input type="hidden" name="tab" value="${tab}" />`}
    <button type="submit" class="quiet">Show</button>
  </form>`;
}

function channelsTable(view: AnalyticsView): Raw {
  const most = Math.max(1, ...view.channels.map((row) => row.runs));
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Channel</th>
          <th class="num">Runs</th>
          <th class="num">Threads</th>
          <th class="num">Requesters</th>
          <th class="num">Active days</th>
          <th>Last active day (UTC)</th>
          <th class="num">Estimated cost</th>
          <th class="num">Cost per run (median)</th>
        </tr>
      </thead>
      <tbody>
        ${
          view.channels.length === 0
            ? html`<tr>
                <td class="empty" colspan="8">No model calls in this range.</td>
              </tr>`
            : view.channels.map(
                (row) =>
                  html`<tr>
                    <td>
                      <span
                        >${
                          row.teamId === null || row.channelId === null
                            ? channelLabel(row)
                            : html`<a
                                href="${analyticsHref(
                                  {
                                    ...view.filter,
                                    channel: { teamId: row.teamId, channelId: row.channelId },
                                  },
                                  'overview',
                                )}"
                                >${channelLabel(row)}</a
                              >`
                        }
                        ${row.isTest ? html`<span class="badge">Test</span>` : ''}${
                          row.channelId === null || row.name === null
                            ? ''
                            : html`<span class="sub id">${row.channelId}</span>`
                        }</span
                      >
                    </td>
                    <td class="num" data-label="Runs">
                      <span
                        >${grouped(row.runs)}<span class="bar" aria-hidden="true"
                          ><i style="width:${Math.round((row.runs / most) * 100)}%"></i></span
                      ></span>
                    </td>
                    <td class="num" data-label="Threads">${grouped(row.threads)}</td>
                    <td class="num" data-label="Requesters">${grouped(row.requesters)}</td>
                    <td class="num" data-label="Active days">${grouped(row.activeDays)}</td>
                    <td data-label="Last active day (UTC)">${row.lastDay ?? '—'}</td>
                    <td class="num" data-label="Estimated cost">
                      <span>${costCell(row.cost)}</span>
                    </td>
                    <td class="num" data-label="Cost per run (median)">
                      ${row.costPerRun === null ? '—' : usd(row.costPerRun)}
                    </td>
                  </tr>`,
              )
        }
      </tbody>
    </table>
  </div>`;
}

function feedbackTable(rows: AnswerFeedback[]): Raw {
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Answer</th>
          <th class="num">Helpful</th>
          <th class="num">Not helpful</th>
          <th>Reasons</th>
          <th>Last vote</th>
        </tr>
      </thead>
      <tbody>
        ${
          rows.length === 0
            ? html`<tr>
                <td class="empty" colspan="5">No votes yet.</td>
              </tr>`
            : rows.map(
                (row) =>
                  html`<tr>
                    <td>
                      <span
                        >${row.channelId} · ${row.answerTs}<span class="sub id"
                          >run ${row.runId}</span
                        ></span
                      >
                    </td>
                    <td class="num" data-label="Helpful">${grouped(row.up)}</td>
                    <td class="num" data-label="Not helpful">${grouped(row.down)}</td>
                    <td data-label="Reasons">
                      ${row.reasons
                        .map(
                          (r) =>
                            `${FEEDBACK_REASONS[r.reason]}${r.count > 1 ? ` (${r.count})` : ''}`,
                        )
                        .join(', ')}
                    </td>
                    <td data-label="Last vote">${time(row.lastAt)}</td>
                  </tr>`,
              )
        }
      </tbody>
    </table>
  </div>`;
}

/** Keeps the report's own line breaks; no whitespace of the template enters it. */
const literal = (text: string): Raw => html`<span class="wrap">${text}</span>`;

/** Newer and Older links for written feedback; they keep the page's filters. */
function reportPager(data: AnalyticsPageData): Raw | '' {
  const page = data.reportPage;
  if (!page || (page.offset === 0 && !page.more)) return '';
  const href = (offset: number) =>
    `${analyticsHref(data.view.filter, data.tab)}${offset > 0 ? `&reports=${offset}` : ''}#written-feedback`;
  return html`<p class="small">
    ${page.offset > 0 ? html`<a href="${href(Math.max(0, page.offset - page.size))}">Newer</a>` : ''}
    ${page.more ? html`<a href="${href(page.offset + page.size)}">Older</a>` : ''}
  </p>`;
}

function reportsTable(rows: FeedbackReport[], context: PageContext): Raw {
  const admin = context.visitor !== true;
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Sent</th>
          <th>Channel</th>
          <th>From</th>
          <th>Feedback</th>
          ${admin ? html`<th><span class="sr">Delete</span></th>` : ''}
        </tr>
      </thead>
      <tbody>
        ${
          rows.length === 0
            ? html`<tr>
                <td class="empty" colspan="${admin ? 5 : 4}">No written feedback yet.</td>
              </tr>`
            : rows.map(
                (row) =>
                  html`<tr>
                    <td data-label="Sent">${time(row.createdAt)}</td>
                    <td data-label="Channel">
                      <span
                        >${row.channelName === null ? row.channelId : `#${row.channelName}`}${
                          row.isTest ? html` <span class="badge">Test</span>` : ''
                        }${
                          row.threadTs === null
                            ? ''
                            : html`<span class="sub"
                                ><a
                                  href="https://slack.com/archives/${row.channelId}/p${row.threadTs.replace('.', '')}"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  >Open thread</a
                                ></span
                              >`
                        }</span
                      >
                    </td>
                    <td data-label="From"><span class="id">${row.userId}</span></td>
                    <td data-label="Feedback">${literal(row.text)}</td>
                    ${
                      admin
                        ? html`<td>
                            ${confirmButton(
                              `/feedback/${row.id}/delete`,
                              'Delete feedback',
                              'Deletes this report. The audit log keeps that it was deleted, not its text.',
                              context.csrf,
                            )}
                          </td>`
                        : ''
                    }
                  </tr>`,
              )
        }
      </tbody>
    </table>
  </div>`;
}

function budgetsPanel(rows: Array<BudgetRow & { label: string }>, now: number): Raw | '' {
  if (rows.length === 0) return '';
  const month = new Date(now).toISOString().slice(0, 7);
  return html`<div class="section-h" id="budgets">
      <h2>${icon('analytics')}This month's budgets</h2>
      <span class="faint small"
        >${month} (UTC), all dates and test channels; a new month starts at $0</span
      >
    </div>
    <div class="table">
      <table>
        <thead>
          <tr>
            <th>Budget</th>
            <th class="num">Spent</th>
            <th class="num">Monthly budget</th>
            <th class="num">Used</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => {
            const spent = row.spentMicros / 1_000_000;
            const used =
              row.limitCents === 0 ? 100 : (row.spentMicros / (row.limitCents * 10_000)) * 100;
            return html`<tr>
              <td>
                <span
                  >${row.label}<span class="sub id"
                    >${
                      row.channelId === null
                        ? `Workspace ${row.teamId}`
                        : `${row.teamId}/${row.channelId}`
                    }</span
                  ></span
                >
              </td>
              <td class="num" data-label="Spent">
                <span
                  >${usd(spent)}${
                    row.pricedSteps < row.steps
                      ? html`<span class="sub"
                          >${coverage({ usd: spent, steps: row.steps, pricedSteps: row.pricedSteps })}</span
                        >`
                      : ''
                  }</span
                >
              </td>
              <td class="num" data-label="Monthly budget">${usd(row.limitCents / 100)}</td>
              <td class="num" data-label="Used">
                <span
                  >${`${Math.min(999, Math.floor(used))}%`}<span class="bar" aria-hidden="true"
                    ><i style="width:${Math.min(100, Math.round(used))}%"></i></span
                ></span>
              </td>
              <td data-label="Status">
                ${
                  row.exhausted
                    ? html`<span class="badge">Used up</span>`
                    : html`<span class="faint">Open</span>`
                }
              </td>
            </tr>`;
          })}
        </tbody>
      </table>
    </div>`;
}

function overviewTab(data: AnalyticsPageData, context: PageContext): Raw {
  const { view } = data;
  const totals = view.totals;
  const runsByDay = new Map(view.runsPerDay.map((row) => [row.day, row.runs]));
  return html`<div class="stats three">
      ${stat('activity', 'Runs', count(totals.runs), `${view.filter.from} to ${view.filter.to} (UTC)`)}
      ${stat(
        'channels',
        'Threads',
        count(totals.threads),
        totals.threads === 0
          ? 'No thread in this range'
          : `${(totals.runsInThreads / totals.threads).toFixed(1)} runs per thread`,
      )}
      ${stat('admins', 'Requesters', count(totals.requesters), 'People and bots')}
      ${stat(
        'zap',
        'Model calls',
        count(totals.calls),
        totals.calls === 0
          ? 'Retries included'
          : `${percent(totals.notCompleted, totals.calls)} not completed, retries included`,
      )}
      ${costStat(totals.cost)}
      ${stat(
        'zap',
        'Output tokens',
        count(totals.outputTokens),
        totals.runs === 0 ? '' : `${count(Math.round(totals.outputTokens / totals.runs))} per run`,
      )}
    </div>
    <section class="card">
      <div class="card-h">
        <h2>${icon('analytics')}Runs per day</h2>
        <p>Each run counts once, on the UTC day of its first model call in the range.</p>
      </div>
      <div class="card-b">
        ${columnChart(
          view.filter,
          'Runs per day',
          2,
          (value) => grouped(value),
          (day) => ({
            title: `${day}: ${plural(runsByDay.get(day) ?? 0, 'run')}`,
            segments: [{ series: 's1', value: runsByDay.get(day) ?? 0 }],
          }),
        )}
      </div>
    </section>
    ${budgetsPanel(data.budgets ?? [], data.now)}
    <div class="section-h"><h2>${icon('channels')}Channels</h2></div>
    ${channelsTable(view)}
    <div class="section-h">
      <h2>${icon('check')}Answer feedback</h2>
      <span class="faint small">Latest votes of all channels and dates</span>
    </div>
    ${feedbackTable(data.feedback)}
    <div class="section-h" id="written-feedback">
      <h2>${icon('prompt')}Written feedback</h2>
      <span class="faint small">!feedback reports of all channels and dates, newest first</span>
    </div>
    ${reportsTable(data.reports, context)}${reportPager(data)}`;
}

function costPerRunStat(view: AnalyticsView): Raw {
  const cost = view.costPerRun;
  const parts = [
    `Median of ${plural(cost.count, 'fully priced run')}`,
    ...(cost.p90 === null ? [] : [`90% under ${usd(cost.p90)}`]),
    ...(cost.max === null ? [] : [`highest ${usd(cost.max)}`]),
    ...(cost.excluded === 0
      ? []
      : [`${plural(cost.excluded, 'run')} with an unpriced step or no step left out`]),
  ];
  return stat(
    'activity',
    'Cost per run',
    cost.median === null ? '—' : usd(cost.median),
    parts.join(' · '),
  );
}

function costChart(view: AnalyticsView): Raw {
  const { models, other, days } = view.costPerDay;
  const series = [
    ...models.map((model, index) => ({ name: model, series: SERIES[index]! as string })),
    ...(other ? [{ name: 'Other', series: 's-other' }] : []),
  ];
  const byDay = new Map(days.map((row) => [row.day, [...row.usd, ...(other ? [row.other] : [])]]));
  return html`${columnChart(
    view.filter,
    'Estimated cost per day by model',
    0.01,
    (value) => `$${Number(value.toPrecision(2))}`,
    (day) => {
      const values = byDay.get(day) ?? [];
      const parts = series.flatMap((entry, index) =>
        (values[index] ?? 0) > 0 ? [`${entry.name} ${usd(values[index]!)}`] : [],
      );
      return {
        title: `${day}: ${parts.length === 0 ? 'no priced step' : parts.join(', ')}`,
        segments: series.map((entry, index) => ({
          series: entry.series,
          value: values[index] ?? 0,
        })),
      };
    },
  )}${
    series.length < 2
      ? ''
      : html`<div class="legend">
          ${series.map((entry) => html`<span><i class="sw ${entry.series}"></i>${entry.name}</span>`)}
        </div>`
  }`;
}

function modelsTable(view: AnalyticsView): Raw {
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">Calls</th>
          <th class="num">Runs</th>
          <th class="num">Estimated cost</th>
          <th class="num">Per priced step</th>
          <th class="num">Output tokens</th>
          <th class="num">Median call time</th>
          <th class="num">Not completed</th>
        </tr>
      </thead>
      <tbody>
        ${
          view.models.length === 0
            ? html`<tr>
                <td class="empty" colspan="8">No model calls in this range.</td>
              </tr>`
            : view.models.map(
                (row) =>
                  html`<tr>
                    <td>
                      <span
                        >${row.route}/${row.model}<span class="sub id"
                          >${row.connection}</span
                        ></span
                      >
                    </td>
                    <td class="num" data-label="Calls">${grouped(row.calls)}</td>
                    <td class="num" data-label="Runs">${grouped(row.runs)}</td>
                    <td class="num" data-label="Estimated cost">
                      <span>${costCell(row.cost)}</span>
                    </td>
                    <td class="num" data-label="Per priced step">
                      ${row.costPerStep === null ? '—' : usd(row.costPerStep)}
                    </td>
                    <td class="num" data-label="Output tokens">${grouped(row.outputTokens)}</td>
                    <td class="num" data-label="Median call time">
                      <span
                        >${row.callTime.median === null ? '—' : duration(row.callTime.median)}<span
                          class="sub"
                          >${
                            row.callTime.p90 === null
                              ? plural(row.callTime.count, 'call')
                              : `90% under ${duration(row.callTime.p90)}`
                          }</span
                        ></span
                      >
                    </td>
                    <td class="num" data-label="Not completed">
                      ${percent(row.notCompleted, row.calls)}
                    </td>
                  </tr>`,
              )
        }
      </tbody>
    </table>
  </div>`;
}

function threadsTable(view: AnalyticsView): Raw {
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Channel</th>
          <th>First call</th>
          <th class="num">Runs</th>
          <th class="num">Model calls</th>
          <th class="num">Estimated cost</th>
          <th>Thread</th>
        </tr>
      </thead>
      <tbody>
        ${
          view.threads.length === 0
            ? html`<tr>
                <td class="empty" colspan="6">No priced thread in this range.</td>
              </tr>`
            : view.threads.map(
                (row) =>
                  html`<tr>
                    <td>${channelLabel(row)}</td>
                    <td data-label="First call">${time(row.firstAt)}</td>
                    <td class="num" data-label="Runs">${grouped(row.runs)}</td>
                    <td class="num" data-label="Model calls">${grouped(row.calls)}</td>
                    <td class="num" data-label="Estimated cost">
                      <span>${costCell(row.cost)}</span>
                    </td>
                    <td data-label="Thread">
                      <a
                        href="https://slack.com/archives/${row.channelId}/p${row.rootTs.replace('.', '')}"
                        target="_blank"
                        rel="noopener noreferrer"
                        >Open in Slack</a
                      >
                    </td>
                  </tr>`,
              )
        }
      </tbody>
    </table>
  </div>`;
}

function modelsTab(data: AnalyticsPageData): Raw {
  const { view, ledger } = data;
  const cost = view.totals.cost;
  const unpriced = cost.steps - cost.pricedSteps;
  const csv = (group: string): string =>
    `/costs.csv?${new URLSearchParams({ from: view.filter.from, to: view.filter.to, group }).toString()}`;
  return html`<div class="stats three">
      ${costStat(cost)} ${costPerRunStat(view)}
      ${stat(
        'alert',
        'Unpriced steps',
        count(unpriced),
        cost.steps === 0
          ? 'No model steps'
          : `${percent(unpriced, cost.steps)} of ${plural(cost.steps, 'step')}`,
      )}
    </div>
    <section class="card">
      <div class="card-h">
        <h2>${icon('analytics')}Estimated cost per day by model</h2>
        <p>
          Priced model steps by UTC
          day.${unpriced === 0 ? '' : ` ${coverage(cost)}; unpriced steps add nothing to the bars.`}
        </p>
      </div>
      <div class="card-b">${costChart(view)}</div>
    </section>
    <div class="section-h"><h2>${icon('model')}Models</h2></div>
    ${modelsTable(view)}
    <div class="section-h"><h2>${icon('channels')}Most expensive threads</h2></div>
    ${threadsTable(view)}
    <p class="actions">
      <a class="button ghost" href="${csv('day')}">${icon('download')}Daily CSV</a>
      <a class="button ghost" href="${csv('model')}">${icon('download')}Models CSV</a>
      <span class="faint small">Every channel in the date range</span>
    </p>
    <p class="muted small">
      Ledger:
      ${
        ledger.lastReceivedAt === null
          ? 'no rows received yet'
          : html`last row received ${time(ledger.lastReceivedAt)}`
      }
      · ${ledger.requestRows} request
      rows${ledger.firstDay === null ? '' : ` since ${ledger.firstDay}`} · instance
      ${ledger.instances.length === 0 ? '—' : ledger.instances.join(', ')} · kept
      ${ledger.retentionDays} days.
    </p>`;
}

export function analyticsPage(
  context: PageContext,
  data: AnalyticsPageData,
  live?: LiveRegion,
): string {
  return page(
    'Analytics',
    context,
    html`${filterForm(context, data)}
      <nav class="tabs" aria-label="Analytics">
        ${TABS.map(
          ([tab, label]) =>
            html`<a
              href="${analyticsHref(data.view.filter, tab)}"
              ${tab === data.tab ? raw('aria-current="page"') : ''}
              >${label}</a
            >`,
        )}
      </nav>
      ${data.tab === 'overview' ? overviewTab(data, context) : modelsTab(data)}`,
    {
      section: 'analytics',
      sub: 'Runs, threads and estimated cost from the model call ledger, by UTC day. The cost estimate covers priced agent model steps; it excludes the reply decider and model-backed tools.',
      ...(live === undefined
        ? {}
        : {
            liveNotice: { topics: ['costs'], ...live, text: 'The figures on this page changed.' },
          }),
    },
  );
}
