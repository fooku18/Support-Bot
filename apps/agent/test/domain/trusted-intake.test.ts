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
    { botId: 'BHARNESS', channelIds: ['CTEST'] },
    { botId: 'BALERT', channelIds: ['CALERTS', 'COPS'] },
    { botId: 'BFEED', channelIds: [], allChannels: true },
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
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BALERT', 'BALERT'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('CALERTS'), bot('BOTHER', 'UOTHER'))).toBe(false);
  expect(
    acceptedOriginAllowed(document, task('CALERTS'), {
      authorKind: 'human',
      botId: null,
      userId: 'UPERSON',
    }),
  ).toBe(true);
});

it('admits an all channels sender in every channel, and only that bot', () => {
  expect(acceptedOriginAllowed(document, task('CUNLISTED'), bot('BFEED', 'UFEED'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('CUNLISTED'), bot('BFEED', 'BFEED'))).toBe(true);
  expect(acceptedOriginAllowed(document, task('CUNLISTED'), bot('BALERT', 'UALERT'))).toBe(false);
  expect(
    acceptedOriginAllowed(document, task('CUNLISTED'), {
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
        trustedBotSenders: [{ botId: 'BBOT', channelIds: ['CTEST'] }],
      },
    ],
  } as unknown as CoordinatorAdminDocument;
  expect(acceptedOriginAllowed(listed, task('CTEST'), bot('BBOT', 'UBOT'))).toBe(false);
  expect(acceptedOriginAllowed(document, task('CTEST'), bot('BBOT', 'UHARNESS'))).toBe(false);
});
