const FOLLOWUP_MIN_MS = 60_000;
const FOLLOWUP_MAX_MS = 7 * 24 * 60 * 60_000;
export const FOLLOWUP_PENDING_MAX = 3;
export const FOLLOWUP_INSTRUCTION_MAX = 1_000;
/** A follow-up not admitted this long after it was due is skipped. */
export const FOLLOWUP_GRACE_MS = 60 * 60_000;

const FOLLOWUP_EVENT = /^followup:([0-9a-f-]{36})$/;

export function followupEventId(id: string): string {
  return `followup:${id}`;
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

export function followupPrompt(
  createdAt: Date,
  dueAt: Date,
  instruction: string,
  requester: string,
): string {
  const who = /^[UW][A-Z0-9]+$/.test(requester) ? ` <@${requester}>` : '';
  return `Scheduled follow-up: the requester${who} asked on ${utc(createdAt)} for this at ${utc(dueAt)}. Do it now and answer in this thread. Mention someone only if the instruction asks for it.\n\n${instruction}`;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The requested time, or why it can't be scheduled. */
export function followupTime(at: string, now: Date): Date | string {
  const time = new Date(at);
  if (!ISO_TIME.test(at) || Number.isNaN(time.getTime()))
    return 'Give `at` as an ISO 8601 time with a zone, e.g. 2026-12-08T09:00:00Z.';
  const ahead = time.getTime() - now.getTime();
  if (ahead < FOLLOWUP_MIN_MS) return 'The time must be at least one minute from now.';
  if (ahead > FOLLOWUP_MAX_MS) return 'The time must be at most 7 days from now.';
  return time;
}
