import { Cron } from 'croner';

const HOUR_MS = 60 * 60_000;
const CHECKED_RUNS = 50;

export const MAX_SCHEDULES_PER_CHANNEL = 10;
/** A run claimed later than this after it was due is skipped. */
export const SCHEDULE_GRACE_MS = HOUR_MS;

function job(cron: string, timezone: string): Cron {
  return new Cron(cron, { timezone, mode: '5-part' });
}

function runAfter(job: Cron, time: Date): Date | null {
  const next = job.nextRun(time);
  return next && next <= time ? job.nextRun(new Date(time.getTime() + HOUR_MS)) : next;
}

export function nextRun(cron: string, timezone: string, after: Date): Date | null {
  return runAfter(job(cron, timezone), after);
}

function validZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return timezone.length > 0;
  } catch {
    return false;
  }
}

/** The schedule's first run, or why it can't be saved. */
export function scheduleCheck(cron: string, timezone: string, now: Date): Date | string {
  if (!validZone(timezone)) return 'Give the time zone as an IANA name, e.g. Europe/Berlin.';
  const fields = 'Give the schedule as five cron fields: minute hour day month weekday.';
  if (cron.includes('?')) return 'Use * instead of ? in the schedule.';
  let schedule: Cron;
  let first: Date | null;
  try {
    schedule = job(cron, timezone);
    if (schedule.getOnce()) return fields;
    first = runAfter(schedule, now);
  } catch {
    return fields;
  }
  if (!first) return 'The schedule never runs.';
  let previous = first;
  for (let i = 1; i < CHECKED_RUNS; i++) {
    const next = runAfter(schedule, previous);
    if (!next) break;
    if (next.getTime() - previous.getTime() < HOUR_MS)
      return 'Runs must be at least one hour apart.';
    previous = next;
  }
  return first;
}
