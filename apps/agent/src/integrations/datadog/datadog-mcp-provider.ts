/**
 * Runtime-owned Datadog provider for one admin-managed instance: a read-only
 * Personal or Service Access Token (scope `mcp_read`), the readiness probe
 * (`initialize` + paginated `tools/list`), the pinned read catalog and the
 * site/endpoint/catalog/credential binding. The token stays in this process;
 * readiness exposes only categories, names, hashes and a fingerprint.
 */
import {
  DATADOG_ADAPTER,
  DATADOG_CONTRACT_VERSION,
  DatadogMcpSession,
  datadogEndpoint,
  normalizeDatadogSite,
  normalizeDatadogToolsets,
  partitionDatadogCatalog,
} from './datadog-mcp-adapter.js';
import type { McpFetch } from '../mcp/mcp-client.js';
import { McpProvider, mcpFingerprint, type McpProviderRules } from '../mcp/mcp-provider.js';
import type { DatadogRuntimeProviderStatus } from '../tools/tool-runtime-readiness.js';
import type { ReadinessRetryOptions } from '../tools/readiness-grace.js';

/** Readiness is re-probed at most this often (on /readyz). */
export const DATADOG_READINESS_REFRESH_MS = 60_000;

/** Stable, non-reversible token identity (changes only when the token is rotated). */
export function datadogCredentialFingerprint(token: string): string {
  return mcpFingerprint('support-agent-datadog-v1', token);
}

/** One admin-managed Datadog instance: site, toolsets and the read-only access token. */
export interface DatadogInstanceConfig {
  site: string;
  toolsets: string;
  token: string;
}

const DATADOG_RULES: McpProviderRules = {
  refreshMs: DATADOG_READINESS_REFRESH_MS,
  partition: partitionDatadogCatalog,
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
  constructor(
    config: DatadogInstanceConfig,
    fetchImpl?: McpFetch,
    now: () => number = Date.now,
    retry: ReadinessRetryOptions = {},
  ) {
    const { state, session, token } = datadogSetup(config, fetchImpl);
    super(state, session, token, DATADOG_RULES, now, retry);
  }
}
