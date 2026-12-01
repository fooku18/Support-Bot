import { expect, it } from 'vitest';
import type { CoordinatorAdminDocument } from '../../src/application/configuration/admin-document.js';
import { acceptedOriginAllowed } from '../../src/domain/authorization/trusted-intake.js';

const installation = {
  teamId: 'TTEAM',
  teamName: 'Synthetic',
  botUserId: 'UBOT',
  botId: 'BBOT',
  installedAt: null,
  trustedBotSenders: [
    { botId: 'BHARNESS', userId: 'UHARNESS', channelIds: ['CTEST'] },
    { botId: 'BALERT', userId: 'UALERT', channelIds: ['CALERTS', 'COPS'] },
  ],
};
const document = { installations: [installation] } as unknown as CoordinatorAdminDocument;
const task = (channel: string) => ({
  installation_id: 'UBOT',
  team_id: 'TTEAM',
  channel_id: channel,
});
const bot = (botId: string, userId: string) => ({ authorKind: 'bot' as const, botId, userId });

it('admits each trusted bot sender only in its own channels', () => {
  expect(acceptedOriginAllowed(document, task('CTEST'), bot('BHARNESS', 'UHARNESS'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BALERT', 'UALERT'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('COPS'), bot('BALERT', 'UALERT'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('CTEST'), bot('BALERT', 'UALERT'))).toBe(false);
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BHARNESS', 'UHARNESS'))).toBe(false);
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BALERT', 'UHARNESS'))).toBe(false);
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BOTHER', 'UOTHER'))).toBe(false);
  expect(
    acceptedOriginAllowed(document, task('CALERTS'), {
      authorKind: 'human',
      botId: null,
      userId: 'UPERSON',
    }),
  ).toBe(true);
});

it('never admits the application itself, even when it is listed', () => {
  const listed = {
    installations: [
      {
        ...installation,
        trustedBotSenders: [{ botId: 'BBOT', userId: 'UBOT', channelIds: ['CTEST'] }],
      },
    ],
  } as unknown as CoordinatorAdminDocument;
  expect(acceptedOriginAllowed(listed, task('CTEST'), bot('BBOT', 'UBOT'))).toBe(false);
  expect(acceptedOriginAllowed(document, task('CTEST'), bot('BBOT', 'UHARNESS'))).toBe(false);
});
