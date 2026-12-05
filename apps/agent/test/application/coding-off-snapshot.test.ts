/**
 * With coding off the agent must behave exactly as before coding came back:
 * the same execution policy hash (a changed hash makes pending questions
 * unanswerable), the same instructions and limits. The pinned
 * values were taken on `main` before any coding code returned.
 */
import { createHash } from 'node:crypto';
import { testSelection } from '../model-fixture.js';
import { describe, expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { createNativeAgentAuthority } from '../../src/application/agent-authority.js';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';
import { nativeInstructions } from '../../src/application/instructions.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import type { createNativeAgentStorage } from '../../src/infrastructure/storage/agent-storage.js';

const identity = {
  teamId: 'TTEAM',
  channelId: 'CCHAN',
  userId: 'UTEST',
  installationId: 'TTEAM',
} as IntakeRequest;
const limits = { outputTokens: 6000, maxSteps: 25, timeoutMs: 300000 };

function config() {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
      toolInstances: [
        {
          id: 'ti_1150000000000001',
          teamId: 'TTEAM',
          kind: 'gitlab',
          label: 'GitLab',
          host: 'gitlab.example.com',
          settings: {},
          hasCredential: true,
          credentialVersion: 1,
          status: 'enabled',
        },
        {
          id: 'ti_1150000000000002',
          teamId: 'TTEAM',
          kind: 'codeMode',
          label: 'Code Mode',
          host: null,
          settings: {},
          hasCredential: false,
          credentialVersion: 1,
          status: 'enabled',
        },
      ],
      channelTools: [
        { teamId: 'TTEAM', channelId: 'CCHAN', kind: 'gitlab', instanceId: 'ti_1150000000000001' },
        {
          teamId: 'TTEAM',
          channelId: 'CCHAN',
          kind: 'codeMode',
          instanceId: 'ti_1150000000000002',
        },
      ],
    }),
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 1 },
    },
  );
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

it('pins the answer-only instructions and execution policy with coding disabled', async () => {
  const instructions = nativeInstructions(limits);
  const options = {
    instructions,
    limits,
    channelInstructions: async () => '',
    inputs: {},
  } as unknown as NativeAgentOptions;
  const receipts = {
    stopped: async () => false,
    inputReceipts: async () => [],
  } as unknown as ReturnType<typeof createNativeAgentStorage>;
  const { definition } = createNativeAgentAuthority(options, receipts);
  const result = await definition(identity, config());
  expect({ instructions: sha(instructions), hash: result.hash }).toEqual(PINNED);
});

const PINNED = {
  instructions: '6ba09d5e02c50e1a411f404568dbfd34ba317ad8d206e308d2fd429680dd9f1e',
  hash: 'af0eb1956fe08927dec0abfd36acedd3452130614a78b4c3c0f429552657d9e6',
};

it('gives an explore deployment its own execution policy', async () => {
  const receipts = {
    stopped: async () => false,
    inputReceipts: async () => [],
  } as unknown as ReturnType<typeof createNativeAgentStorage>;
  const options = (coding?: { version: string }) =>
    ({
      instructions: nativeInstructions(limits),
      limits,
      channelInstructions: async () => '',
      inputs: {},
      ...(coding ? { coding } : {}),
    }) as unknown as NativeAgentOptions;
  const off = await createNativeAgentAuthority(options(), receipts).definition(identity, config());
  const explore = await createNativeAgentAuthority(
    options({ version: 'explore-1' }),
    receipts,
  ).definition(identity, config());
  expect(off.hash).toBe(PINNED.hash);
  expect(explore.hash).not.toBe(PINNED.hash);
});

describe('the coding deployments pin their own instructions, limits and execution policy', () => {
  const receipts = {
    stopped: async () => false,
    inputReceipts: async () => [],
  } as unknown as ReturnType<typeof createNativeAgentStorage>;
  const policy = async (
    mode: 'explore' | 'sandbox',
    modeLimits: { outputTokens: number; maxSteps: number; timeoutMs: number },
    version: string,
    publish = false,
  ) => {
    const instructions = nativeInstructions(modeLimits, {
      coding: mode,
      ...(publish ? { publish } : {}),
    });
    const options = {
      instructions,
      limits: modeLimits,
      channelInstructions: async () => '',
      inputs: {},
      coding: { version },
    } as unknown as NativeAgentOptions;
    const { hash } = await createNativeAgentAuthority(options, receipts).definition(
      identity,
      config(),
    );
    return { instructions: sha(instructions), hash };
  };

  it('explore (40 steps / 600 s)', async () => {
    expect(
      await policy('explore', { outputTokens: 6000, maxSteps: 40, timeoutMs: 600000 }, 'explore-1'),
    ).toEqual({
      instructions: '1fdea5d87b60ebaf78ce60abbf4e21aa78c3bc6554bbd8464dea761d27d10d5f',
      hash: 'e001801219fe9afea59d5b6d4acc29bbad5d53e2e6bbb9a130bac9f54b508976',
    });
  });

  it('sandbox: 80 steps / 3600 s and the sandbox instructions', async () => {
    // B3 changed the sandbox instructions (B2-R7-01: a confirmed plan and the routing rule).
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 80, timeoutMs: 3_600_000 },
        'sandbox-1',
      ),
    ).toEqual({
      instructions: '62d8c0a78f8246e210e332cf8bea77af09f5dd955f048533913ddefefb5cbff7',
      hash: 'ed34bc0dfba5b6822fcaf7c90a18cb31a882eb3fe8e17dea51aa0aeec19e425a',
    });
  });

  it('sandbox with CODING_PUBLISH=on: its own instructions and execution policy (sandbox-publish-2)', async () => {
    // B3-1: the publication section replaces the no-merge-request ending; off stays as above.
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 80, timeoutMs: 3_600_000 },
        'sandbox-publish-2',
        true,
      ),
    ).toEqual({
      instructions: '6c20446ce2efa4be6ba0bf99d5c9bf3391a778399130cfdf3240989ecea48e8b',
      hash: 'b301dfd50c36fdb632bab47179a5a64c638c9409200d42d4329217479e8efa04',
    });
  });
});
