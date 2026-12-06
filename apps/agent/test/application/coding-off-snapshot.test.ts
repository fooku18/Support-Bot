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

  it('explore: as on main (40 steps / 600 s)', async () => {
    // Taken on main 3ee7f3a (explore, built-in instructions v2); B2 leaves explore unchanged.
    expect(
      await policy('explore', { outputTokens: 6000, maxSteps: 40, timeoutMs: 600000 }, 'explore-1'),
    ).toEqual({
      instructions: 'a4ad112247b7281e78afb6fe041c20539651f9394471e353b1c15c5f9716cb57',
      hash: 'f192eeb818f6c495a33282c0b975933652a49388aebdba05a6f8003a70c79fa5',
    });
  });

  it('sandbox: 150 steps / 3600 s and the sandbox instructions', async () => {
    // B3 changed the sandbox instructions (B2-R7-01: a confirmed plan and the routing rule);
    // -2: the acceptance case, its tool and the early route to the coding model.
    // plans/coding-repo-context.md: 150 steps and the rule-file line.
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 150, timeoutMs: 3_600_000 },
        'sandbox-3',
      ),
    ).toEqual({
      instructions: '75efd41ba33719b7521e37f9f1bfd54da7f7a6395bf096a8e4deb99c814d07e4',
      hash: '17634ddc22e36ec4e2e806ee2e5c18e90cb029b8f29a638b6b19e2d52fc1d33c',
    });
  });

  it('sandbox with CODING_PUBLISH=on: its own instructions and execution policy (sandbox-publish-6)', async () => {
    // B3-1: the publication section replaces the no-merge-request ending; off stays as above.
    // Publication always watches its pipelines (-3: the publish tool's watch line);
    // -4: the acceptance case gates publication and attaches its recordings;
    // -5: the title rule, the verification section and pre-existing failures.
    expect(
      await policy(
        'sandbox',
        { outputTokens: 6000, maxSteps: 150, timeoutMs: 3_600_000 },
        'sandbox-publish-6',
        true,
      ),
    ).toEqual({
      instructions: '5decb1258951c86c63e039eff297cfb4b28fef3398f33a508522639fedc8146c',
      hash: '2d18680e7ab2d548b614984c0879ad0b1444d1685b448842ac5544b0a2cce5c8',
    });
  });
});
