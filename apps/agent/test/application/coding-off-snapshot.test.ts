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

it('keeps the answer-only execution policy, instructions and limits pinned for repository discovery', async () => {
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
  instructions: '1c87eb11362740ba0ca7bdbfa84ff619c16a95e7938dbdac57517416c24f6aa7',
  hash: '9fc04347dbc19d0deb0804122a72dbab050ea1edc7d771a2b5abd9098cd03147',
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
      instructions: '91234e16a39134ff8fbbadc329b0ed4bf0cb5da2f3dc6ff766fc2e78c4eca12e',
      hash: '9cc7b8fc3a3ebe112ca0fc205f1f355ac418c891e730e6299e457fc4963c9d48',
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
      instructions: '146d74769984654937e352d0d9b2be4fa5331b47771c4a85fd702daa8e6f34ff',
      hash: '5fb26dc42a110837b2a2c2deb3115e54e40dc703c12ff54412a896323e05133f',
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
      instructions: 'de2d484de52cb7f91f1007ea713017ab581b2d2580f46db8b6628b690fdca52d',
      hash: 'd0c6202d4218f4df6fb5625eec3a40f4216041ef0f49e5afb3dd6dcef6b5dcd2',
    });
  });
});
