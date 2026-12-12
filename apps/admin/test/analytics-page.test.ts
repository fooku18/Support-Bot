import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAnalytics,
  loadAnalytics,
  type AnalyticsFilter,
  type AnalyticsRows,
  type AnalyticsTab,
  type AnalyticsView,
} from '../src/analytics.js';
import { AdminStore, type FeedbackReport } from '../src/store.js';
import { analyticsPage } from '../src/views/analytics.js';
import {
  ALERTS,
  analyticsFilter,
  seedAnalytics,
  TEAM,
  TESTING,
  UNSAVED,
} from './helpers/analytics-fixture.js';

const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
const CHANNELS = [
  { teamId: TEAM, channelId: ALERTS, name: 'alerts', isTest: false },
  { teamId: TEAM, channelId: TESTING, name: 'bot-tests', isTest: true },
];
const INLINE_SCRIPT = /<script(?! src="\/assets\/(?:admin|live)\.js")/;

function render(
  view: AnalyticsView,
  tab: AnalyticsTab,
  channels = CHANNELS,
  reports: FeedbackReport[] = [],
  visitor = false,
): string {
  return analyticsPage(
    { adminName: 'alice', csrf: 'token', visitor },
    {
      view,
      tab,
      channels,
      feedback: [],
      reports,
      ledger: {
        requestRows: 12,
        lastReceivedAt: NOW,
        firstDay: '2026-10-31',
        instances: ['fixture'],
        retentionDays: 400,
      },
      now: NOW,
    },
  ).replace(/\s+/g, ' ');
}

function emptyRows(): AnalyticsRows {
  return {
    runs: [],
    runSteps: [],
    models: [],
    channels: [],
    requesters: 0,
    steps: [],
    callTimes: [],
  };
}

describe('analytics page', () => {
  let store: AdminStore;
  beforeEach(async () => {
    store = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 1));
  });
  afterEach(async () => await store.close());

  const seeded = async (overrides: Partial<AnalyticsFilter> = {}): Promise<AnalyticsView> => {
    await seedAnalytics(store);
    return await loadAnalytics(store, analyticsFilter(overrides));
  };

  it('renders both tabs for an empty ledger without an inline script', async () => {
    const view = await loadAnalytics(store, analyticsFilter());
    const overview = render(view, 'overview', []);
    expect(overview).toContain('<h1>Analytics</h1>');
    expect(overview).toContain('No model calls in this range.');
    expect(overview).toContain('No votes yet.');
    expect(overview).toContain('No model steps');
    expect(overview).not.toMatch(INLINE_SCRIPT);
    const models = render(view, 'models', []);
    expect(models).toContain('No model calls in this range.');
    expect(models).toContain('No priced thread in this range.');
    expect(models).toContain('Median of 0 fully priced runs');
    expect(models).not.toContain('class="legend"');
    expect(models).not.toMatch(INLINE_SCRIPT);
  });

  it('shows the overview figures with coverage wherever a step is unpriced', async () => {
    const body = render(await seeded(), 'overview');
    for (const tile of [
      'Runs</div> <div class="stat-v">6</div>',
      'Threads</div> <div class="stat-v">4</div>',
      'Requesters</div> <div class="stat-v">3</div>',
      'Model calls</div> <div class="stat-v">9</div>',
      'Estimated cost</div> <div class="stat-v">$2.63</div>',
      'Output tokens</div> <div class="stat-v">75</div>',
    ]) {
      expect(body).toContain(tile);
    }
    expect(body).toContain('2026-11-01 to 2026-11-03 (UTC)');
    expect(body).toContain('1.3 runs per thread');
    expect(body).toContain('People and bots');
    expect(body).toContain('22.2% not completed, retries included');
    expect(body).toContain('<div class="stat-s">6 of 7 steps priced</div>');
    expect(body).toContain('<title>2026-11-01: 3 runs</title>');
    expect(body).toContain('<title>2026-11-02: 1 run</title>');
    expect(body).toContain('<rect class="s1"');
    expect(body).not.toContain('class="legend"');

    expect(body).toContain(
      `<a href="/analytics?from=2026-11-01&amp;to=2026-11-03&amp;channel=${TEAM}%2F${ALERTS}" >#alerts</a >`,
    );
    expect(body).toContain('$2.13<span class="sub">5 of 6 steps priced</span>');
    expect(body).toContain('$0.938');
    expect(body).toContain(`>${UNSAVED}</a`);
    expect(body).toContain('No channel');
    expect(body).not.toContain('#bot-tests</a');
    expect(body).not.toContain('<span class="badge">Test</span>');
    expect(body).toContain('Latest votes of all channels and dates');
    expect(body).not.toContain('nput tokens');
  });

  it('lists the month budgets with exact percentages, coverage and a capped figure', async () => {
    const view = await loadAnalytics(store, analyticsFilter());
    const row = (channelId: string | null, limitCents: number, spentMicros: number, steps = 2) => ({
      teamId: TEAM,
      channelId,
      label: channelId === null ? 'Fixture (workspace)' : `#${channelId}`,
      limitCents,
      spentMicros,
      steps,
      pricedSteps: 2,
      exhausted: spentMicros >= limitCents * 10_000,
    });
    const page = analyticsPage(
      { adminName: 'alice', csrf: 'token' },
      {
        view,
        tab: 'overview',
        channels: CHANNELS,
        feedback: [],
        reports: [],
        ledger: {
          requestRows: 0,
          lastReceivedAt: null,
          firstDay: null,
          instances: [],
          retentionDays: 400,
        },
        budgets: [
          row(null, 100, 290_000),
          row(ALERTS, 29, 290_000),
          row(TESTING, 0, 0, 5),
          row(UNSAVED, 1, 1_000_000),
        ],
        now: NOW,
      },
    ).replace(/\s+/g, ' ');
    expect(page).toContain("This month's budgets");
    expect(page).toContain('2026-11 (UTC)');
    const panel = page.slice(page.indexOf('id="budgets"'));
    const rows = panel.slice(0, panel.indexOf('</tbody>')).split('<tr>').slice(-4);
    // 290000 / 1000000 * 100 is 28.999999999999996 in floats; the page shows 29%.
    expect(rows[0]).toContain('>29%<');
    expect(rows[0]).toContain('Open');
    expect(rows[1]).toContain('>100%<');
    expect(rows[1]).toContain('Used up');
    expect(rows[2]).toContain('2 of 5 steps priced');
    expect(rows[2]).toContain('>100%<');
    expect(rows[2]).toContain('Used up');
    expect(rows[3]).toContain('>999%<');
    expect(rows[3]).toContain('width:100%');
    expect(render(view, 'overview')).not.toContain("This month's budgets");
  });

  it('badges a test channel and keeps the filters in every link and form control', async () => {
    const body = render(
      await seeded({ includeTests: true, channel: { teamId: TEAM, channelId: TESTING } }),
      'models',
    );
    const query = `channel=${TEAM}%2F${TESTING}&amp;tests=1`;
    expect(body).toContain(
      `<option value="${TEAM}/${TESTING}" selected> #bot-tests (test) </option>`,
    );
    expect(body).toContain('name="tests" value="1" checked');
    expect(body).toContain('<input type="hidden" name="tab" value="models" />');
    expect(body).toContain('<input type="date" name="from" value="2026-11-01"');
    expect(body).toContain(
      `href="/analytics?from=2026-11-03&amp;to=2026-11-03&amp;${query}&amp;tab=models"`,
    );
    expect(body).toContain(`href="/analytics?from=2026-11-01&amp;to=2026-11-03&amp;${query}"`);
    expect(body).toContain('<div class="stat-v">$2.00</div>');
    expect(body).toContain('href="/costs.csv?from=2026-11-01&amp;to=2026-11-03&amp;group=day"');
    expect(body).toContain('href="/costs.csv?from=2026-11-01&amp;to=2026-11-03&amp;group=model"');
    expect(body).toContain('12 request rows since 2026-10-31 · instance fixture · kept 400 days.');

    const overview = render(
      await loadAnalytics(store, analyticsFilter({ includeTests: true })),
      'overview',
    );
    expect(overview).toContain('#bot-tests</a > <span class="badge">Test</span>');
  });

  it('lists a chosen channel that is not saved in the channel select', async () => {
    const body = render(
      await seeded({ channel: { teamId: TEAM, channelId: UNSAVED } }),
      'overview',
    );
    expect(body).toContain(`<option value="${TEAM}/${UNSAVED}" selected> ${UNSAVED} </option>`);
  });

  it('shows cost per run over fully priced runs and says how many were left out', async () => {
    const body = render(await seeded(), 'models');
    expect(body).toContain('<div class="stat-v">$0.875</div>');
    expect(body).toContain(
      'Median of 3 fully priced runs · highest $1.00 · 3 runs with an unpriced step or no step left out',
    );
    expect(body).not.toContain('90% under');
    expect(body).toContain('14.3% of 7 steps');
    expect(body).toContain('6 of 7 steps priced; unpriced steps add nothing to the bars.');

    expect(body).toContain('anthropic/model-one');
    expect(body).toContain('$0.75<span class="sub">2 of 3 steps priced</span>');
    expect(body).toContain('$0.469');
    expect(body).toContain('400 ms');
    expect(body).toContain('400 ms<span class="sub" >3 calls</span');
    expect(body).toContain('33.3%');

    expect(body).toContain('<title>2026-11-02: model-one $0.125, model-two $0.25</title>');
    expect(body).toContain('<title>2026-11-03: model-two $0.50</title>');
    expect(body).toContain('<span><i class="sw s1"></i>model-one</span>');
    expect(body).toContain('<span><i class="sw s2"></i>model-two</span>');
    expect(body).not.toContain('class="sw s-other"');

    expect(body).toContain(`href="https://slack.com/archives/${ALERTS}/p1000000100"`);
    expect(body).toContain('2026-11-01 23:58:00 UTC');
    expect(body).toContain('$1.13<span class="sub">4 of 5 steps priced</span>');
    expect(body).not.toMatch(INLINE_SCRIPT);
  });

  it('shows a 90th percentile from 20 samples, an Other series and escaped names', () => {
    const model = { route: 'anthropic', model: 'model-<b>', connection: 'anthropic' };
    const key = { teamId: TEAM, channelId: ALERTS };
    const runs = Array.from({ length: 20 }, (_, index) => `run-${index}`);
    const view = buildAnalytics(
      {
        ...emptyRows(),
        runs: runs.map((runId) => ({
          ...key,
          runId,
          firstDay: '2026-11-01',
          firstAt: NOW,
          calls: 1,
          rootTs: '1000.000100',
        })),
        runSteps: runs.map((runId, index) => ({ runId, steps: 1, pricedSteps: 1, usd: index + 1 })),
        models: [{ ...model, calls: 20, notCompleted: 0, runs: 20, outputTokens: 200 }],
        channels: [{ ...key, activeDays: 1, lastDay: '2026-11-01', requesters: 1 }],
        requesters: 1,
        steps: ['model-<b>', 'model-b', 'model-c', 'model-d'].map((name, index) => ({
          ...key,
          ...model,
          model: name,
          day: '2026-11-01',
          steps: 5,
          pricedSteps: 5,
          usd: 100 - index,
        })),
        callTimes: runs.map((_, index) => ({ ...model, durationMs: (index + 1) * 1000 })),
      },
      analyticsFilter(),
      [{ ...key, name: '<i>alerts</i>', isTest: false }],
    );
    const models = render(view, 'models');
    expect(models).toContain('90% under $18.10');
    expect(models).toContain('10.5 s<span class="sub" >90% under 18.1 s</span');
    expect(models).not.toContain('>20 calls</span');
    expect(models).toContain('anthropic/model-b');
    expect(models).toContain('<span><i class="sw s-other"></i>Other</span>');
    expect(models).toContain('<rect class="s-other"');
    expect(models).toContain('anthropic/model-&lt;b&gt;');
    expect(models).not.toContain('model-<b>');
    expect(models).toContain('#&lt;i&gt;alerts&lt;/i&gt;');
    expect(render(view, 'overview')).not.toContain('<i>alerts</i>');
  });

  it('lists a model that has priced steps but no call in the range, and rounds call times', () => {
    const model = { route: 'anthropic', model: 'model-one', connection: 'anthropic' };
    const key = { teamId: TEAM, channelId: ALERTS };
    const view = buildAnalytics(
      {
        ...emptyRows(),
        models: [{ ...model, calls: 1, notCompleted: 0, runs: 1, outputTokens: 5 }],
        steps: [
          {
            ...key,
            ...model,
            model: 'model-two',
            day: '2026-11-01',
            steps: 2,
            pricedSteps: 2,
            usd: 3,
          },
        ],
        callTimes: [{ ...model, durationMs: 119_600 }],
      },
      analyticsFilter(),
      CHANNELS,
    );
    expect(view.models.map((row) => [row.model, row.calls, row.cost.usd])).toEqual([
      ['model-one', 1, null],
      ['model-two', 0, 3],
    ]);
    const models = render(view, 'models');
    expect(models).toContain('2 min 0 s<span class="sub" >1 call</span');
    expect(models).not.toContain('1 min 60 s');
  });

  it('lists written feedback with channel, thread link and literal text, and delete for admins only', async () => {
    const view = await loadAnalytics(store, analyticsFilter());
    expect(render(view, 'overview', [])).toContain('No written feedback yet.');
    const reports: FeedbackReport[] = [
      {
        id: '11111111-2222-4333-8444-555555555555',
        teamId: TEAM,
        channelId: TESTING,
        channelName: 'bot-tests',
        isTest: true,
        threadTs: '1767225600.000100',
        userId: 'U0FEEDBACK',
        text: 'first line\n<b>second</b>',
        createdAt: NOW,
      },
      {
        id: '66666666-7777-4888-9999-000000000000',
        teamId: TEAM,
        channelId: 'C0GONE',
        channelName: null,
        isTest: false,
        threadTs: null,
        userId: 'U0OTHER',
        text: 'top level',
        createdAt: NOW - 1000,
      },
    ];
    const admin = render(view, 'overview', [], reports);
    expect(admin).toContain('Written feedback');
    expect(admin).toContain('#bot-tests');
    expect(admin).toContain(`href="https://slack.com/archives/${TESTING}/p1767225600000100"`);
    // render() collapses whitespace; the line break itself is checked on the raw page below.
    expect(admin).toContain('<span class="wrap">first line &lt;b&gt;second&lt;/b&gt;</span>');
    expect(admin).not.toContain('<b>second</b>');
    expect(admin).toContain('C0GONE');
    expect(admin.match(/Open thread/g)).toHaveLength(1);
    expect(admin).toContain('action="/feedback/11111111-2222-4333-8444-555555555555/delete"');
    const visitor = render(view, 'overview', [], reports, true);
    expect(visitor).toContain('#bot-tests');
    expect(visitor).not.toContain('/feedback/11111111-2222-4333-8444-555555555555/delete');
    expect(visitor).not.toMatch(INLINE_SCRIPT);
    const page = analyticsPage(
      { adminName: 'alice', csrf: 'token' },
      {
        view,
        tab: 'overview',
        channels: [],
        feedback: [],
        reports,
        ledger: {
          requestRows: 0,
          lastReceivedAt: null,
          firstDay: null,
          instances: [],
          retentionDays: 400,
        },
        now: NOW,
      },
    );
    expect(page).toContain('<span class="wrap">first line\n&lt;b&gt;second&lt;/b&gt;</span>');
  });
});
