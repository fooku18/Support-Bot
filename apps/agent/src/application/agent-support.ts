import { createHash } from 'node:crypto';
import { CoordinatorError, mastraErrorId, refusalCode } from './errors.js';

export const MAX_REQUEST_CHARS = 200_000;

export function fail(code: string): never {
  throw new CoordinatorError(409, code);
}
/** A log-safe reason: the refusal code, or the error class with its system
 * code. Messages can carry identifiers or URLs and stay out of logs. */
export function reason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const refusal = refusalCode(error);
  if (refusal) return refusal;
  const stage = (error as { stage?: unknown }).stage;
  const cause = error.cause instanceof Error ? ` cause=${errorLabel(error.cause)}` : '';
  return `${typeof stage === 'string' && /^[a-z-]{1,40}$/.test(stage) ? `stage=${stage} ` : ''}${errorLabel(error)}${cause}`;
}
/**
 * An adapter call that surely did not reach the adapter (it carries
 * `notSent: true`): nothing was posted. Any other failure may have posted.
 */
export function notSent(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { notSent?: unknown }).notSent === true
  );
}
function errorLabel(error: Error): string {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)) return `${error.name}:${code}`;
  const id = mastraErrorId(error as { id?: unknown; domain?: unknown });
  return id ? `${error.name}:${id}` : error.name;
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

export function atMostEvery(ms: number, now = () => performance.now()) {
  let last = -Infinity;
  return async (run: () => Promise<void>) => {
    if (now() - last < ms) return;
    await run();
    last = now();
  };
}

export async function underTaskLock<Lock, T>(
  locks: {
    taskLock(taskKey: string, waitMs: number): Promise<Lock>;
    unlock(lock: Lock, taskKey: string): Promise<void>;
  },
  taskKey: string,
  action: () => Promise<T>,
  warn: (line: string) => void,
): Promise<{ held: true; value: T } | { held: false; reason: string }> {
  let lock: Lock;
  try {
    lock = await locks.taskLock(taskKey, Number.POSITIVE_INFINITY);
  } catch (error) {
    if (error instanceof CoordinatorError) return { held: false, reason: error.code };
    throw error;
  }
  try {
    return { held: true, value: await action() };
  } finally {
    await locks
      .unlock(lock, taskKey)
      .catch((error: unknown) => warn(`task unlock failed reason=${reason(error)}`));
  }
}
