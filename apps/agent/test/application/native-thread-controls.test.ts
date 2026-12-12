/**
 * Request controls (`cancel`, `continue`, `status`) from another participant
 * in the thread: their Slack authority comes from their own control message,
 * never from the requester's message, whose author Slack confirms as the
 * requester.
 */
import { testModel, testSelection } from '../model-fixture.js';
import { expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { compileDocument } from '../../../admin/src/compile.js';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';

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
  authorBotId: 'BSENDER',
};

function setup(pending?: { toolName: 'ask_user' | 'propose_plan' }) {
  const taskKey = buildTaskKey(request);
  const row = {
    run_id: 'run-1',
    task_key: taskKey,
    owner: 'owner-1',
    accepted: request,
    execution_policy_hash: 'hash',
  };
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM native_agents.tasks t JOIN')) return { rows: [row], rowCount: 1 };
    if (sql.startsWith('SELECT owner FROM native_agents.tasks'))
      return { rows: [{ owner: row.owner }], rowCount: 1 };
    if (sql.startsWith('SELECT 1 FROM native_agents.thread_state'))
      return { rows: [], rowCount: 0 };
    if (sql.includes('native_agents.deliveries'))
      return pending ? { rows: [], rowCount: 0 } : { rows: [{}], rowCount: 1 };
    if (pending && sql.includes('FROM native_agents.actions'))
      return { rows: [{ action: 'notice:question:tool-1' }], rowCount: 1 };
    throw new Error(`unexpected query: ${sql}`);
  });
  const authority = vi.fn().mockResolvedValue(undefined);
  const service = createNativeAgentService({
    pool: { options: { max: 10 }, connect: vi.fn(), query } as unknown as Pool,
    log: { info() {}, warn() {}, error() {} },
    storage: (pending ? suspendedStorage(pending.toolName) : {}) as PostgresStore,
    configuration: async () =>
      deriveCoordinatorConfig(
        compileDocument(1, {
          installations: [
            {
              teamId: 'T1',
              teamName: 'Synthetic',
              botUserId: 'UBOT',
              botId: 'B1',
              trustedBotSenders: [{ botId: 'BSENDER', channelIds: ['C1'] }],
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
    authority,
    bindModel: (selection) => testModel('http://unused', 'synthetic', selection),
    instructions: 'Synthetic',
    services: vi.fn(),
    channelInstructions: async () => '',
    limits: { outputTokens: 100, maxSteps: 2, timeoutMs: 1000 },
  });
  return { service, authority };
}

/** A run suspended on a question whose notice was posted, as framework storage keeps it. */
function suspendedStorage(toolName: string) {
  const snapshot = {
    status: 'suspended',
    context: {
      'durable-agentic-execution': {
        status: 'suspended',
        suspendPayload: {
          type: 'suspension',
          toolName,
          toolCallId: 'tool-1',
          toolCallSuspended: { question: 'Which one?' },
        },
      },
    },
  };
  return {
    getStore: async () => ({ getWorkflowRunById: async () => ({ snapshot }) }),
  };
}

const control = {
  ...request,
  messageTs: '1794740099.100009',
  userId: 'U2',
  eventId: 'EvControl',
  text: 'status',
  canonicalText: 'status',
  authorBotId: null,
};

it.each(['task.read', 'task.cancel', 'task.steer'] as const)(
  'authorizes a participant %s from their own control message',
  async (action) => {
    const { service, authority } = setup();
    const state = await service.thread(control, true, action);
    expect(state).toMatchObject({ runId: 'run-1', requester: false, requesterId: 'U1' });
    expect(authority.mock.calls.map(([i]) => [i.userId, i.messageTs, i.authorBotId])).toEqual([
      ['U1', request.messageTs, 'BSENDER'],
      ['U2', control.messageTs, null],
    ]);
  },
);

it('authorizes the requester once, from the request message', async () => {
  const { service, authority } = setup();
  await service.thread({ ...control, userId: 'U1', authorBotId: 'BSENDER' }, true, 'task.read');
  expect(authority).toHaveBeenCalledOnce();
  expect(authority.mock.calls[0]![0]).toMatchObject({ userId: 'U1', messageTs: request.messageTs });
});

it('refuses a participant control without its message', async () => {
  const { service, authority } = setup();
  await expect(
    service.thread({ ...control, messageTs: undefined } as never, true, 'task.read'),
  ).rejects.toMatchObject({ code: 'control_message_required' });
  expect(authority).toHaveBeenCalledOnce();
});

it('names the tool of a pending plan question only, for the explicit-mention confirmation', async () => {
  const plan = await setup({ toolName: 'propose_plan' }).service.thread(request);
  expect(plan).toMatchObject({ question: 'tool-1', questionTool: 'propose_plan' });
  // An ask_user question's thread state is unchanged: no tool named.
  const ask = await setup({ toolName: 'ask_user' }).service.thread(request);
  expect(ask.question).toBe('tool-1');
  expect(ask).not.toHaveProperty('questionTool');
});
