/**
 * `CODING_MR_DIGESTS=on`: the opt-in state, the discussion reads of the
 * status pass (only for rows with digests on, only on a change) and the
 * digest pass (one thread notice per digest, the ends with one note). The
 * table is an in-memory stand-in (its SQL runs against PostgreSQL in T3
 * `application`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MergeRequestKey,
  MergeRequestRow,
} from '../../src/infrastructure/storage/merge-requests.js';
import type { GitlabAssignmentState } from '../../src/application/bindings/mr-digests.js';
import type { MrDigestState } from '../../src/domain/publication/mr-digest.js';

const table = new Map<string, MergeRequestRow>();
let mentionNotes: Set<number>;
/** Runs once before the next compare-and-set (a concurrent write). */
let interleave: (() => void) | undefined;
const id = (mr: MergeRequestKey) => `${mr.host}|${mr.projectId}|${mr.mrIid}`;
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as unknown;

vi.mock('../../src/infrastructure/storage/merge-requests.js', () => ({
  readMergeRequest: async (_db: unknown, mr: MergeRequestKey) => {
    const found = table.get(id(mr));
    return found ? { ...found } : null;
  },
  dueMergeRequests: async (_db: unknown, before: Date, limit: number, offset = 0) =>
    [...table.values()]
      .filter((row) => row.status === 'open' && row.updatedAt < before)
      .slice(offset, offset + limit)
      .map((row) => ({ ...row })),
  saveInputs: async (_db: unknown, mr: MergeRequestKey, inputs: object) => {
    const found = table.get(id(mr))!;
    Object.assign(found, inputs, { updatedAt: new Date(clock) });
    return { ...found };
  },
  touchMergeRequest: async (_db: unknown, mr: MergeRequestKey) => {
    table.get(id(mr))!.updatedAt = new Date(clock);
  },
  saveShown: async () => undefined,
  clearShownHash: async () => undefined,
  recordMergeRequest: async () => undefined,
  reopenMergeRequest: async () => undefined,
  digestMergeRequests: async (_db: unknown, limit: number, after: MergeRequestKey | null) =>
    [...table.values()]
      .filter((row) => row.digest != null && (!after || row.mrIid > after.mrIid))
      .sort((a, b) => a.mrIid - b.mrIid)
      .slice(0, limit)
      .map((row) => ({ ...row })),
  saveDigest: async (_db: unknown, mr: MergeRequestKey, expected: unknown, next: unknown) => {
    interleave?.();
    interleave = undefined;
    const found = table.get(id(mr))!;
    if (JSON.stringify(found.digest ?? null) !== JSON.stringify(expected ?? null)) return false;
    found.digest = json(next);
    return true;
  },
}));
vi.mock('../../src/infrastructure/storage/gitlab-mentions.js', async (original) => ({
  ...(await original<typeof import('../../src/infrastructure/storage/gitlab-mentions.js')>()),
  mentionNoteIds: async () => mentionNotes,
}));

const { MergeRequestStatus, MR_STATUS_READ_MS } =
  await import('../../src/application/bindings/mr-status.js');
const { MergeRequestDigests } = await import('../../src/application/bindings/mr-digests.js');
const { GitlabAnswerTooLarge, normalizeGitlabOutput } =
  await import('../../src/integrations/gitlab/gitlab-rest-adapter.js');
type Gitlab = import('../../src/application/bindings/task-completion.js').AssignedGitlab;

const TASK_KEY = 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100';
const HOST = 'gitlab.example.com';
const MIN = 60 * 1000;
const START = Date.parse('2026-12-09T10:00:00Z');
let clock = START;
const at = (ms: number) => new Date(ms).toISOString();

let mr: Record<string, unknown>;
let discussions: unknown[];
let calls: string[];
let notices: Array<{ key: string; text: string }>;
let noticeFails: boolean;
let assignment: GitlabAssignmentState;
let cut: boolean;
/** The ID of a discussion whose answer passes the runtime's bound, also alone. */
let tooLarge: string | undefined;
let warnings: string[];

const row = (): MergeRequestRow => table.get(`${HOST}|42|7`)!;
const state = () => row().digest as MrDigestState | null;

beforeEach(() => {
  clock = START;
  table.clear();
  table.set(`${HOST}|42|7`, {
    host: HOST,
    projectId: 42,
    mrIid: 7,
    taskKey: TASK_KEY,
    assignmentId: 'ti_1',
    canonicalPath: 'group/app',
    mrUrl: `https://${HOST}/group/app/-/merge_requests/7`,
    sourceBranch: 'task',
    targetBranch: 'main',
    openedRunId: '00000000-0000-4000-8000-000000000001',
    status: 'open',
    draft: false,
    pipelineStatus: null,
    userNotesCount: null,
    watchText: null,
    statusTs: '1.1',
    statusSha256: null,
    updatedAt: new Date(0),
    digest: null,
  });
  mr = { state: 'opened', user_notes_count: 0, updated_at: at(START) };
  discussions = [];
  calls = [];
  notices = [];
  noticeFails = false;
  assignment = 'ready';
  cut = false;
  tooLarge = undefined;
  warnings = [];
  mentionNotes = new Set();
  interleave = undefined;
});

const gitlab: Gitlab = async (assignment, host, operation) => {
  expect(assignment).toEqual({ teamId: 'TTEAM', channelId: 'CCHAN', instanceId: 'ti_1' });
  expect(host).toBe(HOST);
  calls.push(operation.kind);
  const page =
    operation.kind === 'get_merge_request_discussions'
      ? discussions.slice(
          (operation.page - 1) * operation.per_page,
          operation.page * operation.per_page,
        )
      : [];
  if (page.some((entry) => (entry as { id: string }).id === tooLarge))
    throw new GitlabAnswerTooLarge();
  const data =
    operation.kind === 'get_merge_request'
      ? { iid: 7, project_id: 42, ...mr }
      : operation.kind === 'get_current_user'
        ? { id: 99, username: 'taskbot' }
        : page;
  // Through the real normalization: only the fields it keeps reach the digest.
  const result = normalizeGitlabOutput({
    operation: operation.kind,
    project: '42',
    status: 'completed',
    httpStatus: 200,
    output: JSON.stringify(data),
    headPipeline: true,
    trusted: true,
  });
  return cut && operation.kind === 'get_merge_request_discussions'
    ? { ...result, truncated: true }
    : result;
};
const log = {
  info() {},
  warn: (line: string) => void warnings.push(line),
  error() {},
} as never;

const digests = (mentions = false) =>
  new MergeRequestDigests({ gitlab, mentions, log, now: () => clock });
const notice = async (_row: MergeRequestRow, key: string, text: string) => {
  if (noticeFails) throw new Error('adapter unreachable');
  if (!notices.some((sent) => sent.key === key)) notices.push({ key, text });
};
const db = {} as never;
const statusPass = async (held?: InstanceType<typeof MergeRequestDigests>) => {
  clock += MR_STATUS_READ_MS + 1;
  await new MergeRequestStatus({
    storageDir: '/unused',
    gitlab,
    log,
    now: () => clock,
    ...(held ? { digests: held } : {}),
  }).pass({ db, show: async () => '1.1', notice, watched: () => false, halted: () => false });
};
const digestPass = (service: InstanceType<typeof MergeRequestDigests>) =>
  service.pass({ db, notice, halted: () => false, assignment: async () => assignment });

const note = (noteId: number, body: string, extra: object = {}) => ({
  id: noteId,
  body,
  system: false,
  author: { id: 5, username: 'alice' },
  created_at: at(clock),
  updated_at: at(clock),
  ...extra,
});
const comment = (...added: unknown[]) => {
  discussions = [
    ...discussions,
    ...added.map((entry, n) => ({ id: `d${discussions.length + n}`, notes: [entry] })),
  ];
  mr = {
    ...mr,
    user_notes_count: (mr.user_notes_count as number) + added.length,
    updated_at: at(clock),
  };
};

describe('the opt-in', () => {
  it('starts, renews and ends the state', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    expect(state()).toMatchObject({ v: 1, optedInAt: at(START), since: at(START), seen: null });
    clock += 60 * MIN;
    await service.watch(db, [row()]);
    // Renewed: the cursor stays, the 7 days count from now.
    expect(state()).toMatchObject({ optedInAt: at(START), since: at(clock) });
    await service.stop(db, [row()]);
    expect(state()).toBeNull();
    expect(notices).toEqual([]);
  });
});

describe('the discussion reads of the status pass', () => {
  it('reads nothing more without digests, with the switch off or for another row', async () => {
    await statusPass();
    comment(note(1, 'text'));
    await statusPass(digests());
    expect(calls).toEqual(['get_merge_request', 'get_merge_request']);
    // With the switch off a stored state is left alone.
    await digests().watch(db, [row()]);
    calls = [];
    await statusPass();
    expect(calls).toEqual(['get_merge_request']);
  });

  it('reads the discussions once per change of the count or the time', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    await statusPass(service);
    expect(calls).toEqual([
      'get_merge_request',
      'get_current_user',
      'get_merge_request_discussions',
    ]);
    calls = [];
    await statusPass(service);
    expect(calls).toEqual(['get_merge_request']);
    comment(note(1, 'text'));
    calls = [];
    await statusPass(service);
    // The token's user is read once per process.
    expect(calls).toEqual(['get_merge_request', 'get_merge_request_discussions']);
    expect(state()!.pending).toMatchObject([{ noteId: 1, kind: 'new' }]);
    // An edit changes the merge request's time, not its count.
    discussions = [{ id: 'd0', notes: [note(1, 'text', { updated_at: at(clock + 1) })] }];
    mr = { ...mr, updated_at: at(clock + 1) };
    calls = [];
    await statusPass(service);
    expect(calls).toContain('get_merge_request_discussions');
    expect(state()!.pending).toHaveLength(1);
    // The edited text of a comment a digest already showed.
    row().digest = { ...state()!, pending: [] };
    const edited = at(clock + 2);
    discussions = [{ id: 'd0', notes: [note(1, 'changed', { updated_at: edited })] }];
    mr = { ...mr, updated_at: edited };
    await statusPass(service);
    expect(state()!.pending).toMatchObject([{ kind: 'edited', body: 'changed', at: edited }]);
  });

  it('leaves out the notes mentions handle, only while mentions are on', async () => {
    const service = digests(true);
    await service.watch(db, [row()]);
    clock += MIN;
    mentionNotes = new Set([3]);
    comment(
      note(1, '@taskbot please rename it'),
      note(2, 'plain'),
      note(3, 'edited after it was answered'),
      note(4, 'own', { author: { id: 99, username: 'taskbot' } }),
    );
    await statusPass(service);
    expect(state()!.pending.map((held) => held.noteId)).toEqual([2]);

    await digests().stop(db, [row()]);
    const plain = digests(false);
    await plain.watch(db, [{ ...row(), digest: null }]);
    discussions = discussions.map((entry) => ({
      ...(entry as object),
      notes: (entry as { notes: object[] }).notes.map((n) => ({ ...n, created_at: at(clock + 1) })),
    }));
    await statusPass(plain);
    expect(state()!.pending.map((held) => held.noteId)).toEqual([1, 2, 3]);
  });

  it('keeps the cursor when the discussions are cut off', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    clock += MIN;
    comment(note(1, 'text'));
    cut = true;
    await statusPass(service);
    expect(state()!.seen).toBeNull();
    expect(warnings).toEqual([expect.stringContaining('mr digest unread mr=42!7')]);
  });

  it('leaves out a discussion too large to read and goes on with the others', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    clock += MIN;
    comment(note(1, 'first'), note(2, 'grows'), ...[3, 4, 5, 6, 7].map((n) => note(n, 'more')));
    await statusPass(service);
    const all = [1, 2, 3, 4, 5, 6, 7];
    expect(state()!.pending.map((held) => held.noteId)).toEqual(all);
    tooLarge = 'd1';
    // Past the first page too.
    const later = Array.from({ length: 15 }, (_, n) => n + 8);
    comment(...later.map((n) => note(n, 'later')));
    await statusPass(service);
    // The waiting comment of the discussion left out stays.
    expect(state()!.pending.map((held) => held.noteId)).toEqual([...all, ...later]);
    expect(warnings).toEqual([
      expect.stringContaining('mr digest discussions too large mr=42!7 skipped=1'),
    ]);
    // The read counts: nothing is read again until the comments change.
    calls = [];
    await statusPass(service);
    expect(calls).toEqual(['get_merge_request']);
    clock += 5 * MIN;
    await digestPass(service);
    expect(notices).toHaveLength(1);
  });

  it('never queues or sends an internal note', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    clock += MIN;
    comment(
      note(1, 'hidden text', { internal: true, confidential: true }),
      note(2, 'public text', { internal: false, confidential: false }),
    );
    await statusPass(service);
    expect(state()!.pending.map((held) => held.noteId)).toEqual([2]);
    clock += 5 * MIN;
    await digestPass(service);
    expect(notices).toEqual([
      expect.objectContaining({ text: expect.stringContaining('public text') }),
    ]);
    expect(notices[0]!.text).not.toContain('hidden');
  });

  it('drops a waiting comment that became a mention or was deleted', async () => {
    const service = digests(true);
    await service.watch(db, [row()]);
    clock += MIN;
    comment(note(1, 'plain'), note(2, 'deleted later'), note(3, 'stays'));
    await statusPass(service);
    expect(state()!.pending).toHaveLength(3);
    discussions = [
      { id: 'd0', notes: [note(1, '@taskbot rename it')] },
      { id: 'd2', notes: [note(3, 'stays')] },
    ];
    mr = { ...mr, user_notes_count: 2, updated_at: at(clock) };
    await statusPass(service);
    expect(state()!.pending).toMatchObject([{ noteId: 3, body: 'stays' }]);
    expect(state()!.pending).toHaveLength(1);
  });

  it('keeps a concurrent renewal', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    clock += MIN;
    comment(note(1, 'text'));
    interleave = () => {
      row().digest = { ...state()!, since: '2026-12-09T11:11:11.000Z' };
    };
    await statusPass(service);
    expect(state()).toMatchObject({ since: '2026-12-09T11:11:11.000Z', pending: [{ noteId: 1 }] });
  });
});

describe('the digest pass', () => {
  const pending = async (service: InstanceType<typeof MergeRequestDigests>) => {
    await service.watch(db, [row()]);
    clock += MIN;
    comment(note(1, 'please <b>look</b>'));
    await statusPass(service);
    expect(state()!.pending).toHaveLength(1);
  };

  it('sends one notice per digest, after it was quiet for 3 minutes', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    await statusPass(service);
    comment(note(1, 'first'), note(2, 'second'));
    await statusPass(service);
    // The status pass read both just now; the second came a moment ago.
    row().digest = {
      ...state()!,
      pending: state()!.pending.map((held, n) => ({ ...held, at: at(clock - n * MIN) })),
    };
    await digestPass(service);
    expect(notices).toEqual([]);
    clock += 3 * MIN;
    await digestPass(service);
    await digestPass(service);
    expect(notices).toEqual([
      {
        key: `mr-digest:${HOST}:42:7:${at(START)}:0`,
        text: expect.stringMatching(
          /^New comments on task merge request !7 [\s\S]*first[\s\S]*second/,
        ),
      },
    ]);
    expect(state()).toMatchObject({ pending: [], sequence: 1, sentToday: 1, since: at(clock) });
    // Nothing read from GitLab by the digest pass.
    expect(calls.filter((call) => call === 'get_merge_request')).toHaveLength(2);
  });

  it('sends it again when it surely did not reach the adapter', async () => {
    const service = digests();
    await pending(service);
    clock += 5 * MIN;
    noticeFails = true;
    await digestPass(service);
    expect(state()!.pending).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining('mr digest kept mr=42!7')]);
    noticeFails = false;
    await digestPass(service);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain('&lt;b&gt;');
    expect(state()!.pending).toEqual([]);
  });

  it('survives a restart with pending comments', async () => {
    await pending(digests());
    row().digest = json(row().digest);
    clock += 5 * MIN;
    await digestPass(digests());
    expect(notices).toHaveLength(1);
  });

  it.each([
    ['merged', () => void (row().status = 'merged'), 'it was merged'],
    ['closed', () => void (row().status = 'closed'), 'it was closed'],
    ['expired', () => void (clock += 7 * 24 * 60 * MIN), 'no digest for 7 days'],
    [
      'unassigned',
      () => void (assignment = 'lost'),
      'this channel no longer has its GitLab assignment',
    ],
  ])('ends with one fixed note: %s', async (_reason, change, why) => {
    const service = digests();
    await pending(service);
    change();
    await digestPass(service);
    await digestPass(service);
    expect(notices).toEqual([
      {
        key: `mr-digest:${HOST}:42:7:${at(START)}:${at(START)}:end`,
        text: `Comment digests of task merge request !7 (${row().mrUrl}) stopped: ${why}.`,
      },
    ]);
    expect(state()).toBeNull();
  });

  it('keeps a watch renewed while its expiry note goes, and notes its later end', async () => {
    const service = digests();
    await pending(service);
    clock += 7 * 24 * 60 * MIN;
    const renewed = at(clock);
    interleave = () => {
      row().digest = { ...state()!, since: renewed };
    };
    await digestPass(service);
    expect(notices.map(({ text }) => text)).toEqual([expect.stringContaining('no digest for 7')]);
    expect(state()).toMatchObject({ since: renewed, pending: [{ noteId: 1 }] });
    row().status = 'merged';
    await digestPass(service);
    expect(notices).toHaveLength(2);
    expect(notices[1]!.text).toContain('it was merged');
    expect(state()).toBeNull();
  });

  it('waits with its comments while the assigned instance is not ready', async () => {
    const service = digests();
    await pending(service);
    clock += 5 * MIN;
    assignment = 'unready';
    const before = json(state());
    await digestPass(service);
    expect(notices).toEqual([]);
    expect(state()).toEqual(before);
    assignment = 'ready';
    await digestPass(service);
    expect(notices).toEqual([expect.objectContaining({ text: expect.stringMatching(/^New /) })]);
  });

  it('gives every row its turn past the bound of one pass', async () => {
    const service = digests();
    await pending(service);
    const first = row();
    // 51 rows with a due digest: one more than a pass takes.
    for (let mrIid = 8; mrIid < 58; mrIid++)
      table.set(`${HOST}|42|${mrIid}`, { ...first, mrIid, digest: json(first.digest) });
    clock += 5 * MIN;
    const sent = () => new Set(notices.map(({ key }) => Number(key.split(':')[3])));
    await digestPass(service);
    expect(sent().size).toBe(50);
    await digestPass(service);
    expect(sent().size).toBe(51);
    // Then from the first row again.
    first.status = 'merged';
    await digestPass(service);
    expect(notices.at(-1)!.key).toMatch(/:42:7:.*:end$/);
  });

  it('keeps digests while the assignment can not be checked', async () => {
    const service = digests();
    await service.watch(db, [row()]);
    await service.pass({
      db,
      notice,
      halted: () => false,
      assignment: async () => {
        throw new Error('configuration unavailable');
      },
    });
    expect(state()).not.toBeNull();
    expect(notices).toEqual([]);
  });

  it('turns off a state this image can not read', async () => {
    row().digest = { v: 9 };
    await digestPass(digests());
    expect(row().digest).toBeNull();
    expect(notices).toEqual([]);
  });

  it('stops while the process is halted', async () => {
    const service = digests();
    await pending(service);
    clock += 5 * MIN;
    await service.pass({ db, notice, halted: () => true, assignment: async () => 'ready' });
    expect(notices).toEqual([]);
  });
});
