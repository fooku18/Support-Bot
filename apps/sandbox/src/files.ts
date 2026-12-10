import fs from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RunAs } from './identity.js';

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
/** A directory, opened only if the name is a real directory (never a link). */
export const DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
/** Tries of a removal whose entry a command keeps swapping or refilling. */
const REMOVE_TRIES = 3;
/** Tries of opening a directory whose name a command keeps swapping. */
const OPEN_TRIES = 4;

/** The `code` of a file system error. */
export function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Whether a file system error says the path (or one of its parents) does not exist. */
export function absentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * An open directory, pinned by its descriptor: its children are reached
 * through `/proc/self/fd/<fd>/<name>`, so the kernel resolves only the last
 * name, in this very directory, whatever a command did to the path that led
 * here. The root daemon makes every change in a tree the command account
 * can write (checkouts, git dependencies, the file API) this way.
 */
export class Dir {
  constructor(
    readonly fd: number,
    /** For messages and answers (relative to `/workspace` in the file API). */
    readonly rel: string,
  ) {}

  get proc(): string {
    return `/proc/self/fd/${this.fd}`;
  }

  child(name: string): string {
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
      throw new Error('expected a single child name');
    }
    return `${this.proc}/${name}`;
  }

  childRel(name: string): string {
    return this.rel === '' ? name : `${this.rel}/${name}`;
  }

  close(): void {
    fs.closeSync(this.fd);
  }
}

/** Opens the directory at `target` (never a link) as the pinned start of a walk. */
export function openDir(target: string, rel = ''): Dir {
  return new Dir(fs.openSync(target, DIR_FLAGS), rel);
}

/**
 * Opens `name` below `parent` as a real directory. A link or file there
 * fails with the raw error (`ELOOP` or `ENOTDIR`), a missing name `ENOENT`.
 */
export function openChildDir(parent: Dir, name: string): Dir {
  return new Dir(fs.openSync(parent.child(name), DIR_FLAGS), parent.childRel(name));
}

/**
 * Opens the real directory `name` below `parent`, making it when absent
 * (0755; handed to `runAs` through its descriptor, so a link a command puts
 * in the new name's place is never followed). A link or file in its place is
 * unlinked and replaced by a directory when `replace`; otherwise the open
 * fails with `ELOOP` or `ENOTDIR`. A name a command keeps swapping fails
 * after a few tries.
 */
export function realChildDir(parent: Dir, name: string, runAs: RunAs, replace: boolean): Dir {
  let made = false;
  for (let attempt = 1; ; attempt += 1) {
    let dir: Dir;
    try {
      dir = openChildDir(parent, name);
    } catch (err) {
      const code = errorCode(err);
      const blocked = code === 'ELOOP' || code === 'ENOTDIR';
      if (attempt >= OPEN_TRIES || !(code === 'ENOENT' || (blocked && replace))) throw err;
      if (blocked) unlinkUnlessDirectory(parent.child(name));
      else made = makeDirectory(parent.child(name));
      continue;
    }
    if (made && runAs !== null) {
      try {
        fs.fchownSync(dir.fd, runAs.uid, runAs.gid);
      } catch (err) {
        dir.close();
        throw err;
      }
    }
    return dir;
  }
}

/** mkdir 0755; false when something is there already. */
function makeDirectory(target: string): boolean {
  try {
    fs.mkdirSync(target, { mode: 0o755 });
    return true;
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false;
    throw err;
  }
}

/** Unlinks a link or file; one that is gone or a directory again is left. */
function unlinkUnlessDirectory(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (err) {
    if (!['ENOENT', 'EISDIR', 'EPERM'].includes(errorCode(err) ?? '')) throw err;
  }
}

/** Turns a file system error of a removal below `rel` into the caller's error. */
export type RemoveFailure = (err: unknown, rel: string) => unknown;

/**
 * Removes everything below an open directory, by names relative to it
 * (`removeEntry` for each). Names are bytes, so a name that isn't valid
 * UTF-8 goes too.
 */
export async function removeContents(
  dir: Dir,
  pacer: Pacer,
  fail: RemoveFailure = (err) => err,
): Promise<void> {
  for (const name of fs.readdirSync(dir.proc, { encoding: 'buffer' })) {
    await pacer.step();
    await removeEntry(dir, name, pacer, fail);
  }
}

/**
 * Removes the entry `name` below the pinned `dir`, never anything outside
 * it: a link or file is unlinked (never followed); a directory is opened
 * with `O_NOFOLLOW`, emptied through its descriptor and removed by name from
 * `dir`. A command may swap the entry for a link or refill it meanwhile:
 * each further try starts again from the name in `dir` (a link that took a
 * directory's place is then unlinked), up to three tries. An absent entry is
 * fine.
 */
export async function removeEntry(
  dir: Dir,
  name: string | Buffer,
  pacer: Pacer,
  fail: RemoveFailure = (err) => err,
): Promise<void> {
  const target = Buffer.concat([Buffer.from(`${dir.proc}/`), Buffer.from(name)]);
  const rel = dir.childRel(name.toString('utf8'));
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= REMOVE_TRIES;
    try {
      fs.unlinkSync(target);
      return;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      if (errorCode(err) !== 'EISDIR' && errorCode(err) !== 'EPERM') throw fail(err, dir.rel);
    }
    let child: number;
    try {
      child = fs.openSync(target, DIR_FLAGS);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      // A link or file took the directory's place: the next try unlinks it.
      if (!last && (errorCode(err) === 'ELOOP' || errorCode(err) === 'ENOTDIR')) continue;
      throw fail(err, dir.rel);
    }
    try {
      await removeContents(new Dir(child, rel), pacer, fail);
    } finally {
      fs.closeSync(child);
    }
    try {
      fs.rmdirSync(target);
      return;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      // Replaced by a link or file, or refilled, since it was opened.
      const again = ['ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(err) ?? '');
      if (!last && again) continue;
      throw fail(err, dir.rel);
    }
  }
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
