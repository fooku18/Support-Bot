/**
 * The runs that go on from a teammate's Create MR run, each with the source
 * message that run had: they name its author too (`messageAuthor`), or Slack's
 * author check would refuse them. The plan's handoff and the deploy
 * continuation are covered in `create-change.test.ts`'s T3 counterpart (the
 * `sandbox` suite) and `deploy-continuation.test.ts`.
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import type { CiWatchHooks } from '../../src/application/bindings/ci-watch.js';
import type { GitlabMentionHooks } from '../../src/application/bindings/gitlab-mentions.js';
import type { MergeRequestStatusHooks } from '../../src/application/bindings/mr-status.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';
import type { CiWatch } from '../../src/domain/publication/ci-watch.js';
import type { MergeRequestRow } from '../../src/infrastructure/storage/merge-requests.js';
import { request, RUN, setupSandboxService } from './sandbox-service-fixture.js';

afterEach(() => vi.useRealTimers());

const messageAuthor = { messageTs: request.messageTs, userId: 'U1', pressedBy: 'U2' };
/** U2's run on U1's message; `own` is a run on the requester's own message. */
const pressed: NativeAgentInput = { ...request, userId: 'U2', changeOf: RUN, messageAuthor };
const own: NativeAgentInput = { ...request, userId: 'U2' };
const none = { rows: [], rowCount: 0 };

function setup(accepted: NativeAgentInput) {
  vi.useFakeTimers();
  const hooks: { ci?: CiWatchHooks; mentions?: GitlabMentionHooks; mr?: MergeRequestStatusHooks } =
    {};
  const shown: unknown[] = [];
  let due = true;
  const s = setupSandboxService(
    {
      publish: true,
      watch: {
        poller: {
          watched: () => true,
          reads: () => true,
          published: () => null,
          pass: async (given: CiWatchHooks) => void (hooks.ci = given),
        },
        maxAttempts: 3,
        recheck: vi.fn(),
        assigned: async () => true,
        holds: async () => true,
        mentions: { pass: async (given: GitlabMentionHooks) => void (hooks.mentions = given) },
        status: { pass: async (given: MergeRequestStatusHooks) => void (hooks.mr = given) },
      },
    } as unknown as Partial<CodingBinding>,
    {
      send: async () => ({ ts: '1794740099.000001' }),
      mergeRequestStatus: async (value) => {
        shown.push(value);
        return { ts: '1794740099.000009' };
      },
      query: (sql) => {
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r'))
          return { rows: [s.row], rowCount: 1 };
        if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id'))
          return none;
        if (sql.includes('FROM native_agents.followups f JOIN') && due) {
          due = false;
          const at = new Date();
          return {
            rows: [
              {
                id: '00000000-0000-4000-8000-0000000000f1',
                task_key: s.row.task_key,
                due_at: at,
                created_at: at,
                instruction: 'Check the pipeline.',
                cron: null,
                timezone: 'UTC',
                expires_at: at,
                occurrences: 0,
                accepted,
              },
            ],
            rowCount: 1,
          };
        }
        return sql.includes('native_agents.followups') ? none : null;
      },
      options: { followups: true, followupPassMs: 1_000 },
    },
  );
  s.row.accepted = accepted;
  // Each admission ends at the Slack check: what it was given is the subject.
  s.authority.mockRejectedValue(new Error('stop here'));
  s.sandbox.pass.mockImplementation((async (after?: (ready: unknown) => Promise<void>) => {
    await after?.({ kind: 'fake' });
  }) as never);
  return { ...s, hooks, shown };
}

const mr = {
  host: 'gitlab.example.com',
  projectId: 42,
  mrIid: 7,
  mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/7',
  openedRunId: RUN,
  statusTs: null,
};

it.each([
  ["a teammate's Create MR run", pressed, messageAuthor],
  ["a run on the requester's own message", own, undefined],
])(
  'names the author of the source message for every run that goes on from %s',
  async (_name, accepted, author) => {
    const s = setup(accepted);
    const checked = () => s.authority.mock.calls.splice(0).map(([identity]) => identity);
    const expected = (eventId: unknown) => {
      const [identity, ...rest] = checked();
      expect(rest).toEqual([]);
      expect(identity).toMatchObject({ eventId, userId: 'U2', messageTs: request.messageTs });
      expect((identity as NativeAgentInput).messageAuthor).toEqual(author);
    };

    // A scheduled follow-up.
    await vi.advanceTimersByTimeAsync(1_000);
    expected(expect.stringContaining('00000000-0000-4000-8000-0000000000f1'));

    // A CI fix, from the thread its watch recorded.
    await vi.advanceTimersByTimeAsync(60_000);
    const thread = {
      installationId: accepted.installationId,
      teamId: accepted.teamId,
      channelId: accepted.channelId,
      rootTs: accepted.rootTs,
      messageTs: accepted.messageTs,
      userId: accepted.userId,
      authorBotId: null,
      ...(author ? { messageAuthor: author } : {}),
    };
    const watch = {
      slug: 'group__app',
      fix: { retry: 0, pipelineId: 100, eventId: 'ci-fix:group__app:100' },
      thread,
    } as unknown as CiWatch;
    await expect(s.hooks.ci!.admitFix(s.workspaceId, watch, 'fix', () => true)).rejects.toThrow(
      'stop here',
    );
    expected('ci-fix:group__app:100');

    // A comment on the merge request, for the run that opened it.
    const mention = {
      host: mr.host,
      projectId: 42,
      mrIid: 7,
      noteId: 801,
      discussionId: 'd'.repeat(40),
      userId: 900,
      username: 'developer',
      assignmentId: 'ti_1',
      targetBranch: 'main',
    };
    const row = { ...mr, taskKey: s.row.task_key } as unknown as MergeRequestRow;
    await expect(s.hooks.mentions!.admit(row, mention, 'prompt')).rejects.toThrow('stop here');
    expected(expect.stringContaining('801'));

    // The merge request's status message, for the thread's current request.
    s.authority.mockResolvedValue(undefined);
    expect(await s.hooks.mr!.show(row, 'Task merge request !7: draft.')).toBe('1794740099.000009');
    expect(s.shown).toHaveLength(1);
    expect(s.shown[0]).toMatchObject({ requesterUserId: 'U2', messageTs: request.messageTs });
    expect((s.shown[0] as NativeAgentInput).messageAuthor).toEqual(author);
    await s.service.close();
  },
);
