import { createHash } from 'node:crypto';
import { CoordinatorError } from './errors.js';

export function fail(code: string): never {
  throw new CoordinatorError(409, code);
}
/** A log-safe reason: the refusal code, or the error class with its system
 * code. Messages can carry identifiers or URLs and stay out of logs. */
export function reason(error: unknown): string {
  if (error instanceof CoordinatorError) return error.code;
  if (!(error instanceof Error)) return 'unknown';
  const stage = (error as { stage?: unknown }).stage;
  const cause = error.cause instanceof Error ? ` cause=${errorLabel(error.cause)}` : '';
  return `${typeof stage === 'string' && /^[a-z-]{1,40}$/.test(stage) ? `stage=${stage} ` : ''}${errorLabel(error)}${cause}`;
}
function errorLabel(error: Error): string {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)
    ? `${error.name}:${code}`
    : error.name;
}
export function failureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'UNKNOWN';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)) return code;
  if (error.name === 'TimeoutError') return 'TIMEOUT';
  if (error.name === 'AbortError') return 'ABORTED';
  const cause = error.cause as { code?: unknown } | undefined;
  if (typeof cause?.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(cause.code)) return cause.code;
  return error.name === 'TypeError' ? 'NETWORK' : 'ERROR';
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function atMostEvery(ms: number, run: () => Promise<void>, now = () => performance.now()) {
  let last = -Infinity;
  return async () => {
    if (now() - last < ms) return;
    await run();
    last = now();
  };
}
