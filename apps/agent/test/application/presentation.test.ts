import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest } from '../../src/application/agent-support.js';
import { PublicationPhases } from '../../src/domain/publication/publication-phases.js';
import { workspacePaths } from '../../src/domain/sandbox/workspace-paths.js';
import { SLACK_MARKDOWN_CHARS } from '../../src/domain/delivery/long-answer.js';
import { CANCEL_NOTICE, RETRY_HINT } from '../../src/domain/delivery/replies.js';
import { renderUnchangedPlan, type PlanContract } from '../../src/domain/sandbox/plan-contract.js';
import { PLAN_MAX_CHARS, PLAN_REPLY_MAX_CHARS } from '../../src/mastra/tools/sandbox.js';
import { describe, expect, it, vi } from 'vitest';
import {
  AnswerNotSent,
  createNativeAgentDelivery,
  withdrawQuestion,
} from '../../src/application/agent-delivery.js';
import type { NativeAgentOptions, NativeAgentSender } from '../../src/application/agent-options.js';
import { CoordinatorError } from '../../src/application/errors.js';

const runId = '00000000-0000-4000-8000-000000000301';
const owner = '00000000-0000-4000-8000-000000000302';

/** Presentation of a run without a retained answer; inspection is scripted. */
function fixture(
  inspection: {
    active: boolean;
    storageDir?: string;
    publications?: { project: string; run_id: string; outcome: string; evidence: unknown }[];
    suspended?: { question: string; toolCallId: string; options?: string[]; tool?: string };
    actions?: { action: string }[];
    /** A mention run's comment (`CODING_MR_MENTIONS=on`). */
    mention?: Record<string, unknown>;
    /** The run came from a teammate's Create MR press. */
    messageAuthor?: { messageTs: string; userId: string; pressedBy: string };
    /** The run was stopped before its presentation (a `cancel` action). */
    cancelled?: boolean;
    /**
     * A mention run's GitLab reply was refused before its POST: its claim
     * given back with an unsent attempt, and not taken since.
     */
    unsent?: boolean;
    /** The outcome of the run's answer, if it has one. */
    delivered?: 'retained' | 'uncertain' | 'delivered' | 'withheld';
    /** What the inspection throws instead of answering. */
    refused?: Error;
  },
  answerPolicyCurrent: () => Promise<boolean> = async () => true,
  answerable?: () => Promise<boolean>,
  admitFailureNotice?: Parameters<typeof createNativeAgentDelivery>[3]['admitFailureNotice'],
  authorize: () => Promise<unknown> = async () => ({}),
) {
  const actions: unknown[][] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
      return inspection.cancelled ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql === 'SELECT action FROM native_agents.actions WHERE run_id=$1')
      return { rows: inspection.actions ?? [], rowCount: inspection.actions?.length ?? 0 };
    if (sql.startsWith('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1'))
      return { rows: [], rowCount: 0 };
    if (sql.includes("k.action='ack:' || n.action")) {
      const taken = (inspection.actions ?? []).map((a) => a.action);
      const open = taken.filter((a) => /^notice:/.test(a) && !taken.includes(`ack:${a}`));
      // The answer counts only when the query reads its outcome.
      if (
        sql.includes("native_agents.deliveries WHERE run_id=$1 AND outcome <> 'retained'") &&
        inspection.delivered &&
        inspection.delivered !== 'retained'
      )
        open.push('delivery');
      return { rows: open, rowCount: open.length };
    }
    if (/NOT EXISTS[\s\S]*gitlab-reply:%' OR action=\$2/.test(sql))
      return inspection.unsent ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.startsWith('INSERT INTO native_agents.actions')) {
      // One action per run, as the table's key keeps it.
      if ((inspection.actions ?? []).some((a) => a.action === params[1]))
        return { rows: [], rowCount: 0 };
      actions.push(params);
      return { rows: [{ action: params[1] }], rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const row = {
    run_id: runId,
    task_key: 'task-301',
    owner,
    accepted: {
      channelId: 'CCHAN',
      rootTs: '1794866400.000301',
      userId: 'UOWNER',
      ...(inspection.mention ? { mention: inspection.mention } : {}),
      ...(inspection.messageAuthor ? { messageAuthor: inspection.messageAuthor } : {}),
    },
  };
  const service = createNativeAgentDelivery(
    {
      pool: { query },
      log,
      coding: { storageDir: inspection.storageDir },
    } as unknown as NativeAgentOptions,
    {
      row: async () => row,
      admit: async () => {},
      runModel: async () => ({ key: 'fixture' }),
      publicationReceipts: async () => inspection.publications ?? [],
    } as never,
    {
      authorize,
      recipient: async () => ({ modelPolicy: { models: [] } }),
      answerPolicyCurrent,
    } as never,
    {
      track: (work) => work,
      result: async () => {
        throw new CoordinatorError(409, 'input_provenance_changed_start_fresh_thread');
      },
      inspect: async () => {
        if (inspection.refused) throw inspection.refused;
        return { delivery: null, actions: [], ...inspection } as never;
      },
      ...(answerable ? { answerable } : {}),
      ...(admitFailureNotice ? { admitFailureNotice } : {}),
    },
  );
  return { service, actions, log };
}

describe('native presentation', () => {
  it('keeps the newest uncertain push and the operator guidance in a bounded recovery notice', async () => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'interrupted-notice-'));
    const root = workspacePaths(store, digest('task-301')).root;
    try {
      for (let index = 0; index < 70; index++)
        new PublicationPhases(
          root,
          runId,
          String(index),
          'group/' + 'a'.repeat(160) + index,
          'branch',
        );
      const latest = new PublicationPhases(root, runId, 'zz-latest', 'group/current', 'branch');
      latest.sent({ kind: 'push', commit: 'b'.repeat(40) });
      const f = fixture({
        active: false,
        storageDir: store,
        publications: [
          {
            run_id: runId,
            project: 'group/current',
            outcome: 'uncertain',
            evidence: { publicationId: 'zz-latest' },
          },
        ],
      });
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
      await f.service.present(runId, 'UOWNER', owner, send);
      const text = send.mock.calls[0]![0].text;
      expect(text.length).toBeLessThanOrEqual(SLACK_MARKDOWN_CHARS);
      expect(text).toContain('Only the most recent');
      expect(text).toContain('Something went wrong');
      expect(text).toContain('An admin has to clear this');
      expect(text).toMatch(/group\/current — The push .* is unconfirmed/);
    } finally {
      fs.rmSync(store, { recursive: true, force: true });
    }
  });

  it('offers Try again on a failure notice when the stop is recorded with it', async () => {
    const admit = vi.fn(
      async (_r: unknown, _actor: string, notice: (retry: boolean) => string) => ({
        admitted: true,
        text: notice(true),
        retry: true,
      }),
    );
    const f = fixture({ active: false }, undefined, undefined, admit);
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(admit).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      text: 'Something went wrong and I couldn’t finish this. Press Try again or reply `continue` to run it again, or reply `cancel` to drop it.',
      resumeStopRunId: runId,
    });
    expect(f.actions).toEqual([]);
  });

  it.each([
    ['refused', new AnswerNotSent('slack refused', true), 'unsent'],
    [
      'unconnected',
      Object.assign(new Error('connect ECONNREFUSED'), { notSent: true }),
      'uncertain',
    ],
    ['possibly posted', new Error('socket hang up'), 'uncertain'],
  ])(
    'closes the stop only of a failure notice surely not sent (%s)',
    async (kind, thrown, outcome) => {
      const admit = vi.fn(
        async (_r: unknown, _actor: string, notice: (retry: boolean) => string) => ({
          admitted: true,
          text: notice(true),
          retry: true,
        }),
      );
      const f = fixture({ active: false }, undefined, undefined, admit);
      const send = vi.fn<NativeAgentSender>(async () => {
        throw thrown;
      });
      expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({ outcome });
      expect(f.actions.map((a) => a[1])).toEqual(
        kind === 'possibly posted' ? [] : ['outstanding-consumed'],
      );
    },
  );

  it('keeps the stop of a posted failure notice when the check after the post fails', async () => {
    const admit = vi.fn(
      async (_r: unknown, _actor: string, notice: (retry: boolean) => string) => ({
        admitted: true,
        text: notice(true),
        retry: true,
      }),
    );
    let posted = false;
    const authorize = async () => {
      if (posted) throw Object.assign(new Error('connect ECONNREFUSED'), { notSent: true });
      return {};
    };
    const f = fixture({ active: false }, undefined, undefined, admit, authorize);
    const send = vi.fn<NativeAgentSender>(async () => {
      posted = true;
      return { ts: '1794866400.000400' };
    });
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'uncertain',
    });
    expect(f.actions).toEqual([]);
  });

  it('posts a failure notice without Try again when no stop is recorded, and nothing twice', async () => {
    const notices: string[] = [];
    const admit = vi.fn(async (_r: unknown, _actor: string, notice: (retry: boolean) => string) => {
      notices.push(notice(false));
      return { admitted: notices.length === 1, text: notice(false), retry: false };
    });
    const f = fixture({ active: false }, undefined, undefined, admit);
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    await f.service.present(runId, 'UOWNER', owner, send);
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      duplicate: true,
      notice: 'notice:failure',
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].text).toBe('Something went wrong and I couldn’t finish this.');
    expect(send.mock.calls[0]![0]).not.toHaveProperty('resumeStopRunId');
  });

  it("never records a stop for a mention run's failure notice", async () => {
    const admit = vi.fn();
    const f = fixture(
      {
        active: false,
        mention: { host: 'gitlab.example.com', projectId: 42, mrIid: 3, noteId: 99 },
      },
      undefined,
      undefined,
      admit,
    );
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: 'gitlab-note:1234' }));
    await f.service.present(runId, 'UOWNER', owner, send);
    expect(admit).not.toHaveBeenCalled();
    expect(send.mock.calls[0]![0]).not.toHaveProperty('resumeStopRunId');
  });

  it("gives a mention run's failure notice its confirmed commit link and no Slack guidance", async () => {
    const mrUrl = 'https://gitlab.example.com/group/app/-/merge_requests/3';
    const commit = 'c'.repeat(40);
    const f = fixture({
      active: false,
      mention: { host: 'gitlab.example.com', projectId: 42, mrIid: 3, noteId: 99 },
      publications: [
        {
          run_id: runId,
          project: 'group/app',
          outcome: 'confirmed',
          evidence: { publicationId: 'p1', mrIid: 3, mrUrl, commit },
        },
        // Another run's publication is not this reply's.
        {
          run_id: owner,
          project: 'group/app',
          outcome: 'confirmed',
          evidence: { publicationId: 'p0', mrIid: 3, mrUrl, commit: 'd'.repeat(40) },
        },
      ],
    });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: 'gitlab-note:1234' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    const text = send.mock.calls[0]![0].text;
    expect(text).toBe(
      'This run stopped before it could answer, and it does not restart. Check the merge request, then ask again in a new comment if the change is still needed.' +
        `\n\nPushed https://gitlab.example.com/group/app/-/commit/${commit}.`,
    );
    expect(text).not.toContain('d'.repeat(40));
    // An unconfirmed push is named as such.
    const uncertain = fixture({
      active: false,
      mention: { host: 'gitlab.example.com', projectId: 42, mrIid: 3, noteId: 99 },
      publications: [{ run_id: runId, project: 'group/app', outcome: 'uncertain', evidence: null }],
    });
    await uncertain.service.present(runId, 'UOWNER', owner, send);
    expect(send.mock.calls[1]![0].text).toContain(
      'Whether this change was pushed is unconfirmed: check the merge request before you ask again.',
    );
  });

  it("replies once on GitLab with the commit link when a mention run's requester stopped it from Slack", async () => {
    const mrUrl = 'https://gitlab.example.com/group/app/-/merge_requests/3';
    const commit = 'c'.repeat(40);
    const mention = { host: 'gitlab.example.com', projectId: 42, mrIid: 3, noteId: 99 };
    const f = fixture({
      active: false,
      cancelled: true,
      mention,
      // The Slack stop claimed (and acknowledged) the Slack cancel notice.
      actions: [{ action: 'cancel' }, { action: 'notice:cancel' }, { action: 'ack:notice:cancel' }],
      publications: [
        {
          run_id: runId,
          project: 'group/app',
          outcome: 'confirmed',
          evidence: { publicationId: 'p1', mrIid: 3, mrUrl, commit },
        },
        // Another run's publication is not this reply's.
        {
          run_id: owner,
          project: 'group/app',
          outcome: 'confirmed',
          evidence: { publicationId: 'p0', mrIid: 3, mrUrl, commit: 'd'.repeat(40) },
        },
      ],
    });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: 'gitlab-note:1234' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      notice: 'notice:mention-cancel',
      outcome: 'delivered',
    });
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0]![0].text;
    expect(text).toBe(
      'This run was stopped before it answered, and it does not restart. Check the merge request, then ask again in a new comment if the change is still needed.' +
        `\n\nPushed https://gitlab.example.com/group/app/-/commit/${commit}.`,
    );
    expect(text).not.toContain('d'.repeat(40));
    // A second presentation finds the reply claimed and sends nothing.
    const again = fixture({
      active: false,
      cancelled: true,
      mention,
      actions: [{ action: 'cancel' }, { action: 'notice:mention-cancel' }],
    });
    expect(await again.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      duplicate: true,
    });
    expect(send).toHaveBeenCalledTimes(1);
    // A Slack run stopped the same way keeps the Slack stop's claim.
    const slack = fixture({
      active: false,
      cancelled: true,
      actions: [{ action: 'cancel' }, { action: 'notice:cancel' }],
    });
    expect(await slack.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      duplicate: true,
      notice: 'notice:cancel',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends a mention run's cancellation or interruption notice again after the runtime refused it before its POST", async () => {
    const mention = { host: 'gitlab.example.com', projectId: 42, mrIid: 3, noteId: 99 };
    const commit = 'c'.repeat(40);
    const publications = [
      {
        run_id: runId,
        project: 'group/app',
        outcome: 'confirmed',
        evidence: {
          publicationId: 'p1',
          mrIid: 3,
          mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/3',
          commit,
        },
      },
    ];
    for (const [notice, cancelled] of [
      ['notice:mention-cancel', true],
      ['notice:failure', false],
    ] as const) {
      // A GitLab 503 in the runtime's merge request check: nothing was sent,
      // and the sender gave the reply claim back.
      const refused = vi.fn<NativeAgentSender>(async () => {
        throw new AnswerNotSent('merge request reply not sent (attempt 1 of 10)', false);
      });
      const first = fixture({ active: false, cancelled, mention, publications });
      expect(await first.service.present(runId, 'UOWNER', owner, refused)).toMatchObject({
        notice,
        outcome: 'unsent',
        final: false,
      });
      // The next pass sends the recorded notice again, with its commit link.
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: 'gitlab-note:1234' }));
      const again = fixture({
        active: false,
        cancelled,
        mention,
        publications,
        actions: [{ action: notice }],
        unsent: true,
      });
      expect(await again.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
        notice,
        outcome: 'delivered',
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0].text).toBe(refused.mock.calls[0]![0].text);
      expect(send.mock.calls[0]![0].text).toContain(`/-/commit/${commit}.`);
      // A claim taken since (or an acknowledged notice): never sent again.
      const taken = fixture({
        active: false,
        cancelled,
        mention,
        publications,
        actions: [{ action: notice }],
      });
      expect(await taken.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
        duplicate: true,
      });
      expect(send).toHaveBeenCalledTimes(1);
      // The last attempt ends in the presentation's fallback.
      const last = fixture({ active: false, cancelled, mention, publications });
      const final = vi.fn<NativeAgentSender>(async () => {
        throw new AnswerNotSent('merge request reply not sent (attempt 10 of 10)', true);
      });
      expect(await last.service.present(runId, 'UOWNER', owner, final)).toMatchObject({
        outcome: 'unsent',
        final: true,
      });
    }
    // A Slack run's notice is never sent twice.
    const slack = fixture({ active: false, actions: [{ action: 'notice:failure' }], unsent: true });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await slack.service.present(runId, 'UOWNER', owner, send)).toMatchObject({
      duplicate: true,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('never posts the failure notice for a run that still executes', async () => {
    const f = fixture({ active: true });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    await expect(f.service.present(runId, 'UOWNER', owner, send)).rejects.toMatchObject({
      code: 'native_run_still_active',
    });
    expect(send).not.toHaveBeenCalled();
    expect(f.actions).toEqual([]);
  });

  it('posts nothing for a run a shutdown cut, and the failure notice once its continuation is refused', async () => {
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    const cut = fixture({ active: false, actions: [{ action: 'preempted' }] });
    expect(await cut.service.present(runId, 'UOWNER', owner, send)).toEqual({ preempted: true });
    expect(send).not.toHaveBeenCalled();
    expect(cut.actions).toEqual([]);
    const refused = fixture({
      active: false,
      actions: [{ action: 'preempted' }, { action: 'continuation-refused' }],
    });
    expect(await refused.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send).toHaveBeenCalledOnce();
  });

  describe('a refusal before anything was claimed or sent', () => {
    const refused = (code: string, status = 409) => new CoordinatorError(status, code);
    const present = async (f: ReturnType<typeof fixture>) => {
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
      const error = await f.service.present(runId, 'UOWNER', owner, send).then(
        () => {
          throw new Error('presented');
        },
        (thrown: unknown) => thrown as Error & { unsent?: true },
      );
      expect(send).not.toHaveBeenCalled();
      expect(f.actions).toEqual([]);
      return error;
    };

    it('is thrown as before and marked unsent, from the inspection or the check after it', async () => {
      const error = refused('input_provenance_changed_start_fresh_thread');
      const thrown = await present(fixture({ active: false, refused: error }));
      expect(thrown).toBe(error);
      expect(thrown.unsent).toBe(true);
      const checked = await present(
        fixture({ active: false }, undefined, undefined, undefined, async () => {
          throw refused('authorization_revoked');
        }),
      );
      expect(checked).toMatchObject({ code: 'authorization_revoked', unsent: true });
      const cancelled = await present(
        fixture({ active: false, cancelled: true }, undefined, undefined, undefined, async () => {
          throw refused('origin_revoked');
        }),
      );
      expect(cancelled).toMatchObject({ code: 'origin_revoked', unsent: true });
    });

    it.each(['stale_owner', 'stale_or_wrong_owner', 'cancelled_no_replay'])(
      'is not marked for %s: another message answers',
      async (code) => {
        const thrown = await present(fixture({ active: false, refused: refused(code) }));
        expect(thrown).toMatchObject({ code });
        expect(thrown.unsent).toBeUndefined();
      },
    );

    it('is not marked for a run that still executes', async () => {
      const thrown = await present(fixture({ active: true }));
      expect(thrown).toMatchObject({ code: 'native_run_still_active' });
      expect(thrown.unsent).toBeUndefined();
    });

    it.each([
      ['an outage', new Error('connect ECONNREFUSED')],
      ['a timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
      ['a service that is closing', refused('native_agent_closing', 503)],
    ])('is not marked for %s', async (_name, error) => {
      expect((await present(fixture({ active: false, refused: error }))).unsent).toBeUndefined();
    });

    it('is marked after a confirmed question, and not after a notice whose send is unknown', async () => {
      const after = (...actions: string[]) =>
        present(
          fixture({
            active: false,
            refused: refused('authorization_revoked'),
            actions: actions.map((action) => ({ action })),
          }),
        );
      expect((await after('notice:question:call-1', 'ack:notice:question:call-1')).unsent).toBe(
        true,
      );
      expect((await after('notice:question:call-1')).unsent).toBeUndefined();
      expect((await after('notice:failure')).unsent).toBeUndefined();
    });

    it.each([
      ['delivered', undefined],
      ['uncertain', undefined],
      ['withheld', undefined],
      ['retained', true],
    ] as const)('of a cancelled run with a %s answer has unsent=%s', async (delivered, unsent) => {
      const thrown = await present(
        fixture(
          { active: false, cancelled: true, delivered },
          undefined,
          undefined,
          undefined,
          async () => {
            throw refused('origin_revoked');
          },
        ),
      );
      expect(thrown).toMatchObject({ code: 'origin_revoked' });
      expect(thrown.unsent).toBe(unsent);
    });

    // The revoked run stops at its next check and retains nothing, so no
    // other message follows.
    it('is marked for a run that still executes when its access was revoked', async () => {
      const thrown = await present(
        fixture({ active: true, refused: refused('authorization_revoked') }),
      );
      expect(thrown).toMatchObject({ code: 'authorization_revoked', unsent: true });
    });

    it('is not marked once the notice is claimed', async () => {
      let checks = 0;
      const f = fixture({ active: false }, undefined, undefined, undefined, async () => {
        if (++checks > 1) throw refused('authorization_revoked');
        return {};
      });
      const send = vi.fn<NativeAgentSender>();
      const thrown = await f.service
        .present(runId, 'UOWNER', owner, send)
        .catch((error: unknown) => error);
      expect(thrown).toMatchObject({ code: 'authorization_revoked' });
      expect((thrown as CoordinatorError).unsent).toBeUndefined();
      expect(f.actions.map((a) => a[1])).toEqual(['notice:failure']);
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('logs the refused result and the failure notice it posts instead', async () => {
    const f = fixture({ active: false });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(f.log.warn.mock.calls.map(([m]) => m)).toEqual([
      `native presentation result refused run_id=${runId} reason=input_provenance_changed_start_fresh_thread`,
      `native failure notice run_id=${runId}; no retained answer`,
    ]);
  });

  it('logs an unconfirmed notice with the error class only', async () => {
    const f = fixture({ active: false });
    const send = vi.fn<NativeAgentSender>(async () => {
      throw new TypeError('https://slack.example/secret-url');
    });
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'uncertain',
    });
    const lines = f.log.warn.mock.calls.map(([m]) => m).join('\n');
    expect(lines).toContain(
      `native notice unconfirmed run_id=${runId} notice=notice:failure reason=TypeError`,
    );
    expect(lines).not.toContain('slack.example');
  });

  it('withdraws a question whose continue the changed settings would refuse', async () => {
    const question = { question: 'Which?', toolCallId: 'call-1', options: ['DE', 'All markets'] };
    // Unchanged settings: the question is posted with its options and can be answered.
    const kept = fixture({ active: false, suspended: question });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await kept.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:question:call-1',
      outcome: 'delivered',
    });
    expect(send.mock.calls[0]![0]).toMatchObject({
      runId,
      text: 'Which?',
      choices: { runId, toolCallId: 'call-1', options: ['DE', 'All markets'] },
    });
    // Changed settings: a continue would be refused, so the user never waits
    // on the question; the failure notice asks for a fresh request.
    const changed = fixture({ active: false, suspended: question }, async () => false);
    expect(await changed.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send.mock.calls[1]![0].text).toBe(
      'My setup changed since I asked (an update or this channel’s settings), so this question can’t be answered any more.',
    );
    expect(send.mock.calls[1]![0].choices).toBeUndefined();
    expect(changed.actions.map((a) => a[1])).toEqual(['notice:failure']);
    expect(changed.log.warn.mock.calls.map(([m]) => m)).toContain(
      `native failure notice run_id=${runId}; question withdrawn reason=execution_policy_changed_start_fresh`,
    );
  });

  it('says that changed settings refused a run before it started, and offers Try again', async () => {
    const actions = [{ action: 'refused:settings-changed' }];
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    for (const retry of [true, false]) {
      const f = fixture({ active: false, actions }, undefined, undefined, async (_r, _a, text) => ({
        admitted: true,
        text: text(retry),
        retry,
      }));
      await f.service.present(runId, 'UOWNER', owner, send);
    }
    const before = 'The settings of this channel changed before I could start.';
    expect(send.mock.calls.map(([sent]) => [sent.text, sent.resumeStopRunId])).toEqual([
      [`${before} ${RETRY_HINT}`, runId],
      [before, undefined],
    ]);
    // A mention run's GitLab reply keeps its own text.
    const mention = fixture({ active: false, actions, mention: {} });
    await mention.service.present(runId, 'UOWNER', owner, send);
    expect(send.mock.calls[2]![0].text).toMatch(/^This run stopped before it could answer/);
  });

  it.each(['propose_plan', 'slack_cross_post', 'mcp_call', 'confirm_review'])(
    'posts the approval card of %s whole, and without buttons if Slack would cut it',
    async (tool) => {
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
      for (const length of [SLACK_MARKDOWN_CHARS, SLACK_MARKDOWN_CHARS + 1]) {
        const question = 'x'.repeat(length);
        const f = fixture({
          active: false,
          suspended: { question, toolCallId: 'call-1', options: ['Run', 'Cancel'], tool },
        });
        await f.service.present(runId, 'UOWNER', owner, send);
      }
      const [whole, cut] = send.mock.calls.map(([sent]) => sent);
      expect(whole!.text).toHaveLength(SLACK_MARKDOWN_CHARS);
      expect(whole!.choices).toEqual({ runId, toolCallId: 'call-1', options: ['Run', 'Cancel'] });
      expect(cut!.text.length).toBeLessThan(SLACK_MARKDOWN_CHARS);
      expect(cut!.choices).toBeUndefined();
    },
  );

  it("names who pressed Create MR above a teammate's plan only, without cutting the plan", async () => {
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    const messageAuthor = {
      messageTs: '1794866400.000301',
      userId: 'UASKER',
      pressedBy: 'UOWNER',
    };
    const plan = `*Goal:* ${'g'.repeat(2_980)}`;
    const post = async (extra: object, question = plan) => {
      const f = fixture({
        active: false,
        suspended: { question, toolCallId: 'call-1', options: ['Confirm plan'], ...extra },
        ...('author' in extra ? {} : { messageAuthor }),
      });
      await f.service.present(runId, 'UOWNER', owner, send);
      return send.mock.calls.at(-1)![0].text;
    };
    expect(await post({ tool: 'propose_plan' })).toBe(
      `<@UOWNER> pressed Create MR and can confirm or change this plan.\n\n${plan}`,
    );
    // Another question of the run, and a plan of a run nobody else asked for.
    expect(await post({ tool: 'ask_user' }, 'Which branch?')).toBe('Which branch?');
    expect(await post({ tool: 'propose_plan', author: 'own' })).toBe(plan);
  });

  it("opens each plan message of a teammate's Create MR run with the presser, then the reply, whole and with both buttons", async () => {
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    const presser = '<@UOWNER> pressed Create MR and can confirm or change this plan.\n\n';
    const options = ['Confirm plan', 'Change it'];
    // The longest reply and plan, then a second proposal of the same run.
    const longest = `${'r'.repeat(PLAN_REPLY_MAX_CHARS)}\n\n${'p'.repeat(PLAN_MAX_CHARS)}\n\nTo start, press *Confirm plan*.`;
    expect(longest.length).toBeGreaterThan(3_300);
    const unchanged = `It stays at ten.\n\n${renderUnchangedPlan({ goal: 'Raise the limit.' } as PlanContract)}\n\nTo start, press *Confirm plan*.`;
    const run = {
      active: false,
      messageAuthor: {
        messageTs: '1794866400.000301',
        userId: 'UASKER',
        pressedBy: 'UOWNER',
      },
      suspended: { question: longest, toolCallId: 'call-1', options, tool: 'propose_plan' },
    };
    const { service } = fixture(run);
    await service.present(runId, 'UOWNER', owner, send);
    run.suspended = { ...run.suspended, question: unchanged, toolCallId: 'call-2' };
    await service.present(runId, 'UOWNER', owner, send);
    expect(send.mock.calls.map(([sent]) => [sent.text, sent.choices])).toEqual([
      [`${presser}${longest}`, { runId, toolCallId: 'call-1', options }],
      [`${presser}${unchanged}`, { runId, toolCallId: 'call-2', options }],
    ]);
    expect(unchanged).toContain('The plan is unchanged:');
  });

  it('posts a cross-post card whole and cuts only other long questions to a preview', async () => {
    const card = `**Post this in <#C0123456789>?**\n${'A line of the summary.\n'.repeat(200)}Press *Post*.`;
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    const crossPost = fixture({
      active: false,
      suspended: {
        question: card,
        toolCallId: 'call-1',
        options: ['Post', 'Cancel'],
        tool: 'slack_cross_post',
      },
    });
    await crossPost.service.present(runId, 'UOWNER', owner, send);
    expect(send.mock.calls[0]![0].text).toBe(card);
    const asked = fixture({
      active: false,
      suspended: { question: card, toolCallId: 'call-1', options: ['Post', 'Cancel'] },
    });
    await asked.service.present(runId, 'UOWNER', owner, send);
    expect(send.mock.calls[1]![0].text.length).toBeLessThan(card.length);
  });

  it('says after a stop or an interruption that review comments may already be in GitLab', async () => {
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    const actions = [{ action: `review-comments:ti_1:group/app!7:${'c'.repeat(40)}` }];
    for (const cancelled of [true, false]) {
      const f = fixture({
        active: false,
        cancelled,
        actions,
      });
      await f.service.present(runId, 'UOWNER', owner, send);
    }
    const [stopped, interrupted] = send.mock.calls.map(([sent]) => sent.text);
    expect(stopped).toBe(`${CANCEL_NOTICE} Comments may already be on group/app!7.`);
    expect(interrupted).toMatch(
      /^Something went wrong and I couldn’t finish this\. Comments may already be on group\/app!7\.$/,
    );
  });

  it("withdraws a fix run's question once its watch or the watch's GitLab assignment is gone", async () => {
    const question = { question: 'Which?', toolCallId: 'call-1' };
    const f = fixture({ active: false, suspended: question }, undefined, async () => false);
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send.mock.calls[0]![0].text).toMatch(
      /^Something went wrong and I couldn’t finish this\./,
    );
    expect(send.mock.calls[0]![0].text).not.toContain('Which?');
    expect(f.actions.map((a) => a[1])).toEqual(['notice:failure']);
    expect(f.log.warn.mock.calls.map(([m]) => m)).toContain(
      `native failure notice run_id=${runId}; question withdrawn reason=ci_fix_assignment_revoked`,
    );
  });

  it('never posts a question after its withdrawal', async () => {
    const question = { question: 'Which?', toolCallId: 'call-1' };
    // The watch's end withdrew the question while its notice awaited
    // presentation: with the notice claimed, and (a record without the claim)
    // without it.
    for (const recorded of [
      [{ action: 'notice:question:call-1' }, { action: 'notice:failure' }],
      [{ action: 'notice:failure' }],
    ]) {
      const f = fixture({ active: false, suspended: question, actions: recorded });
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
      expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
        duplicate: true,
        notice: 'notice:failure',
      });
      expect(send).not.toHaveBeenCalled();
      expect(f.actions).toEqual([]);
    }
  });

  it.each([
    ['a multi-select question', { multiSelect: true, options: ['DE', 'PL'] }],
    ['more than 25 options', { options: Array.from({ length: 26 }, (_, i) => `M${i}`) }],
    ['a label over 75 characters', { options: ['DE', 'x'.repeat(76)] }],
  ])('lists the options as text without buttons for %s', async (_name, extra) => {
    const question = { question: 'Which?', toolCallId: 'call-1', ...extra };
    const f = fixture({ active: false, suspended: question });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    await f.service.present(runId, 'UOWNER', owner, send);
    const sent = send.mock.calls[0]![0];
    expect(sent.choices).toBeUndefined();
    expect(sent.text).toBe(['Which?', ...extra.options.map((o) => `• ${o}`)].join('\n'));
  });
});

/**
 * A pipeline fix run's question presentation next to its withdrawal: an
 * actions table and the run's advisory lock as Postgres keeps them.
 */
function fixRunFixture(gate: Promise<void>) {
  const actions = new Set<string>();
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
      return { rows: [], rowCount: 0 };
    if (
      sql.startsWith(
        "SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='notice:failure'",
      )
    ) {
      const found = actions.has('notice:failure');
      return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.startsWith('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1'))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith('INSERT INTO native_agents.actions')) {
      const asked = [String(params[1])];
      if (sql.includes("($1,'notice:failure'")) asked.push('notice:failure');
      const rows = asked
        .filter((a) => !actions.has(a))
        .map((action) => {
          actions.add(action);
          return { action };
        });
      return { rows, rowCount: rows.length };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  // `pg_advisory_lock` waits for the holder's unlock.
  let tail = Promise.resolve();
  let locks = 0;
  const connect = async () => {
    let unlock: (() => void) | undefined;
    return {
      query: async (sql: string) => {
        if (sql.startsWith('SELECT pg_advisory_lock(')) {
          locks += 1;
          const before = tail;
          tail = new Promise<void>((resolve) => (unlock = resolve));
          await before;
        } else if (sql.startsWith('SELECT pg_advisory_unlock(')) unlock?.();
        else throw new Error(`unexpected lock query: ${sql}`);
        return { rows: [] };
      },
      release: () => {},
    };
  };
  const pool = { query, connect };
  const row = {
    run_id: runId,
    task_key: 'task-301',
    owner,
    accepted: {
      channelId: 'CCHAN',
      rootTs: '1794866400.000301',
      userId: 'UOWNER',
      eventId: 'ci-fix:group__app:100',
    },
  };
  // The presentation's authority check after its notice insert waits for `gate`.
  let checks = 0;
  const service = createNativeAgentDelivery(
    {
      pool,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as NativeAgentOptions,
    {
      row: async () => row,
      admit: async () => {},
      runModel: async () => ({ key: 'fixture' }),
    } as never,
    {
      authorize: async () => {
        if (++checks === 2) await gate;
        return {};
      },
      recipient: async () => ({ modelPolicy: { models: [] } }),
      answerPolicyCurrent: async () => true,
    } as never,
    {
      track: (work) => work,
      result: async () => ({}),
      inspect: async () =>
        ({
          delivery: null,
          actions: [],
          active: false,
          suspended: { question: 'Which?', toolCallId: 'call-1' },
        }) as never,
    },
  );
  return { service, pool, actions, locks: () => locks };
}

describe("a fix run's question and its withdrawal", () => {
  it('a question being posted goes out before its withdrawal, never after it', async () => {
    let open!: () => void;
    const f = fixRunFixture(new Promise<void>((resolve) => (open = resolve)));
    const order: string[] = [];
    const send = vi.fn<NativeAgentSender>(async (value) => {
      order.push(`sent:${value.text}`);
      return { ts: '1794866400.000400' };
    });
    // The presentation claimed the question's notice and waits at its
    // authority check before the send.
    const presented = f.service.present(runId, 'UOWNER', owner, send);
    await vi.waitFor(() => expect(f.actions.has('notice:question:call-1')).toBe(true));
    // The watch ends now: its withdrawal waits for the question to go out.
    const withdrawn = withdrawQuestion(f.pool as never, runId, 'call-1', 'UOWNER', 'gone').then(
      (recorded) => order.push(`withdrawn:${recorded}`),
    );
    await vi.waitFor(() => expect(f.locks()).toBe(2));
    expect(order).toEqual([]);
    open();
    await Promise.all([presented, withdrawn]);
    expect(order).toEqual(['sent:Which?', 'withdrawn:true']);
  });

  it('a question presented after its withdrawal is not posted', async () => {
    const f = fixRunFixture(Promise.resolve());
    expect(await withdrawQuestion(f.pool as never, runId, 'call-1', 'UOWNER', 'gone')).toBe(true);
    // Its inspection predates the withdrawal; under the lock it sees it.
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      duplicate: true,
      notice: 'notice:failure',
    });
    expect(send).not.toHaveBeenCalled();
  });
});
