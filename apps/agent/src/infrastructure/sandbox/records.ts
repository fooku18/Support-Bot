/**
 * The lease record `workspaces/<id>/sandbox.json` (handover section 8b) and
 * the per-workspace lifecycle lock.
 *
 * The record is the agent's memory of a sandbox across restarts: object names
 * and UIDs, the daemon token, the state, and an `intent` that is persisted
 * before a transition's first mutation and cleared after its last, so a
 * restarted agent finishes it. Retention (`workspace-retention.ts`) reads
 * `state` and `intent` from the same file. Writes are atomic (rename) and
 * private (it holds the daemon token).
 */
import fs from 'node:fs';
import path from 'node:path';
import { workspacePaths } from '../storage/workspace-paths.js';

export type SandboxState = 'none' | 'hot' | 'suspended' | 'closed';
export type SandboxIntent = 'acquiring' | 'suspending' | 'closing';

/** A loss that closed the sandbox; the next acquire reports it once. */
export interface SandboxLoss {
  cause: 'claimLost' | 'scheduleTimeout' | 'dockerResetFailed';
  /** False when the claim never held data (it never mounted). */
  dataLost: boolean;
}

export interface SandboxRecord {
  workspaceId: string;
  owner: string;
  podName: string;
  claimName: string;
  podUid: string | null;
  claimUid: string | null;
  /** Daemon token: generated at the first create, kept until close. */
  token: string | null;
  state: SandboxState;
  intent: SandboxIntent | null;
  intentAt: number | null;
  lastStepAt: number | null;
  suspendedAt: number | null;
  /** Consecutive `scheduleTimeout`s of this claim. */
  scheduleTimeouts: number;
  /** Consecutive `docker-reset-failed` pod losses, once per pod UID. */
  dockerResetFailures: number;
  lastCountedPodUid: string | null;
  /** A pod on this claim started its container (so it may hold data). */
  claimUsed: boolean;
  loss: SandboxLoss | null;
}

export const WORKSPACE_ID = /^[a-f0-9]{32,64}$/;

export function workspace16(workspaceId: string): string {
  return workspaceId.slice(0, 16);
}

export function newRecord(
  workspaceId: string,
  owner: string,
  names: { podName: string; claimName: string },
): SandboxRecord {
  return {
    workspaceId,
    owner,
    ...names,
    podUid: null,
    claimUid: null,
    token: null,
    state: 'none',
    intent: null,
    intentAt: null,
    lastStepAt: null,
    suspendedAt: null,
    scheduleTimeouts: 0,
    dockerResetFailures: 0,
    lastCountedPodUid: null,
    claimUsed: false,
    loss: null,
  };
}

export class SandboxRecordStore {
  /** `root` is the coding store (`NATIVE_CODING_STORE`) or a temp dir. */
  constructor(readonly root: string) {}

  private file(workspaceId: string) {
    if (!WORKSPACE_ID.test(workspaceId)) throw new Error('invalid workspace id');
    return path.join(workspacePaths(this.root, workspaceId).root, 'sandbox.json');
  }

  /** The record, or null when there is none. Throws on an unreadable one. */
  read(workspaceId: string): SandboxRecord | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file(workspaceId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const record = JSON.parse(text) as SandboxRecord;
    if (record.workspaceId !== workspaceId)
      throw new Error('sandbox record names another workspace');
    return record;
  }

  write(record: SandboxRecord): SandboxRecord {
    const file = this.file(record.workspaceId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    return record;
  }

  /**
   * Every workspace with a record; `unreadable` lists those that failed to
   * parse. A directory that can't be listed throws: an empty inventory would
   * make every own-owner object look orphaned to the reaper. Only a store
   * without a `workspaces` directory yet is empty.
   */
  list(): { records: SandboxRecord[]; unreadable: string[] } {
    const records: SandboxRecord[] = [];
    const unreadable: string[] = [];
    let names: string[];
    try {
      names = fs.readdirSync(path.join(this.root, 'workspaces'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // The store root itself must exist (an unmounted store is not empty).
      if (!fs.statSync(this.root).isDirectory()) throw error;
      return { records, unreadable };
    }
    for (const name of names) {
      if (!WORKSPACE_ID.test(name)) continue;
      try {
        const record = this.read(name);
        if (record) records.push(record);
      } catch {
        unreadable.push(name);
      }
    }
    return { records, unreadable };
  }
}

/**
 * One lifecycle lock per workspace, in process (the agent runs one replica).
 * Acquire, suspend and close wait for it; sweepers only try it and skip a
 * busy workspace.
 */
export class WorkspaceLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async lock(workspaceId: string): Promise<() => void> {
    const previous = this.tails.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => held);
    this.tails.set(workspaceId, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId);
    };
  }

  /** The release function, or null when the workspace is busy. */
  tryLock(workspaceId: string): (() => void) | null {
    if (this.tails.has(workspaceId)) return null;
    let release!: () => void;
    const tail = new Promise<void>((resolve) => (release = resolve));
    this.tails.set(workspaceId, tail);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId);
    };
  }
}
