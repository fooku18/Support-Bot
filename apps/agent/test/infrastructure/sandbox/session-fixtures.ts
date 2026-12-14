/**
 * A sandbox session over the real daemon (`apps/sandbox` in process, with
 * its harness's fake dockerd) and the fake provider: a project cloned from
 * a local Git remote into the thread's mirror. The daemon starts on the
 * first acquire, so a test that never starts the sandbox spawns no fakes.
 * `resume` restarts the daemon on the same workspace (a resumed pod on its
 * claim); `replaceClaim` starts a fresh one (a new claim).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Daemon } from '../../../../sandbox/src/daemon.js';
import { harness, TOKEN, type FakeImage } from '../../../../sandbox/test/helpers.js';
import { createStageLogger } from '../../../src/infrastructure/logger.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';
import { SandboxSession } from '../../../src/infrastructure/sandbox/session.js';
import { workspacePaths } from '../../../src/infrastructure/storage/workspace-paths.js';
import { fakeGitlab, makeRemote } from '../../domain/publication/gitlab-fixtures.js';
import { FakeSandboxProvider } from './fake-provider.js';
import { SYNTHETIC_GIT_BROKER } from '../../git-broker-fixture.js';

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

export async function sessionFixture(
  options: {
    commandTimeoutMs?: number;
    files?: Record<string, string>;
    /** Images in the fake engine's store before the daemon's first start. */
    images?: FakeImage[];
    /** Further GitLab projects with their own remotes. */
    projects?: Array<{ id: number; path: string; files: Record<string, string> }>;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-session-'));
  roots.push(root);
  const remote = makeRemote(root, 'app', { ...FILES, ...options.files });
  const remotes = new Map<string, string>([[PROJECT, remote]]);
  for (const project of options.projects ?? [])
    remotes.set(project.path, makeRemote(root, `project-${project.id}`, project.files));
  const fake = fakeGitlab([
    { id: 4242, path: PROJECT },
    ...(options.projects ?? []).map(({ id, path: projectPath }) => ({ id, path: projectPath })),
  ]);
  const transportUrl = (canonicalPath: string) => `file://${remotes.get(canonicalPath) ?? remote}`;
  const storageDir = path.join(root, 'store');
  const paths = workspacePaths(storageDir, WORKSPACE_ID);
  let h = harness();
  if (options.images) h.damage((engine) => engine.images.push(...options.images!));
  let daemon: Daemon | null = null;
  const harnesses = [h];
  const endpoint = () => `http://127.0.0.1:${daemon!.port}/`;
  const provider = new FakeSandboxProvider({
    endpoint: '',
    token: TOKEN,
    health: { protocol: 5, version: '0.1.0', revision: 'rev-test' },
    workspace: 'live',
  });
  const start = async () => {
    daemon = await h.start();
    provider.daemon = { ...provider.daemon, endpoint: endpoint() };
  };
  let started: Promise<void> | null = null;
  const running = async () => {
    await (started ??= start());
    return daemon!;
  };
  const acquire = provider.acquire.bind(provider);
  provider.acquire = async (workspaceId, signal) => {
    await running();
    return acquire(workspaceId, signal);
  };
  const warnings: string[] = [];
  const log = {
    ...createStageLogger('sandbox-session-test'),
    warn: (m: string) => warnings.push(m),
  };
  let sessions = 0;
  /** A new run's session (its own run ID). */
  const session = (signal?: AbortSignal) =>
    new SandboxSession({
      workspaceId: WORKSPACE_ID,
      runId: `run-${++sessions}`,
      paths,
      provider,
      checkouts: {
        gitlabHost: '127.0.0.1',
        gitBroker: SYNTHETIC_GIT_BROKER,
        gitlab: fake.gitlab,
        log,
        transportUrl,
        runSeq: 1,
      },
      commandTimeoutMs: options.commandTimeoutMs ?? 10_000,
      log,
      signal,
      pollMs: 20,
    });
  return {
    root,
    storageDir,
    paths,
    provider,
    warnings,
    log,
    gitlab: fake.gitlab,
    transportUrl,
    /** The current daemon's harness (its workspace, record and Docker fakes). */
    harness: () => h,
    /** Every daemon log event of this fixture. */
    events: () => harnesses.flatMap((each) => each.events()),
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
      await (await running()).shutdown();
      meanwhile?.();
      await start();
    },
    /** The daemon dies (the pod is lost); `resume` brings it back on the same claim. */
    async kill() {
      await (await running()).shutdown();
    },
    resume: start,
    /** A new claim: an empty workspace. */
    async replaceClaim() {
      await (await running()).shutdown();
      h = harness();
      harnesses.push(h);
      await start();
    },
  };
}
