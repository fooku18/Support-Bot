/**
 * Commands and verification records of the checkouts, restored from
 * 79f4c4a's checkouts tests (without publication). A local executor stands
 * in for the sandbox's remote one (the session's tests run the real daemon):
 * `bash -c` in the checkout directory and the checkout's digest afterwards.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHECKOUTS_STATE_VERSION,
  CheckoutError,
  activeVerifications,
  CheckoutManager,
  checkoutDigest,
  isCheckCommand,
  readCheckouts,
  verificationReadiness,
  type CheckoutRecord,
  type CommandExecutor,
  type VerificationRecord,
} from '../../../src/domain/publication/checkouts.js';
import type { CiEvidence } from '../../../src/domain/publication/ci-jobs.js';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import {
  refuseUnpublishable,
  VERIFICATION_SECTION_BUDGET,
  verificationSection,
} from '../../../src/domain/publication/publish-project.js';
import {
  workspacePaths,
  type WorkspacePaths,
} from '../../../src/domain/sandbox/workspace-paths.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { fakeGitlab, makeRemote } from './gitlab-fixtures.js';
import { SYNTHETIC_GIT_BROKER } from '../../git-broker-fixture.js';

const WORKSPACE_ID = '0123456789abcdef';
const SLUG = 'example-group__test';

function localExecutor(paths: WorkspacePaths) {
  const calls: Array<{ slug: string; command: string; cwd?: string }> = [];
  let refusal: string | null = null;
  const digest = (record: CheckoutRecord) =>
    checkoutDigest(path.join(paths.checkouts, record.slug), SANDBOX_TREE_POLICY);
  const executor: CommandExecutor = {
    async run({ record, command, cwd, timeoutMs }) {
      calls.push({ slug: record.slug, command, cwd });
      const started = Date.now();
      const run = spawnSync('bash', ['-c', command], {
        cwd: path.join(paths.checkouts, record.slug, cwd ?? ''),
        timeout: timeoutMs,
        encoding: 'utf8',
      });
      const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
      return {
        result: {
          status: timedOut ? 'timed_out' : 'completed',
          exitCode: run.status,
          durationMs: Date.now() - started,
          output: `${run.stdout}${run.stderr}`,
          truncated: false,
        },
        digest: await digest(record),
        synced: {
          digests: refusal ? {} : { [record.slug]: await digest(record) },
          refused: refusal ? { [record.slug]: refusal } : {},
        },

        refused: refusal,
        notes: '',
      };
    },
    digest,
  };
  return {
    executor,
    calls,
    refuse(reason: string | null) {
      refusal = reason;
    },
  };
}

describe('commands and verification records', () => {
  let root: string;
  let paths: WorkspacePaths;
  let remotes: Record<string, string>;
  let fake: ReturnType<typeof fakeGitlab>;
  let local: ReturnType<typeof localExecutor>;
  const transportUrl = (canonicalPath: string): string =>
    `file://${remotes[canonicalPath] ?? '/nonexistent'}`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkouts-verify-'));
    remotes = {
      'example-group/test': makeRemote(root, 'test', { hello: 'amber-falcon-3102\n' }),
    };
    paths = workspacePaths(path.join(root, 'store'), WORKSPACE_ID);
    fs.mkdirSync(paths.checkouts, { recursive: true });
    fake = fakeGitlab([
      { id: 100001, path: 'example-group/test' },
      { id: 100002, path: 'example-group/test2' },
    ]);
    local = localExecutor(paths);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const manager = (options: { executor?: CommandExecutor } = { executor: local.executor }) =>
    new CheckoutManager({
      paths,
      workspaceId: WORKSPACE_ID,
      gitlabHost: '127.0.0.1',
      gitBroker: SYNTHETIC_GIT_BROKER,
      gitlab: fake.gitlab,
      log: createStageLogger('checkouts-test'),
      transportUrl,
      executor: options.executor,
      runSeq: 1,
    });
  const digestOf = () => checkoutDigest(path.join(paths.checkouts, SLUG), SANDBOX_TREE_POLICY);

  it('records verification per checkout against the exact tree', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const dir = path.join(paths.checkouts, SLUG);
    fs.writeFileSync(path.join(dir, 'hello'), 'amber-falcon-3102\nchanged\n');
    expect(verificationReadiness(readCheckouts(paths)[0]!, await digestOf()).detail).toMatch(
      /has no verification/,
    );
    const failed = await checkouts.verify({ command: 'false', timeoutMs: 5000 });
    expect(failed.ok).toBe(false);
    expect(failed.failureClass).toBe('exit');
    expect(failed.output).toContain('verification failed');
    const passed = await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    expect(passed.ok).toBe(true);
    // Every declared command must pass: `false` is still failing.
    const record = readCheckouts(paths)[0]!;
    expect(verificationReadiness(record, await digestOf())).toMatchObject({
      ready: false,
      detail: expect.stringMatching(/`false` failed/),
    });
    expect(record.verifications.map((entry) => [entry.command, entry.runSeq])).toEqual([
      ['false', 1],
      ['true', 1],
    ]);
    // Recovery must be explicit and cannot retire a check on the same tree.
    const replaces = {
      command: 'false',
      reason: 'Implementation changed to the supported runtime',
    };
    await expect(checkouts.verify({ command: 'true', timeoutMs: 5000, replaces })).rejects.toThrow(
      /changed tree/,
    );
    fs.appendFileSync(path.join(dir, 'hello'), 'runtime changed\n');
    await checkouts.verify({ command: 'true', timeoutMs: 5000, replaces });
    const fixed = readCheckouts(paths)[0]!;
    expect(fixed.verifications.find((v) => v.command === 'false')).toMatchObject({
      status: 'failed',
      supersededBy: { command: 'true', reason: replaces.reason },
    });
    expect(verificationReadiness(fixed, await digestOf()).ready).toBe(true);
    // An edit after verification makes it stale.
    fs.writeFileSync(path.join(dir, 'hello'), 'edited again\n');
    expect(verificationReadiness(fixed, await digestOf()).detail).toMatch(
      /passed on an older tree/,
    );
  });

  it('keeps failed replacements and unrelated project checks required', async () => {
    remotes['example-group/test2'] = makeRemote(root, 'test2', { hello: 'cobalt-heron-4417\n' });
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.clone('example-group/test2');
    for (const project of ['example-group/test', 'example-group/test2'])
      await checkouts.verify({ project, command: 'false old', timeoutMs: 5000 });
    const dir = path.join(paths.checkouts, SLUG);
    fs.appendFileSync(path.join(dir, 'hello'), 'new implementation\n');
    const replaces = { command: 'false old', reason: 'Replaced obsolete implementation' };
    const failed = await checkouts.verify({
      project: 'example-group/test',
      command: 'false new',
      replaces,
      timeoutMs: 5000,
    });
    expect(failed.ok).toBe(false);
    expect(readCheckouts(paths)[0]!.verifications.every((v) => !v.supersededBy)).toBe(true);
    await checkouts.verify({
      project: 'example-group/test',
      command: 'true',
      replaces,
      timeoutMs: 5000,
    });
    expect(verificationReadiness(readCheckouts(paths)[0]!, await digestOf()).ready).toBe(false);
    expect(readCheckouts(paths)[1]!.verifications[0]!.supersededBy).toBeUndefined();
    await expect(
      checkouts.verify({
        project: 'example-group/test',
        command: 'true',
        replaces,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/active verification/);
  });

  it('fails a passing command whose changes were not mirrored, and reports it on exec', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    local.refuse('the change set is incomplete');
    const verified = await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    expect(verified.ok).toBe(false);
    expect(readCheckouts(paths)[0]!.verifications[0]).toMatchObject({
      status: 'failed',
      exitCode: 0,
      reason: 'changes not mirrored: the change set is incomplete',
    });
    const executed = await checkouts.exec({ command: 'echo hi', timeoutMs: 5000 });
    expect(executed.ok).toBe(true);
    expect(executed.output).toBe('hi\n\n[changes not mirrored: the change set is incomplete]');
  });

  it('reports a timeout as uncertain', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const outcome = await checkouts.exec({ command: 'sleep 5', timeoutMs: 200 });
    expect(outcome).toMatchObject({ ok: false, uncertain: true, failureClass: 'timeout' });
    const verified = await checkouts.verify({ command: 'sleep 5', timeoutMs: 200 });
    expect(verified.ok).toBe(false);
    expect(readCheckouts(paths)[0]!.verifications[0]!.status).toBe('timed_out');
  });

  it('records a timeout when the CI job changes a tracked file before it stops', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify(
      { command: 'echo changed > hello; sleep 5', timeoutMs: 200 },
      {
        name: 'lint',
        scriptHash: 'a'.repeat(64),
        beforeDigest: await digestOf(),
        atBase: true,
      },
    );
    expect(readCheckouts(paths)[0]!.verifications[0]).toMatchObject({
      status: 'timed_out',
      reason: 'the CI job changed its input tree',
      treeDigest: await digestOf(),
    });
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    expect(verificationReadiness(readCheckouts(paths)[0]!, await digestOf()).ready).toBe(true);
  });

  it('refuses a cwd outside the checkout before any executor call, uncounted', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    fs.mkdirSync(path.join(paths.checkouts, SLUG, 'src'), { recursive: true });
    for (const cwd of ['..', '../example-group__test2', '/tmp', 'src/../..', '.git', 'a/.GIT/b']) {
      const refused = await checkouts
        .exec({ command: 'ls', cwd, timeoutMs: 5000 })
        .catch((err: unknown) => err);
      expect(refused, cwd).toBeInstanceOf(CheckoutError);
      expect((refused as CheckoutError).uncounted).toBe(true);
      expect((refused as Error).message).toContain(
        `is not a directory of example-group/test; cwd is relative to its checkout ${SLUG}/`,
      );
    }
    expect(local.calls).toEqual([]);
    await checkouts.exec({ command: 'ls', cwd: './src/', timeoutMs: 5000 });
    await checkouts.exec({ command: 'ls', cwd: '.', timeoutMs: 5000 });
    expect(local.calls).toEqual([
      { slug: SLUG, command: 'ls', cwd: 'src' },
      { slug: SLUG, command: 'ls', cwd: undefined },
    ]);
  });

  it('keeps a failure declared pre-existing failed, and accepts it at its tree next to a pass', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const reason = 'the same job fails on the latest pipeline of main';
    await expect(
      checkouts.verify({ command: 'false', timeoutMs: 5000, preexisting: { reason: 'short' } }),
    ).rejects.toThrow(/reason of 20–240 characters/);
    const declared = await checkouts.verify({
      command: 'false',
      timeoutMs: 5000,
      preexisting: { reason: `  ${reason}  ` },
    });
    expect(declared.ok).toBe(false);
    expect(declared.output).toContain(
      'verification failed: false on example-group/test, declared pre-existing',
    );
    expect(readCheckouts(paths)[0]!.verifications[0]).toMatchObject({
      status: 'failed',
      preexisting: reason,
    });
    expect(verificationReadiness(readCheckouts(paths)[0]!, await digestOf()).detail).toMatch(
      /a pre-existing failure needs another check that passes at this tree/,
    );
    const passed = await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    expect(passed.output).toContain(
      'a passing check is recorded at this tree alongside pre-existing failures',
    );
    const record = readCheckouts(paths)[0]!;
    expect(verificationReadiness(record, await digestOf()).ready).toBe(true);
    fs.appendFileSync(path.join(paths.checkouts, SLUG, 'hello'), 'changed\n');
    expect(verificationReadiness(record, await digestOf()).detail).toMatch(
      /`false` failed \(declared pre-existing on an older tree: re-run it\)/,
    );
    const notFailing = await checkouts.verify({
      command: 'true',
      timeoutMs: 5000,
      preexisting: { reason },
    });
    expect(notFailing.output).toContain(', so it is not pre-existing');
    expect(readCheckouts(paths)[0]!.verifications.at(-1)).not.toHaveProperty('preexisting');
    await expect(
      checkouts.verify({
        command: 'true',
        timeoutMs: 5000,
        preexisting: { reason },
        replaces: { command: 'false', reason: 'x' },
      }),
    ).rejects.toThrow(/do not go together/);
  });

  it('holds publication on a check that failed in exec until verify runs it again', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    const knip = 'false &&  npx knip';
    const failed = await checkouts.exec({ command: knip, timeoutMs: 5000 });
    expect(failed.output).toContain('[this check failed: publish waits until verify runs it again');
    const other = await checkouts.exec({ command: 'grep -r lint .', timeoutMs: 5000 });
    expect(other.ok).toBe(false);
    expect(other.output).not.toContain('this check failed');
    const record = readCheckouts(paths)[0]!;
    expect(record.failedChecks?.map((entry) => entry.command)).toEqual(['false &&  npx knip']);
    expect(verificationReadiness(record, await digestOf()).detail).toContain(
      '`false &&  npx knip` failed in exec (run it with verify: fixed, or declared preexisting; or replace it on a changed tree)',
    );
    await checkouts.verify({
      command: 'false &&  npx knip',
      timeoutMs: 5000,
      preexisting: { reason: 'knip reports the same unused export on the main branch' },
    });
    const after = readCheckouts(paths)[0]!;
    expect(after.failedChecks).toEqual([]);
    expect(verificationReadiness(after, await digestOf()).ready).toBe(true);
  });

  it('retires a check that failed in exec with replaces once the tree changed, never on the same tree', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const dir = path.join(paths.checkouts, SLUG);
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'old.test'), 'x\n');
    const stale = 'test -f tests/old.test && false';
    const failed = await checkouts.exec({ command: stale, timeoutMs: 5000 });
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("or retired with verify's replaces once the tree changed]");
    expect(readCheckouts(paths)[0]!.failedChecks).toEqual([
      expect.objectContaining({ command: stale, cwd: '', treeDigest: await digestOf() }),
    ]);
    const reason = 'tests/old.test was deleted; the suite runs without it';
    await expect(
      checkouts.verify({ command: 'true', timeoutMs: 5000, replaces: { command: stale, reason } }),
    ).rejects.toThrow('replacement requires a changed tree');
    fs.rmSync(path.join(dir, 'tests', 'old.test'));
    const suite = 'test -f tests/new.test';
    const failing = await checkouts.verify({
      command: suite,
      timeoutMs: 5000,
      replaces: { command: stale, reason },
    });
    expect(failing.ok).toBe(false);
    expect(readCheckouts(paths)[0]!.failedChecks).toHaveLength(1);
    fs.writeFileSync(path.join(dir, 'tests', 'new.test'), 'y\n');
    const replacing = await checkouts.verify({
      command: suite,
      timeoutMs: 5000,
      replaces: { command: stale, reason },
    });
    expect(replacing.ok).toBe(true);
    const record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([]);
    expect(record.verifications.find((entry) => entry.command === stale)).toMatchObject({
      status: 'failed',
      supersededBy: { command: suite, cwd: '', reason },
    });
    expect(verificationReadiness(record, await digestOf()).ready).toBe(true);
  });

  it('records a failed check whose sync was lost, at the mirror tree, and nothing for another command', async () => {
    const lost = new Error('the sandbox stopped answering');
    const losing: CommandExecutor = {
      async run(args) {
        const ran = await local.executor.run(args);
        args.onResult?.(ran.result);
        throw lost;
      },
      digest: local.executor.digest,
    };
    const checkouts = manager({ executor: losing });
    await manager().clone('example-group/test');
    await manager().verify({ command: 'true', timeoutMs: 5000 });
    await expect(checkouts.exec({ command: 'false && npx knip', timeoutMs: 5000 })).rejects.toBe(
      lost,
    );
    await expect(checkouts.exec({ command: 'false', timeoutMs: 5000 })).rejects.toBe(lost);
    await expect(checkouts.exec({ command: 'true || npx knip', timeoutMs: 5000 })).rejects.toBe(
      lost,
    );
    await expect(checkouts.verify({ command: 'true', timeoutMs: 5000 })).rejects.toBe(lost);
    const job = {
      name: 'lint',
      scriptHash: 'a'.repeat(64),
      beforeDigest: await digestOf(),
      atBase: false,
    };
    await expect(checkouts.verify({ command: 'false', timeoutMs: 5000 }, job)).rejects.toBe(lost);
    await manager().verify({
      command: 'false',
      timeoutMs: 5000,
      preexisting: { reason: 'Target pipeline 311 has the same failure.' },
    });
    expect(readCheckouts(paths)[0]!.verifications).toContainEqual(
      expect.objectContaining({
        ciJob: { name: job.name, scriptHash: job.scriptHash },
        treeDigest: job.beforeDigest,
        status: 'failed',
      }),
    );
    const record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([
      expect.objectContaining({ command: 'false && npx knip', treeDigest: await digestOf() }),
    ]);
    expect(verificationReadiness(record, await digestOf()).detail).toContain('CI job lint failed');
  });

  it('keeps a failure of the replaced check that exec recorded on the replacement tree meanwhile', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const dir = path.join(paths.checkouts, SLUG);
    const stale = 'false && npx knip --strict';
    await checkouts.exec({ command: stale, timeoutMs: 5000 });
    fs.writeFileSync(path.join(dir, 'changed.txt'), 'changed\n');
    const overlapping: CommandExecutor = {
      async run(args) {
        const ran = await local.executor.run(args);
        if (args.command.endsWith('true || npx knip'))
          await checkouts.exec({ command: stale, timeoutMs: 5000 });
        return ran;
      },
      digest: local.executor.digest,
    };
    const replacing = manager({ executor: overlapping });
    const reason = 'the stale lint target was renamed in this change';
    await replacing.verify({
      command: 'true || npx knip',
      timeoutMs: 5000,
      replaces: { command: stale, reason },
    });
    const record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([
      expect.objectContaining({ command: stale, treeDigest: await digestOf() }),
    ]);
    expect(verificationReadiness(record, await digestOf()).ready).toBe(false);
  });

  it('refuses a replacement without cwd when the check failed in exec and ran as a verification elsewhere', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    fs.mkdirSync(path.join(paths.checkouts, SLUG, 'src'));
    const check = 'false && npm test';
    await checkouts.exec({ command: check, timeoutMs: 5000 });
    await checkouts.verify({ command: check, cwd: 'src', timeoutMs: 5000 });
    fs.appendFileSync(path.join(paths.checkouts, SLUG, 'hello'), 'changed\n');
    await expect(
      checkouts.verify({
        command: 'true',
        timeoutMs: 5000,
        replaces: { command: check, reason: 'r' },
      }),
    ).rejects.toThrow(
      "`false && npm test` ran in src, the checkout root: name the replaced check's cwd",
    );
  });

  it('keeps a check apart per working directory', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const dir = path.join(paths.checkouts, SLUG);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'only-root'), 'x\n');
    const check = 'test -f only-root';
    const failed = await checkouts.exec({ command: check, cwd: 'src', timeoutMs: 5000 });
    expect(failed.output).toContain('[this check failed');
    await checkouts.verify({ command: check, timeoutMs: 5000 });
    let record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([expect.objectContaining({ command: check, cwd: 'src' })]);
    expect(verificationReadiness(record, await digestOf()).detail).toContain(
      '`test -f only-root (in src)` failed in exec',
    );
    const inSrc = await checkouts.verify({ command: check, cwd: 'src', timeoutMs: 5000 });
    expect(inSrc.ok).toBe(false);
    record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([]);
    expect(record.verifications.map((entry) => [entry.command, entry.cwd, entry.status])).toEqual([
      [check, '', 'passed'],
      [check, 'src', 'failed'],
    ]);
    expect(verificationReadiness(record, await digestOf()).detail).toContain(
      '`test -f only-root (in src)` failed',
    );
    expect(verificationSection(record, await digestOf(), false, (text) => text)).toContain(
      '| `test -f only-root` in `src` | failed |',
    );
  });

  it('replaces the check of the directory replaces names, and refuses an ambiguous one', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const dir = path.join(paths.checkouts, SLUG);
    for (const pkg of ['pkg-a', 'pkg-b']) fs.mkdirSync(path.join(dir, pkg));
    fs.writeFileSync(path.join(dir, 'pkg-a', 'ok'), 'x\n');
    const check = 'test -f ok';
    expect((await checkouts.verify({ command: check, cwd: 'pkg-a', timeoutMs: 5000 })).ok).toBe(
      true,
    );
    expect((await checkouts.verify({ command: check, cwd: 'pkg-b', timeoutMs: 5000 })).ok).toBe(
      false,
    );
    fs.appendFileSync(path.join(dir, 'hello'), 'changed\n');
    const reason = 'pkg-b moved its check to the shared script';
    await expect(
      checkouts.verify({ command: 'true', timeoutMs: 5000, replaces: { command: check, reason } }),
    ).rejects.toThrow(
      "`test -f ok` ran in pkg-a, pkg-b: name the replaced check's cwd in replaces",
    );
    await checkouts.verify({
      command: 'true',
      timeoutMs: 5000,
      replaces: { command: check, cwd: 'pkg-b/', reason },
    });
    const record = readCheckouts(paths)[0]!;
    expect(record.verifications.find((entry) => entry.cwd === 'pkg-a')).not.toHaveProperty(
      'supersededBy',
    );
    expect(record.verifications.find((entry) => entry.cwd === 'pkg-b')).toMatchObject({
      status: 'failed',
      supersededBy: { command: 'true', cwd: '', reason },
    });
    expect(verificationReadiness(record, await digestOf()).detail).toContain(
      '`test -f ok (in pkg-a)` passed on an older tree',
    );
  });

  it('starts a checkout from the earlier record format with no verification', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    const file = path.join(paths.root, 'checkouts.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(state.version).toBe(CHECKOUTS_STATE_VERSION);
    const entry = { ...state.checkouts[0].verifications[0] };
    delete entry.cwd;
    state.version = 2;
    fs.writeFileSync(file, JSON.stringify(state));
    expect(readCheckouts(paths)[0]!.verifications).toEqual(state.checkouts[0].verifications);
    state.version = 1;
    state.checkouts[0].verifications = [entry];
    fs.writeFileSync(file, JSON.stringify(state));
    const record = readCheckouts(paths)[0]!;
    expect(record).toMatchObject({ slug: SLUG, verifications: [] });
    expect(verificationReadiness(record, await digestOf())).toMatchObject({
      ready: false,
      detail: expect.stringMatching(/has no verification/),
    });
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(CHECKOUTS_STATE_VERSION);
    expect(verificationReadiness(readCheckouts(paths)[0]!, await digestOf()).ready).toBe(true);
  });

  it('keeps commands that differ in whitespace apart, trimming only their ends', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    await checkouts.exec({ command: ' false && npm test -- "a  b" ', timeoutMs: 5000 });
    await checkouts.exec({ command: 'false && npm test -- "a b"', timeoutMs: 5000 });
    expect(readCheckouts(paths)[0]!.failedChecks?.map((entry) => entry.command)).toEqual([
      'false && npm test -- "a  b"',
      'false && npm test -- "a b"',
    ]);
    await checkouts.verify({
      command: 'false && npm test -- "a b"',
      timeoutMs: 5000,
      preexisting: { reason: 'the same test fails on the main branch pipeline' },
    });
    expect(readCheckouts(paths)[0]!.failedChecks?.map((entry) => entry.command)).toEqual([
      'false && npm test -- "a  b"',
    ]);
  });

  it('fails a check and an acceptance run whose failure a pipe hides, recording the command as written', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    const command = 'false | tail -n 1';
    expect((await checkouts.exec({ command, timeoutMs: 5000 })).ok).toBe(true);
    expect((await checkouts.verify({ command, timeoutMs: 5000 })).ok).toBe(false);
    expect(readCheckouts(paths)[0]!.verifications[0]).toMatchObject({ command, status: 'failed' });
    const accepted = await checkouts.acceptance({
      command,
      timeoutMs: 5000,
      participants: readCheckouts(paths),
    });
    expect(accepted).toMatchObject({ status: 'failed' });
    expect((await checkouts.verify({ command: 'true | tail -n 1', timeoutMs: 5000 })).ok).toBe(
      true,
    );
    await expect(checkouts.verify({ command: ' \n', timeoutMs: 5000 })).rejects.toThrow(
      'the command is empty',
    );
  });

  it('holds publication on a check killed in exec, and never takes a check that did not finish as pre-existing', async () => {
    const killed: CommandExecutor = {
      async run(args) {
        const ran = await local.executor.run(args);
        return args.command.includes('#killed')
          ? { ...ran, result: { ...ran.result, status: 'failed', exitCode: null } }
          : ran;
      },
      digest: local.executor.digest,
    };
    const checkouts = manager({ executor: killed });
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    const command = 'false && npm test #killed';
    expect((await checkouts.exec({ command, timeoutMs: 5000 })).output).toContain(
      '[this check failed: publish waits',
    );
    expect(readCheckouts(paths)[0]!.failedChecks?.map((entry) => entry.command)).toEqual([command]);
    const reason = 'the same job fails on the main branch pipeline';
    const declared = await checkouts.verify({ command, timeoutMs: 5000, preexisting: { reason } });
    expect(declared.output).toContain('not declared pre-existing');
    const slow = await checkouts.verify({
      command: 'sleep 5; npm test',
      timeoutMs: 200,
      preexisting: { reason },
    });
    expect(slow.output).toContain('not declared pre-existing');
    const record = readCheckouts(paths)[0]!;
    expect(record.verifications.filter((entry) => entry.preexisting !== undefined)).toEqual([]);
    expect(verificationReadiness(record, await digestOf()).ready).toBe(false);
  });

  it('holds publication on a check that timed out in exec', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'true', timeoutMs: 5000 });
    const slow = await checkouts.exec({ command: 'sleep 5; npm test', timeoutMs: 200 });
    expect(slow.output).toContain('[this check timed out: publish waits');
    const record = readCheckouts(paths)[0]!;
    expect(record.failedChecks).toEqual([
      expect.objectContaining({ command: 'sleep 5; npm test', timedOut: true }),
    ]);
    expect(verificationReadiness(record, await digestOf()).detail).toContain(
      '`sleep 5; npm test` timed out in exec',
    );
  });

  it('keeps any number of checks and failures, and only the 50 most recently retired records', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    for (let i = 0; i < 25; i++) await checkouts.verify({ command: `true ${i}`, timeoutMs: 5000 });
    for (let i = 0; i < 25; i++)
      await checkouts.exec({ command: `false && npm test -- ${i}`, timeoutMs: 5000 });
    let record = readCheckouts(paths)[0]!;
    expect(activeVerifications(record)).toHaveLength(25);
    expect(record.failedChecks).toHaveLength(25);
    const file = path.join(paths.root, 'checkouts.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const template = state.checkouts[0].verifications[0];
    state.checkouts[0].verifications.push(
      ...Array.from({ length: 60 }, (_, i) => ({
        ...template,
        command: `retired ${i}`,
        supersededBy: { command: 'true 0', reason: 'old', treeDigest: 'x', runSeq: 0, atMs: i },
      })),
    );
    fs.writeFileSync(file, JSON.stringify(state));
    await checkouts.verify({ command: 'true 0', timeoutMs: 5000 });
    record = readCheckouts(paths)[0]!;
    const retired = record.verifications.filter((entry) => entry.supersededBy !== undefined);
    expect(retired).toHaveLength(50);
    expect(retired.map((entry) => entry.command)).not.toContain('retired 9');
    expect(retired.map((entry) => entry.command)).toContain('retired 10');
    expect(activeVerifications(record)).toHaveLength(25);
  });

  it('runs no command without an executor', async () => {
    const checkouts = manager({});
    await checkouts.clone('example-group/test');
    await expect(checkouts.exec({ command: 'true', timeoutMs: 1000 })).rejects.toThrow(
      'commands run only in the coding sandbox',
    );
  });
});

describe('check-like commands', () => {
  it.each([
    'npm test',
    'npm run test:unit -- src/a.spec.ts',
    'pnpm lint',
    'yarn typecheck',
    'npx knip',
    'npx tsc --noEmit',
    'npx vitest run src',
    'cd apps/pdp && npm run code:dead-code:check',
    './vendor/bin/phpunit --filter Foo',
    'vendor/bin/phpstan analyse',
    'composer run phpstan',
    'python -m pytest tests/unit',
    'mypy src',
    'go test ./...',
    'go vet ./pkg/...',
    'make lint',
    'CI=1 timeout 600 npm test',
    'eslint .',
    'npm --prefix packages/web run test',
    'pnpm -C apps/x test',
    'yarn --cwd web --silent lint',
    'npm run --workspace apps/agent --if-present typecheck',
    'make -j 4 -C build check',
    'go -C pkg test ./...',
  ])('counts %s', (command) => {
    expect(isCheckCommand(command)).toBe(true);
  });

  it.each([
    'npm install',
    'npm run build',
    'grep -r lint src',
    'cat tests/foo.ts',
    'ls test',
    'git diff --stat',
    'go build ./...',
    'docker ps',
    'rg "check" src',
    'npm --prefix packages/web run build',
    'pnpm -C apps/x install --frozen-lockfile',
  ])('leaves %s alone', (command) => {
    expect(isCheckCommand(command)).toBe(false);
  });
});

describe('the verification section of a task merge request', () => {
  const entry = (i: number, fields: Partial<VerificationRecord> = {}): VerificationRecord => ({
    command: `npm test -- --grep ${'case'.repeat(20)} ${i}`,
    cwd: `packages/${'p'.repeat(40)}`,
    status: 'passed',
    exitCode: 0,
    treeDigest: 'a'.repeat(64),
    durationMs: 1,
    runSeq: 1,
    atMs: i,
    ...fields,
  });

  it('stays within its budget, failures and the newest checks first', () => {
    const record = {
      verifications: [
        ...Array.from({ length: 400 }, (_, i) => entry(i)),
        entry(1000, {
          command: 'npm run lint',
          cwd: '',
          status: 'failed',
          exitCode: 1,
          preexisting: 'r'.repeat(240),
        }),
      ],
    } as unknown as CheckoutRecord;
    const section = verificationSection(record, 'a'.repeat(64), true, (text) => text);
    expect(section.length).toBeLessThanOrEqual(VERIFICATION_SECTION_BUDGET);
    const rows = section.split('\n').filter((line) => line.startsWith('| `'));
    expect(rows[0]).toContain('`npm run lint`');
    expect(rows[1]).toContain(' 399` in ');
    expect(section).toMatch(new RegExp(`\n… and ${401 - rows.length} more checks\n`));
    expect(section).toContain(`Pre-existing failures:\n- \`npm run lint\`: ${'r'.repeat(240)}`);
    expect(section.endsWith('stays a draft until it passes.')).toBe(true);
  });

  it('keeps declared manual and job failures visible when ordinary jobs fill the budget', () => {
    const record = {
      verifications: [
        entry(1, {
          command: 'npm run typecheck',
          cwd: '',
          status: 'failed',
          exitCode: 1,
          preexisting: 'The same type error occurs on main.',
        }),
      ],
    } as CheckoutRecord;
    const jobs: CiEvidence[] = Array.from({ length: 300 }, (_, i) => ({
      job: { name: `check-${i}` },
      status: 'passed',
      reason: '',
    }));
    jobs.push({
      job: { name: 'lint' },
      status: 'preexisting',
      reason: 'Target pipeline reports the same error.',
    });
    const section = verificationSection(record, 'a'.repeat(64), true, (text) => text, jobs);
    expect(section).toContain(
      'CI job `lint` | preexisting (Target pipeline reports the same error.)',
    );
    expect(section).toContain('| `npm run typecheck` | failed (pre-existing) |');
    expect(section).toContain(
      'Pre-existing failures:\n- `npm run typecheck`: The same type error occurs on main.',
    );
    const shown = section
      .split('\n')
      .filter((line) => line.startsWith('| CI job') || line.startsWith('| `')).length;
    expect(section).toContain(`… and ${jobs.length + 1 - shown} more checks`);
    expect(section.length).toBeLessThanOrEqual(VERIFICATION_SECTION_BUDGET);
  });

  it('refuses a merge request GitLab would refuse before anything is pushed', () => {
    const args = {
      project: '7',
      source_branch: 'support-agent/aaaaaaaaaaaaaaaa',
      target_branch: 'main',
      title: 'Fix',
      description: 'ok',
    };
    expect(() => refuseUnpublishable(args)).not.toThrow();
    expect(() => refuseUnpublishable({ ...args, description: 'x'.repeat(60_001) })).toThrow(
      /^publication refused before anything was pushed: create_merge_request: description/,
    );
    expect(() => refuseUnpublishable({ ...args, title: 't'.repeat(256) })).toThrow(CheckoutError);
  });
});
