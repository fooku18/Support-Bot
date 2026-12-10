/**
 * `exec` and `verify` through the session's remote executor against the
 * real daemon: start-then-poll, the `SANDBOX_COMMAND_TIMEOUT_MS` bound of
 * `exec`, `verify` bounded by the caller's deadline instead, the mirror sync
 * after every command, and the verification record bound to the mirror's
 * digest.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses } from '../../../../sandbox/test/helpers.js';
import {
  CheckoutError,
  checkoutDigest,
  readCheckouts,
  verificationReadiness,
} from '../../../src/domain/publication/checkouts.js';
import { SandboxSessionError } from '../../../src/infrastructure/sandbox/session.js';
import { cleanupSessionFixtures, PROJECT, sessionFixture, SLUG } from './session-fixtures.js';

afterEach(async () => {
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('commands in the sandbox', () => {
  it('runs exec in the checkout and mirrors what it changed', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const outcome = await session.exec({
      command: 'printf "made by a command\\n" > made.txt && pwd && echo done',
      timeoutMs: 5000,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.output).toBe(`${f.sandboxDir()}\ndone\n`);
    expect(fs.readFileSync(path.join(f.mirrorDir, 'made.txt'), 'utf8')).toBe('made by a command\n');
    const failed = await session.exec({ command: 'echo no >&2; exit 3', cwd: 'src' });
    expect(failed).toMatchObject({ ok: false, failureClass: 'exit', output: 'no\n' });
    expect(failed.evidence).toBe(`${PROJECT} exit=3`);
  });

  it('caps exec at SANDBOX_COMMAND_TIMEOUT_MS', async () => {
    const f = await sessionFixture({ commandTimeoutMs: 500 });
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const started = Date.now();
    const outcome = await session.exec({ command: 'sleep 10', timeoutMs: 60_000 });
    expect(outcome).toMatchObject({ ok: false, uncertain: true, failureClass: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('runs verify past SANDBOX_COMMAND_TIMEOUT_MS up to the deadline and records the mirror digest', async () => {
    const f = await sessionFixture({ commandTimeoutMs: 300 });
    const session = f.session();
    await session.cloneRecord(PROJECT);
    // The check also reformats a tracked file: the record binds to the tree after it.
    const verified = await session.verify({
      command: 'sleep 0.5 && printf "readme, formatted\\n" > README.md && echo checked',
      deadlineAt: Date.now() + 30_000,
    });
    expect(verified.ok).toBe(true);
    expect(verified.output).toContain('checked\n');
    expect(verified.output).toContain('[verification passed');
    expect(fs.readFileSync(path.join(f.mirrorDir, 'README.md'), 'utf8')).toBe(
      'readme, formatted\n',
    );
    const digest = await checkoutDigest(f.mirrorDir, SANDBOX_TREE_POLICY);
    expect((await f.client().workspace()).checkouts[SLUG]?.digest).toBe(digest);
    const record = readCheckouts(f.paths)[0]!;
    expect(record.verifications).toMatchObject([
      { status: 'passed', exitCode: 0, treeDigest: digest, runSeq: 1 },
    ]);
    expect(verificationReadiness(record, digest).ready).toBe(true);
    // A later edit, mirrored: the verification is stale.
    fs.writeFileSync(path.join(f.sandboxDir(), 'src/index.js'), 'console.log(2);\n');
    const after = (await session.syncMirror())[SLUG]!;
    expect(after).not.toBe(digest);
    expect(verificationReadiness(readCheckouts(f.paths)[0]!, after).detail).toMatch(
      /passed on an older tree \(re-run it\)/,
    );
  });

  it('kills verify at the deadline and refuses one without time left', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const started = Date.now();
    const verified = await session.verify({ command: 'sleep 10', deadlineAt: Date.now() + 1500 });
    expect(verified).toMatchObject({ ok: false, failureClass: 'timeout' });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(readCheckouts(f.paths)[0]!.verifications[0]!.status).toBe('timed_out');
    const refused = await session
      .verify({ command: 'true', deadlineAt: Date.now() + 500 })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxSessionError);
    expect((refused as SandboxSessionError).kind).toBe('budget');
  });

  it('fails a passing check whose changes the mirror refused', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const before = await checkoutDigest(f.mirrorDir, SANDBOX_TREE_POLICY);
    const verified = await session.verify({
      command: 'head -c 17825792 /dev/zero > huge.bin',
      deadlineAt: Date.now() + 30_000,
    });
    expect(verified.ok).toBe(false);
    const record = readCheckouts(f.paths)[0]!.verifications[0]!;
    expect(record).toMatchObject({ status: 'failed', exitCode: 0, treeDigest: before });
    expect(record.reason).toMatch(/^changes not mirrored: The sandbox's changes to/);
    const executed = await session.exec({ command: 'echo still here' });
    expect(executed.ok).toBe(true);
    expect(executed.output).toMatch(/^still here\n\n\[changes not mirrored: .*huge\.bin/s);
  });

  it('records a failed check before the sync after it, so a lost sandbox keeps publication on hold', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    await session.verify({ command: 'npm test || true', deadlineAt: Date.now() + 30_000 });
    const lost = new SandboxSessionError('unreachable', 'The sandbox stopped answering');
    const sync = vi
      .spyOn(session as unknown as { syncLocked: () => Promise<unknown> }, 'syncLocked')
      .mockRejectedValue(lost);
    await expect(session.exec({ command: 'npm test', timeoutMs: 5000 })).rejects.toBe(lost);
    await expect(
      session.verify({ command: 'exit 1 # npm test', deadlineAt: Date.now() + 30_000 }),
    ).rejects.toBe(lost);
    sync.mockRestore();
    const record = readCheckouts(f.paths)[0]!;
    const tree = await checkoutDigest(f.mirrorDir, SANDBOX_TREE_POLICY);
    expect(record.failedChecks).toEqual([
      expect.objectContaining({ command: 'npm test', treeDigest: tree }),
      expect.objectContaining({ command: 'exit 1 # npm test', treeDigest: tree }),
    ]);
    expect(verificationReadiness(record, tree).ready).toBe(false);
  });

  it('runs a background process through the daemon and mirrors it after its stop', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const id = await session.daemon((client, signal) =>
      client.startProcess(
        { command: 'echo generated > generated.txt; echo started; sleep 30', cwd: SLUG },
        signal,
      ),
    );
    for (;;) {
      const status = await session.daemon((client) => client.processStatus(id));
      if (status.output.includes('started')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stopped = await session.daemon((client) => client.stopProcess(id));
    expect(stopped.running).toBe(false);
    await session.syncMirror();
    expect(fs.readFileSync(path.join(f.mirrorDir, 'generated.txt'), 'utf8')).toBe('generated\n');
  });

  it('refuses a cwd that is no directory in the sandbox, uncounted', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const refused = await session
      .exec({ command: 'ls', cwd: 'no-such-dir' })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckoutError);
    expect((refused as CheckoutError).uncounted).toBe(true);
    expect((refused as Error).message).toBe(
      `cwd "no-such-dir" is not a directory of ${PROJECT} in the sandbox; cwd is relative to its checkout ${SLUG}/. This refusal did not count as a tool call.`,
    );
    // A git-ignored directory only the sandbox has is a valid cwd.
    fs.mkdirSync(path.join(f.sandboxDir(), 'node_modules', 'pkg'), { recursive: true });
    const listed = await session.exec({ command: 'pwd', cwd: 'node_modules/pkg' });
    expect(listed.output).toBe(`${path.join(f.sandboxDir(), 'node_modules', 'pkg')}\n`);
  });
});
