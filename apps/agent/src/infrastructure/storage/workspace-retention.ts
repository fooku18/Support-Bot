/**
 * Retention of the coding store: a thread's workspace (`workspaces/<id>/`) is
 * removed after `CODING_WORKSPACE_TTL_DAYS` without a run in its thread.
 *
 * A workspace is kept while a run of its thread is active, while it records a
 * sandbox that may still exist (`sandbox.json` hot or suspended, or with an
 * unfinished transition), an unresolved publication intent
 * (`publication/*.json`) or a pipeline watch (`watch/*.json`). Those records
 * come with later coding steps; explore writes none of them, but retention
 * must never delete one. The markers are files, so they hold across restarts.
 *
 * Removal renames the directory aside in the same synchronous step as the
 * final checks, so a run that starts concurrently either is seen as active or
 * finds no workspace and starts a fresh one; the renamed copy is deleted after.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { StageLogger } from '../logger.js';
import type { WorkspacePaths } from './workspace-paths.js';

const WORKSPACE_ID = /^[a-f0-9]{32,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMOVING = '.removing-';

/** Records a run in the thread (`last-run`), the start of its retention period. */
export function markWorkspaceUsed(paths: WorkspacePaths, now = Date.now()): void {
  fs.mkdirSync(paths.root, { recursive: true });
  fs.writeFileSync(path.join(paths.root, 'last-run'), JSON.stringify({ atMs: now }), {
    mode: 0o600,
  });
}

function lastUsedMs(dir: string): number {
  try {
    const atMs = (
      JSON.parse(fs.readFileSync(path.join(dir, 'last-run'), 'utf8')) as { atMs?: unknown }
    ).atMs;
    if (typeof atMs === 'number' && Number.isFinite(atMs)) return atMs;
  } catch {
    // An older or interrupted workspace: its own modification time counts.
  }
  return fs.statSync(dir).mtimeMs;
}

function jsonFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

/** Why a workspace must stay, or null. Synchronous: it runs right before removal. */
function keepReason(dir: string): string | null {
  const sandbox = path.join(dir, 'sandbox.json');
  if (fs.existsSync(sandbox)) {
    try {
      const record = JSON.parse(fs.readFileSync(sandbox, 'utf8')) as {
        state?: unknown;
        intent?: unknown;
      };
      if (record.state === 'hot' || record.state === 'suspended' || record.intent != null)
        return 'sandbox';
    } catch {
      return 'sandbox';
    }
  }
  for (const name of jsonFiles(path.join(dir, 'publication'))) {
    try {
      const state = (
        JSON.parse(fs.readFileSync(path.join(dir, 'publication', name), 'utf8')) as {
          state?: unknown;
        }
      ).state;
      if (state !== 'completed' && state !== 'failed') return 'publication';
    } catch {
      return 'publication';
    }
  }
  if (jsonFiles(path.join(dir, 'watch')).length > 0) return 'watch';
  return null;
}

/**
 * One retention pass over `<storageDir>/workspaces`. `active(id)` must report
 * a thread whose run is registered, synchronously. Returns the removed IDs.
 */
export async function sweepWorkspaces(options: {
  storageDir: string;
  ttlDays: number;
  active(workspaceId: string): boolean;
  log: StageLogger;
  now?: number;
}): Promise<string[]> {
  const root = path.join(options.storageDir, 'workspaces');
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (entry.name.startsWith(REMOVING)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      continue;
    }
    if (!WORKSPACE_ID.test(entry.name)) continue;
    const id = entry.name;
    let idleDays: number;
    try {
      idleDays = (now - lastUsedMs(dir)) / DAY_MS;
    } catch {
      continue;
    }
    if (idleDays < options.ttlDays) continue;
    // The final checks and the rename run without an await in between.
    if (options.active(id)) continue;
    const reason = keepReason(dir);
    if (reason !== null) {
      options.log.info(`workspace kept id=${id.slice(0, 16)} reason=${reason}`);
      continue;
    }
    const aside = path.join(root, `${REMOVING}${id}-${now}`);
    try {
      fs.renameSync(dir, aside);
    } catch {
      continue;
    }
    removed.push(id);
    options.log.info(`workspace removed id=${id.slice(0, 16)} idle_days=${Math.floor(idleDays)}`);
    await fs.promises.rm(aside, { recursive: true, force: true });
  }
  return removed;
}
