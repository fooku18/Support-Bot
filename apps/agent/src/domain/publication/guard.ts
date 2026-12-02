/**
 * Path containment for the agent's own trees. Restored from 79f4c4a
 * (guard.ts): `ContainmentError` and `resolveWithin`, unchanged but for the
 * shared transfer module's path; the mirror resolves every path a sandbox
 * change set names through it. The command and environment checks of the
 * local executor stay out (the sandbox runs commands).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  fsTreeLookup,
  linkOutsideMessage,
  resolveTreeLink,
} from '../../../../tree-transfer/src/transfer.js';

export class ContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainmentError';
  }
}

/**
 * Resolves `requested` inside `workspaceRoot` the way the filesystem will:
 * component by component through lstat with the shared tree resolver,
 * expanding each link where it is met and never normalizing `..` lexically
 * first. With `perCheckout`, each top-level directory is one checkout and a
 * link inside it may only lead within that checkout; a link may never lead
 * into `.git`, be absolute, or loop. A dangling link counts by where it
 * points, so a dangling escape is refused like an existing one. The
 * lexically normalized path (what a tool that normalizes before opening
 * would use) must stay inside as well. Returns the destination below the
 * real workspace root; throws ContainmentError on any escape or a missing
 * root.
 */
export function resolveWithin(
  workspaceRoot: string,
  requested: string,
  options: { perCheckout?: boolean } = {},
): string {
  const escapes = () =>
    new ContainmentError(
      `path escapes the task workspace: ${String(requested).slice(0, 120)} (use a workspace-relative path such as src/file.ts)`,
    );
  const root = path.resolve(workspaceRoot);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    throw new ContainmentError('task workspace is missing');
  }
  if (typeof requested !== 'string' || requested.includes('\0')) throw escapes();
  let relative = requested;
  if (path.isAbsolute(requested)) {
    // A textual prefix only: no lexical normalization before link expansion.
    const base = [root, realRoot].find(
      (candidate) => requested === candidate || requested.startsWith(`${candidate}/`),
    );
    if (base === undefined) throw escapes();
    relative = requested.slice(base.length);
  }
  relative = relative.replace(/^\/+/, '');
  const lexical = path.posix.normalize(relative.length === 0 ? '.' : relative);
  if (lexical === '..' || lexical.startsWith('../')) throw escapes();
  const lookup = fsTreeLookup(realRoot);
  const unitDepth = options.perCheckout === true ? 1 : 0;
  const resolved = resolveTreeLink(lookup, relative, { unitDepth });
  if (!resolved.ok || !resolveTreeLink(lookup, lexical, { unitDepth }).ok)
    throw new ContainmentError(
      `${linkOutsideMessage(relative)} (use a workspace-relative path such as src/file.ts)`,
    );
  return path.join(realRoot, ...resolved.components);
}
