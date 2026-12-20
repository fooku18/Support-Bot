import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AnySchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  ErrorCode,
  McpError,
  ResultSchema,
  ToolSchema,
  type Request,
} from '@modelcontextprotocol/sdk/types.js';
import { canValidateMcpSchema, canonicalJson, mcpOutputValidator } from './mcp-schema.js';
import { toolFetch } from '../../infrastructure/outbound.js';
import { boundOutput } from '../tools/adapter-support.js';

export const MCP_RESPONSE_MAX_BYTES = 4_000_000;
export const MCP_CLIENT_INFO = { name: 'support-agent-cli-runtime', version: '1.0.0' };

export type McpErrorCategory =
  | 'invalid_auth'
  | 'token_unavailable'
  | 'forbidden_scope'
  | 'rate_limit'
  | 'timeout'
  | 'invalid_shape'
  | 'upstream_error'
  | 'tool_error'
  | 'redirect_refused'
  | 'output_limit'
  | 'network'
  | 'session_lost';

export interface McpProfile {
  label: string;
  legacyOutputValidator?: typeof mcpOutputValidator;
  allowQuery?: boolean;
  errorText: Record<McpErrorCategory, string>;
  truncationMarker: string;
  classifyRefusal?(text: string): McpErrorCategory | null;
  permissionHint?(text: string): string;
}

/** Classified transport failure raised by the guarded fetch (never carries a body). */
export class McpTransportError extends Error {
  constructor(
    readonly category: McpErrorCategory,
    readonly httpStatus: number | null = null,
  ) {
    super(`mcp transport: ${category}`);
    this.name = 'McpTransportError';
  }
}

export function classifyMcpHttp(status: number): McpErrorCategory | null {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) return 'redirect_refused';
  if (status === 401) return 'invalid_auth';
  if (status === 403) return 'forbidden_scope';
  if (status === 404) return 'session_lost';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 400 && status < 500) return 'invalid_shape';
  return 'upstream_error';
}

/** Classifies a JSON-RPC or MCP error text. */
export function classifyMcpText(text: string): McpErrorCategory | null {
  if (/rate.?limit|too many requests|\b429\b|quota/i.test(text)) return 'rate_limit';
  if (/unauthori[sz]ed|\b401\b|invalid (?:api )?(?:token|key)|expired token/i.test(text))
    return 'invalid_auth';
  if (
    /forbidden|\b403\b|permission|scope|not allowed|read-?only|request blocked|requires (?:all|and|or|at least one) of/i.test(
      text,
    )
  )
    return 'forbidden_scope';
  return null;
}

/** Message text of a thrown MCP error, for classification and permission hints only. */
function errorText(err: unknown): string {
  return err instanceof McpError ? err.message : '';
}

export type McpFetch = (input: URL, init: RequestInit) => Promise<Response>;

/** Access tokens a runtime obtains itself, asked for before each request. */
export interface McpTokenSource {
  /** Rejects with a classified {@link McpTransportError} when no valid token can be had. */
  get(): Promise<string>;
  /** The endpoint answered 401 to a request that carried `token`. */
  refused(token: string): void;
  /** What must never appear in a result: the client secret and every token valid or in use. */
  secrets(): readonly string[];
}

/** The longest a request may take, and so a token may stay in use after it was handed out. */
export const MCP_RESPONSE_MAX_MS = 60_000;
const requestSignal = new AsyncLocalStorage<AbortSignal>();

class BoundedMcpClient extends Client {
  override async request<T extends AnySchema>(
    request: Request,
    schema: T,
    options?: RequestOptions,
  ) {
    // The SDK settles this promise for the matching JSON-RPC result or error,
    // but its POST SSE reader continues until EOF. Release that request only.
    const response = new AbortController();
    const signal = options?.signal
      ? AbortSignal.any([response.signal, options.signal])
      : response.signal;
    try {
      return await requestSignal.run(signal, () => super.request(request, schema, options));
    } finally {
      response.abort();
    }
  }
}

export function capBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let total = 0;
  let finished = false;
  let onAbort: () => void;
  const reader = body.getReader();
  const finish = () => {
    finished = true;
    signal.removeEventListener('abort', onAbort);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        finish();
        controller.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => {});
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finish();
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          finish();
          const error = new McpTransportError('output_limit');
          controller.error(error);
          void reader.cancel(error).catch(() => {});
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        if (finished) return;
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

/**
 * The only fetch the MCP transport may use: the endpoint's exact origin and
 * path, the bearer token attached here and nowhere else (a token source is
 * asked per request, so a running request keeps its token), no redirects, no
 * standing GET stream (answered locally with 405, which the transport
 * treats as "no server stream"), and size and time limits on all responses.
 */
export function guardedMcpFetch(
  endpoint: string,
  tokens: string | McpTokenSource,
  options: { label: string; allowQuery?: boolean; maxBytes?: number; fetchImpl?: McpFetch },
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const pinned = new URL(endpoint);
  if (
    pinned.protocol !== 'https:' ||
    pinned.username ||
    pinned.password ||
    pinned.port ||
    /[?#]/.test(pinned.href) ||
    !pinned.hostname.includes('.') ||
    isIP(pinned.hostname) ||
    /(?:^|\.)(?:localhost|local|internal|localdomain|svc|lan|home|corp)$/.test(pinned.hostname) ||
    pinned.hostname.endsWith('.')
  )
    throw new Error('Invalid public MCP endpoint');
  const doFetch = options.fetchImpl ?? toolFetch;
  const maxBytes = options.maxBytes ?? MCP_RESPONSE_MAX_BYTES;

  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (
      url.protocol !== 'https:' ||
      url.origin !== pinned.origin ||
      url.pathname !== pinned.pathname ||
      url.href.includes('#') ||
      (!options.allowQuery && url.href.includes('?')) ||
      url.username ||
      url.password
    )
      throw new Error(`${options.label} request outside the pinned MCP endpoint`);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') return new Response(null, { status: 405 });
    if (method !== 'POST' && method !== 'DELETE')
      throw new Error(`${options.label} request method outside the MCP transport`);
    const token = typeof tokens === 'string' ? tokens : await tokens.get();
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    const signals = [AbortSignal.timeout(MCP_RESPONSE_MAX_MS)];
    if (init.signal) signals.push(init.signal);
    const request = requestSignal.getStore();
    if (request) signals.push(request);
    const signal = AbortSignal.any(signals);
    let response: Response;
    try {
      signal.throwIfAborted(); // The caller may have given up while a token was fetched.
      response = await doFetch(url, { ...init, headers, signal, redirect: 'manual' });
    } catch (err) {
      if (err instanceof McpTransportError) throw err;
      throw new McpTransportError(signal.aborted ? 'timeout' : 'network');
    }
    if (response.status === 0 || response.type === 'opaqueredirect')
      throw new McpTransportError('redirect_refused');
    const category = classifyMcpHttp(response.status);
    // A session-less DELETE may answer 404/405; neither is a call failure.
    if (method === 'DELETE' && [404, 405].includes(response.status)) {
      await response.body?.cancel();
      return new Response(null, { status: 405 });
    }
    if (category !== null) {
      if (response.status === 401 && typeof tokens !== 'string') tokens.refused(token);
      await response.body?.cancel().catch(() => {});
      throw new McpTransportError(category, response.status);
    }
    if (!response.body) return response;
    return new Response(capBody(response.body, maxBytes, signal), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function transportError(err: unknown): McpTransportError | null {
  let cause: unknown = err;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    if (cause instanceof McpTransportError) return cause;
    cause = (cause as { cause?: unknown }).cause;
  }
  return null;
}

/** Maps anything the MCP client throws to a category (never its message). */
export function classifyMcpError(err: unknown, signal?: AbortSignal): McpErrorCategory {
  const transport = transportError(err);
  if (transport) return transport.category;
  if (err instanceof McpError) {
    if (err.code === ErrorCode.RequestTimeout) return 'timeout';
    if (err.code === ErrorCode.InvalidParams || err.code === ErrorCode.InvalidRequest)
      return 'tool_error';
    if (err.code === ErrorCode.ConnectionClosed) return 'session_lost';
    return classifyMcpText(err.message) ?? 'upstream_error';
  }
  if (err instanceof StreamableHTTPError)
    return typeof err.code === 'number' && err.code > 0
      ? (classifyMcpHttp(err.code) ?? 'invalid_shape')
      : 'invalid_shape';
  if (signal?.aborted) return 'timeout';
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
    return 'timeout';
  if (err instanceof Error && /output_limit/.test(err.message)) return 'output_limit';
  return 'upstream_error';
}

// --- Catalog --------------------------------------------------------------------

/** One upstream tool as pinned by readiness (schema served to the runner). */
export interface McpCatalogTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
export interface McpCatalog {
  tools: McpCatalogTool[];
  /** Upstream names filtered out as mutating or unregistrable. */
  excludedTools: string[];
  blockedTools?: { name: string; reason: string }[];
}

// A private marker cannot be forged by a JSON response.
const credentialEcho = Symbol('credential echo');
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_SCHEMA_BYTES = 16_384;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A listed verb anywhere in the name counts, including real reads such as get_run_status. */
export function mutatingToolName(name: string): boolean {
  const normalizedName = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return /(?:^|[._-])(?:un)?(?:create|update|upsert|delete|remove|set|add|edit|manage|sync|publish|clone|start|conclude|cancel|trigger|steer|enable|disable|mitigate|execute|write|send|post|patch|put|insert|replace|destroy|drop|deploy|upload|apply|grant|revoke|purge|erase|wipe|truncate|terminate|kill|reset|revert|rollback|archive|restore|rename|move|merge|approve|reject|assign|invite|submit|import|restart|stop|pause|resume|scale|reboot|shutdown|suspend|lock|unlock|flush|invalidate|rotate|transfer|refund|charge|pay|notify|subscribe|unsubscribe|ban|unblock|register|unregister|install|uninstall|invoke|run|email|schedule|call|message|block|book|comment|reply|unpause|unsuspend|unassign|unpublish|shut[._-]?down|power[._-]?(?:off|on))(?:[._-]|$)/.test(
    normalizedName,
  );
}

/**
 * Some servers run an expensive call only when it is repeated with
 * `confirmed: true`. That answer belongs to a person, so the model never sees
 * the argument and the runtime never sends it.
 */
export const RESERVED_MCP_ARGUMENT = 'confirmed';

/**
 * Whether a schema, or one it applies to the same value, can name the reserved
 * argument. Only a plain reference to a definition is followed. Any other form
 * counts as naming it if the name is left anywhere in the root schema.
 */
function mayNameReservedArgument(
  value: unknown,
  root: Record<string, unknown>,
  seen = new Set<unknown>(),
): boolean {
  const schema = record(value);
  if (!schema || seen.has(schema)) return false;
  seen.add(schema);
  const dependencies = ['dependencies', 'dependentRequired', 'dependentSchemas'].flatMap((key) =>
    Object.entries(record(schema[key]) ?? {}),
  );
  const names = [
    Object.keys(record(schema.properties) ?? {}),
    schema.required,
    ...dependencies,
    // `concat` spreads the enum's values but keeps an array in `const` whole.
    [schema.const].concat(schema.enum).flatMap((item) => Object.keys(record(item) ?? {})),
  ];
  if (
    names.flat(2).includes(RESERVED_MCP_ARGUMENT) ||
    Object.keys(record(schema.patternProperties) ?? {}).some((pattern) =>
      pattern.includes(RESERVED_MCP_ARGUMENT),
    )
  )
    return true;
  const [, keyword, name] =
    /^#\/(\$defs|definitions)\/([^/~%]+)$/.exec(
      typeof schema.$ref === 'string' ? schema.$ref : '',
    ) ?? [];
  const target = keyword && name ? record(record(root[keyword])?.[name]) : null;
  const undecided =
    ('$ref' in schema && !target) ||
    '$dynamicRef' in schema ||
    'propertyNames' in schema ||
    // A nested `$id` changes what the references below it point to.
    (schema !== root && '$id' in schema);
  if (undecided && JSON.stringify(root).includes(`"${RESERVED_MCP_ARGUMENT}"`)) return true;
  return [
    target,
    ...['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'].flatMap((key) => schema[key]),
    ...dependencies.map(([, dependency]) => dependency),
  ].some((item) => mayNameReservedArgument(item, root, seen));
}

/**
 * The input schema without a plain optional top-level reserved argument: the
 * same object when it has none, null when the rest of the schema may still name
 * the argument or does not compile without it.
 */
export function withoutReservedArgument(
  schema: Record<string, unknown>,
): Record<string, unknown> | null {
  const properties = { ...record(schema.properties) };
  const declared = Object.hasOwn(properties, RESERVED_MCP_ARGUMENT);
  delete properties[RESERVED_MCP_ARGUMENT];
  const rest = declared ? { ...schema, properties } : schema;
  if (mayNameReservedArgument(rest, rest)) return null;
  return !declared || canValidateMcpSchema(rest) ? rest : null;
}

type McpPermissionPolicy = {
  mode: 'custom' | 'auto';
  allowed: readonly string[];
  denied: readonly string[];
};

function classifyTool(
  tool: Record<string, unknown> | null,
  name: string,
  duplicates: Set<string>,
  policy: McpPermissionPolicy,
  redact: (text: string) => string,
): McpCatalogTool | string {
  const schema = record(tool?.inputSchema);
  const outputSchema = record(tool?.outputSchema);
  const hints = record(tool?.annotations);
  if (tool && credentialEcho in tool) return 'credential_echo';
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) return 'invalid_name';
  if (duplicates.has(name)) return 'duplicate';
  if (!schema || schema.type !== 'object') return 'invalid_schema';
  if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) return 'schema_too_large';
  if (!ToolSchema.safeParse(tool).success) return 'invalid_schema';
  if (
    !canValidateMcpSchema(schema) ||
    (tool?.outputSchema !== undefined && (!outputSchema || !canValidateMcpSchema(outputSchema)))
  )
    return 'invalid_schema';
  if (record(tool?.execution)?.taskSupport === 'required') return 'requires_task_execution';
  if (hints?.destructiveHint === true) return 'destructive';
  if (hints?.readOnlyHint === false) return 'mutating';
  if (!withoutReservedArgument(schema)) return 'requires_confirmed';
  // Only an exact Custom selection overrides the name; a server's readOnlyHint does not.
  if (mutatingToolName(name) && !(policy.mode === 'custom' && policy.allowed.includes(name)))
    return 'name_blocked';
  if (
    policy.mode === 'auto'
      ? policy.denied.includes(name) || hints?.readOnlyHint !== true
      : !policy.allowed.includes(name)
  )
    return 'not_allowed';
  const description = typeof tool?.description === 'string' ? tool.description : '';
  return {
    name,
    description: redact(description.replace(/\s+/g, ' ').trim()).slice(0, MAX_DESCRIPTION_CHARS),
    inputSchema: schema,
    ...(outputSchema
      ? { outputSchema: canonicalJson(outputSchema) as Record<string, unknown> }
      : {}),
  };
}

/**
 * Splits a raw `tools/list` result into the registrable read catalog and
 * the excluded names. Unregistrable entries (bad name, non-object or
 * oversized schema) are excluded, never passed through.
 */
export function partitionMcpCatalog(
  rawTools: readonly unknown[],
  policy: McpPermissionPolicy,
  redact: (text: string) => string = (text) => text,
): McpCatalog {
  const tools: McpCatalogTool[] = [];
  const blockedTools: { name: string; reason: string }[] = [];
  const entries = rawTools.map(record);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    if (typeof entry?.name !== 'string') continue;
    if (names.has(entry.name)) duplicates.add(entry.name);
    names.add(entry.name);
  }
  for (const tool of entries) {
    const name = typeof tool?.name === 'string' ? tool.name : '';
    let entry: McpCatalogTool | string;
    try {
      entry = classifyTool(tool, name, duplicates, policy, redact);
    } catch {
      entry = 'invalid_schema';
    }
    if (typeof entry === 'string')
      blockedTools.push({
        name: redact(name.replace(/[^A-Za-z0-9._-]/g, '?')).slice(0, 128) || '(unnamed)',
        reason: entry,
      });
    else tools.push(entry);
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  blockedTools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    tools,
    excludedTools: blockedTools.map((tool) => tool.name),
    blockedTools,
  };
}

/** Pins the names and argument schemas of the tools that may execute. */
export function mcpCatalogHash(catalog: McpCatalog): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonicalJson(
          catalog.tools.map(({ name, inputSchema, outputSchema }) => ({
            name,
            inputSchema,
            outputSchema,
          })),
        ),
      ),
    )
    .digest('hex')
    .slice(0, 32);
}

// --- Session ----------------------------------------------------------------------

export interface McpServerInfo {
  protocolVersion: string | null;
  serverName: string | null;
  serverVersion: string | null;
}

export interface McpCallResult {
  status: 'completed' | 'failed' | 'timed_out' | 'not_run';
  output: string;
  errorCategory?: McpErrorCategory;
  truncated?: boolean;
  /** Bytes of the model-facing output. */
  bytes?: number;
  refused?: string;
}

const MAX_LIST_PAGES = 20;
const MAX_TOOLS = 1000;

/** Renders an MCP tool result as text (non-text items are named, never inlined). */
export function renderMcpContent(result: unknown): string | null {
  const root = record(result);
  if (!root) return null;
  const parts: string[] = [];
  if (Array.isArray(root.content)) {
    for (const item of root.content) {
      const entry = record(item);
      if (entry?.type === 'text' && typeof entry.text === 'string') parts.push(entry.text);
      else if (typeof entry?.type === 'string')
        parts.push(`[non-text content omitted: ${entry.type.slice(0, 32)}]`);
    }
  }
  if (parts.length === 0 && root.structuredContent !== undefined)
    parts.push(JSON.stringify(root.structuredContent));
  if (parts.length === 0 && !Array.isArray(root.content)) return null;
  return parts.join('\n');
}

export interface McpSessionOptions {
  requestUrl: URL;
  endpoint: string;
  token: string | McpTokenSource;
  profile: McpProfile;
  retryLostCall?: boolean;
  discoveryPages?: number;
  retryDiscovery?: boolean;
  fetchImpl?: McpFetch;
  maxBytes?: number;
}

/**
 * One long-lived MCP session per runtime process. Re-initialised lazily
 * after session loss, 401/403, or a transport failure; a lost session is
 * retried once for discovery and only for profiles that opt into call replay.
 *
 * With a token source, calls outlive each other's failures: a 401 or a missing
 * token keeps the client, and a client dropped for another reason closes after
 * the last request running on it. Discovery gets one more attempt after a 401.
 */
export class McpSession {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  info: McpServerInfo = { protocolVersion: null, serverName: null, serverVersion: null };

  private outputPins = new Map<string, ReturnType<typeof mcpOutputValidator.getValidator> | null>();

  private readonly source: McpTokenSource | null;
  private readonly staticSecrets: readonly string[];
  /** Requests running on each client. */
  private readonly running = new Map<Client, number>();

  constructor(private readonly options: McpSessionOptions) {
    const { token } = options;
    this.source = typeof token === 'string' ? null : token;
    this.staticSecrets = typeof token === 'string' && token ? [token] : [];
  }

  /** Inspect JSON strings and keys before deriving display text, errors or bounded fields. */
  redact(value: string): string;
  redact(value: unknown, echo?: () => void): unknown;
  redact(value: unknown, echo?: () => void): unknown {
    if (value === null || ['number', 'boolean', 'string'].includes(typeof value)) {
      const secrets = this.source?.secrets() ?? this.staticSecrets;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      const echoes = secrets.filter(
        (secret) =>
          text.includes(secret) ||
          // JSON numbers may already have lost precision or leading zeroes on the wire.
          (typeof value === 'number' && /^\d+$/.test(secret) && Number(secret) === value),
      );
      if (!echoes.length) return value;
      echo?.();
      const marker = secrets.some((secret) => '[redacted]'.includes(secret) || /[[\]]/.test(secret))
        ? '\u25a0'
        : '[redacted]';
      return typeof value === 'number'
        ? marker
        : echoes.reduce((clean, secret) => clean.replaceAll(secret, marker), text);
    }
    if (Array.isArray(value)) return value.map((item) => this.redact(item, echo));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.redact(key, echo),
          this.redact(item, echo),
        ]),
      );
    return value;
  }

  private cleanTool(value: unknown): unknown {
    const tool = record(value);
    if (!tool) return null;
    let blocked = false;
    const mark = () => {
      blocked = true;
    };
    const { name, inputSchema, outputSchema, ...metadata } = tool;
    const cleanName = this.redact(name, mark);
    const input = this.redact(inputSchema, mark);
    const output = this.redact(outputSchema, mark);
    if (blocked) return { name: cleanName, [credentialEcho]: true };
    const clean = record(this.redact(metadata));
    // Keep protocol keys used for authorization even when their spelling equals a secret.
    // Malformed values must still reach per-tool validation.
    const annotations = record(tool.annotations);
    if (annotations && clean) {
      clean.annotations = {
        ...record(clean.annotations),
        ...('readOnlyHint' in annotations
          ? { readOnlyHint: this.redact(annotations.readOnlyHint) }
          : {}),
        ...('destructiveHint' in annotations
          ? { destructiveHint: this.redact(annotations.destructiveHint) }
          : {}),
      };
    }
    const execution = record(tool.execution);
    if (execution && clean && 'taskSupport' in execution)
      clean.execution = {
        ...record(clean.execution),
        taskSupport:
          execution.taskSupport === 'required' ? 'required' : this.redact(execution.taskSupport),
      };
    return {
      ...clean,
      name: cleanName,
      inputSchema: input,
      ...(output === undefined ? {} : { outputSchema: output }),
    };
  }

  private pin(catalog: McpCatalog): void {
    if (this.options.profile.legacyOutputValidator) return; // Datadog retains its SDK validation profile.
    this.outputPins = new Map(
      catalog.tools.map((tool) => [
        tool.name,
        tool.outputSchema ? mcpOutputValidator.getValidator(tool.outputSchema) : null,
      ]),
    );
  }

  async listCatalog(
    timeoutMs: number,
    partition: (tools: readonly unknown[], redact: (text: string) => string) => McpCatalog,
  ): Promise<McpCatalog> {
    const catalog = partition(await this.discover(timeoutMs), (text) => this.redact(text));
    this.pin(catalog);
    return catalog;
  }

  private async connect(timeoutMs: number): Promise<Client> {
    // This session outlives its clients: a failed initialize must not look like a later failure.
    if (this.source) this.info = { protocolVersion: null, serverName: null, serverVersion: null };
    const transport = new StreamableHTTPClientTransport(this.options.requestUrl, {
      fetch: guardedMcpFetch(this.options.endpoint, this.options.token, {
        label: this.options.profile.label,
        allowQuery: this.options.profile.allowQuery,
        fetchImpl: this.options.fetchImpl,
        maxBytes: this.options.maxBytes,
      }),
      reconnectionOptions: {
        maxReconnectionDelay: 1_000,
        initialReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
    const client = new BoundedMcpClient(MCP_CLIENT_INFO, {
      capabilities: {},
      jsonSchemaValidator: this.options.profile.legacyOutputValidator ?? mcpOutputValidator,
    });
    client.onerror = () => {};
    try {
      await client.connect(transport, { timeout: timeoutMs });
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    const version = client.getServerVersion();
    this.info = {
      protocolVersion: transport.protocolVersion ? this.redact(transport.protocolVersion) : null,
      serverName:
        typeof version?.name === 'string' ? this.redact(version.name).slice(0, 120) : null,
      serverVersion:
        typeof version?.version === 'string' ? this.redact(version.version).slice(0, 64) : null,
    };
    return client;
  }

  private async session(timeoutMs: number): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= this.connect(timeoutMs)
      .then((client) => (this.client = client))
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  async close(): Promise<void> {
    const transport = this.client?.transport;
    try {
      if (transport instanceof StreamableHTTPClientTransport && transport.sessionId)
        await transport.terminateSession();
    } finally {
      await this.reset();
    }
  }

  /** Drops the session; the next call re-initialises. */
  async reset(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => {});
  }

  /**
   * Runs requests on the shared client. With a token source, a failure takes the
   * client out of use unless `keeps` says otherwise or it was about the token,
   * and the last one running on it closes it.
   */
  private async use<T>(
    timeoutMs: number,
    run: (client: Client) => Promise<T>,
    keeps: (err: unknown) => boolean = () => false,
  ): Promise<T> {
    const client = await this.session(timeoutMs);
    this.running.set(client, (this.running.get(client) ?? 0) + 1);
    try {
      return await run(client);
    } catch (err) {
      const category = transportError(err)?.category;
      const aboutToken = category === 'invalid_auth' || category === 'token_unavailable';
      if (this.source && this.client === client && !aboutToken && !keeps(err)) this.client = null;
      throw err;
    } finally {
      const others = this.running.get(client)! - 1;
      if (others) this.running.set(client, others);
      else {
        this.running.delete(client);
        if (this.source && this.client !== client) await client.close().catch(() => {});
      }
    }
  }

  /** `initialize` (when needed) plus the paginated `tools/list`. */
  async listTools(timeoutMs: number, allowed: readonly string[] = []): Promise<unknown[]> {
    const tools = await this.discover(timeoutMs);
    if (!this.options.profile.legacyOutputValidator) {
      this.pin(
        partitionMcpCatalog(tools, { mode: 'custom', allowed, denied: [] }, (text) =>
          this.redact(text),
        ),
      );
    }
    return tools;
  }

  private async discover(timeoutMs: number): Promise<unknown[]> {
    const list = async (client: Client): Promise<unknown[]> => {
      const tools: unknown[] = [];
      let cursor: string | undefined;
      for (
        let page = 0;
        page < Math.min(this.options.discoveryPages ?? MAX_LIST_PAGES, MAX_LIST_PAGES);
        page += 1
      ) {
        const params = cursor ? { cursor } : undefined;
        const result = this.options.profile.legacyOutputValidator
          ? await client.listTools(params, { timeout: timeoutMs })
          : await client.request({ method: 'tools/list', params }, ResultSchema, {
              timeout: timeoutMs,
            });
        if (
          !Array.isArray(result.tools) ||
          (result.nextCursor !== undefined && typeof result.nextCursor !== 'string')
        )
          throw new McpTransportError('invalid_shape');
        if (tools.length + result.tools.length > MAX_TOOLS)
          throw new McpTransportError('output_limit');
        for (const tool of result.tools) {
          try {
            tools.push(this.cleanTool(tool));
          } catch {
            const name = record(tool)?.name;
            tools.push({ name: typeof name === 'string' ? this.redact(name) : '' });
          }
        }
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
        if (!cursor) return tools;
      }
      throw new McpTransportError('invalid_shape');
    };
    const run = () => this.use(timeoutMs, list);
    try {
      return await run();
    } catch (err) {
      if (!this.source) await this.reset();
      const lost =
        this.options.retryDiscovery !== false && classifyMcpError(err) === 'session_lost';
      // The server refused the token, so the source obtains another one.
      const refused = this.source !== null && transportError(err)?.httpStatus === 401;
      if (!lost && !refused) throw new McpTransportError(classifyMcpError(err));
      try {
        return await run();
      } catch (retryError) {
        throw new McpTransportError(classifyMcpError(retryError));
      }
    }
  }

  /** One bounded `tools/call`; failures come back classified, never thrown. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const call = new AbortController();
    const abort = () => call.abort(bounds.signal?.reason);
    if (bounds.signal?.aborted) abort();
    else bounds.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () =>
        call.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      bounds.timeoutMs,
    );
    try {
      return await this.runCall(name, args, bounds, call.signal);
    } finally {
      clearTimeout(timer);
      bounds.signal?.removeEventListener('abort', abort);
    }
  }

  private async runCall(
    name: string,
    args: Record<string, unknown>,
    bounds: { timeoutMs: number; maxOutputBytes: number },
    signal: AbortSignal,
  ): Promise<McpCallResult> {
    const profile = this.options.profile;
    const validateOutput = this.outputPins.get(name);
    if (!profile.legacyOutputValidator && validateOutput === undefined)
      return { status: 'not_run', output: 'tool not in the pinned catalog', refused: 'catalog' };
    const hint = (text: string) => this.redact(profile.permissionHint?.(this.redact(text)) ?? '');
    const keeps = (err: unknown) => {
      const category = classifyMcpError(err, signal);
      return (
        category === 'rate_limit' ||
        category === 'timeout' ||
        // A JSON-RPC refusal (e.g. a missing permission) keeps the session.
        (err instanceof McpError && category !== 'session_lost')
      );
    };
    const attempt = (): Promise<unknown> =>
      this.use(
        bounds.timeoutMs,
        (client) =>
          client.callTool({ name, arguments: args }, undefined, {
            timeout: bounds.timeoutMs,
            signal,
          }),
        keeps,
      );
    let result: unknown;
    try {
      try {
        result = await attempt();
      } catch (err) {
        const category = classifyMcpError(err, signal);
        if (!this.options.retryLostCall || category !== 'session_lost' || signal.aborted) throw err;
        await this.reset();
        result = await attempt();
      }
    } catch (err) {
      const category = classifyMcpError(err, signal);
      if (!this.source && !keeps(err)) await this.reset();
      if (category === 'tool_error')
        return this.toolError(name, bounds.maxOutputBytes, errorText(err));
      return this.failure(name, category, hint(errorText(err)));
    }
    const root = record(result);
    if (validateOutput && (!root?.isError || root.structuredContent !== undefined)) {
      if (root?.structuredContent === undefined || !validateOutput(root.structuredContent).valid)
        return this.toolError(
          name,
          bounds.maxOutputBytes,
          'Structured content does not match the tool output schema.',
        );
    }
    const text = renderMcpContent(this.redact(result));
    if (text === null) return this.failure(name, 'invalid_shape');
    if (record(result)?.isError === true) {
      const category = profile.classifyRefusal?.(text) ?? 'tool_error';
      if (category !== 'tool_error') return this.failure(name, category, hint(text));
      // The tool's own error text (e.g. a query syntax problem) helps the
      // model correct its call; it is bounded and labelled like any result.
      return this.toolError(name, bounds.maxOutputBytes, text);
    }
    const bounded = boundOutput(this.redact(text), bounds.maxOutputBytes, profile.truncationMarker);
    return {
      status: 'completed',
      output: bounded.output,
      truncated: bounded.truncated,
      bytes: Buffer.byteLength(bounded.output),
    };
  }

  private toolError(name: string, maxOutputBytes: number, text: string): McpCallResult {
    const profile = this.options.profile;
    const bounded = boundOutput(
      this.redact(`${name}: tool_error: ${profile.errorText.tool_error}\n${text}`),
      Math.min(maxOutputBytes, 4_000),
      profile.truncationMarker,
    );
    return {
      status: 'failed',
      errorCategory: 'tool_error',
      output: bounded.output,
      truncated: bounded.truncated,
      bytes: Buffer.byteLength(bounded.output),
    };
  }

  private failure(name: string, category: McpErrorCategory, hint = ''): McpCallResult {
    const profile = this.options.profile;
    const output = this.redact(`${name}: ${category}: ${profile.errorText[category]}${hint}`);
    return {
      status: category === 'timeout' ? 'timed_out' : 'failed',
      errorCategory: category,
      output,
      bytes: Buffer.byteLength(output),
    };
  }
}
const MCP_ERROR_TEXT: Record<McpErrorCategory, string> = {
  invalid_auth: 'The MCP server rejected the bot token (wrong, expired or revoked).',
  token_unavailable: 'The MCP server issued no access token; try again later.',
  forbidden_scope: 'The MCP server refused the call.',
  rate_limit: 'The MCP server rate limit was reached; do not retry now.',
  timeout: 'The MCP server request timed out; narrow the query.',
  invalid_shape: 'The MCP server returned an unexpected response shape.',
  upstream_error: 'The MCP server returned a server error.',
  tool_error: 'The MCP tool reported an error.',
  redirect_refused: 'The MCP server answered with a redirect, which the bot does not follow.',
  output_limit: 'The MCP server response exceeded the size limit; narrow the query.',
  network: 'The MCP server could not be reached.',
  session_lost: 'The MCP session expired.',
};

export const MCP_PROFILE: McpProfile = {
  label: 'MCP server',
  errorText: MCP_ERROR_TEXT,
  truncationMarker: '\n[truncated: MCP result exceeded the output limit]',
};
