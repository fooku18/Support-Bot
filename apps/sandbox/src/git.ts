import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { spawnIdentity, type RunAs } from './identity.js';

/**
 * Bytes of stdout the daemon keeps from one git call (`ls-files` of a tree at
 * the upload bound is a few MiB); git is stopped beyond it, not buffered.
 */
const MAX_STDOUT_BYTES = 64 * 1024 ** 2;

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

interface GitOptions {
  cwd: string;
  env?: Record<string, string>;
}

export interface Git {
  /** Runs git with `input` (default empty) on stdin; resolves stdout. */
  run(args: readonly string[], options: GitOptions & { input?: Buffer }): Promise<Buffer>;
  /** Runs git while `write` streams its stdin (with backpressure). */
  feed(
    args: readonly string[],
    options: GitOptions,
    write: (stdin: Writable) => Promise<void>,
  ): Promise<Buffer>;
}

/** Writes one chunk, waiting for `drain` (or the pipe's end) when the pipe is full. */
export function writeChunk(stdin: Writable, chunk: Buffer | string): Promise<void> {
  if (stdin.destroyed) return Promise.reject(new GitError('git closed its input'));
  if (stdin.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      stdin.off('drain', done);
      stdin.off('close', closed);
      if (err !== undefined) reject(err);
      else resolve();
    };
    const closed = () => done(new GitError('git closed its input'));
    stdin.once('drain', () => done());
    stdin.once('close', closed);
  });
}

/**
 * The daemon's own git: as the command account (it owns the repositories,
 * so git's ownership check passes), with a fixed environment that ignores
 * the system and global configuration a command may have changed.
 */
export function gitRunner(
  runAs: RunAs,
  base: { path: string; home: string; maxStdoutBytes?: number },
): Git {
  const maxStdout = base.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const start = (
    args: readonly string[],
    options: GitOptions,
    write: (stdin: Writable) => Promise<void>,
  ): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const child = spawn('git', [...args], {
        cwd: options.cwd,
        env: {
          PATH: base.path,
          HOME: base.home,
          LANG: 'C.UTF-8',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          ...options.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        ...spawnIdentity(runAs),
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let writeError: unknown = null;
      let overflow = false;
      child.stdout.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes <= maxStdout) return void out.push(chunk);
        if (!overflow) child.kill('SIGKILL');
        overflow = true;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (errBytes < 64 * 1024) err.push(chunk);
        errBytes += chunk.length;
      });
      child.stdin.on('error', () => undefined);
      child.on('error', (error) => reject(new GitError(`git could not start: ${error.message}`)));
      write(child.stdin).then(
        () => child.stdin.end(),
        (error: unknown) => {
          writeError = error;
          child.kill('SIGKILL');
        },
      );
      child.on('close', (code) => {
        if (overflow) {
          return reject(new GitError(`git ${args[0] ?? ''} wrote more than ${maxStdout} bytes`));
        }
        if (code === 0 && writeError === null) return resolve(Buffer.concat(out));
        const message = Buffer.concat(err).toString('utf8').trim().slice(0, 2000);
        if (writeError !== null && message === '') return reject(writeError);
        reject(new GitError(`git ${args[0] ?? ''} failed: ${message || `exit ${code}`}`));
      });
    });
  return {
    run: (args, options) =>
      start(args, options, async (stdin) => {
        if (options.input !== undefined) await writeChunk(stdin, options.input);
      }),
    feed: start,
  };
}
