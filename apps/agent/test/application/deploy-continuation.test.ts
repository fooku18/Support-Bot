import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/application/agent-support.js';
import { CoordinatorError } from '../../src/application/errors.js';
import type { IdentityRow, NativeAgentSender } from '../../src/application/agent-options.js';
import { ConfigUnavailable } from '../../src/contracts/config-unavailable.js';
import { recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';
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
const none = { rows: [], rowCount: 0 };

function running(
  phase: 'coding' | undefined,
  extra: { publish?: boolean; budget?: () => Promise<void> } = {},
) {
  const statements: Statement[] = [];
  let owner = '';
  const s = setupSandboxService(
    { prepare: async () => ({}) as never, publish: extra.publish ?? false },
    {
      send: sent(),
      storage: { getStore: async () => undefined },
      codingModel: true,
      gitlab: () => true,
      options: extra.budget ? { budget: extra.budget } : {},
      query(sql, values) {
        statements.push([sql, values]);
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
  let bound!: (options: Binding) => void;
  const binding = new Promise<Binding>((resolve) => {
    bound = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { s, statements, binding, bound, release, released };
}

it('records the cut of a coding run before it aborts it, and closes without waiting for the run', async () => {
  const t = running('coding');
  let signal!: AbortSignal;
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
    signal = options.signal;
    signal.addEventListener('abort', () => t.statements.push(['ABORT', []]));
    return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
  });
  scriptedRuntime(
    () =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  );
  const started = await t.s.service.start(request);
  expect(await t.s.service.operations()).toMatchObject({
    active: [started.runId],
    blocking: { runs: 0, channelRuns: 0, admissions: 0, deliveries: 0 },
  });
  await t.s.service.close();
  expect(signal.aborted).toBe(true);
  const order = t.statements.map(([sql, values]) => (sql === 'ABORT' ? sql : values[1]));
  expect(order.indexOf('preempted')).toBeGreaterThan(-1);
  expect(order.indexOf('preempted')).toBeLessThan(order.indexOf('ABORT'));
  expect(inserted(t.statements, 'preempted')[0]![1]).toEqual([started.runId, 'preempted', 'U1']);
  expect(t.statements.some(([sql]) => sql.includes('native_agents.deliveries VALUES'))).toBe(false);
});

it('cuts a run that is still preparing only once its request is in the conversation', async () => {
  const t = running('coding');
  let signal!: AbortSignal;
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
    signal = options.signal;
    t.bound(options);
    await t.released;
    return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
  });
  scriptedRuntime(
    () =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  );
  const starting = t.s.service.start(request);
  await t.binding;
  const close = t.s.service.close();
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(inserted(t.statements, 'preempted')).toEqual([]);
  expect(signal.aborted).toBe(false);
  t.release();
  await close;
  await starting;
  expect(inserted(t.statements, 'preempted')).toHaveLength(1);
  expect(signal.aborted).toBe(true);
});

it('reports a request that is accepted but not yet running as blocking', async () => {
  let prepared!: () => void;
  let preparing!: () => void;
  const reached = new Promise<void>((resolve) => {
    preparing = resolve;
  });
  const t = running(undefined, {
    budget: () => {
      preparing();
      return new Promise((resolve) => {
        prepared = resolve;
      });
    },
  });
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async () => {
    throw new Error('end synthetic binding');
  });
  const starting = t.s.service.start(request);
  await reached;
  expect(await t.s.service.operations()).toMatchObject({
    active: [],
    blocking: { runs: 0, admissions: 1 },
  });
  prepared();
  await starting;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { admissions: 0 } });
  await t.s.service.close();
});

it('cuts a run that was admitted before the shutdown and launched after it', async () => {
  let prepared!: () => void;
  let preparing!: () => void;
  const reached = new Promise<void>((resolve) => {
    preparing = resolve;
  });
  const t = running('coding', {
    budget: () => {
      preparing();
      return new Promise((resolve) => {
        prepared = resolve;
      });
    },
  });
  let signal!: AbortSignal;
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
    signal = options.signal;
    return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
  });
  scriptedRuntime(
    () =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  );
  const starting = t.s.service.start(request);
  await reached;
  expect((await t.s.service.operations()).active).toEqual([]);
  const close = t.s.service.close();
  prepared();
  await close;
  await starting;
  expect(inserted(t.statements, 'preempted')).toHaveLength(1);
  expect(signal.aborted).toBe(true);
});

it('lets an answer run finish: a shutdown cuts only coding and planning runs', async () => {
  const t = running(undefined);
  let signal!: AbortSignal;
  vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
    signal = options.signal;
    t.bound(options);
    await t.released;
    throw new Error('end synthetic binding');
  });
  const starting = t.s.service.start(request);
  await t.binding;
  expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 1 } });
  const close = t.s.service.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(signal.aborted).toBe(false);
  expect(inserted(t.statements, 'preempted')).toEqual([]);
  t.release();
  await close;
  await starting;
});

function scriptedRuntime(work: () => Promise<void>) {
  const stream = vi.fn(async () => ({
    runId: 'segment',
    abort: vi.fn(async () => {}),
    cleanup() {},
    output: {
      fullStream: (async function* () {
        yield* [];
        await work();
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

it.each([false, true])(
  'a publication under way finishes before the cut, and the cut run retains no answer (shutdown: %s)',
  async (shutdown) => {
    const t = running('coding', { publish: true });
    let signal!: AbortSignal;
    let publication!: NonNullable<Binding['publication']>;
    vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
      signal = options.signal;
      publication = options.publication!;
      return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
    });
    let entered!: () => void;
    const inGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const stream = scriptedRuntime(async () => {
      await publication('group/project', async (beforeRemote) => {
        await beforeRemote('attempt-1');
        entered();
        await t.released;
        return record as never;
      });
    });
    const started = await t.s.service.start(request);
    await inGate;
    expect(stream).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ savePerStep: true }),
    );
    expect(await t.s.service.operations()).toMatchObject({ blocking: { runs: 1 } });
    const close = shutdown ? t.s.service.close() : undefined;
    if (shutdown) {
      await vi.waitFor(() => expect(inserted(t.statements, 'preempted')).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(signal.aborted).toBe(false);
    }
    const retained = () =>
      t.statements.some(([sql]) => sql.includes('native_agents.deliveries VALUES'));
    t.release();
    if (!shutdown) await vi.waitFor(() => expect(retained()).toBe(true));
    await (close ?? t.s.service.close());
    expect(t.statements.some(([sql]) => sql.includes("SET outcome='confirmed'"))).toBe(true);
    expect(retained()).toBe(!shutdown);
    if (shutdown)
      expect(t.s.warn).toHaveBeenCalledWith(
        `native run refused run_id=${started.runId} reason=run_preempted`,
      );
  },
);

it.each(['unfenced', 'shutdown'] as const)(
  'holds a publication while the agent is fenced for a deploy (then %s)',
  async (then) => {
    const t = running('coding', { publish: true });
    let publication!: NonNullable<Binding['publication']>;
    vi.spyOn(sandboxTools, 'createSandboxBinding').mockImplementation(async (options) => {
      publication = options.publication!;
      return { tools: {}, confirmed: () => true, implementing: false, close() {} } as never;
    });
    let outcome: unknown;
    let waiting!: () => void;
    const held = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    scriptedRuntime(async () => {
      t.s.service.fence('1');
      waiting();
      outcome = await publication('group/project', async (beforeRemote) => {
        await beforeRemote('attempt-1');
        return record as never;
      }).catch((error: unknown) => error);
    });
    await t.s.service.start(request);
    await held;
    await new Promise((resolve) => setTimeout(resolve, 300));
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
      expect(t.statements.some(([sql]) => sql.includes('native_agents.deliveries VALUES'))).toBe(
        false,
      );
    }
  },
);

const PLANNER = '5d0c6a3e-2b1d-4c5e-9a8f-0e1d2c3b4a11';

function recovering(
  cut: Partial<IdentityRow['accepted']>,
  state: {
    owner?: string;
    duplicate?: boolean;
    budget?: () => Promise<void>;
    storageDir?: string;
    planned?: boolean;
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
          return state.planned ? none : { rows: [row], rowCount: 1 };
        if (sql.includes("a.action='plan-handoff'"))
          return state.planned ? { rows: [row], rowCount: 1 } : none;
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

it('continues a cut run in its thread as the same request, once, and says so in one line', async () => {
  const t = recovering({
    eventId: `plan-handoff:${PLANNER}`,
    retryMessageTs: '1794740012.100003',
    contextThrough: '1794740050.000100',
    changeOf: 'answer-run',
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

it('a continuation of the run that confirmed the plan itself names that run as the plan’s root', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-'));
  dirs.push(storageDir);
  const t = recovering({ phase: undefined }, { storageDir });
  recordPlanConfirmation(workspacePaths(storageDir, digest(t.row.task_key)), {
    confirmedBy: 'U1',
    confirmedAtMs: 1,
    runId: RUN,
    planSha256: '0'.repeat(64),
    via: 'button',
  });
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted[0]![1][4]).toMatchObject({ handoffOf: RUN, continuation: 1 });
  expect((t.admitted[0]![1][4] as IdentityRow['accepted']).phase).toBeUndefined();
});

it.each([
  ['a second admission is a duplicate', { duplicate: true }],
  ['the requester’s newer message or stop owns the thread', { owner: 'newer-owner' }],
  [
    'the thread is busy for a moment',
    {
      budget: async () => {
        throw new CoordinatorError(409, 'task_busy');
      },
    },
  ],
  [
    'the settings are unavailable for now',
    {
      budget: async () => {
        throw new ConfigUnavailable('CONFIG_TIMEOUT', true);
      },
    },
  ],
])('admits nothing and posts nothing when %s', async (_why, state) => {
  const t = recovering({}, state);
  await t.s.service.recoverInterrupted();
  await t.s.service.close();
  expect(t.admitted).toEqual([]);
  expect(t.send).not.toHaveBeenCalled();
  expect(inserted(t.statements, 'continuation-refused')).toEqual([]);
});

it('ends a continuation that the second pass cannot decide either, so the failure notice follows', async () => {
  const t = recovering(
    {},
    {
      budget: async () => {
        throw new CoordinatorError(409, 'task_busy');
      },
    },
  );
  await t.s.service.recoverInterrupted();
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

it.each([true, false])(
  'starts the coding run of a confirmed plan whose handoff a shutdown refused (plan on the store: %s)',
  async (stored) => {
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'continuation-'));
    dirs.push(storageDir);
    const t = recovering({ phase: 'planning' }, { storageDir, planned: true });
    if (stored)
      recordPlanConfirmation(workspacePaths(storageDir, digest(t.row.task_key)), {
        confirmedBy: 'U1',
        confirmedAtMs: 1,
        runId: RUN,
        planSha256: '0'.repeat(64),
        via: 'button',
        plan: {
          goal: 'Rename the label',
          acceptance: {
            case: 'Label',
            fixture: 'CLI',
            services: [],
            projects: ['group/app'],
            expected: 'the new label',
            interface: 'cli',
            comparison: { applies: false, reason: 'new behavior' },
          },
          changes: [],
          checks: [],
          assumptions: [],
        },
      });
    await t.s.service.recoverInterrupted();
    if (stored) await vi.waitFor(() => expect(t.admitted).toHaveLength(1));
    await t.s.service.close();
    expect(t.admitted.map(([, values]) => values[2])).toEqual(
      stored ? [`plan-handoff:${RUN}`] : [],
    );
    if (stored) expect(t.admitted[0]![1][4]).toMatchObject({ phase: 'coding' });
  },
);
