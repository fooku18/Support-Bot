/**
 * The sandbox session against the real daemon (in process, see
 * `session-fixtures.ts`): clone and upload, the mirror sync, the resume
 * compare (no upload when the digests are equal; a mismatch or a missing
 * checkout re-uploads from the mirror, also after re-adopting a hot pod),
 * recreation after a lost claim with its notice, busy, Docker notices and
 * an unreachable daemon.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initContextStorage } from '@mastra/core/observability/context-storage';
import {
  executeWithContext,
  SpanType,
  TracingEventType,
  type TracingEvent,
} from '@mastra/core/observability';
import { Observability } from '@mastra/observability';
import { SANDBOX_TREE_POLICY } from '../../../../sandbox/src/protocol.js';
import { cleanupHarnesses, writeTree } from '../../../../sandbox/test/helpers.js';
import {
  CheckoutError,
  checkoutDigest,
  readCheckouts,
} from '../../../src/domain/publication/checkouts.js';
import {
  readGitDependencies,
  recordGitDependency,
} from '../../../src/domain/sandbox/git-dependencies.js';
import { DaemonClient } from '../../../src/infrastructure/sandbox/daemon-client.js';
import { SandboxSessionError } from '../../../src/infrastructure/sandbox/session.js';
import { SETTLED } from './fake-daemon.js';
import {
  cleanupSessionFixtures,
  FILES,
  PROJECT,
  sessionFixture,
  SLUG,
  WORKSPACE_ID,
} from './session-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
  cleanupSessionFixtures();
});

/** Every file below `dir` but `.git`, with its content. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else out[child] = fs.readFileSync(path.join(dir, child), 'utf8');
    }
  };
  walk('');
  return out;
}

const mirrorDigest = (dir: string) => checkoutDigest(dir, SANDBOX_TREE_POLICY);

describe('the sandbox session', () => {
  it('clones into the mirror, uploads it and mirrors the sandbox changes', async () => {
    const f = await sessionFixture();
    const session = f.session();
    const cloned = await session.cloneRecord(PROJECT);
    expect(cloned.outcome.output).toContain(`cloned ${PROJECT} (project 4242) into ${SLUG}/`);
    expect(f.uploads()).toBe(1);
    expect(files(f.sandboxDir())).toEqual(FILES);
    // The mirror is the clone, with its .git; the sandbox has its own.
    expect(fs.existsSync(path.join(f.mirrorDir, '.git'))).toBe(true);
    // A clone of the same project again uploads nothing.
    expect((await session.cloneRecord(PROJECT)).outcome.output).toMatch(/^already cloned/);
    expect(f.uploads()).toBe(1);
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'edited in the sandbox\n');
    writeTree(f.sandboxDir(), { '.env': 'TOKEN=local\n', 'src/new.js': 'new\n' });
    const reports = vi.spyOn(DaemonClient.prototype, 'workspace');
    const digests = await session.syncMirror([SLUG], { singleWalk: true });
    expect(reports).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(f.mirrorDir, 'README.md'), 'utf8')).toBe(
      'edited in the sandbox\n',
    );
    expect(fs.readFileSync(path.join(f.mirrorDir, 'src/new.js'), 'utf8')).toBe('new\n');
    expect(fs.existsSync(path.join(f.mirrorDir, '.env'))).toBe(false);
    expect(digests[SLUG]).toBe(await mirrorDigest(f.mirrorDir));
    expect(digests[SLUG]).toBe((await f.client().workspace()).checkouts[SLUG]?.digest);
    reports.mockClear();
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'published\n');
    const twoWalks = await session.syncMirror([SLUG]);
    expect(reports).toHaveBeenCalled();
    expect(fs.readFileSync(path.join(f.mirrorDir, 'README.md'), 'utf8')).toBe('published\n');
    expect(twoWalks[SLUG]).toBe(await mirrorDigest(f.mirrorDir));
    expect(session.takeNotices()).toEqual([]);
  });

  it('refuses a sync it cannot apply with what to do next, keeping the last mirror', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'synced\n');
    await session.syncMirror();
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'not synced\n');
    fs.writeFileSync(path.join(f.sandboxDir(), 'big.bin'), Buffer.alloc(17 * 1024 ** 2, 1));
    const refused = await session.syncMirror([SLUG]).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxSessionError);
    expect((refused as SandboxSessionError).kind).toBe('mirror');
    expect((refused as Error).message).toMatch(
      /changes to example-group__app were not mirrored: .*big\.bin.*Make the change set smaller/,
    );
    expect(fs.readFileSync(path.join(f.mirrorDir, 'README.md'), 'utf8')).toBe('synced\n');
    expect(f.warnings.join('\n')).toContain('sandbox mirror refused slug=example-group__app');
  });

  it('uses a resumed sandbox whose digests equal the mirror as is', async () => {
    const f = await sessionFixture();
    const first = f.session();
    await first.cloneRecord(PROJECT);
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'synced\n');
    writeTree(f.sandboxDir(), { '.env': 'SETUP=1\n' });
    await first.syncMirror();
    await f.suspend();
    const next = f.session();
    await next.ensure();
    expect(f.uploads()).toBe(1);
    expect(f.provider.calls.filter((call) => call.startsWith('acquire'))).toHaveLength(2);
    expect(next.takeNotices()).toEqual([expect.stringMatching(/^The sandbox was resumed/)]);
    expect(fs.readFileSync(path.join(f.sandboxDir(), '.env'), 'utf8')).toBe('SETUP=1\n');
    // Ready: the next step neither acquires nor compares again.
    await next.ensure();
    expect(f.provider.calls.filter((call) => call.startsWith('acquire'))).toHaveLength(2);
  });

  it('restores an interrupted edit with an unchanged index and an extra file to the mirror, keeping the ignored .env', async () => {
    const f = await sessionFixture();
    const first = f.session();
    await first.cloneRecord(PROJECT);
    const sandbox = f.sandboxDir();
    // The run edits a file and dies before the sync; a command left an extra file.
    fs.writeFileSync(path.join(sandbox, 'src/index.js'), 'console.log("half done");\n');
    writeTree(sandbox, { 'src/extra.js': 'extra\n', '.env': 'SETUP=1\n' });
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: sandbox, encoding: 'utf8' }).stdout.trim();
    expect(git('diff', '--cached', '--name-only')).toBe('');
    expect(git('status', '--porcelain')).toBe('M src/index.js\n?? src/extra.js');
    await f.suspend();
    const next = f.session();
    await next.ensure();
    expect(f.uploads()).toBe(2);
    expect(files(sandbox)).toEqual({ ...FILES, '.env': 'SETUP=1\n' });
    expect(git('status', '--porcelain')).toBe('');
    expect((await f.client().workspace()).checkouts[SLUG]?.digest).toBe(
      await mirrorDigest(f.mirrorDir),
    );
    expect(next.takeNotices()).toEqual([
      expect.stringMatching(/^The sandbox was resumed/),
      `The sandbox's working copy of ${SLUG} differed from the mirror and was replaced by it: changes the mirror never accepted are gone, git-ignored files were kept.`,
    ]);
    // Syncs go on from the new base.
    fs.writeFileSync(path.join(sandbox, 'src/util.js'), 'export const x = 1;\n');
    await next.syncMirror();
    expect(fs.readFileSync(path.join(f.mirrorDir, 'src/util.js'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
  });

  it('refuses another base for an existing checkout before it acquires a cold sandbox', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    await f.suspend();
    const acquires = f.provider.calls.filter((call) => call.startsWith('acquire')).length;
    const refused = await f
      .session()
      .cloneRecord(PROJECT, 'develop')
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CheckoutError);
    expect((refused as Error).message).toContain(`already cloned in this thread from main`);
    expect(f.provider.calls.filter((call) => call.startsWith('acquire'))).toHaveLength(acquires);
    expect(f.uploads()).toBe(1);
  });

  it('re-uploads a checkout the resumed sandbox no longer has', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    await f.suspend(() => fs.rmSync(f.sandboxDir(), { recursive: true }));
    const next = f.session();
    await next.ensure();
    expect(f.uploads()).toBe(2);
    expect(files(f.sandboxDir())).toEqual(FILES);
    expect(next.takeNotices()).toEqual([expect.stringMatching(/^The sandbox was resumed/)]);
  });

  it('runs the same compare when it re-adopts a hot pod', async () => {
    const f = await sessionFixture();
    const first = f.session();
    await first.cloneRecord(PROJECT);
    // An agent restart: the pod is still hot. Equal digests: used as is.
    const adopted = f.session();
    await adopted.ensure();
    expect(f.provider.states.get(WORKSPACE_ID)).toBe('hot');
    expect(f.uploads()).toBe(1);
    expect(adopted.takeNotices()).toEqual([]);
    // An interrupted run left an edit the mirror never accepted.
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'unsynced\n');
    const again = f.session();
    await again.ensure();
    expect(f.uploads()).toBe(2);
    expect(fs.readFileSync(path.join(f.sandboxDir(), 'README.md'), 'utf8')).toBe('readme\n');
    expect(again.takeNotices()).toEqual([
      expect.stringContaining(`working copy of ${SLUG} differed from the mirror`),
    ]);
  });

  it('recreates a lost sandbox from the mirror and says what was lost', async () => {
    const f = await sessionFixture();
    const first = f.session();
    await first.cloneRecord(PROJECT);
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'accepted\n');
    await first.syncMirror();
    // A run provided a git dependency to the lost sandbox.
    recordGitDependency(f.paths, {
      host: '127.0.0.1',
      projectId: 90,
      project: 'group/api',
      providedAtMs: Date.now(),
    });
    f.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await f.replaceClaim();
    const next = f.session();
    await next.ensure();
    // Its repositories are gone, but their provenance stays: files built from them may not be.
    expect(readGitDependencies(f.paths)).toMatchObject([{ projectId: 90, project: 'group/api' }]);
    expect(f.uploads()).toBe(2);
    expect(files(f.sandboxDir())).toEqual({ ...FILES, 'README.md': 'accepted\n' });
    const notices = next.takeNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^This is a new sandbox: the previous one is gone \(claimLost\)/);
    for (const lost of [
      'git-ignored setup files',
      'the Docker state',
      '/workspace/.git-deps',
      'run provide_git_dependency again',
    ])
      expect(notices[0]).toContain(lost);
    expect(next.takeNotices()).toEqual([]);
  });

  it('treats a fresh claim where the mirror had one as lost, and a never-mounted one as nothing lost', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    await f.provider.close(WORKSPACE_ID);
    await f.replaceClaim();
    const next = f.session();
    await next.ensure();
    expect(next.takeNotices()).toEqual([
      expect.stringMatching(/previous one is gone \(it was closed or its volume was lost\)/),
    ]);
    f.provider.loseClaim(WORKSPACE_ID, { cause: 'scheduleTimeout', dataLost: false });
    await f.replaceClaim();
    const third = f.session();
    await third.ensure();
    expect(third.takeNotices()).toEqual([]);
    expect(files(f.sandboxDir())).toEqual(FILES);
  });

  it('runs file calls, syncs and uploads of a workspace one at a time', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    const order: string[] = [];
    const slow = session.files(async (client) => {
      order.push('file call starts');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.writeFile(`${SLUG}/slow.txt`, 'slow\n');
      order.push('file call ends');
    });
    const synced = session.syncMirror().then(() => order.push('sync'));
    await Promise.all([slow, synced]);
    expect(order).toEqual(['file call starts', 'file call ends', 'sync']);
    expect(fs.readFileSync(path.join(f.mirrorDir, 'slow.txt'), 'utf8')).toBe('slow\n');
  });

  it('says that another run holds a busy sandbox', async () => {
    const f = await sessionFixture();
    f.provider.failNextAcquire('busy', 'all 2 sandboxes are busy; try again when a task finishes');
    const refused = await f
      .session()
      .ensure()
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxSessionError);
    expect((refused as SandboxSessionError).kind).toBe('busy');
    expect((refused as Error).message).toBe(
      'The sandbox is busy: all 2 sandboxes are busy; try again when a task finishes. Another run in this thread holds it (or every sandbox slot is taken); try again once that run has finished.',
    );
  });

  it('reports a Docker state reset and a failed delete of the old root', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    const digest = (await f.client().workspace()).checkouts[SLUG]?.digest ?? null;
    f.provider.daemon = {
      ...f.provider.daemon,
      workspace: {
        ...SETTLED,
        dockerStateReset: true,
        volumesReset: true,
        dockerReset: { phase: 'deleteFailed', asideBytes: 5 * 1024 ** 3 },
        checkouts: { [SLUG]: { digest } },
      },
    };
    await f.provider.suspend(WORKSPACE_ID);
    const next = f.session();
    await next.ensure();
    expect(f.uploads()).toBe(1);
    expect(next.takeNotices()).toEqual([
      expect.stringMatching(/^The sandbox was resumed/),
      "The sandbox's Docker state was reset: Docker's images, containers and build cache are gone, and so are its named volumes. Run the setup that builds or pulls them again.",
      "The sandbox's old Docker data (5.0 GiB) could not be deleted and still takes space on its volume.",
    ]);
  });

  it('reports a Docker reset or a lost claim to the run that adopts the pod until a tool result carried it, also after an agent restart', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    const digest = (await f.client().workspace()).checkouts[SLUG]?.digest ?? null;
    f.provider.daemon = {
      ...f.provider.daemon,
      workspace: {
        ...SETTLED,
        dockerStateReset: true,
        volumesReset: false,
        dockerReset: { phase: 'deleteFailed', asideBytes: 1024 ** 3 },
        checkouts: { [SLUG]: { digest } },
      },
    };
    const reset =
      "The sandbox's Docker state was reset: Docker's images, containers and build cache are gone (named volumes are kept). Run the setup that builds or pulls them again.";
    const leftover =
      "The sandbox's old Docker data (1.0 GiB) could not be deleted and still takes space on its volume.";
    // The pod starts after a reset; the agent restarts before a tool result carried it.
    await f.provider.suspend(WORKSPACE_ID);
    await f.session().ensure();
    // The next run adopts the hot pod: its first tool result carries the notice.
    const adopted = f.session();
    await adopted.ensure();
    expect(adopted.takeNotices()).toEqual([reset, leftover]);
    // Delivered: a later adoption of the same pod (another restart) doesn't repeat it.
    const again = f.session();
    await again.ensure();
    expect(again.takeNotices()).toEqual([]);
    // A new pod reports its own start.
    await f.provider.suspend(WORKSPACE_ID);
    const resumed = f.session();
    await resumed.ensure();
    expect(resumed.takeNotices()).toEqual([
      expect.stringMatching(/^The sandbox was resumed/),
      reset,
      leftover,
    ]);

    // A replaced claim whose clean new pod reports no Docker reset: the loss is the only notice.
    f.provider.loseClaim(WORKSPACE_ID, { cause: 'claimLost', dataLost: true });
    await f.replaceClaim();
    f.provider.daemon = {
      ...f.provider.daemon,
      workspace: { ...SETTLED, dockerStateReset: false, volumesReset: false, dockerReset: null },
    };
    // The run that met the new claim restarts before a tool result carried the loss.
    await f.session().ensure();
    const afterRestart = f.session();
    await afterRestart.ensure();
    const loss = afterRestart.takeNotices();
    expect(loss).toEqual([
      expect.stringMatching(/^This is a new sandbox: the previous one is gone \(claimLost\)/),
    ]);
    for (const lost of ['git-ignored setup files', 'the Docker state', 'provided git dependencies'])
      expect(loss[0]).toContain(lost);
    // Exactly once.
    const later = f.session();
    await later.ensure();
    expect(later.takeNotices()).toEqual([]);
  });

  it('refuses a dedicated sandbox holding a checkout without a record; the static sandbox, shared by every thread, is not checked', async () => {
    const f = await sessionFixture();
    await f.session().cloneRecord(PROJECT);
    // Rolled back to before the clone (a deleted file is refused before the acquire).
    fs.writeFileSync(path.join(f.paths.root, 'checkouts.json'), '{"version":1,"checkouts":[]}');
    const next = f.session();
    for (let i = 0; i < 2; i += 1) {
      const refused = await next.ensure().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(SandboxSessionError);
      expect((refused as SandboxSessionError).kind).toBe('refused');
      expect((refused as Error).message).toMatch(
        /^Refused: the sandbox holds a checkout this thread has no record of/,
      );
    }
    // Refused once per session: the second step did not acquire again.
    expect(f.provider.calls.filter((call) => call.startsWith('acquire'))).toHaveLength(2);
    expect(f.warnings.join('\n')).toContain(`unrecorded checkouts=${SLUG}`);
    // The static provider's one sandbox holds every thread's checkouts.
    Object.defineProperty(f.provider, 'kind', { value: 'static' });
    await expect(f.session().ensure()).resolves.toBeUndefined();
  });

  it('creates the record files empty before its first acquire, and refuses a used workspace that lost one, before any acquire', async () => {
    for (const name of ['git-deps.json', 'checkouts.json', 'sandbox-session.json']) {
      const f = await sessionFixture();
      const first = f.session();
      await first.ensure();
      const stored = (file: string) =>
        JSON.parse(fs.readFileSync(path.join(f.paths.root, file), 'utf8')) as unknown;
      expect(stored('git-deps.json')).toEqual({ version: 1, dependencies: [] });
      expect(stored('checkouts.json')).toEqual({ version: 3, checkouts: [] });
      expect(stored('sandbox-session.json')).toMatchObject({ version: 1, runs: {} });
      await first.cloneRecord(PROJECT);
      fs.rmSync(path.join(f.paths.root, name));
      const acquires = f.provider.calls.filter((call) => call.startsWith('acquire')).length;
      const refused = await f
        .session()
        .ensure()
        .catch((error: unknown) => error);
      expect(refused, name).toBeInstanceOf(SandboxSessionError);
      expect((refused as SandboxSessionError).kind, name).toBe('refused');
      expect((refused as Error).message, name).toBe(
        `Refused: this thread's sandbox records (${name}) are missing although its workspace was used, so what it holds can't be re-authorized and this thread's workspace can't be used. Tell the user; a new thread starts from scratch.`,
      );
      // Not re-created, and nothing acquired.
      expect(fs.existsSync(path.join(f.paths.root, name)), name).toBe(false);
      expect(
        f.provider.calls.filter((call) => call.startsWith('acquire')),
        name,
      ).toHaveLength(acquires);
    }
  });

  it('acquires again after the daemon stopped answering', async () => {
    const f = await sessionFixture();
    const session = f.session();
    await session.cloneRecord(PROJECT);
    await f.kill();
    const refused = await session.syncMirror().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxSessionError);
    expect((refused as SandboxSessionError).kind).toBe('unreachable');
    expect((refused as Error).message).toMatch(/^The sandbox stopped answering/);
    await f.resume();
    fs.writeFileSync(path.join(f.sandboxDir(), 'README.md'), 'after the restart\n');
    await expect(session.syncMirror()).resolves.toBeDefined();
    // The re-acquire compared first: the unsynced edit was replaced by the mirror.
    expect(fs.readFileSync(path.join(f.mirrorDir, 'README.md'), 'utf8')).toBe('readme\n');
    expect(f.provider.calls.filter((call) => call.startsWith('acquire'))).toHaveLength(2);
    expect(readCheckouts(f.paths)).toHaveLength(1);
  });

  it('traces each acquire as a sandbox.acquire span under the tool call, with its ready time or failure kind', async () => {
    initContextStorage();
    const events: TracingEvent[] = [];
    const observability = new Observability({
      configs: {
        default: {
          serviceName: 'session-test',
          exporters: [
            {
              name: 'recorder',
              exportTracingEvent: async (event: TracingEvent) => {
                events.push(event);
              },
              flush: async () => {},
              shutdown: async () => {},
            },
          ],
        },
      },
    });
    const tool = observability.getDefaultInstance()!.startSpan({
      type: SpanType.TOOL_CALL,
      name: 'exec',
      entityId: 'exec',
    });
    const f = await sessionFixture();
    await executeWithContext({ span: tool, fn: () => f.session().ensure() });
    f.provider.failNextAcquire('busy');
    await expect(
      executeWithContext({ span: tool, fn: () => f.session().ensure() }),
    ).rejects.toBeInstanceOf(SandboxSessionError);
    tool.end();
    await observability.shutdown();
    const acquires = events
      .filter((e) => e.type === TracingEventType.SPAN_ENDED)
      .map((e) => e.exportedSpan)
      .filter((span) => span.entityId === 'sandbox.acquire');
    expect(acquires.map((span) => [span.type, span.parentSpanId])).toEqual([
      [SpanType.GENERIC, tool.id],
      [SpanType.GENERIC, tool.id],
    ]);
    expect(acquires[0]!.attributes).toEqual({ readyMs: expect.any(Number) });
    expect(acquires[0]!.errorInfo).toBeUndefined();
    expect(acquires[1]!.attributes).toEqual({ kind: 'busy' });
    expect(acquires[1]!.errorInfo?.name).toBe('SandboxError');
  });
});
