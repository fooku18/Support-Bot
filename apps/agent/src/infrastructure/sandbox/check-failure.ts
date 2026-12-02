/** A failed `sandbox-check` step and the text it may report (both levels). */
import { SandboxError } from './provider.js';

/** A failed step with the data it gathered. */
export class StepFailure extends Error {
  constructor(
    message: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Text from a command or an error, safe to report: bounded, URL credentials masked. */
export function safeText(text: string, limit = 300): string {
  const masked = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@').trim();
  return masked.length > limit ? `…${masked.slice(-limit)}` : masked;
}

/** An error's message, safe to report. */
export function errorText(error: unknown): string {
  if (error instanceof StepFailure || error instanceof SandboxError)
    return safeText(error.message, 500);
  return safeText(error instanceof Error ? error.message : String(error), 500);
}
