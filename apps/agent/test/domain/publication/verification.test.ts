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
  CheckoutError,
  CheckoutManager,
  checkoutDigest,
  readCheckouts,
  verificationReadiness,
  verificationSummary,
  type CheckoutRecord,
  type CommandExecutor,
} from '../../../src/domain/publication/checkouts.js';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import {
  workspacePaths,
  type WorkspacePaths,
} from '../../../src/infrastructure/storage/workspace-paths.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { fakeGitlab, makeRemote } from './gitlab-fixtures.js';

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
      'example-group/test2': makeRemote(root, 'test2', { hello: 'cobalt-heron-4417\n' }),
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
      gitlabToken: 'synthetic-token',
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
    expect(verificationSummary([fixed], new Map([[SLUG, await digestOf()]])).status).toBe('passed');
    // An edit after verification makes it stale.
    fs.writeFileSync(path.join(dir, 'hello'), 'edited again\n');
    expect(verificationReadiness(fixed, await digestOf()).detail).toMatch(
      /passed on an older tree/,
    );
    expect(verificationSummary([fixed], new Map([[SLUG, await digestOf()]])).status).toBe(
      'not_run',
    );
  });

  it('keeps failed replacements and unrelated project checks required', async () => {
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

  it('refuses record overflow without forgetting a failed requirement', async () => {
    const checkouts = manager();
    await checkouts.clone('example-group/test');
    await checkouts.verify({ command: 'false', timeoutMs: 5000 });
    for (let i = 1; i < 20; i++) await checkouts.verify({ command: `true ${i}`, timeoutMs: 5000 });
    await expect(checkouts.verify({ command: 'true overflow', timeoutMs: 5000 })).rejects.toThrow(
      /record limit/,
    );
    const records = readCheckouts(paths);
    expect(records[0]!.verifications).toHaveLength(20);
    expect(records[0]!.verifications[0]!.status).toBe('failed');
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

  it('runs no command without an executor (explore)', async () => {
    const checkouts = manager({});
    await checkouts.clone('example-group/test');
    await expect(checkouts.exec({ command: 'true', timeoutMs: 1000 })).rejects.toThrow(
      'commands run only in the coding sandbox',
    );
  });
});
