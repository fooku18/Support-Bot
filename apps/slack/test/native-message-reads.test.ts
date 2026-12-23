import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testInstallation } from './helpers/installations.js';
import {
  parseSlackMessageLink,
  SLACK_READ_BYTES,
  SLACK_READ_MESSAGES,
  type SlackChannelTopic,
} from '../../agent/src/contracts/slack-messages.js';

const fixtures = vi.hoisted(() => ({ installation: undefined as unknown }));
vi.mock('../src/receiver.js', async (original) => ({
  ...(await original<typeof import('../src/receiver.js')>()),
  createSocketModeReceiver: () => ({ start: async () => {}, stop: async () => {} }),
}));
vi.mock('../src/installations.js', async (original) => ({
  ...(await original<typeof import('../src/installations.js')>()),
  InstallationRegistry: class {
    synced = true;
    get() {
      return fixtures.installation;
    }
    async syncOnce() {}
    async settled() {}
    start() {}
    stop() {}
  },
}));
import { startNativeAdapter } from '../src/native-application.js';

const realFetch = globalThis.fetch;
let adapter: Awaited<ReturnType<typeof startNativeAdapter>> | undefined;
afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
  vi.unstubAllGlobals();
});

const rootTs = '1792940000.100001';
const mentionTs = '1792940001.100001';
const alertTs = '1792930000.100001';
const replyTs = '1792930001.100001';
type Channel = Record<string, unknown>;
const open: Channel = {
  is_private: false,
  is_member: true,
  is_ext_shared: false,
  is_pending_ext_shared: false,
  is_org_shared: false,
};
const alert = {
  ts: alertTs,
  bot_id: 'BOPS',
  bot_profile: { name: 'Opsgenie' },
  text: '',
  attachments: [{ title: 'P2 checkout errors', text: 'HTTP 500 rate above 5%' }],
};

async function setup(
  options: {
    target?: Channel | (() => Channel);
    targetMembers?: string[];
    thread?: Array<Record<string, unknown>>;
    origin?: Array<Record<string, unknown>>;
    originPages?: Array<Array<Record<string, unknown>>>;
    originChannel?: Channel;
    originMembers?: string[];
    trustedBotSenders?: Array<{
      teamId: string;
      botId: string;
      channelIds: string[];
      allChannels?: true;
    }>;
    replies?: () => Promise<unknown>;
    history?: Array<Record<string, unknown>>;
    historyMore?: boolean;
    historyPages?: Array<Array<Record<string, unknown>>>;
    threads?: Record<string, Array<Record<string, unknown>> | 'missing'>;
    userNames?: (ids: string[]) => Promise<Record<string, string>>;
    channelTopic?: (channelId: string) => Promise<SlackChannelTopic>;
  } = {},
) {
  const reads: string[] = [];
  const originReads: object[] = [];
  const channelReads: string[] = [];
  const historyReads: object[] = [];
  const installation = testInstallation(
    {
      teamId: 'T1',
      installationId: 'UBOT',
      botUserId: 'UBOT',
      botId: 'B1',
      trustedBotSenders: options.trustedBotSenders ?? [],
    },
    {
      chat: {
        getPermalink: async ({ channel, message_ts }: { channel: string; message_ts: string }) => ({
          ok: true,
          permalink: `https://example.slack.com/archives/${channel}/p${message_ts.replace('.', '')}`,
        }),
      },
      conversations: {
        members: async ({ channel }: { channel: string }) => ({
          ok: true,
          members:
            channel === 'C1'
              ? (options.originMembers ?? ['U1'])
              : (options.targetMembers ?? ['U1']),
          response_metadata: {},
        }),
        info: async ({ channel }: { channel: string }) => {
          if (channel === 'C1') return { ok: true, channel: options.originChannel ?? open };
          if (channel === 'CMISSING')
            throw Object.assign(new Error('missing'), { data: { error: 'channel_not_found' } });
          const target = options.target ?? open;
          return { ok: true, channel: typeof target === 'function' ? target() : target };
        },
        history: async (args: object) => {
          historyReads.push(args);
          const pages = options.historyPages;
          if (pages) {
            const page = historyReads.length - 1;
            return { ok: true, messages: pages[page] ?? [], has_more: page < pages.length - 1 };
          }
          return { ok: true, messages: options.history ?? [], has_more: !!options.historyMore };
        },
        replies: async (args: { channel: string }) => {
          const { channel } = args;
          const ts = (args as { ts?: string }).ts ?? '';
          const listed = options.threads?.[ts];
          if (channel === 'C1' && listed) {
            channelReads.push(ts);
            if (listed === 'missing')
              throw Object.assign(new Error('missing'), { data: { error: 'thread_not_found' } });
            return { ok: true, messages: listed, response_metadata: {} };
          }
          if (channel === 'C1') {
            originReads.push(args);
            if (options.originPages) {
              const page = Number((args as { cursor?: string }).cursor ?? 0);
              const next = page + 1 < options.originPages.length ? String(page + 1) : '';
              return {
                ok: true,
                messages: options.originPages[page],
                response_metadata: { next_cursor: next },
              };
            }
            return {
              ok: true,
              messages: options.origin ?? [
                { ...alert, ts: rootTs },
                { ts: mentionTs, user: 'U1' },
              ],
              response_metadata: {},
            };
          }
          reads.push(channel);
          if (options.replies) return options.replies();
          return { ok: true, messages: options.thread ?? [alert], response_metadata: {} };
        },
      },
    },
  );
  if (options.userNames) installation.slack.userNames = options.userNames;
  if (options.channelTopic) installation.slack.channelTopic = options.channelTopic;
  fixtures.installation = installation;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true })),
  );
  adapter = await startNativeAdapter({
    SERVICE_TOKEN: 'synthetic-service',
    NATIVE_APPLICATION_URL: 'http://application',
    ADMIN_URL: 'http://admin',
    ADMIN_INTERNAL_TOKEN: 'synthetic-admin',
    ADMIN_ADAPTER_TOKEN: 'a'.repeat(32),
    SLACK_APP_TOKEN: 'synthetic-app',
    NATIVE_ADAPTER_PORT: '0',
    NATIVE_BIND_HOST: '127.0.0.1',
  });
  const identity = {
    installationId: 'UBOT',
    teamId: 'T1',
    channelId: 'C1',
    rootTs,
    messageTs: mentionTs,
    userId: 'U1',
    authorBotId: null,
  };
  const post = (path: string, body: object, token = 'synthetic-service') =>
    realFetch(`http://127.0.0.1:${adapter!.port}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const linked = (link: object = {}, changes: object = {}) =>
    post('/native-messages/linked', {
      identity: { ...identity, ...changes },
      link: { channelId: 'C2', messageTs: alertTs, threadTs: null, ...link },
    });
  const thread = (after: string | null = null, changes: object = {}, through?: string) =>
    post('/native-messages/thread', {
      identity: { ...identity, ...changes },
      after,
      ...(through ? { through } : {}),
    });
  const channel = (input: object = {}, changes: object = {}) =>
    post('/native-messages/channel', { identity: { ...identity, ...changes }, input });
  return {
    linked,
    thread,
    channel,
    post,
    identity,
    reads,
    originReads,
    channelReads,
    historyReads,
  };
}

it('checks Studio sender authority without fetching a source thread or returning a credential', async () => {
  const originChannel = { ...open };
  const { post, identity, originReads } = await setup({
    originChannel,
    trustedBotSenders: [{ teamId: 'T1', botId: 'BOPS', channelIds: ['C1'] }],
  });
  const route = '/native-authority/studio';
  const sender = { ...identity, userId: 'BOPS' };
  expect((await post(route, sender, 'wrong')).status).toBe(401);
  const allowed = await post(route, sender);
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ ok: true });
  expect((await post(route, { ...sender, userId: 'BOTHER' })).status).toBe(503);
  expect((await post(route, { ...sender, installationId: 'UOLD' })).status).toBe(503);
  originChannel.is_ext_shared = true;
  expect((await post(route, sender)).status).toBe(503);
  expect(originReads).toEqual([]);
});

describe('channel topic reads', () => {
  const route = '/native-messages/topic';
  const topic = { status: 'set', text: 'First responder: <@U0123456789>' } as const;

  it("returns the topic of the request's own channel, for a top-level request and a reply", async () => {
    const channelTopic = vi.fn(async () => topic);
    const { post, identity } = await setup({
      channelTopic,
      origin: [
        { ts: rootTs, user: 'U1' },
        { ts: mentionTs, user: 'U1' },
      ],
    });
    // A channel beside the identity is ignored: nobody picks another channel.
    for (const messageTs of [rootTs, mentionTs]) {
      const response = await post(route, {
        identity: { ...identity, messageTs },
        channelId: 'C2',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(topic);
    }
    expect(channelTopic.mock.calls).toEqual([['C1'], ['C1']]);
  });

  it('answers unavailable without a lookup of its own', async () => {
    const { post, identity } = await setup();
    expect(await (await post(route, { identity })).json()).toEqual({ status: 'unavailable' });
  });

  it('refuses without the credential, the source message or current authority', async () => {
    const channelTopic = vi.fn(async () => topic);
    const originChannel = { ...open };
    const { post, identity } = await setup({ channelTopic, originChannel });
    expect((await post(route, { identity }, 'wrong')).status).toBe(401);
    for (const changes of [
      { messageTs: undefined },
      { rootTs: '', messageTs: '' },
      { messageTs: '1792940009.100001' },
      { userId: 'U9' },
      { installationId: 'UOLD' },
    ])
      expect((await post(route, { identity: { ...identity, ...changes } })).status).toBe(503);
    originChannel.is_ext_shared = true;
    expect((await post(route, { identity })).status).toBe(503);
    expect(channelTopic).not.toHaveBeenCalled();
  });

  it('refuses when the installation is replaced during the lookup', async () => {
    const { post, identity } = await setup({
      channelTopic: async () => {
        fixtures.installation = testInstallation({
          teamId: 'T1',
          installationId: 'UBOT',
          botUserId: 'UBOT',
          botId: 'B1',
          trustedBotSenders: [],
        });
        return topic;
      },
    });
    expect((await post(route, { identity })).status).toBe(503);
  });
});

describe('linked message reads', () => {
  it('returns the attachments of every earlier message, the first message first, then newest', async () => {
    const hosted = (id: string, user: string, name: string, mimetype: string) => ({
      id,
      user,
      name,
      mimetype,
      size: 100,
      mode: 'hosted',
      is_external: false,
    });
    const firstReply = '1792940000.200001';
    const secondReply = '1792940000.300001';
    const ownReply = '1792940000.400001';
    const { thread } = await setup({
      origin: [
        { ts: rootTs, user: 'U2', files: [hosted('F1', 'U2', 'bug.png', 'image/png')] },
        { ts: firstReply, user: 'U3', files: [hosted('F2', 'U3', 'clip.mp4', 'video/mp4')] },
        {
          ts: secondReply,
          user: 'U4',
          text: 'log',
          files: [hosted('F3', 'U4', 'log.txt', 'text/plain')],
        },
        {
          ts: '1792940000.350001',
          user: 'U5',
          subtype: 'bot_message',
          files: [hosted('F6', 'U5', 'card.png', 'image/png')],
        },
        {
          ts: ownReply,
          user: 'UBOT',
          bot_id: 'B1',
          files: [hosted('F4', 'UBOT', 'answer.md', 'text/markdown')],
        },
        { ts: mentionTs, user: 'U1', files: [hosted('F5', 'U1', 'own.png', 'image/png')] },
      ],
    });
    type Attachments = {
      attachments: Array<{
        userId: string;
        ts: string;
        files: Array<{ id: string; sourceTs: string }>;
      }>;
    };
    const { attachments } = (await (await thread()).json()) as Attachments;
    expect(
      attachments.map((a) => [a.userId, a.ts, a.files.map((f) => `${f.id}@${f.sourceTs}`)]),
    ).toEqual([
      ['U2', rootTs, [`F1@${rootTs}`]],
      ['U4', secondReply, [`F3@${secondReply}`]],
      ['U3', firstReply, [`F2@${firstReply}`]],
    ]);
    const later = (await (await thread(firstReply)).json()) as Attachments;
    expect(later.attachments.map((a) => a.ts)).toEqual([secondReply]);
  });
  it('returns an alert built from attachments with its thread, the linked message marked', async () => {
    const { linked } = await setup({
      thread: [alert, { ts: replyTs, user: 'U2', text: 'Looking into it' }],
    });
    const response = await linked();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      channelId: 'C2',
      threadTs: alertTs,
      messages: [
        {
          ts: alertTs,
          date: '2026-10-25T12:06:40.100Z',
          userId: null,
          botName: 'Opsgenie',
          linked: true,
          text: 'P2 checkout errors\nHTTP 500 rate above 5%',
        },
        {
          ts: replyTs,
          date: '2026-10-25T12:06:41.100Z',
          userId: 'U2',
          botName: null,
          text: 'Looking into it',
        },
      ],
      omitted: 0,
      truncated: false,
    });
  });

  it('marks a linked reply inside its thread', async () => {
    const { linked } = await setup({ thread: [alert, { ts: replyTs, user: 'U2', text: 'Reply' }] });
    const body = (await (await linked({ messageTs: replyTs, threadTs: alertTs })).json()) as {
      messages: Array<{ ts: string; linked?: true }>;
    };
    expect(body.messages.filter((m) => m.linked).map((m) => m.ts)).toEqual([replyTs]);
  });

  it.each([
    ['a private channel elsewhere', { ...open, is_private: true }, 'channel_unavailable'],
    ['unknown privacy', { ...open, is_private: undefined }, 'channel_unavailable'],
    ['a group direct message', { ...open, is_mpim: true }, 'channel_unavailable'],
    ['a direct message', { ...open, is_im: true }, 'channel_unavailable'],
    ['an externally shared channel', { ...open, is_ext_shared: true }, 'shared_channel'],
    ['a pending share', { ...open, is_pending_ext_shared: true }, 'shared_channel'],
    ['an organization-shared channel', { ...open, is_org_shared: true }, 'shared_channel'],
    ['unknown sharing', { ...open, is_ext_shared: undefined }, 'shared_channel'],
    ['a channel without the bot', { ...open, is_member: false }, 'bot_not_member'],
    ['unknown bot membership', { ...open, is_member: undefined }, 'bot_not_member'],
  ])('refuses %s without reading it', async (_name, target, refused) => {
    const { linked, reads } = await setup({ target });
    expect(await (await linked()).json()).toEqual({ refused });
    expect(reads).toEqual([]);
  });

  it('reports only channel_unavailable for a private channel, whatever else applies', async () => {
    const { linked } = await setup({
      target: { ...open, is_private: true, is_member: false, is_ext_shared: true },
      targetMembers: [],
    });
    expect(await (await linked()).json()).toEqual({ refused: 'channel_unavailable' });
  });

  it('refuses a requester who is not in the linked channel, and an invisible channel', async () => {
    const { linked, reads } = await setup({ targetMembers: ['U2'] });
    expect(await (await linked()).json()).toEqual({ refused: 'requester_not_member' });
    expect(await (await linked({ channelId: 'CMISSING' })).json()).toEqual({
      refused: 'channel_unavailable',
    });
    expect(reads).toEqual([]);
  });

  it('reads a private channel for a request from that same channel', async () => {
    const { linked } = await setup({ originChannel: { ...open, is_private: true } });
    const body = await (await linked({ channelId: 'C1', messageTs: rootTs })).json();
    expect(body).toMatchObject({ channelId: 'C1', messages: [{ ts: rootTs, linked: true }, {}] });
  });

  it('discards a read when access is withdrawn while it runs', async () => {
    let calls = 0;
    const { linked, reads } = await setup({
      target: () => ({ ...open, is_private: ++calls > 1 }),
    });
    expect(await (await linked()).json()).toEqual({ refused: 'channel_unavailable' });
    expect(reads).toEqual(['C2']);
  });

  it('reports a missing message for deleted, mismatched and unknown links', async () => {
    const gone = await setup({ thread: [{ ...alert, subtype: 'tombstone' }] });
    expect(await (await gone.linked()).json()).toEqual({ refused: 'message_not_found' });
    expect(await (await gone.linked({ messageTs: replyTs, threadTs: alertTs })).json()).toEqual({
      refused: 'message_not_found',
    });
    await adapter!.close();
    const unknown = await setup({
      replies: async () => {
        throw Object.assign(new Error('An API error occurred: thread_not_found'), {
          data: { error: 'thread_not_found' },
        });
      },
    });
    expect(await (await unknown.linked()).json()).toEqual({ refused: 'message_not_found' });
  });

  it('keeps the linked message within the bounds of a long thread', async () => {
    const thread = Array.from({ length: 90 }, (_, i) => ({
      ts: `1792930000.${String(100001 + i)}`,
      user: 'U2',
      text: `${i} ${'é'.repeat(6000)}`,
    }));
    const { linked } = await setup({ thread });
    const last = thread.at(-1)!.ts;
    const body = (await (await linked({ messageTs: last, threadTs: alertTs })).json()) as {
      messages: Array<{ ts: string; linked?: true }>;
      omitted: number;
      truncated: boolean;
    };
    expect(body.messages.map((m) => m.ts)).toContain(last);
    expect(body.messages[0]!.ts).toBe(alertTs);
    expect(body.messages.length).toBeLessThanOrEqual(SLACK_READ_MESSAGES);
    expect(body.omitted).toBe(90 - body.messages.length);
    expect(body.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body.messages))).toBeLessThan(SLACK_READ_BYTES + 100);
  });

  it('fails closed for an unauthenticated call, a lost origin and a malformed link', async () => {
    const { linked, post, identity, reads } = await setup();
    const link = { channelId: 'C2', messageTs: alertTs, threadTs: null };
    expect((await post('/native-messages/linked', { identity, link }, 'wrong')).status).toBe(401);
    // Another author, an absent mention, a missing source and a bad link.
    expect((await linked({}, { userId: 'U2' })).status).toBe(503);
    expect((await linked({}, { messageTs: '1792940009.100001' })).status).toBe(503);
    expect((await linked({}, { messageTs: undefined })).status).toBe(503);
    expect((await linked({ channelId: 'D2' })).status).toBe(503);
    expect((await linked({ messageTs: '1' })).status).toBe(503);
    expect((await post('/native-messages/linked', { identity })).status).toBe(503);
    expect(reads).toEqual([]);
  });

  it('refuses a requester who left the origin channel', async () => {
    const { linked, thread, reads } = await setup({ originMembers: [] });
    expect((await linked()).status).toBe(503);
    expect((await thread()).status).toBe(503);
    expect(reads).toEqual([]);
  });
});

type Ctx = { messages: Array<{ ts: string; text: string }>; omitted: number };

describe('thread context reads', () => {
  const ownAnswer = {
    ts: '1792940000.300001',
    bot_id: 'B1',
    text: 'preview',
    blocks: [
      { type: 'markdown', text: 'Restarting fixed it last time.' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Done · Model: claude' }] },
    ],
  };
  const conversation = [
    { ...alert, ts: rootTs },
    { ts: '1792940000.200001', user: 'U2', text: 'tried a restart, still failing' },
    ownAnswer,
    { ts: '1792940000.400001', user: 'U3', text: 'error says &lt;timeout&gt;' },
    { ts: mentionTs, user: 'U1', text: '<@UBOT> any idea?' },
    { ts: '1792940002.100001', user: 'U2', text: 'later' },
  ];

  it('returns the thread before the request for a new conversation', async () => {
    const { thread, originReads } = await setup({ origin: conversation });
    expect(await (await thread()).json()).toEqual({
      messages: [
        {
          ts: rootTs,
          date: '2026-10-25T14:53:20.100Z',
          userId: null,
          botName: 'Opsgenie',
          text: 'P2 checkout errors\nHTTP 500 rate above 5%',
        },
        expect.objectContaining({ userId: 'U2', text: 'tried a restart, still failing' }),
        expect.objectContaining({
          botName: 'B1',
          own: true,
          text: 'Restarting fixed it last time.',
        }),
        expect.objectContaining({ userId: 'U3', text: 'error says <timeout>' }),
      ],
      omitted: 0,
      truncated: false,
    });
    expect(originReads.at(-1)).toMatchObject({ ts: rootTs, latest: mentionTs });
    expect(originReads.at(-1)).not.toHaveProperty('oldest');
  });

  it('returns only what others posted since the seen point', async () => {
    const { thread, originReads } = await setup({ origin: conversation });
    const body = (await (await thread('1792940000.200001')).json()) as Ctx;
    expect(body.messages.map((m) => m.ts)).toEqual(['1792940000.400001']);
    expect(originReads.at(-1)).toMatchObject({ oldest: '1792940000.200001', latest: mentionTs });
  });

  it('keeps the first and the newest messages within the bounds, in thread order', async () => {
    const replies = Array.from({ length: SLACK_READ_MESSAGES + 10 }, (_, i) => ({
      ts: `1792940000.${String(200001 + i)}`,
      user: 'U2',
      text: `reply ${i}`,
    }));
    const { thread } = await setup({
      origin: [{ ...alert, ts: rootTs }, ...replies, { ts: mentionTs, user: 'U1' }],
    });
    const body = (await (await thread()).json()) as Ctx;
    expect(body.messages).toHaveLength(SLACK_READ_MESSAGES);
    expect(body.messages[0]!.ts).toBe(rootTs);
    expect(body.messages[1]!.text).toBe('reply 11');
    expect(body.messages.at(-1)!.text).toBe(`reply ${SLACK_READ_MESSAGES + 9}`);
    expect(body.omitted).toBe(11);
    expect(JSON.stringify(body).length).toBeLessThanOrEqual(SLACK_READ_BYTES + 200);
  });

  it('reads the newest end of a long thread once per message and skips empty posts', async () => {
    const root = { ...alert, ts: rootTs };
    const pages = Array.from({ length: 8 }, (_, page) => [
      root,
      ...Array.from({ length: 100 }, (_, i) => ({
        ts: `1792940000.${String(200001 + page * 100 + i)}`,
        user: 'U2',
        ...(page === 7 && i === 99 ? {} : { text: `reply ${page * 100 + i}` }),
      })),
    ]);
    pages.at(-1)!.push({ ts: mentionTs, user: 'U1' });
    const { thread } = await setup({ originPages: pages });
    const body = (await (await thread()).json()) as Ctx;
    expect(body.messages.filter((m) => m.ts === rootTs)).toHaveLength(1);
    expect(body.messages).toHaveLength(SLACK_READ_MESSAGES);
    expect(body.messages.at(-1)!.text).toBe('reply 798');
    expect(body.omitted).toBe(800 - SLACK_READ_MESSAGES);
  });

  it('returns nothing for a thread the request starts and refuses a bad seen point', async () => {
    const own = await setup({ origin: [{ ts: rootTs, user: 'U1', text: '<@UBOT> help' }] });
    expect(await (await own.thread(null, { messageTs: rootTs })).json()).toEqual({
      messages: [],
      omitted: 0,
      truncated: false,
    });
    expect(own.originReads).toHaveLength(1);
    await adapter!.close();
    const { thread } = await setup({ origin: conversation });
    expect((await thread(mentionTs)).status).toBe(503);
    expect((await thread('yesterday')).status).toBe(503);
  });

  it('reads a follow-up up to its firing time, past its request', async () => {
    const { thread, originReads } = await setup({ origin: conversation });
    const fired = '1792940003.000000';
    const body = (await (await thread(null, {}, fired)).json()) as Ctx;
    expect(body.messages.map((m) => m.ts)).toEqual([
      rootTs,
      '1792940000.200001',
      ownAnswer.ts,
      '1792940000.400001',
      mentionTs,
      '1792940002.100001',
    ]);
    expect(originReads.at(-1)).toMatchObject({ latest: fired });
    expect((await thread(null, {}, mentionTs)).status).toBe(503);
    expect((await thread(null, {}, 'later')).status).toBe(503);
  });

  it('refuses a deleted root and an externally shared origin', async () => {
    const deleted = await setup({
      origin: [
        { ts: rootTs, user: 'USLACKBOT', subtype: 'tombstone' },
        { ts: mentionTs, user: 'U1' },
      ],
    });
    expect((await deleted.thread()).status).toBe(503);
    await adapter!.close();
    const shared = await setup({ originChannel: { ...open, is_ext_shared: true } });
    expect((await shared.thread()).status).toBe(503);
  });
});

describe('channel thread listings', () => {
  const NOW = Date.parse('2026-10-25T14:00:00Z');
  let minute = 0;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + minute++ * 120_000);
  });
  afterEach(() => vi.useRealTimers());

  const answer = (ts: string, text: string) => ({
    ts,
    user: 'UBOT',
    bot_id: 'B1',
    text,
    delivery: undefined,
    metadata: {
      event_type: 'support_agent_delivery',
      event_payload: { operation_id: `op-${ts}`, revision: 1, answer: true },
    },
  });
  const status = (ts: string) => ({ ts, user: 'UBOT', bot_id: 'B1', text: 'Reading Slack…' });
  const person = (ts: string, user: string, text: string) => ({ ts, user, text });
  const opsgenie = (ts: string, title: string, replies = 0) => ({
    ...alert,
    ts,
    attachments: [{ title, text: 'Monitor details' }],
    ...(replies ? { reply_count: replies } : {}),
  });
  const r1 = '1792930000.000001';
  const r2 = '1792935000.000002';
  const r4 = '1792938000.000004';
  const r5 = '1792939000.000005';
  const history = [
    { ...alert, ts: rootTs, reply_count: 1 },
    opsgenie(r5, 'viktor acknowledged alert'),
    opsgenie(r4, 'P2 buy-box failures', 5),
    { ts: '1792937000.000003', thread_ts: r4, user: 'U2', subtype: 'thread_broadcast', text: 'b' },
    { ts: '1792936000.000003', user: 'U3', subtype: 'channel_join', text: 'joined' },
    { ...person(r2, 'U2', 'Is search slow for anyone?'), reply_count: 1 },
    opsgenie(r1, 'P2 product reviews timeouts', 3),
  ];
  const threads = {
    [r4]: [
      opsgenie(r4, 'P2 buy-box failures', 5),
      answer('1792938001.000001', 'Bottom line: the orders-db replicas saturated.'),
      person('1792938002.000001', 'U2', 'same as yesterday?'),
      person('1792938003.000001', 'U3', 'looks like it'),
      person('1792938004.000001', 'U2', 'thanks'),
      status('1792938005.000001'),
    ],
    [r2]: [person(r2, 'U2', 'Is search slow for anyone?'), person('1792935001.000001', 'U3', 'no')],
    [r1]: [
      opsgenie(r1, 'P2 product reviews timeouts', 3),
      answer('1792930001.000001', 'No confirmed answer.'),
      answer(
        '1792930002.000001',
        `The slowdown came from one count query. ${'Detail. '.repeat(80)}DBM query 0a1b2c3d4e5f6071 read billions of rows.`,
      ),
      person('1792930003.000001', 'U2', 'who is the EM?'),
    ],
  };
  type Listing = {
    threads: Array<{
      root: { ts: string; link: string; text: string; botName: string | null };
      replyCount: number;
      replies: Array<{ ts: string; link: string; text: string; own?: true }>;
    }>;
    omitted: number;
    next: string | null;
  };

  it('lists the roots newest first without the own thread, with the latest answer and human replies', async () => {
    const { channel, historyReads, channelReads } = await setup({ history, threads });
    const response = await channel();
    expect(response.status).toBe(200);
    const listing = (await response.json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([r5, r4, r2, r1]);
    expect(listing.next).toBeNull();
    expect(historyReads).toEqual([
      expect.objectContaining({
        channel: 'C1',
        oldest: ((Date.now() - 48 * 3_600_000) / 1000).toFixed(6),
        latest: (Date.now() / 1000).toFixed(6),
        limit: 200,
      }),
    ]);
    expect(channelReads.sort()).toEqual([r1, r2, r4]);
    const buyBox = listing.threads[1]!;
    expect(buyBox.root).toMatchObject({
      botName: 'Opsgenie',
      text: 'P2 buy-box failures\nMonitor details',
    });
    expect(buyBox.replyCount).toBe(5);
    expect(buyBox.replies.map((r) => [r.text, r.own ?? false])).toEqual([
      ['Bottom line: the orders-db replicas saturated.', true],
      ['looks like it', false],
      ['thanks', false],
    ]);
    expect(listing.threads[0]!.replies).toEqual([]);
    const reply = buyBox.replies[1]!;
    expect(parseSlackMessageLink(reply.link)).toEqual({
      channelId: 'C1',
      messageTs: reply.ts,
      threadTs: r4,
    });
    expect(parseSlackMessageLink(buyBox.root.link)).toEqual({
      channelId: 'C1',
      messageTs: r4,
      threadTs: null,
    });
  });

  it('keeps only threads with a message holding every word, with the matching replies', async () => {
    const { channel } = await setup({ history, threads });
    const listing = (await (await channel({ query: 'DBM 0A1B2C3D4E5F6071' })).json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([r1]);
    const texts = listing.threads[0]!.replies.map((r) => r.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/^The slowdown came from one count query\./);
    expect(texts[0]).toContain('0a1b2c3d4e5f6071');
    expect(Buffer.byteLength(texts[0]!)).toBeLessThanOrEqual(310);
    const none = (await (await channel({ query: 'orders-db yesterday' })).json()) as Listing;
    expect(none.threads).toEqual([]);
  });

  it('reads at most 15 threads per listing and continues before the first one left out', async () => {
    const many = Array.from({ length: 17 }, (_, i) =>
      opsgenie(`17929${String(39000 - i * 10).padStart(5, '0')}.000001`, `alert ${i}`, 1),
    );
    const replies = Object.fromEntries(
      many.map((m) => [m.ts, [m, person(`${m.ts.slice(0, 10)}.500000`, 'U2', 'ok')]]),
    );
    const { channel, channelReads, historyReads } = await setup({
      history: many,
      threads: replies,
    });
    const first = (await (await channel()).json()) as Listing;
    expect(first.threads).toHaveLength(15);
    expect(channelReads).toHaveLength(15);
    expect(first.next).toBe(many[15]!.ts);
    await channel({ before: first.next });
    expect(historyReads[1]).toMatchObject({ latest: many[15]!.ts, inclusive: true });
  });

  it('gives threads with replies the budget first and counts the roots left out', async () => {
    const lifecycle = Array.from({ length: 120 }, (_, i) =>
      opsgenie(
        `17929${String(39900 - i).padStart(5, '0')}.000001`,
        `closed alert ${'x'.repeat(200)} ${i}`,
      ),
    );
    const { channel } = await setup({ history: [...lifecycle, ...history], threads });
    const response = await channel();
    const raw = await response.text();
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(24_000);
    const listing = JSON.parse(raw) as Listing;
    expect(listing.threads.filter((t) => t.replyCount > 0).map((t) => t.root.ts)).toEqual([
      r4,
      r2,
      r1,
    ]);
    expect(listing.omitted).toBeGreaterThan(0);
    expect(listing.threads.length + listing.omitted).toBe(124);
    const order = listing.threads.map((t) => t.root.ts);
    expect(order).toEqual([...order].sort().reverse());
  });

  it('lists at most 50 threads and drops a thread deleted while the listing runs', async () => {
    const lifecycle = Array.from({ length: 70 }, (_, i) =>
      opsgenie(`17929${String(39900 - i).padStart(5, '0')}.000001`, `closed ${i}`),
    );
    const { channel } = await setup({
      history: [...lifecycle, ...history],
      threads: { ...threads, [r2]: 'missing' },
    });
    const listing = (await (await channel()).json()) as Listing;
    expect(listing.threads).toHaveLength(50);
    expect(listing.threads.map((t) => t.root.ts)).toEqual(expect.arrayContaining([r4, r1]));
    expect(listing.threads.map((t) => t.root.ts)).not.toContain(r2);
    expect(listing.omitted).toBe(71 - 48);
  });

  it('continues below the last message of a full history page', async () => {
    const { channel } = await setup({ history, threads, historyMore: true });
    const listing = (await (await channel()).json()) as Listing;
    expect(listing.next).toBe('1792930000.000000');
  });

  it('fails a listing that finds the workspace budget for listings spent', async () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      opsgenie(`17929${String(39000 - i * 10).padStart(5, '0')}.000001`, `alert ${i}`, 1),
    );
    const replies = Object.fromEntries(many.map((m) => [m.ts, [m]]));
    const { channel, channelReads } = await setup({ history: many, threads: replies });
    await channel();
    await channel();
    expect((await channel()).status).toBe(503);
    expect(channelReads).toHaveLength(30);
  });

  const daysAgo = (days: number, i = 0) =>
    `${Math.floor(Date.now() / 1000 - days * 86_400) - i}.000001`;
  const prior = (ts: unknown) => String(ts).replace(/1$/, '0');
  const scanPage = (days: number, title: (i: number) => string) =>
    Array.from({ length: 200 }, (_, i) => opsgenie(daysAgo(days, i), title(i), 1));

  it('matches only first messages beyond 168 hours, over at most 5 pages, reading only matches', async () => {
    const pages = [10, 40, 90, 200, 300, 350].map((days) =>
      scanPage(days, (i) => `P3 disk usage ${days}d ${i}`),
    );
    const match = opsgenie(daysAgo(200, 100), 'P2 buy-box failures', 4);
    pages[3]![100] = match;
    pages[5]![0] = opsgenie(daysAgo(350), 'P2 buy-box failures again', 1);
    const replyOnly = opsgenie(daysAgo(90, 50), 'P3 checkout latency', 2);
    pages[2]![50] = replyOnly;
    const { channel, historyReads, channelReads } = await setup({
      historyPages: pages,
      threads: {
        [match.ts]: [
          match,
          answer(`${match.ts.slice(0, 10)}.100000`, 'Bottom line: the replicas saturated.'),
          person(`${match.ts.slice(0, 10)}.200000`, 'U2', 'scaled the replica'),
          person(`${match.ts.slice(0, 10)}.300000`, 'U3', 'fixed by the failover'),
          person(`${match.ts.slice(0, 10)}.400000`, 'U2', 'closing'),
        ],
        [replyOnly.ts]: [
          replyOnly,
          person(`${replyOnly.ts.slice(0, 10)}.1`, 'U2', 'buy-box failures too'),
        ],
      },
    });
    const listing = (await (
      await channel({ hours: 8_760, query: 'buy-box failures' })
    ).json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([match.ts]);
    expect(listing.threads[0]!.replies.map((r) => r.text)).toEqual([
      'Bottom line: the replicas saturated.',
      'fixed by the failover',
      'closing',
    ]);
    expect(channelReads).toEqual([match.ts]);
    expect(historyReads).toHaveLength(5);
    expect(historyReads[1]).toMatchObject({ latest: prior(pages[0]!.at(-1)!.ts), inclusive: true });
    expect(listing.next).toBe(prior(pages[4]!.at(-1)!.ts));
  });

  it('keeps one page and reply matches up to 168 hours, also with a query', async () => {
    const { channel, historyReads } = await setup({ history, threads, historyMore: true });
    const listing = (await (
      await channel({ hours: 168, query: 'DBM 0A1B2C3D4E5F6071' })
    ).json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([r1]);
    expect(historyReads).toHaveLength(1);
  });

  it('shows the latest answer and human replies of a matching root without matching replies', async () => {
    const { channel } = await setup({ history, threads });
    const listing = (await (await channel({ query: 'buy-box' })).json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([r4]);
    expect(listing.threads[0]!.replies.map((r) => r.text)).toEqual([
      'Bottom line: the orders-db replicas saturated.',
      'looks like it',
      'thanks',
    ]);
  });

  it('takes the extra history pages from the workspace budget and keeps what it found', async () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      opsgenie(`17929${String(39000 - i * 10).padStart(5, '0')}.000001`, `alert ${i}`, 1),
    );
    const pages = [10, 40, 90].map((days) => scanPage(days, (i) => `disk ${i}`));
    const found = opsgenie(daysAgo(10, 5), 'P2 buy-box failures');
    pages[0]![5] = found;
    const spend = await setup({
      history: many,
      threads: Object.fromEntries(many.map((m) => [m.ts, [m]])),
    });
    await spend.channel();
    await spend.channel();
    await adapter!.close();
    const { channel, historyReads } = await setup({ historyPages: pages });
    const listing = (await (await channel({ hours: 8_760, query: 'buy-box' })).json()) as Listing;
    expect(listing.threads.map((t) => t.root.ts)).toEqual([found.ts]);
    expect(historyReads).toHaveLength(1);
    expect(listing.next).toBe(prior(pages[0]!.at(-1)!.ts));
    const none = await channel({ hours: 8_760, query: 'nothing like this' });
    expect(none.status).toBe(503);
  });

  it('stops a long scan at the read cap and continues at the first thread left out', async () => {
    const page = scanPage(10, (i) => `P2 buy-box failures ${i}`);
    const { channel, historyReads, channelReads } = await setup({
      historyPages: [page, scanPage(40, (i) => `disk ${i}`)],
      threads: Object.fromEntries(page.map((m) => [m.ts, [m]])),
    });
    const listing = (await (await channel({ hours: 8_760, query: 'buy-box' })).json()) as Listing;
    expect(channelReads).toHaveLength(15);
    expect(listing.next).toBe(page[15]!.ts);
    expect(historyReads).toHaveLength(1);
  });

  it('fails a listing with words that finds the budget spent before any match', async () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      opsgenie(`17929${String(39000 - i * 10).padStart(5, '0')}.000001`, `alert ${i}`, 1),
    );
    const spend = await setup({
      history: many,
      threads: Object.fromEntries(many.map((m) => [m.ts, [m]])),
    });
    await spend.channel();
    await spend.channel();
    await adapter!.close();
    const { channel } = await setup({ history, threads });
    expect((await channel({ query: 'buy-box' })).status).toBe(503);
  });

  it('serves a run an app started, and fails closed for a lost origin or bad input', async () => {
    const trusted = { userId: 'UOPS', authorBotId: 'BOPS', messageTs: rootTs };
    const { channel } = await setup({
      history,
      threads,
      origin: [{ ...alert, ts: rootTs, user: 'UOPS', bot_id: 'BOPS' }],
      originMembers: ['UOPS'],
    });
    expect((await channel({}, trusted)).status).toBe(200);
    for (const input of [
      { hours: 0 },
      { hours: 8_761 },
      { hours: 1.5 },
      { query: 'x'.repeat(101) },
      { before: 'yesterday' },
    ])
      expect((await channel(input, trusted)).status).toBe(503);
    expect((await channel({}, { ...trusted, userId: 'U9' })).status).toBe(503);
    await adapter!.close();
    const userless = { userId: 'BDD', authorBotId: 'BDD', messageTs: rootTs };
    const integration = await setup({
      history,
      threads,
      origin: [{ ...alert, ts: rootTs, user: undefined, bot_id: 'BDD' }],
      trustedBotSenders: [{ teamId: 'T1', botId: 'BDD', channelIds: ['C1'] }],
    });
    expect((await integration.channel({}, userless)).status).toBe(200);
    expect(await integration.linked({}, userless).then((r) => r.json())).toEqual({
      refused: 'requester_not_member',
    });
    await adapter!.close();
    const everywhere = await setup({
      history,
      threads,
      origin: [{ ...alert, ts: rootTs, user: undefined, bot_id: 'BDD' }],
      trustedBotSenders: [{ teamId: 'T1', botId: 'BDD', channelIds: [], allChannels: true }],
    });
    expect(await everywhere.linked({}, userless).then((r) => r.json())).toMatchObject({
      channelId: 'C2',
    });
    expect(
      await everywhere
        .linked({ channelId: 'C1', messageTs: rootTs }, userless)
        .then((r) => r.json()),
    ).toMatchObject({ channelId: 'C1' });
    await adapter!.close();
    const untrusted = await setup({
      history,
      threads,
      origin: [{ ...alert, ts: rootTs, user: undefined, bot_id: 'BDD' }],
    });
    expect((await untrusted.channel({}, userless)).status).toBe(503);
    await adapter!.close();
    const shared = await setup({
      history,
      threads,
      originChannel: { ...open, is_ext_shared: true },
    });
    expect((await shared.channel()).status).toBe(503);
  });
});

describe('names of the people in a read', () => {
  const nameAll = () =>
    vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, `Name ${id}`])));

  it('names the human authors and the mentioned users of a thread, in message order', async () => {
    const userNames = nameAll();
    const { thread } = await setup({
      userNames,
      origin: [
        { ...alert, ts: rootTs, user: 'UAPP' },
        { ts: '1792940000.200001', user: 'U3', text: 'ask <@W7|robin> and <@U2>' },
        { ts: '1792940000.300001', user: 'U2', text: 'on it, <@U3>' },
        { ts: '1792940000.400001', user: 'UBOT', bot_id: 'B1', text: 'cc <@U8>' },
        { ts: '1792940000.500001', user: 'U9', text: '' },
        { ts: mentionTs, user: 'U1', text: '<@UBOT> who?' },
      ],
    });
    const body = (await (await thread()).json()) as { names: object };
    expect(userNames.mock.calls).toEqual([[['U3', 'W7', 'U2', 'U8']]]);
    expect(body.names).toEqual({ U3: 'Name U3', W7: 'Name W7', U2: 'Name U2', U8: 'Name U8' });
  });

  it('asks for at most 30 users', async () => {
    const userNames = nameAll();
    const { thread } = await setup({
      userNames,
      origin: [
        ...Array.from({ length: 40 }, (_, i) => ({
          ts: i ? `1792940000.${200001 + i}` : rootTs,
          user: `U${100 + i}`,
          text: 'x',
        })),
        { ts: mentionTs, user: 'U1' },
      ],
    });
    await thread();
    expect(userNames.mock.calls[0]![0]).toEqual(
      Array.from({ length: 30 }, (_, i) => `U${100 + i}`),
    );
  });

  it('leaves the read as it is without a name', async () => {
    const origin = [{ ts: rootTs, user: 'U2', text: 'hello' }];
    const { thread } = await setup({ origin });
    const without = await (await thread()).json();
    await adapter!.close();
    const { thread: unnamed } = await setup({ origin, userNames: async () => ({}) });
    expect(await (await unnamed()).json()).toEqual(without);
    expect(without).not.toHaveProperty('names');
  });

  it('names people in a linked thread and still checks access last', async () => {
    let target = open;
    const { linked } = await setup({
      thread: [alert, { ts: replyTs, user: 'U2', text: 'Looking, <@U3>' }],
      target: () => target,
      userNames: async (ids) => {
        if (target !== open) throw new Error('read after the refusal');
        return Object.fromEntries(ids.map((id) => [id, id.toLowerCase()]));
      },
    });
    expect(await (await linked()).json()).toMatchObject({ names: { U2: 'u2', U3: 'u3' } });
    await adapter!.close();
    const withdrawn = await setup({
      target: () => target,
      userNames: async () => {
        target = { ...open, is_private: true };
        return { U2: 'late' };
      },
    });
    expect(await (await withdrawn.linked()).json()).toEqual({ refused: 'channel_unavailable' });
  });

  it('names people in a channel listing', async () => {
    const userNames = nameAll();
    const root = '1792939000.100001';
    const { channel } = await setup({
      userNames,
      history: [{ ts: root, thread_ts: root, reply_count: 1, user: 'U2', text: 'help <@U4>' }],
      threads: {
        [root]: [
          { ts: root, user: 'U2', text: 'help <@U4>' },
          { ts: '1792939001.100001', user: 'U3', text: 'fixed' },
        ],
      },
    });
    const body = (await (await channel({ hours: 8_760 })).json()) as { names: object };
    expect(body.names).toEqual({ U2: 'Name U2', U4: 'Name U4', U3: 'Name U3' });
  });
});
