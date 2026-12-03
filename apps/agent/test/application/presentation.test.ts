import { describe, expect, it, vi } from 'vitest';
import {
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
    suspended?: { question: string; toolCallId: string };
    actions?: { action: string }[];
  },
  policyCurrent: () => Promise<boolean> = async () => true,
  answerable?: () => Promise<boolean>,
) {
  const actions: unknown[][] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1'))
      return { rows: [], rowCount: 0 };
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
    accepted: { channelId: 'CCHAN', rootTs: '1794866400.000301', userId: 'UOWNER' },
  };
  const service = createNativeAgentDelivery(
    { pool: { query }, log } as unknown as NativeAgentOptions,
    {
      row: async () => row,
      admit: async () => {},
      runModel: async () => ({ key: 'fixture' }),
    } as never,
    {
      authorize: async () => ({}),
      recipient: async () => ({ modelPolicy: { models: [] } }),
      policyCurrent,
    } as never,
    {
      track: (work) => work,
      result: async () => {
        throw new CoordinatorError(409, 'input_provenance_changed_start_fresh_thread');
      },
      inspect: async () => ({ delivery: null, actions: [], ...inspection }) as never,
      ...(answerable ? { answerable } : {}),
    },
  );
  return { service, actions, log };
}

describe('native presentation', () => {
  it('never posts the failure notice for a run that still executes', async () => {
    const f = fixture({ active: true });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    await expect(f.service.present(runId, 'UOWNER', owner, send)).rejects.toMatchObject({
      code: 'native_run_still_active',
    });
    expect(send).not.toHaveBeenCalled();
    expect(f.actions).toEqual([]);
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

  it('posts the failure notice when the run was refused for a changed channel policy', async () => {
    const f = fixture({ active: false }, async () => false);
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send).toHaveBeenCalledOnce();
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
      text: 'Which?',
      choices: { toolCallId: 'call-1', options: ['DE', 'All markets'] },
    });
    // Changed settings: a continue would be refused, so the user never waits
    // on the question; the failure notice asks for a fresh request.
    const changed = fixture({ active: false, suspended: question }, async () => false);
    expect(await changed.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send.mock.calls[1]![0].text).toMatch(/^No confirmed answer\./);
    expect(send.mock.calls[1]![0].text).not.toContain('Which?');
    expect(send.mock.calls[1]![0].choices).toBeUndefined();
    expect(changed.actions.map((a) => a[1])).toEqual(['notice:failure']);
    expect(changed.log.warn.mock.calls.map(([m]) => m)).toContain(
      `native failure notice run_id=${runId}; question withdrawn reason=execution_policy_changed_start_fresh`,
    );
  });

  it("withdraws a fix run's question once its watch or the watch's GitLab assignment is gone (C-R10-02)", async () => {
    const question = { question: 'Which?', toolCallId: 'call-1' };
    const f = fixture({ active: false, suspended: question }, undefined, async () => false);
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000400' }));
    expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
      notice: 'notice:failure',
      outcome: 'delivered',
    });
    expect(send.mock.calls[0]![0].text).toMatch(/^No confirmed answer\./);
    expect(send.mock.calls[0]![0].text).not.toContain('Which?');
    expect(f.actions.map((a) => a[1])).toEqual(['notice:failure']);
    expect(f.log.warn.mock.calls.map(([m]) => m)).toContain(
      `native failure notice run_id=${runId}; question withdrawn reason=ci_fix_assignment_revoked`,
    );
  });

  it('never posts a question after its withdrawal (C-R11-02)', async () => {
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
 * A fix run's question presentation next to its withdrawal (phase C): an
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
  const connect = async () => {
    let unlock: (() => void) | undefined;
    return {
      query: async (sql: string) => {
        if (sql.startsWith('SELECT pg_advisory_lock(')) {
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
      policyCurrent: async () => true,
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
  return { service, pool, actions };
}

describe("a fix run's question and its withdrawal (C-R12-01)", () => {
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
    await new Promise((resolve) => setTimeout(resolve, 20));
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

describe("an uncertain answer's settling for fix admission (C-R8-02 side effect)", () => {
  /** One `retained` answer; the Slack app reports `slackSending` for its operation. */
  function settleFixture(sendInFlight?: (operationIds: string[]) => Promise<boolean>) {
    const order: string[] = [];
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("UPDATE native_agents.deliveries SET outcome='uncertain'"))
        return {
          rows: [{ operation_id: 'op-1', text: 'The answer.', sha256: 'h', bytes: 11 }],
          rowCount: 1,
        };
      if (sql.startsWith("UPDATE native_agents.deliveries SET outcome='delivered'"))
        return { rows: [{ run_id: runId }], rowCount: 1 };
      if (sql === 'SELECT owner FROM native_agents.tasks WHERE task_key=$1 FOR SHARE') {
        order.push('owner row');
        return { rows: [{ owner }], rowCount: 1 };
      }
      if (
        sql.startsWith('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND operation_id=$2')
      )
        return { rows: [{}], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    });
    const row = {
      run_id: runId,
      task_key: 'task-301',
      owner,
      accepted: { channelId: 'CCHAN', rootTs: '1794866400.000301', userId: 'UOWNER' },
    };
    const service = createNativeAgentDelivery(
      {
        pool: { query },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        ...(sendInFlight ? { sendInFlight } : {}),
      } as unknown as NativeAgentOptions,
      {
        row: async () => row,
        admit: async () => {},
        runModel: async () => ({ key: 'fixture' }),
      } as never,
      {
        authorize: async () => ({}),
        recipient: async () => {
          order.push('owner check');
          return { modelPolicy: { models: [] } };
        },
        policyCurrent: async () => true,
      } as never,
      {
        track: (work) => work,
        result: async () => ({}),
        inspect: async () => ({ delivery: { outcome: 'uncertain' } }) as never,
      },
    );
    return { service, order };
  }

  it("settles only on the Slack app's report that no post of it may still show (F-R1-01)", async () => {
    let slackSending = true;
    const sendInFlight = vi.fn(async (operationIds: string[]) => {
      expect(operationIds).toEqual(['op-1']);
      return slackSending;
    });
    const { service } = settleFixture(sendInFlight);
    expect(await service.answerSettled(['op-1'])).toBe(false);
    // A failed report decides nothing.
    sendInFlight.mockRejectedValueOnce(new Error('adapter unavailable'));
    slackSending = false;
    expect(await service.answerSettled(['op-1'])).toBe(false);
    expect(await service.answerSettled(['op-1'])).toBe(true);
    // Without the Slack app's report, never.
    expect(await settleFixture().service.answerSettled(['op-1'])).toBe(false);
  });

  it('sends every answer with its delivery authority, for the check before each post (F-R2-02)', async () => {
    const { service } = settleFixture();
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000500' }));
    expect(await service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'delivered',
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'The answer.',
        authority: { runId, actor: 'UOWNER', owner },
      }),
    );
  });

  it("checks a post's delivery authority only after a fix admission holding the owner row ended (F-R2-02)", async () => {
    const { service, order } = settleFixture();
    expect(await service.deliveryAuthority(runId, 'UOWNER', owner, 'op-1')).toEqual({ ok: true });
    expect(order).toEqual(['owner row', 'owner check']);
  });
});
