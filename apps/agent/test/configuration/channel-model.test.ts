import { expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import {
  deriveCoordinatorConfig,
  resolveChannelModel,
} from '../../src/application/configuration/config.js';
import { modelOffersWebSearch } from '../../src/mastra/tools/provider-search.js';
import { testSelection } from '../model-fixture.js';

function config(coding: Array<{ channelId: string | null; modelKey: string }>) {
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
      effortAssignments: [{ teamId: 'TTEAM', channelId: null, effort: 'high' }],
    }),
    {
      modelPolicy: {
        defaultKey: 'base',
        models: [
          testSelection('base', 'base-model'),
          testSelection('planner', 'planner-model'),
          testSelection('coder', 'coder-model', true),
        ],
      },
      admission: { global: 5, perThread: 1 },
      execution: { maxInferenceInvocations: 1 },
    },
  );
}

it('a coding run takes the coding model (channel, else workspace) with the channel effort', () => {
  const cfg = config([{ channelId: null, modelKey: 'coder' }]);
  expect(resolveChannelModel(cfg, 'TTEAM', 'CONE')).toMatchObject({
    key: 'planner',
    effort: 'high',
  });
  expect(resolveChannelModel(cfg, 'TTEAM', 'CONE', 'coding')).toMatchObject({
    key: 'coder',
    effort: 'high',
  });
  expect(resolveChannelModel(cfg, 'TTEAM', 'CTWO', 'coding')?.key).toBe('coder');
  expect(modelOffersWebSearch(cfg, { teamId: 'TTEAM', channelId: 'CONE' })).toBe(false);
  expect(modelOffersWebSearch(cfg, { teamId: 'TTEAM', channelId: 'CONE', phase: 'coding' })).toBe(
    true,
  );
});

it('without a coding model a coding run keeps the channel model', () => {
  const cfg = config([{ channelId: 'CTWO', modelKey: 'coder' }]);
  expect(resolveChannelModel(cfg, 'TTEAM', 'CONE', 'coding')?.key).toBe('planner');
  expect(resolveChannelModel(cfg, 'TTEAM', 'CTWO', 'coding')?.key).toBe('coder');
  expect(resolveChannelModel(cfg, 'TTEAM', 'CTWO')?.key).toBe('base');
});
