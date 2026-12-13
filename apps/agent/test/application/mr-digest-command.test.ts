/**
 * `CODING_MR_DIGESTS=on` in the agent service: a thread reply `@<bot> watch
 * !<iid>` or `@<bot> stop watching [!<iid>]` by the requester of the thread's task
 * merge request is answered with a fixed reply and starts no run; with the
 * switch off it is an ordinary request. The digest pass follows the other
 * passes, and its messages are thread notices.
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';
import type { MergeRequestDigestHooks } from '../../src/application/bindings/mr-digests.js';
import { CoordinatorError } from '../../src/application/errors.js';
import { DIGEST_REPLIES } from '../../src/domain/publication/mr-digest.js';
import type { MergeRequestRow } from '../../src/infrastructure/storage/merge-requests.js';
import { request, RUN, setupSandboxService } from './sandbox-service-fixture.js';

afterEach(() => vi.useRealTimers());

const reply = {
  ...request,
  rootTs: request.rootTs,
  messageTs: '1794740099.000100',
  eventId: 'EvReply',
};
const rowOf = (mrIid: number, extra: object = {}) => ({
  host: 'gitlab.example.com',
  project_id: '42',
  mr_iid: mrIid,
  task_key: '',
  assignment_id: 'ti_1',
  canonical_path: 'group/app',
  mr_url: `https://gitlab.example.com/group/app/-/merge_requests/${mrIid}`,
  source_branch: 'task',
  target_branch: 'main',
  opened_run_id: RUN,
  status: 'open',
  draft: false,
  pipeline_status: null,
  user_notes_count: 0,
  watch_text: null,
  status_ts: null,
  status_sha256: null,
  updated_at: new Date(0),
  digest: null,
  ...extra,
});

function setup(
  rows: object[],
  switchOn = true,
  opener = request.userId,
  /** The thread is a fork's new thread whose fork failed for good. */
  forkFailed: () => boolean = () => false,
  /** The adapter's authority check (default: allowed). */
  authority?: () => Promise<void>,
) {
  const pollerPass = vi.fn(async (_hooks: CiWatchHooks) => {});
  const digests = {
    observe: vi.fn(async () => {}),
    watch: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    pass: vi.fn(async (_hooks: MergeRequestDigestHooks) => {}),
  };
  const assignment = vi.fn(async () => 'unready' as const);
  const watch: NonNullable<CodingBinding['watch']> = {
    poller: {
      pass: pollerPass,
      reads: () => false,
      watched: () => false,
      published: () => null,
    } as never,
    maxAttempts: 0,
    recheck() {},
    assigned: async () => true,
    status: { pass: async () => {} } as never,
    ...(switchOn ? { digests: digests as never, assignment } : {}),
  };
  const actions: string[] = [];
  const sent: string[] = [];
  const s = setupSandboxService(
    { publish: true, version: 'sandbox-publish-8', watch },
    {
      ...(authority ? { options: { authority } } : {}),
      send: async (value) => {
        sent.push(value.text);
        return { ts: '1794740199.000001' };
      },
      query: (sql, values) => {
        if (sql.startsWith('SELECT 1 FROM native_agents.forks WHERE task_key=$1 AND failed'))
          return forkFailed() ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
        if (sql.includes('FROM native_agents.merge_requests') && sql.includes('WHERE task_key=$1'))
          return {
            rows: rows.map((row) => ({ ...row, task_key: values[0] })),
            rowCount: rows.length,
          };
        if (sql.includes('FROM native_agents.merge_requests') && sql.includes('WHERE host=$1'))
          return {
            rows: rows.filter((row) => 'mr_iid' in row && row.mr_iid === values[2]),
            rowCount: 1,
          };
        if (sql.startsWith('SELECT 1 FROM native_agents.deliveries'))
          return { rows: [{}], rowCount: 1 };
        if (sql.startsWith('SELECT accepted FROM native_agents.requests'))
          return {
            rows: [{ accepted: { ...request, userId: values[0] === RUN ? opener : 'UOTHER' } }],
            rowCount: 1,
          };
        if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id'))
          return { rows: [], rowCount: 0 };
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
          return { rows: [s.row], rowCount: 1 };
        if (sql.startsWith('SELECT 1 FROM native_agents.actions a JOIN'))
          return { rows: [], rowCount: actions.includes(String(values[1])) ? 1 : 0 };
        if (sql.startsWith('INSERT INTO native_agents.actions')) {
          actions.push(String(values[1]));
          return { rows: [{ action: values[1] }], rowCount: 1 };
        }
        return null;
      },
    },
  );
  return { s, digests, assignment, pollerPass, sent, actions };
}

const admitted = (s: ReturnType<typeof setup>['s']) =>
  s.connect.mock.calls.length > 0 ||
  s.queries.some((sql) => sql.includes('INSERT INTO native_agents.requests'));

it('turns digests on for the requester’s open merge request of the thread, without a run', async () => {
  const { s, digests } = setup([rowOf(7), rowOf(8)]);
  const result = await s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' });
  expect(result).toEqual({ reply: DIGEST_REPLIES.watching(7) });
  expect(digests.watch).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
    expect.objectContaining({ mrIid: 7 }),
  ]);
  expect(admitted(s)).toBe(false);
  await s.service.close();
});

it('answers nothing in a failed fork’s new thread, also when the fork fails meanwhile', async () => {
  // Failed before the command: refused before anything is read or changed.
  const before = setup([rowOf(7)], true, request.userId, () => true);
  await expect(
    before.s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' }),
  ).rejects.toMatchObject({ code: 'fork_failed' });
  expect(before.digests.watch).not.toHaveBeenCalled();
  expect(admitted(before.s)).toBe(false);
  await before.s.service.close();
  // Failed while the command ran (its root's deletion still pending): no
  // public answer either.
  let checks = 0;
  const during = setup([rowOf(7)], true, request.userId, () => ++checks > 1);
  await expect(
    during.s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' }),
  ).rejects.toMatchObject({ code: 'fork_failed' });
  expect(checks).toBe(2);
  expect(during.sent).toEqual([]);
  expect(admitted(during.s)).toBe(false);
  await during.s.service.close();
  // A revocation refusing the author while the fork failed: silent too.
  let gated = 0;
  const revoked = setup(
    [rowOf(7)],
    true,
    request.userId,
    () => ++gated > 1,
    async () => {
      throw new CoordinatorError(409, 'origin_revoked');
    },
  );
  await expect(
    revoked.s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' }),
  ).rejects.toMatchObject({ code: 'fork_failed' });
  expect(revoked.digests.watch).not.toHaveBeenCalled();
  await revoked.s.service.close();
  // Without a failed fork the revocation is the refusal.
  const plain = setup(
    [rowOf(7)],
    true,
    request.userId,
    () => false,
    async () => {
      throw new CoordinatorError(409, 'origin_revoked');
    },
  );
  await expect(
    plain.s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' }),
  ).rejects.toMatchObject({ code: 'origin_revoked' });
  await plain.s.service.close();
});

it.each([
  [
    'another merge request',
    [rowOf(8)],
    'watch !7',
    request.userId,
    DIGEST_REPLIES.noMergeRequest(7),
  ],
  [
    'a merge request that ended',
    [rowOf(7, { status: 'merged' })],
    'watch !7',
    request.userId,
    DIGEST_REPLIES.noMergeRequest(7),
  ],
  ['a thread without one', [], 'watch !7', request.userId, DIGEST_REPLIES.noMergeRequest(7)],
  ['another requester', [rowOf(7)], 'watch !7', 'UOTHER', DIGEST_REPLIES.notRequester],
  ['nothing to stop', [rowOf(7)], 'stop watching', request.userId, DIGEST_REPLIES.noneOn],
  [
    'another requester’s stop',
    [rowOf(7, { digest: { v: 1 } })],
    'stop watching',
    'UOTHER',
    DIGEST_REPLIES.notRequester,
  ],
  [
    'a stop for another merge request',
    [rowOf(8, { digest: { v: 1 } })],
    'stop watching !7',
    request.userId,
    DIGEST_REPLIES.noMergeRequest(7),
  ],
  [
    'a stop for a merge request that ended',
    [rowOf(7, { status: 'merged', digest: { v: 1 } })],
    'stop watching !7',
    request.userId,
    DIGEST_REPLIES.noMergeRequest(7),
  ],
  [
    'another requester’s stop for one merge request',
    [rowOf(7, { digest: { v: 1 } })],
    'stop watching !7',
    'UOTHER',
    DIGEST_REPLIES.notRequester,
  ],
])('refuses with a fixed reply: %s', async (_case, rows, phrase, opener, text) => {
  const { s, digests } = setup(rows, true, opener);
  expect(await s.service.digestCommand({ ...reply, text: `<@UBOT> ${phrase}` })).toEqual({
    reply: text,
  });
  expect(digests.watch).not.toHaveBeenCalled();
  expect(digests.stop).not.toHaveBeenCalled();
  expect(admitted(s)).toBe(false);
  await s.service.close();
});

it('refuses a number two projects of the thread share, with both links, and changes nothing', async () => {
  const url = 'https://gitlab.example.com/group/api/-/merge_requests/7';
  const other = { project_id: '43', canonical_path: 'group/api', mr_url: url };
  const { s, digests } = setup([rowOf(7), rowOf(7, other)]);
  const result = await s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' });
  expect(result).toEqual({ reply: DIGEST_REPLIES.ambiguous(7, [rowOf(7).mr_url, url]) });
  expect(result!.reply).toContain(`${rowOf(7).mr_url}, ${url}`);
  expect(await s.service.digestCommand({ ...reply, text: '<@UBOT> stop watching !7' })).toEqual(
    result,
  );
  expect(digests.watch).not.toHaveBeenCalled();
  expect(digests.stop).not.toHaveBeenCalled();
  await s.service.close();
  // Another requester's merge request is not the one meant.
  const theirs = { ...other, opened_run_id: '00000000-0000-4000-8000-000000000002' };
  const one = setup([rowOf(7), rowOf(7, theirs)]);
  expect(await one.s.service.digestCommand({ ...reply, text: '<@UBOT> watch !7' })).toEqual({
    reply: DIGEST_REPLIES.watching(7),
  });
  await one.s.service.close();
});

it('names a digest command in the thread state, only with the switch on', async () => {
  const state = async (text: string, switchOn = true) => {
    const { s } = setup([], switchOn);
    const found = await s.service.thread({ ...reply, text });
    await s.service.close();
    return found;
  };
  expect(await state('<@UBOT> watch !7')).toMatchObject({ digestCommand: true });
  expect(await state('<@UBOT> watch !7 and use yarn')).not.toHaveProperty('digestCommand');
  expect(await state('<@UBOT> watch !7', false)).not.toHaveProperty('digestCommand');
});

it.each([true, false])('gives the pipeline watch’s read to the digests: switch %s', async (on) => {
  vi.useFakeTimers();
  const { s, digests, pollerPass } = setup([rowOf(7, { digest: { v: 1 } }), rowOf(8)], on);
  s.sandbox.pass.mockImplementation(async (after?: (ready: unknown) => Promise<void>) => {
    await after?.({ kind: 'fake' });
  });
  await vi.advanceTimersByTimeAsync(60_000);
  const { comments } = pollerPass.mock.calls[0]![0];
  if (!on) expect(comments).toBeUndefined();
  else {
    const read = { notes: 3, updatedAt: '2026-12-09T10:00:00Z' };
    const watch = { host: 'gitlab.example.com', projectId: 42 };
    await comments!({ ...watch, mrIid: 7 } as never, read);
    // No digests on, and no record.
    await comments!({ ...watch, mrIid: 8 } as never, read);
    await comments!({ ...watch, mrIid: 9 } as never, read);
    expect(digests.observe).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ mrIid: 7 }),
      read,
    );
  }
  await s.service.close();
});

it('leaves the digests of another requester in the same thread on', async () => {
  const other = { opened_run_id: '00000000-0000-4000-8000-000000000002', digest: { v: 1 } };
  const { s, digests } = setup([rowOf(7, { digest: { v: 1 } }), rowOf(8, other)]);
  expect(await s.service.digestCommand({ ...reply, text: '<@UBOT> stop watching' })).toEqual({
    reply: DIGEST_REPLIES.stopped,
  });
  expect(digests.stop).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
    expect.objectContaining({ mrIid: 7 }),
  ]);
  await s.service.close();
});

it('turns the digests of one named merge request off and leaves the others on', async () => {
  const on = { digest: { v: 1 } };
  const { s, digests } = setup([rowOf(7, on), rowOf(8, on), rowOf(9)]);
  const stop = (mrIid: number) =>
    s.service.digestCommand({ ...reply, text: `<@UBOT> stop watching !${mrIid}` });
  expect(await stop(7)).toEqual({ reply: DIGEST_REPLIES.stoppedOne(7) });
  expect(digests.stop).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
    expect.objectContaining({ mrIid: 7 }),
  ]);
  // Off already: the same answer, and the watched ones stay on.
  digests.stop.mockClear();
  expect(await stop(9)).toEqual({ reply: DIGEST_REPLIES.stoppedOne(9) });
  expect(digests.stop).not.toHaveBeenCalled();
  expect(admitted(s)).toBe(false);
  await s.service.close();
});

it('turns all of the requester’s digests of the thread off', async () => {
  const on = { digest: { v: 1 } };
  const { s, digests } = setup([rowOf(7, on), rowOf(8, on), rowOf(9)]);
  expect(await s.service.digestCommand({ ...reply, text: '<@UBOT> stop watching' })).toEqual({
    reply: DIGEST_REPLIES.stopped,
  });
  expect(digests.stop).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
    expect.objectContaining({ mrIid: 7 }),
    expect.objectContaining({ mrIid: 8 }),
  ]);
  await s.service.close();
});

it.each([
  ['with the switch off', false, { ...reply, text: '<@UBOT> watch !7' }],
  ['a new message, not a thread reply', true, { ...request, text: '<@UBOT> watch !7' }],
  ['a reply with files', true, { ...reply, text: '<@UBOT> watch !7', files: [{}] as never }],
])('leaves it an ordinary request: %s', async (_case, switchOn, input) => {
  const { s, digests } = setup([rowOf(7)], switchOn);
  expect(await s.service.digestCommand(input)).toBeNull();
  expect(digests.watch).not.toHaveBeenCalled();
  expect(s.queries.some((sql) => sql.includes('merge_requests'))).toBe(false);
  await s.service.close();
});

it('refuses a command whose author lost the channel, as a request', async () => {
  const { s, digests } = setup([rowOf(7)]);
  await expect(
    s.service.digestCommand({ ...reply, channelId: 'C2', text: '<@UBOT> watch !7' }),
  ).rejects.toMatchObject({ code: expect.any(String) });
  expect(digests.watch).not.toHaveBeenCalled();
  await s.service.close();
});

it('runs the digest pass each sweep; its messages are claimed thread notices', async () => {
  vi.useFakeTimers();
  const { s, digests, assignment, sent, actions } = setup([]);
  s.sandbox.pass.mockImplementation(async (after?: (ready: unknown) => Promise<void>) => {
    await after?.({ kind: 'fake' });
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(digests.pass).toHaveBeenCalledOnce();
  const hooks = digests.pass.mock.calls[0]![0];
  const mr = {
    taskKey: s.row.task_key,
    assignmentId: 'ti_1',
    host: 'gitlab.example.com',
  } as MergeRequestRow;
  await hooks.notice(mr, 'mr-digest:1', 'digest text');
  await hooks.notice(mr, 'mr-digest:1', 'digest text');
  expect(sent).toEqual(['digest text']);
  expect(actions[0]).toMatch(/^notice:mr-status:/);
  expect(await hooks.assignment(mr)).toBe('unready');
  expect(assignment).toHaveBeenCalledWith('T1', 'C1', 'ti_1', 'gitlab.example.com');
  await s.service.close();
});
