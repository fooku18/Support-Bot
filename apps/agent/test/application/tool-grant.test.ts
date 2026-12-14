import { expect, it } from 'vitest';
import { testConfig } from '../config-fixture.js';
import { channelToolGranted } from '../../src/application/tool-grant.js';

const identity = { teamId: 'TTEAM', channelId: 'CCHAN', userId: 'UTEST' };
const INSTANCE = 'ti_1150000000000009';

function config({ assigned = true, enabled = true, channel = true } = {}) {
  return testConfig({
    enabled: channel,
    toolInstances: [
      {
        id: INSTANCE,
        teamId: 'TTEAM',
        kind: 'codeMode',
        label: 'Code Mode',
        host: null,
        settings: {},
        hasCredential: false,
        credentialVersion: 1,
        status: enabled ? 'enabled' : 'disabled',
      },
    ],
    channelTools: assigned
      ? [{ teamId: 'TTEAM', channelId: 'CCHAN', kind: 'codeMode', instanceId: INSTANCE }]
      : [],
  });
}

it('grants a kind only to an allowed actor of a channel with a ready assignment', () => {
  expect(channelToolGranted(config(), identity, 'codeMode')).toBe(true);
  expect(channelToolGranted(config(), identity, 'webSearch')).toBe(false);
  expect(channelToolGranted(config(), { ...identity, channelId: 'COTHER' }, 'codeMode')).toBe(
    false,
  );
  for (const denied of [{ assigned: false }, { enabled: false }, { channel: false }])
    expect(channelToolGranted(config(denied), identity, 'codeMode')).toBe(false);
});
