import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNativeAgentDelivery } from '../../src/application/agent-delivery.js';
import type { NativeAgentOptions, NativeAgentSender } from '../../src/application/agent-options.js';
import { CoordinatorError } from '../../src/application/errors.js';

const runId = '00000000-0000-4000-8000-000000000501';
const owner = '00000000-0000-4000-8000-000000000502';
const text = 'Answer under the accepted settings.';

/** A retained answer. `recipient` scripts the current authorization per call
 * (1: before admission, 2: after admission, 3: after the send); `changed` says
 * whether the channel's settings differ from the run's accepted ones. */
function fixture(options: {
  changed?: boolean;
  recipient?: (call: number) => Promise<unknown>;
  mention?: boolean;
  retryAllowed?: () => boolean;
}) {
  const delivery = {
    run_id: runId,
    operation_id: '00000000-0000-4000-8000-000000000503',
    text,
    sha256: createHash('sha256').update(text).digest('hex'),
    bytes: Buffer.byteLength(text),
    outcome: 'retained',
  };
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM native_agents.actions WHERE run_id=$1 AND action='cancel'"))
      return { rows: [], rowCount: 0 };
    if (
      sql.startsWith(
        "SELECT 1 FROM native_agents.deliveries WHERE run_id=$1 AND outcome='retained'",
      )
    )
      return delivery.outcome === 'retained'
        ? { rows: [{}], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT 1 FROM native_agents.deliveries WHERE run_id=$1'))
      return { rows: [{}], rowCount: 1 };
    const transition =
      /SET outcome='(\w+)'(?:,slack_ts=\$2)?\s+WHERE run_id=\$1 AND outcome=(?:'(\w+)'|\$2)/.exec(
        sql,
      );
    if (transition) {
      const from = transition[2] ?? params[1];
      if (delivery.outcome !== from) return { rows: [], rowCount: 0 };
      delivery.outcome = transition[1]!;
      return { rows: [delivery], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id,name,sha256,content FROM native_agents.exports'))
      return { rows: [], rowCount: 0 };
    // The stopped:no-answer marker: an answer from the model here.
    if (sql.startsWith('SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN'))
      return { rows: [], rowCount: 0 };
    throw new Error(`unexpected query: ${sql}`);
  });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
  const row = {
    run_id: runId,
    task_key: 'task-501',
    owner,
    accepted: {
      channelId: 'CCHAN',
      rootTs: '1794866400.000501',
      userId: 'UOWNER',
      ...(options.mention ? { mention: {} } : {}),
    },
  };
  let calls = 0;
  const service = createNativeAgentDelivery(
    { pool: { query }, log, send } as unknown as NativeAgentOptions,
    // The run executed with `alt`; the channel's current model is irrelevant.
    {
      row: async () => row,
      admit: async () => {},
      runModel: async () => ({ key: 'alt', effort: 'medium' }),
    } as never,
    {
      authorize: async () => ({}),
      recipient: async () => {
        calls++;
        return (
          (await options.recipient?.(calls)) ?? {
            modelPolicy: { models: [{ key: 'alt', label: 'Claude Sonnet 5.5' }] },
          }
        );
      },
      policyCurrent: async () => !options.changed,
    } as never,
    {
      track: (work) => work,
      result: async () => {
        throw new CoordinatorError(409, 'authorization_revoked');
      },
      inspect: async () => {
        // Inspection refuses a revoked recipient; delivery must still decide.
        throw new CoordinatorError(409, 'authorization_revoked');
      },
      retryAllowed: options.retryAllowed,
    },
  );
  return { service, delivery, log, send, recipientCalls: () => calls };
}
const sent = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
const revoked = (code: string) => async () => {
  throw new CoordinatorError(409, code);
};
const unavailable = async () => {
  throw new TypeError('https://adapter.example/unavailable');
};

describe('delivery after a settings change or an authorization change', () => {
  it('delivers under the accepted settings with the run model, logged once', async () => {
    const f = fixture({ changed: true });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'delivered',
    });
    expect(f.delivery.outcome).toBe('delivered');
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      text,
      footer: '✅ Done · *Claude Sonnet 5.5 Mid*',
      feedbackRunId: runId,
    });
    expect(f.log.info.mock.calls).toEqual([
      [`native delivery policy_changed_delivered run_id=${runId}`],
    ]);
    expect(f.log.warn).not.toHaveBeenCalled();
  });

  it('logs nothing for unchanged settings', async () => {
    const f = fixture({});
    expect((await f.service.deliver(runId, 'UOWNER', owner, sent)).outcome).toBe('delivered');
    expect(f.log.info).not.toHaveBeenCalled();
  });

  for (const code of ['authorization_revoked', 'origin_revoked', 'stale_owner'])
    it(`withholds the answer for good when authorization is refused (${code})`, async () => {
      const f = fixture({ changed: true, recipient: revoked(code) });
      const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
      // Presentation reaches delivery although inspection refuses the recipient.
      expect(await f.service.present(runId, 'UOWNER', owner, send)).toEqual({
        outcome: 'withheld',
        reason: code,
      });
      expect(send).not.toHaveBeenCalled();
      // Terminal: no longer retained, so it neither delivers later nor keeps
      // the instance busy.
      expect(f.delivery.outcome).toBe('withheld');
      expect(f.log.warn.mock.calls).toEqual([
        [`native presentation result refused run_id=${runId} reason=authorization_revoked`],
        [`native delivery withheld run_id=${runId} reason=${code}`],
      ]);
      expect(f.log.info).not.toHaveBeenCalled();
    });

  it('withholds when authorization is refused between admission and the send', async () => {
    const f = fixture({
      recipient: async (call) => {
        if (call === 2) throw new CoordinatorError(409, 'authorization_revoked');
      },
    });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toEqual({
      outcome: 'withheld',
      operationId: f.delivery.operation_id,
      reason: 'authorization_revoked',
    });
    expect(send).not.toHaveBeenCalled();
    expect(f.delivery.outcome).toBe('withheld');
  });

  it('keeps the answer retained when the check fails without a decision', async () => {
    for (const call of [1, 2]) {
      const f = fixture({
        recipient: async (n) => (n === call ? unavailable() : undefined),
      });
      await expect(f.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
      expect(f.delivery.outcome).toBe('retained');
      expect(f.log.warn.mock.calls).toEqual([
        [`native delivery refused run_id=${runId} reason=TypeError`],
      ]);
    }
  });

  it('keeps a revocation after the send uncertain and never sends again', async () => {
    const f = fixture({
      recipient: async (call) => {
        if (call === 3) throw new CoordinatorError(409, 'authorization_revoked');
      },
    });
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
    expect((await f.service.deliver(runId, 'UOWNER', owner, send)).outcome).toBe('uncertain');
    expect(f.delivery.outcome).toBe('uncertain');
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('a recipient check that failed without a decision', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([1, 2])(
    'presents the retained answer again after 30 seconds (check %i)',
    async (failing) => {
      const f = fixture({
        recipient: async (call) => (call === failing ? unavailable() : undefined),
      });
      await expect(f.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
      expect(f.delivery.outcome).toBe('retained');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(f.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.delivery.outcome).toBe('delivered');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('stops after three retries and keeps the answer retained', async () => {
    const f = fixture({ recipient: unavailable });
    await expect(f.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
    for (const wait of [30_000, 60_000, 120_000]) {
      const before = f.recipientCalls();
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(f.recipientCalls()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.recipientCalls()).toBe(before + 1);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(f.delivery.outcome).toBe('retained');
    expect(
      f.log.warn.mock.calls.filter(([line]) => String(line).includes('retries exhausted')),
    ).toEqual([[`native delivery retries exhausted run_id=${runId}`]]);
  });

  it('sends once when another presentation delivers while a retry waits', async () => {
    const f = fixture({ recipient: async (call) => (call === 1 ? unavailable() : undefined) });
    await expect(f.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
    const status = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000600' }));
    expect((await f.service.deliver(runId, 'UOWNER', owner, status)).outcome).toBe('delivered');
    const calls = f.recipientCalls();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.recipientCalls()).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules nothing after a refusal, an unknown send or for a mention run', async () => {
    const refused = fixture({ recipient: revoked('authorization_revoked') });
    expect((await refused.service.deliver(runId, 'UOWNER', owner, sent)).outcome).toBe('withheld');
    const unknown = fixture({});
    const failing = vi.fn<NativeAgentSender>(async () => {
      throw new Error('socket hang up');
    });
    expect((await unknown.service.deliver(runId, 'UOWNER', owner, failing)).outcome).toBe(
      'uncertain',
    );
    const mention = fixture({ mention: true, recipient: unavailable });
    await expect(mention.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends nothing once the agent is closing', async () => {
    const f = fixture({ recipient: unavailable, retryAllowed: () => false });
    await expect(f.service.deliver(runId, 'UOWNER', owner, sent)).rejects.toThrow(TypeError);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.recipientCalls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
