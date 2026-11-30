import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { RequestError } from './errors.js';
import type { Git } from './git.js';
import { ownPath, type RunAs } from './identity.js';
import type { Layout } from './layout.js';
import type { Logger } from './log.js';
import { SANDBOX_GIT_BUNDLE_MAX_BYTES, type GitDependencyResult } from './protocol.js';

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const MAX_SEGMENTS = 20;

/** One provided repository: `<host>` and `<path>` without `.git`. */
export interface Dependency {
  host: string;
  path: string;
}

/**
 * A host name and a repository path: plain segments (no traversal, no
 * leading dot, none ending in `.git`), so the bare repository lands exactly
 * at `/workspace/.git-deps/<host>/<path>.git` and the directory tree alone
 * says which repositories exist.
 */
export function validateDependency(host: string, repoPath: string): Dependency {
  const segments = repoPath.split('/');
  if (
    host.length > 253 ||
    !HOST_RE.test(host) ||
    repoPath.length > 512 ||
    segments.length > MAX_SEGMENTS ||
    !segments.every(
      (segment) => SEGMENT_RE.test(segment) && !segment.toLowerCase().endsWith('.git'),
    )
  ) {
    throw new RequestError(400, 'invalid-dependency', 'invalid git dependency host or path');
  }
  return { host, path: repoPath };
}

/** The `.git`-terminated URL spellings of one repository; nothing host-wide. */
function spellings(dep: Dependency): string[] {
  return [
    `git@${dep.host}:${dep.path}.git`,
    `ssh://git@${dep.host}/${dep.path}.git`,
    `https://${dep.host}/${dep.path}.git`,
  ];
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Git dependencies the repositories' tooling clones (decision 68): each
 * arrives as a `git bundle`, is unpacked with `git clone --bare` (so no
 * configuration, hooks or credentials cross over) and is reached through
 * per-repository `insteadOf` rewrites in `/workspace/.git-deps/gitconfig`,
 * which every command gets as `GIT_CONFIG_GLOBAL`. Git matches prefixes, so
 * only the `.git`-terminated spellings are rewritten: a sibling such as
 * `<path>-client.git` is untouched, and only one literally named
 * `<path>.git…` is captured, which then fails loudly against the missing
 * local repository instead of reaching another one.
 */
export class GitDependencies {
  constructor(private readonly deps: { layout: Layout; runAs: RunAs; git: Git; log: Logger }) {}

  private repository(dep: Dependency): string {
    return path.join(this.deps.layout.gitDeps, dep.host, `${dep.path}.git`);
  }

  /** The provided repositories, from the directory tree (sorted). */
  list(): Dependency[] {
    const found: Dependency[] = [];
    const walk = (host: string, relative: string[], depth: number) => {
      const dir = path.join(this.deps.layout.gitDeps, host, ...relative);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !SEGMENT_RE.test(entry.name)) continue;
        if (entry.name.endsWith('.git')) {
          found.push({ host, path: [...relative, entry.name.slice(0, -4)].join('/') });
        } else if (depth < MAX_SEGMENTS) {
          walk(host, [...relative, entry.name], depth + 1);
        }
      }
    };
    let hosts: fs.Dirent[];
    try {
      hosts = fs.readdirSync(this.deps.layout.gitDeps, { withFileTypes: true });
    } catch {
      hosts = [];
    }
    for (const host of hosts) {
      if (host.isDirectory() && HOST_RE.test(host.name)) walk(host.name, [], 1);
    }
    return found
      .filter((dep) => dep.path.split('/').every((segment) => SEGMENT_RE.test(segment)))
      .sort((a, b) => `${a.host}/${a.path}`.localeCompare(`${b.host}/${b.path}`));
  }

  /** Rewrites `gitconfig` from the provided repositories (on start and after each one). */
  regenerate(): void {
    const lines = [
      '# Written by the sandbox daemon from the repositories in this directory.',
      '# It is rewritten on every daemon start and every provided dependency.',
    ];
    const deps = this.list();
    for (const dep of deps) {
      lines.push(`[url "${this.repository(dep)}"]`);
      for (const url of spellings(dep)) lines.push(`\tinsteadOf = ${url}`);
    }
    if (deps.length > 0) {
      lines.push('[safe]');
      for (const dep of deps) lines.push(`\tdirectory = ${this.repository(dep)}`);
    }
    const { gitConfig, gitDeps } = this.deps.layout;
    // A fresh name with O_EXCL: never written through a link a command planted.
    const temp = path.join(gitDeps, `.gitconfig-${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(temp, `${lines.join('\n')}\n`, { mode: 0o644, flag: 'wx' });
    ownPath(temp, this.deps.runAs);
    fs.renameSync(temp, gitConfig);
    this.deps.log('git-deps-config', { repositories: deps.length });
  }

  /** Real directories down to the repository's parent; a link or file on the way is refused. */
  private parent(dep: Dependency): string {
    let current = this.deps.layout.gitDeps;
    for (const part of [dep.host, ...dep.path.split('/').slice(0, -1)]) {
      current = path.join(current, part);
      const stat = lstatOrNull(current);
      if (stat === null) {
        fs.mkdirSync(current, { mode: 0o755 });
        ownPath(current, this.deps.runAs);
      } else if (!stat.isDirectory()) {
        throw new RequestError(409, 'unsafe-destination', 'a link or file is in the way');
      }
    }
    return current;
  }

  async provide(dep: Dependency, body: AsyncIterable<Uint8Array>): Promise<GitDependencyResult> {
    const { layout, git } = this.deps;
    const bundle = path.join(layout.staging, `bundle-${randomBytes(8).toString('hex')}`);
    const handle = await fs.promises.open(bundle, 'wx', 0o644);
    try {
      let bytes = 0;
      try {
        for await (const chunk of body) {
          bytes += chunk.length;
          if (bytes > SANDBOX_GIT_BUNDLE_MAX_BYTES) {
            throw new RequestError(
              413,
              'bundle-too-large',
              `the bundle exceeds ${SANDBOX_GIT_BUNDLE_MAX_BYTES} bytes`,
            );
          }
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      const parent = this.parent(dep);
      const final = this.repository(dep);
      const incoming = path.join(parent, `.incoming-${randomBytes(6).toString('hex')}.git`);
      try {
        await git.run(['clone', '--bare', '--quiet', bundle, incoming], { cwd: parent });
        // The bundle's path is the clone's origin; nothing points back at it.
        await git.run(['remote', 'remove', 'origin'], { cwd: incoming });
        const old = lstatOrNull(final);
        const aside = path.join(parent, `.old-${randomBytes(6).toString('hex')}.git`);
        if (old?.isDirectory() === true) fs.renameSync(final, aside);
        else if (old !== null) fs.rmSync(final, { force: true });
        fs.renameSync(incoming, final);
        fs.rmSync(aside, { recursive: true, force: true });
      } finally {
        fs.rmSync(incoming, { recursive: true, force: true });
      }
      this.regenerate();
      this.deps.log('git-dependency-provided', { host: dep.host, path: dep.path, bytes });
      return { repository: final, urls: spellings(dep) };
    } finally {
      fs.rmSync(bundle, { force: true });
    }
  }
}
