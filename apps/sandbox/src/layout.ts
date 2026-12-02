import fs from 'node:fs';
import path from 'node:path';
import { DIR_FLAGS, errorCode, lstatIfPresent } from './files.js';
import { ownPath, type RunAs } from './identity.js';

/**
 * The claim at `/workspace`. Checkouts are `/workspace/<slug>`; everything
 * else at the top level is reserved. The root itself, `.sandbox` (state,
 * logs, staging, the generated Compose overrides, which commands read but
 * can't change) and `.media` belong to the daemon; `.home`, `.tmp` and
 * `.git-deps` belong to the command account.
 */
export interface Layout {
  root: string;
  state: string;
  staging: string;
  checkoutState: string;
  digestCache: string;
  cleanStop: string;
  dockerdLog: string;
  /** Written after the first successful sentinel load; deleted with a `requested` reset record. */
  dockerInitialized: string;
  /** An initialized root listed no image at all at a start; only a reset removes it. */
  storeSuspect: string;
  /** The persisted data-root reset (`docker-reset.json`). */
  dockerResetRecord: string;
  /** `DOCKER_CONFIG` of the daemon's own Docker CLI calls. */
  dockerCliConfig: string;
  /** The generated Compose overrides (`PUT /v1/compose-overrides/<id>`); the daemon's, 0755. */
  composeOverrides: string;
  home: string;
  dockerConfig: string;
  tmp: string;
  /** Screenshots and videos; the daemon's (commands can't add to it), never emptied. */
  media: string;
  gitDeps: string;
  gitConfig: string;
  dockerRoot: string;
}

/** Top-level names a checkout slug may never take (and the file API never touches). */
const RESERVED_NAMES: readonly string[] = [
  '.sandbox',
  '.home',
  '.tmp',
  '.git-deps',
  '.media',
  'docker',
];

/** Whether a top-level name is the daemon's: one above, or a Docker data root renamed aside. */
export function reservedName(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_NAMES.includes(lower) || lower.startsWith('docker.aside-');
}

export function workspaceLayout(root: string): Layout {
  const state = path.join(root, '.sandbox');
  const home = path.join(root, '.home');
  const gitDeps = path.join(root, '.git-deps');
  return {
    root,
    state,
    staging: path.join(state, 'staging'),
    checkoutState: path.join(state, 'checkouts'),
    digestCache: path.join(state, 'digest-cache'),
    cleanStop: path.join(state, 'clean-stop'),
    dockerdLog: path.join(state, 'dockerd.log'),
    dockerInitialized: path.join(state, 'docker-initialized'),
    storeSuspect: path.join(state, 'store-suspect'),
    dockerResetRecord: path.join(state, 'docker-reset.json'),
    dockerCliConfig: path.join(state, 'docker-cli'),
    composeOverrides: path.join(state, 'compose-overrides'),
    home,
    dockerConfig: path.join(home, '.docker'),
    tmp: path.join(root, '.tmp'),
    media: path.join(root, '.media'),
    gitDeps,
    gitConfig: path.join(gitDeps, 'gitconfig'),
    dockerRoot: path.join(root, 'docker'),
  };
}

/** How the previous daemon on this claim ended. */
export type PreviousStop = 'new' | 'clean' | 'unclean';

/**
 * A real directory at `dir` (a link or file there is replaced; the daemon
 * never writes through a link a command planted), optionally emptied.
 * Emptying removes the entries but keeps the directory itself: a mount of
 * it (the pod template may mount the claim's `.tmp` at `/tmp`) would
 * otherwise point at a deleted directory. An emptied directory gets mode
 * 0755 back, as a new one has: its owner (the command account for `.tmp`)
 * may have changed it.
 */
export function realDirectory(dir: string, runAs: RunAs, options: { empty?: boolean } = {}): void {
  let stat = lstatIfPresent(dir);
  if (stat !== null && !stat.isDirectory()) {
    fs.rmSync(dir, { recursive: true, force: true });
    stat = null;
  }
  if (stat === null) fs.mkdirSync(dir, { mode: 0o755 });
  else if (options.empty === true) {
    fs.chmodSync(dir, 0o755);
    emptyDirectory(dir);
  }
  ownPath(dir, runAs);
}

/** Removes every entry of `dir`, keeping the directory itself. */
function emptyDirectory(dir: string): void {
  // Names as bytes: a name that isn't valid UTF-8 would decode to another
  // name, and rmSync with force ignores that it doesn't exist. rmSync
  // removes a link, never what it points to.
  const prefix = Buffer.from(`${dir}/`);
  for (const name of fs.readdirSync(dir, { encoding: 'buffer' })) {
    fs.rmSync(Buffer.concat([prefix, name]), { recursive: true, force: true });
  }
}

/** The account the daemon runs as (root in the image; the test's user elsewhere). */
export interface DaemonAccount {
  uid: number;
  gid: number;
}

export function daemonAccount(): DaemonAccount {
  return { uid: process.geteuid?.() ?? -1, gid: process.getegid?.() ?? -1 };
}

/**
 * The claim can't be made safe for the daemon's own files: the start fails
 * with `workspace-unsafe: <reason>` in the termination message, an override
 * store or removal with 500 `workspace-unsafe`.
 */
export class UnsafeWorkspaceError extends Error {
  constructor(reason: string) {
    super(`workspace-unsafe: ${reason}`);
    this.name = 'UnsafeWorkspaceError';
  }
}

/**
 * Why `stat` (of an `lstat`) isn't a directory only the daemon can change,
 * or null. The rule: a real directory (not a link), owned by the daemon's
 * uid, without write permission for group or others; no exception for the
 * sticky bit, since the daemon sets these modes itself and never needs it.
 * No other account can then add, remove or rename an entry in it.
 */
function untrusted(stat: fs.Stats | null, account: DaemonAccount): string | null {
  if (stat === null) return 'is missing';
  if (stat.isSymbolicLink()) return 'is a link';
  if (!stat.isDirectory()) return 'is not a directory';
  if (stat.uid !== account.uid)
    return `belongs to uid ${stat.uid}, not the daemon's uid ${account.uid}`;
  if ((stat.mode & 0o022) !== 0)
    return `has mode ${(stat.mode & 0o7777).toString(8).padStart(4, '0')}, writable by group or others`;
  return null;
}

/**
 * Verifies a path of the daemon's directories, each as it is (never
 * through a link); throws `UnsafeWorkspaceError` naming the first that
 * fails. The path to the Compose overrides, `/workspace` → `.sandbox` →
 * `compose-overrides`, matters most: Compose, run as the command account,
 * opens a stored override by that path later, so no component may be one
 * a command could rename or replace. The start verifies all three last;
 * every override store and removal verifies the first two again and checks
 * the directory it opens.
 */
export function verifyDaemonPath(dirs: readonly string[], account: DaemonAccount): void {
  for (const dir of dirs) {
    const reason = untrusted(lstatIfPresent(dir), account);
    if (reason !== null) throw new UnsafeWorkspaceError(`${dir} ${reason}`);
  }
}

/**
 * The claim's root (the volume mounted at `/workspace`): the daemon's, mode
 * 0755, whatever the volume brought (a provisioner may create it 0777 or for
 * another uid). Commands then traverse and read it to reach their own
 * directories, but can't rename `.sandbox`, `.media` or the Docker data
 * root, nor add anything at the top level. Through a descriptor opened
 * without following a link; a root that isn't a real directory, or one the
 * daemon can't take over (not root, or a file system that refuses it),
 * fails the start.
 */
function claimRoot(root: string, account: DaemonAccount): void {
  fs.mkdirSync(root, { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(root, DIR_FLAGS);
  } catch (err) {
    throw new UnsafeWorkspaceError(`${root} is not a real directory (${errorCode(err)})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (stat.uid !== account.uid || stat.gid !== account.gid) {
      try {
        fs.fchownSync(fd, account.uid, account.gid);
      } catch (err) {
        throw new UnsafeWorkspaceError(
          `${root} belongs to uid ${stat.uid} and the daemon (uid ${account.uid}) can't take it over (${errorCode(err)})`,
        );
      }
    }
    const mode = stat.mode & 0o7777;
    if (mode !== 0o755) daemonMode(root, mode, account, () => fs.fchmodSync(fd, 0o755));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One of the daemon's own directories (`.sandbox`, its directories,
 * `.media`): a real directory (a link or file in its place is replaced, as
 * by `realDirectory`), mode 0755. One that belongs to another uid fails the
 * start: only a claim whose root commands could once write can hold one,
 * and its contents (a reset record naming what to delete, upload
 * manifests) can't be trusted.
 */
function daemonDirectory(
  dir: string,
  account: DaemonAccount,
  options: { empty?: boolean } = {},
): void {
  const stat = lstatIfPresent(dir);
  if (stat?.isDirectory() === true && stat.uid !== account.uid)
    throw new UnsafeWorkspaceError(
      `${dir} belongs to uid ${stat.uid}, not the daemon's uid ${account.uid}`,
    );
  realDirectory(dir, null);
  daemonMode(dir, lstatIfPresent(dir)?.mode ?? 0, account, () => fs.chmodSync(dir, 0o755));
  if (options.empty === true) emptyDirectory(dir);
}

/**
 * Gives one of the daemon's directories mode 0755. A file system that
 * refuses it (a root-squashed volume whose root is `0:0` already, so no
 * owner change came first) leaves the claim unsafe: the start fails with
 * `workspace-unsafe` in the termination message, not a bare error.
 */
function daemonMode(dir: string, mode: number, account: DaemonAccount, apply: () => void): void {
  try {
    apply();
  } catch (err) {
    throw new UnsafeWorkspaceError(
      `${dir} has mode ${(mode & 0o7777).toString(8).padStart(4, '0')} and the daemon (uid ${account.uid}) can't make it 0755 (${errorCode(err)})`,
    );
  }
}

/**
 * The start sequence's file system part, before the daemon accepts
 * anything: the claim's root (the daemon's, 0755), the daemon's state
 * directory, the command account's home, an empty `.tmp` (emptied in place,
 * so a template that mounts it at `/tmp` keeps a valid mount; without such
 * a mount, runsc gives `/tmp` its own memory-backed tmpfs) and the git
 * dependency directory, and the media directory (the daemon's, kept as it
 * is); last it verifies the path to the Compose overrides
 * (`verifyDaemonPath`). Removes the clean-stop marker and says whether it
 * was there. A claim it can't make safe throws `UnsafeWorkspaceError`.
 */
export function prepareWorkspace(
  layout: Layout,
  runAs: RunAs,
  account: DaemonAccount = daemonAccount(),
): PreviousStop {
  claimRoot(layout.root, account);
  const isNew = !fs.existsSync(layout.state);
  daemonDirectory(layout.state, account);
  daemonDirectory(layout.staging, account, { empty: true });
  daemonDirectory(layout.checkoutState, account);
  daemonDirectory(layout.dockerCliConfig, account);
  // Kept across starts, like `.media`: a stack the model started by hand may still name one.
  daemonDirectory(layout.composeOverrides, account);
  let previous: PreviousStop = isNew ? 'new' : 'unclean';
  if (fs.existsSync(layout.cleanStop)) {
    previous = 'clean';
    fs.rmSync(layout.cleanStop, { force: true });
  }
  realDirectory(layout.home, runAs);
  realDirectory(layout.tmp, runAs, { empty: true });
  realDirectory(layout.gitDeps, runAs);
  daemonDirectory(layout.media, account);
  verifyDaemonPath([layout.root, layout.state, layout.composeOverrides], account);
  return previous;
}
