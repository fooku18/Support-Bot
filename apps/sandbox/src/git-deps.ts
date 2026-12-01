import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { RequestError } from './errors.js';
import { lstatIfPresent, readdirIfPresent } from './files.js';
import type { Git } from './git.js';
import { ownNewDirectory, writeNewFile, type RunAs } from './identity.js';
import type { Layout } from './layout.js';
import type { Logger } from './log.js';
import {
  SANDBOX_GIT_BUNDLE_MAX_BYTES,
  type GitDependencyResult,
  type RemoveGitDependenciesResult,
} from './protocol.js';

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
  /** Provides and the removal run one after the other: a removal never meets a clone. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { layout: Layout; runAs: RunAs; git: Git; log: Logger }) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private repository(dep: Dependency): string {
    return path.join(this.deps.layout.gitDeps, dep.host, `${dep.path}.git`);
  }

  /**
   * The provided repositories, from the directory tree (sorted). A
   * directory that can't be read throws: a configuration without its
   * repositories would send their URLs to the network.
   */
  list(): Dependency[] {
    const found: Dependency[] = [];
    const walk = (host: string, relative: string[], depth: number) => {
      const dir = path.join(this.deps.layout.gitDeps, host, ...relative);
      for (const entry of readdirIfPresent(dir)) {
        if (!entry.isDirectory() || !SEGMENT_RE.test(entry.name)) continue;
        if (entry.name.endsWith('.git')) {
          found.push({ host, path: [...relative, entry.name.slice(0, -4)].join('/') });
        } else if (depth < MAX_SEGMENTS) {
          walk(host, [...relative, entry.name], depth + 1);
        }
      }
    };
    for (const host of readdirIfPresent(this.deps.layout.gitDeps)) {
      if (host.isDirectory() && HOST_RE.test(host.name)) walk(host.name, [], 1);
    }
    return found
      .filter((dep) => dep.path.split('/').every((segment) => SEGMENT_RE.test(segment)))
      .sort((a, b) => `${a.host}/${a.path}`.localeCompare(`${b.host}/${b.path}`));
  }

  /** Rewrites `gitconfig` from the provided repositories (on start and after each change). */
  regenerate(deps: Dependency[] = this.list()): void {
    const lines = [
      '# Written by the sandbox daemon from the repositories in this directory.',
      '# It is rewritten on every daemon start and every provided or removed dependency.',
    ];
    for (const dep of deps) {
      lines.push(`[url "${this.repository(dep)}"]`);
      for (const url of spellings(dep)) lines.push(`\tinsteadOf = ${url}`);
    }
    if (deps.length > 0) {
      lines.push('[safe]');
      for (const dep of deps) lines.push(`\tdirectory = ${this.repository(dep)}`);
    }
    const { gitConfig, gitDeps } = this.deps.layout;
    const temp = path.join(gitDeps, `.gitconfig-${randomBytes(6).toString('hex')}`);
    writeNewFile(temp, `${lines.join('\n')}\n`, 0o644, this.deps.runAs);
    fs.renameSync(temp, gitConfig);
    this.deps.log('git-deps-config', { repositories: deps.length });
  }

  /** Real directories down to the repository's parent; a link or file on the way is refused. */
  private parent(dep: Dependency): string {
    let current = this.deps.layout.gitDeps;
    for (const part of [dep.host, ...dep.path.split('/').slice(0, -1)]) {
      current = path.join(current, part);
      const stat = lstatIfPresent(current);
      if (stat === null) {
        fs.mkdirSync(current, { mode: 0o755 });
        ownNewDirectory(current, this.deps.runAs);
      } else if (!stat.isDirectory()) {
        throw new RequestError(409, 'unsafe-destination', 'a link or file is in the way');
      }
    }
    return current;
  }

  /**
   * `DELETE /v1/git-deps`: first a `gitconfig` without any rewrite, so no URL
   * resolves to a local copy any more, then everything else in the
   * directory goes (`rm` removes a link, never what it points to).
   */
  removeAll(): Promise<RemoveGitDependenciesResult> {
    return this.serial(async () => {
      const { gitDeps, gitConfig } = this.deps.layout;
      const removed = this.list().length;
      this.regenerate([]);
      // Names as bytes, as in `realDirectory`: a name that isn't UTF-8 still goes.
      const prefix = Buffer.from(`${gitDeps}/`);
      const keep = path.basename(gitConfig);
      for (const name of fs.readdirSync(gitDeps, { encoding: 'buffer' })) {
        if (name.toString('latin1') === keep) continue;
        await fs.promises.rm(Buffer.concat([prefix, name]), { recursive: true, force: true });
      }
      this.deps.log('git-deps-removed', { repositories: removed });
      return { removed };
    });
  }

  provide(dep: Dependency, body: AsyncIterable<Uint8Array>): Promise<GitDependencyResult> {
    return this.serial(() => this.place(dep, body));
  }

  private async place(
    dep: Dependency,
    body: AsyncIterable<Uint8Array>,
  ): Promise<GitDependencyResult> {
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
        const old = lstatIfPresent(final);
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
