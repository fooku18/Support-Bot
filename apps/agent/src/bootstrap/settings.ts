/**
 * The plain value rules every startup setting shares (`configuration.ts`,
 * `sandbox-configuration.ts`, the admin-cli entries). No value is printed.
 */
import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';

/** `CODING_WORKSPACE_TTL_DAYS` when unset. */
export const DEFAULT_WORKSPACE_TTL_DAYS = 7;

/** A value startup treats as unset (`required()` in application.ts). */
export const PLACEHOLDER = /^(<|placeholder|change-?me)/i;

export function setting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function choice<T extends string>(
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

export function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = setting(env, name);
  if (value === undefined) return fallback;
  const parsed = /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new RuntimeConfigurationError(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

export function serviceUrl(value: string, name = 'CLI_RUNTIME_URL') {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeConfigurationError(`${name} must be an http(s) origin`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new RuntimeConfigurationError(`${name} must be an http(s) origin`);
  return url.origin;
}

/** A required setting: present and not a placeholder. */
export function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = setting(env, name);
  if (value === undefined || PLACEHOLDER.test(value))
    throw new RuntimeConfigurationError(`${name} required`);
  return value;
}
