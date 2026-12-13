import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  budgetMonth,
  budgetReached,
  BudgetInputError,
  centsText,
  parseBudgetUsd,
  spentMicros,
} from '../src/budgets.js';
import type { CostStepRow } from '../src/costs.js';
import type { SettingsDatabase } from '../src/database.js';
import { AdminStore } from '../src/store.js';

const TEAM = 'T0123456789';
const OTHER_TEAM = 'T0987654321';
const ALERTS = 'C0123456789';
const TESTING = 'C0TESTING01';
const NOW = Date.UTC(2026, 11, 31, 23, 59, 0);
const THIS_MONTH = Date.UTC(2026, 11, 2, 9, 0, 0);
const LAST_MONTH = Date.UTC(2026, 10, 30, 23, 0, 0);

describe('budget amounts', () => {
  it('parses USD to integer cents without floating point', () => {
    expect(parseBudgetUsd('50')).toBe(5000);
    expect(parseBudgetUsd(' 50.5 ')).toBe(5050);
    expect(parseBudgetUsd('$0.29')).toBe(29);
    expect(parseBudgetUsd('1.15')).toBe(115);
    expect(parseBudgetUsd('0')).toBe(0);
    expect(parseBudgetUsd('1000000')).toBe(100_000_000);
  });

  it('clears on blank or null and refuses anything else', () => {
    expect(parseBudgetUsd('')).toBeNull();
    expect(parseBudgetUsd('  ')).toBeNull();
    expect(parseBudgetUsd(null)).toBeNull();
    for (const bad of ['-1', '1.234', '1,000', 'ten', '1e3', '1000000.01', '.5', '$', ' $ ']) {
      expect(() => parseBudgetUsd(bad), bad).toThrow(BudgetInputError);
    }
    // A missing field never clears a budget by accident.
    expect(() => parseBudgetUsd(undefined)).toThrow(BudgetInputError);
    expect(() => parseBudgetUsd(50)).toThrow(BudgetInputError);
  });

  it('prints cents as USD', () => {
    expect(centsText(5)).toBe('0.05');
    expect(centsText(115)).toBe('1.15');
    expect(centsText(100_000_000)).toBe('1000000.00');
  });

  it('compares spend at exact cent boundaries', () => {
    // 0.1 + 0.19 is 0.29000000000000004 and 1.15 * 100 is 114.99999999999999 in floats.
    expect(budgetReached(29, spentMicros(0.1 + 0.19))).toBe(true);
    expect(budgetReached(115, spentMicros(1.15))).toBe(true);
    expect(budgetReached(115, spentMicros(1.149999))).toBe(false);
    expect(budgetReached(0, spentMicros(0))).toBe(true);
    expect(() => spentMicros(Number.MAX_VALUE)).toThrow();
  });

  it('uses the UTC calendar month', () => {
    expect(budgetMonth(NOW)).toEqual({
      month: '2026-12',
      from: '2026-12-01',
      until: '2027-01-01',
      resetsAt: '2027-01-01T00:00:00Z',
    });
    expect(budgetMonth(Date.UTC(2027, 1, 28, 12)).until).toBe('2027-03-01');
  });
});

describe('budget store', () => {
  let store: AdminStore;
  let seq = 0;
  const step = (overrides: Partial<CostStepRow> = {}): CostStepRow => {
    seq += 1;
    return {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      instance: 'test',
      completedAt: THIS_MONTH,
      teamId: TEAM,
      channelId: ALERTS,
      requesterUserId: 'U0123456789',
      runId: `run-${seq}`,
      mode: 'answer',
      route: 'anthropic',
      model: 'claude-5.5-sonnet',
      connection: 'anthropic',
      estimateUsd: 0.1,
      ...overrides,
    };
  };

  beforeEach(async () => {
    store = await AdminStore.open({ path: ':memory:' }, Buffer.alloc(32, 1));
    for (const teamId of [TEAM, OTHER_TEAM]) {
      await store.saveInstallation('fixture', {
        teamId,
        teamName: 'Example',
        botUserId: 'U0BOT000001',
        botId: 'B0BOT000002',
        botToken: 'xoxb-budget-fixture',
        scopes: '',
      });
    }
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
  });
  afterEach(async () => await store.close());

  it('has no limits and scans nothing without budgets', async () => {
    await store.recordCostRows({ requests: [], steps: [step()] });
    expect(await store.budgetStatus(TEAM, ALERTS, NOW)).toEqual({
      month: '2026-12',
      resetsAt: '2027-01-01T00:00:00Z',
      workspace: null,
      channel: null,
      exhausted: null,
    });
    expect(await store.budgetRows(NOW)).toEqual([]);
  });

  it('counts priced non-Studio steps of this month; the workspace sums all its channels', async () => {
    await store.recordCostRows({
      requests: [],
      steps: [
        step({ estimateUsd: 0.1 }),
        step({ estimateUsd: 0.19 }),
        step({ estimateUsd: null }),
        step({ channelId: TESTING, estimateUsd: 1 }),
        step({ mode: 'studio', estimateUsd: 5 }),
        step({ completedAt: LAST_MONTH, estimateUsd: 7 }),
        step({ teamId: OTHER_TEAM, estimateUsd: 9 }),
      ],
    });
    await store.setBudget('alice', TEAM, null, 200);
    await store.setBudget('alice', TEAM, ALERTS, 29);
    expect(await store.budgetStatus(TEAM, ALERTS, NOW)).toEqual({
      month: '2026-12',
      resetsAt: '2027-01-01T00:00:00Z',
      workspace: { limitCents: 200, spentMicros: 1_290_000, steps: 4, pricedSteps: 3 },
      channel: { limitCents: 29, spentMicros: 290_000, steps: 3, pricedSteps: 2 },
      exhausted: 'channel',
    });
    // The test channel has no budget of its own; the workspace still has room.
    expect((await store.budgetStatus(TEAM, TESTING, NOW)).exhausted).toBeNull();
    await store.setBudget('alice', TEAM, null, 129);
    expect((await store.budgetStatus(TEAM, TESTING, NOW)).exhausted).toBe('workspace');
    // The channel is reported first when both are used up.
    expect((await store.budgetStatus(TEAM, ALERTS, NOW)).exhausted).toBe('channel');
    // A new month starts at zero.
    const next = await store.budgetStatus(TEAM, ALERTS, Date.UTC(2027, 0, 1));
    expect([next.workspace?.spentMicros, next.channel?.spentMicros, next.exhausted]).toEqual([
      0,
      0,
      null,
    ]);
  });

  it('lists every budget with its spend for Analytics', async () => {
    await store.recordCostRows({
      requests: [],
      steps: [step({ estimateUsd: 0.1 }), step({ channelId: TESTING, estimateUsd: 0.2 })],
    });
    await store.setBudget('alice', TEAM, null, 100);
    await store.setBudget('alice', TEAM, TESTING, 0);
    expect(await store.budgetRows(NOW)).toEqual([
      {
        teamId: TEAM,
        channelId: null,
        limitCents: 100,
        spentMicros: 300_000,
        steps: 2,
        pricedSteps: 2,
        exhausted: false,
      },
      {
        teamId: TEAM,
        channelId: TESTING,
        limitCents: 0,
        spentMicros: 200_000,
        steps: 1,
        pricedSteps: 1,
        exhausted: true,
      },
    ]);
  });

  it('audits a change without a new configuration version', async () => {
    const before = (await store.currentDocument())?.version;
    await store.setBudget('alice', TEAM, ALERTS, 5000);
    await store.setBudget('alice', TEAM, ALERTS, 5000);
    await store.setBudget('alice', TEAM, ALERTS, null);
    await store.setBudget('alice', TEAM, null, 0);
    const audit = (await store.listAudit(10)).filter((entry) => entry.action.endsWith('.budget'));
    expect(
      audit
        .map((entry) => [entry.action, entry.target, entry.detail, entry.configVersion])
        .reverse(),
    ).toEqual([
      ['channel.budget', `${TEAM}/${ALERTS}`, { previousCents: null, monthlyCents: 5000 }, null],
      ['channel.budget', `${TEAM}/${ALERTS}`, { previousCents: 5000, monthlyCents: null }, null],
      ['workspace.budget', TEAM, { previousCents: null, monthlyCents: 0 }, null],
    ]);
    expect((await store.currentDocument())?.version).toBe(before);
    expect(await store.budget(TEAM, ALERTS)).toBeNull();
    expect(await store.budget(TEAM, null)).toBe(0);
  });

  it('refuses unknown scopes and amounts out of range', async () => {
    await expect(store.setBudget('alice', 'T0UNKNOWN01', null, 1)).rejects.toThrow(
      'unknown workspace',
    );
    await expect(store.setBudget('alice', TEAM, 'C0UNKNOWN01', 1)).rejects.toThrow(
      'unknown channel',
    );
    for (const bad of [-1, 1.5, 100_000_001]) {
      await expect(store.setBudget('alice', TEAM, null, bad)).rejects.toThrow('whole number');
    }
  });

  it('deletes budgets with their channel and workspace and tells Analytics', async () => {
    await store.setBudget('alice', TEAM, null, 100);
    await store.setBudget('alice', TEAM, ALERTS, 50);
    await store.setBudget('alice', TEAM, TESTING, 0);
    const topics: string[][] = [];
    store.onCommitted = (changed) => topics.push(changed);
    await store.deleteChannel('alice', TEAM, ALERTS);
    expect(topics.flat()).toContain('costs');
    expect(await store.budget(TEAM, ALERTS)).toBeNull();
    expect(await store.budget(TEAM, null)).toBe(100);
    // An older image deletes only the channel row; the database drops its budget.
    const database = (store as unknown as { database: SettingsDatabase }).database;
    await database.query(
      'DELETE FROM channels WHERE team_id = ? AND channel_id = ?',
      TEAM,
      TESTING,
    );
    expect(await store.budget(TEAM, TESTING)).toBeNull();
    topics.length = 0;
    await store.deleteInstallation('alice', TEAM);
    expect(topics.flat()).toContain('costs');
    expect(await store.budget(TEAM, null)).toBeNull();
  });
});
