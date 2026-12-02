/**
 * The agent service in sandbox mode (handover section 8b, decision 85, and
 * the plan gate): a user's cancel suspends the thread's sandbox only after
 * the cancelled run stopped, as the lifecycle's step and not the run's; a
 * resume (the plan's confirmation) is admitted only for the run's requester
 * and owner; the lifecycle's sweep runs periodically.
 */
import { testModel, testSelection } from '../model-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { compileDocument } from '../../../admin/src/compile.js';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { digest } from '../../src/application/agent-support.js';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import type { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';

const RUN = '7f0c6a3e-2b1d-4c5e-9a8f-0e1d2c3b4a59';
const request: NativeAgentInput = {
  installationId: 'UBOT',
  teamId: 'T1',
  channelId: 'C1',
  rootTs: '1794740012.100003',
  messageTs: '1794740012.100003',
  userId: 'U1',
  eventId: 'EvRequest',
  text: 'Question',
  canonicalText: 'Question',
  authorBotId: null,
};

afterEach(() => vi.useRealTimers());

function setup(extra: Partial<CodingBinding> = {}) {
  const taskKey = buildTaskKey(request);
  const row = {
    run_id: RUN,
    task_key: taskKey,
    owner: 'owner-1',
    accepted: request,
    execution_policy_hash: 'hash',
  };
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.startsWith('SELECT * FROM native_agents.requests WHERE run_id'))
      return { rows: [row], rowCount: 1 };
    if (sql.startsWith('SELECT owner FROM native_agents.tasks'))
      return { rows: [{ owner: row.owner }], rowCount: 1 };
    if (sql.includes("VALUES($1,'cancel',$2)")) return { rows: [], rowCount: 1 };
    throw new Error(`unexpected query: ${sql}`);
  });
  const sandbox = { afterCancel: vi.fn(async () => {}), pass: vi.fn(async () => {}) };
  const coding: CodingBinding = {
    mode: 'sandbox',
    version: 'sandbox-1',
    publish: false,
    sandbox: sandbox as unknown as SandboxRuntime,
    prepare: async () => undefined,
    ...extra,
  };
  const connect = vi.fn();
  const service = createNativeAgentService({
    pool: { options: { max: 10 }, connect, query } as unknown as Pool,
    log: { info() {}, warn() {}, error() {} },
    storage: {} as PostgresStore,
    configuration: async () =>
      deriveCoordinatorConfig(
        compileDocument(1, {
          installations: [
            {
              teamId: 'T1',
              teamName: 'Synthetic',
              botUserId: 'UBOT',
              botId: 'B1',
              trustedBotSenders: [],
            },
          ],
          channels: [{ teamId: 'T1', channelId: 'C1', enabled: true }],
          toolInstances: [],
          channelTools: [],
        } as never),
        {
          modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
          admission: { global: 5, perThread: 1 },
          execution: { maxInferenceInvocations: 4 },
        },
      ),
    authority: vi.fn().mockResolvedValue(undefined),
    bindModel: (selection) => testModel('http://unused', 'synthetic', selection),
    instructions: 'Synthetic',
    services: vi.fn(),
    channelInstructions: async () => '',
    limits: { outputTokens: 100, maxSteps: 2, timeoutMs: 1000 },
    coding,
  });
  return { service, sandbox, connect, queries, workspaceId: digest(taskKey) };
}

it("a user's cancel suspends the thread's sandbox after the run stopped, outside the run", async () => {
  const { service, sandbox, workspaceId } = setup();
  const receipt = await service.cancel(RUN, 'U1', 'owner-1');
  expect(receipt).toMatchObject({ runId: RUN });
  // Tracked work: closing the service waits for it.
  await service.close();
  expect(sandbox.afterCancel).toHaveBeenCalledExactlyOnceWith(workspaceId);
});

it('admits a resume (the plan confirmation) only for the run’s requester and owner', async () => {
  const { service, sandbox, connect } = setup();
  await expect(
    service.resume(RUN, 'UOTHER', 'owner-1', 'call-plan', 'Confirm plan', 'button'),
  ).rejects.toMatchObject({ code: 'stale_or_wrong_owner' });
  await expect(
    service.resume(RUN, 'U1', 'other-owner', 'call-plan', 'Confirm plan', 'reply'),
  ).rejects.toMatchObject({ code: 'stale_or_wrong_owner' });
  // Nothing was admitted: no task lock, no run, no sandbox step.
  expect(connect).not.toHaveBeenCalled();
  expect(sandbox.afterCancel).not.toHaveBeenCalled();
  await service.close();
});

it('runs the sandbox lifecycle’s sweep every minute until the service closes', async () => {
  vi.useFakeTimers();
  const { service, sandbox } = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sandbox.pass).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sandbox.pass).toHaveBeenCalledTimes(2);
  await service.close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sandbox.pass).toHaveBeenCalledTimes(2);
});

it('with publication, each pass hands the task-completion sweep the ready provider and the running threads', async () => {
  vi.useFakeTimers();
  const completeTasks = vi.fn(async () => {});
  const { service, sandbox, workspaceId } = setup({ completeTasks });
  const provider = { kind: 'fake' };
  sandbox.pass.mockImplementation(async (after?: (ready: unknown) => Promise<void>) => {
    await after?.(provider);
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(completeTasks).toHaveBeenCalledOnce();
  const [ready, active] = completeTasks.mock.calls[0] as unknown as [
    unknown,
    (id: string) => boolean,
  ];
  expect(ready).toBe(provider);
  // No run is registered for the thread.
  expect(active(workspaceId)).toBe(false);
  await service.close();
});

it('without publication, the pass gets no task-completion sweep', async () => {
  vi.useFakeTimers();
  const { service, sandbox } = setup();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sandbox.pass).toHaveBeenCalledExactlyOnceWith(undefined);
  await service.close();
});
