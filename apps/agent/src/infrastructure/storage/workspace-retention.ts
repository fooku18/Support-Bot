/**
 * Retention of the coding store: a thread's workspace (`workspaces/<id>/`) is
 * removed after `CODING_WORKSPACE_TTL_DAYS` without a run in its thread.
 *
 * A workspace is kept while a run of its thread is active, while it records a
 * sandbox that may still exist (`sandbox.json` hot or suspended, or with an
 * unfinished transition), an unresolved publication intent
 * (`publication/*.json`), a recent pipeline watch (`watch/*.json`) or an
 * outstanding stop (`stop.json`) within the watch retention limit.
 * A watched workspace's sandbox isn't closed either: the next fix run needs it.
 * In sandbox mode retention closes a workspace's sandbox through the provider
 * first (handover section 7, A4 row): the workspace is deleted only after the
 * pod and the claim are gone; without a provider it is kept.
 *
 * Removal renames the directory aside in the same synchronous step as the
 * final checks, so a run that starts concurrently either is seen as active or
 * finds no workspace and starts a fresh one; the renamed copy is deleted after.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  liveWatch,
  readStops,
  WATCH_MAX_AGE_MS,
  WATCH_RETENTION_BACKSTOP_MS,
} from '../../domain/publication/ci-watch.js';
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

/** The `.json` records in `dir`; none when it is absent, null when it can't be read. */
function jsonFiles(dir: string): string[] | null {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? [] : null;
  }
}

/** Why a workspace must stay, or null. Synchronous: it runs right before removal. */
function keepReason(dir: string, now: number, watchPolled = false): string | null {
  // Only a record known to be absent lets a workspace go: any other read
  // error keeps it (an I/O error must never pass for an empty directory).
  // A pipeline watch or a publication's pending watch first: its sandbox is
  // not closed either (phase C). One older than 24 hours has expired; with
  // the poller on, a record keeps it until the poller removed it after its
  // end's report (C-R4-03), at most 7 days after its last write.
  const watch = liveWatch(dir, now, watchPolled ? WATCH_RETENTION_BACKSTOP_MS : undefined);
  if (watch !== 'none') return watch === 'live' ? 'watch' : 'unreadable';
  const sandbox = path.join(dir, 'sandbox.json');
  try {
    const record = JSON.parse(fs.readFileSync(sandbox, 'utf8')) as {
      state?: unknown;
      intent?: unknown;
    };
    if (record.state === 'hot' || record.state === 'suspended' || record.intent != null)
      return 'sandbox';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'sandbox';
  }
  const publications = jsonFiles(path.join(dir, 'publication'));
  if (publications === null) return 'unreadable';
  for (const name of publications) {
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
  /**
   * Sandbox mode: closes the workspace's sandbox through the provider (pod,
   * then claim; false while busy or unfinished). A workspace kept only for
   * its sandbox is deleted once that close has ended, never before.
   */
  closeSandbox?(workspaceId: string): Promise<boolean>;
  /**
   * With the pipeline watch's poller on: a watch or pending record keeps
   * its workspace until the poller removed it after reporting the watch's
   * end or giving up, also after a long stop (C-R4-03), but at most
   * `WATCH_RETENTION_BACKSTOP_MS` (7 days) after its last write. Without
   * it, 24 hours (a rollback leaves no poller to end the watch).
   */
  watchPolled?: boolean;
  log: StageLogger;
  now?: number;
}): Promise<string[]> {
  const root = path.join(options.storageDir, 'workspaces');
  const now = options.now ?? Date.now();
  const stopLimit = options.watchPolled ? WATCH_RETENTION_BACKSTOP_MS : WATCH_MAX_AGE_MS;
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
    const routes = path.join(dir, 'route');
    try {
      if (fs.lstatSync(routes).isDirectory()) {
        for (const name of fs.readdirSync(routes)) {
          if (!/^[0-9a-f-]{36}\.json(?:\.\d+\.tmp)?$/.test(name)) continue;
          const file = path.join(routes, name);
          if (now - fs.lstatSync(file).mtimeMs > 6 * 60 * 60 * 1000)
            fs.rmSync(file, { force: true });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        options.log.warn(`route handoff cleanup failed workspace=${id.slice(0, 16)}`);
    }
    let idleDays: number;
    try {
      idleDays = (now - lastUsedMs(dir)) / DAY_MS;
    } catch {
      continue;
    }
    if (idleDays < options.ttlDays) continue;
    // The final checks and the rename run without an await in between.
    if (options.active(id)) continue;
    const reasonToKeep = () => {
      try {
        if (
          readStops(options.storageDir, id).outstanding.some((stop) => now - stop.atMs <= stopLimit)
        )
          return 'stop';
      } catch {
        return 'unreadable';
      }
      return keepReason(dir, now, options.watchPolled);
    };
    let reason = reasonToKeep();
    if (reason === 'sandbox' && options.closeSandbox) {
      const closed = await options.closeSandbox(id).catch(() => false);
      // A run may have started during the close: check everything again.
      if (closed) reason = options.active(id) ? 'active' : reasonToKeep();
    }
    if (reason === 'active') continue;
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
