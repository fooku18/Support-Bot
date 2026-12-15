import { expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { parseCoordinatorAdminDocument } from '../../src/contracts/admin-document.js';
import { rehash } from '../config-fixture.js';

function document(planning = true) {
  return compileDocument(7, {
    installations: [
      {
        teamId: 'TTEAM',
        teamName: 'Synthetic',
        botUserId: 'UBOT',
        botId: 'BBOT',
        installedAt: 100,
        trustedBotSenders: [
          { botId: 'BTEST', channelIds: ['CCHAN'] },
          { botId: 'BALERT', channelIds: ['CCHAN'] },
        ],
      },
    ],
    channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true, name: 'team-support' }],
    modelAssignments: [{ teamId: 'TTEAM', channelId: 'CCHAN', modelKey: 'small' }],
    codingModelAssignments: [{ teamId: 'TTEAM', channelId: null, modelKey: 'large' }],
    planningModelAssignments: planning
      ? [{ teamId: 'TTEAM', channelId: 'CCHAN', modelKey: 'planner' }]
      : [],
    effortAssignments: [{ teamId: 'TTEAM', channelId: null, effort: 'high' }],
    promptAssignments: [
      { teamId: 'TTEAM', channelId: null, text: 'Exact workspace instructions' },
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

it('retains every compiled admin section, source identity and exact channel choices', () => {
  const source = document();
  const parsed = parseCoordinatorAdminDocument(source);
  expect(parsed.document).toEqual(source);
  expect(parseCoordinatorAdminDocument(JSON.parse(parsed.sourceJson)).document.hash).toBe(
    source.hash,
  );
  expect(parsed.policySource).toBe(JSON.stringify(source.authorizationPolicy));
  expect(parsed.trustedEditSenders).toEqual([
    { teamId: 'TTEAM', botId: 'BTEST', channelIds: ['CCHAN'] },
    { teamId: 'TTEAM', botId: 'BALERT', channelIds: ['CCHAN'] },
  ]);
  expect(parsed.document.toolAssignments[0]).toMatchObject({
    channelName: 'team-support',
    modelKey: 'small',
    codingModelKey: 'large',
    planningModelKey: 'planner',
    effort: 'high',
    workspacePrompt: 'Exact workspace instructions',
    systemPrompt: 'Exact channel instructions',
    autoReplies: false,
    tools: [{ instanceId: 'ti_0000000000000001', credentialVersion: 3 }],
  });
  source.toolAssignments[0]!.systemPrompt = 'mutated after validation';
  expect(parsed.document.toolAssignments[0]!.systemPrompt).toBe('Exact channel instructions');
});

it('accepts an all channels sender with an empty channel list', () => {
  const source = document();
  source.installations[0]!.trustedBotSenders.push({
    botId: 'BFEED',
    channelIds: [],
    allChannels: true,
  });
  expect(parseCoordinatorAdminDocument(rehash(source)).trustedEditSenders).toContainEqual({
    teamId: 'TTEAM',
    botId: 'BFEED',
    channelIds: [],
    allChannels: true,
  });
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
      const sender = v.installations[0]!.trustedBotSenders[0]!;
      sender.channelIds = [];
      Reflect.set(sender, 'allChannels', 'true');
    },
    (v) => {
      const sender = v.installations[0]!.trustedBotSenders[0]!;
      Reflect.set(sender, 'allChannels', false);
    },
    (v) => {
      Reflect.set(v.installations[0]!.trustedBotSenders[0]!, 'allChannels', true);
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
      v.toolAssignments[0]!.workspacePrompt = '';
    },
    (v) => {
      v.toolAssignments[0]!.effort = 'huge';
    },
    (v) => {
      v.toolAssignments[0]!.codingModelKey = 'default';
    },
    (v) => {
      v.toolAssignments[0]!.planningModelKey = 'default';
    },
    (v) => {
      (v.toolAssignments[0] as { planningModelKey: unknown }).planningModelKey = null;
    },
    (v) => {
      v.toolAssignments[0]!.channelName = '#Team Support';
    },
    (v) => {
      v.authorizationPolicy.defaults = { decision: 'allow' };
    },
    (v) => {
      v.installations[0]!.botUserId = `U${'A'.repeat(32)}`;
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

it('accepts IDs up to 32 characters and documents up to 1 MiB', () => {
  const longest = document();
  longest.installations[0]!.botUserId = `U${'A'.repeat(31)}`;
  expect(parseCoordinatorAdminDocument(rehash(longest)).document.installations[0]!.botUserId).toBe(
    longest.installations[0]!.botUserId,
  );
  const sized = (teamName: string) => {
    const source = document();
    const spare = source.installations[0]!;
    for (let i = 0; i < 1100; i++)
      source.installations.push({ ...spare, teamId: `TX${i}`, teamName, trustedBotSenders: [] });
    return rehash(source);
  };
  expect(parseCoordinatorAdminDocument(sized('n')).document.installations).toHaveLength(1101);
  expect(() => parseCoordinatorAdminDocument(sized('n'.repeat(1000)))).toThrow(
    'Invalid coordinator admin document',
  );
});

it('rejects stale hashes, unsupported top-level fields and duplicate or foreign channel identities', () => {
  const source = document();
  source.toolAssignments[0]!.systemPrompt = 'tampered';
  expect(() => parseCoordinatorAdminDocument(source)).toThrow();
  expect(() => parseCoordinatorAdminDocument({ ...rehash(document()), futurePolicy: {} })).toThrow(
    'Invalid coordinator admin document',
  );
  const duplicate = document();
  duplicate.toolAssignments.push(duplicate.toolAssignments[0]!);
  expect(() => parseCoordinatorAdminDocument(rehash(duplicate))).toThrow();
  const foreign = document();
  foreign.toolAssignments[0]!.teamId = 'TFOREIGN';
  expect(() => parseCoordinatorAdminDocument(rehash(foreign))).toThrow();
});

it('accepts the real empty-admin deny-all document without inventing grants', () => {
  const source = compileDocument(1, { installations: [], channels: [] });
  const parsed = parseCoordinatorAdminDocument(source);
  expect(parsed.document).toEqual(source);
  expect(parsed.trustedEditSenders).toEqual([]);
});

it('leaves planningModelKey out of a channel without a planning model, as before it existed', () => {
  const source = document(false);
  expect(source.toolAssignments[0]).not.toHaveProperty('planningModelKey');
  expect(parseCoordinatorAdminDocument(source).document).toEqual(source);
});

it('accepts a normalized tool note and refuses any other', () => {
  const withNote = (note: unknown) => {
    const source = document();
    Reflect.set(source.toolAssignments[0]!.tools[0]!, 'note', note);
    return rehash(source);
  };
  expect(
    parseCoordinatorAdminDocument(withNote('Start from the project path.')).document
      .toolAssignments[0]!.tools[0]!.note,
  ).toBe('Start from the project path.');
  for (const note of ['', ' padded', 'two  spaces', 'line\nbreak', 'x'.repeat(501), 7, null])
    expect(() => parseCoordinatorAdminDocument(withNote(note))).toThrow(
      'Invalid coordinator admin document',
    );
});
