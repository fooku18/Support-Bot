/**
 * A sandbox session over the real daemon (`apps/sandbox` in process, with
 * its harness's fake dockerd) and the fake provider: a project cloned from
 * a local Git remote into the thread's mirror. `resume` restarts the daemon
 * on the same workspace (a resumed pod on its claim); `replaceClaim` starts
 * a fresh one (a new claim).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Daemon } from '../../../../sandbox/src/daemon.js';
import { harness, TOKEN } from '../../../../sandbox/test/helpers.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';
import { SandboxSession } from '../../../src/infrastructure/sandbox/session.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';
import { fakeGitlab, makeRemote } from '../../domain/publication/gitlab-fixtures.js';
import { FakeSandboxProvider } from './fake-provider.js';

export const WORKSPACE_ID = 'abcdef0123456789abcdef0123456789';
export const PROJECT = 'example-group/app';
export const SLUG = 'example-group__app';
export const FILES = {
  'README.md': 'readme\n',
  'src/index.js': 'console.log(1);\n',
  'src/util.js': 'export {};\n',
  '.gitignore': '.env\nnode_modules/\n',
};

const roots: string[] = [];

export function cleanupSessionFixtures(): void {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

export async function sessionFixture(options: { commandTimeoutMs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-session-'));
  roots.push(root);
  const remote = makeRemote(root, 'app', FILES);
  const fake = fakeGitlab([{ id: 4242, path: PROJECT }]);
  const paths = workspacePaths(path.join(root, 'store'), WORKSPACE_ID);
  let h = harness();
  let daemon: Daemon = await h.start();
  const harnesses = [h];
  const endpoint = () => `http://127.0.0.1:${daemon.port}/`;
  const provider = new FakeSandboxProvider({
    endpoint: endpoint(),
    token: TOKEN,
    health: { protocol: 2, version: '0.1.0', revision: 'rev-test' },
    workspace: 'live',
  });
  const warnings: string[] = [];
  const log = {
    ...createStageLogger('sandbox-session-test'),
    warn: (m: string) => warnings.push(m),
  };
  const session = (signal?: AbortSignal) =>
    new SandboxSession({
      workspaceId: WORKSPACE_ID,
      paths,
      provider,
      checkouts: {
        gitlabHost: '127.0.0.1',
        gitlabToken: 'synthetic-token',
        gitlab: fake.gitlab,
        log,
        transportUrl: () => `file://${remote}`,
        runSeq: 1,
      },
      commandTimeoutMs: options.commandTimeoutMs ?? 10_000,
      log,
      signal,
      pollMs: 20,
    });
  return {
    root,
    paths,
    provider,
    warnings,
    session,
    mirrorDir: path.join(paths.checkouts, SLUG),
    /** The checkout in the sandbox's workspace. */
    sandboxDir: () => path.join(h.workspace, SLUG),
    client: () => new DaemonClient(endpoint(), TOKEN, { pollMs: 20 }),
    /** Every upload any daemon of this fixture applied. */
    uploads: () =>
      harnesses.flatMap((each) => each.lines).filter((line) => line.event === 'checkout-uploaded')
        .length,
    /**
     * The pod is gone, the claim kept: the next acquire resumes on it.
     * `meanwhile` changes the claim while no daemon runs.
     */
    async suspend(meanwhile?: () => void) {
      await provider.suspend(WORKSPACE_ID);
      await daemon.shutdown();
      meanwhile?.();
      daemon = await h.start();
      provider.daemon = { ...provider.daemon, endpoint: endpoint() };
    },
    /** The daemon dies (the pod is lost); `resume` brings it back on the same claim. */
    async kill() {
      await daemon.shutdown();
    },
    async resume() {
      daemon = await h.start();
      provider.daemon = { ...provider.daemon, endpoint: endpoint() };
    },
    /** A new claim: an empty workspace. */
    async replaceClaim() {
      await daemon.shutdown();
      h = harness();
      harnesses.push(h);
      daemon = await h.start();
      provider.daemon = { ...provider.daemon, endpoint: endpoint() };
    },
  };
}
