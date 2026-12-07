import { RuntimeConfigurationError } from '../infrastructure/configuration-error.js';
import { isModelEffort, validOutputCap, type CatalogEntry } from '../contracts/model-catalog.js';

export const DEFAULT_LENGTH_RETRIES = 2;

export function lengthRetries(raw?: string) {
  if (raw === undefined || raw === '') return DEFAULT_LENGTH_RETRIES;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new RuntimeConfigurationError('Invalid NATIVE_LENGTH_RETRIES');
  return Number(raw);
}

export const DEFAULT_OUTPUT_TOKENS = 32_000;
type WorkMode = 'answer' | 'explore' | 'sandbox' | 'review';
export type OutputCaps = Record<WorkMode, number>;

export function configuredOutputCaps(env: Record<string, string | undefined>): OutputCaps {
  function cap(mode: WorkMode) {
    const name = `NATIVE_OUTPUT_TOKENS_${mode.toUpperCase()}`;
    const raw = env[name];
    if (!raw) return DEFAULT_OUTPUT_TOKENS;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !validOutputCap(value))
      throw new RuntimeConfigurationError(`Invalid ${name}`);
    return value;
  }
  // Reserved for a qualified Gemini wire mapping. Channel effort stays authoritative.
  const effort = env.NATIVE_DEFAULT_CODING_EFFORT;
  if (effort && !isModelEffort(effort))
    throw new RuntimeConfigurationError('Invalid NATIVE_DEFAULT_CODING_EFFORT');
  return {
    answer: cap('answer'),
    explore: cap('explore'),
    sandbox: cap('sandbox'),
    review: cap('review'),
  };
}

export function outputBudget(
  limits: { outputTokens: number; outputCaps?: OutputCaps },
  mode: WorkMode,
  model: Pick<CatalogEntry, 'maxOutputTokens'>,
) {
  const modeCap = limits.outputCaps?.[mode] ?? limits.outputTokens;
  const outputTokens = Math.min(modeCap, model.maxOutputTokens ?? modeCap);
  return { outputTokens, source: outputTokens < modeCap ? 'model' : mode };
}
