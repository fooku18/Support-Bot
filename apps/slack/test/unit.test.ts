import { describe, expect, it } from 'vitest';
import { isRequesterId } from '../../agent/src/domain/authorization/trusted-bot-sender.js';
import { decideMention, requesterOf, type BotIdentity, type MentionEvent } from '../src/intake.js';

const identity: BotIdentity = {
  teamId: 'T0123456789',
  installationId: 'UBOTSELF',
  botUserId: 'UBOTSELF',
  botId: 'BSELF',
  trustedBotSenders: [],
};

describe('decideMention', () => {
  const base: MentionEvent = {
    type: 'app_mention',
    user: 'UHUMAN1',
    channel: 'C0123456789',
    ts: '1716234567.111111',
    text: 'please do the thing',
  };

  it('accepts a human mention in a public channel', () => {
    const decision = decideMention(base, identity);
    expect(decision.kind).toBe('accept');
    if (decision.kind === 'accept') {
      expect(decision.request.channelId).toBe('C0123456789');
      expect(decision.request.rootTs).toBe('1716234567.111111');
      expect(decision.request.messageTs).toBe('1716234567.111111');
    }
  });

  it('uses thread_ts as the root for thread replies and keeps timestamps strings', () => {
    const decision = decideMention(
      { ...base, ts: '1716234600.000001', thread_ts: '1716234567.111111' },
      identity,
    );
    expect(decision.kind).toBe('accept');
    if (decision.kind === 'accept') {
      expect(decision.request.rootTs).toBe('1716234567.111111');
      expect(decision.request.messageTs).toBe('1716234600.000001');
    }
  });

  it('ignores bot-generated events, self events, DM channels, and events without timestamps', () => {
    expect(decideMention({ ...base, bot_id: 'BOTHER' }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, user: 'UBOTSELF' }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, bot_id: 'BSELF' }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, user: undefined }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, channel: 'D0123456789' }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, ts: undefined }, identity).kind).toBe('ignore');
    expect(decideMention({ ...base, type: 'message' }, identity).kind).toBe('ignore');
  });
});

const trustedBotSender = {
  teamId: identity.teamId,
  channelIds: ['CTEST', 'CSECOND'],
  botId: 'BTEST',
};
const automationMention: MentionEvent = {
  type: 'app_mention',
  channel: 'CTEST',
  user: 'UTEST',
  bot_id: 'BTEST',
  ts: '1716234567.111111',
  text: '<@UBOTSELF> test',
};

const alertSender = {
  teamId: identity.teamId,
  channelIds: ['CALERTS'],
  botId: 'BALERT',
};

describe('configured trusted bot senders', () => {
  it('accepts a trusted bot by its bot ID in its workspace and channel', () => {
    const configured = { ...identity, trustedBotSenders: [trustedBotSender] };
    expect(decideMention(automationMention, configured).kind).toBe('accept');
    expect(decideMention({ ...automationMention, user: 'UOTHER' }, configured)).toMatchObject({
      kind: 'accept',
      request: { userId: 'UOTHER', authorBotId: 'BTEST' },
    });
    expect(
      decideMention({ ...automationMention, user: undefined, subtype: 'bot_message' }, configured),
    ).toMatchObject({ kind: 'accept', request: { userId: 'BTEST', authorBotId: 'BTEST' } });
    expect(decideMention(automationMention, identity).kind).toBe('ignore');
    expect(decideMention({ ...automationMention, channel: 'CSECOND' }, configured).kind).toBe(
      'accept',
    );
    for (const change of [
      { bot_id: 'BOTHER' },
      { bot_id: 'BOTHER', user: undefined },
      { channel: 'COTHER' },
      { type: 'message' },
      { user: 'UBOTSELF' },
      { bot_id: identity.botId },
    ]) {
      expect(decideMention({ ...automationMention, ...change }, configured).kind).toBe('ignore');
    }
    expect(decideMention(automationMention, { ...configured, teamId: 'TOTHER' }).kind).toBe(
      'ignore',
    );
    expect(
      decideMention(
        { ...automationMention, bot_id: identity.botId },
        {
          ...configured,
          trustedBotSenders: [{ ...trustedBotSender, botId: identity.botId }],
        },
      ).kind,
    ).toBe('ignore');
  });

  it('accepts each of several senders only in its own channels', () => {
    const configured = { ...identity, trustedBotSenders: [trustedBotSender, alertSender] };
    const alert = { ...automationMention, channel: 'CALERTS', user: 'UALERT', bot_id: 'BALERT' };
    expect(decideMention(automationMention, configured).kind).toBe('accept');
    expect(decideMention(alert, configured).kind).toBe('accept');
    expect(decideMention({ ...alert, channel: 'CTEST' }, configured).kind).toBe('ignore');
    expect(decideMention({ ...automationMention, channel: 'CALERTS' }, configured).kind).toBe(
      'ignore',
    );
  });

  it('accepts a trusted bot with all channels scope in any channel', () => {
    const configured = {
      ...identity,
      trustedBotSenders: [{ ...alertSender, channelIds: [], allChannels: true as const }],
    };
    const post = { ...automationMention, bot_id: 'BALERT', user: 'UALERT' };
    expect(decideMention(post, configured).kind).toBe('accept');
    expect(decideMention({ ...post, channel: 'CUNLISTED' }, configured).kind).toBe('accept');
    expect(decideMention({ ...post, bot_id: 'BOTHER' }, configured).kind).toBe('ignore');
    expect(decideMention({ ...post, user: undefined }, configured)).toMatchObject({
      kind: 'accept',
      request: { userId: 'BALERT', authorBotId: 'BALERT' },
    });
  });

  it('names the requester by user, or by bot ID only for a userless bot post', () => {
    expect(requesterOf({ user: 'UALERT', bot_id: 'BALERT' })).toBe('UALERT');
    expect(requesterOf({ bot_id: 'BALERT' })).toBe('BALERT');
    expect(isRequesterId('UALERT', null)).toBe(true);
    expect(isRequesterId('WGUEST', null)).toBe(true);
    expect(isRequesterId('BALERT', 'BALERT')).toBe(true);
    expect(isRequesterId('BALERT', null)).toBe(false);
    expect(isRequesterId('BALERT', 'BOTHER')).toBe(false);
  });
});
