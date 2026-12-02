import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RequestError } from './errors.js';
import {
  realDirectory,
  UnsafeWorkspaceError,
  verifyDaemonPath,
  type DaemonAccount,
  type Layout,
} from './layout.js';
import type { Logger } from './log.js';
import {
  SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN,
  SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES,
  SANDBOX_COMPOSE_OVERRIDES_KEPT,
  type ComposeOverrideResult,
  type RemoveComposeOverridesResult,
} from './protocol.js';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
const ID_RE = new RegExp(`^${SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN}$`);
const STORED_RE = new RegExp(`^${SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN}\\.yml$`);

/** `PUT /v1/compose-overrides/<id>`'s id, or 400. */
export function validateOverrideId(raw: string): string {
  if (!ID_RE.test(raw)) {
    throw new RequestError(
      400,
      'invalid-override-id',
      `an override id matches ${SANDBOX_COMPOSE_OVERRIDE_ID_PATTERN}`,
    );
  }
  return raw;
}

/**
 * The generated Compose overrides (README "Compose overrides"):
 * `/workspace/.sandbox/compose-overrides/<id>.yml`, outside every checkout,
 * so nothing a command does in a checkout can take the override's place or
 * lose its bytes to it. The directory belongs to the daemon (root, 0755 in
 * the image) and each file is 0644: `docker compose`, run as the command
 * account, reads them, and no command can add, replace or link anything
 * there, nor rename the directory or its parents (the start makes and
 * verifies `/workspace` and `.sandbox` the daemon's; each store checks them
 * again and refuses with 500 `workspace-unsafe` if they no longer are). A
 * store writes a new temporary file and renames it over `<id>.yml` (a link
 * at that name is replaced, never followed), all by names relative to the
 * directory opened with `O_NOFOLLOW`. It keeps the
 * `SANDBOX_COMPOSE_OVERRIDES_KEPT` written last and removes anything else.
 * Only `DELETE /v1/compose-overrides` (the `static` provider's close and
 * reset) empties the directory; a start keeps it.
 */
export class ComposeOverrides {
  private readonly dir: string;

  constructor(private readonly deps: { layout: Layout; account: DaemonAccount; log: Logger }) {
    this.dir = deps.layout.composeOverrides;
  }

  /**
   * `DELETE /v1/compose-overrides`: empties the directory (the same checks
   * as a store), so a later test scenario can't read an earlier one's
   * overrides; `removed` counts the stored overrides.
   */
  removeAll(): RemoveComposeOverridesResult {
    const dir = this.openDirectory();
    let removed = 0;
    try {
      for (const { name, at } of entries(dir)) {
        if (STORED_RE.test(name) && fs.lstatSync(at, { throwIfNoEntry: false })?.isFile())
          removed += 1;
        fs.rmSync(at, { recursive: true, force: true });
      }
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
    this.deps.log('compose-overrides-removed', { removed });
    return { removed };
  }

  /** Stores `content` as `<id>.yml`; answers the path to pass with `-f`. */
  store(id: string, content: Buffer): ComposeOverrideResult {
    validateOverrideId(id);
    if (content.length > SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES) {
      throw new RequestError(
        413,
        'too-large',
        `an override may have at most ${SANDBOX_COMPOSE_OVERRIDE_MAX_BYTES} bytes`,
      );
    }
    const name = `${id}.yml`;
    const dir = this.openDirectory();
    const at = (entry: string) => `/proc/self/fd/${dir}/${entry}`;
    try {
      const temp = `.writing-${randomBytes(8).toString('hex')}`;
      try {
        const fd = fs.openSync(at(temp), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644);
        try {
          fs.writeFileSync(fd, content);
          fs.fchmodSync(fd, 0o644);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        try {
          fs.renameSync(at(temp), at(name));
        } catch (err) {
          // Only a directory at the name stops a rename: it goes, then the rename again.
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EISDIR' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err;
          fs.rmSync(at(name), { recursive: true, force: true });
          fs.renameSync(at(temp), at(name));
        }
      } finally {
        fs.rmSync(at(temp), { force: true });
      }
      fs.fsyncSync(dir);
      this.prune(dir, name);
    } finally {
      fs.closeSync(dir);
    }
    this.deps.log('compose-override-stored', { id, bytes: content.length });
    return { path: path.join(this.dir, name) };
  }

  /**
   * The directory, opened without following a link once its parents,
   * `/workspace` and `.sandbox`, are verified to be the daemon's still
   * (`verifyDaemonPath`); a link or file in its place is replaced by a
   * directory (as at the start), one of another uid is refused, and its mode
   * is 0755 again.
   */
  private openDirectory(): number {
    const { layout, account } = this.deps;
    const open = () => fs.openSync(this.dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    let fd: number;
    try {
      verifyDaemonPath([layout.root, layout.state], account);
      try {
        fd = open();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw err;
        realDirectory(this.dir, null);
        fd = open();
      }
      const { uid } = fs.fstatSync(fd);
      if (uid !== account.uid) {
        fs.closeSync(fd);
        throw new UnsafeWorkspaceError(
          `${this.dir} belongs to uid ${uid}, not the daemon's uid ${account.uid}`,
        );
      }
    } catch (err) {
      if (!(err instanceof UnsafeWorkspaceError)) throw err;
      this.deps.log('workspace-unsafe', { error: err.message });
      throw new RequestError(500, 'workspace-unsafe', err.message);
    }
    fs.fchmodSync(fd, 0o755);
    return fd;
  }

  /**
   * Removes everything but stored overrides (a temporary file a crash
   * left), and the stored ones beyond the newest
   * `SANDBOX_COMPOSE_OVERRIDES_KEPT`; `keep` always stays.
   */
  private prune(dir: number, keep: string): void {
    const stored: { at: Buffer; mtimeMs: number }[] = [];
    let removed = 0;
    for (const { name, at } of entries(dir)) {
      if (name === keep) continue;
      const stat = fs.lstatSync(at, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (STORED_RE.test(name) && stat.isFile()) {
        stored.push({ at, mtimeMs: stat.mtimeMs });
        continue;
      }
      fs.rmSync(at, { recursive: true, force: true });
      removed += 1;
    }
    stored.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { at } of stored.slice(SANDBOX_COMPOSE_OVERRIDES_KEPT - 1)) {
      fs.rmSync(at, { force: true });
      removed += 1;
    }
    if (removed > 0) this.deps.log('compose-overrides-pruned', { removed });
  }
}

/**
 * The entries of the directory open at `dir`, each with its path as the
 * original bytes (`at`) and its decoded name, only to match against
 * `STORED_RE`. A name that isn't valid UTF-8 decodes to another name
 * (U+FFFD in place of the bad bytes), which `rmSync` with `force` would
 * silently miss; it never matches `STORED_RE`, so it is never counted.
 */
function entries(dir: number): { name: string; at: Buffer }[] {
  const prefix = Buffer.from(`/proc/self/fd/${dir}/`);
  return fs.readdirSync(prefix, { encoding: 'buffer' }).map((name) => ({
    name: name.toString('utf8'),
    at: Buffer.concat([prefix, name]),
  }));
}
