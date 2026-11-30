/**
 * The agent's startup configuration rules that need no database, network or
 * secret value. Startup runs them before it connects to anything, and
 * `admin-cli config-check --role agent` runs exactly the same function, so a
 * configuration the check accepts is one startup accepts.
 *
 * Coding has its own switches, all off by default. An enabling value without
 * its prerequisite, or one whose feature this release doesn't have yet, is a
 * configuration error. Plain coding settings are ignored while coding is off.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';

export const CODING_MODES = ['off', 'explore', 'sandbox'] as const;
export type CodingMode = (typeof CODING_MODES)[number];

/** Features this release does not have yet (sandbox B2, publish B3, babysit C). */
const UNAVAILABLE = {
  sandbox: 'CODING_MODE=sandbox is not available in this release',
  publish: 'CODING_PUBLISH=on is not available in this release',
  ciFix: 'CI_FIX_MAX_ATTEMPTS above 0 is not available in this release',
} as const;

export const DEFAULT_WORKSPACE_TTL_DAYS = 7;

/** A value startup treats as unset (`required()` in application.ts). */
export const PLACEHOLDER = /^(<|placeholder|change-?me)/i;

export type CodingConfiguration =
  | { mode: 'off' }
  | {
      mode: 'explore';
      /** Absolute directory on a persistent volume (`NATIVE_CODING_STORE`). */
      storageDir: string;
      workspaceTtlDays: number;
    };

export interface AgentConfiguration {
  /** CLI runtime service, required for coding; both or neither. */
  cli: { url: string; token: string } | undefined;
  /**
   * `ADMIN_CODING_SECRET_TOKEN`: sent on the agent's GitLab credential reads,
   * so the admin service can release GitLab credentials (and only those) to
   * the agent while it requires `ADMIN_SECRET_TOKEN` for tool secrets.
   */
  adminCodingToken: string | undefined;
  coding: CodingConfiguration;
}

function setting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function choice<T extends string>(
  env: NodeJS.ProcessEnv,
  name: string,
  values: readonly T[],
  fallback: T,
): T {
  const value = setting(env, name);
  if (value === undefined) return fallback;
  if (!(values as readonly string[]).includes(value))
    throw new RuntimeConfigurationError(`${name} must be one of ${values.join(', ')}`);
  return value as T;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = setting(env, name);
  if (value === undefined) return fallback;
  const parsed = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new RuntimeConfigurationError(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

/** `NATIVE_CODING_STORE`: absolute; online also an existing, writable, real directory. */
function codingStore(env: NodeJS.ProcessEnv, mode: CodingMode, offline: boolean): string {
  const dir = setting(env, 'NATIVE_CODING_STORE');
  if (dir === undefined)
    throw new RuntimeConfigurationError(`CODING_MODE=${mode} requires NATIVE_CODING_STORE`);
  if (!path.isAbsolute(dir))
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be an absolute path');
  if (offline) return dir;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be a writable directory');
  }
  if (!stat.isDirectory())
    throw new RuntimeConfigurationError('NATIVE_CODING_STORE must be a writable directory');
  return dir;
}

/**
 * Validates the coding switches and their prerequisites. `offline` skips only
 * the store's filesystem check (for `config-check --offline`).
 */
export function codingConfiguration(
  env: NodeJS.ProcessEnv,
  options: { offline?: boolean; cli?: boolean } = {},
): CodingConfiguration {
  const mode = choice(env, 'CODING_MODE', CODING_MODES, 'off');
  const publish = choice(env, 'CODING_PUBLISH', ['off', 'on'] as const, 'off');
  const ciFix = integer(env, 'CI_FIX_MAX_ATTEMPTS', 0, 10, 0);
  if (publish === 'on' && mode !== 'sandbox')
    throw new RuntimeConfigurationError('CODING_PUBLISH=on requires CODING_MODE=sandbox');
  if (ciFix > 0 && publish !== 'on')
    throw new RuntimeConfigurationError('CI_FIX_MAX_ATTEMPTS above 0 requires CODING_PUBLISH=on');
  if (mode === 'sandbox') throw new RuntimeConfigurationError(UNAVAILABLE.sandbox);
  if (publish === 'on') throw new RuntimeConfigurationError(UNAVAILABLE.publish);
  if (ciFix > 0) throw new RuntimeConfigurationError(UNAVAILABLE.ciFix);
  if (mode === 'off') return { mode };
  if (!options.cli)
    throw new RuntimeConfigurationError(
      `CODING_MODE=${mode} requires CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN`,
    );
  return {
    mode,
    storageDir: codingStore(env, mode, options.offline === true),
    workspaceTtlDays: integer(env, 'CODING_WORKSPACE_TTL_DAYS', 1, 365, DEFAULT_WORKSPACE_TTL_DAYS),
  };
}

function serviceUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeConfigurationError('CLI_RUNTIME_URL must be an http(s) origin');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new RuntimeConfigurationError('CLI_RUNTIME_URL must be an http(s) origin');
  return url.origin;
}

/** The configuration rules startup and `config-check --role agent` share. */
export function agentConfiguration(
  env: NodeJS.ProcessEnv,
  options: { offline?: boolean } = {},
): AgentConfiguration {
  const url = setting(env, 'CLI_RUNTIME_URL');
  const token = setting(env, 'CLI_RUNTIME_TOKEN');
  if (Boolean(url) !== Boolean(token))
    throw new RuntimeConfigurationError(
      'CLI_RUNTIME_URL and CLI_RUNTIME_TOKEN must be configured together',
    );
  // Same placeholder rule as every other required startup value.
  for (const [name, value] of [
    ['CLI_RUNTIME_URL', url],
    ['CLI_RUNTIME_TOKEN', token],
  ] as const)
    if (value !== undefined && PLACEHOLDER.test(value))
      throw new RuntimeConfigurationError(`${name} required`);
  const adminCodingToken = setting(env, 'ADMIN_CODING_SECRET_TOKEN');
  if (adminCodingToken !== undefined && PLACEHOLDER.test(adminCodingToken))
    throw new RuntimeConfigurationError('ADMIN_CODING_SECRET_TOKEN required');
  const cli = url && token ? { url: serviceUrl(url), token } : undefined;
  const coding = codingConfiguration(env, { ...options, cli: cli !== undefined });
  // ADMIN_SECRET_TOKEN unlocks every tool credential; it stays with the CLI
  // runtime. A coding agent that holds it would bypass the GitLab-only rule.
  if (coding.mode !== 'off' && setting(env, 'ADMIN_SECRET_TOKEN') !== undefined)
    throw new RuntimeConfigurationError(
      'ADMIN_SECRET_TOKEN must not be set for the agent; coding uses ADMIN_CODING_SECRET_TOKEN',
    );
  return { cli, adminCodingToken, coding };
}
