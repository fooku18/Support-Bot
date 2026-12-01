import fs from 'node:fs';

/**
 * The account commands, the daemon's own git and every file a command may
 * touch belong to. The repositories' own containers run as `APP_UID=1000`
 * and write into bind mounts, so commands must be uid 1000 too.
 */
export const COMMAND_UID = 1000;
export const COMMAND_GID = 1000;

/** A uid/gid to switch to, or null to stay the current user. */
export type RunAs = { uid: number; gid: number } | null;

/**
 * As root (the image) commands drop to uid/gid 1000; as any other user
 * (tests, a developer's machine) they run as that user, who cannot switch.
 */
export function commandIdentity(currentUid: number): RunAs {
  return currentUid === 0 ? { uid: COMMAND_UID, gid: COMMAND_GID } : null;
}

/** Hands a path (never followed if it is a link) to the command account. */
export function ownPath(target: string, runAs: RunAs): void {
  if (runAs !== null) fs.lchownSync(target, runAs.uid, runAs.gid);
}

/** `spawn` options that run a child as the command account. */
export function spawnIdentity(runAs: RunAs): { uid?: number; gid?: number } {
  return runAs === null ? {} : { uid: runAs.uid, gid: runAs.gid };
}
