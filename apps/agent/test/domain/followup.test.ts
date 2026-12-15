import { describe, expect, it } from 'vitest';
import {
  followupEventId,
  followupId,
  followupPrompt,
  followupSchedule,
  followupTime,
  nextOccurrence,
  slackDate,
  slackTime,
} from '../../src/domain/followup.js';
import { followupTool } from '../../src/mastra/tools/followup.js';

const now = new Date('2026-12-07T20:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);

describe('follow-ups', () => {
  it('accepts an ISO time from one minute to seven days ahead', () => {
    const iso = (ms: number) => later(ms).toISOString();
    expect(followupTime(iso(60_000), now)).toEqual(later(60_000));
    expect(followupTime('2026-12-08T09:00+01:00', now)).toEqual(new Date('2026-12-08T08:00Z'));
    expect(followupTime(iso(7 * 24 * 3_600_000), now)).toEqual(later(7 * 24 * 3_600_000));
    expect(followupTime(iso(59_999), now)).toMatch(/one minute/);
    expect(followupTime(iso(-60_000), now)).toMatch(/one minute/);
    expect(followupTime(iso(7 * 24 * 3_600_000 + 1), now)).toMatch(/7 days/);
    for (const bad of [
      'tomorrow at 9',
      '2026-12-08 09:00',
      '2026-12-08T09:00:00',
      '2026-13-40T09:00Z',
    ])
      expect(followupTime(bad, now)).toMatch(/ISO 8601/);
  });

  it('names its run by the follow-up and nothing else', () => {
    const id = '0b8f2f3e-6c1a-4f53-9a43-1c2d3e4f5a6b';
    expect(followupId(followupEventId(id))).toBe(id);
    expect(followupEventId(id, 0)).toBe(`followup:${id}`);
    expect(followupEventId(id, 3)).toBe(`followup:${id}:3`);
    expect(followupId(followupEventId(id, 3))).toBe(id);
    expect(followupId(`followup:${id}:x`)).toBeNull();
    expect(followupId('Ev123')).toBeNull();
    expect(followupId(`ci-fix:${id}`)).toBeNull();
  });

  it('gives Slack times and readers their own zone', () => {
    expect(slackTime(new Date('2026-12-07T20:00:01.234Z'))).toBe('1796673601.234000');
    expect(slackDate(now)).toBe(
      '<!date^1796673600^{date_short_pretty} at {time}|2026-12-07 20:00 UTC>',
    );
    expect(followupPrompt(now, later(3_600_000), 'Check the pipeline.', 'UREQ')).toBe(
      'Scheduled follow-up: the requester <@UREQ> asked on 2026-12-07 20:00 UTC for this at 2026-12-07 21:00 UTC. Do it now and answer in this thread. Mention someone only if the instruction asks for it. When the instruction says to post nothing this time, call `stay_silent` and end without an answer.\n\nCheck the pipeline.',
    );
    expect(followupPrompt(now, later(60_000), 'x', 'B0BOT')).toMatch(
      /^Scheduled follow-up: the requester asked/,
    );
  });

  it('passes the requested schedule and instruction on', async () => {
    const calls: unknown[] = [];
    const tool = followupTool(async (request, instruction) => {
      calls.push([request, instruction]);
      return { scheduled: 'token' };
    });
    expect(
      await tool.execute!({ at: '2026-12-08T09:00:00Z', instruction: ' Check it. ' }, {} as never),
    ).toEqual({ scheduled: 'token' });
    await tool.execute!(
      { cron: '0 9 * * 1-5', timezone: 'Europe/Berlin', instruction: 'x' },
      {} as never,
    );
    expect(calls).toEqual([
      [{ at: '2026-12-08T09:00:00Z' }, 'Check it.'],
      [{ cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' }, 'x'],
    ]);
  });

  it('tells the recurring run its schedule', () => {
    expect(
      followupPrompt(now, later(3_600_000), 'Check.', 'UREQ', {
        cron: '0 * * * *',
        timezone: 'Europe/Berlin',
        expiresAt: later(86_400_000),
      }),
    ).toMatch(
      /asked on 2026-12-07 20:00 UTC for this on the schedule `0 \* \* \* \*` \(Europe\/Berlin\) until 2026-12-08 20:00 UTC; this run was due at 2026-12-07 21:00 UTC\. Do it now/,
    );
  });
});

describe('recurring follow-ups', () => {
  const day = 24 * 3_600_000;
  const recurring = (cron: string, extra: { timezone?: string; until?: string } = {}) =>
    followupSchedule({ cron, timezone: 'Europe/Berlin', ...extra }, now);

  it('takes `at` or `cron`, never both or neither', () => {
    expect(followupSchedule({}, now)).toMatch(/either `at`/);
    expect(followupSchedule({ at: later(day).toISOString(), cron: '0 9 * * *' }, now)).toMatch(
      /either `at`/,
    );
    expect(followupSchedule({ at: later(day).toISOString() }, now)).toEqual({ dueAt: later(day) });
  });

  it('runs in the requested zone for seven days by default', () => {
    expect(recurring('0 9 * * *')).toEqual({
      dueAt: new Date('2026-12-08T08:00:00Z'),
      recurrence: { cron: '0 9 * * *', timezone: 'Europe/Berlin', expiresAt: later(7 * day) },
    });
    expect(nextOccurrence('0 9 * * *', 'Europe/Berlin', new Date('2026-03-28T09:00:00Z'))).toEqual(
      new Date('2026-03-29T07:00:00Z'),
    );
  });

  it('never goes back in the repeated hour when clocks fall back', () => {
    expect(nextOccurrence('30 * * * *', 'Europe/Berlin', new Date('2026-10-25T01:05:00Z'))).toEqual(
      new Date('2026-10-25T02:30:00Z'),
    );
    const autumn = new Date('2026-10-25T01:05:00Z');
    expect(
      followupSchedule({ cron: '30 * * * *', timezone: 'Europe/Berlin' }, autumn),
    ).toMatchObject({ dueAt: new Date('2026-10-25T02:30:00Z') });
  });

  it('ends at `until`, at most 30 days ahead', () => {
    const until = '2026-12-10T12:00:00+01:00';
    expect(recurring('0 9 * * *', { until })).toMatchObject({
      recurrence: { expiresAt: new Date(until) },
    });
    expect(recurring('0 9 * * *', { until: later(30 * day + 1).toISOString() })).toMatch(/30 days/);
    expect(recurring('0 9 * * *', { until: 'Friday' })).toMatch(/ISO 8601/);
    expect(recurring('0 9 * * *', { until: later(60_000).toISOString() })).toMatch(/no run/);
  });

  it('ends after the run cap', () => {
    expect(recurring('0 * * * *')).toMatchObject({
      dueAt: later(3_600_000),
      recurrence: { expiresAt: later(51 * 3_600_000) },
    });
    expect(recurring('*/10 * * * *')).toMatchObject({
      dueAt: later(600_000),
      recurrence: { expiresAt: later(51 * 600_000) },
    });
  });

  it('refuses runs less than 10 minutes apart, a bad pattern or zone', () => {
    expect(recurring('*/5 * * * *')).toMatch(/10 minutes apart/);
    expect(recurring('0,9 9 * * *')).toMatch(/10 minutes apart/);
    expect(recurring('0,10 9 * * *')).toMatchObject({ recurrence: {} });
    expect(recurring('0 9 * * * *')).toMatch(/five fields/);
    expect(recurring('2026-12-08T09:00:00Z')).toMatch(/five fields/);
    expect(recurring('Dec 08 2026 09:00:00 GMT+0000')).toMatch(/five fields/);
    expect(recurring('0 9 ? * MON-FRI')).toMatch(/instead of \?/);
    expect(recurring('0 9 * * MON#2')).toMatchObject({ dueAt: new Date('2026-12-14T08:00:00Z') });
    for (const valid of [' 0 9-17/2 * NOV-DEC MON,FRI ', '0 9 * * MON#2'])
      expect(recurring(valid), valid).toMatchObject({ recurrence: {} });
    expect(recurring('0 9 * * *', { timezone: 'Mars/Base' })).toMatch(/IANA/);
    expect(followupSchedule({ cron: '0 9 * * *' }, now)).toMatch(/timezone/);
    expect(recurring('0 9 30 2 *')).toMatch(/no run/);
  });
});
