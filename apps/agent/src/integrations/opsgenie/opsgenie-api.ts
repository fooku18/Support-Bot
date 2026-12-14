import { OPSGENIE_API_HOST } from '../../contracts/tool-kinds.js';
import { toolFetch } from '../../infrastructure/outbound.js';

const OPSGENIE_API_ORIGIN = `https://${OPSGENIE_API_HOST}`;
const RESPONSE_MAX_BYTES = 2_000_000;
export const OPSGENIE_TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const OPSGENIE_ALERT_ID = /^[0-9a-f-]{36}(-[0-9]{13})?$/;
export const OPSGENIE_TINY_ID = /^[0-9]{1,10}$/;
export const OPSGENIE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
export const OPSGENIE_LOG_LIMIT = 10;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type OpsgenieIdentifierType = 'id' | 'tiny';

export type OpsgenieEndpoint =
  | { name: 'account' }
  | { name: 'integrations' }
  | { name: 'teams' }
  | { name: 'escalations' }
  | { name: 'onCalls'; date?: string }
  | { name: 'routingRules'; teamId: string }
  | { name: 'alertPolicies'; teamId: string }
  | { name: 'alert'; alertId: string; identifierType: OpsgenieIdentifierType }
  | { name: 'alertLogs'; alertId: string; identifierType: OpsgenieIdentifierType }
  | { name: 'alertByAlias'; alias: string };

const ALERT_PATH = '(?:[0-9a-f-]{36}(?:-[0-9]{13})?|[0-9]{1,10})';
const TEAM_PATH = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const TEMPLATES: Record<OpsgenieEndpoint['name'], RegExp> = {
  account: /^\/v2\/account$/,
  integrations: /^\/v2\/integrations$/,
  teams: /^\/v2\/teams$/,
  escalations: /^\/v2\/escalations$/,
  onCalls: /^\/v2\/schedules\/on-calls$/,
  routingRules: new RegExp(`^/v2/teams/${TEAM_PATH}/routing-rules$`),
  alertPolicies: /^\/v2\/policies\/alert$/,
  alert: new RegExp(`^/v2/alerts/${ALERT_PATH}$`),
  alertLogs: new RegExp(`^/v2/alerts/${ALERT_PATH}/logs$`),
  alertByAlias: /^\/v2\/alerts$/,
};

const QUERY_KEYS: Record<OpsgenieEndpoint['name'], readonly string[]> = {
  account: [],
  integrations: [],
  teams: [],
  escalations: [],
  onCalls: ['flat', 'date'],
  routingRules: [],
  alertPolicies: ['teamId'],
  alert: ['identifierType'],
  alertLogs: ['identifierType', 'limit', 'order'],
  alertByAlias: ['query', 'limit'],
};

class OpsgenieRequestError extends Error {
  override name = 'OpsgenieRequestError';
}

function team(value: string): string {
  if (!OPSGENIE_TEAM_ID.test(value)) throw new OpsgenieRequestError('team must be a team ID');
  return value;
}

function alert(value: string, type: OpsgenieIdentifierType): string {
  const pattern = type === 'id' ? OPSGENIE_ALERT_ID : OPSGENIE_TINY_ID;
  if ((type !== 'id' && type !== 'tiny') || !pattern.test(value))
    throw new OpsgenieRequestError('alert must be an alert ID or tiny ID');
  return value;
}

export function buildOpsgenieUrl(endpoint: OpsgenieEndpoint): URL {
  const url = new URL(OPSGENIE_API_ORIGIN);
  switch (endpoint.name) {
    case 'account':
      url.pathname = '/v2/account';
      break;
    case 'integrations':
      url.pathname = '/v2/integrations';
      break;
    case 'teams':
      url.pathname = '/v2/teams';
      break;
    case 'escalations':
      url.pathname = '/v2/escalations';
      break;
    case 'onCalls':
      url.pathname = '/v2/schedules/on-calls';
      url.searchParams.set('flat', 'false');
      if (endpoint.date !== undefined) {
        if (!DATE.test(endpoint.date)) throw new OpsgenieRequestError('invalid on-call time');
        url.searchParams.set('date', endpoint.date);
      }
      break;
    case 'routingRules':
      url.pathname = `/v2/teams/${team(endpoint.teamId)}/routing-rules`;
      break;
    case 'alertPolicies':
      url.pathname = '/v2/policies/alert';
      url.searchParams.set('teamId', team(endpoint.teamId));
      break;
    case 'alert':
      url.pathname = `/v2/alerts/${alert(endpoint.alertId, endpoint.identifierType)}`;
      url.searchParams.set('identifierType', endpoint.identifierType);
      break;
    case 'alertLogs':
      url.pathname = `/v2/alerts/${alert(endpoint.alertId, endpoint.identifierType)}/logs`;
      url.searchParams.set('identifierType', endpoint.identifierType);
      url.searchParams.set('limit', String(OPSGENIE_LOG_LIMIT));
      url.searchParams.set('order', 'desc');
      break;
    case 'alertByAlias':
      if (!OPSGENIE_ALIAS.test(endpoint.alias))
        throw new OpsgenieRequestError('alias must be a Datadog alert alias');
      url.pathname = '/v2/alerts';
      url.searchParams.set('query', `alias:"${endpoint.alias}"`);
      url.searchParams.set('limit', '1');
      break;
    default:
      throw new OpsgenieRequestError('unknown endpoint');
  }
  return url;
}

export function assertOpsgenieReadUrl(name: OpsgenieEndpoint['name'], url: URL): void {
  const keys = [...url.searchParams.keys()];
  const allowed = QUERY_KEYS[name];
  if (
    url.protocol !== 'https:' ||
    url.origin !== OPSGENIE_API_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    !TEMPLATES[name].test(url.pathname) ||
    keys.some((k) => !allowed.includes(k)) ||
    new Set(keys).size !== keys.length
  )
    throw new OpsgenieRequestError('Opsgenie request outside the read-only API surface');
}

export type OpsgenieErrorCategory =
  | 'invalid_auth'
  | 'forbidden'
  | 'not_found'
  | 'rate_limit'
  | 'upstream_error'
  | 'timeout'
  | 'network'
  | 'redirect_refused'
  | 'output_limit'
  | 'invalid_json';

export const OPSGENIE_ERROR_TEXT: Record<OpsgenieErrorCategory, string> = {
  invalid_auth: 'the Opsgenie API key was rejected (invalid credential)',
  forbidden: 'the Opsgenie API key may not read this',
  not_found: 'not found in Opsgenie',
  rate_limit: 'Opsgenie rate limit, try again shortly',
  upstream_error: 'Opsgenie returned an error',
  timeout: 'Opsgenie did not answer in time',
  network: 'Opsgenie could not be reached',
  redirect_refused: 'Opsgenie answered with a redirect, which is refused',
  output_limit: 'the Opsgenie answer is too large',
  invalid_json: 'Opsgenie returned an unreadable answer',
};

export type OpsgenieFetch = (input: URL, init: RequestInit) => Promise<Response>;

type OpsgenieResponse =
  { ok: true; data: unknown } | { ok: false; category: OpsgenieErrorCategory };

async function readCapped(response: Response): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function classify(status: number): OpsgenieErrorCategory | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401) return 'invalid_auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  return 'upstream_error';
}

export async function sendOpsgenieGet(
  endpoint: OpsgenieEndpoint,
  key: string,
  options: { timeoutMs: number; signal?: AbortSignal; fetchImpl?: OpsgenieFetch },
): Promise<OpsgenieResponse> {
  const url = buildOpsgenieUrl(endpoint);
  assertOpsgenieReadUrl(endpoint.name, url);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const doFetch = options.fetchImpl ?? toolFetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { accept: 'application/json', authorization: `GenieKey ${key}` },
    });
  } catch {
    return { ok: false, category: signal.aborted ? 'timeout' : 'network' };
  }
  if (
    response.status === 0 ||
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, category: 'redirect_refused' };
  }
  const category = classify(response.status);
  if (category) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, category };
  }
  let text: string | null;
  try {
    text = await readCapped(response);
  } catch {
    return { ok: false, category: signal.aborted ? 'timeout' : 'network' };
  }
  if (text === null) return { ok: false, category: 'output_limit' };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, category: 'invalid_json' };
  }
}
