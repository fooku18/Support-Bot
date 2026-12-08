import { describe, expect, it } from 'vitest';
import {
  followupEventId,
  followupId,
  followupPrompt,
  followupTime,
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
    expect(followupId('Ev123')).toBeNull();
    expect(followupId(`ci-fix:${id}`)).toBeNull();
  });

  it('gives Slack times and readers their own zone', () => {
    expect(slackTime(new Date('2026-12-07T20:00:01.234Z'))).toBe('1796673601.234000');
    expect(slackDate(now)).toBe(
      '<!date^1796673600^{date_short_pretty} at {time}|2026-12-07 20:00 UTC>',
    );
    expect(followupPrompt(now, later(3_600_000), 'Check the pipeline.', 'UREQ')).toBe(
      'Scheduled follow-up: the requester <@UREQ> asked on 2026-12-07 20:00 UTC for this at 2026-12-07 21:00 UTC. Do it now and answer in this thread. Mention someone only if the instruction asks for it.\n\nCheck the pipeline.',
    );
    expect(followupPrompt(now, later(60_000), 'x', 'B0BOT')).toMatch(
      /^Scheduled follow-up: the requester asked/,
    );
  });

  it('passes the requested time and instruction to the schedule', async () => {
    const calls: unknown[] = [];
    const tool = followupTool(async (at, instruction) => {
      calls.push([at, instruction]);
      return { scheduled: 'token' };
    });
    expect(
      await tool.execute!({ at: '2026-12-08T09:00:00Z', instruction: ' Check it. ' }, {} as never),
    ).toEqual({ scheduled: 'token' });
    expect(calls).toEqual([['2026-12-08T09:00:00Z', 'Check it.']]);
  });
});
