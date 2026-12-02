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

/**
 * `workspaces/.inventory`: written once the provider found the cluster
 * without objects of its owner; from then on a workspace without a record
 * has no sandbox. A file, so retention and the listing pass over it.
 */
const INVENTORY_MARKER = '.inventory';

export interface RecordInventory {
  records: SandboxRecord[];
  /** Workspaces whose record exists but can't be read: never reaped. */
  unreadable: string[];
  /** The store has the inventory marker (`INVENTORY_MARKER`). */
  complete: boolean;
}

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

  private get inventoryMarker() {
    return path.join(this.root, 'workspaces', INVENTORY_MARKER);
  }

  /**
   * Every workspace with a record; `unreadable` lists those that failed to
   * parse. `complete` says whether a workspace without a record really has
   * none: only a store with the inventory marker is known to hold every
   * record. An unmounted volume can leave its empty mountpoint behind, which
   * looks exactly like a new store, so neither a missing nor an empty
   * `workspaces` directory proves that nothing exists. A directory that
   * can't be listed throws, and so does a missing store root.
   */
  list(): RecordInventory {
    const records: SandboxRecord[] = [];
    const unreadable: string[] = [];
    let names: string[];
    try {
      names = fs.readdirSync(path.join(this.root, 'workspaces'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!fs.statSync(this.root).isDirectory()) throw error;
      return { records, unreadable, complete: false };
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
    return { records, unreadable, complete: names.includes(INVENTORY_MARKER) };
  }

  /** Whether the store has the inventory marker; throws when that can't be told. */
  complete(): boolean {
    try {
      return fs.statSync(this.inventoryMarker).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * Marks the store as the complete inventory. The provider calls this only
   * after it found no object of its owner in the cluster, so a store that
   * starts empty can never hide a sandbox that exists.
   */
  markComplete(now: number): void {
    const file = this.inventoryMarker;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify({ since: new Date(now).toISOString() })}\n`);
    fs.renameSync(temporary, file);
  }
}

/**
 * One lifecycle lock per workspace, in process (the agent runs one replica).
 * Acquire, suspend and close wait for it; sweepers only try it and skip a
 * busy workspace.
 */
export class WorkspaceLocks {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Waits for the workspace's lock and returns its release. With `signal`,
   * an abort ends the wait; the lock is then given up as soon as it would
   * have been taken, so the queue behind it keeps its order.
   */
  async lock(workspaceId: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.tails.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => held);
    this.tails.set(workspaceId, tail);
    let released = false;
    const unlock = () => {
      if (released) return;
      released = true;
      release();
      if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId);
    };
    if (signal === undefined) {
      await previous;
      return unlock;
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const aborted = () =>
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        if (signal.aborted) return aborted();
        signal.addEventListener('abort', aborted, { once: true });
        void previous.then(() => {
          signal.removeEventListener('abort', aborted);
          resolve();
        });
      });
    } catch (error) {
      void previous.then(unlock);
      throw error;
    }
    return unlock;
  }

  /** Someone holds or waits for the workspace's lock. */
  held(workspaceId: string): boolean {
    return this.tails.has(workspaceId);
  }

  /** The release function, or null when the workspace is busy. */
  tryLock(workspaceId: string): (() => void) | null {
    if (this.held(workspaceId)) return null;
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
