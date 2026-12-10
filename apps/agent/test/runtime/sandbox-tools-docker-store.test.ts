/**
 * Sandbox mode's tools on a broken Docker store: the store check, its
 * qualifying failures and at most one reset per run.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupHarnesses } from '../../../sandbox/test/helpers.js';
import { DaemonClient } from '../../src/infrastructure/sandbox/daemon-client.js';
import { cleanupSessionFixtures, PROJECT } from '../infrastructure/sandbox/session-fixtures.js';
import { toolsFixture } from './sandbox-tools-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

describe('a broken Docker store', () => {
  const BROKEN = {
    id: `sha256:${'b7'.repeat(32)}`,
    tags: ['app:dev'],
    labels: null,
    fault: 'snapshot' as const,
  };
  const SIGNATURE = 'failed to get reader from content store: content digest sha256:ab not found';
  const checks = (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    t.harness().lines.filter((l) => l.event === 'docker-check' && l.at === 'request').length;
  const resets = (t: Awaited<ReturnType<typeof toolsFixture>>) =>
    t.events().filter((e) => e === 'docker-reset-requested').length;

  async function confirmedRun(images = [BROKEN]) {
    const t = await toolsFixture({ images });
    t.confirm();
    await t.nextRun();
    await t.call('clone_repository', { project: PROJECT });
    return t;
  }

  it('a failing command with the signature and a failing check: exactly one reset per run', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(checks(t)).toBe(0);
    // The next sandbox step checks first; the check names the image, so the agent resets.
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(
      /^Docker's content store was broken \(image:sha256:(?:b7){32}\) and has been reset: Docker's images, containers and build cache are gone \(named volumes are kept\)\. Run the setup/,
    );
    expect(next).toContain('next');
    // A second signature in the same run is only reported, with the failed command itself.
    const reported = await t.text('verify', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(reported).toMatch(/already reset in this run/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // The reset's notice was delivered: the next run adopts the pod without repeating it.
    await t.nextRun();
    expect(await t.text('exec', { command: 'echo later' })).toMatch(/^The command succeeded/);
  });

  it('a reset that fails ends this step; the next step acquires (resumes) the sandbox again', async () => {
    const t = await confirmedRun();
    // The daemon's reset failed: it exits with docker-reset-failed.
    const reset = vi
      .spyOn(DaemonClient.prototype, 'dockerReset')
      .mockResolvedValue({ running: false, ok: false, error: 'rename failed: EBUSY' });
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    const acquires = t.provider.calls.filter((c) => c.startsWith('acquire')).length;
    await expect(t.call('exec', { command: 'true' })).rejects.toThrow(
      /its reset failed \(rename failed: EBUSY\)\. The sandbox restarts: the next sandbox step resumes it/,
    );
    reset.mockRestore();
    expect(await t.text('exec', { command: 'echo resumed' })).toContain('resumed');
    expect(t.provider.calls.filter((c) => c.startsWith('acquire'))).toHaveLength(acquires + 1);
    // At most once per run: the next signature is only reported.
    expect(await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` })).toMatch(
      /already reset in this run/,
    );
  });

  it('a daemon that disconnects during the store check keeps it pending: after the reacquire it runs before any command', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    // The pod dies just as the check is sent.
    const check = DaemonClient.prototype.dockerCheck;
    vi.spyOn(DaemonClient.prototype, 'dockerCheck').mockImplementationOnce(async function (
      this: DaemonClient,
      ...args: Parameters<DaemonClient['dockerCheck']>
    ) {
      await t.kill();
      return check.apply(this, args);
    });
    await expect(t.call('exec', { command: 'touch ran-unchecked' })).rejects.toThrow(
      /^The sandbox stopped answering/,
    );
    expect(checks(t)).toBe(0);
    await t.resume();
    const mark = t.harness().lines.length;
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(/^Docker's content store was broken/);
    // The check came before the reacquired sandbox ran anything.
    const order = t
      .harness()
      .lines.slice(mark)
      .filter(
        (line) =>
          (line.event === 'docker-check' && line.at === 'request') ||
          line.event === 'process-started',
      )
      .map((line) => line.event);
    expect(order[0]).toBe('docker-check');
    expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
  });

  /** A server that answers every request with `answer`: what stands in for the daemon's check. */
  async function badCheckAnswer(answer: (res: http.ServerResponse) => void) {
    const server = http.createServer((_req, res) => answer(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    // The next check goes through the real client to that answer.
    vi.spyOn(DaemonClient.prototype, 'dockerCheck').mockImplementationOnce((signal) =>
      check.call(new DaemonClient(url, 'token'), signal),
    );
  }
  const check = DaemonClient.prototype.dockerCheck;
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const NO_VERDICT: Record<string, (res: http.ServerResponse) => void> = {
    'an NDJSON stream that ends without a result': (res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{}\n');
    },
    'a gateway’s 502 without the daemon’s error body': (res) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('upstream connect error or disconnect/reset before headers');
    },
    'a malformed final line': (res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{}\n{"result":{"ok":fal\n');
    },
    'the daemon’s refusal while it stops (not a refusal of the check)': (res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"stopping","message":"the sandbox is stopping"}}');
    },
  };
  for (const [what, answer] of Object.entries(NO_VERDICT))
    it(`${what} during the store check keeps it pending: the step fails, and after the reacquire the check runs before any command`, async () => {
      const t = await confirmedRun();
      await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
      await badCheckAnswer(answer);
      const acquires = t.acquires();
      await expect(t.call('exec', { command: 'touch ran-unchecked' })).rejects.toThrow(
        /^Docker's store check, owed after a failed command, got no answer from the sandbox's daemon \(sandbox daemon .*\)\. It runs first at the next sandbox step/,
      );
      expect(checks(t)).toBe(0);
      expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
      const mark = t.harness().lines.length;
      const next = await t.text('exec', { command: 'echo next' });
      expect(t.acquires()).toBe(acquires + 1);
      expect(checks(t)).toBe(1);
      expect(resets(t)).toBe(1);
      expect(next).toMatch(/^Docker's content store was broken/);
      const order = t
        .harness()
        .lines.slice(mark)
        .filter(
          (line) =>
            (line.event === 'docker-check' && line.at === 'request') ||
            line.event === 'process-started',
        )
        .map((line) => line.event);
      expect(order[0]).toBe('docker-check');
      expect(fs.existsSync(path.join(t.sandboxDir(), 'ran-unchecked'))).toBe(false);
    });

  it('the daemon’s explicit refusal of the check (docker-unavailable) answers it: reported once, not checked again', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await badCheckAnswer((res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(
        '{}\n{"error":{"code":"docker-unavailable","message":"the Docker API does not answer"}}\n',
      );
    });
    const acquires = t.acquires();
    const step = await t.text('exec', { command: 'echo next' });
    expect(step).toMatch(
      /^A failed command's output named a broken Docker content store, but the store check could not run \(sandbox daemon: docker-unavailable: the Docker API does not answer\)\./,
    );
    expect(step).toContain('next');
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
    expect(t.acquires()).toBe(acquires);
  });

  it('a signature in the output of a command that exits 0 leads to no check at all', async () => {
    const t = await confirmedRun();
    await t.text('verify', { command: `echo 'expected: ${SIGNATURE}'` });
    await t.text('exec', { command: `echo '${SIGNATURE}'` });
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a question and its resume between two qualifying failures: still one reset per run', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(1);
    // The run asks the user and is suspended meanwhile, and the store breaks again;
    // the answer resumes the same run (run-2) with a new binding and session.
    await t.nextRun({ runId: 'run-2' });
    await t.suspend(() => t.harness().damage((engine) => engine.images.push(BROKEN)));
    expect(await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` })).toMatch(
      /already reset in this run/,
    );
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // Another run of the thread has its own reset.
    await t.nextRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(2);
  });

  it('a pending store check survives a question and its resume', async () => {
    const t = await confirmedRun();
    await t.text('exec', { command: `echo '${SIGNATURE}'; exit 1` });
    expect(checks(t)).toBe(0);
    await t.nextRun({ runId: 'run-2' });
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    expect(next).toMatch(/^Docker's content store was broken/);
  });

  it('exit 0 with the signature and a change set too large to mirror: no check, no reset', async () => {
    const t = await confirmedRun();
    // The check fails (its changes were not mirrored), but its process exited 0.
    const verified = await t.text('verify', {
      command: `echo 'expected: ${SIGNATURE}'; head -c ${17 * 1024 ** 2} /dev/zero > big.bin`,
    });
    expect(verified).toMatch(/^The check failed/);
    expect(verified).toMatch(/changes not mirrored/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a failing command whose own output lacks the signature leads to no check, whatever its command text', async () => {
    const t = await confirmedRun();
    // The result text quotes the command; only the process output counts.
    const verified = await t.text('verify', { command: `: '${SIGNATURE}'; exit 1` });
    expect(verified).toContain(SIGNATURE);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(0);
    expect(resets(t)).toBe(0);
  });

  it('a signature with a passing check leads to no reset', async () => {
    const t = await confirmedRun([]);
    await t.text('exec', { command: `echo '${SIGNATURE}' >&2; exit 2` });
    const next = await t.text('exec', { command: 'echo next' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(0);
    expect(next).toMatch(/store check passed: the store is intact/);
  });

  it('scans a background process that failed, as process_logs reads it', async () => {
    const t = await confirmedRun();
    const id = /Started process (\S+) /.exec(
      await t.text('start_process', { command: `echo '${SIGNATURE}'; exit 3` }),
    )?.[1];
    let logs = '';
    for (let i = 0; i < 100 && !/exited/.test(logs); i += 1) {
      logs = await t.text('process_logs', { id });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(logs).toMatch(/exited with code 3/);
    await t.text('exec', { command: 'true' });
    expect(resets(t)).toBe(1);
  });

  it('drains a failed background process: the signature on its second terminal page counts', async () => {
    const t = await confirmedRun();
    // More than one page (256 KiB) of output before the diagnostic.
    const id = /Started process (\S+) /.exec(
      await t.text('start_process', {
        command: `head -c 300000 /dev/zero | tr '\\0' x; echo; echo '${SIGNATURE}'; exit 3`,
      }),
    )?.[1];
    expect(id).toBeTruthy();
    // It has ended before its first process_logs: every page is a terminal one.
    for (let i = 0; i < 200 && (await t.client().processStatus(id!, 0)).running; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const logs = await t.text('process_logs', { id });
    expect(logs).toMatch(/exited with code 3/);
    await t.text('exec', { command: 'true' });
    expect(checks(t)).toBe(1);
    expect(resets(t)).toBe(1);
    // The model got the drained end too.
    expect(logs).toContain(SIGNATURE);
  });
});
