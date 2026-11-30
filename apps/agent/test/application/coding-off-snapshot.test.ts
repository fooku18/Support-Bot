/**
 * With coding off the agent must behave exactly as before coding came back:
 * the same execution policy hash (a changed hash makes pending questions
 * unanswerable), the same instructions and limits. The pinned
 * values were taken on `main` before any coding code returned.
 */
import { createHash } from 'node:crypto';
import { testSelection } from '../model-fixture.js';
import { expect, it } from 'vitest';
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
          status: 'whitelisted',
          trustedBotSender: null,
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
      blockedMembers: [],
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
