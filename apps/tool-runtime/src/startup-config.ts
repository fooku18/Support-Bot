/**
 * The CLI runtime's startup configuration rules. The server runs them before
 * it starts, and `admin-cli config-check --role cli-runtime` runs exactly the
 * same function, without network access.
 */
import { MODEL_SETTING_NAMES } from './generated/model-catalog.js';
import { hostAllowlist } from '../../agent/src/integrations/tools/tool-instances.js';
import { CLI_RUNTIME_KINDS } from '../../agent/src/contracts/tool-kinds.js';

/** Kinds this runtime serves. */
export type CliRuntimeKind = (typeof CLI_RUNTIME_KINDS)[number];

/** Kinds whose hosts the operator admits through an egress allowlist (Slack's and Optimizely's hosts are fixed). */
export type AdmittedKind = Exclude<CliRuntimeKind, 'slack' | 'optimizely'>;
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

/** Listening port (`CLI_RUNTIME_PORT`, default 9877). */
export function cliRuntimePort(env: NodeJS.ProcessEnv = process.env): number {
  return Number.parseInt((env.CLI_RUNTIME_PORT ?? '9877').trim(), 10) || 9877;
}

/** Everything the server validates before it starts. */
export function cliRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): {
  admitted: AdmittedHosts;
  port: number;
} {
  assertCliRuntimeEnvClean(env);
  return { admitted: admittedHostsFromEnv(env), port: cliRuntimePort(env) };
}
