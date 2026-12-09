/**
 * `CODING_MR_STATUS=on`: the task merge request records and their status
 * messages. The table is an in-memory stand-in here (its SQL runs against
 * PostgreSQL in T3 `application`): a record from a confirmed publication,
 * idempotent; the text per state; an identical edit skipped; the status
 * pass's 10-minute read interval and per-pass bound, counted in reads only;
 * a merge or a close that posts once and ends the record only once the
 * message shows it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MergeRequestKey,
  MergeRequestRecord,
  MergeRequestRow,
} from '../../src/infrastructure/storage/merge-requests.js';
import type { MergeRequestInputs } from '../../src/domain/publication/mr-status.js';

const table = new Map<string, MergeRequestRow>();
let clock = 0;
let dueQueries = 0;
const id = (mr: MergeRequestKey) => `${mr.host}|${mr.projectId}|${mr.mrIid}`;

vi.mock('../../src/infrastructure/storage/merge-requests.js', () => ({
  recordMergeRequest: async (_db: unknown, mr: MergeRequestRecord) => {
    const found = table.get(id(mr));
    if (found) {
      if (found.status !== 'open')
        Object.assign(found, { status: 'open', updatedAt: new Date(clock) });
      return;
    }
    table.set(id(mr), {
      ...mr,
      status: 'open',
      draft: null,
      pipelineStatus: null,
      userNotesCount: null,
      watchText: null,
      statusTs: null,
      statusSha256: null,
      updatedAt: new Date(clock),
    });
  },
  readMergeRequest: async (_db: unknown, mr: MergeRequestKey) => {
    const found = table.get(id(mr));
    return found ? { ...found } : null;
  },
  dueMergeRequests: async (_db: unknown, before: Date, limit: number, offset = 0) => {
    dueQueries++;
    return [...table.values()]
      .filter((row) => row.status === 'open' && row.updatedAt < before)
      .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || a.mrIid - b.mrIid)
      .slice(offset, offset + limit)
      .map((row) => ({ ...row }));
  },
  saveInputs: async (_db: unknown, mr: MergeRequestKey, inputs: Partial<MergeRequestInputs>) => {
    const found = table.get(id(mr));
    if (!found) return null;
    for (const [key, value] of Object.entries(inputs))
      if (value !== undefined) Object.assign(found, { [key]: value });
    found.updatedAt = new Date(clock);
    return { ...found };
  },
  touchMergeRequest: async (_db: unknown, mr: MergeRequestKey) => {
    const found = table.get(id(mr));
    if (found) found.updatedAt = new Date(clock);
  },
  saveShown: async (_db: unknown, mr: MergeRequestKey, ts: string, sha256: string) => {
    Object.assign(table.get(id(mr))!, { statusTs: ts, statusSha256: sha256 });
  },
  clearShownHash: async (_db: unknown, mr: MergeRequestKey) => {
    Object.assign(table.get(id(mr))!, { statusSha256: null });
  },
  reopenMergeRequest: async (_db: unknown, mr: MergeRequestKey) => {
    const found = table.get(id(mr));
    if (found && found.status !== 'open')
      Object.assign(found, { status: 'open', updatedAt: new Date(clock) });
  },
}));

const { MergeRequestStatus, MR_STATUS_READ_MS, MR_STATUS_READS_PER_PASS } =
  await import('../../src/application/bindings/mr-status.js');
const { mrStatusText, mrEndedText } = await import('../../src/domain/publication/mr-status.js');
const { writeIntent } = await import('../../src/domain/publication/publisher.js');
type Hooks = import('../../src/application/bindings/mr-status.js').MergeRequestStatusHooks;
type Gitlab = import('../../src/application/bindings/task-completion.js').AssignedGitlab;

const WS = 'b'.repeat(64);
const TASK_KEY = 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100';
const HOST = 'gitlab.example.com';
const RUN = '00000000-0000-4000-8000-000000000001';
const url = (iid: number) => `https://${HOST}/group/app/-/merge_requests/${iid}`;

let storageDir: string;
let mrs: Map<number, Record<string, unknown>>;
let reads: number[];
let posts: Array<{ iid: number; text: string; ts?: string }>;
let notices: Array<{ key: string; text: string }>;
let watched: Set<number>;
let warnings: string[];
let halted: boolean;

beforeEach(() => {
  table.clear();
  clock = Date.parse('2026-12-09T10:00:00Z');
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-status-'));
  mrs = new Map();
  reads = [];
  posts = [];
  notices = [];
  watched = new Set();
  warnings = [];
  halted = false;
  dueQueries = 0;
});
afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

const gitlab: Gitlab = async (assignment, host, operation) => {
  expect(assignment).toEqual({ teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' });
  expect(host).toBe(HOST);
  expect(operation.kind).toBe('get_merge_request');
  const iid = (operation as unknown as { merge_request_iid: number }).merge_request_iid;
  reads.push(iid);
  return {
    operation: operation.kind,
    project: '42',
    ok: true,
    data: { iid, project_id: 42, state: 'opened', ...mrs.get(iid) },
    pagination: {},
    truncated: false,
    warnings: [],
  } as unknown as Awaited<ReturnType<Gitlab>>;
};

const status = () =>
  new MergeRequestStatus({
    storageDir,
    gitlab,
    log: { info: () => {}, warn: (line) => warnings.push(line), error: () => {} },
    now: () => clock,
  });

const hooks: Hooks = {
  db: { query: async () => ({ rows: [] }) } as unknown as Hooks['db'],
  show: async (row, text) => {
    posts.push({ iid: row.mrIid, text, ...(row.statusTs ? { ts: row.statusTs } : {}) });
    return row.statusTs ?? `1700000001.00000${row.mrIid}`;
  },
  notice: async (_row, key, text) => {
    notices.push({ key, text });
  },
  watched: (row) => watched.has(row.mrIid),
  halted: () => halted,
};

/** A confirmed publication of task merge request `iid` (its intent). */
function confirmed(iid: number, slug = `group__app${iid}`) {
  writeIntent(storageDir, WS, slug, {
    version: 1,
    assignment: { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' },
    projectId: 42,
    canonicalPath: 'group/app',
    host: HOST,
    taskBranch: `support-agent/${WS.slice(0, 16)}`,
    targetBranch: 'main',
    transportUrl: `https://${HOST}/group/app.git`,
    expectedRemoteHead: null,
    testedTreeHash: 'f'.repeat(32),
    commit: 'a'.repeat(40),
    tree: 'e'.repeat(40),
    operationId: 'op',
    runId: RUN,
    runSeq: 1,
    state: 'completed',
    mrIid: iid,
    mrUrl: url(iid),
    mrTitle: 'Fix',
    lastError: null,
    updatedAtMs: clock,
  });
  return slug;
}

const key = (iid: number) => ({ host: HOST, projectId: 42, mrIid: iid });

describe('the status text', () => {
  const base = {
    status: 'open',
    draft: null,
    pipelineStatus: null,
    userNotesCount: null,
    watchText: null,
  } as const;
  it('names the merge request, its state, pipeline and comments', () => {
    expect(mrStatusText({ mrIid: 7, mrUrl: url(7) }, base)).toBe(
      `Task merge request !7 (${url(7)}): open.`,
    );
    expect(
      mrStatusText(
        { mrIid: 7, mrUrl: url(7) },
        { ...base, draft: true, pipelineStatus: 'running', userNotesCount: 1 },
      ),
    ).toBe(`Task merge request !7 (${url(7)}): draft, pipeline running, 1 comment.`);
    expect(
      mrStatusText(
        { mrIid: 7, mrUrl: url(7) },
        {
          ...base,
          draft: false,
          pipelineStatus: 'success',
          userNotesCount: 3,
          watchText: 'CI passed. The CI watch ends.',
        },
      ),
    ).toBe(
      `Task merge request !7 (${url(7)}): ready for review, pipeline passed, 3 comments.\nCI passed. The CI watch ends.`,
    );
    for (const state of ['merged', 'closed'] as const)
      expect(
        mrStatusText({ mrIid: 7, mrUrl: url(7) }, { ...base, status: state, draft: false }),
      ).toBe(`Task merge request !7 (${url(7)}): ${state}.`);
    expect(mrEndedText({ mrIid: 7, mrUrl: url(7) }, 'merged')).toBe(
      `Task merge request !7 (${url(7)}) was merged.`,
    );
  });

  it("sends GitLab's text as literal text: a job name makes no link and no mention", async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    const job = '<https://evil.example|click> <!channel> a&b';
    await s.update(
      key(7),
      {
        draft: false,
        pipelineStatus: '<!here>',
        // The watch's end as it names a failed job, with an open item whose
        // label the watch escaped already.
        watchText: `Pipeline ${url(7)}/pipelines/1 failed in job ${job} (script_failure). A person must act: fix the failure. The CI watch ends. Open items: case (&lt;b&gt;: no case).`,
      },
      hooks,
    );
    const text = posts.at(-1)!.text;
    expect(text).toBe(
      `Task merge request !7 (${url(7)}): ready for review, pipeline &lt;!here&gt;.\n` +
        `Pipeline ${url(7)}/pipelines/1 failed in job &lt;https://evil.example|click&gt; &lt;!channel&gt; a&amp;b (script_failure). A person must act: fix the failure. The CI watch ends. Open items: case (&lt;b&gt;: no case).`,
    );
    // Slack reads markup only between angle brackets: none is left.
    expect(text).not.toMatch(/[<>]/);
  });

  it('escapes the merge request link on its own', () => {
    const odd = 'https://gitlab.example.com/group/app/-/merge_requests/7?a=1&b=<2>';
    expect(mrStatusText({ mrIid: 7, mrUrl: odd }, base)).toBe(
      'Task merge request !7 (https://gitlab.example.com/group/app/-/merge_requests/7?a=1&amp;b=&lt;2&gt;): open.',
    );
    expect(mrEndedText({ mrIid: 7, mrUrl: odd }, 'closed')).toBe(
      'Task merge request !7 (https://gitlab.example.com/group/app/-/merge_requests/7?a=1&amp;b=&lt;2&gt;) was closed.',
    );
  });

  it('stays within the bound the adapter takes', () => {
    const text = mrStatusText(
      { mrIid: 7, mrUrl: url(7) },
      { ...base, watchText: 'x'.repeat(5000) },
    );
    expect(text.length).toBe(3000);
  });
});

describe('task merge request records', () => {
  it('records a confirmed publication once, with the run that opened it', async () => {
    const s = status();
    const slug = confirmed(7);
    expect(await s.opened(hooks.db, WS, TASK_KEY, slug, RUN, true)).toBe(true);
    expect(await s.opened(hooks.db, WS, TASK_KEY, slug, RUN, true)).toBe(true);
    expect([...table.values()]).toEqual([
      expect.objectContaining({
        host: HOST,
        projectId: 42,
        mrIid: 7,
        taskKey: TASK_KEY,
        assignmentId: 'ti_1',
        canonicalPath: 'group/app',
        mrUrl: url(7),
        sourceBranch: `support-agent/${WS.slice(0, 16)}`,
        targetBranch: 'main',
        openedRunId: RUN,
        status: 'open',
      }),
    ]);
    // Another run's publication, or none: nothing recorded.
    expect(
      await s.opened(hooks.db, WS, TASK_KEY, slug, '00000000-0000-4000-8000-000000000009', true),
    ).toBe(false);
    expect(await s.opened(hooks.db, WS, TASK_KEY, 'other', RUN, true)).toBe(false);
    expect(table.size).toBe(1);
  });

  it('records the merge request a recovery verified, also one whose creation answer was lost', async () => {
    const slug = confirmed(7);
    const { readIntent } = await import('../../src/domain/publication/publisher.js');
    // The creation's answer was lost: the intent names no merge request.
    const intent = {
      ...readIntent(storageDir, WS, slug)!,
      state: 'failed' as const,
      mrIid: null,
      mrUrl: null,
    };
    const s = status();
    await s.record(hooks.db, TASK_KEY, {
      intent,
      runId: RUN,
      mrIid: 7,
      mrUrl: url(7),
      created: true,
    });
    expect([...table.values()]).toEqual([
      expect.objectContaining({ mrIid: 7, mrUrl: url(7), openedRunId: RUN, taskKey: TASK_KEY }),
    ]);
    // A later confirmation of the same merge request adds no row.
    expect(await s.opened(hooks.db, WS, TASK_KEY, slug, RUN, true)).toBe(true);
    expect(table.size).toBe(1);
  });

  it('adds no row for a publication that only updated the merge request; reopens a tracked one', async () => {
    const s = status();
    // A follow-up publication to a merge request opened while the switch was off.
    expect(await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, false)).toBe(true);
    expect(table.size).toBe(0);
    // A tracked merge request a later publication reached opens again, its first run kept.
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(8), RUN, true);
    table.get(id(key(8)))!.status = 'merged';
    const later = '00000000-0000-4000-8000-000000000002';
    const slug = confirmed(8);
    const { readIntent } = await import('../../src/domain/publication/publisher.js');
    writeIntent(storageDir, WS, slug, { ...readIntent(storageDir, WS, slug)!, runId: later });
    expect(await s.opened(hooks.db, WS, TASK_KEY, slug, later, false)).toBe(true);
    expect([...table.values()]).toEqual([
      expect.objectContaining({ mrIid: 8, status: 'open', openedRunId: RUN }),
    ]);
  });

  it('forgets the saved hash before a changed edit: a restart before saving it edits again', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await s.update(key(7), { draft: true }, hooks);
    const first = table.get(id(key(7)))!.statusSha256;
    expect(first).not.toBeNull();
    // The edit reached Slack; the process stopped before its hash was saved.
    await s.update(
      key(7),
      { draft: false },
      {
        ...hooks,
        show: async (row, text) => {
          expect(table.get(id(key(7)))).toMatchObject({
            statusSha256: null,
            statusTs: '1700000001.000007',
          });
          await hooks.show(row, text);
          throw new Error('stopped');
        },
      },
    );
    expect(table.get(id(key(7)))).toMatchObject({
      statusSha256: null,
      statusTs: '1700000001.000007',
    });
    // Back to the first text: the message shows the second one, so it is edited.
    await s.update(key(7), { draft: true }, hooks);
    expect(posts.map((p) => p.text)).toEqual([
      expect.stringContaining(': draft.'),
      expect.stringContaining(': ready for review.'),
      expect.stringContaining(': draft.'),
    ]);
    expect(table.get(id(key(7)))!.statusSha256).toBe(first);
  });

  it('posts the message once, edits it in place and skips an identical edit', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    expect(
      await s.update(key(7), { status: 'open', draft: true, pipelineStatus: 'running' }, hooks),
    ).toBe(true);
    expect(
      await s.update(key(7), { status: 'open', draft: true, pipelineStatus: 'running' }, hooks),
    ).toBe(true);
    expect(await s.update(key(7), { pipelineStatus: 'success' }, hooks)).toBe(true);
    expect(posts).toEqual([
      { iid: 7, text: expect.stringContaining('draft, pipeline running') },
      { iid: 7, text: expect.stringContaining('draft, pipeline passed'), ts: '1700000001.000007' },
    ]);
    expect(table.get(id(key(7)))?.statusTs).toBe('1700000001.000007');
  });

  it('keeps editing the saved message after a restart', async () => {
    await status().opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await status().update(key(7), { draft: true }, hooks);
    await status().update(key(7), { draft: false }, hooks);
    expect(posts.map((p) => p.ts)).toEqual([undefined, '1700000001.000007']);
  });

  it('tries an unconfirmed message again with the next change of text', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await s.update(
      key(7),
      { draft: true },
      { ...hooks, show: async () => Promise.reject(new Error('503')) },
    );
    expect(warnings).toEqual([expect.stringContaining('mr status message unconfirmed mr=42!7')]);
    await s.update(key(7), { draft: true }, hooks);
    expect(posts).toHaveLength(1);
  });

  it('shows nothing for a merge request without a record (opened before the switch)', async () => {
    expect(await status().update(key(7), { draft: true }, hooks)).toBe(false);
    expect(posts).toEqual([]);
  });

  it.each(['merged', 'closed'] as const)(
    'ends the record at %s and posts that once',
    async (state) => {
      const s = status();
      await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
      await s.update(key(7), { status: state }, hooks);
      await s.update(key(7), { status: state }, hooks);
      expect(notices).toEqual([
        {
          key: `mr-status:${HOST}:42:7:${state}`,
          text: `Task merge request !7 (${url(7)}) was ${state}.`,
        },
      ]);
      expect(table.get(id(key(7)))?.status).toBe(state);
      expect(posts.at(-1)?.text).toContain(`): ${state}.`);
    },
  );

  it.each(['merged', 'closed'] as const)(
    'keeps the record open at %s until the message shows it, without another notice key',
    async (state) => {
      const s = status();
      await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
      await s.update(key(7), { draft: true }, hooks);
      const failing = { ...hooks, show: async () => Promise.reject(new Error('timeout')) };
      await s.update(key(7), { status: state, userNotesCount: 2 }, failing);
      // The edit failed: the record stays open with what the read showed.
      expect(table.get(id(key(7)))).toMatchObject({ status: 'open', userNotesCount: 2 });
      expect(warnings).toEqual([expect.stringContaining('mr status message unconfirmed')]);
      // The next read edits the message, then ends the record. The notice's
      // key is the same: the hook sends it once per key.
      await s.update(key(7), { status: state }, hooks);
      expect(posts.at(-1)?.text).toBe(`Task merge request !7 (${url(7)}): ${state}, 2 comments.`);
      expect(table.get(id(key(7)))?.status).toBe(state);
      expect(new Set(notices.map((n) => n.key))).toEqual(
        new Set([`mr-status:${HOST}:42:7:${state}`]),
      );
    },
  );

  it('reads a closed merge request again once reopen_merge_request confirmed it open, and shows its merge', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await s.update(key(7), { status: 'closed' }, hooks);
    expect(table.get(id(key(7)))?.status).toBe('closed');
    // Reopened on GitLab without another publication, then merged.
    await s.reopen(hooks.db, key(7));
    expect(table.get(id(key(7)))?.status).toBe('open');
    mrs.set(7, { state: 'merged' });
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toEqual([7]);
    expect(notices.map((n) => n.key)).toEqual([
      `mr-status:${HOST}:42:7:closed`,
      `mr-status:${HOST}:42:7:merged`,
    ]);
    expect(table.get(id(key(7)))?.status).toBe('merged');
    expect(posts.at(-1)?.text).toContain('): merged');
  });

  it('ends the record when the thread refuses the message', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await s.update(key(7), { status: 'closed' }, { ...hooks, show: async () => null });
    expect(table.get(id(key(7)))?.status).toBe('closed');
  });

  it('saves nothing when the one message of a merge could not be posted', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    await expect(
      s.update(
        key(7),
        { status: 'merged' },
        { ...hooks, notice: async () => Promise.reject(new Error('down')) },
      ),
    ).rejects.toThrow('down');
    expect(table.get(id(key(7)))?.status).toBe('open');
    expect(posts).toEqual([]);
  });
});

describe('the status pass', () => {
  it('reads each open merge request at most once per interval, a bounded number per pass', async () => {
    const s = status();
    const count = MR_STATUS_READS_PER_PASS + 2;
    for (let iid = 1; iid <= count; iid++) {
      await s.opened(hooks.db, WS, TASK_KEY, confirmed(iid), RUN, true);
      mrs.set(iid, { draft: false, user_notes_count: iid, head_pipeline: { status: 'success' } });
    }
    // Just recorded: not due yet.
    await s.pass(hooks);
    expect(reads).toEqual([]);
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toHaveLength(MR_STATUS_READS_PER_PASS);
    await s.pass(hooks);
    expect(reads).toHaveLength(count);
    // Everything read within the interval: the next pass reads nothing.
    await s.pass(hooks);
    expect(reads).toHaveLength(count);
    expect(posts).toHaveLength(count);
    expect(posts[0]?.text).toBe(
      `Task merge request !1 (${url(1)}): ready for review, pipeline passed, 1 comment.`,
    );
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toHaveLength(count + MR_STATUS_READS_PER_PASS);
    // Nothing changed: no edit.
    expect(posts).toHaveLength(count);
  });

  it('reads past merge requests a watch reads: only reads count toward the bound', async () => {
    const s = status();
    const count = MR_STATUS_READS_PER_PASS * 5;
    for (let iid = 1; iid <= count; iid++) {
      await s.opened(hooks.db, WS, TASK_KEY, confirmed(iid), RUN, true);
      // The oldest ones are watched.
      if (iid <= MR_STATUS_READS_PER_PASS * 4) watched.add(iid);
    }
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toEqual(
      Array.from(
        { length: MR_STATUS_READS_PER_PASS },
        (_, i) => MR_STATUS_READS_PER_PASS * 4 + 1 + i,
      ),
    );
    expect(dueQueries).toBeGreaterThan(1);
  });

  it('stops when the process is fenced or closes, also between merge requests', async () => {
    const s = status();
    for (const iid of [1, 2, 3]) await s.opened(hooks.db, WS, TASK_KEY, confirmed(iid), RUN, true);
    clock += MR_STATUS_READ_MS + 1;
    halted = true;
    await s.pass(hooks);
    expect(reads).toEqual([]);
    halted = false;
    await s.pass({
      ...hooks,
      show: async (row, text) => {
        halted = true;
        return hooks.show(row, text);
      },
    });
    expect(reads).toEqual([1]);
  });

  it('shows a merge again on a later pass when its edit failed', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    mrs.set(7, { state: 'merged' });
    clock += MR_STATUS_READ_MS + 1;
    await s.pass({ ...hooks, show: async () => Promise.reject(new Error('timeout')) });
    expect(table.get(id(key(7)))?.status).toBe('open');
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toEqual([7, 7]);
    expect(posts.at(-1)?.text).toBe(`Task merge request !7 (${url(7)}): merged.`);
    expect(table.get(id(key(7)))?.status).toBe('merged');
  });

  it('leaves a merge request a watch reads to the watch', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    watched.add(7);
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toEqual([]);
  });

  it('ends a merged merge request with its one message and reads it no more', async () => {
    const s = status();
    await s.opened(hooks.db, WS, TASK_KEY, confirmed(7), RUN, true);
    mrs.set(7, { state: 'merged', user_notes_count: 4 });
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(notices.map((n) => n.key)).toEqual([`mr-status:${HOST}:42:7:merged`]);
    expect(posts.at(-1)?.text).toBe(`Task merge request !7 (${url(7)}): merged, 4 comments.`);
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(reads).toEqual([7]);
  });

  it('marks a failed read and goes on with the others', async () => {
    const s = status();
    for (const iid of [1, 2]) await s.opened(hooks.db, WS, TASK_KEY, confirmed(iid), RUN, true);
    clock += MR_STATUS_READ_MS + 1;
    await s.pass({
      ...hooks,
      show: async (row, text) => {
        if (row.mrIid === 1) throw new Error('unused');
        return hooks.show(row, text);
      },
    });
    // GitLab answered another merge request for !1: kept, logged, !2 still read.
    expect(reads).toEqual([1, 2]);
    mrs.set(1, { iid: 99 });
    clock += MR_STATUS_READ_MS + 1;
    await s.pass(hooks);
    expect(warnings).toContainEqual(expect.stringContaining('mr status kept mr=42!1'));
    expect(table.get(id(key(1)))?.updatedAt.getTime()).toBe(clock);
  });
});
