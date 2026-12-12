import { expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import {
  deriveCoordinatorConfig,
  resolveChannelModel,
} from '../../src/application/configuration/config.js';
import { modelOffersWebSearch } from '../../src/mastra/tools/provider-search.js';
import { testSelection } from '../model-fixture.js';

type Rows = Array<{ channelId: string | null; modelKey: string }>;

function config(coding: Rows, planning: Rows = []) {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          installedAt: 100,
          trustedBotSenders: [],
        },
      ],
      channels: [
        { teamId: 'TTEAM', channelId: 'CONE', enabled: true },
        { teamId: 'TTEAM', channelId: 'CTWO', enabled: true },
      ],
      modelAssignments: [{ teamId: 'TTEAM', channelId: 'CONE', modelKey: 'planner' }],
      codingModelAssignments: coding.map((row) => ({ teamId: 'TTEAM', ...row })),
      planningModelAssignments: planning.map((row) => ({ teamId: 'TTEAM', ...row })),
      effortAssignments: [{ teamId: 'TTEAM', channelId: null, effort: 'high' }],
    }),
    {
      modelPolicy: {
        defaultKey: 'base',
        models: [
          testSelection('base', 'base-model'),
          testSelection('planner', 'planner-model'),
          testSelection('coder', 'coder-model', true),
          testSelection('architect', 'architect-model'),
        ],
      },
      admission: { global: 5, perThread: 1 },
      execution: { maxInferenceInvocations: 1 },
    },
  );
}

it('a coding run takes the coding model (channel, else workspace) with the channel effort', () => {
  const cfg = config([{ channelId: null, modelKey: 'coder' }]);
  expect(resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE' })).toMatchObject({
    key: 'planner',
    effort: 'high',
  });
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'coding' }),
  ).toMatchObject({
    key: 'coder',
    effort: 'high',
  });
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'coding' })?.key,
  ).toBe('coder');
  expect(modelOffersWebSearch(cfg, { teamId: 'TTEAM', channelId: 'CONE' })).toBe(false);
  expect(modelOffersWebSearch(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'coding' })).toBe(
    true,
  );
});

it('without a coding model a coding run keeps the channel model', () => {
  const cfg = config([{ channelId: 'CTWO', modelKey: 'coder' }]);
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'coding' })?.key,
  ).toBe('planner');
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'coding' })?.key,
  ).toBe('coder');
  expect(resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO' })?.key).toBe('base');
});

it('a planning run takes the planning model, with the channel effort', () => {
  const cfg = config([], [{ channelId: 'CONE', modelKey: 'architect' }]);
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'answer' })?.key,
  ).toBe('planner');
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'planning' }),
  ).toMatchObject({
    key: 'architect',
    effort: 'high',
  });
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'planning' })?.key,
  ).toBe('base');
});

it('the coding model inherits the planning model', () => {
  const cfg = config(
    [{ channelId: 'CTWO', modelKey: 'coder' }],
    [{ channelId: null, modelKey: 'architect' }],
  );
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'coding' })?.key,
  ).toBe('architect');
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'coding' })?.key,
  ).toBe('coder');
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'planning' })?.key,
  ).toBe('architect');
  expect(resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO' })?.key).toBe('base');
});

it('without a planning model a planning run takes the coding model, else the answer model', () => {
  const cfg = config([{ channelId: 'CTWO', modelKey: 'coder' }]);
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CTWO', phase: 'planning' })?.key,
  ).toBe('coder');
  expect(
    resolveChannelModel(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'planning' })?.key,
  ).toBe('planner');
});
