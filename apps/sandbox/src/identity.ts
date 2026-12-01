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

/**
 * Hands a directory the daemon just made to the command account through a
 * descriptor. A command that can write to its parent may have replaced the
 * name since: a link or a file there fails the open (ELOOP or ENOTDIR)
 * instead of being followed or changed.
 */
export function ownNewDirectory(target: string, runAs: RunAs): void {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    if (runAs !== null) fs.fchownSync(fd, runAs.uid, runAs.gid);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes a new file (O_EXCL: never through a link a command planted) for
 * the command account, owned through its descriptor, so a command that
 * replaces the name before the caller renames it gains nothing.
 */
export function writeNewFile(target: string, content: string, mode: number, runAs: RunAs): void {
  const fd = fs.openSync(target, 'wx', mode);
  try {
    fs.writeFileSync(fd, content);
    if (runAs !== null) fs.fchownSync(fd, runAs.uid, runAs.gid);
  } finally {
    fs.closeSync(fd);
  }
}

/** `spawn` options that run a child as the command account. */
export function spawnIdentity(runAs: RunAs): { uid?: number; gid?: number } {
  return runAs === null ? {} : { uid: runAs.uid, gid: runAs.gid };
}
