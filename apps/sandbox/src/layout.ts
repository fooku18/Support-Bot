import fs from 'node:fs';
import path from 'node:path';
import { lstatIfPresent } from './files.js';
import { ownPath, type RunAs } from './identity.js';

/**
 * The claim at `/workspace`. Checkouts are `/workspace/<slug>`; everything
 * else at the top level is reserved. `.sandbox` belongs to the daemon (state,
 * logs, staging, the generated Compose overrides, which commands read but
 * can't change); `.home`, `.tmp` and `.git-deps` belong to the command
 * account.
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
    // Names as bytes: a name that isn't valid UTF-8 would decode to another
    // name, and rmSync with force ignores that it doesn't exist. rmSync
    // removes a link, never what it points to.
    const prefix = Buffer.from(`${dir}/`);
    for (const name of fs.readdirSync(dir, { encoding: 'buffer' })) {
      fs.rmSync(Buffer.concat([prefix, name]), { recursive: true, force: true });
    }
  }
  ownPath(dir, runAs);
}

/**
 * The start sequence's file system part: the daemon's state directory, the
 * command account's home, an empty `.tmp` (emptied in place, so a template
 * that mounts it at `/tmp` keeps a valid mount; without such a mount, runsc
 * gives `/tmp` its own memory-backed tmpfs) and the git dependency
 * directory, and the media directory (the daemon's, kept as it is). Removes
 * the clean-stop marker and says whether it was there.
 */
export function prepareWorkspace(layout: Layout, runAs: RunAs): PreviousStop {
  fs.mkdirSync(layout.root, { recursive: true });
  const isNew = !fs.existsSync(layout.state);
  realDirectory(layout.state, null);
  fs.chmodSync(layout.state, 0o755);
  realDirectory(layout.staging, null, { empty: true });
  realDirectory(layout.checkoutState, null);
  realDirectory(layout.dockerCliConfig, null);
  // Kept across starts, like `.media`: a stack the model started by hand may still name one.
  realDirectory(layout.composeOverrides, null);
  fs.chmodSync(layout.composeOverrides, 0o755);
  let previous: PreviousStop = isNew ? 'new' : 'unclean';
  if (fs.existsSync(layout.cleanStop)) {
    previous = 'clean';
    fs.rmSync(layout.cleanStop, { force: true });
  }
  realDirectory(layout.home, runAs);
  realDirectory(layout.tmp, runAs, { empty: true });
  realDirectory(layout.gitDeps, runAs);
  realDirectory(layout.media, null);
  fs.chmodSync(layout.media, 0o755);
  return previous;
}
