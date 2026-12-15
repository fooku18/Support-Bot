import { Cron } from 'croner';

const FOLLOWUP_MIN_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
const FOLLOWUP_MAX_MS = 7 * DAY_MS;
const HOUR_MS = 60 * 60_000;
const RECURRING_INTERVAL_MIN_MS = 10 * 60_000;
const RECURRING_LIFETIME_MAX_MS = 30 * DAY_MS;
export const RECURRING_RUNS_MAX = 50;
export const FOLLOWUP_PENDING_MAX = 3;
export const FOLLOWUP_INSTRUCTION_MAX = 1_000;
/** A follow-up not admitted this long after it was due is skipped. */
export const FOLLOWUP_GRACE_MS = 60 * 60_000;
export const FOLLOWUP_SILENT = 'silent';

const FOLLOWUP_EVENT = /^followup:([0-9a-f-]{36})(?::\d+)?$/;

export function followupEventId(id: string, occurrence = 0): string {
  return occurrence ? `followup:${id}:${occurrence}` : `followup:${id}`;
}

export function followupId(eventId: string): string | null {
  return FOLLOWUP_EVENT.exec(eventId)?.[1] ?? null;
}

/** A Slack message time (`seconds.micros`) for an instant. */
export function slackTime(at: Date): string {
  const ms = at.getTime();
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, '0')}`;
}

function utc(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Slack renders the token in each reader's own time zone. */
export function slackDate(at: Date): string {
  return `<!date^${Math.floor(at.getTime() / 1000)}^{date_short_pretty} at {time}|${utc(at)}>`;
}

export interface Recurrence {
  cron: string;
  timezone: string;
  expiresAt: Date;
}

export function followupPrompt(
  createdAt: Date,
  dueAt: Date,
  instruction: string,
  requester: string,
  recurrence?: Recurrence,
): string {
  const who = /^[UW][A-Z0-9]+$/.test(requester) ? ` <@${requester}>` : '';
  const when = recurrence
    ? `on the schedule \`${recurrence.cron}\` (${recurrence.timezone}) until ${utc(recurrence.expiresAt)}; this run was due at ${utc(dueAt)}`
    : `at ${utc(dueAt)}`;
  return `Scheduled follow-up: the requester${who} asked on ${utc(createdAt)} for this ${when}. Do it now and answer in this thread. Mention someone only if the instruction asks for it. When the instruction says to post nothing this time, call \`stay_silent\` and end without an answer.\n\n${instruction}`;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isoTime(at: string): Date | undefined {
  const time = new Date(at);
  return ISO_TIME.test(at) && !Number.isNaN(time.getTime()) ? time : undefined;
}

/** The requested time, or why it can't be scheduled. */
export function followupTime(at: string, now: Date): Date | string {
  const time = isoTime(at);
  if (!time) return 'Give `at` as an ISO 8601 time with a zone, e.g. 2026-12-08T09:00:00Z.';
  const ahead = time.getTime() - now.getTime();
  if (ahead < FOLLOWUP_MIN_MS) return 'The time must be at least one minute from now.';
  if (ahead > FOLLOWUP_MAX_MS) return 'The time must be at most 7 days from now.';
  return time;
}

function runAfter(job: Cron, time: Date): Date | null {
  const next = job.nextRun(time);
  return next && next <= time ? job.nextRun(new Date(time.getTime() + HOUR_MS)) : next;
}

export function nextOccurrence(cron: string, timezone: string, after: Date): Date | null {
  return runAfter(new Cron(cron, { timezone, mode: '5-part' }), after);
}

export interface FollowupRequest {
  at?: string | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
  until?: string | undefined;
}

export function followupSchedule(
  request: FollowupRequest,
  now: Date,
): { dueAt: Date; recurrence?: Recurrence } | string {
  const { at, cron, timezone, until } = request;
  if ((at === undefined) === (cron === undefined))
    return 'Give either `at` for one follow-up or `cron` for a recurring one.';
  if (at !== undefined) {
    const dueAt = followupTime(at, now);
    return typeof dueAt === 'string' ? dueAt : { dueAt };
  }
  if (!timezone) return 'Give the `timezone` the schedule means, e.g. Europe/Berlin.';
  let expiresAt = new Date(now.getTime() + FOLLOWUP_MAX_MS);
  if (until !== undefined) {
    const end = isoTime(until);
    if (!end) return 'Give `until` as an ISO 8601 time with a zone, e.g. 2026-12-20T18:00:00Z.';
    if (end.getTime() - now.getTime() > RECURRING_LIFETIME_MAX_MS)
      return '`until` must be at most 30 days from now.';
    expiresAt = end;
  }
  const fields =
    'Give `cron` as five fields (minute hour day month weekday) and `timezone` as an IANA zone.';
  if (cron!.includes('?')) return 'Use * instead of ? in `cron`.';
  let job, dueAt;
  try {
    job = new Cron(cron!, { timezone, mode: '5-part' });
    if (job.getOnce()) return fields;
    dueAt = runAfter(job, now);
  } catch {
    return fields;
  }
  if (!dueAt || dueAt >= expiresAt) return 'The schedule has no run before it ends.';
  let runs = 1;
  for (let prev = dueAt, next = runAfter(job, dueAt); next && next < expiresAt;) {
    if (++runs > RECURRING_RUNS_MAX) {
      expiresAt = next;
      break;
    }
    if (next.getTime() - prev.getTime() < RECURRING_INTERVAL_MIN_MS)
      return 'Runs must be at least 10 minutes apart.';
    prev = next;
    next = runAfter(job, next);
  }
  return { dueAt, recurrence: { cron: cron!, timezone, expiresAt } };
}
