import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitRunner } from '../src/git.js';
import { GIT_BUNDLE_MEDIA_TYPE, type GitDependencyResult } from '../src/protocol.js';
import {
  call,
  cleanupHarnesses,
  finalLine,
  harness,
  rawStatus,
  run,
  swapBefore,
  swapBeforeListing,
  treeOf,
  writeTree,
} from './helpers.js';

afterEach(cleanupHarnesses);

const GIT_ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV }).toString('utf8');
}

/** A bundle of a one-commit repository holding `README.md` with `content`. */
function bundle(root: string, name: string, content: string): Buffer {
  const repo = path.join(root, `repo-${name}`);
  fs.mkdirSync(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  fs.writeFileSync(path.join(repo, 'README.md'), content);
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  // A hook and config in the source must not cross over.
  git(repo, 'config', 'credential.helper', 'store');
  const file = path.join(root, `${name}.bundle`);
  git(repo, 'bundle', 'create', file, '--all');
  return fs.readFileSync(file);
}

describe('git dependencies', () => {
  it('round-trip a bundle and rewrite only that repository', async () => {
    const h = harness();
    const daemon = await h.start();
    const reply = await call(daemon, 'PUT', '/v1/git-deps/gitlab.example.com/group/api', {
      raw: bundle(h.root, 'api', 'the api\n'),
      type: GIT_BUNDLE_MEDIA_TYPE,
    });
    expect(reply.status).toBe(200);
    const repository = path.join(
      h.workspace,
      '.git-deps',
      'gitlab.example.com',
      'group',
      'api.git',
    );
    expect(finalLine(reply).result).toEqual({
      repository,
      urls: [
        'git@gitlab.example.com:group/api.git',
        'ssh://git@gitlab.example.com/group/api.git',
        'https://gitlab.example.com/group/api.git',
      ],
    } satisfies GitDependencyResult);
    // A bare clone: no working tree, no origin pointing at the upload, no source config.
    expect(fs.existsSync(path.join(repository, 'HEAD'))).toBe(true);
    const config = fs.readFileSync(path.join(repository, 'config'), 'utf8');
    expect(config).not.toMatch(/origin|credential/);

    const gitconfig = fs.readFileSync(path.join(h.workspace, '.git-deps', 'gitconfig'), 'utf8');
    expect(gitconfig).toContain(`[url "${repository}"]`);
    expect(gitconfig).toContain(`directory = ${repository}`);
    expect(gitconfig).not.toMatch(
      /insteadOf = (git@|ssh:\/\/git@|https:\/\/)gitlab\.example\.com[/:]?$/m,
    );

    // Through GIT_CONFIG_GLOBAL, a command's clone resolves to the local bare repository.
    const clone = await run(daemon, {
      command: 'git clone --quiet git@gitlab.example.com:group/api.git api && cat api/README.md',
      cwd: '.tmp',
    });
    expect(clone.output).toBe('the api\n');
    expect(clone.status.exitCode).toBe(0);
    for (const url of [
      'ssh://git@gitlab.example.com/group/api.git',
      'https://gitlab.example.com/group/api.git',
    ]) {
      const resolved = await run(daemon, { command: `git ls-remote --get-url ${url}` });
      expect(resolved.output.trim()).toBe(repository);
    }

    // A sibling on the same host is not rewritten.
    const sibling = await run(daemon, {
      command: 'git ls-remote --get-url git@gitlab.example.com:group/api-client.git',
    });
    expect(sibling.output.trim()).toBe('git@gitlab.example.com:group/api-client.git');
    // The accepted residual: a repository literally named `api.git…` is captured and fails loudly.
    const captured = await run(daemon, {
      command:
        'git ls-remote --get-url git@gitlab.example.com:group/api.git-tools.git; ' +
        'git clone --quiet git@gitlab.example.com:group/api.git-tools.git tools',
      cwd: '.tmp',
    });
    expect(captured.output).toContain(`${repository}-tools.git`);
    expect(captured.output).toMatch(/does not appear to be a git repository|does not exist/);
    expect(captured.status.exitCode).not.toBe(0);
  });

  it('replace a provided repository and regenerate the config on start', async () => {
    const h = harness();
    const first = await h.start();
    const route = '/v1/git-deps/gitlab.example.com/group/sub/lib';
    await call(first, 'PUT', route, {
      raw: bundle(h.root, 'v1', 'one\n'),
      type: GIT_BUNDLE_MEDIA_TYPE,
    });
    await call(first, 'PUT', route, {
      raw: bundle(h.root, 'v2', 'two\n'),
      type: GIT_BUNDLE_MEDIA_TYPE,
    });
    const clone = await run(first, {
      command:
        'git clone --quiet https://gitlab.example.com/group/sub/lib.git lib && cat lib/README.md',
      cwd: '.tmp',
    });
    expect(clone.output).toBe('two\n');
    await first.shutdown();
    const gitconfig = path.join(h.workspace, '.git-deps', 'gitconfig');
    fs.writeFileSync(gitconfig, '# changed by a command\n');
    await h.start();
    expect(fs.readFileSync(gitconfig, 'utf8')).toContain(
      'insteadOf = git@gitlab.example.com:group/sub/lib.git',
    );
    const leftovers = fs
      .readdirSync(path.join(h.workspace, '.git-deps', 'gitlab.example.com', 'group', 'sub'))
      .sort();
    expect(leftovers).toEqual(['lib.git']);
  });

  it('DELETE /v1/git-deps removes every repository and its rewrites, never what a link points to', async () => {
    const h = harness();
    const daemon = await h.start();
    const put = (route: string, name: string) =>
      call(daemon, 'PUT', route, {
        raw: bundle(h.root, name, `${name}\n`),
        type: GIT_BUNDLE_MEDIA_TYPE,
      });
    expect(
      finalLine(await put('/v1/git-deps/gitlab.example.com/group/api', 'api')).result,
    ).toBeDefined();
    expect(
      finalLine(await put('/v1/git-deps/git.example.org/team/sub/lib', 'lib')).result,
    ).toBeDefined();
    const deps = path.join(h.workspace, '.git-deps');
    // What a command left there goes too; a link goes, never its target.
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
    fs.symlinkSync(outside, path.join(deps, 'evil.example.com'));
    fs.mkdirSync(path.join(deps, 'stray', 'deeper'), { recursive: true });
    const getUrl = 'git ls-remote --get-url git@gitlab.example.com:group/api.git';
    expect((await run(daemon, { command: getUrl })).output.trim()).toBe(
      path.join(deps, 'gitlab.example.com', 'group', 'api.git'),
    );

    const reply = await call(daemon, 'DELETE', '/v1/git-deps');
    expect(reply.status).toBe(200);
    expect(finalLine(reply)).toEqual({ result: { removed: 2 } });
    expect(fs.readdirSync(deps)).toEqual(['gitconfig']);
    expect(fs.readFileSync(path.join(deps, 'gitconfig'), 'utf8')).not.toMatch(
      /\[url|insteadOf|\[safe/,
    );
    expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
    // The URL is the network's again.
    expect((await run(daemon, { command: getUrl })).output.trim()).toBe(
      'git@gitlab.example.com:group/api.git',
    );
    expect(h.lines).toContainEqual({ event: 'git-deps-removed', repositories: 2 });

    // Nothing left: nothing removed. A dependency can be provided again.
    expect(finalLine(await call(daemon, 'DELETE', '/v1/git-deps'))).toEqual({
      result: { removed: 0 },
    });
    expect(
      finalLine(await put('/v1/git-deps/gitlab.example.com/group/api', 'again')).result,
    ).toBeDefined();
    const clone = await run(daemon, {
      command:
        'git clone --quiet https://gitlab.example.com/group/api.git api && cat api/README.md',
      cwd: '.tmp',
    });
    expect(clone.output).toBe('again\n');
  });

  it('refuse traversal, links and bad bundles', async () => {
    const h = harness();
    const daemon = await h.start();
    const raw = bundle(h.root, 'x', 'x\n');
    for (const route of [
      '/v1/git-deps/gitlab.example.com/group/../x',
      '/v1/git-deps/gitlab.example.com/group/%2e%2e/x',
      '/v1/git-deps/gitlab.example.com/.hidden/x',
      '/v1/git-deps/gitlab.example.com/group/x.git',
      '/v1/git-deps/gitlab.example.com/a.git/x',
      '/v1/git-deps/Bad_Host/group/x',
      '/v1/git-deps/../group/x',
      '/v1/git-deps/gitlab.example.com/group//x',
    ]) {
      expect(await rawStatus(daemon, 'PUT', route, raw, GIT_BUNDLE_MEDIA_TYPE), route).toBe(400);
    }
    const outside = path.join(h.root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(h.workspace, '.git-deps', 'evil.example.com'));
    const linked = await call(daemon, 'PUT', '/v1/git-deps/evil.example.com/group/x', {
      raw,
      type: GIT_BUNDLE_MEDIA_TYPE,
    });
    expect(finalLine(linked).error?.code).toBe('unsafe-destination');
    expect(fs.readdirSync(outside)).toEqual([]);
    const broken = await call(daemon, 'PUT', '/v1/git-deps/gitlab.example.com/group/x', {
      raw: Buffer.from('not a bundle'),
      type: GIT_BUNDLE_MEDIA_TYPE,
    });
    expect(finalLine(broken).error?.code).toBe('git-failed');
    expect(
      fs.existsSync(path.join(h.workspace, '.git-deps', 'gitlab.example.com', 'group', 'x.git')),
    ).toBe(false);
    expect(
      (
        await call(daemon, 'PUT', '/v1/git-deps/gitlab.example.com/group/x', {
          raw,
          type: 'text/plain',
        })
      ).status,
    ).toBe(415);
    expect(fs.readdirSync(path.join(h.workspace, '.sandbox', 'staging'))).toEqual([]);
  });

  it('fail instead of dropping a provided repository whose directory cannot be read', async () => {
    const h = harness();
    const daemon = await h.start();
    const route = (repo: string) => `/v1/git-deps/gitlab.example.com/group/${repo}`;
    const put = (repo: string) =>
      call(daemon, 'PUT', route(repo), {
        raw: bundle(h.root, repo, `${repo}\n`),
        type: GIT_BUNDLE_MEDIA_TYPE,
      });
    expect(finalLine(await put('api')).result).toBeDefined();
    const gitconfig = path.join(h.workspace, '.git-deps', 'gitconfig');
    const before = fs.readFileSync(gitconfig, 'utf8');
    const group = path.join(h.workspace, '.git-deps', 'gitlab.example.com', 'group');
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((target, options) => {
      if (target === group) {
        throw Object.assign(new Error(`EIO: i/o error, scandir '${group}'`), { code: 'EIO' });
      }
      return readdir(target, options as { withFileTypes: true });
    }) as typeof fs.readdirSync);
    const reply = await put('web');
    vi.restoreAllMocks();
    expect(finalLine(reply).error?.message).toMatch(/EIO/);
    // The configuration still rewrites the repository it could not list.
    expect(fs.readFileSync(gitconfig, 'utf8')).toBe(before);
    expect(before).toContain('git@gitlab.example.com:group/api.git');
  });

  it('stop git and fail when it writes more than the output bound', async () => {
    const h = harness();
    const repo = path.join(h.root, 'many');
    fs.mkdirSync(repo);
    git(repo, 'init', '--quiet', '--initial-branch=main');
    for (let i = 0; i < 50; i += 1) fs.writeFileSync(path.join(repo, `file-${i}.txt`), 'x');
    const bounded = gitRunner(null, {
      path: process.env.PATH ?? '',
      home: h.root,
      maxStdoutBytes: 64,
    });
    await expect(bounded.run(['ls-files', '--others', '-z'], { cwd: repo })).rejects.toThrow(
      'git ls-files wrote more than 64 bytes',
    );
    const enough = gitRunner(null, { path: process.env.PATH ?? '', home: h.root });
    const out = await enough.run(['ls-files', '--others', '-z'], { cwd: repo });
    expect(out.toString('utf8').split('\0').filter(Boolean)).toHaveLength(50);
  });

  it('overrides local hooks and implicit maintenance only in daemon Git', async () => {
    const h = harness();
    git(h.root, 'init', '--quiet');
    const maintenance = gitRunner(null, { path: GIT_ENV.PATH, home: h.root });
    const options = { cwd: h.root };
    for (const [key, local, safe] of [
      ['core.fsmonitor', '/example/monitor', 'false'],
      ['core.hooksPath', '/example/hooks', '/dev/null'],
      ['maintenance.auto', 'true', 'false'],
    ] as const) {
      git(h.root, 'config', '--local', key, local);
      const effective = await maintenance.run(['config', '--get', key], options);
      expect(effective.toString().trim()).toBe(safe);
      expect(git(h.root, 'config', '--get', key).trim()).toBe(local);
    }
  });

  it('times out and kills descendants holding Git output pipes open after Git exits', async () => {
    const h = harness();
    fs.writeFileSync(path.join(h.root, 'git'), '#!/bin/sh\nsleep 5 &\necho "$!" > child-pid\n', {
      mode: 0o755,
    });
    const maintenance = gitRunner(null, {
      path: `${h.root}:${GIT_ENV.PATH}`,
      home: h.root,
      timeoutMs: 500,
    });
    await expect(maintenance.run(['ls-files'], { cwd: h.root })).rejects.toThrow(
      'git ls-files timed out after 500 ms',
    );
    const pid = fs.readFileSync(path.join(h.root, 'child-pid'), 'utf8').trim();
    const status = `/proc/${pid}/status`;
    await vi.waitFor(() => {
      if (fs.existsSync(status)) expect(fs.readFileSync(status, 'utf8')).toMatch(/^State:\s+Z/m);
    });
  });
});

describe('git dependencies whose intermediate directory a command swaps for a link', () => {
  const route = '/v1/git-deps/gitlab.example.com/group/sub/lib';

  /**
   * `lib` provided once and a directory outside `.git-deps` holding
   * `outside`; `linkAway` is the command: it moves `group` to `moved-group`
   * (inside `.git-deps`) and puts a link to the outside directory in its place.
   */
  async function racing(outside: Record<string, string>) {
    const h = harness();
    const daemon = await h.start();
    const put = (name: string) =>
      call(daemon, 'PUT', route, {
        raw: bundle(h.root, name, `${name}\n`),
        type: GIT_BUNDLE_MEDIA_TYPE,
      });
    expect(finalLine(await put('one')).result).toBeDefined();
    const host = path.join(h.workspace, '.git-deps', 'gitlab.example.com');
    const elsewhere = path.join(h.root, 'outside');
    writeTree(elsewhere, outside);
    const linkAway = () => {
      fs.renameSync(path.join(host, 'group'), path.join(host, 'moved-group'));
      fs.symlinkSync(elsewhere, path.join(host, 'group'));
    };
    return { daemon, put, host, elsewhere, linkAway };
  }

  const readme = (repository: string) =>
    git(repository, '--git-dir', repository, 'show', 'HEAD:README.md');

  it('replace the repository in the parent pinned before the clone when a parent becomes a link', async () => {
    const { put, host, elsewhere, linkAway } = await racing({
      'sub/lib.git/marker': 'precious\n',
    });
    const before = treeOf(elsewhere);
    // Right before the old repository is moved aside.
    const swapped = swapBefore(
      [['renameSync', 0]],
      (target) => path.basename(target) === 'lib.git',
      linkAway,
    );
    const reply = await put('two');
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply).result).toBeDefined();
    expect(readme(path.join(host, 'moved-group', 'sub', 'lib.git'))).toBe('two\n');
  });

  it('remove the old repository through the parent it pinned when a parent becomes a link', async () => {
    const { put, host, elsewhere, linkAway } = await racing({ 'sub/keep.txt': 'keep\n' });
    let planted = '';
    const swapped = swapBefore(
      [
        ['rmSync', 0],
        ['unlinkSync', 0],
      ],
      (target) => path.basename(target).startsWith('.old-'),
      (target) => {
        // The outside directory holds a directory of the very name the removal goes for.
        planted = path.join(elsewhere, 'sub', path.basename(target), 'precious.txt');
        writeTree(elsewhere, { [path.relative(elsewhere, planted)]: 'precious\n' });
        linkAway();
      },
    );
    const reply = await put('two');
    vi.restoreAllMocks();
    expect(swapped()).toBe(1);
    expect(fs.readFileSync(planted, 'utf8')).toBe('precious\n');
    expect(fs.readFileSync(path.join(elsewhere, 'sub', 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(finalLine(reply).result).toBeDefined();
    expect(fs.readdirSync(path.join(host, 'moved-group', 'sub'))).toEqual(['lib.git']);
  });

  it('DELETE /v1/git-deps never lists or removes through a directory swapped for a link', async () => {
    const { daemon, host, elsewhere, linkAway } = await racing({
      'victim.txt': 'precious\n',
      'sub/lib.git/marker': 'precious\n',
    });
    const before = treeOf(elsewhere);
    // The command swaps `group` right before the removal lists it (after the
    // walk that counts the provided repositories).
    const hook = swapBeforeListing(path.join(host, 'group'), linkAway, 1);
    let reply: Awaited<ReturnType<typeof call>>;
    try {
      reply = await call(daemon, 'DELETE', '/v1/git-deps');
    } finally {
      hook.restore();
    }
    expect(hook.swapped()).toBe(1);
    expect(treeOf(elsewhere)).toEqual(before);
    expect(finalLine(reply)).toEqual({ result: { removed: 1 } });
    expect(fs.readdirSync(path.dirname(host))).toEqual(['gitconfig']);
  });
});
