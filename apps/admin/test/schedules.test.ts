import { describe, expect, it } from 'vitest';
import { nextRun, scheduleCheck } from '../src/schedules.js';

const now = new Date('2026-12-12T10:00:00Z');

describe('schedule checks', () => {
  it('returns the first run in the schedule zone', () => {
    expect(scheduleCheck('0 9 * * 1-5', 'Europe/Berlin', now)).toEqual(
      new Date('2026-12-14T08:00:00Z'),
    );
    expect(scheduleCheck('0 9 1 1 *', 'UTC', now)).toEqual(new Date('2027-01-01T09:00:00Z'));
  });

  it('refuses runs less than an hour apart, also far ahead', () => {
    expect(scheduleCheck('*/30 * * * *', 'UTC', now)).toBe('Runs must be at least one hour apart.');
    expect(scheduleCheck('0,30 9 15 1 *', 'UTC', now)).toBe(
      'Runs must be at least one hour apart.',
    );
  });

  it('refuses a malformed schedule or time zone', () => {
    expect(scheduleCheck('0 9 * * ?', 'UTC', now)).toBe('Use * instead of ? in the schedule.');
    expect(scheduleCheck('0 9 * *', 'UTC', now)).toMatch(/five cron fields/);
    expect(scheduleCheck('2027-01-01T09:00:00', 'UTC', now)).toMatch(/five cron fields/);
    expect(scheduleCheck('0 9 * * *', 'Mars/Olympus', now)).toMatch(/IANA/);
    expect(scheduleCheck('0 9 * * *', '', now)).toMatch(/IANA/);
    expect(scheduleCheck('0 9 31 2 *', 'UTC', now)).toBe('The schedule never runs.');
  });

  it('never returns a time at or before the given one across a DST fall-back', () => {
    const after = new Date('2026-10-25T01:05:00Z');
    const next = nextRun('30 * * * *', 'Europe/Berlin', after)!;
    expect(next.getTime()).toBeGreaterThan(after.getTime());
  });
});
