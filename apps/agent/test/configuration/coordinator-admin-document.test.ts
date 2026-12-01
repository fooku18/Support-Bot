import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { parseCoordinatorAdminDocument } from '../../src/application/configuration/admin-document.js';

function document() {
  return compileDocument(7, {
    installations: [
      {
        teamId: 'TTEAM',
        teamName: 'Synthetic',
        botUserId: 'UBOT',
        botId: 'BBOT',
        installedAt: 100,
        trustedBotSenders: [
          { botId: 'BTEST', userId: 'UTEST', channelIds: ['CCHAN'] },
          { botId: 'BALERT', userId: 'UALERT', channelIds: ['CCHAN'] },
        ],
      },
    ],
    channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
    modelAssignments: [{ teamId: 'TTEAM', channelId: 'CCHAN', modelKey: 'small' }],
    effortAssignments: [{ teamId: 'TTEAM', channelId: null, effort: 'high' }],
    promptAssignments: [
      { teamId: 'TTEAM', channelId: 'CCHAN', text: 'Exact channel instructions' },
    ],
    replySettings: [{ teamId: 'TTEAM', channelId: 'CCHAN', autoReplies: false }],
    toolInstances: [
      {
        id: 'ti_0000000000000001',
        teamId: 'TTEAM',
        kind: 'gitlab',
        label: 'Fixture',
        host: 'gitlab.example.test',
        settings: {},
        hasCredential: true,
        credentialVersion: 3,
        status: 'enabled',
      },
    ],
    channelTools: [
      { teamId: 'TTEAM', channelId: 'CCHAN', kind: 'gitlab', instanceId: 'ti_0000000000000001' },
    ],
  });
}

function rehash(input: ReturnType<typeof document>) {
  const { version, installations, authorizationPolicy, toolAssignments } = input;
  const body = { version, installations, authorizationPolicy, toolAssignments };
  return { ...body, hash: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

it('retains every compiled admin section, source identity and exact channel choices', () => {
  const source = document();
  const parsed = parseCoordinatorAdminDocument(source);
  expect(parsed.document).toEqual(source);
  expect(parseCoordinatorAdminDocument(JSON.parse(parsed.sourceJson)).document.hash).toBe(
    source.hash,
  );
  expect(parsed.policySource).toBe(JSON.stringify(source.authorizationPolicy));
  expect(parsed.trustedEditSenders).toEqual([
    { teamId: 'TTEAM', botId: 'BTEST', userId: 'UTEST', channelIds: ['CCHAN'] },
    { teamId: 'TTEAM', botId: 'BALERT', userId: 'UALERT', channelIds: ['CCHAN'] },
  ]);
  expect(parsed.document.toolAssignments[0]).toMatchObject({
    modelKey: 'small',
    effort: 'high',
    systemPrompt: 'Exact channel instructions',
    autoReplies: false,
    tools: [{ instanceId: 'ti_0000000000000001', credentialVersion: 3 }],
  });
  source.toolAssignments[0]!.systemPrompt = 'mutated after validation';
  expect(parsed.document.toolAssignments[0]!.systemPrompt).toBe('Exact channel instructions');
});

it('refuses malformed or omitted sections even when their document hash is recomputed', () => {
  const mutations: Array<(v: ReturnType<typeof document>) => void> = [
    (v) => {
      Reflect.deleteProperty(v, 'toolAssignments');
    },
    (v) => {
      v.installations[0]!.trustedBotSenders[0]!.channelIds = ['*'];
    },
    (v) => {
      v.installations[0]!.trustedBotSenders[0]!.channelIds = [];
    },
    (v) => {
      v.installations[0]!.trustedBotSenders[1]!.botId = 'BTEST';
    },
    (v) => {
      v.installations[0]!.trustedBotSenders[1]!.botId = 'BBOT';
    },
    (v) => {
      Reflect.deleteProperty(v.installations[0]!, 'trustedBotSenders');
    },
    (v) => {
      v.installations.push(v.installations[0]!);
    },
    (v) => {
      v.toolAssignments[0]!.tools[0]!.credentialVersion = -1;
    },
    (v) => {
      v.toolAssignments[0]!.systemPrompt = '';
    },
    (v) => {
      v.toolAssignments[0]!.effort = 'huge';
    },
    (v) => {
      v.authorizationPolicy.defaults = { decision: 'allow' };
    },
  ];
  for (const mutate of mutations) {
    const source = document();
    mutate(source);
    expect(() => parseCoordinatorAdminDocument(rehash(source))).toThrow(
      'Invalid coordinator admin document',
    );
  }
});

it('rejects stale hashes, unsupported top-level fields and duplicate or foreign channel identities', () => {
  const source = document();
  source.toolAssignments[0]!.systemPrompt = 'tampered';
  expect(() => parseCoordinatorAdminDocument(source)).toThrow();
  expect(() => parseCoordinatorAdminDocument({ ...document(), futurePolicy: {} })).toThrow();
  const duplicate = document();
  duplicate.toolAssignments.push(duplicate.toolAssignments[0]!);
  expect(() => parseCoordinatorAdminDocument(rehash(duplicate))).toThrow();
  const foreign = document();
  foreign.toolAssignments[0]!.teamId = 'TFOREIGN';
  expect(() => parseCoordinatorAdminDocument(rehash(foreign))).toThrow();
});

it('refuses a document from the previous compiler that still carries runLimits', () => {
  const { version, installations, authorizationPolicy, toolAssignments } = document();
  const runLimits = {
    maxToolCalls: 300,
    maxCostUsd: 10,
    maxActiveMinutes: 30,
    pauseWaitMinutes: 30,
    toolTimeoutMs: 60_000,
    maxOutputBytes: 200_000,
  };
  const body = { version, installations, authorizationPolicy, toolAssignments, runLimits };
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  expect(() => parseCoordinatorAdminDocument({ ...body, hash })).toThrow(
    'Invalid coordinator admin document',
  );
});

it('accepts the real empty-admin deny-all document without inventing grants', () => {
  const source = compileDocument(1, { installations: [], channels: [] });
  const parsed = parseCoordinatorAdminDocument(source);
  expect(parsed.document).toEqual(source);
  expect(parsed.trustedEditSenders).toEqual([]);
});
