/**
 * The execution policy hash: a changed hash makes pending questions
 * unanswerable, so it must stay the same for the same definition and change
 * with the instructions, the limits and the coding deployment.
 */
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

const receipts = {
  stopped: async () => false,
  inputReceipts: async () => [],
} as unknown as ReturnType<typeof createNativeAgentStorage>;

async function policy(
  definition: { instructions?: string; limits?: typeof limits; coding?: { version: string } } = {},
  readOnly = false,
  extra: Partial<IntakeRequest> = {},
) {
  const options = {
    instructions: definition.instructions ?? nativeInstructions(limits),
    limits: definition.limits ?? limits,
    channelInstructions: async () => '',
    inputs: {},
    ...(definition.coding ? { coding: definition.coding } : {}),
  } as unknown as NativeAgentOptions;
  return (
    await createNativeAgentAuthority(options, receipts).definition(
      { ...identity, ...(readOnly ? { readOnly: true } : {}), ...extra } as IntakeRequest,
      config(),
    )
  ).hash;
}

it('gives the same definition the same execution policy hash', async () => {
  expect(await policy()).toBe(await policy());
});

it('keeps the hash of a known definition, so accepted runs stay answerable', async () => {
  expect(await policy({ instructions: 'Synthetic instructions.' })).toBe(
    'e629119bd770d0ed04550fdbd4c3f319e289d0445458e6ee020bb147006c7d25',
  );
  expect(
    await policy({ instructions: 'Synthetic instructions.', coding: { version: 'synthetic-1' } }),
  ).toBe('63f6eb90d3ff35691a9d2380e0344d2b48d57fc68dd96e9e3e8ee6e8ccab1ea9');
});

it('changes the hash with the instructions, the limits and the coding deployment', async () => {
  const hashes = await Promise.all(
    [
      {},
      { instructions: nativeInstructions(limits, { coding: 'explore' }) },
      { limits: { ...limits, maxSteps: 26 } },
      { limits: { ...limits, timeoutMs: 300001 } },
      { limits: { ...limits, outputTokens: 6001 } },
      { coding: { version: 'explore-1' } },
      { coding: { version: 'explore-2' } },
    ].map((definition) => policy(definition)),
  );
  expect(new Set(hashes).size).toBe(hashes.length);
});

it('gives a mention run its own hash, which changed with its tools (no repository acquisition)', async () => {
  const mention = {
    eventId: 'gitlab-note:0123456789abcdef:99',
    mention: {
      host: 'gitlab.example.com',
      projectId: 42,
      mrIid: 3,
      noteId: 99,
      discussionId: 'd'.repeat(40),
      userId: 7,
      username: 'dev',
      assignmentId: 'ti_1150000000000001',
      targetBranch: 'main',
    },
  } as unknown as Partial<IntakeRequest>;
  const coding = { instructions: 'Synthetic instructions.', coding: { version: 'synthetic-1' } };
  const hash = await policy(coding, false, mention);
  expect(hash).not.toBe(await policy(coding));
  expect(hash).toBe('9e572e84058ffb917c888a9a5e53132e22880a13aed3dfe3eb84822e1f62fbf1');
});

it('hashes read-only authority even when both instruction sets are identical', async () => {
  expect(await policy({}, true)).not.toBe(await policy());
});
