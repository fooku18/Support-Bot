/**
 * The worker's startup rules. `main.ts` runs them before it listens, and
 * `admin-cli config-check --role code-mode` runs exactly the same function.
 * Errors name variables, never values.
 */
import { FORBIDDEN_CLI_RUNTIME_ENV } from '../../tool-runtime/src/forbidden-env.js';
import { CODE_MODE_DEFAULT_MAX_CONCURRENT, CODE_MODE_DEFAULT_PORT } from './protocol.js';

/** A startup refusal whose message holds no value and may be printed. */
export class CodeModeConfigurationError extends Error {
  override name = 'CodeModeConfigurationError';
}

/** Credentials and service settings of the other roles, by exact name. */
const FORBIDDEN_NAMES = new Set([
  ...FORBIDDEN_CLI_RUNTIME_ENV,
  'SERVICE_TOKEN',
  'CLI_RUNTIME_TOKEN',
  'WEB_RUNTIME_TOKEN',
]);
/** Settings families of the agent, admin, Slack, model and tool services. */
const FORBIDDEN_PREFIXES = [
  'ADMIN_',
  'NATIVE_PG_',
  'SLACK_',
  'CLI_RUNTIME_',
  'WEB_RUNTIME_',
  'MODEL_',
];
/** Any name that looks like a credential or a file holding one. */
const FORBIDDEN_PATTERNS = [
  /^NATIVE_.*_API_KEY(?:_FILE)?$/,
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS?)(?:_FILE|_PATH)?$/,
];

/** Names of credential and service variables set in `env`, sorted. */
export function forbiddenCodeModeEnv(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => (env[name] ?? '').length > 0)
    .filter(
      (name) =>
        FORBIDDEN_NAMES.has(name) ||
        FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
        FORBIDDEN_PATTERNS.some((pattern) => pattern.test(name.toUpperCase())),
    )
    .sort();
}

/** isolated-vm crashes the process when it creates an isolate on Node 20+
 * without `--no-node-snapshot`; refuse to start instead. */
export function assertCodeModeRuntime(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS ?? '',
): void {
  if (execArgv.includes('--no-node-snapshot')) return;
  if (nodeOptions.split(/\s+/).includes('--no-node-snapshot')) return;
  throw new CodeModeConfigurationError(
    'Code Mode needs Node started with --no-node-snapshot (set NODE_OPTIONS=--no-node-snapshot).',
  );
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
  fallback: number,
  meaning: string,
): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return fallback;
  const value = /^\d{1,5}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max))
    throw new CodeModeConfigurationError(`${name} must be ${meaning} from ${min} to ${max}`);
  return value;
}

export interface CodeModeWorkerConfiguration {
  /** `CODE_MODE_PORT`, default 9885. */
  port: number;
  /** `CODE_MODE_MAX_CONCURRENT`, default 8: scripts at once; more are refused. */
  maxConcurrent: number;
}

/** Everything the worker validates before it starts. */
export function codeModeWorkerConfiguration(
  env: NodeJS.ProcessEnv,
  execArgv: readonly string[] = process.execArgv,
): CodeModeWorkerConfiguration {
  const present = forbiddenCodeModeEnv(env);
  if (present.length > 0)
    throw new CodeModeConfigurationError(
      `the code-mode worker must not receive credentials or service settings (${present.join(',')})`,
    );
  assertCodeModeRuntime(execArgv, env.NODE_OPTIONS ?? '');
  return {
    port: integer(env, 'CODE_MODE_PORT', 1, 65535, CODE_MODE_DEFAULT_PORT, 'a TCP port'),
    maxConcurrent: integer(
      env,
      'CODE_MODE_MAX_CONCURRENT',
      1,
      64,
      CODE_MODE_DEFAULT_MAX_CONCURRENT,
      'an integer',
    ),
  };
}
