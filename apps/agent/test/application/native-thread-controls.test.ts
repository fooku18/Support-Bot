/**
 * Request controls (`cancel`, `continue`, `status`) from another participant
 * in the thread: their Slack authority comes from their own control message,
 * never from the requester's message, whose author Slack confirms as the
 * requester.
 */
import { testModel } from '../model-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { testConfig } from '../config-fixture.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';
import { sourceAuthor } from '../../src/contracts/message-author.js';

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

function setup(
  pending?: { toolName: 'ask_user' | 'propose_plan' },
  accepted: NativeAgentInput = request,
) {
  const taskKey = buildTaskKey(request);
  const row = {
    run_id: 'run-1',
    task_key: taskKey,
    owner: 'owner-1',
    accepted,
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
      testConfig({
        teamId: 'T1',
        channelId: 'C1',
        installation: {
          botId: 'B1',
          trustedBotSenders: [{ botId: 'BSENDER', channelIds: ['C1'] }],
        },
        admission: { global: 5, perThread: 1 },
        maxInferenceInvocations: 4,
      }),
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

describe("on the run of a teammate's Create MR press", () => {
  // U1 wrote the message, U2 pressed; the adapter compares the message's
  // author with `sourceAuthor` of the identity it gets.
  const pressed: NativeAgentInput = {
    ...request,
    userId: 'U2',
    authorBotId: null,
    messageAuthor: { messageTs: request.messageTs, userId: 'U1', pressedBy: 'U2' },
  };
  const authors: Record<string, string> = {
    [request.messageTs]: 'U1',
    '1794740099.100009': 'U3',
  };
  const checked = () => {
    const t = setup(undefined, pressed);
    t.authority.mockImplementation(async (identity: NativeAgentInput) => {
      if (authors[identity.messageTs] !== sourceAuthor(identity))
        throw new Error('source author changed');
    });
    return t;
  };

  it.each(['task.read', 'task.cancel', 'task.steer'] as const)(
    "authorizes a third person's %s from their own message only",
    async (action) => {
      const third = { ...control, userId: 'U3' };
      expect(await checked().service.thread(third, true, action)).toMatchObject({
        requester: false,
        requesterId: 'U2',
      });
      await expect(
        checked().service.thread({ ...third, messageTs: request.messageTs }, true, action),
      ).rejects.toThrow('source author changed');
    },
  );

  it("refuses a third person's stop that names the original message", async () => {
    // A reply's request, so its message can be a control message at all.
    const rootTs = '1794740000.000001';
    const t = setup(undefined, { ...pressed, rootTs });
    t.authority.mockImplementation(async (identity: NativeAgentInput) => {
      if (authors[identity.messageTs] !== sourceAuthor(identity))
        throw new Error('source author changed');
    });
    await expect(
      t.service.stopThread({ ...control, rootTs, userId: 'U3', messageTs: request.messageTs }),
    ).rejects.toThrow('source author changed');
    // The run's own identity passed; only the third person's was refused.
    expect(t.authority.mock.calls.map(([i]) => i.userId)).toEqual(['U2', 'U3']);
  });
});

it('names the tool of a pending plan question only, for the explicit-mention confirmation', async () => {
  const plan = await setup({ toolName: 'propose_plan' }).service.thread(request);
  expect(plan).toMatchObject({ question: 'tool-1', questionTool: 'propose_plan' });
  // An ask_user question's thread state is unchanged: no tool named.
  const ask = await setup({ toolName: 'ask_user' }).service.thread(request);
  expect(ask.question).toBe('tool-1');
  expect(ask).not.toHaveProperty('questionTool');
});
