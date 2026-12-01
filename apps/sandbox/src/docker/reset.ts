import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { absentError } from '../files.js';
import { errorMessage, type Logger } from '../log.js';
import type { DockerResetPhase } from '../protocol.js';

/**
 * The persisted data-root reset (`/workspace/.sandbox/docker-reset.json`):
 * `requested` → `moved` → `deleting` → removed, or `deleteFailed`. The
 * record, not `docker-initialized`, guards a reset in flight: every start
 * finishes it first.
 */
export interface ResetRecord {
  phase: DockerResetPhase;
  /** Where the old root is renamed to: `/workspace/docker.aside-<id>`. */
  aside: string;
  /** The kept volumes could not be moved back or the fresh dockerd refused them. */
  volumesRefused: boolean;
  /** Bytes left in the aside root when its delete failed (0 before). */
  asideBytes: number;
  reason: string;
  requestedAt: string;
}

/** Names of the processes a killed dockerd may leave behind (their argv[0]). */
export const LEFTOVER_PROCESS_NAMES: readonly string[] = [
  'containerd',
  'containerd-shim',
  'containerd-shim-runc-v2',
  'containerd-shim-runsc-v1',
];

/** The file operations of a reset; a seam so tests can make them fail or stop. */
export interface ResetFs {
  rename(from: string, to: string): Promise<void>;
  remove(target: string): Promise<void>;
}

export const nodeResetFs: ResetFs = {
  rename: (from, to) => fs.promises.rename(from, to),
  remove: (target) => fs.promises.rm(target, { recursive: true, force: true }),
};

const PHASES = new Set<DockerResetPhase>(['requested', 'moved', 'deleting', 'deleteFailed']);

/** The aside roots of `root` are its siblings `<root>.aside-*`. */
export function isAsideOf(root: string, candidate: string): boolean {
  return (
    path.dirname(candidate) === path.dirname(root) &&
    path.basename(candidate).startsWith(`${path.basename(root)}.aside-`)
  );
}

export function newAside(root: string): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  return `${root}.aside-${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Every aside root on the claim (finished or not). */
export function asideRoots(root: string): string[] {
  try {
    return fs
      .readdirSync(path.dirname(root))
      .map((name) => path.join(path.dirname(root), name))
      .filter((candidate) => isAsideOf(root, candidate));
  } catch {
    return [];
  }
}

/**
 * Reads the record; null when there is none. A record that can't be parsed
 * (or names a path that is no aside root) still means a reset was in
 * flight: it becomes a `requested` one with a new aside path. A record file
 * that exists but can't be read (`EIO`: a broken mount) throws, so the start
 * fails instead of resetting or forgetting the reset.
 */
export function readRecord(file: string, root: string, log: Logger): ResetRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (absentError(err)) return null;
    throw err;
  }
  try {
    const raw = JSON.parse(text) as Partial<ResetRecord>;
    if (
      PHASES.has(raw.phase as DockerResetPhase) &&
      typeof raw.aside === 'string' &&
      isAsideOf(root, raw.aside)
    ) {
      return {
        phase: raw.phase as DockerResetPhase,
        aside: raw.aside,
        volumesRefused: raw.volumesRefused === true,
        asideBytes: typeof raw.asideBytes === 'number' ? raw.asideBytes : 0,
        reason: typeof raw.reason === 'string' ? raw.reason : 'unknown',
        requestedAt: typeof raw.requestedAt === 'string' ? raw.requestedAt : '',
      };
    }
  } catch {
    // Handled below.
  }
  log('docker-reset-record-invalid', { file });
  return {
    phase: 'requested',
    aside: newAside(root),
    volumesRefused: false,
    asideBytes: 0,
    reason: 'unreadable reset record',
    requestedAt: new Date().toISOString(),
  };
}

/** Writes the record atomically (a kill leaves the old or the new one). */
export function writeRecord(file: string, record: ResetRecord): void {
  const temp = `${file}.${randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(temp, 'wx', 0o644);
  try {
    fs.writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

function processState(pid: string, procDir: string): string | null {
  try {
    const stat = fs.readFileSync(path.join(procDir, pid, 'stat'), 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  } catch {
    return null;
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Kills what a dead dockerd may leave running (containerd and its shims,
 * by argv[0]) and waits until they are gone (zombies count as gone), so
 * nothing holds files under the root.
 */
export async function killLeftovers(
  names: readonly string[],
  log: Logger,
  procDir = '/proc',
): Promise<number> {
  const killed: string[] = [];
  for (const pid of fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name))) {
    if (Number(pid) === process.pid) continue;
    let argv0: string;
    try {
      argv0 = fs.readFileSync(path.join(procDir, pid, 'cmdline'), 'utf8').split('\0')[0] ?? '';
    } catch {
      continue;
    }
    if (!names.includes(path.basename(argv0))) continue;
    try {
      process.kill(Number(pid), 'SIGKILL');
      killed.push(pid);
    } catch {
      // Gone already, or not ours to kill.
    }
  }
  for (let i = 0; i < 100; i += 1) {
    const alive = killed.filter((pid) => {
      const state = processState(pid, procDir);
      return state !== null && state !== 'Z' && state !== 'X';
    });
    if (alive.length === 0) break;
    await delay(50);
  }
  if (killed.length > 0) log('docker-leftovers-killed', { pids: killed.map(Number) });
  return killed.length;
}

/** `mountinfo` escapes spaces and the like as octal. */
const unescapeMount = (field: string) =>
  field.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)),
  );

/**
 * Lazily unmounts every mount at or under `root`, deepest first (dockerd's
 * overlay and shm mounts outlive it when it is killed), so the rename can't
 * fail on a busy mount.
 */
export async function unmountUnder(
  root: string,
  options: { mountInfo: string; umount: string; log: Logger },
): Promise<void> {
  let text: string;
  try {
    text = fs.readFileSync(options.mountInfo, 'utf8');
  } catch {
    return;
  }
  const points = text
    .split('\n')
    .map((line) => line.split(' ')[4])
    .filter((field): field is string => field !== undefined)
    .map(unescapeMount)
    .filter((point) => point === root || point.startsWith(`${root}/`))
    .sort((a, b) => b.length - a.length);
  for (const point of points) {
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(options.umount, ['-l', point], { stdio: 'ignore' });
      child.on('error', () => resolve(null));
      child.on('exit', (exitCode) => resolve(exitCode));
    });
    options.log('docker-unmounted', { mount: point, exitCode: code });
  }
}

/** Bytes under `dir` (files' sizes; links not followed); 0 when it is gone. */
export async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        try {
          total += (await fs.promises.lstat(full)).size;
        } catch {
          // Removed meanwhile.
        }
      }
    }
  };
  await walk(dir);
  return total;
}

/**
 * Removes `target` with the first try and three retries; true when it is
 * gone. `stopped` ends the retries early (the daemon is stopping).
 */
export async function removeWithRetries(
  target: string,
  options: { fs: ResetFs; retryDelayMs: number; stopped: () => boolean; log: Logger },
): Promise<boolean> {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      await options.fs.remove(target);
    } catch (err) {
      options.log('docker-aside-delete-error', {
        aside: target,
        attempt,
        error: errorMessage(err),
      });
    }
    if (!fs.existsSync(target)) return true;
    if (attempt === 4 || options.stopped()) return false;
    await delay(options.retryDelayMs);
  }
  return false;
}
