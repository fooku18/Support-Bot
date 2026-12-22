import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/application/agent-support.js';
import { CoordinatorError } from '../../src/application/errors.js';
import type { IdentityRow, NativeAgentSender } from '../../src/application/agent-options.js';
import { recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import { workspacePaths } from '../../src/domain/sandbox/workspace-paths.js';
import * as sandboxTools from '../../src/mastra/tools/sandbox.js';
import * as runtime from '../../src/mastra/runtime/agent.js';
import { request, RUN, setupSandboxService } from './sandbox-service-fixture.js';

type Binding = Parameters<typeof sandboxTools.createSandboxBinding>[0];
type Statement = [sql: string, values: unknown[]];

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sent = () => vi.fn<NativeAgentSender>(async () => ({ ts: '1794740099.000001' }));
const inserted = (statements: Statement[], action: string) =>
  statements.filter(
    ([sql, values]) => sql.startsWith('INSERT INTO native_agents.actions') && values[1] === action,
  );
const retained = (statements: Statement[]) =>
  statements.some(([sql]) => sql.includes('native_agents.deliveries VALUES'));
const none = { rows: [], rowCount: 0 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
function confirmPlan(storageDir: string, taskKey: string) {
  recordPlanConfirmation(workspacePaths(storageDir, digest(taskKey)), {
    confirmedBy: 'U1',
    confirmedAtMs: 1,
    runId: RUN,
    planSha256: '0'.repeat(64),
    via: 'button',
  });
}
function storage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-'));
  dirs.push(dir);
  return dir;
}

function running(
  phase: 'coding' | undefined,
  extra: {
    publish?: boolean;
    storageDir?: string;
    budget?: () => Promise<void>;
    prepare?: () => Promise<void>;
    hold?: (sql: string, values: unknown[]) => Promise<void> | undefined;
  } = {},
) {
  const statements: Statement[] = [];
  let owner = '';
  const s = setupSandboxService(
    {
      prepare: async () => ({}) as never,
      publish: extra.publish ?? false,
      ...(extra.storageDir ? { storageDir: extra.storageDir } : {}),
    },
    {
      send: sent(),
      storage: { getStore: async () => undefined },
      codingModel: true,
      gitlab: () => true,
      options: extra.budget ? { budget: extra.budget } : {},
      query(sql, values) {
        statements.push([sql, values]);
        const held = extra.hold?.(sql, values);
        if (held) return held.then(() => ({ rows: [{}], rowCount: 1 })) as never;
        if (sql.startsWith('SELECT owner')) return { rows: [{ owner }], rowCount: 1 };
        if (sql.includes('count(*)')) return { rows: [{ count: 0, n: 1 }], rowCount: 1 };
        if (sql.startsWith('UPDATE native_agents.publications')) return { rows: [{}], rowCount: 1 };
        if (sql.startsWith('INSERT INTO native_agents.'))
          return { rows: [{ action: values[1] }], rowCount: 1 };
        return none;
      },
      clientQuery(sql, values) {
        if (sql.startsWith('INSERT INTO native_agents.requests')) owner = values[3] as string;
        if (sql.includes("accepted->>'phase'='coding'"))
          return { rows: [{ coding: phase === 'coding', planning: false }], rowCount: 1 };
        return null;
      },
    },
  );
  s.services.mockResolvedValue({ unavailable: [], enabled: new Set(), services: {}, catalog: {} });
  const t = { s, statements, binding: undefined as unknown as Binding, bound: gate() };
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
    t.binding = options;
    t.bound.open();
    await extra.prepare?.();
    return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
  });
  return t;
}
const aborted = (t: { binding: Binding }) =>
  new Promise<void>((_, reject) =>
    t.binding.signal.addEventListener('abort', () => reject(new Error('aborted'))),
  );

it('records the cut of a coding run before it aborts it, and the cut run retains no answer', async () => {
  const t = running('coding');
  scriptedRuntime(() => aborted(t));
  const started = await t.s.service.start(request);
  t.binding.signal.addEventListener('abort', () => t.statements.push(['ABORT', []]));
  expect(await t.s.service.operations()).toMatchObject({
    active: [started.runId],
    blocking: { runs: 0, channelRuns: 0, admissions: 0, deliveries: 0 },
  });
  await t.s.service.close();
  const order = t.statements.map(([sql, values]) => (sql === 'ABORT' ? sql : values[1]));
  expect(order.indexOf('preempted')).toBeGreaterThan(-1);
  expect(order.indexOf('preempted')).toBeLessThan(order.indexOf('ABORT'));
  expect(inserted(t.statements, 'preempted')[0]![1]).toEqual([started.runId, 'preempted', 'U1']);
  expect(retained(t.statements)).toBe(false);
});

it('a run that is still preparing blocks the drain and is cut only once its request is in the conversation', async () => {
  const ready = gate();
  const t = running('coding', { prepare: () => ready.opened });
  scriptedRuntime(() => aborted(t));
  const starting = t.s.service.start(request);
  await t.bound.opened;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 1 } });
  const close = t.s.service.close();
  await pause(250);
  expect(inserted(t.statements, 'preempted')).toEqual([]);
  expect(t.binding.signal.aborted).toBe(false);
  ready.open();
  await close;
  await starting;
  expect(inserted(t.statements, 'preempted')).toHaveLength(1);
  expect(t.binding.signal.aborted).toBe(true);
});

it('counts an accepted request as blocking until it runs, and cuts a run launched after the shutdown began', async () => {
  const admitting = gate();
  const admit = gate();
  const t = running('coding', {
    budget: () => {
      admitting.open();
      return admit.opened;
    },
  });
  scriptedRuntime(() => aborted(t));
  const starting = t.s.service.start(request);
  await admitting.opened;
  expect(await t.s.service.operations()).toMatchObject({
    active: [],
    blocking: { runs: 0, admissions: 1 },
  });
  const close = t.s.service.close();
  admit.open();
  await close;
  await starting;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { admissions: 0 } });
  expect(inserted(t.statements, 'preempted')).toHaveLength(1);
  expect(t.binding.signal.aborted).toBe(true);
});

it('lets an answer run finish: a shutdown cuts only coding and planning runs', async () => {
  const ready = gate();
  const t = running(undefined, {
    prepare: async () => {
      await ready.opened;
      throw new Error('end synthetic binding');
    },
  });
  const starting = t.s.service.start(request);
  await t.bound.opened;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 1 } });
  const close = t.s.service.close();
  await pause(50);
  expect(t.binding.signal.aborted).toBe(false);
  expect(inserted(t.statements, 'preempted')).toEqual([]);
  ready.open();
  await close;
  await starting;
});

it('keeps a run that ends while its cut is being recorded active until the record is written', async () => {
  const record = gate();
  const ended = gate();
  const t = running('coding', {
    hold: (sql, values) =>
      sql.startsWith('INSERT INTO native_agents.actions') && values[1] === 'preempted'
        ? record.opened
        : undefined,
  });
  scriptedRuntime(() => ended.opened);
  const started = await t.s.service.start(request);
  const close = t.s.service.close();
  await vi.waitFor(() => expect(inserted(t.statements, 'preempted')).toHaveLength(1));
  ended.open();
  await pause(200);
  expect((await t.s.service.operations()).active).toEqual([started.runId]);
  record.open();
  await close;
  expect(retained(t.statements)).toBe(false);
  expect(t.s.warn).toHaveBeenCalledWith(
    `native run refused run_id=${started.runId} reason=run_preempted`,
  );
});

it('does not cut a run whose model stream ended while the shutdown waited for it', async () => {
  const ready = gate();
  const delivery = gate();
  const t = running('coding', {
    prepare: () => ready.opened,
    hold: (sql) => (sql.includes('native_agents.deliveries VALUES') ? delivery.opened : undefined),
  });
  scriptedRuntime(async () => {});
  const starting = t.s.service.start(request);
  await t.bound.opened;
  const close = t.s.service.close();
  ready.open();
  await vi.waitFor(() => expect(retained(t.statements)).toBe(true));
  await pause(250);
  delivery.open();
  await close;
  await starting;
  expect(inserted(t.statements, 'preempted')).toEqual([]);
});

it('does not cut a run with a confirmed plan that is recording its plan handoff', async () => {
  const handoff = gate();
  const recording = gate();
  const storageDir = storage();
  const t = running(undefined, {
    storageDir,
    hold: (sql, values) =>
      sql.startsWith('INSERT INTO native_agents.actions') && values[1] === 'plan-handoff'
        ? handoff.opened
        : undefined,
  });
  confirmPlan(storageDir, t.s.row.task_key);
  scriptedRuntime(async () => {
    const recorded = t.binding.handoff!('the plan');
    recording.open();
    await recorded;
  });
  const started = await t.s.service.start(request);
  await recording.opened;
  const close = t.s.service.close();
  await pause(250);
  handoff.open();
  await close;
  expect(inserted(t.statements, 'plan-handoff')).toHaveLength(1);
  expect(
    inserted(t.statements, 'preempted').filter(([, values]) => values[0] === started.runId),
  ).toEqual([]);
});

function scriptedRuntime(work: () => Promise<void> | AsyncGenerator<unknown>) {
  const stream = vi.fn(async () => ({
    runId: 'segment',
    abort: vi.fn(async () => {}),
    cleanup() {},
    output: {
      fullStream: (async function* () {
        const chunks = work();
        if (Symbol.asyncIterator in chunks) yield* chunks;
        else await chunks;
      })(),
      getFullOutput: async () => ({
        steps: [{ text: 'Done.', toolCalls: [], toolResults: [] }],
        finishReason: 'stop',
        usage: {},
      }),
    },
  }));
  vi.spyOn(runtime, 'createNativeRuntime').mockImplementation(
    () =>
      ({
        agent: { stream },
        mastra: {
          getLogger: () => ({ info() {}, warn() {} }),
          shutdown: async () => {},
        },
      }) as never,
  );
  return stream;
}

const record = {
  state: 'completed',
  project: 'group/project',
  mrIid: 7,
  mrUrl: 'https://gitlab.example.com/group/project/-/merge_requests/7',
};

it('a publication under way finishes before the cut, and the cut run retains no answer', async () => {
  const t = running('coding', { publish: true });
  const inGate = gate();
  const pushed = gate();
  let authorized = false;
  const stream = scriptedRuntime(async () => {
    await t.binding.publication!('group/project', async (beforeRemote) => {
      await beforeRemote('attempt-1');
      inGate.open();
      await pushed.opened;
      return record as never;
    });
    await t.binding.authorize();
    authorized = true;
  });
  const started = await t.s.service.start(request);
  await inGate.opened;
  expect(stream).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ savePerStep: true }),
  );
  expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 1 } });
  const close = t.s.service.close();
  await vi.waitFor(() => expect(inserted(t.statements, 'preempted')).toHaveLength(1));
  await pause(250);
  expect(t.binding.signal.aborted).toBe(false);
  pushed.open();
  await close;
  expect(t.statements.some(([sql]) => sql.includes("SET outcome='confirmed'"))).toBe(true);
  expect(authorized).toBe(true);
  expect(retained(t.statements)).toBe(false);
  expect(t.s.warn).toHaveBeenCalledWith(
    `native run refused run_id=${started.runId} reason=run_preempted`,
  );
});

it('ends a publication when the publish tool returns: the run stops blocking and, once cut, its next tool call is refused', async () => {
  const t = running('coding', { publish: true });
  const published = gate();
  let refusal: unknown;
  scriptedRuntime(async function* () {
    await t.binding.publication!('group/project', async (beforeRemote) => {
      await beforeRemote('attempt-1');
      return record as never;
    });
    yield { type: 'tool-result', payload: { toolCallId: 'call-1', toolName: 'publish' } };
    published.open();
    await vi.waitFor(() => expect(t.binding.signal.aborted).toBe(true));
    refusal = await t.binding.authorize().catch((error: unknown) => error);
  });
  await t.s.service.start(request);
  await published.opened;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 0 } });
  await t.s.service.close();
  expect(refusal).toMatchObject({ code: 'run_preempted' });
});

it.each(['unfenced', 'shutdown'] as const)(
  'holds a publication while the agent is fenced for a deploy (then %s)',
  async (then) => {
    const t = running('coding', { publish: true });
    const held = gate();
    let outcome: unknown;
    scriptedRuntime(async () => {
      t.s.service.fence('1');
      held.open();
      outcome = await t.binding.publication!('group/project', async (beforeRemote) => {
        await beforeRemote('attempt-1');
        return record as never;
      }).catch((error: unknown) => error);
    });
    await t.s.service.start(request);
    await held.opened;
    await pause(300);
    const receipts = () =>
      t.statements.filter(([sql]) => sql.includes('INTO native_agents.publications')).length;
    expect(outcome).toBeUndefined();
    expect(receipts()).toBe(0);
    if (then === 'unfenced') {
      t.s.service.unfence({ force: true });
      await vi.waitFor(() => expect(outcome).toMatchObject({ mrIid: 7 }));
      expect(receipts()).toBe(1);
    }
    await t.s.service.close();
    if (then === 'shutdown') {
      expect(String(outcome)).toMatch(/being updated.*nothing was published/);
      expect(receipts()).toBe(0);
      expect(inserted(t.statements, 'preempted')).toHaveLength(1);
      expect(retained(t.statements)).toBe(false);
    }
  },
);

const PLANNER = '5d0c6a3e-2b1d-4c5e-9a8f-0e1d2c3b4a11';
const busy = async () => {
  throw new CoordinatorError(409, 'task_busy');
};

function recovering(
  cut: Partial<IdentityRow['accepted']>,
  state: {
    owner?: string;
    duplicate?: boolean;
    budget?: () => Promise<void>;
    storageDir?: string;
    reviewActions?: string[];
  } = {},
) {
  const statements: Statement[] = [];
  const admitted: Statement[] = [];
  const send = sent();
  const s = setupSandboxService(
    {
      prepare: async () => undefined,
      ...(state.storageDir ? { storageDir: state.storageDir } : {}),
    },
    {
      send,
      storage: { getStore: async () => undefined },
      codingModel: true,
      options: state.budget ? { budget: state.budget } : {},
      query(sql, values) {
        statements.push([sql, values]);
        if (sql.includes("p.action='preempted'"))
          return { rows: [{ ...row, review_actions: state.reviewActions ?? [] }], rowCount: 1 };
        if (sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id'))
          return state.duplicate
            ? { rows: [{ ...row, run_id: 'continued', owner: 'next' }], rowCount: 1 }
            : none;
        if (sql.startsWith('SELECT * FROM native_agents.requests WHERE run_id')) return null;
        if (sql.includes('count(*)')) return { rows: [{ count: 0, n: 1 }], rowCount: 1 };
        return none;
      },
      clientQuery(sql, values) {
        if (sql.startsWith('INSERT INTO native_agents.requests')) admitted.push([sql, values]);
        if (sql.startsWith('SELECT r.* FROM native_agents.tasks'))
          return { rows: [{ ...row, owner: state.owner ?? row.owner }], rowCount: 1 };
        return null;
      },
    },
  );
  const row: IdentityRow = { ...s.row, accepted: { ...request, phase: 'coding', ...cut } };
  s.services.mockRejectedValue(new Error('end synthetic run'));
  return { s, row, send, statements, admitted };
}

it('finds cut runs by the database clock, and none that got a notice or routed to coding', async () => {
  const t = recovering({});
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  const [cuts, bounds] = t.statements.find(([sql]) => sql.includes("p.action='preempted'"))!;
  expect(bounds).toEqual([]);
  expect(cuts).toContain("p.created_at > now() - interval '6 hours'");
  expect(cuts).toMatch(/'cancel','notice:failure','notice:cancel',\s+'coding-route'/);
});

it('continues a cut run in its thread as the same request, once, and says so in one line', async () => {
  const t = recovering({
    eventId: `plan-handoff:${PLANNER}`,
    retryMessageTs: '1794740012.100003',
    contextThrough: '1794740050.000100',
    changeOf: 'answer-run',
    messageAuthor: { messageTs: request.messageTs, userId: 'U7', pressedBy: 'U1' },
    continuation: 1,
  });
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted).toHaveLength(1);
  const [, values] = t.admitted[0]!;
  expect(values[2]).toBe(`deploy-continue:${RUN}`);
  expect(values[4]).toMatchObject({
    messageTs: request.messageTs,
    userId: 'U1',
    phase: 'coding',
    retryMessageTs: '1794740012.100003',
    contextThrough: '1794740050.000100',
    changeOf: 'answer-run',
    messageAuthor: { messageTs: request.messageTs, userId: 'U7', pressedBy: 'U1' },
    handoffOf: PLANNER,
    continuation: 2,
    text: '',
  });
  expect((values[4] as IdentityRow['accepted']).files).toBeUndefined();
  expect(t.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ runId: RUN, text: 'I was updated and am continuing.' }),
  );
  expect(inserted(t.statements, 'continuation-refused')).toEqual([]);
});

it('says that comments of the cut run may already be on a merge request', async () => {
  const t = recovering(
    {},
    { reviewActions: [`review-comments:ti_1:group/app!7:${'c'.repeat(40)}`] },
  );
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      text: 'I was updated and am continuing. Comments may already be on group/app!7.',
    }),
  );
});

it('a continuation of the run that confirmed the plan itself names that run as the plan’s root', async () => {
  const storageDir = storage();
  const t = recovering({ phase: undefined }, { storageDir });
  confirmPlan(storageDir, t.row.task_key);
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted[0]![1][4]).toMatchObject({ handoffOf: RUN, continuation: 1 });
  expect((t.admitted[0]![1][4] as IdentityRow['accepted']).phase).toBeUndefined();
});

it.each([
  ['a second admission is a duplicate', { duplicate: true }],
  ['the requester’s newer message or stop owns the thread', { owner: 'newer-owner' }],
])('admits nothing and posts nothing when %s', async (_why, state) => {
  const t = recovering({}, state);
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted).toEqual([]);
  expect(t.send).not.toHaveBeenCalled();
  expect(inserted(t.statements, 'continuation-refused')).toEqual([]);
});

it('defers a continuation while the thread is busy, and ends it when the second pass cannot decide it either', async () => {
  const t = recovering({}, { budget: busy });
  await t.s.service.recoverInterrupted();
  expect(t.send).not.toHaveBeenCalled();
  expect(inserted(t.statements, 'continuation-refused')).toEqual([]);
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted).toEqual([]);
  expect(inserted(t.statements, 'continuation-refused')).toHaveLength(1);
});

it.each([
  ['the request was continued three times', { continuation: 3 }, {}, 'continuation_limit'],
  [
    'the budget is used up',
    {},
    {
      budget: async () => {
        throw new CoordinatorError(409, 'channel_budget_exhausted');
      },
    },
    'channel_budget_exhausted',
  ],
])(
  'records a refusal for good when %s, so the failure notice follows',
  async (_why, cut, state, code) => {
    const t = recovering(cut, state);
    await t.s.service.recoverInterrupted();
    await t.s.service.close();
    expect(t.admitted).toEqual([]);
    expect(inserted(t.statements, 'continuation-refused')).toHaveLength(1);
    expect(t.s.warn).toHaveBeenCalledWith(
      `native continuation refused run_id=${RUN} reason=${code}`,
    );
  },
);
