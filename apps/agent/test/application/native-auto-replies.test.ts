import { testModel, testSelection } from '../model-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { PostgresStore } from '@mastra/pg';
import { compileDocument } from '../../../admin/src/compile.js';
import { createNativeAgentService } from '../../src/application/agent-service.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';

function setup() {
  let autoReplies = false;
  let newThreads = false;
  let revoked = false;
  let version = 0;
  const connect = vi.fn().mockRejectedValue(new Error('admission reached'));
  const pool = {
    options: { max: 10 },
    connect,
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  } as unknown as Pool;
  const authority = vi.fn().mockResolvedValue(undefined);
  const services = vi.fn();
  const configuration = async () =>
    deriveCoordinatorConfig(
      compileDocument(++version, {
        installations: [
          {
            teamId: 'T1',
            teamName: 'Synthetic',
            botUserId: 'UBOT',
            botId: 'B1',
            trustedBotSenders: [{ botId: 'BDATADOG', channelIds: ['C1'] }],
          },
        ],
        channels: [{ teamId: 'T1', channelId: 'C1', enabled: !revoked }],
        toolInstances: [],
        channelTools: [],
        replySettings: [{ teamId: 'T1', channelId: 'C1', autoReplies }],
        newThreadChannels: newThreads ? [{ teamId: 'T1', channelId: 'C1' }] : [],
      }),
      {
        modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
        admission: { global: 5, perThread: 1 },
        execution: { maxInferenceInvocations: 4 },
      },
    );
  const service = createNativeAgentService({
    pool,
    log: { info() {}, warn() {}, error() {} },
    storage: {} as PostgresStore,
    configuration,
    authority,
    bindModel: (selection) => testModel('http://unused', 'synthetic', selection),
    instructions: 'Synthetic',
    services,
    channelInstructions: async () => '',
    limits: { outputTokens: 100, maxSteps: 2, timeoutMs: 1000 },
  });
  const input = {
    installationId: 'UBOT',
    teamId: 'T1',
    channelId: 'C1',
    rootTs: '1794740012.100003',
    messageTs: '1794740013.100004',
    userId: 'U1',
    eventId: 'EvReply',
    text: 'Follow up',
    canonicalText: 'Follow up',
    authorBotId: null,
  };
  return {
    service,
    input,
    connect,
    services,
    authority,
    setEnabled: (enabled: boolean) => {
      autoReplies = enabled;
    },
    setNewThreads: (enabled: boolean) => {
      newThreads = enabled;
    },
    revoke: () => {
      revoked = true;
    },
  };
}

describe('native automatic reply admission reads current channel settings', () => {
  it('refuses a disabled automatic reply before a task lease, durable request or model call', async () => {
    const { service, input, connect, services, authority } = setup();
    await expect(service.followup(input, 'previous-owner')).rejects.toThrow(
      'automatic_replies_disabled',
    );
    expect(authority).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
    expect(services).not.toHaveBeenCalled();
    await service.close();
  });

  it('reads a toggle afresh for each automatic reply while explicit mentions still reach admission', async () => {
    const { service, input, connect, setEnabled } = setup();
    setEnabled(true);
    await expect(service.followup(input, 'previous-owner')).rejects.toThrow('admission reached');
    setEnabled(false);
    await expect(service.followup(input, 'previous-owner')).rejects.toThrow(
      'automatic_replies_disabled',
    );
    await expect(service.start({ ...input, eventId: 'EvMention' })).rejects.toThrow(
      'admission reached',
    );
    expect(connect).toHaveBeenCalledTimes(2);
    await service.close();
  });

  it('retains current policy checks before considering the automatic reply preference', async () => {
    const { service, input, revoke, connect } = setup();
    revoke();
    await expect(service.followup(input, 'previous-owner')).rejects.toThrow(
      'authorization_revoked',
    );
    expect(connect).not.toHaveBeenCalled();
    await service.close();
  });
});

describe('native new-thread admission reads current channel settings', () => {
  const root = <T extends { messageTs: string }>(input: T) => ({
    ...input,
    rootTs: input.messageTs,
    eventId: 'EvRoot',
  });

  it('refuses an unmentioned new thread while the channel setting is off, before a task lease', async () => {
    const { service, input, connect, authority } = setup();
    await expect(service.start(root(input), true)).rejects.toThrow('new_threads_disabled');
    expect(authority).toHaveBeenCalledOnce();
    expect(connect).not.toHaveBeenCalled();
    await service.close();
  });

  it('admits a top-level message once the setting is on, never a thread reply', async () => {
    const { service, input, connect, setNewThreads } = setup();
    setNewThreads(true);
    await expect(service.start(root(input), true)).rejects.toThrow('admission reached');
    await expect(service.start({ ...input, eventId: 'EvReply2' }, true)).rejects.toThrow(
      'new_threads_disabled',
    );
    expect(connect).toHaveBeenCalledOnce();
    await service.close();
  });

  it('admits a trusted bot without a bot user under its bot ID, never a bare bot ID', async () => {
    const { service, input, connect, setNewThreads } = setup();
    setNewThreads(true);
    const alert = root({ ...input, userId: 'BDATADOG', authorBotId: 'BDATADOG' });
    await expect(service.start(alert, true)).rejects.toThrow('admission reached');
    await expect(service.start({ ...alert, authorBotId: null }, true)).rejects.toThrow(
      'invalid_input',
    );
    await expect(
      service.start({ ...alert, userId: 'BOTHER', authorBotId: 'BOTHER' }, true),
    ).rejects.toThrow('origin_revoked');
    expect(connect).toHaveBeenCalledOnce();
    await service.close();
  });

  it('keeps current policy checks for new threads', async () => {
    const { service, input, connect, setNewThreads, revoke } = setup();
    setNewThreads(true);
    revoke();
    await expect(service.start(root(input), true)).rejects.toThrow('authorization_revoked');
    expect(connect).not.toHaveBeenCalled();
    await service.close();
  });
});
