import { validateDatadogArguments } from './datadog-schema.js';
import {
  DATADOG_LOG_INDEX_TOOL,
  DATADOG_LOG_QUERY_TOOLS,
  checkDatadogLogRetention,
  parseDatadogLogIndexes,
  type DatadogLogIndexRetention,
} from './datadog-retention.js';
/**
 * Runtime-owned Datadog provider for one admin-managed instance: a read-only
 * Personal or Service Access Token (scope `mcp_read`), the readiness probe
 * (`initialize` + paginated `tools/list`), the pinned read catalog and the
 * site/endpoint/catalog/credential binding. The token stays in this process;
 * readiness exposes only categories, names, hashes and a fingerprint.
 */
import {
  DATADOG_ADAPTER,
  boundDatadogOutput,
  datadogCatalogHash,
  DATADOG_CONTRACT_VERSION,
  DatadogMcpSession,
  datadogEndpoint,
  normalizeDatadogSite,
  normalizeDatadogToolsets,
  partitionDatadogCatalog,
} from './datadog-mcp-adapter.js';
import type { McpFetch, McpSession, McpCallResult } from '../mcp/mcp-client.js';
import { McpProvider, type McpProviderRules } from '../mcp/mcp-provider.js';
import type { DatadogRuntimeProviderStatus } from '../tools/tool-runtime-readiness.js';
import type { ReadinessRetryOptions } from '../tools/readiness-grace.js';
import { credentialFingerprint } from '../tools/adapter-support.js';

/** Readiness is re-probed at most this often (on /readyz). */
export const DATADOG_READINESS_REFRESH_MS = 60_000;

export const DATADOG_RETENTION_REFRESH_MS = 3_600_000;
export const DATADOG_RETENTION_RETRY_MS = 600_000;
const RETENTION_TIMEOUT_MS = 15_000;

/** Stable, non-reversible token identity (changes only when the token is rotated). */
export function datadogCredentialFingerprint(token: string): string {
  return credentialFingerprint('support-agent-datadog-v1', token);
}

/** One admin-managed Datadog instance: site, toolsets and the read-only access token. */
export interface DatadogInstanceConfig {
  site: string;
  toolsets: string;
  token: string;
}

const DATADOG_RULES: McpProviderRules = {
  refreshMs: DATADOG_READINESS_REFRESH_MS,
  requireServedTool: true,
  holdTransientFailures: true,
  partition: partitionDatadogCatalog,
  validateArguments: validateDatadogArguments,
  hash: datadogCatalogHash,
  readyDetail: (state) =>
    `read-only MCP tools available (${state.tools.length} tools, ${state.excludedTools.length} excluded)`,
  failureDetail: (category) => `${category} (see docs/datadog.md troubleshooting)`,
};

function datadogSetup(config: DatadogInstanceConfig, fetchImpl?: McpFetch) {
  let site: string | null = null;
  let siteProblem = 'site (bare site such as datadoghq.eu)';
  try {
    site = normalizeDatadogSite(config.site.trim());
  } catch (err) {
    if (err instanceof Error && /gov/.test(err.message))
      siteProblem = 'site (gov sites are not supported)';
  }
  let toolsets: string | null = null;
  try {
    toolsets = normalizeDatadogToolsets(config.toolsets.trim() || 'all');
  } catch {
    /* diagnosed below */
  }
  const token = config.token.trim();
  const state: DatadogRuntimeProviderStatus = {
    tool: 'datadog',
    enabled: true,
    ready: false,
    status: 'missing_config',
    detail: '',
    site,
    endpoint: site ? datadogEndpoint(site) : null,
    adapter: DATADOG_ADAPTER,
    contractVersion: DATADOG_CONTRACT_VERSION,
    protocolVersion: null,
    serverName: null,
    serverVersion: null,
    toolsets,
    toolCatalogHash: null,
    tools: [],
    excludedTools: [],
    credentialFingerprint: null,
    checkedAt: null,
  };
  const missing: string[] = [];
  if (!site) missing.push(siteProblem);
  if (!toolsets) missing.push('toolsets ("all" or a comma list of toolsets)');
  if (!token) missing.push('access token (PAT or SAT with scope mcp_read)');
  else if (/[\s\0]/.test(token) || token.length < 8) missing.push('access token (malformed)');
  if (missing.length) {
    state.detail = `the Datadog instance is incomplete: ${missing.join('; ')}`;
    return { state, session: null, token };
  }
  state.credentialFingerprint = datadogCredentialFingerprint(token);
  state.status = 'error';
  state.detail = 'readiness has not been established yet';
  return {
    state,
    session: new DatadogMcpSession({ site: site!, toolsets: toolsets!, token, fetchImpl }),
    token,
  };
}

export class DatadogMcpProvider extends McpProvider<DatadogRuntimeProviderStatus> {
  private retention: { indexes: DatadogLogIndexRetention[] | null; atMs: number } | null = null;
  private retentionLoading: Promise<DatadogLogIndexRetention[] | null> | null = null;

  constructor(
    config: DatadogInstanceConfig,
    fetchImpl?: McpFetch,
    now: () => number = Date.now,
    retry: ReadinessRetryOptions = {},
  ) {
    const { state, session, token } = datadogSetup(config, fetchImpl);
    super(state, session, token, DATADOG_RULES, now, retry);
  }
  protected override async execute(
    session: McpSession,
    name: string,
    validated: Record<string, unknown>,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<McpCallResult> {
    const indexes = DATADOG_LOG_QUERY_TOOLS.has(name) ? await this.logIndexes() : null;
    const retention = indexes ? checkDatadogLogRetention(validated, indexes, this.now()) : null;
    if (retention?.kind === 'expired') {
      const { output } = boundDatadogOutput(
        `${name}: outside_retention: ${retention.detail}`,
        bounds.maxOutputBytes,
      );
      return { status: 'not_run', output, refused: 'outside_retention' };
    }
    const note = retention?.kind === 'partial' ? retention.note + '\n' : '';
    const prefix = Buffer.byteLength(note) <= bounds.maxOutputBytes / 4 ? note : '';
    const prefixBytes = Buffer.byteLength(prefix);
    const result = await session.callTool(name, validated, {
      ...bounds,
      maxOutputBytes: bounds.maxOutputBytes - prefixBytes,
    });
    if (!prefix || result.status !== 'completed') return result;
    return {
      ...result,
      output: `${prefix}${result.output}`,
      bytes: (result.bytes ?? Buffer.byteLength(result.output)) + prefixBytes,
    };
  }

  private async logIndexes(): Promise<DatadogLogIndexRetention[] | null> {
    if (!this.session || !this.catalog.tools.some((entry) => entry.name === DATADOG_LOG_INDEX_TOOL))
      return null;
    const cached = this.retention;
    if (
      cached &&
      this.now() - cached.atMs <
        (cached.indexes ? DATADOG_RETENTION_REFRESH_MS : DATADOG_RETENTION_RETRY_MS)
    )
      return cached.indexes;
    this.retentionLoading ??= this.loadLogIndexes(this.session).finally(() => {
      this.retentionLoading = null;
    });
    return this.retentionLoading;
  }

  private async loadLogIndexes(session: McpSession): Promise<DatadogLogIndexRetention[] | null> {
    const result = await session.callTool(
      DATADOG_LOG_INDEX_TOOL,
      { telemetry: { intent: 'Read log index retention before a log query' } },
      { timeoutMs: RETENTION_TIMEOUT_MS, maxOutputBytes: 200_000 },
    );
    const indexes =
      result.status === 'completed' && !result.truncated
        ? parseDatadogLogIndexes(result.output)
        : null;
    this.retention = { indexes, atMs: this.now() };
    return indexes;
  }
}
