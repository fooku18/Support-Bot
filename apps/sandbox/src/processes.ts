import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { commandEnv, validateRequestEnv, type CommandEnvironment } from './child-env.js';
import { RequestError } from './errors.js';
import { spawnIdentity, type RunAs } from './identity.js';
import type { Logger } from './log.js';
import type { ProcessStatus, StartProcessRequest } from './protocol.js';

/** Output kept per process; older bytes are dropped (`outputTruncated`). */
const MAX_RETAINED_BYTES = 4 * 1024 * 1024;
/** Output returned by one poll. */
const MAX_POLL_BYTES = 256 * 1024;
const MAX_RUNNING = 64;
const MAX_FINISHED_KEPT = 100;
const MAX_COMMAND_BYTES = 128 * 1024;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** After the group has ended, output still in the pipes is read this long. */
const EXIT_DRAIN_MS = 200;
/** After the leader exits, the group is checked for members this often. */
const GROUP_POLL_MS = 50;

/** Bytes of `buffer` up to the last complete UTF-8 character. */
function completeUtf8(buffer: Buffer): number {
  for (let back = 1; back <= Math.min(4, buffer.length); back += 1) {
    const byte = buffer[buffer.length - back] as number;
    if ((byte & 0xc0) === 0x80) continue;
    const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return width > back ? buffer.length - back : buffer.length;
  }
  return buffer.length;
}

/**
 * One command: its `bash -c` leader and the process group it leads. The
 * command has ended only once the whole group has: when the leader exits,
 * whatever it left in its group (a helper started with `&`) gets TERM, then
 * KILL after the grace period, and the timeout, `DELETE` and `stopAll()`
 * keep applying to the group until it is empty. The exit code is the
 * leader's.
 */
class ManagedProcess {
  private readonly chunks: Buffer[] = [];
  private retained = 0;
  /** Bytes dropped from the front of the output. */
  private dropped = 0;
  exitCode: number | null = null;
  signal: string | null = null;
  timedOut = false;
  running = true;
  /** The leader left members of its group behind, which were terminated. */
  leftovers = false;
  private groupEmpty = false;
  private pipesClosed = false;
  private killTimer: NodeJS.Timeout | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private groupTimer: NodeJS.Timeout | null = null;
  readonly finished: Promise<void>;
  private markFinished!: () => void;

  constructor(
    readonly id: string,
    private readonly child: ChildProcess,
    private readonly killGraceMs: number,
    timeoutMs: number,
  ) {
    this.finished = new Promise((resolve) => (this.markFinished = resolve));
    const append = (chunk: Buffer) => this.append(chunk);
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      this.append(Buffer.from(`failed to start: ${err.message}\n`));
      this.groupEmpty = true;
      this.finish();
    });
    child.on('exit', (code, signal) => {
      this.exitCode = code;
      this.signal = signal;
      if (this.groupAlive()) {
        this.leftovers = true;
        this.terminate();
      }
      this.watchGroup();
    });
    child.on('close', () => {
      this.pipesClosed = true;
      if (this.groupEmpty) this.finish();
    });
    if (timeoutMs > 0) {
      this.timeoutTimer = setTimeout(() => {
        this.timedOut = true;
        this.terminate();
      }, timeoutMs);
    }
  }

  private append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.retained += chunk.length;
    while (this.retained > MAX_RETAINED_BYTES && this.chunks.length > 0) {
      const first = this.chunks[0] as Buffer;
      const excess = this.retained - MAX_RETAINED_BYTES;
      if (first.length <= excess) {
        this.chunks.shift();
        this.retained -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.retained -= excess;
        this.dropped += excess;
      }
    }
  }

  /** Whether any process of the group is left (the leader included until it is reaped). */
  private groupAlive(): boolean {
    if (this.child.pid === undefined) return false;
    try {
      process.kill(-this.child.pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /** After the leader's exit: waits until the group is empty, then for the pipes (bounded). */
  private watchGroup(): void {
    if (this.groupAlive()) {
      this.groupTimer = setTimeout(() => this.watchGroup(), GROUP_POLL_MS);
      return;
    }
    this.groupTimer = null;
    this.groupEmpty = true;
    // No signal may reach the group ID once it is free: another group could get it.
    if (this.killTimer !== null) clearTimeout(this.killTimer);
    if (this.pipesClosed) this.finish();
    else setTimeout(() => this.finish(), EXIT_DRAIN_MS).unref();
  }

  private finish(): void {
    if (!this.running) return;
    this.running = false;
    // Freeze the retained output when the exit drain ends, even if a
    // descendant outside the process group still holds a pipe open.
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    for (const timer of [this.timeoutTimer, this.killTimer, this.groupTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    this.markFinished();
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (this.child.pid === undefined || this.groupEmpty) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch {
      // The whole group is gone already.
    }
  }

  /** KILL to the whole process group at once. */
  kill(): void {
    this.signalGroup('SIGKILL');
  }

  /** TERM to the whole process group, KILL after the grace period. */
  terminate(): void {
    if (this.killTimer !== null || this.child.pid === undefined) return;
    this.signalGroup('SIGTERM');
    this.killTimer = setTimeout(() => this.signalGroup('SIGKILL'), this.killGraceMs);
  }

  status(offset: number): ProcessStatus {
    let start = Math.max(0, Math.floor(offset));
    const truncated = start < this.dropped;
    if (truncated) start = this.dropped;
    const all = Buffer.concat(this.chunks);
    let slice = all.subarray(start - this.dropped, start - this.dropped + MAX_POLL_BYTES);
    if (truncated) {
      // The window may start inside a character.
      let skip = 0;
      while (skip < slice.length && skip < 3 && ((slice[skip] as number) & 0xc0) === 0x80) {
        skip += 1;
      }
      slice = slice.subarray(skip);
      start += skip;
    }
    const atEnd = start + slice.length === this.dropped + all.length;
    if (this.running || !atEnd) slice = slice.subarray(0, completeUtf8(slice));
    return {
      id: this.id,
      running: this.running,
      exitCode: this.running ? null : this.exitCode,
      signal: this.running ? null : this.signal,
      timedOut: this.timedOut,
      output: slice.toString('utf8'),
      nextOffset: start + slice.length,
      outputTruncated: truncated,
    };
  }
}

/**
 * Commands, start-then-poll: `bash -c` in a process group of its own
 * (`setsid`, so no controlling terminal; stdin is `/dev/null` and output a
 * pipe, never a TTY), as the command account, with the fixed environment.
 */
export class Processes {
  private readonly table = new Map<string, ManagedProcess>();

  constructor(
    private readonly deps: {
      workspace: string;
      runAs: RunAs;
      environment: () => CommandEnvironment;
      killGraceMs: number;
      /** Why no command may start now, or null. */
      commandRefusal: () => RequestError | null;
      log: Logger;
    },
  ) {}

  private cwd(raw: unknown): string {
    if (raw === undefined) return this.deps.workspace;
    if (typeof raw !== 'string' || raw.length > 4096 || path.isAbsolute(raw)) {
      throw new RequestError(400, 'invalid-cwd', 'cwd must be a path relative to the workspace');
    }
    const root = fs.realpathSync(this.deps.workspace);
    let real: string;
    try {
      real = fs.realpathSync(path.resolve(this.deps.workspace, raw));
    } catch {
      throw new RequestError(400, 'invalid-cwd', 'cwd does not exist');
    }
    if ((real !== root && !real.startsWith(`${root}/`)) || !fs.statSync(real).isDirectory()) {
      throw new RequestError(400, 'invalid-cwd', 'cwd must be a directory in the workspace');
    }
    return real;
  }

  start(body: unknown): { id: string } {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new RequestError(400, 'invalid-request', 'the body must be a JSON object');
    }
    const request = body as Partial<Record<keyof StartProcessRequest, unknown>>;
    const { command, timeoutMs = 0, noProxy = false } = request;
    if (
      typeof command !== 'string' ||
      command.trim() === '' ||
      Buffer.byteLength(command) > MAX_COMMAND_BYTES
    ) {
      throw new RequestError(400, 'invalid-command', 'command must be a non-empty string');
    }
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new RequestError(400, 'invalid-timeout', 'timeoutMs must be an integer of ms');
    }
    if (typeof noProxy !== 'boolean') {
      throw new RequestError(400, 'invalid-request', 'noProxy must be a boolean');
    }
    const env = validateRequestEnv(request.env);
    const cwd = this.cwd(request.cwd);
    const refusal = this.deps.commandRefusal();
    if (refusal !== null) throw refusal;
    const running = [...this.table.values()].filter((entry) => entry.running).length;
    if (running >= MAX_RUNNING) {
      throw new RequestError(429, 'too-many-processes', `${MAX_RUNNING} processes are running`);
    }
    this.evictFinished();
    const id = `p-${randomBytes(8).toString('hex')}`;
    // Not a login shell: a profile (`/etc/profile`) would reset PATH and drop the docker shim.
    const child = spawn('bash', ['-c', command], {
      cwd,
      env: commandEnv(this.deps.environment(), { env, noProxy }),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...spawnIdentity(this.deps.runAs),
    });
    const managed = new ManagedProcess(id, child, this.deps.killGraceMs, timeoutMs);
    this.table.set(id, managed);
    this.deps.log('process-started', { id, pid: child.pid ?? null, timeoutMs, noProxy });
    void managed.finished.then(() => {
      this.deps.log('process-ended', {
        id,
        exitCode: managed.exitCode,
        signal: managed.signal,
        timedOut: managed.timedOut,
        leftovers: managed.leftovers,
      });
    });
    return { id };
  }

  private evictFinished(): void {
    const finished = [...this.table.values()].filter((entry) => !entry.running);
    for (const entry of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_KEPT + 1))) {
      this.table.delete(entry.id);
    }
  }

  private get(id: string): ManagedProcess {
    const managed = this.table.get(id);
    if (managed === undefined) throw new RequestError(404, 'no-process', 'no such process');
    return managed;
  }

  status(id: string, rawOffset: string | null): ProcessStatus {
    const offset = rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RequestError(400, 'invalid-offset', 'offset must be a non-negative integer');
    }
    return this.get(id).status(offset);
  }

  /** Kills the process group and waits (bounded) until the leader has ended. */
  async stop(id: string): Promise<ProcessStatus> {
    const managed = this.get(id);
    await this.end([managed]);
    return managed.status(0);
  }

  /**
   * Ends every process group that isn't empty yet (shutdown, Docker reset,
   * `DELETE /v1/processes`), also one whose leader has exited: TERM, then
   * KILL to every group left. Answers how many groups were running.
   */
  async stopAll(): Promise<number> {
    const running = [...this.table.values()].filter((entry) => entry.running);
    await this.end(running);
    for (const entry of running) entry.kill();
    return running.length;
  }

  private async end(entries: ManagedProcess[]): Promise<void> {
    for (const entry of entries) entry.terminate();
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.killGraceMs + 1000);
    });
    await Promise.race([Promise.all(entries.map((entry) => entry.finished)), bound]);
    clearTimeout(timer);
  }
}
