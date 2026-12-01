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
          trustedBotSender: null,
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

it('keeps the answer-only execution policy, instructions and limits of main', async () => {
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

// Taken on main 81f0980 (answer-only); coding off must reproduce them exactly.
const PINNED = {
  instructions: '1348e62607fc33baba109ceaa7c8bdb3152f68c772a6ff31fac8cd096b192943',
  hash: '2db0731fc7bc8d90f0b318610ec0b048df24d6ca614a02e348141a8dd8d22274',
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
  ) => {
    const instructions = nativeInstructions(modeLimits, { coding: mode });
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

  it('explore: as on main (40 steps / 600 s)', async () => {
    // Instructions taken on main 57c9a56 (explore); B2 leaves explore unchanged.
    expect(
      await policy('explore', { outputTokens: 6000, maxSteps: 40, timeoutMs: 600000 }, 'explore-1'),
    ).toEqual({
      instructions: 'e1641aa1afa1dc31b6ba8b472fde394787fb3eab3ae04b4ce6ae8f1e079d769a',
      hash: 'c13e4b2859ce81aea279f4fdc8ff0b2eedbf9db75efa49618619c0175abc6127',
    });
  });

  it('sandbox: 80 steps / 3600 s and the sandbox instructions', async () => {
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 80, timeoutMs: 3_600_000 },
        'sandbox-1',
      ),
    ).toEqual({
      instructions: '884d886220dddeca50304c1ce3ee9ad4ce3b49c35589b48f0661e649ce4c08a0',
      hash: '39231af4ca3856421551ed4b55f463cb2de35a1e21db261f1dd9dd8b52c8abf0',
    });
  });
});
