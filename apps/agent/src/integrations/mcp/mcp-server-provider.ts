import { createHash } from 'node:crypto';
import { MCP_TOOL_NAME } from '../../contracts/tool-kinds.js';
import {
  MCP_ADAPTER,
  MCP_CONTRACT_VERSION,
  McpSession,
  classifyMcpError,
  mcpCatalogHash,
  partitionMcpCatalog,
  type McpCallResult,
  type McpCatalog,
  type McpErrorCategory,
  type McpFetch,
  type McpProfile,
} from './mcp-client.js';
import { McpArgumentError, validateMcpArguments } from './mcp-schema.js';
import type { McpRuntimeProviderStatus } from '../tools/tool-runtime-readiness.js';
import {
  ReadinessGrace,
  probeWithRetry,
  type ReadinessRetryOptions,
} from '../tools/readiness-grace.js';

export const MCP_READINESS_REFRESH_MS = 60_000;
const PROBE_TIMEOUT_MS = 20_000;

const MCP_ERROR_TEXT: Record<McpErrorCategory, string> = {
  invalid_auth: 'The MCP server rejected the bot token (wrong, expired or revoked).',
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

export function mcpCredentialFingerprint(token: string): string {
  return createHash('sha256').update(`support-agent-mcp-v1\0${token}`).digest('hex').slice(0, 16);
}

export interface McpInstanceConfig {
  endpoint: string;
  tools: readonly string[];
  token: string;
}

export class McpServerProvider {
  readonly state: McpRuntimeProviderStatus;
  private catalog: McpCatalog = { tools: [], excludedTools: [] };
  private readonly session: McpSession | null = null;
  private readonly token: string;
  private readonly allowed: ReadonlySet<string>;
  private checkedAtMs = 0;
  private probing: Promise<McpRuntimeProviderStatus> | null = null;
  readonly grace: ReadinessGrace;
  private readyDetail = '';

  constructor(
    config: McpInstanceConfig,
    fetchImpl?: McpFetch,
    private readonly now: () => number = Date.now,
    private readonly retry: ReadinessRetryOptions = {},
  ) {
    this.grace = new ReadinessGrace(now, retry);
    const token = config.token.trim();
    this.token = token;
    this.allowed = new Set(config.tools);
    this.state = {
      tool: 'mcp',
      enabled: true,
      ready: false,
      status: 'missing_config',
      detail: '',
      endpoint: config.endpoint,
      adapter: MCP_ADAPTER,
      contractVersion: MCP_CONTRACT_VERSION,
      protocolVersion: null,
      serverName: null,
      serverVersion: null,
      toolCatalogHash: null,
      tools: [],
      excludedTools: [],
      credentialFingerprint: null,
      checkedAt: null,
    };
    const missing: string[] = [];
    if (this.allowed.size === 0) missing.push('tools (at least one tool name)');
    if (!token) missing.push('bearer token');
    else if (/[\s\0]/.test(token) || token.length < 8) missing.push('bearer token (malformed)');
    if (missing.length) {
      this.state.detail = `the MCP server instance is incomplete: ${missing.join('; ')}`;
      return;
    }
    this.state.credentialFingerprint = mcpCredentialFingerprint(token);
    const endpoint = new URL(config.endpoint);
    this.session = new McpSession({
      requestUrl: endpoint,
      endpoint: endpoint.href,
      token,
      profile: MCP_PROFILE,
      allowHttp: endpoint.protocol === 'http:',
      fetchImpl,
    });
    this.state.status = 'error';
    this.state.detail = 'readiness has not been established yet';
  }

  secrets(): string[] {
    return this.token.length >= 4 ? [this.token] : [];
  }

  get configured(): boolean {
    return this.session !== null;
  }

  snapshotCatalog(): McpCatalog & { toolCatalogHash: string | null } {
    return { ...structuredClone(this.catalog), toolCatalogHash: this.state.toolCatalogHash };
  }

  async refresh(): Promise<McpRuntimeProviderStatus> {
    if (!this.configured) return this.state;
    this.probing ??= (async () => {
      try {
        const { category: probed, raw } = await probeWithRetry(
          async (): Promise<{ category: string | null; raw: unknown[] }> => {
            try {
              return { category: null, raw: await this.session!.listTools(PROBE_TIMEOUT_MS) };
            } catch (err) {
              return { category: classifyMcpError(err), raw: [] };
            }
          },
          (o) => o.category,
          this.retry,
        );
        let category = probed;
        if (this.grace.hold(category, this.state.ready)) {
          this.state.detail = `${this.readyDetail}${this.grace.note()}`;
          this.checkedAtMs = this.now();
          this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
          return this.state;
        }
        this.state.protocolVersion = this.session!.info.protocolVersion;
        this.state.serverName = this.session!.info.serverName;
        this.state.serverVersion = this.session!.info.serverVersion;
        let missing: string[] = [];
        if (category === null) {
          const catalog = partitionMcpCatalog(raw, {
            namePattern: MCP_TOOL_NAME,
            exclude: (name) => !this.allowed.has(name),
          });
          if (catalog.tools.length === 0) category = 'empty_catalog';
          else {
            this.catalog = catalog;
            this.state.toolCatalogHash = mcpCatalogHash(catalog);
            this.state.tools = catalog.tools.map((tool) => tool.name);
            this.state.excludedTools = catalog.excludedTools;
            missing = [...this.allowed].filter((name) => !this.state.tools.includes(name));
          }
        }
        this.state.ready = category === null;
        this.state.status = category ?? 'ready';
        if (category !== null) {
          this.catalog = { tools: [], excludedTools: [] };
          this.state.tools = [];
          this.state.excludedTools = [];
          this.state.toolCatalogHash = null;
        }
        this.state.detail =
          category === null
            ? `MCP tools available: ${this.state.tools.join(', ')}${missing.length > 0 ? `; not served: ${missing.join(', ')}` : ''}`
            : `${category} (see docs/mcp.md troubleshooting)`;
        if (category === null) this.readyDetail = this.state.detail;
        this.checkedAtMs = this.now();
        this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
        return this.state;
      } finally {
        this.probing = null;
      }
    })();
    return this.probing;
  }

  isStale(): boolean {
    return (
      this.configured &&
      this.probing === null &&
      this.now() - this.checkedAtMs >= MCP_READINESS_REFRESH_MS
    );
  }

  async call(
    name: string,
    args: unknown,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const tool = this.catalog.tools.find((entry) => entry.name === name);
    if (!this.state.ready || !this.session || !tool || !this.allowed.has(name))
      return { status: 'not_run', output: 'tool not in the pinned catalog', refused: 'catalog' };
    let validated: Record<string, unknown>;
    try {
      validated = validateMcpArguments(tool.inputSchema, args);
    } catch (err) {
      const reason = err instanceof McpArgumentError ? err.message : 'invalid arguments';
      return { status: 'not_run', output: reason, refused: reason };
    }
    const result = await this.session.callTool(name, validated, bounds);
    if (result.errorCategory === 'invalid_auth') this.checkedAtMs = 0;
    return result;
  }
}
