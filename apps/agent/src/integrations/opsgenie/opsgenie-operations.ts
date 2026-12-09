import {
  OPSGENIE_ALERT_ID,
  OPSGENIE_ALIAS,
  OPSGENIE_LOG_LIMIT,
  OPSGENIE_TINY_ID,
  type OpsgenieIdentifierType,
} from './opsgenie-api.js';

export const OPSGENIE_ADAPTER = 'opsgenie-rest-v1';
export const OPSGENIE_CONTRACT_VERSION = 'opsgenie-read-v1';
export type OpsgenieOperation = 'routing' | 'alertStatus';
export const MAX_OPSGENIE_TARGET_CHARS = 200;
export const MAX_OPSGENIE_ALERT_CHARS = 1_000;
export const OPSGENIE_ON_CALL_DAYS = 90;
const PAST_TOLERANCE_MS = 60_000;

export type ValidatedOpsgenieArgs =
  { kind: 'routing'; target: string; at?: string } | { kind: 'alertStatus'; alert: string };

type OpsgenieAlertRef =
  { alertId: string; identifierType: OpsgenieIdentifierType } | { alias: string };

class OpsgenieOperationError extends Error {
  override name = 'OpsgenieOperationError';
}

const FIELDS: Record<OpsgenieOperation, string[]> = {
  routing: ['target', 'at'],
  alertStatus: ['alert'],
};

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const LINK_HOST = /^(?:[a-z0-9-]{1,63}\.)?app(?:\.eu)?\.opsgenie\.com$/;
const LINK_PATH = /^\/alert\/detail\/([^/]+)(?:\/|$)/;

function printable(value: string): boolean {
  return ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

function isOpsgenieOperation(value: unknown): value is OpsgenieOperation {
  return typeof value === 'string' && Object.hasOwn(FIELDS, value);
}

function identifier(value: string): OpsgenieAlertRef | null {
  if (OPSGENIE_TINY_ID.test(value)) return { alertId: value, identifierType: 'tiny' };
  if (OPSGENIE_ALERT_ID.test(value)) return { alertId: value, identifierType: 'id' };
  return null;
}

export function parseOpsgenieAlert(value: string): OpsgenieAlertRef {
  if (/^https?:\/\//i.test(value)) {
    const url = URL.canParse(value) ? new URL(value) : null;
    const id = url ? LINK_PATH.exec(url.pathname)?.[1] : undefined;
    const ref = id === undefined ? null : identifier(id);
    if (
      url === null ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !LINK_HOST.test(url.hostname) ||
      ref === null
    )
      throw new OpsgenieOperationError(
        'alert must be an Opsgenie alert link (https://<account>.app.opsgenie.com/alert/detail/<id>)',
      );
    return ref;
  }
  const ref = identifier(value);
  if (ref !== null) return ref;
  if (OPSGENIE_ALIAS.test(value)) return { alias: value };
  throw new OpsgenieOperationError(
    'alert must be an Opsgenie alert link, a tiny ID, an alert ID or a Datadog alert alias',
  );
}

function onCallTime(value: unknown, now: number): string {
  const [year, month, day] = typeof value === 'string' ? value.split(/[-T]/i, 3).map(Number) : [];
  if (
    typeof value !== 'string' ||
    !RFC3339.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(Date.UTC(year!, month! - 1, day!)).getUTCDate() !== day
  )
    throw new OpsgenieOperationError('at must be an ISO 8601 time with a zone, such as Z');
  const time = Date.parse(value);
  if (time < now - PAST_TOLERANCE_MS || time > now + OPSGENIE_ON_CALL_DAYS * 86_400_000)
    throw new OpsgenieOperationError(
      `at must be from now to ${OPSGENIE_ON_CALL_DAYS} days ahead; past on-call is not available`,
    );
  return new Date(time).toISOString();
}

export function validateOpsgenieOperation(
  operation: unknown,
  args: unknown,
  now: number = Date.now(),
): ValidatedOpsgenieArgs {
  if (!isOpsgenieOperation(operation))
    throw new OpsgenieOperationError('unknown Opsgenie operation');
  if (args === null || typeof args !== 'object' || Array.isArray(args))
    throw new OpsgenieOperationError('arguments must be an object');
  const input = Object.fromEntries(
    Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined),
  );
  if (Object.keys(input).some((key) => !FIELDS[operation].includes(key)))
    throw new OpsgenieOperationError('unknown argument');
  if (operation === 'routing') {
    const target = typeof input.target === 'string' ? input.target.trim() : '';
    if (!target || target.length > MAX_OPSGENIE_TARGET_CHARS || !printable(target))
      throw new OpsgenieOperationError(
        `target must be text of 1 to ${MAX_OPSGENIE_TARGET_CHARS} characters`,
      );
    return {
      kind: 'routing',
      target,
      ...(input.at === undefined ? {} : { at: onCallTime(input.at, now) }),
    };
  }
  const alert = typeof input.alert === 'string' ? input.alert.trim() : '';
  if (!alert || alert.length > MAX_OPSGENIE_ALERT_CHARS || !printable(alert))
    throw new OpsgenieOperationError('alert must be an Opsgenie alert link, ID or alias');
  parseOpsgenieAlert(alert);
  return { kind: 'alertStatus', alert };
}

export function validateTransportOpsgenieArgs(
  operation: string,
  args: unknown,
): ValidatedOpsgenieArgs {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const { kind, ...rest } = args as Record<string, unknown>;
    if (kind !== undefined && kind !== operation)
      throw new OpsgenieOperationError('operation mismatch');
    return validateOpsgenieOperation(operation, rest);
  }
  return validateOpsgenieOperation(operation, args);
}

export const OPSGENIE_TOOLS: Record<OpsgenieOperation, string> = {
  routing: 'opsgenie_routing',
  alertStatus: 'opsgenie_alert_status',
};

const PEOPLE =
  'People appear as Opsgenie logins: name them, never @-mention or page them; slack_lookup_user_by_email resolves a login to a Slack user. Read-only, live data: it never acknowledges, closes or pages.';
export const OPSGENIE_DESCRIPTIONS: Record<OpsgenieOperation, string> = {
  routing: `Who is on call in Opsgenie and how an alert reaches them. For a question about a service, start from a Datadog monitor's @opsgenie-… handle: the Datadog tool finds the service's monitors by their service or team tag, and the handle is in the monitor's message. target is that handle, an Opsgenie integration, team or schedule name, or a word from a team description. Returns the team's routing rules in order (criteria, time restriction, escalation), each escalation's steps (delay, condition, recipient), a team recipient's own routing one level deep, the names of the enabled alert policies of each team, and who is on call at at (default now, up to ${OPSGENIE_ON_CALL_DAYS} days ahead) for every schedule involved. Who is paged depends on the alert's priority and the time, and alert policies can re-route. Several matches give up to five candidates and no answer. ${PEOPLE}`,
  alertStatus: `The human response to one Opsgenie alert: status, acknowledged, snoozed, owner team, responders, created and updated times, and the last ${OPSGENIE_LOG_LIMIT} log entries (who acknowledged, escalated or closed it, and when). alert is an Opsgenie alert link, a tiny ID, an alert ID, or the alias Datadog set on the alert. Only the response: what fired, why and its history are in Datadog. ${PEOPLE}`,
};
