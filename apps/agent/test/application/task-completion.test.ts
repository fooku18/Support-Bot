/**
 * The task-completion sweep (handover section 8b, decision 73) against a
 * stub GitLab: a sandbox is closed once all of its workspace's task MRs are
 * merged or closed and no run is active; anything else keeps it. GitLab is
 * read at most once per workspace per interval, a bounded number of
 * workspaces per pass, and never written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TASK_CHECK_INTERVAL_MS,
  TASK_CHECKS_PER_PASS,
  TaskCompletionSweep,
  type AssignedGitlab,
} from '../../src/application/bindings/task-completion.js';
import { writeIntent, type PublicationIntent } from '../../src/domain/publication/publisher.js';
import type { GitlabNormalizedResult } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { FakeSandboxProvider } from '../infrastructure/sandbox/fake-provider.js';

const ws = (n: number) => n.toString(16).padStart(16, '0') + 'e'.repeat(48);
const ASSIGNMENT = { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' };

let storageDir: string;
let now: number;
let lines: string[];
/** Task MR states by `<projectId>!<iid>`: a state, or a failure. */
let mrs: Map<string, string | 'not_found' | 'throws'>;
let calls: Array<{ kind: string; project: string; iid: number }>;

beforeEach(() => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-completion-'));
  now = 1_000_000;
  lines = [];
  mrs = new Map();
  calls = [];
});
afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

const gitlab: AssignedGitlab = async (_assignment, _host, operation) => {
  const { project, merge_request_iid: iid } = operation as unknown as {
    project: string;
    merge_request_iid: number;
  };
  calls.push({ kind: operation.kind, project, iid });
  const state = mrs.get(`${project}!${iid}`) ?? 'opened';
  if (state === 'throws') throw new Error('connection to the isolated tool runtime failed');
  const base = {
    operation: operation.kind,
    project,
    pagination: {},
    truncated: false,
    warnings: [],
  } as unknown as GitlabNormalizedResult;
  if (state === 'not_found')
    return { ...base, ok: false, data: null, errorCategory: 'not_found', error: 'not found' };
  return { ...base, ok: true, data: { iid, project_id: Number(project), state } };
};

function sweep() {
  return new TaskCompletionSweep({
    storageDir,
    gitlab,
    log: {
      info: (line) => lines.push(`info ${line}`),
      warn: (line) => lines.push(`warn ${line}`),
      error: (line) => lines.push(`error ${line}`),
    },
    now: () => now,
  });
}

function provider(...open: number[]) {
  const fake = new FakeSandboxProvider({
    endpoint: 'http://127.0.0.1:1/',
    token: 't',
    health: { protocol: 3, version: '0', revision: 'r' },
    workspace: {
      freeBytes: 1,
      networkStateReset: false,
      dockerStateReset: false,
      dockerReset: null,
      volumesReset: false,
      dockerStoreSuspect: false,
      digestsPending: false,
      checkouts: {},
    },
  });
  for (const n of open) fake.states.set(ws(n), 'hot');
  return fake;
}

/** One publication intent: project `projectId`'s task MR `mrIid` in workspace `n`. */
function publish(
  n: number,
  projectId: number,
  mrIid: number | null,
  extra: Partial<PublicationIntent> = {},
) {
  writeIntent(storageDir, ws(n), `group__p${projectId}`, {
    version: 1,
    assignment: ASSIGNMENT,
    projectId,
    canonicalPath: `group/p${projectId}`,
    host: 'gitlab.example.com',
    taskBranch: `support-agent/${ws(n).slice(0, 16)}`,
    targetBranch: 'main',
    transportUrl: `https://gitlab.example.com/group/p${projectId}.git`,
    expectedRemoteHead: null,
    testedTreeHash: 'f'.repeat(32),
    commit: null,
    tree: null,
    operationId: 'op',
    runId: 'run-1',
    runSeq: 1,
    state: 'completed',
    mrIid,
    mrUrl:
      mrIid === null
        ? null
        : `https://gitlab.example.com/group/p${projectId}/-/merge_requests/${mrIid}`,
    mrTitle: null,
    lastError: null,
    updatedAtMs: 1,
    ...extra,
  });
}

const idle = () => false;
const onlyReads = () => calls.every((call) => call.kind === 'get_merge_request');

describe('the task-completion sweep', () => {
  it('closes a sandbox whose task MR is merged or closed and keeps one whose MR is open', async () => {
    const p = provider(1, 2, 3);
    publish(1, 11, 1);
    publish(2, 12, 2);
    publish(3, 13, 3);
    mrs.set('11!1', 'merged');
    mrs.set('12!2', 'closed');
    mrs.set('13!3', 'opened');
    await sweep().pass(p, idle);
    expect(p.states.get(ws(1))).toBe('closed');
    expect(p.states.get(ws(2))).toBe('closed');
    expect(p.states.get(ws(3))).toBe('hot');
    expect(calls).toHaveLength(3);
    expect(onlyReads()).toBe(true);
    expect(lines).toContain(
      `info sandbox closed workspace=${ws(1).slice(0, 16)} reason=task-complete`,
    );
    expect(lines).toContain(
      `info task completion keeps workspace=${ws(3).slice(0, 16)}: task MR !3 of group/p13 is opened`,
    );
    expect(p.calls).toEqual([`task-complete-close ${ws(1)}`, `task-complete-close ${ws(2)}`]);
  });

  it('keeps a workspace with two task MRs while one is open, then closes it when both are done', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    publish(1, 12, 4);
    mrs.set('11!1', 'merged');
    mrs.set('12!4', 'opened');
    const s = sweep();
    await s.pass(p, idle);
    expect(p.states.get(ws(1))).toBe('hot');
    mrs.set('12!4', 'merged');
    now += TASK_CHECK_INTERVAL_MS;
    await s.pass(p, idle);
    expect(p.states.get(ws(1))).toBe('closed');
    expect(calls.map((c) => `${c.project}!${c.iid}`)).toEqual(['11!1', '12!4', '11!1', '12!4']);
  });

  it('skips a busy workspace and closes it on a later pass without reading GitLab again', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    mrs.set('11!1', 'merged');
    const s = sweep();
    let running = true;
    // A registered run: not even read.
    await s.pass(p, () => running);
    expect(calls).toEqual([]);
    running = false;
    // A run holds the lifecycle lock: read, done, but the close is refused.
    const lease = await p.lease(ws(1));
    await s.pass(p, idle);
    expect(calls).toHaveLength(1);
    expect(p.states.get(ws(1))).toBe('hot');
    lease.release();
    now += 60_000;
    await s.pass(p, idle);
    expect(p.states.get(ws(1))).toBe('closed');
    expect(calls).toHaveLength(1);
  });

  it('re-checks the run under the lock: a run that registers during the read keeps the sandbox', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    mrs.set('11!1', 'merged');
    let checks = 0;
    // Idle when the sweep picks the workspace, registered by the time it closes.
    await sweep().pass(p, () => checks++ > 0);
    expect(p.calls).toEqual([`task-complete-close ${ws(1)}`]);
    expect(p.states.get(ws(1))).toBe('hot');
  });

  it('re-checks the intents under the lock: a run that publishes another project and ends during the read keeps the sandbox', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    mrs.set('11!1', 'merged');
    let published = false;
    const s = new TaskCompletionSweep({
      storageDir,
      // While the first MR is read, a follow-up run publishes a second project and ends.
      gitlab: async (...args) => {
        const answer = await gitlab(...args);
        if (!published) publish(1, 12, 5);
        published = true;
        return answer;
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => now,
    });
    await s.pass(p, idle);
    expect(p.calls).toEqual([`task-complete-close ${ws(1)}`]);
    expect(p.states.get(ws(1))).toBe('hot');
    // The next pass reads both task MRs: the new one is open.
    await s.pass(p, idle);
    expect(calls.map((c) => `${c.project}!${c.iid}`)).toEqual(['11!1', '11!1', '12!5']);
    expect(p.states.get(ws(1))).toBe('hot');
  });

  it('keeps the sandbox on a read error, a 404 or a missing assignment, logs once per pass and reads again only after the interval', async () => {
    const p = provider(1, 2, 3);
    publish(1, 11, 1);
    publish(2, 12, 2);
    publish(3, 13, 3, { assignment: undefined as never });
    mrs.set('11!1', 'throws');
    mrs.set('12!2', 'not_found');
    mrs.set('13!3', 'merged');
    const s = sweep();
    await s.pass(p, idle);
    expect([1, 2, 3].map((n) => p.states.get(ws(n)))).toEqual(['hot', 'hot', 'hot']);
    // No read for the workspace without an assignment.
    expect(calls.map((c) => c.project)).toEqual(['11', '12']);
    expect(lines.filter((l) => l.startsWith('info task completion keeps'))).toEqual([
      `info task completion keeps workspace=${ws(1).slice(0, 16)}: task MR !1 of group/p11 could not be read: connection to the isolated tool runtime failed`,
      `info task completion keeps workspace=${ws(2).slice(0, 16)}: task MR !2 of group/p12 could not be read: [not_found] not found`,
      `info task completion keeps workspace=${ws(3).slice(0, 16)}: the publication of group/p13 recorded no GitLab assignment`,
    ]);
    // Within the interval: no GitLab call and no new line.
    const logged = lines.length;
    now += TASK_CHECK_INTERVAL_MS - 1;
    await s.pass(p, idle);
    expect(calls).toHaveLength(2);
    expect(lines).toHaveLength(logged);
    now += 1;
    mrs.set('11!1', 'merged');
    await s.pass(p, idle);
    expect(calls).toHaveLength(4);
    expect(p.states.get(ws(1))).toBe('closed');
    expect(p.states.get(ws(2))).toBe('hot');
    expect(onlyReads()).toBe(true);
  });

  it('keeps a workspace with a pipeline watch, also under the close lock, and recheck reads it at once (C)', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    mrs.set('11!1', 'merged');
    const s = sweep();
    let watched = true;
    await s.pass(p, idle, () => watched);
    expect(calls).toEqual([]);
    expect(p.states.get(ws(1))).toBe('hot');
    // The watch ends while GitLab is read: the close re-checks it under the lock.
    watched = false;
    const racing = sweep();
    const close = p.closeUnlessBusy.bind(p);
    p.closeUnlessBusy = (id, reason, busy) => {
      watched = true;
      return close(id, reason, busy);
    };
    await racing.pass(p, idle, () => watched);
    expect(p.states.get(ws(1))).toBe('hot');
    p.closeUnlessBusy = close;
    // Once the watch is gone, the kept verdict closes it without a second read.
    watched = false;
    calls.length = 0;
    await racing.pass(p, idle, () => watched);
    expect(calls).toEqual([]);
    expect(p.states.get(ws(1))).toBe('closed');
  });

  it("reads a workspace again at once after its watch's end (recheck), within the interval (C)", async () => {
    const p = provider(1);
    publish(1, 11, 1);
    const s = sweep();
    await s.pass(p, idle);
    expect(calls).toHaveLength(1);
    mrs.set('11!1', 'merged');
    await s.pass(p, idle);
    expect(calls).toHaveLength(1);
    expect(p.states.get(ws(1))).toBe('hot');
    s.recheck(ws(1));
    await s.pass(p, idle);
    expect(calls).toHaveLength(2);
    expect(p.states.get(ws(1))).toBe('closed');
  });

  it('keeps a publication without a recorded task MR without reading GitLab', async () => {
    const p = provider(1);
    publish(1, 11, null, { state: 'mr_outcome_uncertain' });
    await sweep().pass(p, idle);
    expect(calls).toEqual([]);
    expect(p.states.get(ws(1))).toBe('hot');
    expect(lines).toEqual([
      `info task completion keeps workspace=${ws(1).slice(0, 16)}: no task MR is recorded for group/p11 (state mr_outcome_uncertain)`,
    ]);
  });

  it('reads a workspace again within the interval when a publication changed', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    const s = sweep();
    await s.pass(p, idle);
    publish(1, 12, 2);
    mrs.set('11!1', 'merged');
    mrs.set('12!2', 'merged');
    now += 60_000;
    await s.pass(p, idle);
    expect(p.states.get(ws(1))).toBe('closed');
    expect(calls).toHaveLength(3);
  });

  it('never checks a workspace without a publication record or with a closed sandbox', async () => {
    const p = provider(1);
    p.states.set(ws(2), 'closed');
    publish(2, 12, 2);
    mrs.set('12!2', 'merged');
    await sweep().pass(p, idle);
    expect(calls).toEqual([]);
    expect(p.calls).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('reads at most a bounded number of workspaces per pass, the least recently read first', async () => {
    const count = TASK_CHECKS_PER_PASS + 2;
    const numbers = Array.from({ length: count }, (_, i) => i + 1);
    const p = provider(...numbers);
    for (const n of numbers) publish(n, 10 + n, n);
    const s = sweep();
    await s.pass(p, idle);
    expect(calls).toHaveLength(TASK_CHECKS_PER_PASS);
    now += 60_000;
    await s.pass(p, idle);
    expect(calls).toHaveLength(count);
    // Every workspace read once: the second pass took those the first left.
    expect(new Set(calls.map((c) => c.project)).size).toBe(count);
  });

  it('logs a provider whose records cannot be listed and reads nothing', async () => {
    const p = provider(1);
    publish(1, 11, 1);
    p.openWorkspaces = () => {
      throw new Error('EIO: the record store could not be listed');
    };
    await sweep().pass(p, idle);
    expect(calls).toEqual([]);
    expect(lines).toEqual([
      'warn task completion skipped reason=EIO: the record store could not be listed',
    ]);
  });
});
