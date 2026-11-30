import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { canonicalJson, mcpOutputValidator } from './mcp-schema.js';

export const MCP_ADAPTER = 'mcp-http-v1';
export const MCP_CONTRACT_VERSION = 'mcp-read-v1';
export const MCP_RESPONSE_MAX_BYTES = 4_000_000;
export const MCP_CLIENT_INFO = { name: 'support-agent-cli-runtime', version: '1.0.0' };

export type McpErrorCategory =
  | 'invalid_auth'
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

const callSignal = new AsyncLocalStorage<AbortSignal>();

function capBody(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let total = 0;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.error(new McpTransportError('output_limit'));
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * The only fetch the MCP transport may use: the endpoint's exact origin and
 * path, the bearer token attached here and nowhere else, no redirects, no
 * standing GET stream (answered locally with 405, which the transport
 * treats as "no server stream"), and a byte cap on every response body.
 */
export function guardedMcpFetch(
  endpoint: string,
  token: string,
  options: { label: string; maxBytes?: number; fetchImpl?: McpFetch; allowHttp?: boolean },
): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const pinned = new URL(endpoint);
  const doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const maxBytes = options.maxBytes ?? MCP_RESPONSE_MAX_BYTES;
  const protocols = options.allowHttp === true ? ['https:', 'http:'] : ['https:'];
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (
      !protocols.includes(url.protocol) ||
      url.origin !== pinned.origin ||
      url.pathname !== pinned.pathname ||
      url.username ||
      url.password
    )
      throw new Error(`${options.label} request outside the pinned MCP endpoint`);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') return new Response(null, { status: 405 });
    if (method !== 'POST' && method !== 'DELETE')
      throw new Error(`${options.label} request method outside the MCP transport`);
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    const call = callSignal.getStore();
    const signal =
      call && init.signal ? AbortSignal.any([init.signal, call]) : (call ?? init.signal);
    let response: Response;
    try {
      response = await doFetch(url, { ...init, headers, signal, redirect: 'manual' });
    } catch (err) {
      if (err instanceof McpTransportError) throw err;
      throw new McpTransportError(signal?.aborted ? 'timeout' : 'network');
    }
    if (response.status === 0 || response.type === 'opaqueredirect')
      throw new McpTransportError('redirect_refused');
    const category = classifyMcpHttp(response.status);
    // A session-less DELETE may answer 404/405; neither is a call failure.
    if (method === 'DELETE' && category !== null) return new Response(null, { status: 405 });
    if (category !== null) {
      await response.body?.cancel().catch(() => {});
      throw new McpTransportError(category, response.status);
    }
    if (!response.body) return response;
    return new Response(capBody(response.body, maxBytes), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/** Maps anything the MCP client throws to a category (never its message). */
export function classifyMcpError(err: unknown, signal?: AbortSignal): McpErrorCategory {
  let cause: unknown = err;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    if (cause instanceof McpTransportError) return cause.category;
    cause = (cause as { cause?: unknown }).cause;
  }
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
}
export interface McpCatalog {
  tools: McpCatalogTool[];
  /** Upstream names filtered out as mutating or unregistrable. */
  excludedTools: string[];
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
export function partitionMcpCatalog(
  rawTools: readonly unknown[],
  rules: {
    namePattern: RegExp;
    exclude(name: string, readOnly: boolean): boolean;
    maxSchemaBytes?: number;
  },
): McpCatalog {
  const tools: McpCatalogTool[] = [];
  const excluded = new Set<string>();
  const seen = new Set<string>();
  for (const raw of rawTools) {
    const tool = record(raw);
    const name = typeof tool?.name === 'string' ? tool.name : '';
    const label = name.slice(0, 64).replace(/[^A-Za-z0-9_-]/g, '?') || '(unnamed)';
    const schema = record(tool?.inputSchema);
    const readOnly = record(tool?.annotations)?.readOnlyHint === true;
    if (
      !rules.namePattern.test(name) ||
      seen.has(name) ||
      !schema ||
      schema.type !== 'object' ||
      Buffer.byteLength(JSON.stringify(schema)) > (rules.maxSchemaBytes ?? MAX_SCHEMA_BYTES) ||
      rules.exclude(name, readOnly)
    ) {
      excluded.add(label);
      continue;
    }
    seen.add(name);
    const description = typeof tool?.description === 'string' ? tool.description : '';
    tools.push({
      name,
      description: description.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_CHARS),
      inputSchema: schema,
    });
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { tools, excludedTools: [...excluded].sort() };
}

/** Stable hash of the pinned catalog: names, descriptions, schemas and exclusions. */
export function mcpCatalogHash(catalog: McpCatalog): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalJson(catalog)))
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

/** Bounds the model-facing text; truncation is always marked. */
export function boundMcpOutput(
  text: string,
  maxOutputBytes: number,
  marker: string,
): { output: string; truncated: boolean } {
  const bound = Math.max(256, maxOutputBytes);
  if (Buffer.byteLength(text) <= bound) return { output: text, truncated: false };
  let out = Buffer.from(text)
    .subarray(0, bound - Buffer.byteLength(marker))
    .toString('utf8');
  while (Buffer.byteLength(out) + Buffer.byteLength(marker) > bound) out = out.slice(0, -1);
  return { output: `${out}${marker}`, truncated: true };
}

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
  token: string;
  profile: McpProfile;
  allowHttp?: boolean;
  fetchImpl?: McpFetch;
  maxBytes?: number;
}

/**
 * One long-lived MCP session per runtime process. Re-initialised lazily
 * after session loss, 401/403, or a transport failure; a lost session is
 * retried once for reads (idempotent), never on 429.
 */
export class McpSession {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  info: McpServerInfo = { protocolVersion: null, serverName: null, serverVersion: null };

  constructor(private readonly options: McpSessionOptions) {}

  private async connect(timeoutMs: number): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(this.options.requestUrl, {
      fetch: guardedMcpFetch(this.options.endpoint, this.options.token, {
        label: this.options.profile.label,
        fetchImpl: this.options.fetchImpl,
        maxBytes: this.options.maxBytes,
        allowHttp: this.options.allowHttp,
      }),
      reconnectionOptions: {
        maxReconnectionDelay: 1_000,
        initialReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
    const client = new Client(MCP_CLIENT_INFO, {
      capabilities: {},
      jsonSchemaValidator: mcpOutputValidator,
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
      protocolVersion:
        (transport as unknown as { protocolVersion?: string }).protocolVersion ?? null,
      serverName: typeof version?.name === 'string' ? version.name.slice(0, 120) : null,
      serverVersion: typeof version?.version === 'string' ? version.version.slice(0, 64) : null,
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

  /** Drops the session; the next call re-initialises. */
  async reset(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close().catch(() => {});
  }

  /** `initialize` (when needed) plus the paginated `tools/list`. */
  async listTools(timeoutMs: number): Promise<unknown[]> {
    const run = async (): Promise<unknown[]> => {
      const client = await this.session(timeoutMs);
      const tools: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const result = await client.listTools(cursor ? { cursor } : undefined, {
          timeout: timeoutMs,
        });
        tools.push(...result.tools);
        if (tools.length > MAX_TOOLS) throw new McpTransportError('output_limit');
        cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
        if (!cursor) return tools;
      }
      throw new McpTransportError('invalid_shape');
    };
    try {
      return await run();
    } catch (err) {
      await this.reset();
      if (classifyMcpError(err) !== 'session_lost') throw err;
      return run();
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
    const hint = (text: string) => profile.permissionHint?.(text) ?? '';
    const attempt = async (): Promise<unknown> => {
      const client = await this.session(bounds.timeoutMs);
      return callSignal.run(signal, () =>
        client.callTool({ name, arguments: args }, undefined, {
          timeout: bounds.timeoutMs,
          signal,
        }),
      );
    };
    let result: unknown;
    try {
      try {
        result = await attempt();
      } catch (err) {
        const category = classifyMcpError(err, signal);
        if (category !== 'session_lost' || signal.aborted) throw err;
        await this.reset();
        result = await attempt();
      }
    } catch (err) {
      const category = classifyMcpError(err, signal);
      if (
        category !== 'rate_limit' &&
        category !== 'timeout' &&
        // A JSON-RPC refusal (e.g. a missing permission) keeps the session.
        !(err instanceof McpError && category !== 'session_lost')
      )
        await this.reset();
      if (category === 'tool_error')
        return mcpToolError(profile, name, errorText(err), bounds.maxOutputBytes);
      return mcpFailure(profile, name, category, hint(errorText(err)));
    }
    const text = renderMcpContent(result);
    if (text === null) return mcpFailure(profile, name, 'invalid_shape');
    if (record(result)?.isError === true) {
      const category = profile.classifyRefusal?.(text) ?? 'tool_error';
      if (category !== 'tool_error') return mcpFailure(profile, name, category, hint(text));
      // The tool's own error text (e.g. a query syntax problem) helps the
      // model correct its call; it is bounded and labelled like any result.
      return mcpToolError(profile, name, text, bounds.maxOutputBytes);
    }
    const bounded = boundMcpOutput(text, bounds.maxOutputBytes, profile.truncationMarker);
    return {
      status: 'completed',
      output: bounded.output,
      truncated: bounded.truncated,
      bytes: Buffer.byteLength(bounded.output),
    };
  }
}

function mcpToolError(
  profile: McpProfile,
  name: string,
  text: string,
  maxOutputBytes: number,
): McpCallResult {
  const bounded = boundMcpOutput(
    `${name}: tool_error: ${profile.errorText.tool_error}\n${text}`,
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

export function mcpFailure(
  profile: McpProfile,
  name: string,
  category: McpErrorCategory,
  hint = '',
): McpCallResult {
  const output = `${name}: ${category}: ${profile.errorText[category]}${hint}`;
  return {
    status: category === 'timeout' ? 'timed_out' : 'failed',
    errorCategory: category,
    output,
    bytes: Buffer.byteLength(output),
  };
}
