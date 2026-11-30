/**
 * The CLI runtime's startup configuration rules. The server runs them before
 * it starts, and `admin-cli config-check --role cli-runtime` runs exactly the
 * same function, without network access.
 */
import { MODEL_SETTING_NAMES } from './generated/model-catalog.js';
import { hostAllowlist } from '../../agent/src/integrations/tools/tool-instances.js';
import { CLI_RUNTIME_KINDS, normalizeMcpEndpoint } from '../../agent/src/contracts/tool-kinds.js';
import { egressProxyUrlFromEnv } from '../../agent/src/infrastructure/outbound.js';

/** Kinds this runtime serves. */
export type CliRuntimeKind = (typeof CLI_RUNTIME_KINDS)[number];

/** Kinds whose hosts the operator admits through an egress allowlist (Slack's and Optimizely's hosts are fixed). */
export type AdmittedKind = Exclude<CliRuntimeKind, 'slack' | 'optimizely' | 'mcp'>;
export type AdmittedHosts = Record<AdmittedKind, ReadonlySet<string>>;

/**
 * Controller, Slack and model provider credentials must never reach the CLI runtime's
 * environment. (A Slack tool instance's bot token is read per instance from
 * the admin service and held in memory only.)
 */
export const FORBIDDEN_CLI_RUNTIME_ENV = [
  'SERVICE_TOKEN',
  'SUPPORT_AGENT_SERVICE_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  ...MODEL_SETTING_NAMES,
  'NATIVE_WEB_FETCH_API_KEY',
  'NATIVE_WEB_FETCH_API_KEY_FILE',
  'OPENAI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'EXECUTOR_TOKEN',
  'CLI_RUNTIME_TOKEN_SENDER',
];

export function assertCliRuntimeEnvClean(env: NodeJS.ProcessEnv = process.env): void {
  const present = FORBIDDEN_CLI_RUNTIME_ENV.filter((name) => (env[name] ?? '').length > 0);
  if (present.length > 0) {
    throw new Error(`CLI runtime must not receive controller credentials (${present.join(',')})`);
  }
  if ((env.CLI_RUNTIME_TOKEN ?? '').trim().length === 0) {
    throw new Error('CLI_RUNTIME_TOKEN is required');
  }
}

export function admittedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): AdmittedHosts {
  return {
    gitlab: hostAllowlist(env.GITLAB_HOSTS),
    atlassian: hostAllowlist(env.ATLASSIAN_SITES),
    datadog: hostAllowlist(env.DATADOG_SITES),
    cloudflare: hostAllowlist(env.CLOUDFLARE_HOSTS),
  };
}

export function mcpEndpointsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const endpoints = new Set<string>();
  for (const entry of (env.MCP_ENDPOINTS ?? '').split(',')) {
    if (entry.trim() === '') continue;
    try {
      endpoints.add(normalizeMcpEndpoint(entry));
    } catch (err) {
      throw new Error(
        `MCP_ENDPOINTS: ${err instanceof Error ? err.message.replace(/^settings\.endpoint /, 'each entry ') : 'invalid entry'}`,
        { cause: err },
      );
    }
  }
  return endpoints;
}

/** Listening port (`CLI_RUNTIME_PORT`, default 9877): a TCP port, 1–65535. */
export function cliRuntimePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLI_RUNTIME_PORT ?? '').trim();
  if (raw === '') return 9877;
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1 && port <= 65535))
    throw new Error('CLI_RUNTIME_PORT must be a TCP port from 1 to 65535');
  return port;
}

/** Everything the server validates before it starts. */
export function cliRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): {
  admitted: AdmittedHosts;
  mcpEndpoints: ReadonlySet<string>;
  port: number;
  /** `EGRESS_PROXY_URL`, validated; undefined is direct. */
  proxyUrl: string | undefined;
} {
  assertCliRuntimeEnvClean(env);
  return {
    admitted: admittedHostsFromEnv(env),
    mcpEndpoints: mcpEndpointsFromEnv(env),
    port: cliRuntimePort(env),
    proxyUrl: egressProxyUrlFromEnv(env),
  };
}
