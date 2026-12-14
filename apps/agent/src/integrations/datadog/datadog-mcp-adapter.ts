import { createHash } from 'node:crypto';
import { datadogOutputValidator } from './datadog-schema.js';
import { canonicalJson } from '../mcp/mcp-schema.js';
import { boundOutput } from '../tools/adapter-support.js';
/**
 * Runtime-owned Datadog remote MCP client. Trusted code derives the only
 * endpoint (`https://mcp.<site>/v1/mcp`) from the deployment site, attaches
 * the bearer token (a Personal or Service Access Token with scope
 * `mcp_read`) only to that endpoint, refuses redirects and standing SSE
 * streams, bounds every response, and classifies failures. The model
 * supplies only a tool name from the pinned catalog and its arguments; it
 * never sees upstream URLs, headers or HTTP error bodies.
 */
import {
  McpSession,
  guardedMcpFetch,
  type McpCatalogTool,
  type McpErrorCategory,
  type McpFetch,
  type McpProfile,
} from '../mcp/mcp-client.js';

export const DATADOG_ADAPTER = 'datadog-mcp-v1';
export const DATADOG_CONTRACT_VERSION = 'datadog-read-v1';
/** Upstream tool names this runner dispatches (Datadog uses snake_case and kebab-case). */
export const DATADOG_UPSTREAM_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,79}$/;
/** Commercial Datadog sites; gov sites are refused (the MCP server does not serve them). */
const DATADOG_SITE_PATTERN = /^(?:[a-z0-9]{2,8}\.)?datadoghq\.(?:com|eu)$/;
const TOOLSETS_PATTERN = /^(?:all|[a-z0-9-]{1,64}(?:,[a-z0-9-]{1,64}){0,31})$/;
/**
 * Name prefixes of mutating tools. A tool is excluded when it matches and
 * does not declare `readOnlyHint: true`; Datadog refuses writes under
 * `mcp_read` anyway, the exclusion only saves the model wasted turns.
 */
export const MUTATING_TOOL_PATTERN =
  /^(?:create|update|upsert|delete|edit|manage|sync|publish|clone|start|conclude|cancel|trigger|steer|enable|disable|mitigate|execute)_/;
export function normalizeDatadogSite(site: string): string {
  if (/(?:^|\.)ddog-gov\.com$/.test(site))
    throw new Error('DATADOG_SITE: gov sites are not supported by the Datadog MCP server');
  if (!DATADOG_SITE_PATTERN.test(site))
    throw new Error('DATADOG_SITE must be a bare Datadog site such as datadoghq.eu');
  return site;
}
export function normalizeDatadogToolsets(value: string): string {
  if (!TOOLSETS_PATTERN.test(value))
    throw new Error('DATADOG_TOOLSETS must be "all" or a comma list of toolset names');
  return value;
}
/** The fixed MCP endpoint of a site (no query: toolsets travel separately). */
export function datadogEndpoint(site: string): string {
  return `https://mcp.${normalizeDatadogSite(site)}/v1/mcp`;
}
export function datadogRequestUrl(site: string, toolsets: string): URL {
  const url = new URL(datadogEndpoint(site));
  url.searchParams.set('toolsets', normalizeDatadogToolsets(toolsets));
  return url;
}

/** Fixed model-facing sentences; raw upstream HTTP bodies are never returned. */
export const DATADOG_ERROR_TEXT: Record<McpErrorCategory, string> = {
  invalid_auth: 'Datadog rejected the bot token (wrong, expired or revoked).',
  forbidden_scope:
    'Datadog refused the call: the bot token is read-only (scope mcp_read) or its owner lacks the permission.',
  rate_limit: 'Datadog rate limit reached; do not retry now.',
  timeout: 'The Datadog request timed out; narrow the time range or the query.',
  invalid_shape: 'Datadog returned an unexpected response shape.',
  upstream_error: 'Datadog returned a server error.',
  tool_error: 'The Datadog tool reported an error.',
  redirect_refused: 'Datadog answered with a redirect, which the bot does not follow.',
  output_limit:
    'The Datadog response exceeded the size limit; narrow the query or lower the limit.',
  network: 'Datadog could not be reached.',
  session_lost: 'The Datadog MCP session expired.',
};

function classifyDatadogToolRefusal(text: string): McpErrorCategory | null {
  if (/^\s*(?:rate limit exceeded|too many requests)\b/i.test(text)) return 'rate_limit';
  if (/^\s*unauthori[sz]ed\b/i.test(text)) return 'invalid_auth';
  if (
    /^\s*forbidden\b|\bmissing scope \w+|\bMCP request blocked\b|requires (?:all|and|or|at least one) of:?\s*\[/i.test(
      text,
    )
  )
    return 'forbidden_scope';
  return null;
}

/**
 * The Datadog permissions a refusal names (e.g. `[logs_read_data,
 * logs_read_index_data]`), as a fixed-format hint; never free upstream text.
 */
export function datadogPermissionHint(text: string): string {
  const list = /requires (?:all|and|or|at least one) of:?\s*\[([a-z0-9_, ]{1,400})\]/i.exec(
    text,
  )?.[1];
  if (list) {
    const names = list
      .split(/[,\s]+/)
      .filter(Boolean)
      .slice(0, 12);
    // A write permission in the list means the call is a write: the token
    // stays read-only, so never suggest adding scopes for it.
    if (names.some((name) => /(^|_)write$/.test(name)))
      return ' Datadog requires a write permission for this call; the bot is read-only by design.';
    return ` Missing Datadog permission(s) on the token: ${names.join(', ')} (the token needs these read scopes in addition to mcp_read; see docs/datadog.md).`;
  }
  if (/request blocked/i.test(text))
    return ' Datadog blocked this MCP tool for the organisation or token.';
  return '';
}

export const DATADOG_PROFILE: McpProfile = {
  label: 'Datadog',
  legacyOutputValidator: datadogOutputValidator,
  allowQuery: true,
  errorText: DATADOG_ERROR_TEXT,
  truncationMarker: '\n[truncated: Datadog result exceeded the output limit]',
  classifyRefusal: classifyDatadogToolRefusal,
  permissionHint: datadogPermissionHint,
};

export function guardedDatadogFetch(
  endpoint: string,
  token: string,
  options: { maxBytes?: number; fetchImpl?: McpFetch } = {},
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return guardedMcpFetch(endpoint, token, { ...options, allowQuery: true, label: 'Datadog' });
}

const MAX_DESCRIPTION_CHARS = 2000;
const MAX_SCHEMA_BYTES = 32_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Splits a raw `tools/list` result into the registrable read catalog and
 * the excluded names. Unregistrable entries (bad name, non-object or
 * oversized schema) are excluded, never passed through.
 */
export function partitionDatadogCatalog(
  rawTools: readonly unknown[],
  redact: (text: string) => string = (text) => text,
): DatadogCatalog {
  const tools: DatadogCatalogTool[] = [];
  const excluded = new Set<string>();
  const seen = new Set<string>();
  for (const raw of rawTools) {
    const tool = record(raw);
    const name = typeof tool?.name === 'string' ? tool.name : '';
    const label = redact(name.replace(/[^A-Za-z0-9_-]/g, '?')).slice(0, 64) || '(unnamed)';
    const schema = record(tool?.inputSchema);
    const readOnly = record(tool?.annotations)?.readOnlyHint === true;
    if (
      !DATADOG_UPSTREAM_NAME_PATTERN.test(name) ||
      seen.has(name) ||
      !schema ||
      schema.type !== 'object' ||
      Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES ||
      (!readOnly && MUTATING_TOOL_PATTERN.test(name))
    ) {
      excluded.add(label);
      continue;
    }
    seen.add(name);
    const description = typeof tool?.description === 'string' ? tool.description : '';
    tools.push({
      name,
      description: redact(description.replace(/\s+/g, ' ').trim()).slice(0, MAX_DESCRIPTION_CHARS),
      inputSchema: schema,
    });
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { tools, excludedTools: [...excluded].sort() };
}

/** Stable hash of the pinned catalog: names, descriptions, schemas and exclusions. */
export function datadogCatalogHash(catalog: DatadogCatalog): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalJson(catalog)))
    .digest('hex')
    .slice(0, 32);
}

// --- Session ----------------------------------------------------------------------

export function boundDatadogOutput(
  text: string,
  maxOutputBytes: number,
): { output: string; truncated: boolean } {
  return boundOutput(text, maxOutputBytes, DATADOG_PROFILE.truncationMarker);
}

export class DatadogMcpSession extends McpSession {
  constructor(options: {
    site: string;
    toolsets: string;
    token: string;
    fetchImpl?: McpFetch;
    maxBytes?: number;
  }) {
    super({
      requestUrl: datadogRequestUrl(options.site, options.toolsets),
      endpoint: datadogEndpoint(options.site),
      token: options.token,
      profile: DATADOG_PROFILE,
      retryLostCall: true,
      fetchImpl: options.fetchImpl,
      maxBytes: options.maxBytes,
    });
  }
}

export {
  McpTransportError as DatadogTransportError,
  classifyMcpError as classifyDatadogError,
  classifyMcpHttp as classifyDatadogHttp,
  type McpCallResult as DatadogCallResult,
  type McpFetch as DatadogFetch,
  type McpCatalogTool as DatadogCatalogTool,
} from '../mcp/mcp-client.js';
type DatadogCatalogTool = McpCatalogTool;
interface DatadogCatalog {
  tools: McpCatalogTool[];
  excludedTools: string[];
}
