import { OPTIMIZELY_KEY } from '../../contracts/tool-kinds.js';
import { toolFetch } from '../../infrastructure/outbound.js';

export const OPTIMIZELY_API_HOST = 'api.optimizely.com';
export const OPTIMIZELY_API_ORIGIN = `https://${OPTIMIZELY_API_HOST}`;
export const OPTIMIZELY_RESPONSE_MAX_BYTES = 2_000_000;
export const NUMERIC_ID = /^[0-9]{1,20}$/;
export const PROJECTS_PER_PAGE = 100;
const MAX_QUERY_CHARS = 100;
const MAX_ENTITIES = 4;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type OptimizelyEntity = { type: 'flag' | 'ruleset'; id: string };

export type OptimizelyEndpoint =
  | { name: 'projects' }
  | { name: 'environments'; projectId: string }
  | { name: 'flags'; projectId: string; query: string; archived: boolean }
  | { name: 'flag'; projectId: string; flagKey: string }
  | { name: 'ruleset'; projectId: string; flagKey: string; environment: string }
  | { name: 'variations'; projectId: string; flagKey: string }
  | { name: 'audience'; audienceId: string }
  | { name: 'results'; experimentId: string }
  | {
      name: 'changes';
      projectId: string;
      entities: OptimizelyEntity[];
      startTime?: string;
      endTime?: string;
    };

const TEMPLATES: Record<OptimizelyEndpoint['name'], RegExp> = {
  projects: /^\/v2\/projects$/,
  environments: /^\/flags\/v1\/projects\/[0-9]{1,20}\/environments$/,
  flags: /^\/flags\/v1\/projects\/[0-9]{1,20}\/flags$/,
  flag: /^\/flags\/v1\/projects\/[0-9]{1,20}\/flags\/[A-Za-z0-9_-]{1,64}$/,
  ruleset:
    /^\/flags\/v1\/projects\/[0-9]{1,20}\/flags\/[A-Za-z0-9_-]{1,64}\/environments\/[A-Za-z0-9_-]{1,64}\/ruleset$/,
  variations: /^\/flags\/v1\/projects\/[0-9]{1,20}\/flags\/[A-Za-z0-9_-]{1,64}\/variations$/,
  audience: /^\/v2\/audiences\/[0-9]{1,20}$/,
  results: /^\/v2\/experiments\/[0-9]{1,20}\/results$/,
  changes: /^\/v2\/changes$/,
};

const QUERY_KEYS: Record<OptimizelyEndpoint['name'], readonly string[]> = {
  projects: ['per_page'],
  environments: [],
  flags: ['per_page', 'query', 'archived'],
  flag: [],
  ruleset: [],
  variations: [],
  audience: [],
  results: [],
  changes: ['project_id', 'per_page', 'entity', 'start_time', 'end_time'],
};

export class OptimizelyRequestError extends Error {
  override name = 'OptimizelyRequestError';
}

function id(value: string, what: string): string {
  if (!NUMERIC_ID.test(value)) throw new OptimizelyRequestError(`${what} must be a numeric ID`);
  return value;
}
function key(value: string, what: string): string {
  if (!OPTIMIZELY_KEY.test(value)) throw new OptimizelyRequestError(`${what} must be a key`);
  return value;
}

export function buildOptimizelyUrl(endpoint: OptimizelyEndpoint): URL {
  const url = new URL(OPTIMIZELY_API_ORIGIN);
  const flags = (projectId: string) => `/flags/v1/projects/${id(projectId, 'project')}/flags`;
  switch (endpoint.name) {
    case 'projects':
      url.pathname = '/v2/projects';
      url.searchParams.set('per_page', String(PROJECTS_PER_PAGE));
      break;
    case 'environments':
      url.pathname = `/flags/v1/projects/${id(endpoint.projectId, 'project')}/environments`;
      break;
    case 'flags': {
      const query = endpoint.query;
      if (query.length > MAX_QUERY_CHARS || [...query].some((c) => c.charCodeAt(0) < 32))
        throw new OptimizelyRequestError('invalid search text');
      url.pathname = flags(endpoint.projectId);
      url.searchParams.set('per_page', '100');
      if (query) url.searchParams.set('query', query);
      if (endpoint.archived) url.searchParams.set('archived', 'true');
      break;
    }
    case 'flag':
      url.pathname = `${flags(endpoint.projectId)}/${key(endpoint.flagKey, 'flag')}`;
      break;
    case 'ruleset':
      url.pathname = `${flags(endpoint.projectId)}/${key(endpoint.flagKey, 'flag')}/environments/${key(endpoint.environment, 'environment')}/ruleset`;
      break;
    case 'variations':
      url.pathname = `${flags(endpoint.projectId)}/${key(endpoint.flagKey, 'flag')}/variations`;
      break;
    case 'audience':
      url.pathname = `/v2/audiences/${id(endpoint.audienceId, 'audience')}`;
      break;
    case 'results':
      url.pathname = `/v2/experiments/${id(endpoint.experimentId, 'experiment')}/results`;
      break;
    case 'changes':
      if (
        endpoint.entities.length > MAX_ENTITIES ||
        (endpoint.entities.length === 0 && endpoint.startTime === undefined)
      )
        throw new OptimizelyRequestError('invalid change filter');
      url.pathname = '/v2/changes';
      url.searchParams.set('project_id', id(endpoint.projectId, 'project'));
      url.searchParams.set('per_page', '25');
      for (const [param, value] of [
        ['start_time', endpoint.startTime],
        ['end_time', endpoint.endTime],
      ] as const) {
        if (value === undefined) continue;
        if (!TIMESTAMP.test(value)) throw new OptimizelyRequestError('invalid change window');
        url.searchParams.set(param, value);
      }
      for (const entity of endpoint.entities) {
        if (entity.type !== 'flag' && entity.type !== 'ruleset')
          throw new OptimizelyRequestError('invalid change filter');
        url.searchParams.append('entity', `${entity.type}:${id(entity.id, 'entity')}`);
      }
      break;
    default:
      throw new OptimizelyRequestError('unknown endpoint');
  }
  return url;
}

export function assertOptimizelyReadUrl(name: OptimizelyEndpoint['name'], url: URL): void {
  const keys = [...url.searchParams.keys()];
  const allowed = QUERY_KEYS[name];
  if (
    url.protocol !== 'https:' ||
    url.origin !== OPTIMIZELY_API_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    !TEMPLATES[name].test(url.pathname) ||
    keys.some((k) => !allowed.includes(k)) ||
    keys.some((k, i) => k !== 'entity' && keys.indexOf(k) !== i)
  )
    throw new OptimizelyRequestError('Optimizely request outside the read-only API surface');
}

export type OptimizelyErrorCategory =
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

export const OPTIMIZELY_ERROR_TEXT: Record<OptimizelyErrorCategory, string> = {
  invalid_auth: 'the Optimizely token was rejected',
  forbidden: 'the Optimizely token may not read this',
  not_found: 'not found in Optimizely',
  rate_limit: 'Optimizely rate limit, try again shortly',
  upstream_error: 'Optimizely returned an error',
  timeout: 'Optimizely did not answer in time',
  network: 'Optimizely could not be reached',
  redirect_refused: 'Optimizely answered with a redirect, which is refused',
  output_limit: 'the Optimizely answer is too large',
  invalid_json: 'Optimizely returned an unreadable answer',
};

export type OptimizelyFetch = (input: URL, init: RequestInit) => Promise<Response>;

export type OptimizelyResponse =
  | { ok: true; httpStatus: number; data: unknown }
  | { ok: false; httpStatus: number | null; category: OptimizelyErrorCategory };

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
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

function classify(status: number): OptimizelyErrorCategory | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401) return 'invalid_auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  return 'upstream_error';
}

export async function sendOptimizelyGet(
  endpoint: OptimizelyEndpoint,
  token: string,
  options: {
    timeoutMs: number;
    maxBytes?: number;
    signal?: AbortSignal;
    fetchImpl?: OptimizelyFetch;
  },
): Promise<OptimizelyResponse> {
  const url = buildOptimizelyUrl(endpoint);
  assertOptimizelyReadUrl(endpoint.name, url);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const doFetch = options.fetchImpl ?? toolFetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    });
  } catch {
    return { ok: false, httpStatus: null, category: signal.aborted ? 'timeout' : 'network' };
  }
  if (
    response.status === 0 ||
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, httpStatus: response.status, category: 'redirect_refused' };
  }
  const category = classify(response.status);
  if (category) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, httpStatus: response.status, category };
  }
  let text: string | null;
  try {
    text = await readCapped(response, options.maxBytes ?? OPTIMIZELY_RESPONSE_MAX_BYTES);
  } catch {
    return {
      ok: false,
      httpStatus: response.status,
      category: signal.aborted ? 'timeout' : 'network',
    };
  }
  if (text === null) return { ok: false, httpStatus: response.status, category: 'output_limit' };
  try {
    return { ok: true, httpStatus: response.status, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, httpStatus: response.status, category: 'invalid_json' };
  }
}
