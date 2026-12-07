/**
 * The CI lifecycle after publication, end to end below the service: the
 * pipeline watch (`CiWatchPoller`) and the `kubernetes-pods` provider share
 * one store, and the provider asks the watch records on disk
 * (`pipelineWatched`), as the deployment wires it. Each minute runs the
 * sandbox lifecycle's pass in its order: the provider's sweep, then the
 * watch's pass.
 *
 * - A pending, running or failed-and-repairable pipeline, a saved fix not
 *   yet admitted and an active fix run keep the pod hot past the idle TTL;
 *   nothing suspends it.
 * - Every end (green, or a blocker reported in the thread) removes the
 *   watch; once the workspace's last watch is gone its idle TTL counts from
 *   that end.
 * - The same holds after a restart (a new provider and poller over the same
 *   store), for two merge requests of one workspace and for a new head.
 * - A user's cancel still suspends.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CiWatchPoller, type CiWatchHooks } from '../../../src/application/bindings/ci-watch.js';
import { SandboxRuntime } from '../../../src/application/bindings/sandbox-runtime.js';
import type { AssignedGitlab } from '../../../src/application/bindings/task-completion.js';
import { pipelineWatched } from '../../../src/bootstrap/sandbox-configuration.js';
import {
  WATCH_NO_PIPELINE_MS,
  type WatchThread,
} from '../../../src/domain/publication/ci-watch.js';
import { writeIntent } from '../../../src/domain/publication/publisher.js';
import type { KubernetesPodsProvider } from '../../../src/infrastructure/sandbox/kubernetes-pods.js';
import type { GitlabNormalizedResult } from '../../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { harness, podOf, ws, type Harness } from './harness.js';

const WS = ws(1);
const TTL_SECONDS = 600;
const MINUTE = 60_000;
const PROJECT = 42;
const ASSIGNMENT = { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' };
const THREAD: WatchThread = {
  installationId: 'TTEAM',
  teamId: 'TTEAM',
  channelId: 'CCHAN',
  rootTs: '1700000000.000100',
  messageTs: '1700000000.000100',
  userId: 'UREQUESTER',
  authorBotId: null,
};
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const mrUrl = (iid: number) => `https://gitlab.example.com/group/app/-/merge_requests/${iid}`;

let h: Harness;
let provider: KubernetesPodsProvider;
let poller: CiWatchPoller;
/** The merge requests by IID, and every pipeline (matched by commit). */
let mrs: Map<number, { state: string; sha: string; title?: string; draft?: boolean }>;
let pipelines: Array<{ id: number; iid: number; sha: string; status: string }>;
let reports: Array<{ key: string; text: string }>;
/** The fix run admission's answer, and the fix runs by event ID: waiting or ended. */
let admission: 'started' | 'busy';
let fixRuns: Map<string, 'waiting' | 'ended'>;
let runSeq: number;

const result = (kind: string, data: unknown): GitlabNormalizedResult =>
  ({
    operation: kind,
    project: String(PROJECT),
    ok: true,
    data,
    pagination: {},
    truncated: false,
    warnings: [],
  }) as unknown as GitlabNormalizedResult;

const gitlab: AssignedGitlab = async (_assignment, _host, operation) => {
  const op = operation as unknown as Record<string, number>;
  switch (operation.kind) {
    case 'get_merge_request': {
      const iid = op.merge_request_iid!;
      return result(operation.kind, { iid, project_id: PROJECT, ...mrs.get(iid)! });
    }
    case 'get_merge_request_pipelines':
      return result(
        operation.kind,
        pipelines
          .filter((p) => p.iid === op.merge_request_iid)
          .sort((a, b) => b.id - a.id)
          .map((p) => ({
            id: p.id,
            sha: p.sha,
            ref: `refs/merge-requests/${p.iid}/head`,
            status: p.status,
            created_at: new Date(h.clock.t).toISOString(),
            web_url: `https://gitlab.example.com/group/app/-/pipelines/${p.id}`,
          })),
      );
    case 'get_pipeline_jobs':
      return result(operation.kind, [
        { id: op.pipeline_id! * 10, name: 'lint', stage: 'test', status: 'failed' },
      ]);
    case 'get_job':
      return result(operation.kind, { failure_reason: 'script_failure' });
    case 'get_job_trace':
      return result(operation.kind, { text: 'lint failed', total_bytes: 11 });
    case 'mark_merge_request_ready': {
      const iid = op.merge_request_iid!;
      const mr = mrs.get(iid)!;
      mrs.set(iid, { ...mr, title: 'Fix', draft: false });
      return result(operation.kind, {
        iid,
        project_id: PROJECT,
        state: 'opened',
        sha: mr.sha,
        title: 'Fix',
        draft: false,
        reviewers: [],
      });
    }
    default:
      throw new Error(`unexpected GitLab operation ${operation.kind}`);
  }
};

const hooks: CiWatchHooks = {
  uncertain: async () => false,
  busy: () => false,
  fixRun: async (_watch, eventId) => {
    const state = fixRuns.get(eventId);
    return state === undefined ? { state: 'none' } : { state, runId: `run-${eventId}` };
  },
  receipt: async () => null,
  admitFix: async (_workspaceId, watch) => {
    if (admission === 'busy') return { outcome: 'busy', reason: 'task_busy' };
    fixRuns.set(watch.fix!.eventId, 'waiting');
    return { outcome: 'started' };
  },
  report: async (_workspaceId, watch, key, text) => {
    reports.push({ key: `${watch.slug}:${key.split(':').at(-1)}`, text });
  },
  ended: (id) => provider.watchEnded(id),
  exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
};

function newPoller(maxAttempts = 1, ready?: { reviewers: string[] }) {
  return new CiWatchPoller({
    storageDir: h.dir,
    maxAttempts,
    gitlab,
    log: { info: () => {}, warn: (line) => h.logs.push(`warn ${line}`), error: () => {} },
    now: () => h.clock.t,
    ...(ready === undefined ? {} : { ready }),
  });
}

/** A confirmed publication of `commit` to MR `iid` from checkout `slug`, then its watch. */
function publish(slug: string, iid: number, commit: string, fixRun = false) {
  runSeq += 1;
  const runId = `00000000-0000-4000-8000-${String(runSeq).padStart(12, '0')}`;
  poller.begin(WS, {
    version: 1,
    slug,
    runId,
    project: slug.replace('__', '/'),
    thread: THREAD,
    fixRun,
    pushedAtMs: h.clock.t,
  });
  writeIntent(h.dir, WS, slug, {
    version: 1,
    assignment: ASSIGNMENT,
    projectId: PROJECT,
    canonicalPath: slug.replace('__', '/'),
    host: 'gitlab.example.com',
    taskBranch: `support-agent/${WS.slice(0, 16)}`,
    targetBranch: 'main',
    transportUrl: 'https://gitlab.example.com/group/app.git',
    expectedRemoteHead: null,
    testedTreeHash: 'f'.repeat(32),
    commit,
    tree: 'e'.repeat(40),
    operationId: `op-${runSeq}`,
    runId,
    runSeq,
    state: 'completed',
    mrIid: iid,
    mrUrl: mrUrl(iid),
    mrTitle: 'Fix',
    lastError: null,
    updatedAtMs: h.clock.t,
  });
  mrs.set(iid, { state: 'opened', sha: commit });
  return poller.published(WS, slug, runId);
}

/** One lifecycle pass a minute for `minutes`: the provider's sweep, then the watch's pass. */
async function minutes(count: number) {
  for (let i = 0; i < count; i++) {
    h.clock.t += MINUTE;
    await provider.sweep();
    await poller.pass(hooks);
  }
}

/** A run of the thread: it holds the sandbox, and its end counts as use (the lease). */
async function run(work: () => void = () => {}) {
  const lease = await provider.lease(WS);
  await lease.acquire();
  work();
  lease.release();
}

const state = () => h.record(1)?.state;
const podDeletes = () => h.calls('DELETE', /\/pods\//);

/** Hot for the whole TTL after the end at `endedAt`, then suspended (claim kept). */
async function idleAfterEnd(endedAt: number) {
  expect(h.watchedBy(WS)).toBe(false);
  while (h.clock.t + MINUTE < endedAt + TTL_SECONDS * 1000) {
    await minutes(1);
    expect(state()).toBe('hot');
  }
  // The pass at exactly the TTL after the end suspends it (its delete's wait moves the clock).
  expect(h.clock.t + MINUTE).toBe(endedAt + TTL_SECONDS * 1000);
  await minutes(1);
  expect(state()).toBe('suspended');
  expect(h.kube.pods.has(podOf(1))).toBe(false);
  expect(h.store.read(WS)?.claimName).toBeTruthy();
}

beforeEach(async () => {
  h = await harness();
  h.watchedBy = pipelineWatched(h.dir);
  provider = h.provider({ idleTtlSeconds: TTL_SECONDS });
  poller = newPoller();
  mrs = new Map();
  pipelines = [];
  reports = [];
  admission = 'started';
  fixRuns = new Map();
  runSeq = 0;
  await run();
});
afterEach(async () => {
  for (const report of reports) expect(report.text).toContain('The CI watch ends');
  await h.stop();
});

describe('the CI lifecycle after publication', () => {
  it('keeps the pod hot through a pending and a running pipeline past the idle TTL; the TTL counts from the green end', async () => {
    publish('group__app', 7, A);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'pending' });
    await minutes(15);
    pipelines[0]!.status = 'running';
    await minutes(15);
    expect(state()).toBe('hot');
    expect(podDeletes()).toEqual([]);
    expect(h.logs.filter((line) => line.includes('suspend'))).toEqual([]);
    expect(reports).toEqual([]);

    pipelines[0]!.status = 'success';
    h.clock.t += MINUTE / 2;
    await poller.pass(hooks);
    const endedAt = h.clock.t;
    expect(reports.map((r) => r.key)).toEqual(['group__app:passed']);
    await idleAfterEnd(endedAt);
  });

  it.each([
    ['no-pipeline', 'No pipeline started for', 0],
    ['manual', 'waits for a manual job', 1],
    ['repair-off', 'automatic repair is off', 0],
  ] as const)(
    'reports the %s blocker, then the pod is idle-eligible after the TTL from the end',
    async (key, blocker, attempts) => {
      poller = newPoller(attempts);
      publish('group__app', 7, A);
      if (key === 'manual') pipelines.push({ id: 100, iid: 7, sha: A, status: 'manual' });
      if (key === 'repair-off') pipelines.push({ id: 100, iid: 7, sha: A, status: 'failed' });
      let endedAt = 0;
      for (let i = 0; i < WATCH_NO_PIPELINE_MS / MINUTE && reports.length === 0; i++) {
        expect(state()).toBe('hot');
        await minutes(1);
        endedAt = h.clock.t;
      }
      expect(reports).toEqual([
        { key: `group__app:${key}`, text: expect.stringContaining(blocker) },
      ]);
      expect(reports[0]!.text).toContain(`task merge request !7 (${mrUrl(7)})`);
      expect(reports[0]!.text).toContain('A person must act');
      expect(fixRuns.size).toBe(0);
      await idleAfterEnd(endedAt);
    },
  );

  it('keeps the pod hot while a fix waits for admission and while its run is active; exhausted repairs end it', async () => {
    publish('group__app', 7, A);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'failed' });
    // A saved fix the busy thread doesn't admit yet.
    admission = 'busy';
    await minutes(20);
    expect(state()).toBe('hot');
    expect(fixRuns.size).toBe(0);
    // Admitted: the fix run is active (it holds no lease between its steps).
    admission = 'started';
    await minutes(1);
    expect(fixRuns.get('ci-fix:group__app:100')).toBe('waiting');
    await minutes(20);
    expect(state()).toBe('hot');
    // The fix run publishes B; its pipeline fails too, and the one repair is spent.
    await run(() => publish('group__app', 7, B, true));
    fixRuns.set('ci-fix:group__app:100', 'ended');
    pipelines.push({ id: 101, iid: 7, sha: B, status: 'running' });
    await minutes(20);
    expect(state()).toBe('hot');
    pipelines[1]!.status = 'failed';
    await minutes(1);
    const endedAt = h.clock.t;
    expect(reports).toEqual([
      { key: 'group__app:max-attempts', text: expect.stringContaining('A person must act') },
    ]);
    expect(podDeletes()).toEqual([]);
    await idleAfterEnd(endedAt);
  });

  it('two MRs of one workspace: one blocker reported while the other runs keeps the pod hot until the second ends', async () => {
    publish('group__app', 7, A);
    publish('group__lib', 8, B);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'canceled' });
    pipelines.push({ id: 200, iid: 8, sha: B, status: 'running' });
    await minutes(1);
    expect(reports).toEqual([
      {
        key: 'group__app:canceled',
        text: expect.stringContaining(`!7 (${mrUrl(7)}) was canceled`),
      },
    ]);
    await minutes(30);
    expect(state()).toBe('hot');
    expect(podDeletes()).toEqual([]);
    pipelines[1]!.status = 'success';
    await minutes(1);
    const endedAt = h.clock.t;
    expect(reports.map((r) => r.key)).toEqual(['group__app:canceled', 'group__lib:passed']);
    await idleAfterEnd(endedAt);
  });

  it('holds after a restart: a new provider and poller over the same store keep the watched pod hot', async () => {
    publish('group__app', 7, A);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'running' });
    await minutes(5);
    // The agent restarts after the idle TTL has passed since the run's end.
    h.clock.t += 30 * MINUTE;
    provider = h.provider({ idleTtlSeconds: TTL_SECONDS });
    poller = newPoller();
    await provider.reconcile();
    expect(state()).toBe('hot');
    await minutes(10);
    expect(state()).toBe('hot');
    expect(podDeletes()).toEqual([]);
    pipelines[0]!.status = 'success';
    await minutes(1);
    await idleAfterEnd(h.clock.t);
  });

  it("a new head supersedes the earlier head's green end and keeps the pod hot", async () => {
    publish('group__app', 7, A);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'success' });
    await minutes(1);
    expect(reports.map((r) => r.key)).toEqual(['group__app:passed']);
    expect(h.watchedBy(WS)).toBe(false);
    // A follow-up run publishes C before the idle TTL; A's green doesn't count for it.
    await minutes(2);
    await run(() => publish('group__app', 7, C));
    pipelines.push({ id: 101, iid: 7, sha: C, status: 'running' });
    await minutes(25);
    expect(state()).toBe('hot');
    expect(reports).toHaveLength(1);
    pipelines[1]!.status = 'success';
    await minutes(1);
    expect(reports.map((r) => r.key)).toEqual(['group__app:passed', 'group__app:passed']);
    await idleAfterEnd(h.clock.t);
  });

  it("after a user's cancel of the publishing run a later pass still marks the draft ready", async () => {
    poller = newPoller(1, { reviewers: [] });
    const runtime = new SandboxRuntime({
      provider: () => provider,
      commandTimeoutMs: 60_000,
      log: { info: () => {}, warn: (line) => h.logs.push(`warn ${line}`), error: () => {} },
    });
    await runtime.start();
    publish('group__app', 7, A);
    mrs.set(7, { state: 'opened', sha: A, title: 'Draft: Fix', draft: true });
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'running' });
    await runtime.afterCancel(WS);
    pipelines[0]!.status = 'success';
    await minutes(1);
    expect(mrs.get(7)).toMatchObject({ title: 'Fix', draft: false });
    expect(reports).toEqual([
      {
        key: 'group__app:passed',
        text: expect.stringMatching(
          /succeeded on aaaaaaaaaaaa\. Marked ready\. The CI watch ends\.$/,
        ),
      },
    ]);
  });

  it("a user's cancel still suspends the watched sandbox; the watch goes on and reports", async () => {
    const runtime = new SandboxRuntime({
      provider: () => provider,
      commandTimeoutMs: 60_000,
      log: { info: () => {}, warn: (line) => h.logs.push(`warn ${line}`), error: () => {} },
    });
    await runtime.start();
    publish('group__app', 7, A);
    pipelines.push({ id: 100, iid: 7, sha: A, status: 'running' });
    await runtime.afterCancel(WS);
    expect(state()).toBe('suspended');
    expect(h.kube.pods.has(podOf(1))).toBe(false);
    pipelines[0]!.status = 'success';
    await minutes(1);
    expect(reports.map((r) => r.key)).toEqual(['group__app:passed']);
    expect(state()).toBe('suspended');
  });
});
