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

// The built-in instructions v2 (plans/prompt-v2.md); coding off must reproduce them exactly.
const PINNED = {
  instructions: '01f6b5a4365838e685950b7370844a5546acbe9673545993a511cca26896a062',
  hash: '082a287231ce6f258ba13956e7fe0b593474e6aa1200f7e1ed46fbb4961dbf54',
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

  it('explore: as on main (40 steps / 600 s)', async () => {
    // Taken on main 3ee7f3a (explore, built-in instructions v2); B2 leaves explore unchanged.
    expect(
      await policy('explore', { outputTokens: 6000, maxSteps: 40, timeoutMs: 600000 }, 'explore-1'),
    ).toEqual({
      instructions: 'bf3beff5991b0e89952757d948062296ee16859723c5b06ecb834cde034a55dd',
      hash: '860cd0b2f2ea7554bf594c48c2e4dd7681caf8dc9d3d6c8091a6e29a82c95906',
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
      instructions: '33d6e79f2d28439cfdb0715e4c8a2e2854e41d34ce45a0d82dbf399fd70d223c',
      hash: '03f1393448363bafa2ac5721f7874ab07c311553384bc70217bf9daf2d0d0d31',
    });
  });

  it('sandbox with CODING_PUBLISH=on: its own instructions and execution policy (sandbox-publish-1)', async () => {
    // B3-1: the publication section replaces the no-merge-request ending; off stays as above.
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 80, timeoutMs: 3_600_000 },
        'sandbox-publish-1',
        true,
      ),
    ).toEqual({
      instructions: '6f588effeb3d15ef10064036d0870ebd52a754d72e85fa5a5f05a8a50a8f3003',
      hash: 'e66f57f2dba4cece24d79fc98916429c578000b57ef80221746d48c47ec8f8ac',
    });
  });
});
