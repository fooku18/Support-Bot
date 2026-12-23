/**
 * The execution policy hash: a changed hash makes pending questions
 * unanswerable, so it must stay the same for the same definition and change
 * with the instructions, the limits and the coding deployment. A mention
 * run's model gets no Slack channel memory and no channel name, and its
 * input check covers no earlier Slack run's file.
 */
import { expect, it, vi } from 'vitest';
import { testConfig, type TestConfigOptions } from '../config-fixture.js';
import { createNativeAgentAuthority } from '../../src/application/agent-authority.js';
import { modelRequest } from '../../src/application/agent-service.js';
import type { NativeAgentOptions } from '../../src/application/agent-options.js';
import { MENTION_RUN, nativeInstructions } from '../../src/application/instructions.js';
import type { CoordinatorConfig } from '../../src/application/configuration/config.js';
import { testSelection } from '../model-fixture.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import type { createNativeAgentStorage } from '../../src/infrastructure/storage/agent-storage.js';

const identity = {
  teamId: 'TTEAM',
  channelId: 'CCHAN',
  userId: 'UTEST',
  installationId: 'TTEAM',
} as IntakeRequest;
const limits = { outputTokens: 6000, maxSteps: 25, timeoutMs: 300000 };

function config(changes: TestConfigOptions = {}) {
  return testConfig({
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
    maxInferenceInvocations: 1,
    ...changes,
  });
}

const MENTION = {
  host: 'gitlab.example.com',
  projectId: 42,
  mrIid: 3,
  noteId: 99,
  discussionId: 'd'.repeat(40),
  userId: 7,
  username: 'dev',
  assignmentId: 'ti_1150000000000001',
  targetBranch: 'main',
};

const receipts = {
  stopped: async () => false,
  inputReceipts: async () => [],
} as unknown as ReturnType<typeof createNativeAgentStorage>;

type Definition = {
  instructions?: string;
  limits?: typeof limits;
  coding?: { version: string };
  note?: string;
};

function optionsFor(definition: Definition) {
  return {
    instructions: definition.instructions ?? nativeInstructions(limits),
    limits: definition.limits ?? limits,
    channelInstructions: async () => definition.note ?? '',
    inputs: {},
    ...(definition.coding ? { coding: definition.coding } : {}),
  } as unknown as NativeAgentOptions;
}

async function policies(
  definition: Definition = {},
  readOnly = false,
  extra: Partial<IntakeRequest> = {},
  cfg = config(),
) {
  return createNativeAgentAuthority(optionsFor(definition), receipts).definition(
    { ...identity, ...(readOnly ? { readOnly: true } : {}), ...extra } as IntakeRequest,
    cfg,
  );
}

async function policy(...args: Parameters<typeof policies>) {
  return (await policies(...args)).hash;
}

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
      { instructions: nativeInstructions(limits, { coding: 'sandbox' }) },
      { limits: { ...limits, maxSteps: 26 } },
      { limits: { ...limits, timeoutMs: 300001 } },
      { limits: { ...limits, outputTokens: 6001 } },
      { coding: { version: 'synthetic-1' } },
      { coding: { version: 'synthetic-2' } },
    ].map((definition) => policy(definition)),
  );
  expect(new Set(hashes).size).toBe(hashes.length);
});

const channel = { teamId: 'TTEAM', channelId: 'CCHAN' };
const skill = {
  id: 'sk-0000000000000001',
  teamId: 'TTEAM',
  slug: 'deploy-check',
  description: 'Canary checks',
  instructions: 'Verify canary metrics first.',
  scope: 'all_channels' as const,
  enabled: true,
};
const model = testSelection('test', 'synthetic');

it('leaves only the built-in instructions and the channel notes out of the hash for open questions', async () => {
  const base = await policies();
  for (const definition of [{ instructions: 'Another release.' }, { note: 'A new note.' }]) {
    const changed = await policies(definition);
    expect(changed.hash).not.toBe(base.hash);
    expect(changed.answerHash).toBe(base.answerHash);
  }
  const changes: Array<[string, Definition, TestConfigOptions?]> = [
    ['steps', { limits: { ...limits, maxSteps: 26 } }],
    ['timeout', { limits: { ...limits, timeoutMs: 300001 } }],
    ['output tokens', { limits: { ...limits, outputTokens: 6001 } }],
    ['coding version', { coding: { version: 'synthetic-1' } }],
    ['another coding version', { coding: { version: 'synthetic-2' } }],
    ['model', {}, { models: [testSelection('test', 'synthetic-2')] }],
    ['output limit', {}, { models: [{ ...model, maxOutputTokens: 100 }] }],
    ['effort', {}, { effortAssignments: [{ ...channel, effort: 'high' }] }],
    ['tools', {}, { channelTools: [] }],
    ['skills', {}, { skills: [skill] }],
    ['skill body', {}, { skills: [{ ...skill, instructions: 'Verify them last.' }] }],
    ['channel instructions', {}, { promptAssignments: [{ ...channel, text: 'Be brief.' }] }],
    [
      'workspace instructions',
      {},
      { promptAssignments: [{ ...channel, channelId: null, text: 'Be brief.' }] },
    ],
  ];
  const all = await Promise.all(
    changes.map(async ([name, definition, rows]) => ({
      name,
      ...(await policies(definition, false, {}, config(rows))),
    })),
  );
  for (const { name, hash } of all) expect(hash, name).not.toBe(base.hash);
  expect(new Set([base, ...all].map((p) => p.answerHash)).size).toBe(all.length + 1);
});

it.each([
  ['an unchanged definition', {}, undefined, true, true],
  ['another built-in text', { instructions: 'Another release.' }, undefined, true, false],
  ['a new channel note', { note: 'A new note.' }, undefined, true, false],
  ['other limits', { limits: { ...limits, maxSteps: 26 } }, undefined, false, false],
  ['a removed model', {}, 'gone', false, false],
] as Array<[string, Definition, string | undefined, boolean, boolean]>)(
  'answers an open question after %s by its recorded hash, or strictly without one',
  async (_name, definition, modelKey, recorded, legacy) => {
    const accepted = await policies();
    const cfg: CoordinatorConfig = config(
      modelKey ? { modelAssignments: [{ ...channel, modelKey }] } : {},
    );
    const run = { accepted: identity, execution_policy_hash: accepted.hash };
    const current = (answerHash?: string) =>
      createNativeAgentAuthority(optionsFor(definition), {
        ...receipts,
        answerPolicy: async () => answerHash,
      }).answerPolicyCurrent(run as never, cfg);
    expect(await current(accepted.answerHash)).toBe(recorded);
    expect(await current()).toBe(legacy);
  },
);

it('gives a mention run its own hash, which changed with its tools (no repository acquisition) and its instructions', async () => {
  const mention = {
    eventId: 'gitlab-note:0123456789abcdef:99',
    mention: MENTION,
  } as unknown as Partial<IntakeRequest>;
  const coding = { instructions: 'Synthetic instructions.', coding: { version: 'synthetic-1' } };
  const hash = await policy(coding, false, mention);
  expect(hash).not.toBe(await policy(coding));
  expect(hash).toBe('31c1b7756c169f0f5a0e9ed14d1bbbc526f4f85ac3ead884b5337e3b4f01c46e');
});

it("gives a mention run's model no Slack channel memory, channel name or requester", async () => {
  const MEMORY = 'SLACK_ONLY_MEMORY_SENTINEL';
  const options = {
    instructions: 'Synthetic instructions.',
    limits,
    channelInstructions: async () => MEMORY,
    inputs: {},
    coding: { version: 'synthetic-1' },
  } as unknown as NativeAgentOptions;
  const authority = createNativeAgentAuthority(options, receipts);
  const ordinary = await authority.definition(identity, config());
  expect(ordinary.instructions).toContain(MEMORY);
  const mention = await authority.definition(
    { ...identity, mention: MENTION } as unknown as IntakeRequest,
    config(),
  );
  expect(mention.instructions).not.toContain(MEMORY);
  expect(mention.instructions).toContain('Synthetic instructions.');
  const now = new Date('2026-12-02T09:45Z');
  const NAME = 'slack-only-channel-sentinel';
  expect(modelRequest('Rename it.', NAME, 'U0123456789', false, now)).toBe(
    `Slack channel: #${NAME}. Requester: <@U0123456789>. Current time: 2026-12-02T09:45Z.\n\nRename it.`,
  );
  const topic = { status: 'set', text: 'SLACK_ONLY_TOPIC_SENTINEL' } as const;
  expect(modelRequest('Rename it.', NAME, 'U0123456789', false, now, undefined, topic)).toContain(
    topic.text,
  );
  for (const read of [undefined, topic, { status: 'unavailable' } as const])
    expect(modelRequest('Rename it.', NAME, 'U0123456789', true, now, undefined, read)).toBe(
      'Current time: 2026-12-02T09:45Z.\n\nRename it.',
    );
});

it("tells a mention run's model that the comment approves the run, not a plan", async () => {
  const options = {
    instructions: 'Synthetic instructions.',
    limits,
    channelInstructions: async () => '',
    inputs: {},
    coding: { version: 'synthetic-1' },
  } as unknown as NativeAgentOptions;
  const authority = createNativeAgentAuthority(options, receipts);
  const ordinary = await authority.definition(identity, config());
  const mention = await authority.definition(
    { ...identity, mention: MENTION } as unknown as IntakeRequest,
    config(),
  );
  expect(ordinary.instructions).not.toContain(MENTION_RUN);
  expect(mention.instructions).toContain(`Synthetic instructions.\n\n${MENTION_RUN}`);
  expect(MENTION_RUN).toContain('The comment is the approval for this one run');
  expect(MENTION_RUN).toContain('supersedes the Plan first steps');
});

it('hashes read-only authority even when both instruction sets are identical', async () => {
  expect(await policy({}, true)).not.toBe(await policy());
});

it("checks a mention run's own inputs, not a file an earlier Slack run of the thread used", async () => {
  // The earlier Slack run's file was deleted since: its source check fails.
  const deleted = new Error('input_source_deleted');
  const check = vi.fn(async () => {
    throw deleted;
  });
  const scopes: boolean[] = [];
  const storage = {
    stopped: async () => false,
    inputReceipts: async (_r: unknown, ownRun = false) => {
      scopes.push(ownRun);
      // The task's receipts hold the Slack run's file; the mention run's own hold none.
      return ownRun
        ? []
        : [
            {
              identity: {
                installationId: 'UBOT',
                teamId: 'TTEAM',
                channelId: 'CCHAN',
                rootTs: '1700000000.000100',
                messageTs: '1700000000.000100',
                userId: 'UTEST',
                authorBotId: null,
              },
              file: { id: 'F0000000001', sourceTs: '1700000000.000100', revision: 1 },
              sha256: 'a'.repeat(64),
            },
          ];
    },
  } as unknown as ReturnType<typeof createNativeAgentStorage>;
  const authorityCheck = vi.fn(async (_identity: unknown, _step?: boolean) => {});
  const options = {
    instructions: 'Synthetic instructions.',
    limits,
    pool: { query: async () => ({ rows: [{ owner: 'OWNER' }] }) },
    configuration: async () => config(),
    authority: authorityCheck,
    inputs: { check },
    coding: { version: 'synthetic-1' },
  } as unknown as NativeAgentOptions;
  const authority = createNativeAgentAuthority(options, storage);
  const slackRun = {
    run_id: '00000000-0000-4000-8000-000000000001',
    task_key: 'v1:TTEAM:TTEAM:CCHAN:1700000000.000100',
    owner: 'OWNER',
    accepted: {
      ...identity,
      installationId: 'UBOT',
      rootTs: '1700000000.000100',
      messageTs: '1700000000.000100',
      authorBotId: null,
    },
    execution_policy_hash: '',
  };
  // A Slack run of the thread still checks every file of the task.
  await expect(authority.checkInputs(slackRun as never, AbortSignal.timeout(5000))).rejects.toBe(
    deleted,
  );
  expect(check).toHaveBeenCalledTimes(1);
  // A mention run sees no Slack file: the deleted one does not fail it.
  const mentionRun = {
    ...slackRun,
    run_id: '00000000-0000-4000-8000-000000000002',
    accepted: { ...slackRun.accepted, mention: MENTION },
  };
  await expect(
    authority.checkInputs(mentionRun as never, AbortSignal.timeout(5000)),
  ).resolves.toBeUndefined();
  expect(check).toHaveBeenCalledTimes(1);
  expect(scopes).toEqual([false, true]);
  // Its requester, source message and channel are still checked: the effect
  // boundaries call `authorize`, which asks Slack every time.
  authorityCheck.mockClear();
  await authority.authorize(mentionRun as never, 'task.read');
  expect(authorityCheck).toHaveBeenCalledTimes(1);
  authorityCheck.mockClear();
  await authority.authorize(slackRun as never, 'task.start', undefined, false, true, true);
  await authority.authorize(slackRun as never, 'task.start');
  await authority.authorize(slackRun as never, 'task.read');
  check.mockImplementation(async () => undefined as never);
  await authority.checkInputs(slackRun as never, AbortSignal.timeout(5000), undefined, true);
  await authority.checkInputs(slackRun as never, AbortSignal.timeout(5000));
  expect(authorityCheck.mock.calls.map((call) => call[1])).toEqual([
    true,
    false,
    false,
    true,
    false,
  ]);
});
