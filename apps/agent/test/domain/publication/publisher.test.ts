/**
 * Trusted Git transport: clone, staging commit, and lease-guarded push
 * against real Git remotes. Restored from 79f4c4a; adapted to the shared
 * tree transfer, the intent without `attempt`, and the first publication on
 * the clone's base (`baseRepository`).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { buildTreeManifest } from '../../../../tree-transfer/src/transfer.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkoutCiJobs } from '../../../src/domain/publication/ci-jobs.js';
import { createHash, randomBytes } from 'node:crypto';
import type { GitLabProjectIdentity } from '../../../src/domain/publication/gitlab-policy.js';
import { configureOutbound } from '../../../src/infrastructure/outbound.js';
import {
  buildStagingCommit,
  changedPaths,
  cloneApprovedProject,
  cloneTaskBranch,
  lsRemoteHead,
  pushTaskBranch,
  readIntent,
  writeIntent,
  PublisherError,
  classifyGitFailure,
  redactGitStderr,
  trustedGitEnv,
  type CommitIdentity,
  type PublisherOptions,
} from '../../../src/domain/publication/publisher.js';
import { SYNTHETIC_GIT_BROKER } from '../../git-broker-fixture.js';
import { GIT_BROKER_NOT_SENT_MARKER } from '../../../src/contracts/git-broker.js';

const BROKER_URL = 'http://cli-runtime.example.test:9877/git/ti_0123456789abcdef/g/p.git/';
/** What git prints when the broker refuses the push's advertisement with its own 503. */
const ADVERTISEMENT_REFUSED = [
  `remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy`,
  `fatal: unable to access '${BROKER_URL}': The requested URL returned error: 503`,
].join('\n');
/** What git prints for a 503 on the receive-pack request (the mesh, after forwarding it). */
const RECEIVE_PACK_503 = [
  'error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503',
  'send-pack: unexpected disconnect while reading sideband packet',
  'fatal: the remote end hung up unexpectedly',
].join('\n');

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr).slice(0, 300)}`);
  }
}

function makeRemote(): { remoteDir: string; transportUrl: string; seedCommit: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-remote-'));
  const remoteDir = path.join(base, 'remote.git');
  fs.mkdirSync(remoteDir, { recursive: true });
  git(remoteDir, ['init', '--bare', '-q', '--initial-branch=main']);
  const seed = path.join(base, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '--initial-branch=main']);
  git(seed, ['config', 'user.email', 'test@local']);
  git(seed, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(seed, 'README.md'), '# test\n');
  fs.writeFileSync(path.join(seed, 'greet.js'), 'module.exports = () => "hi";\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', 'seed']);
  git(seed, ['remote', 'add', 'origin', remoteDir]);
  git(seed, ['push', '-q', 'origin', 'main']);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: seed, encoding: 'utf8' });
  return { remoteDir, transportUrl: `file://${remoteDir}`, seedCommit: String(head.stdout).trim() };
}

/** A push names the workspace its task branch belongs to. */
function pushTask(options: Omit<Parameters<typeof pushTaskBranch>[0], 'workspaceId'>) {
  return pushTaskBranch({
    ...options,
    workspaceId: options.taskBranch.replace(/^support-agent\//, ''),
  });
}

describe('trusted Git transport (real Git remotes)', () => {
  let base: string;
  let remote: { remoteDir: string; transportUrl: string; seedCommit: string };
  let work: string;
  let identity: GitLabProjectIdentity;
  let options: PublisherOptions;
  let author: CommitIdentity;

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-work-'));
    work = base;
    remote = makeRemote();
    identity = {
      host: '127.0.0.1',
      projectId: 4242,
      canonicalPath: 'g/p',
      transportUrl: remote.transportUrl,
      targetBranch: 'main',
    };
    options = { identity, broker: SYNTHETIC_GIT_BROKER };
    author = { name: 'Support Agent Bot', email: 'support-agent-bot@example.test' };
  });

  afterEach(async () => {
    fs.rmSync(path.dirname(remote.remoteDir), { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  const snapshotOf = (dir: string, paths: string[]): Array<{ path: string; content: Buffer }> =>
    paths.map((p) => ({ path: p, content: fs.readFileSync(path.join(dir, p)) }));

  // Streamed publication candidate (transfer manifest + file reader).
  const manifestOf = (dir: string) => {
    const manifest = buildTreeManifest(
      dir,
      { maxFiles: 100, maxFileBytes: 1_000_000, maxTotalBytes: 5_000_000 },
      'checkout',
    );
    return { manifest, read: (rel: string) => fs.createReadStream(path.join(dir, rel)) };
  };

  it('lists unquoted changed paths against a commit, committed ones too, and observes cancellation', async () => {
    const seed = path.join(path.dirname(remote.remoteDir), 'seed');
    const filename = 'a\nと';
    fs.writeFileSync(path.join(seed, filename), '');
    const nested = path.join(seed, ...Array<string>(10).fill('界'.repeat(75)));
    fs.mkdirSync(nested, { recursive: true });
    // Git's quoted output would exceed the 8 MiB buffered transport limit.
    for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(nested, String(i)), '');
    const { changed } = await changedPaths(seed, remote.seedCommit);
    expect(changed).toHaveLength(1001);
    expect(changed).toContain(filename);
    // A clean status is no base: what was committed since is changed too.
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-qm', 'later']);
    expect((await changedPaths(seed, remote.seedCommit)).changed).toHaveLength(1001);
    await expect(changedPaths(seed, remote.seedCommit, AbortSignal.abort())).rejects.toThrow();
  });

  it('selects CI jobs for all paths and keeps removed, changed and unreadable definitions visible', async () => {
    const dir = path.join(path.dirname(remote.remoteDir), 'seed');
    const file = path.join(dir, '.gitlab-ci.yml');
    const source = 'removed: {script: old}\nunit: {script: original}\n';
    fs.writeFileSync(file, source);
    git(dir, ['add', '.gitlab-ci.yml']);
    git(dir, ['commit', '-qm', 'CI']);
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).stdout.trim();
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, String(i)), '');
    fs.mkdirSync(path.join(dir, 'z'));
    fs.writeFileSync(path.join(dir, 'z', '.odd\nname'), '');
    fs.writeFileSync(
      file,
      "unit: {script: candidate, rules: [{changes: ['z/*']}]}\nskip: {script: skip, rules: [{changes: ['elsewhere/*']}]}\n",
    );
    const { jobs } = await checkoutCiJobs(dir, commit);
    expect(jobs).toMatchObject([
      { name: 'unit', command: expect.stringContaining('candidate') },
      { name: 'removed', base: true, reason: 'removed by this change' },
      { name: 'unit', base: true, command: expect.stringContaining('original') },
    ]);
    fs.writeFileSync(file, "unit: {script: candidate, rules: [{changes: ['elsewhere/*']}]}\n");
    expect((await checkoutCiJobs(dir, commit)).jobs).toContainEqual(
      expect.objectContaining({
        name: 'unit',
        base: true,
        command: expect.stringContaining('original'),
      }),
    );
    fs.writeFileSync(file, 'include: [local.yml]\nunit: {script: candidate}\n');
    expect((await checkoutCiJobs(dir, commit)).jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: null, reason: expect.stringContaining('include') }),
        expect.objectContaining({ name: 'unit', reason: expect.stringContaining('include') }),
      ]),
    );
    fs.unlinkSync(file);
    fs.symlinkSync('README.md', file);
    expect((await checkoutCiJobs(dir, commit)).jobs[0]).toMatchObject({
      name: null,
      reason: expect.stringContaining('could not be read'),
    });
  });

  it('keeps a confirmed push uncertain when the subsequent read is denied', async () => {
    const dir = path.join(path.dirname(remote.remoteDir), 'seed');
    const bindir = path.join(work, 'bin');
    fs.mkdirSync(bindir);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const marker = path.join(work, 'pushed');
    fs.writeFileSync(
      path.join(bindir, 'git'),
      `#!/bin/sh
if [ "$1" = ls-remote ] && [ -e "${marker}" ]; then
  echo 'authentication failed' >&2
  exit 128
fi
"${realGit}" "$@" || exit $?
if [ "$1" = push ]; then touch "${marker}"; fi
`,
      { mode: 0o755 },
    );
    const old = process.env.PATH;
    process.env.PATH = `${bindir}:${old}`;
    const branch = 'support-agent/abcdef1234567890';
    try {
      await expect(
        pushTask({
          ...options,
          stagingDir: dir,
          taskBranch: branch,
          expectedRemoteHead: null,
        }),
      ).rejects.toMatchObject({
        terminal: false,
        uncertain: true,
        message: expect.stringContaining(remote.seedCommit),
      });
      expect(
        spawnSync(realGit, ['rev-parse', branch], {
          cwd: remote.remoteDir,
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe(remote.seedCommit);
    } finally {
      process.env.PATH = old;
    }
  });

  /** Runs `pushTask` with a git whose push fails with `stderr`. */
  async function failedPush(stderr: string) {
    const dir = path.join(path.dirname(remote.remoteDir), 'seed');
    const bindir = fs.mkdtempSync(path.join(work, 'bin-'));
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bindir, 'stderr.txt'), `${stderr}\n`);
    fs.writeFileSync(
      path.join(bindir, 'git'),
      `#!/bin/sh
if [ "$1" = push ]; then
  cat '${path.join(bindir, 'stderr.txt')}' >&2
  exit 1
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const old = process.env.PATH;
    process.env.PATH = `${bindir}:${old}`;
    let refused = 0;
    try {
      const error = await pushTask({
        ...options,
        stagingDir: dir,
        taskBranch: 'support-agent/abcdef1234567890',
        expectedRemoteHead: null,
        refusedPush: () => {
          refused += 1;
        },
      }).then(
        () => null,
        (err: unknown) => err,
      );
      return { error, refused };
    } finally {
      process.env.PATH = old;
    }
  }

  it('settles a push whose advertisement the Git broker refused as refused, never uncertain', async () => {
    // The broker is busy for the push's first request: git sends nothing more.
    const { error, refused } = await failedPush(ADVERTISEMENT_REFUSED);
    expect(error).toMatchObject({
      terminal: false,
      uncertain: false,
      notSent: true,
      message: expect.stringMatching(/^Git broker refused the request before GitLab \(HTTP 503\)/),
    });
    expect(refused).toBe(1);
  });

  it('tries a confirmation read again while the Git broker is busy, never a push', async () => {
    const dir = path.join(path.dirname(remote.remoteDir), 'seed');
    const bindir = fs.mkdtempSync(path.join(work, 'bin-'));
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const calls = path.join(bindir, 'calls');
    const refused = path.join(bindir, 'refused.txt');
    fs.writeFileSync(refused, `${ADVERTISEMENT_REFUSED}\n`);
    // Busy for the first read after the push and for every push.
    fs.writeFileSync(
      path.join(bindir, 'git'),
      `#!/bin/sh
case "$1" in ls-remote|push) echo "$1" >> '${calls}' ;; esac
if [ "$1" = ls-remote ] && [ -e '${bindir}/pushed' ] && [ ! -e '${bindir}/busy-once' ]; then
  touch '${bindir}/busy-once'
  cat '${refused}' >&2
  exit 128
fi
if [ "$1" = push ] && [ -e '${bindir}/push-busy' ]; then
  cat '${refused}' >&2
  exit 128
fi
"${realGit}" "$@" || exit $?
if [ "$1" = push ]; then touch '${bindir}/pushed'; fi
`,
      { mode: 0o755 },
    );
    const old = process.env.PATH;
    process.env.PATH = `${bindir}:${old}`;
    const head = spawnSync(realGit, ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
    try {
      await expect(
        pushTask({
          ...options,
          stagingDir: dir,
          taskBranch: 'support-agent/abcdef1234567890',
          expectedRemoteHead: null,
        }),
      ).resolves.toEqual({ remoteHead: head.stdout.trim(), alreadyPresent: false });
      expect(fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean)).toEqual([
        'ls-remote',
        'push',
        'ls-remote',
        'ls-remote',
      ]);
      // A busy push is refused once, never tried again.
      fs.writeFileSync(calls, '');
      fs.writeFileSync(path.join(bindir, 'push-busy'), '');
      await expect(
        pushTask({
          ...options,
          stagingDir: dir,
          taskBranch: 'support-agent/1234567890abcdef',
          expectedRemoteHead: null,
        }),
      ).rejects.toMatchObject({ notSent: true, uncertain: false });
      expect(fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean)).toEqual([
        'ls-remote',
        'push',
      ]);
    } finally {
      process.env.PATH = old;
    }
  });

  /** A git on PATH from `script` (a shell body); `calls` lists the reads and pushes it saw. */
  function fakeGit(script: (dirs: { bindir: string; realGit: string; refused: string }) => string) {
    const bindir = fs.mkdtempSync(path.join(work, 'bin-'));
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const refused = path.join(bindir, 'refused.txt');
    fs.writeFileSync(refused, `${ADVERTISEMENT_REFUSED}\n`);
    fs.writeFileSync(
      path.join(bindir, 'git'),
      `#!/bin/sh
case "$1" in ls-remote|push) echo "$1" >> '${bindir}/calls' ;; esac
${script({ bindir, realGit, refused })}
`,
      { mode: 0o755 },
    );
    const old = process.env.PATH;
    process.env.PATH = `${bindir}:${old}`;
    const calls = () => {
      const file = path.join(bindir, 'calls');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    };
    /** Aborts once `count` calls were seen and the last one had time to end (inside its backoff). */
    const abortAfter = (count: number) => {
      const controller = new AbortController();
      const timer = setInterval(() => {
        if (calls().length < count) return;
        clearInterval(timer);
        setTimeout(() => controller.abort(), 200);
      }, 10);
      return { signal: controller.signal, stop: () => clearInterval(timer) };
    };
    return { calls, abortAfter, restore: () => (process.env.PATH = old) };
  }

  it('starts no read attempt the deadline leaves too little time for', async () => {
    // A slow busy refusal, then an advertisement that stalls with its pipes
    // held open past a kill (as Git's HTTP helper does).
    const fake = fakeGit(
      ({ bindir, realGit, refused }) => `if [ "$1" = ls-remote ]; then
  if [ "$(wc -l < '${bindir}/calls')" -eq 1 ]; then sleep 2.5; cat '${refused}' >&2; exit 128; fi
  sleep 4 &
  wait
  exit 128
fi
exec "${realGit}" "$@"`,
    );
    const started = Date.now();
    try {
      await expect(
        lsRemoteHead(identity, 'main', SYNTHETIC_GIT_BROKER, 5_000),
      ).rejects.toMatchObject({ notSent: true });
      expect(Date.now() - started).toBeLessThan(5_500);
      expect(fake.calls()).toEqual(['ls-remote']);
    } finally {
      fake.restore();
    }
  });

  it('stops a busy read at cancellation: before a push nothing is sent, after it the push stays uncertain', async () => {
    const dir = path.join(path.dirname(remote.remoteDir), 'seed');
    const taskBranch = 'support-agent/abcdef1234567890';
    // Busy for every read before the push: the pre-check is cancelled in its backoff.
    let fake = fakeGit(
      ({ realGit, refused }) => `if [ "$1" = ls-remote ]; then cat '${refused}' >&2; exit 128; fi
exec "${realGit}" "$@"`,
    );
    let refusedPushes = 0;
    try {
      const cancel = fake.abortAfter(1);
      const error = await pushTask({
        ...options,
        signal: cancel.signal,
        stagingDir: dir,
        taskBranch,
        expectedRemoteHead: null,
        refusedPush: () => (refusedPushes += 1),
      }).then(
        () => null,
        (err: unknown) => err,
      );
      cancel.stop();
      expect(error).toMatchObject({ name: 'AbortError' });
      expect(fake.calls()).toEqual(['ls-remote']);
    } finally {
      fake.restore();
    }
    // Busy for every read after the push: the confirmation is cancelled in its backoff.
    fake = fakeGit(
      ({ bindir, realGit, refused }) => `if [ "$1" = ls-remote ] && [ -e '${bindir}/pushed' ]; then
  cat '${refused}' >&2
  exit 128
fi
"${realGit}" "$@" || exit $?
if [ "$1" = push ]; then touch '${bindir}/pushed'; fi`,
    );
    try {
      const cancel = fake.abortAfter(3);
      const error = await pushTask({
        ...options,
        signal: cancel.signal,
        stagingDir: dir,
        taskBranch,
        expectedRemoteHead: null,
        refusedPush: () => (refusedPushes += 1),
      }).then(
        () => null,
        (err: unknown) => err,
      );
      cancel.stop();
      expect(error).toMatchObject({ uncertain: true, notSent: false, terminal: false });
      expect((error as Error).message).toMatch(/^push outcome uncertain: commit [0-9a-f]{40}/);
      expect(fake.calls()).toEqual(['ls-remote', 'push', 'ls-remote']);
      expect(refusedPushes).toBe(0);
    } finally {
      fake.restore();
    }
  });

  it('keeps a push uncertain after a 503 on its receive-pack request', async () => {
    // The mesh answers 503 when the runtime went away after forwarding the push.
    for (const stderr of [
      RECEIVE_PACK_503,
      // A GitLab hook message about HTTP 503, then a lost connection.
      [
        'remote: webhook delivery failed: HTTP 503',
        `remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy`,
        'send-pack: unexpected disconnect while reading sideband packet',
        'fatal: the remote end hung up unexpectedly',
      ].join('\n'),
    ]) {
      const { error, refused } = await failedPush(stderr);
      expect(error).toMatchObject({ terminal: false, uncertain: true, notSent: false });
      expect((error as Error).message).toMatch(/^push outcome uncertain: commit [0-9a-f]{40}/);
      expect(refused).toBe(0);
    }
  });

  it('clones the approved project, pins the base, and publishes the exact verified tree', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    const { baseCommit } = await cloneApprovedProject({
      ...options,
      checkoutDir: checkout,
      taskBranch: branch,
    });
    expect(baseCommit).toBe(remote.seedCommit);
    expect(fs.readFileSync(path.join(checkout, 'README.md'), 'utf8')).toBe('# test\n');
    // Agent edit: modify a file in the checkout (the verified change).
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = (n) => `Hello, ${n}!`;\n');
    const treeFiles = snapshotOf(checkout, ['README.md', 'greet.js']);
    const staging = path.join(work, 'staging');
    const { commit } = await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'support-agent: greet(name) [op:abc]',
      taskBranch: branch,
    });
    expect(/^[0-9a-f]{40}$/.test(commit)).toBe(true);
    // Commit tree matches the tested snapshot (file-level verification).
    for (const file of treeFiles) {
      const shown = spawnSync('git', ['show', `${commit}:${file.path}`], {
        cwd: staging,
        encoding: 'buffer',
        timeout: 15000,
      });
      expect(Buffer.compare(Buffer.from(shown.stdout as Buffer), file.content)).toBe(0);
    }
    const pushed = await pushTask({
      ...options,
      stagingDir: staging,
      taskBranch: branch,
      expectedRemoteHead: null,
    });
    expect(pushed.alreadyPresent).toBe(false);
    expect(await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER)).toBe(commit);
    // Target branch was never directly modified.
    expect(await lsRemoteHead(identity, 'main', SYNTHETIC_GIT_BROKER)).toBe(remote.seedCommit);
  });

  it.each([
    ['maxFiles', 1, 'tree entry limit'],
    ['maxFileBytes', 6, 'per-file limit'],
    ['maxTotalBytes', 30, 'expanded tree limit'],
  ] as const)('refuses a checkout over %s before writing files', async (limit, value, reason) => {
    const checkout = path.join(work, 'checkout');
    const previous = SANDBOX_TREE_POLICY[limit];
    SANDBOX_TREE_POLICY[limit] = value;
    try {
      await expect(
        cloneApprovedProject({
          ...options,
          checkoutDir: checkout,
          taskBranch: 'support-agent/abcdef1234567890',
        }),
      ).rejects.toThrow(reason);
      expect(fs.readdirSync(checkout)).toEqual(['.git']);
    } finally {
      SANDBOX_TREE_POLICY[limit] = previous;
    }
  });

  it('streams a base tree whose listing is larger than the Git output bound', async () => {
    // The base: 2,500 files under long paths, about 9.5 MB of `ls-tree` records
    // (over the 8 MiB bound of a buffered Git call), sharing one blob.
    const seed = path.join(path.dirname(remote.remoteDir), 'seed');
    const directory = `${'d'.repeat(250)}/`.repeat(15);
    const files = Array.from({ length: 2_500 }, (_, i) => `M 100644 :1 ${directory}f${i}\n`);
    const stream = [
      'blob\nmark :1\ndata 2\nx\n',
      `commit refs/heads/main\ncommitter t <t@local> 0 +0000\ndata 5\nlarge\nfrom ${remote.seedCommit}\n`,
      ...files,
      '\n',
    ].join('');
    const imported = spawnSync('git', ['fast-import', '--quiet'], {
      cwd: seed,
      input: stream,
      timeout: 60_000,
    });
    expect(imported.status).toBe(0);
    git(seed, ['push', '-q', 'origin', 'main']);
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    const published = path.join(work, 'published');
    fs.mkdirSync(published);
    fs.writeFileSync(path.join(published, 'README.md'), '# smaller\n');
    const staging = path.join(work, 'staging');
    const { commit } = await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(published),
      message: 'support-agent: smaller [op:large]',
      taskBranch: branch,
    });
    const listed = spawnSync('git', ['ls-tree', '--name-only', commit], {
      cwd: staging,
      encoding: 'utf8',
    });
    expect(String(listed.stdout).trim()).toBe('README.md');
  }, 120_000);

  it('ignores mutated workspace .git/config: publication derives from trusted policy', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    // Adversary rewrites the workspace remote to an evil destination.
    git(checkout, ['remote', 'set-url', 'origin', 'file:///tmp/evil.git']);
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "evil-proof";\n');
    const staging = path.join(work, 'staging');
    const { commit } = await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'x [op:evil]',
      taskBranch: branch,
    });
    const pushed = await pushTask({
      ...options,
      stagingDir: staging,
      taskBranch: branch,
      expectedRemoteHead: null,
    });
    expect(pushed.remoteHead).toBe(commit);
    // Approved remote holds the commit; no alternate destination was used.
    expect(await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER)).toBe(commit);
    expect(fs.existsSync('/tmp/evil.git')).toBe(false);
  });

  it('refuses blind force on external branch changes', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "external-test";\n');
    const staging = path.join(work, 'staging');
    await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'x',
      taskBranch: branch,
    });
    // External commit lands on the task branch first.
    const other = path.join(work, 'other');
    const otherBranch = branch;
    await cloneApprovedProject({ ...options, checkoutDir: other, taskBranch: `${otherBranch}` });
    git(other, ['config', 'user.email', 'test@local']);
    git(other, ['config', 'user.name', 'test']);
    // Push an external change via the other checkout's staging-equivalent.
    git(other, ['commit', '-q', '--allow-empty', '-m', 'external']);
    {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_NOGLOBAL: '1' } as Record<
        string,
        string
      >;
      const pushed = spawnSync(
        'git',
        ['push', 'origin', `${otherBranch}:refs/heads/${otherBranch}`],
        {
          cwd: other,
          env,
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      expect(pushed.status).toBe(0);
    }
    await expect(
      (async () =>
        pushTask({
          ...options,
          stagingDir: staging,
          taskBranch: branch,
          expectedRemoteHead: remote.seedCommit,
        }))(),
    ).rejects.toThrow(/externally|recovery|force/i);
  });

  it('removes deleted files and advances the same task branch on follow-up', async () => {
    const branch = 'support-agent/1234567890abcdef';
    const firstDir = path.join(work, 'first');
    fs.rmSync(firstDir, { recursive: true, force: true });
    fs.mkdirSync(firstDir, { recursive: true });
    fs.writeFileSync(path.join(firstDir, 'greet.js'), 'first');
    const first = await buildStagingCommit({
      ...options,
      author,
      taskBranch: branch,
      stagingDir: path.join(work, 'first-staging'),
      snapshot: manifestOf(firstDir),
      message: 'first',
    });
    const names = spawnSync('git', ['ls-tree', '--name-only', first.commit], {
      cwd: path.join(work, 'first-staging'),
      encoding: 'utf8',
    });
    expect(names.stdout.trim()).toBe('greet.js');
    await pushTask({
      ...options,
      taskBranch: branch,
      stagingDir: path.join(work, 'first-staging'),
      expectedRemoteHead: null,
    });
    const secondDir = path.join(work, 'second');
    fs.rmSync(secondDir, { recursive: true, force: true });
    fs.mkdirSync(secondDir, { recursive: true });
    fs.writeFileSync(path.join(secondDir, 'greet.js'), 'second');
    fs.chmodSync(path.join(secondDir, 'greet.js'), 0o755);
    const second = await buildStagingCommit({
      ...options,
      author,
      taskBranch: branch,
      stagingDir: path.join(work, 'second-staging'),
      snapshot: manifestOf(secondDir),
      message: 'second',
      parentCommit: first.commit,
    });
    expect(
      spawnSync('git', ['rev-parse', `${second.commit}^`], {
        cwd: path.join(work, 'second-staging'),
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe(first.commit);
    await pushTask({
      ...options,
      taskBranch: branch,
      stagingDir: path.join(work, 'second-staging'),
      expectedRemoteHead: first.commit,
    });
    expect(await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER)).toBe(second.commit);
  });

  it.each([
    [{ maxTotalBytes: 170 }, 'total byte bound'],
    [{ maxFiles: 9 }, 'entry-count bound'],
    [{ maxFileBytes: 39 }, 'per-file byte bound'],
  ] as const)(
    'refuses a task tree over %j before writing any worktree files',
    async (limits, reason) => {
      const seed = path.join(path.dirname(remote.remoteDir), 'seed');
      const taskBranch = 'support-agent/1234567890abcdef';
      git(seed, ['checkout', '-qb', taskBranch]);
      for (const dir of ['a', 'b', 'c', 'd']) {
        fs.mkdirSync(path.join(seed, dir));
        fs.writeFileSync(path.join(seed, dir, 'same.txt'), 'a'.repeat(40));
      }
      git(seed, ['add', '-A']);
      git(seed, ['commit', '-qm', 'small fixture with repeated content']);
      git(seed, ['push', '-q', 'origin', taskBranch]);
      const expectedHead = (await lsRemoteHead(identity, taskBranch, SYNTHETIC_GIT_BROKER))!;
      const checkoutDir = path.join(work, 'refused');
      const original = { ...SANDBOX_TREE_POLICY };
      Object.assign(SANDBOX_TREE_POLICY, limits);
      try {
        await expect(
          cloneTaskBranch({ ...options, checkoutDir, taskBranch, expectedHead }),
        ).rejects.toThrow(reason);
        expect(fs.readdirSync(checkoutDir)).toEqual(['.git']);
        expect(fs.existsSync(path.join(checkoutDir, '.git', 'index'))).toBe(false);
      } finally {
        Object.assign(SANDBOX_TREE_POLICY, original);
      }
    },
  );

  it("clones a task merge request's branch at its head, with the merge base, and publishes on a person's push", async () => {
    const branch = 'support-agent/1234567890abcdef';
    const seed = path.join(path.dirname(remote.remoteDir), 'seed');
    // The agent's earlier publication, then a person's push on top of it.
    git(seed, ['checkout', '-qb', branch]);
    fs.writeFileSync(path.join(seed, 'greet.js'), 'agent');
    git(seed, ['commit', '-qam', 'agent']);
    fs.writeFileSync(path.join(seed, 'person.txt'), 'person');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-qm', 'person']);
    git(seed, ['push', '-q', 'origin', branch]);
    // The target moved since the task branch forked.
    git(seed, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(seed, 'README.md'), '# moved\n');
    git(seed, ['commit', '-qam', 'moved']);
    git(seed, ['push', '-q', 'origin', 'main']);
    const head = (await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER))!;
    const checkoutDir = path.join(work, 'rehydrated');
    await expect(
      cloneTaskBranch({
        ...options,
        checkoutDir,
        taskBranch: branch,
        expectedHead: 'f'.repeat(40),
      }),
    ).rejects.toThrow('the task branch moved while it was cloned');
    expect(fs.readdirSync(checkoutDir)).toEqual(['.git']);
    fs.rmSync(checkoutDir, { recursive: true, force: true });
    const { baseCommit } = await cloneTaskBranch({
      ...options,
      checkoutDir,
      taskBranch: branch,
      expectedHead: head,
    });
    expect(baseCommit).toBe(remote.seedCommit);
    expect(fs.readFileSync(path.join(checkoutDir, 'person.txt'), 'utf8')).toBe('person');
    await expect(
      cloneTaskBranch({ ...options, checkoutDir, taskBranch: 'main', expectedHead: head }),
    ).rejects.toThrow('unapproved task branch');
    // A mention run's change, published on the remote head it adopted.
    fs.writeFileSync(path.join(checkoutDir, 'greet.js'), 'mention');
    const snapshotDir = path.join(work, 'snapshot');
    fs.mkdirSync(snapshotDir, { recursive: true });
    for (const file of ['README.md', 'greet.js', 'person.txt'])
      fs.copyFileSync(path.join(checkoutDir, file), path.join(snapshotDir, file));
    const staged = await buildStagingCommit({
      ...options,
      author,
      taskBranch: branch,
      stagingDir: path.join(work, 'mention-staging'),
      snapshot: manifestOf(snapshotDir),
      message: 'mention',
      parentCommit: head,
    });
    await pushTask({
      ...options,
      taskBranch: branch,
      stagingDir: path.join(work, 'mention-staging'),
      expectedRemoteHead: head,
    });
    expect(await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER)).toBe(staged.commit);
    expect(
      spawnSync('git', ['rev-parse', `${staged.commit}^`], {
        cwd: path.join(work, 'mention-staging'),
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe(head);
  });

  it('persists publication intent before remote writes (crash recovery)', () => {
    const intent = {
      version: 1 as const,
      assignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
      projectId: 4242,
      canonicalPath: 'g/p',
      host: '127.0.0.1',
      taskBranch: 'support-agent/abcdef1234567890',
      targetBranch: 'main',
      transportUrl: remote.transportUrl,
      expectedRemoteHead: null,
      testedTreeHash: createHash('sha256').update('tree').digest('hex').slice(0, 32),
      commit: null,
      tree: null,
      operationId: 'op-1',
      runId: 'run-1',
      runSeq: 1,
      state: 'publication_pending' as const,
      mrIid: null,
      mrUrl: null,
      mrTitle: null,
      lastError: null,
      updatedAtMs: Date.now(),
    };
    writeIntent(work, 'ws1234567890abcdef', 'g__p', intent);
    const read = readIntent(work, 'ws1234567890abcdef', 'g__p');
    expect(read?.operationId).toBe('op-1');
    expect(read?.state).toBe('publication_pending');
    // One intent per (workspace, project).
    expect(
      fs.existsSync(
        path.join(work, 'workspaces', 'ws1234567890abcdef', 'publication', 'g__p.json'),
      ),
    ).toBe(true);
    expect(readIntent(work, 'ws1234567890abcdef', 'other__project')).toBeNull();
    expect(readIntent(work, 'ws1234567890abcdef', '../escape')).toBeNull();
    expect(() => writeIntent(work, 'ws1234567890abcdef', '../escape', intent)).toThrow(
      PublisherError,
    );
  });

  /** A commit on the remote target branch after the clone, from a second working copy. */
  const advanceTarget = () => {
    const other = path.join(work, 'advance');
    git(work, ['clone', '-q', remote.remoteDir, other]);
    git(other, ['config', 'user.email', 'test@local']);
    git(other, ['config', 'user.name', 'test']);
    fs.writeFileSync(path.join(other, 'README.md'), '# moved\n');
    git(other, ['commit', '-qam', 'target moved']);
    git(other, ['push', '-q', 'origin', 'main']);
  };

  it('publishes the first commit on the clone base although the target branch moved since', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    const { baseCommit } = await cloneApprovedProject({
      ...options,
      checkoutDir: checkout,
      taskBranch: branch,
    });
    advanceTarget();
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "base";\n');
    const build = (stagingDir: string, baseRepository?: string) =>
      buildStagingCommit({
        ...options,
        author,
        stagingDir,
        snapshot: manifestOf(checkout),
        message: 'support-agent: on the base',
        taskBranch: branch,
        baseCommit,
        ...(baseRepository ? { baseRepository } : {}),
      });
    // Fetched from the remote, the moved target is not the clone's base.
    await expect(build(path.join(work, 'from-remote'))).rejects.toThrow(/remote base changed/);
    const staging = path.join(work, 'staging');
    const built = await build(staging, checkout);
    expect(built.reused).toBe(false);
    expect(
      spawnSync('git', ['rev-parse', `${built.commit}^`], {
        cwd: staging,
        encoding: 'utf8',
      }).stdout.trim(),
    ).toBe(baseCommit);
    // The clone's README, not the moved target's.
    expect(
      spawnSync('git', ['show', `${built.commit}:README.md`], { cwd: staging, encoding: 'utf8' })
        .stdout,
    ).toBe('# test\n');
  });

  it('reuses a commit whose push acknowledgment was lost in an earlier run', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    const { baseCommit } = await cloneApprovedProject({
      ...options,
      checkoutDir: checkout,
      taskBranch: branch,
    });
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "lost";\n');
    const build = (
      stagingDir: string,
      extra: { remoteHead?: string | null; parentCommit?: string },
    ) =>
      buildStagingCommit({
        ...options,
        author,
        stagingDir,
        snapshot: manifestOf(checkout),
        message: 'support-agent: lost ack',
        taskBranch: branch,
        baseCommit,
        baseRepository: checkout,
        ...extra,
      });
    const first = await build(path.join(work, 'run-1'), { remoteHead: null });
    await pushTask({
      ...options,
      stagingDir: path.join(work, 'run-1'),
      taskBranch: branch,
      expectedRemoteHead: null,
    });
    // Run 2 never learnt of the push: the branch head it finds is the same tree on the base.
    const again = await build(path.join(work, 'run-2'), { remoteHead: first.commit });
    expect(again).toEqual({ commit: first.commit, tree: first.tree, reused: true });
    const pushed = await pushTask({
      ...options,
      stagingDir: path.join(work, 'run-2'),
      taskBranch: branch,
      expectedRemoteHead: null,
    });
    expect(pushed).toEqual({ remoteHead: first.commit, alreadyPresent: true });
    // A follow-up of the same tree on the confirmed head is that head.
    const followUp = await build(path.join(work, 'run-3'), { parentCommit: first.commit });
    expect(followUp).toEqual({ commit: first.commit, tree: first.tree, reused: true });
    // A head of another tree is not ours: publication stops.
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "other";\n');
    await expect(build(path.join(work, 'run-4'), { remoteHead: first.commit })).rejects.toThrow(
      /changed externally/,
    );
  });

  it('marks a push that timed out as uncertain, never as a definite failure', async () => {
    fs.writeFileSync(
      path.join(remote.remoteDir, 'hooks', 'pre-receive'),
      '#!/bin/sh\nsleep 2\nexit 1\n',
      { mode: 0o755 },
    );
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "slow";\n');
    const staging = path.join(work, 'staging');
    await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'support-agent: slow',
      taskBranch: branch,
    });
    const failure = await pushTask({
      ...options,
      commandTimeoutMs: 300,
      stagingDir: staging,
      taskBranch: branch,
      expectedRemoteHead: null,
    }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublisherError);
    expect((failure as PublisherError).uncertain).toBe(true);
    expect((failure as PublisherError).terminal).toBe(false);
    expect((failure as PublisherError).message).toMatch(/^push outcome uncertain: /);
  }, 15_000);

  it('rejects unapproved branch namespaces before any remote write', async () => {
    await expect(
      cloneApprovedProject({ ...options, checkoutDir: path.join(work, 'c2'), taskBranch: 'main' }),
    ).rejects.toThrow(PublisherError);
  });
  it('authors and commits as the resolved GitLab user, never a placeholder identity', async () => {
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "author";\n');
    const staging = path.join(work, 'staging');
    const { commit } = await buildStagingCommit({
      ...options,
      author: { name: 'Project Bot', email: 'project_4242_bot@noreply.gitlab.test' },
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'support-agent: author check',
      taskBranch: branch,
    });
    const shown = spawnSync('git', ['show', '-s', '--format=%an|%ae|%cn|%ce', commit], {
      cwd: staging,
      encoding: 'utf8',
    });
    expect(String(shown.stdout).trim()).toBe(
      'Project Bot|project_4242_bot@noreply.gitlab.test|Project Bot|project_4242_bot@noreply.gitlab.test',
    );
    expect(String(shown.stdout)).not.toContain('support-agent-coding');
  });

  it('reports a push declined by a GitLab push rule with its reason, not as an external change', async () => {
    // Regression (2026-10-12 production): GitLab's "commit author is a GitLab
    // user" push rule declined the push; the runner said "changed externally".
    const hook = path.join(remote.remoteDir, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hook,
      '#!/bin/sh\necho "GL-HOOK-ERR: Author \'support-agent-bot@example.test\' is not a GitLab user." >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const checkout = path.join(work, 'checkout');
    const branch = 'support-agent/abcdef1234567890';
    await cloneApprovedProject({ ...options, checkoutDir: checkout, taskBranch: branch });
    fs.writeFileSync(path.join(checkout, 'greet.js'), 'module.exports = () => "declined";\n');
    const staging = path.join(work, 'staging');
    await buildStagingCommit({
      ...options,
      author,
      stagingDir: staging,
      snapshot: manifestOf(checkout),
      message: 'support-agent: declined',
      taskBranch: branch,
    });
    const failure = await pushTask({
      ...options,
      stagingDir: staging,
      taskBranch: branch,
      expectedRemoteHead: null,
    }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PublisherError);
    const error = failure as PublisherError;
    expect(error.terminal).toBe(true);
    expect(error.message).toMatch(/^remote rejected the push: /);
    expect(error.message).toContain(
      "GL-HOOK-ERR: Author 'support-agent-bot@example.test' is not a GitLab user.",
    );
    expect(error.message).toContain('pre-receive hook declined');
    expect(error.message).not.toMatch(/externally/);
    expect(error.detail).toContain('[remote rejected]');
    expect(error.detail).not.toContain('synthetic-token');
    expect(await lsRemoteHead(identity, branch, SYNTHETIC_GIT_BROKER)).toBeNull();
  });
});

describe('trusted Git environment and the broker pins', () => {
  /** A key's values in git's view of the environment, or null when unset. */
  const gitConfig = (env: Record<string, string>, key: string): string[] | null => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-config-'));
    try {
      const result = spawnSync('git', ['config', '--get-all', key], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      return result.status === 0 ? result.stdout.replace(/\n$/, '').split('\n') : null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const pins = { broker: SYNTHETIC_GIT_BROKER, host: 'gitlab.example.test' };

  afterEach(() => configureOutbound(undefined));

  it('never sends git through the egress proxy, even when one is configured', () => {
    configureOutbound('http://egress:3128');
    for (const env of [trustedGitEnv(null), trustedGitEnv(pins)]) {
      expect(gitConfig(env, 'http.proxy')).toEqual(['']);
      // No proxy variable reaches git, and global config stays disabled.
      expect(Object.keys(env).filter((name) => /_proxy$/i.test(name))).toEqual([]);
      expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    }
  });

  it('carries the bearer and the pins as an ordered list of repeated http.extraHeader entries', () => {
    expect(gitConfig(trustedGitEnv(null), 'http.extraHeader')).toBeNull();
    expect(gitConfig(trustedGitEnv(pins), 'http.extraHeader')).toEqual([
      `Authorization: Bearer ${SYNTHETIC_GIT_BROKER.token}`,
      'x-support-agent-team: T0123456789',
      'x-support-agent-credential-version: 1',
      'x-support-agent-gitlab-host: gitlab.example.test',
    ]);
    const push = trustedGitEnv({ ...pins, workspaceId: '0123456789abcdef' });
    expect(gitConfig(push, 'http.extraHeader')?.at(-1)).toBe(
      'x-support-agent-workspace: 0123456789abcdef',
    );
    // Only GIT_CONFIG_VALUE_n entries hold the bearer: never argv or a file.
    expect(
      Object.entries(push)
        .filter(([, value]) => value.includes(SYNTHETIC_GIT_BROKER.token))
        .map(([key]) => key),
    ).toEqual([expect.stringMatching(/^GIT_CONFIG_VALUE_\d+$/)]);
    expect(() => trustedGitEnv({ ...pins, host: 'gitlab.example.test\r\nx-injected: 1' })).toThrow(
      'invalid Git broker pin',
    );
  });
});

describe('Git failure classification and stderr redaction', () => {
  const token = `glpat-${randomBytes(16).toString('hex')}`;
  const bearer = `runtime-${randomBytes(16).toString('hex')}`;
  const env = {
    ...trustedGitEnv({
      broker: { ...SYNTHETIC_GIT_BROKER, token: bearer },
      host: 'gitlab.example.test',
    }),
    // A Basic header in git's environment is redacted too (defence in depth).
    GIT_CONFIG_VALUE_99: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`,
  };
  const encoded = Buffer.from(`oauth2:${token}`).toString('base64');

  it("takes only the broker's marked 503 on the advertisement as not sent", () => {
    expect(classifyGitFailure(ADVERTISEMENT_REFUSED)).toMatchObject({
      terminal: false,
      uncertain: false,
      notSent: true,
    });
    for (const stderr of [
      // The receive-pack request got a 503: it may have reached GitLab.
      RECEIVE_PACK_503,
      // The same with the broker's marked body shown.
      `remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy\n${RECEIVE_PACK_503}`,
      // GitLab sideband lines (a hook or webhook message), then a lost connection.
      [
        'remote: webhook delivery failed: HTTP 503',
        `remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy`,
        "remote: fatal: unable to access 'x': The requested URL returned error: 503",
        'error: RPC failed; curl 18 transfer closed with outstanding read data remaining',
        'send-pack: unexpected disconnect while reading sideband packet',
        'fatal: the remote end hung up unexpectedly',
      ].join('\n'),
      'remote: webhook delivery failed: HTTP 503\nfatal: the remote end hung up unexpectedly',
      // The broker's 502 for a GitLab 503.
      `remote: GitLab answered HTTP 503: Service Unavailable\nfatal: unable to access '${BROKER_URL}': The requested URL returned error: 502`,
      'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502',
      // A 503 on the advertisement without the broker's marker (the mesh's own).
      `remote: upstream connect error or disconnect/reset before headers. reset reason: connection termination\nfatal: unable to access '${BROKER_URL}': The requested URL returned error: 503`,
      // The marker without git's fatal line for the advertisement.
      `remote: ${GIT_BROKER_NOT_SENT_MARKER}: git broker busy\nfatal: the remote end hung up unexpectedly`,
    ]) {
      expect(classifyGitFailure(stderr), stderr).toMatchObject({ terminal: false, notSent: false });
    }
  });

  it('separates a declined push from a moved branch and keeps the reason', () => {
    const declined = classifyGitFailure(
      [
        "remote: GitLab: Author 'support-agent-coding@local' is not a member of team",
        'To https://gitlab.example.test/g/p.git',
        ' ! [remote rejected] dfa388d0 -> support-agent/85a43eb1d1f6adc4 (pre-receive hook declined)',
        "error: failed to push some refs to 'https://gitlab.example.test/g/p.git'",
      ].join('\n'),
    );
    expect(declined.terminal).toBe(true);
    expect(declined.message).toBe(
      "remote rejected the push: GitLab: Author 'support-agent-coding@local' is not a member of team | ! [remote rejected] dfa388d0 -> support-agent/85a43eb1d1f6adc4 (pre-receive hook declined)",
    );
    for (const stderr of [
      ' ! [rejected]        abc -> support-agent/0123456789abcdef (non-fast-forward)',
      ' ! [rejected]        abc -> support-agent/0123456789abcdef (fetch first)',
      ' ! [rejected]        abc -> support-agent/0123456789abcdef (stale info)',
    ]) {
      const moved = classifyGitFailure(stderr);
      expect(moved.terminal).toBe(true);
      expect(moved.message).toBe(
        'remote task branch changed externally; explicit recovery required',
      );
    }
    expect(classifyGitFailure('remote: GL-HOOK-ERR: secrets detected').message).toBe(
      'remote rejected the push: GL-HOOK-ERR: secrets detected',
    );
    expect(
      classifyGitFailure("fatal: Authentication failed for 'https://gitlab.example.test/g/p.git/'")
        .message,
    ).toMatch(/^Git authentication failed: /);
    const generic = classifyGitFailure('fatal: unable to access: Could not resolve host');
    expect(generic.terminal).toBe(false);
    expect(generic.message).toBe(
      'Git operation failed or timed out: fatal: unable to access: Could not resolve host',
    );
    expect(classifyGitFailure('').message).toBe('Git operation failed or timed out');
  });

  it('redacts the broker bearer, a transport credential, URL userinfo and token-shaped strings', () => {
    const redacted = redactGitStderr(
      [
        `fatal: header Authorization: Bearer ${bearer}`,
        `raw ${bearer}`,
        `remote: GL-HOOK-ERR: rejected for ${token}`,
        `To https://oauth2:${token}@gitlab.example.test/g/p.git`,
        `fatal: header Authorization: Basic ${encoded}`,
        `raw oauth2:${token} and ${encoded}`,
        'other glpat-AnotherTokenValue99',
      ].join('\n'),
      env,
    );
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain(bearer);
    expect(redacted).not.toContain(encoded);
    expect(redacted).not.toContain('AnotherTokenValue99');
    expect(redacted).toContain('https://[redacted]@gitlab.example.test/g/p.git');
    expect(redacted).toContain('GL-HOOK-ERR: rejected for [redacted]');
    const surfaced = classifyGitFailure(redacted);
    expect(surfaced.message).not.toContain(token);
    expect(surfaced.detail).not.toContain(token);
  });

  it('redacts a whole base64 credential under either scheme and keeps the scheme', () => {
    const redacted = redactGitStderr(
      'fatal: Authorization: Bearer ab+c/d=ef== then \x1b[31mBasic dXNlcjpw+YXNz/d29yZA==',
    );
    expect(redacted).toBe('fatal: Authorization: Bearer [redacted] then \x1b[31mBasic [redacted]');
  });
});
