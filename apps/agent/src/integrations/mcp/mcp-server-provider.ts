import { MCP_TOOL_NAME } from '../../contracts/tool-kinds.js';
import {
  MCP_ADAPTER,
  MCP_CONTRACT_VERSION,
  McpSession,
  partitionMcpCatalog,
  type McpErrorCategory,
  type McpFetch,
  type McpProfile,
} from './mcp-client.js';
import { McpProvider, mcpFingerprint } from './mcp-provider.js';
import type { McpRuntimeProviderStatus } from '../tools/tool-runtime-readiness.js';
import type { ReadinessRetryOptions } from '../tools/readiness-grace.js';

export const MCP_READINESS_REFRESH_MS = 60_000;
export const MCP_MAX_SCHEMA_BYTES = 4_000;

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
  return mcpFingerprint('support-agent-mcp-v1', token);
}

export interface McpInstanceConfig {
  endpoint: string;
  tools: readonly string[];
  token: string;
}

function mcpSetup(config: McpInstanceConfig, fetchImpl?: McpFetch) {
  const token = config.token.trim();
  const state: McpRuntimeProviderStatus = {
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
  if (config.tools.length === 0) missing.push('tools (at least one tool name)');
  if (!token) missing.push('bearer token');
  else if (/[\s\0]/.test(token) || token.length < 8) missing.push('bearer token (malformed)');
  if (missing.length) {
    state.detail = `the MCP server instance is incomplete: ${missing.join('; ')}`;
    return { state, session: null, token };
  }
  state.credentialFingerprint = mcpCredentialFingerprint(token);
  state.status = 'error';
  state.detail = 'readiness has not been established yet';
  const endpoint = new URL(config.endpoint);
  const session = new McpSession({
    requestUrl: endpoint,
    endpoint: endpoint.href,
    token,
    profile: MCP_PROFILE,
    allowHttp: endpoint.protocol === 'http:',
    fetchImpl,
  });
  return { state, session, token };
}

export class McpServerProvider extends McpProvider<McpRuntimeProviderStatus> {
  constructor(
    config: McpInstanceConfig,
    fetchImpl?: McpFetch,
    now: () => number = Date.now,
    retry: ReadinessRetryOptions = {},
  ) {
    const { state, session, token } = mcpSetup(config, fetchImpl);
    const allowed = new Set(config.tools);
    super(
      state,
      session,
      token,
      {
        refreshMs: MCP_READINESS_REFRESH_MS,
        partition: (raw) =>
          partitionMcpCatalog(raw, {
            namePattern: MCP_TOOL_NAME,
            exclude: (name) => !allowed.has(name),
            maxSchemaBytes: MCP_MAX_SCHEMA_BYTES,
          }),
        readyDetail: (current) => {
          const missing = [...allowed].filter((name) => !current.tools.includes(name));
          return `MCP tools available: ${current.tools.join(', ')}${missing.length > 0 ? `; not served: ${missing.join(', ')}` : ''}`;
        },
        failureDetail: (category) => `${category} (see docs/mcp.md troubleshooting)`,
      },
      now,
      retry,
    );
  }
}
