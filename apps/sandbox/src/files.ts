import fs from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';

/** Whether a file system error says the path (or one of its parents) does not exist. */
export function absentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * The lstat of `target`; null only when it does not exist. Any other failure
 * (`EIO`, `EACCES`, …) throws: a path that can't be inspected is never
 * taken for an absent one.
 */
export function lstatIfPresent(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (absentError(err)) return null;
    throw err;
  }
}

/**
 * The directory's entries; empty only when it does not exist (any other
 * failure throws).
 */
export function readdirIfPresent(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (absentError(err)) return [];
    throw err;
  }
}

/**
 * Gives the event loop a turn after every `sliceMs` of synchronous work, so
 * a long loop of synchronous file system calls (or of cache hits, which
 * resolve without I/O) never keeps a timer, such as a request's deadline,
 * from firing.
 */
export class Pacer {
  private last = performance.now();

  constructor(private readonly sliceMs = 10) {}

  async step(): Promise<void> {
    if (performance.now() - this.last < this.sliceMs) return;
    await nextTurn();
    this.last = performance.now();
  }
}
