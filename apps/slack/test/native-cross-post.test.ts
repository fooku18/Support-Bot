import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTaskKey } from '../../agent/src/contracts/task-key.js';
import { testInstallation } from './helpers/installations.js';
import {
  CROSS_POST_MAX_CHARS,
  CROSS_POST_TYPE,
  crossPostFooter,
  frozenPayloadValid,
  memberChannels,
  neutralizeBody,
  outgoingText,
  sendCrossPost,
} from '../src/cross-post.js';
import type { SlackDeps } from '../src/slackclient.js';

const fixtures = vi.hoisted(() => ({
  installation: undefined as unknown,
  crossPosts: new Set<string>(),
}));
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
    crossPosts(teamId: string, channelId: string) {
      return fixtures.crossPosts.has(`${teamId}/${channelId}`);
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
  fixtures.crossPosts.clear();
  vi.unstubAllGlobals();
});

const SOURCE = 'C0SOURCE';
const TARGET = 'C0TARGET';
const second = Math.floor(Date.now() / 1000) - 60;
const rootTs = `${second}.100001`;
const LINK = `https://example.slack.com/archives/${SOURCE}/p${second}100001`;
const OPERATION = '00000000-0000-4000-8000-000000000391';

type Flags = Record<string, unknown>;
const publicChannel = (changes: Flags = {}): Flags => ({
  is_channel: true,
  is_private: false,
  is_im: false,
  is_mpim: false,
  is_archived: false,
  is_general: false,
  is_member: true,
  is_shared: false,
  is_ext_shared: false,
  is_pending_ext_shared: false,
  is_org_shared: false,
  ...changes,
});

async function setup() {
  const channels: Record<string, Flags | undefined> = {
    [SOURCE]: publicChannel(),
    [TARGET]: publicChannel({ is_member: false }),
  };
  const reads = { channels: [] as string[], users: 0, replies: 0 };
  const state = {
    channels,
    reads,
    /** The token's scopes on each response; undefined: Slack sent none. */
    scopes: ['chat:write', 'chat:write.public', 'channels:read'] as string[] | undefined,
    user: { team_id: 'T1', is_restricted: false, is_ultra_restricted: false } as Flags,
    /** The requester is in the source channel only, never in the destination. */
    members: { [SOURCE]: ['U1'], [TARGET]: ['U2'] } as Record<string, string[]>,
    thread: [
      { ts: rootTs, user: 'U1', text: `please share this in <#${TARGET}|alerts>` },
    ] as Flags[],
    permalink: true,
    postError: undefined as unknown,
    posts: [] as Array<Record<string, unknown>>,
    permalinks: 0,
    /** The pages of `users.conversations`; an Error is a failed page. */
    pages: [] as Array<{ channels?: Flags[]; next?: string } | Error>,
    lists: [] as Array<Record<string, unknown>>,
  };
  fixtures.crossPosts.add(`T1/${SOURCE}`);
  fixtures.installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      conversations: {
        members: async ({ channel }: { channel: string }) => ({
          ok: true,
          members: state.members[channel] ?? [],
          response_metadata: {},
        }),
        info: async ({ channel }: { channel: string }) => {
          reads.channels.push(channel);
          const flags = state.channels[channel];
          if (!flags)
            throw Object.assign(new Error('An API error occurred: channel_not_found'), {
              code: 'slack_webapi_platform_error',
              data: { ok: false, error: 'channel_not_found' },
            });
          return {
            ok: true,
            channel: { id: channel, ...flags },
            response_metadata: state.scopes ? { scopes: state.scopes } : {},
          };
        },
        replies: async () => {
          reads.replies++;
          return { ok: true, messages: state.thread, response_metadata: {} };
        },
      },
      users: {
        conversations: async (args: Record<string, unknown>) => {
          const page = state.pages[state.lists.push(args) - 1] ?? state.pages.at(-1) ?? {};
          if (page instanceof Error) throw page;
          return {
            ok: true,
            channels: page.channels ?? [],
            response_metadata: { next_cursor: page.next ?? '' },
          };
        },
        info: async () => {
          reads.users++;
          return { ok: true, user: { id: 'U1', ...state.user } };
        },
      },
      chat: {
        getPermalink: async ({ channel, message_ts }: { channel: string; message_ts: string }) =>
          state.permalinks++ >= 0 && state.permalink
            ? {
                ok: true,
                permalink: `https://example.slack.com/archives/${channel}/p${message_ts.replace('.', '')}`,
              }
            : Promise.reject(new Error('no link')),
        postMessage: async (args: Record<string, unknown>) => {
          if (state.postError) throw state.postError;
          state.posts.push(args);
          return { ok: true, ts: '1792940000.300001' };
        },
        update: async () => ({ ok: true }),
      },
    },
  );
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
    channelId: SOURCE,
    rootTs,
    messageTs: rootTs,
    userId: 'U1',
    authorBotId: null,
  };
  const call = async (path: string, body: object) => {
    const response = await realFetch(`http://127.0.0.1:${adapter!.port}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const prepare = async (changes: Record<string, unknown> = {}) =>
    (
      await call('/native-cross-post/prepare', {
        identity,
        targets: [TARGET],
        text: 'The checkout outage is fixed.',
        ...changes,
      })
    ).body;
  const destinations = async (channels: unknown) =>
    (await call('/native-cross-post/destinations', { identity, channels })).body;
  const footer = crossPostFooter('U1', SOURCE, LINK);
  const send = async (changes: Record<string, unknown> = {}) =>
    (
      await call('/native-cross-post/send', {
        identity,
        target: TARGET,
        body: 'The checkout outage is fixed.',
        footer,
        permalink: LINK,
        operationId: OPERATION,
        ...changes,
      })
    ).body;
  const sendListed = async (changes: Record<string, unknown> = {}) =>
    (
      await call('/native-cross-post/send-listed', {
        identity,
        target: TARGET,
        body: 'The checkout outage is fixed.',
        footer,
        permalink: LINK,
        operationId: OPERATION,
        described: true,
        ...changes,
      })
    ).body;
  const list = async () => (await call('/native-cross-post/channels', { identity })).body;
  return { state, identity, call, list, destinations, prepare, send, sendListed, footer };
}

describe('cross-post text', () => {
  it('notifies nobody: no broadcast, user-group or user mention survives', () => {
    expect(
      neutralizeBody(
        'Hi <!here> <!channel|channel> <!everyone> @here <!subteam^S0TEAM|@oncall> <@U0PERSON|jane> <@U0OTHER> see <#C0OTHER|ops>',
      ),
    ).toBe('Hi    here oncall jane U0OTHER see <#C0OTHER|ops>');
    expect(neutralizeBody('<@U1|here>')).toBe('here');
    expect(neutralizeBody(neutralizeBody('a <!<!here>here> b'))).toBe(
      neutralizeBody('a <!<!here>here> b'),
    );
  });

  it.each([
    '<@U123|<@U456>>',
    '<@U123|<@U456|<@U789>>>',
    '<!subteam^S1|<@U456>> and <@U1|<!subteam^S2>>',
    '<@U1|<!here>> <@<!channel>U2>',
  ])('leaves no live mention in the nested form %s, and is a fixed point', (text) => {
    const body = neutralizeBody(text);
    expect(body).not.toMatch(/<@|<!/);
    expect(neutralizeBody(body)).toBe(body);
  });

  it('keeps an unchanged card with a nested mention valid at Post', () => {
    const body = neutralizeBody('Thanks <@U123|<@U456>> for the fix');
    expect(body).toBe('Thanks U456 for the fix');
    const footer = crossPostFooter('U1', SOURCE, LINK);
    expect(
      frozenPayloadValid({ source: SOURCE, requester: 'U1', body, footer, permalink: LINK }),
    ).toBe(true);
  });
});

describe('a confirmed cross-post', () => {
  const posted = (getPermalink: () => Promise<unknown>, bounded?: () => Promise<unknown>) =>
    ({
      webClient: {
        chat: {
          postMessage: async () => ({ ok: true, ts: '1792940000.300001' }),
          getPermalink,
        },
      },
      ...(bounded ? { receiptWebClient: { chat: { getPermalink: bounded } } } : {}),
      botUserId: 'UBOT',
    }) as unknown as SlackDeps;
  const value = { target: TARGET, body: 'Done.', footer: 'footer', operationId: OPERATION };

  it('is sent with its ts when the permalink lookup hangs, and leaves the link out', async () => {
    const hanging = vi.fn(() => new Promise(() => {}));
    const started = Date.now();
    expect(await sendCrossPost(posted(hanging), value, { permalinkTimeoutMs: 20 })).toEqual({
      outcome: 'sent',
      ts: '1792940000.300001',
    });
    expect(hanging).toHaveBeenCalledOnce();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('is sent without a link when the lookup fails, and reads it on the bounded transport', async () => {
    const unbounded = vi.fn(async () => ({ ok: true, permalink: 'https://example.com/unbounded' }));
    const failed = vi.fn(async () => Promise.reject(new Error('timeout')));
    expect(await sendCrossPost(posted(unbounded, failed), value)).toEqual({
      outcome: 'sent',
      ts: '1792940000.300001',
    });
    expect(failed).toHaveBeenCalledOnce();
    expect(unbounded).not.toHaveBeenCalled();
  });
});

describe('cross-post routes', () => {
  it('prepares the frozen text, footer and source link for a channel the thread names', async () => {
    const { prepare, footer } = await setup();
    expect(await prepare({ text: 'Fixed. <!here> ping <@U0PERSON>' })).toEqual({
      outcome: 'prepared',
      body: 'Fixed.  ping U0PERSON',
      footer,
      permalink: LINK,
      channels: [TARGET],
      refused: [],
    });
  });

  it('is refused while the workspace switch is off, before any Slack read of the destination', async () => {
    const { prepare, send, state } = await setup();
    fixtures.crossPosts.clear();
    expect(await prepare()).toEqual({ outcome: 'refused', code: 'cross_post_disabled' });
    expect(await send()).toEqual({ outcome: 'refused', code: 'cross_post_disabled' });
    expect(state.posts).toHaveLength(0);
  });

  it('refuses a channel the thread does not name, and reads no channel list', async () => {
    const { prepare, state } = await setup();
    state.thread = [{ ts: rootTs, user: 'U1', text: 'please share this in #alerts' }];
    expect(await prepare()).toEqual({
      outcome: 'refused',
      code: 'channel_not_in_thread',
      refused: [{ channel: TARGET, code: 'channel_not_in_thread' }],
    });
    // A rich-text channel element anywhere in the thread names it too.
    state.thread = [
      { ts: rootTs, user: 'U1', text: 'share it' },
      {
        ts: `${second}.200001`,
        user: 'U2',
        text: '',
        blocks: [{ type: 'rich_text', elements: [{ type: 'channel', channel_id: TARGET }] }],
      },
    ];
    expect((await prepare()).outcome).toBe('prepared');
  });

  it.each([
    [
      'private, with the bot a member',
      { is_private: true, is_member: true },
      'channel_unavailable',
    ],
    ['a direct message', { is_im: true, is_private: true }, 'channel_unavailable'],
    ['a group direct message', { is_mpim: true, is_private: true }, 'channel_unavailable'],
    ['archived', { is_archived: true }, 'channel_unavailable'],
    ['read-only', { is_read_only: true }, 'channel_unavailable'],
    ['without a privacy flag', { is_private: undefined }, 'channel_unavailable'],
    ['Slack Connect', { is_shared: true, is_ext_shared: true }, 'channel_shared'],
    ['pending shared', { is_pending_ext_shared: true }, 'channel_shared'],
    ['org shared', { is_org_shared: true }, 'channel_shared'],
    ['shared', { is_shared: true }, 'channel_shared'],
    ['#general', { is_general: true }, 'channel_general'],
  ])('refuses a destination that is %s', async (_, flags, code) => {
    const { prepare, send, state } = await setup();
    state.channels[TARGET] = publicChannel({ is_member: false, ...flags });
    expect(await prepare()).toEqual({
      outcome: 'refused',
      code,
      refused: [{ channel: TARGET, code }],
    });
    expect(await send()).toEqual({ outcome: 'refused', code });
    expect(state.posts).toHaveLength(0);
  });

  it('refuses an unknown destination and the source itself', async () => {
    const { prepare, state } = await setup();
    state.channels[TARGET] = undefined;
    expect(await prepare()).toMatchObject({ outcome: 'refused', code: 'channel_unavailable' });
    state.thread = [{ ts: rootTs, user: 'U1', text: `post in <#${SOURCE}>` }];
    expect(await prepare({ targets: [SOURCE] })).toMatchObject({
      outcome: 'refused',
      code: 'same_channel',
    });
  });

  it.each([
    ['private', { is_private: true }],
    ['shared', { is_ext_shared: true }],
    ['archived', { is_archived: true }],
  ])('refuses a %s source at prepare and at send', async (_, flags) => {
    const { prepare, send, state } = await setup();
    state.channels[SOURCE] = publicChannel(flags);
    const refused = await prepare();
    expect(refused.outcome).toBe('refused');
    expect(['source_not_public', 'source_unavailable']).toContain(refused.code);
    expect((await send()).outcome).toBe('refused');
    expect(state.posts).toHaveLength(0);
  });

  it('refuses a guest and a requester outside the source, and allows one outside the destination', async () => {
    const { prepare, state } = await setup();
    expect(state.members[TARGET]).not.toContain('U1');
    expect((await prepare()).outcome).toBe('prepared');
    state.user = { team_id: 'T1', is_restricted: true, is_ultra_restricted: false };
    expect(await prepare()).toEqual({ outcome: 'refused', code: 'requester_not_allowed' });
    state.user = { team_id: 'T1', is_restricted: false, is_ultra_restricted: true };
    expect(await prepare()).toEqual({ outcome: 'refused', code: 'requester_not_allowed' });
    state.user = { team_id: 'T1', is_restricted: false, is_ultra_restricted: false };
    state.members[SOURCE] = [];
    expect(await prepare()).toEqual({ outcome: 'refused', code: 'requester_not_allowed' });
  });

  it('shows no card without the source link, and refuses text over the limit instead of cutting it', async () => {
    const { prepare, state, footer } = await setup();
    const room = CROSS_POST_MAX_CHARS - outgoingText('', footer).length;
    expect((await prepare({ text: 'x'.repeat(room) })).outcome).toBe('prepared');
    expect(await prepare({ text: 'x'.repeat(room + 1) })).toEqual({
      outcome: 'refused',
      code: 'text_too_long',
    });
    expect(await prepare({ text: '<!here>' })).toEqual({ outcome: 'refused', code: 'text_empty' });
    state.permalink = false;
    expect(await prepare()).toEqual({ outcome: 'refused', code: 'source_link_unavailable' });
  });

  describe('without chat:write.public', () => {
    it('prepares for a public channel the bot has joined, and posts there with chat:write', async () => {
      const { prepare, send, state } = await setup();
      state.scopes = ['chat:write', 'channels:read'];
      state.channels[TARGET] = publicChannel({ is_member: true });
      expect((await prepare()).outcome).toBe('prepared');
      expect((await send()).outcome).toBe('sent');
      expect(state.posts).toHaveLength(1);
    });

    it('refuses an unjoined channel at prepare when Slack names the scopes', async () => {
      const { prepare, send, state } = await setup();
      state.scopes = ['chat:write', 'channels:read'];
      expect(await prepare()).toMatchObject({ outcome: 'refused', code: 'missing_scope' });
      expect(await send()).toEqual({ outcome: 'refused', code: 'missing_scope' });
      expect(state.posts).toHaveLength(0);
    });

    it.each(['missing_scope', 'not_in_channel'])(
      'maps Slack’s %s at send to the reinstall guidance when the scopes were unknown',
      async (error) => {
        const { prepare, send, state } = await setup();
        state.scopes = undefined;
        expect((await prepare()).outcome).toBe('prepared');
        state.postError = Object.assign(new Error(`An API error occurred: ${error}`), {
          code: 'slack_webapi_platform_error',
          data: { ok: false, error },
        });
        expect(await send()).toEqual({ outcome: 'refused', code: 'missing_scope' });
      },
    );
  });

  it('posts the frozen text once as a new top-level message that notifies nobody', async () => {
    const { send, state, footer } = await setup();
    expect(await send()).toEqual({
      outcome: 'sent',
      ts: '1792940000.300001',
      link: `https://example.slack.com/archives/${TARGET}/p1792940000300001`,
    });
    expect(state.posts).toEqual([
      {
        channel: TARGET,
        text: 'The checkout outage is fixed.',
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: 'The checkout outage is fixed.' } },
          { type: 'context', elements: [{ type: 'mrkdwn', text: footer }] },
        ],
        metadata: { event_type: CROSS_POST_TYPE, event_payload: { operation_id: OPERATION } },
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      },
    ]);
  });

  it('refuses a payload other than the frozen one', async () => {
    const { send, state, footer } = await setup();
    expect(await send({ body: 'Hi <!here>' })).toEqual({
      outcome: 'refused',
      code: 'payload_changed',
    });
    expect(await send({ footer: footer.replace('U1', 'U2') })).toEqual({
      outcome: 'refused',
      code: 'payload_changed',
    });
    expect(await send({ body: 'x'.repeat(CROSS_POST_MAX_CHARS) })).toEqual({
      outcome: 'refused',
      code: 'payload_changed',
    });
    expect(state.posts).toHaveLength(0);
  });

  it('posts a card with a nested mention unchanged at Post', async () => {
    const { prepare, send, state } = await setup();
    const prepared = await prepare({ text: 'Thanks <@U123|<@U456>> for the fix' });
    expect(prepared).toMatchObject({ outcome: 'prepared', body: 'Thanks U456 for the fix' });
    expect((await send({ body: prepared.body })).outcome).toBe('sent');
    expect(JSON.stringify(state.posts)).not.toMatch(/<@U(123|456)/);
  });

  it('refuses a destination that turned read-only between card and click', async () => {
    const { prepare, send, state } = await setup();
    expect((await prepare()).outcome).toBe('prepared');
    state.channels[TARGET] = publicChannel({ is_member: false, is_read_only: true });
    expect(await send()).toEqual({ outcome: 'refused', code: 'channel_unavailable' });
    expect(state.posts).toHaveLength(0);
  });

  it('refuses a destination that became private between card and click', async () => {
    const { prepare, send, state } = await setup();
    expect((await prepare()).outcome).toBe('prepared');
    state.channels[TARGET] = publicChannel({ is_private: true });
    expect(await send()).toEqual({ outcome: 'refused', code: 'channel_unavailable' });
    expect(state.posts).toHaveLength(0);
  });

  it('maps a posting restriction to channel_unavailable and a lost response to uncertain', async () => {
    const { send, state } = await setup();
    state.postError = Object.assign(new Error('An API error occurred: restricted_action'), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'restricted_action' },
    });
    expect(await send()).toEqual({ outcome: 'refused', code: 'channel_unavailable' });
    state.postError = Object.assign(new Error('socket hang up'), {
      code: 'slack_webapi_request_error',
    });
    expect(await send()).toEqual({ outcome: 'uncertain' });
  });

  it('never joins or leaves a channel', async () => {
    const { prepare, send, state } = await setup();
    await prepare();
    await send();
    expect(JSON.stringify(state.posts)).not.toContain('conversations.join');
    const client = (fixtures.installation as { slack: { webClient: Record<string, unknown> } })
      .slack.webClient;
    expect((client.conversations as Record<string, unknown>).join).toBeUndefined();
  });
});

describe('a cross-post to several channels', () => {
  const ids = ['C0ONE', 'C0TWO', 'C0THREE'];
  const several = async () => {
    const f = await setup();
    for (const id of ids) f.state.channels[id] = publicChannel({ is_member: false });
    f.state.thread = [
      { ts: rootTs, user: 'U1', text: `share in ${ids.map((id) => `<#${id}>`).join(', ')}` },
    ];
    const { reads } = f.state;
    const count = async (work: () => Promise<unknown>) => {
      Object.assign(reads, { users: 0, replies: 0 });
      reads.channels.length = 0;
      const result = await work();
      return {
        result,
        source: reads.channels.filter((id) => id === SOURCE).length,
        targets: reads.channels.filter((id) => id !== SOURCE),
        users: reads.users,
        replies: reads.replies,
      };
    };
    return { ...f, count };
  };
  afterEach(() => vi.useRealTimers());

  it('prepares with one round of shared checks and one read of the thread', async () => {
    const { prepare, count } = await several();
    const one = await count(() => prepare({ targets: ids.slice(0, 1) }));
    const all = await count(() => prepare({ targets: ids }));
    expect(all.result).toMatchObject({ outcome: 'prepared', channels: ids, refused: [] });
    expect(all.targets).toEqual(ids);
    expect([all.source, all.users, all.replies]).toEqual([one.source, one.users, one.replies]);
  });

  it('gives each refused destination its own code beside the allowed ones', async () => {
    const { prepare, state } = await several();
    state.channels.C0ONE = publicChannel({ is_private: true });
    state.channels.C0TWO = undefined;
    expect(await prepare({ targets: ids })).toMatchObject({
      outcome: 'prepared',
      channels: ['C0THREE'],
      refused: [
        { channel: 'C0ONE', code: 'channel_unavailable' },
        { channel: 'C0TWO', code: 'channel_unavailable' },
      ],
    });
    state.channels.C0THREE = publicChannel({ is_shared: true });
    expect(await prepare({ targets: ids })).toEqual({
      outcome: 'refused',
      code: 'channel_unavailable',
      refused: [
        { channel: 'C0ONE', code: 'channel_unavailable' },
        { channel: 'C0TWO', code: 'channel_unavailable' },
        { channel: 'C0THREE', code: 'channel_shared' },
      ],
    });
  });

  it('refuses the whole call for one channel the thread does not name, and reads no destination', async () => {
    const { prepare, count } = await several();
    const { result, targets } = await count(() => prepare({ targets: [...ids, TARGET] }));
    expect(result).toEqual({
      outcome: 'refused',
      code: 'channel_not_in_thread',
      refused: [{ channel: TARGET, code: 'channel_not_in_thread' }],
    });
    expect(targets).toEqual([]);
  });

  it('takes one to eighty different channels', async () => {
    const { call, identity } = await several();
    const status = async (targets: unknown) =>
      (await call('/native-cross-post/prepare', { identity, targets, text: 'Done.' })).status;
    const many = Array.from({ length: 81 }, (_, i) => `C0N${i}`);
    for (const targets of [[], many, ['C0ONE', 'C0ONE'], [5], 'C0ONE', undefined])
      expect(await status(targets)).not.toBe(200);
    expect(await status(many.slice(1))).toBe(200);
  });

  it('reuses the shared checks between sends for ten seconds, never from prepare', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const { prepare, send, count, state } = await several();
    await prepare({ targets: ids });
    const first = await count(() => send({ target: 'C0ONE' }));
    expect(first).toMatchObject({ result: { outcome: 'sent' }, targets: ['C0ONE'], users: 1 });
    expect(first.source).toBeGreaterThan(0);
    const next = await count(() => send({ target: 'C0TWO' }));
    expect(next).toMatchObject({
      result: { outcome: 'sent' },
      source: 0,
      targets: ['C0TWO'],
      users: 0,
      replies: 0,
    });
    vi.setSystemTime(Date.now() + 10_000);
    expect(await count(() => send({ target: 'C0THREE' }))).toMatchObject({
      source: first.source,
      users: 1,
    });
    // Another request of the same thread confirms its own message.
    const other = await count(() =>
      send({
        target: 'C0ONE',
        identity: {
          installationId: 'UBOT',
          teamId: 'T1',
          channelId: SOURCE,
          rootTs,
          messageTs: `${second}.200002`,
          userId: 'U1',
          authorBotId: null,
        },
      }),
    );
    expect(other.source).toBeGreaterThan(0);
    expect(state.posts).toHaveLength(3);
  });

  it('checks the switch and the destination anew for every send', async () => {
    const { send, state } = await several();
    expect((await send({ target: 'C0ONE' })).outcome).toBe('sent');
    state.channels.C0TWO = publicChannel({ is_archived: true });
    expect(await send({ target: 'C0TWO' })).toEqual({
      outcome: 'refused',
      code: 'channel_unavailable',
    });
    fixtures.crossPosts.clear();
    expect(await send({ target: 'C0THREE' })).toEqual({
      outcome: 'refused',
      code: 'cross_post_disabled',
    });
    expect(state.posts).toHaveLength(1);
  });

  it('returns a rate limit with its time, and reuses no check for the fresh send after it', async () => {
    const { send, state } = await several();
    state.postError = Object.assign(new Error('A rate-limit has been reached'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: 7,
    });
    expect(await send({ target: 'C0ONE' })).toEqual({
      outcome: 'refused',
      code: 'rate_limited',
      retryAfterMs: 7000,
    });
    state.postError = undefined;
    // The requester left the source while the agent waited.
    state.members[SOURCE] = [];
    expect(await send({ target: 'C0ONE', fresh: true })).toEqual({
      outcome: 'refused',
      code: 'requester_not_allowed',
    });
    // The refused check left nothing to reuse either.
    expect((await send({ target: 'C0TWO' })).outcome).toBe('refused');
    expect(state.posts).toHaveLength(0);
  });
});

describe('a cross-post to the bot’s own channels', () => {
  /** One entry of `users.conversations`, with the flags Slack returns there. */
  const listed = (id: string, changes: Flags = {}): Flags => ({
    id,
    name: `name-${id.toLowerCase()}`,
    topic: { value: `topic of ${id}` },
    purpose: { value: '' },
    is_private: false,
    is_archived: false,
    is_general: false,
    is_shared: false,
    is_ext_shared: false,
    is_org_shared: false,
    is_pending_ext_shared: false,
    ...changes,
  });
  const own = async (...pages: Array<{ channels?: Flags[]; next?: string } | Error>) => {
    const f = await setup();
    f.state.pages = pages.length
      ? pages
      : [{ channels: [listed(SOURCE), listed('C0ONE'), listed('C0TWO')] }];
    // The thread describes the channels and names none.
    f.state.thread = [{ ts: rootTs, user: 'U1', text: 'share it in all your channels' }];
    return f;
  };
  const refusedList = { outcome: 'refused', code: 'list_unavailable' };
  const entry = (id: string) => ({
    id,
    name: `name-${id.toLowerCase()}`,
    topic: `topic of ${id}`,
    purpose: '',
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lists every page without the source, the general, shared and private channels', async () => {
    const { list, state } = await own(
      { channels: [listed(SOURCE), listed('C0ONE')], next: 'p2' },
      {
        channels: [
          listed('C0GENERAL', { is_general: true }),
          listed('C0SHARED', { is_shared: true }),
          listed('C0PENDING', { is_pending_ext_shared: true }),
          listed('C0PRIVATE', { is_private: true }),
          listed('C0ARCHIVED', { is_archived: true }),
        ],
        next: 'p3',
      },
      { channels: [listed('C0TWO')] },
    );
    expect(await list()).toEqual({
      outcome: 'listed',
      channels: [entry('C0ONE'), entry('C0TWO')],
    });
    expect(state.lists).toEqual(
      [{}, { cursor: 'p2' }, { cursor: 'p3' }].map((page) => ({
        types: 'public_channel',
        exclude_archived: true,
        limit: 200,
        ...page,
      })),
    );
  });

  it.each<[string, Array<{ channels?: Flags[]; next?: string } | Error>, number, string]>([
    [
      'a failed page',
      [{ channels: [listed('C0ONE')], next: 'p2' }, new Error('timeout')],
      2,
      'page_failed:unknown',
    ],
    ['a repeated cursor', [{ channels: [listed('C0ONE')], next: 'same' }], 2, 'cursor_repeated'],
    [
      'more than twenty pages',
      Array.from({ length: 21 }, (_, i) => ({
        channels: [listed(`C0N${i}`)],
        next: i < 20 ? `p${i}` : '',
      })),
      20,
      'too_many_pages',
    ],
    ...[
      'id',
      'name',
      'is_private',
      'is_archived',
      'is_general',
      'is_shared',
      'is_ext_shared',
      'is_org_shared',
      'is_pending_ext_shared',
    ].map((field): [string, Array<{ channels: Flags[] }>, number, string] => [
      `a channel without ${field}`,
      [{ channels: [listed('C0ONE'), listed('C0TWO', { [field]: undefined })] }],
      1,
      `field_missing:${field}`,
    ]),
  ])(
    'refuses the whole list after %s, and logs the reason without a channel',
    async (_, pages, read, reason) => {
      const output: string[] = [];
      for (const method of ['log', 'warn', 'error'] as const)
        vi.spyOn(console, method).mockImplementation((line) => void output.push(String(line)));
      const f = await own(...pages);
      expect(await f.list()).toEqual(refusedList);
      expect(f.state.lists).toHaveLength(read);
      f.state.lists.length = 0;
      expect(await f.prepare({ targets: ['C0ONE'], described: true })).toEqual(refusedList);
      f.state.lists.length = 0;
      expect(await f.sendListed({ target: 'C0ONE' })).toEqual(refusedList);
      expect(f.state.posts).toHaveLength(0);
      // One line for each of the three refusals, ending with the reason.
      const line = `native cross-post refused code=list_unavailable reason=${reason}`;
      expect(output.join('').split(line)).toHaveLength(4);
      expect(output.join('')).not.toMatch(/C0ONE|C0TWO|name-/);
    },
  );

  it.each([
    ['accepts', 30_000],
    ['refuses', 30_001],
  ])('%s a list whose last page ends after %i ms', async (outcome, end) => {
    let time = 0;
    let page = 0;
    // The second page starts in time and ends at the limit or after it.
    const ends = [10_000, end];
    const slack = {
      webClient: {
        users: {
          conversations: async () => {
            time = ends[page]!;
            return {
              ok: true,
              channels: [listed(`C0N${page}`)],
              response_metadata: { next_cursor: page++ ? '' : 'p2' },
            };
          },
        },
      },
    } as unknown as SlackDeps;
    const list = memberChannels(slack, () => time);
    if (outcome === 'accepts') expect([...(await list).keys()]).toEqual(['C0N0', 'C0N1']);
    else await expect(list).rejects.toMatchObject({ code: 'list_unavailable', reason: 'time' });
    expect(page).toBe(2);
  });

  it('reads exactly twenty pages', async () => {
    const { list } = await own(
      ...Array.from({ length: 20 }, (_, i) => ({
        channels: [listed(`C0N${i}`)],
        next: i < 19 ? `p${i}` : '',
      })),
    );
    expect(((await list()) as { channels: unknown[] }).channels).toHaveLength(20);
  });

  it('gives a guest, and a workspace with the switch off, no list and no card', async () => {
    const f = await own();
    f.state.user = { team_id: 'T1', is_restricted: true };
    const guest = { outcome: 'refused', code: 'requester_not_allowed' };
    expect(await f.list()).toEqual(guest);
    expect(await f.prepare({ targets: ['C0ONE'], described: true })).toEqual(guest);
    fixtures.crossPosts.clear();
    const off = { outcome: 'refused', code: 'cross_post_disabled' };
    expect(await f.list()).toEqual(off);
    expect(await f.prepare({ targets: ['C0ONE'], described: true })).toEqual(off);
    expect(f.state.lists).toHaveLength(0);
  });

  it('prepares a described set from the fresh list alone', async () => {
    const f = await own();
    expect(await f.prepare({ targets: ['C0ONE', 'C0TWO'], described: true })).toMatchObject({
      outcome: 'prepared',
      channels: ['C0ONE', 'C0TWO'],
      refused: [],
    });
    expect(f.state.lists).toHaveLength(1);
    // Only the source is looked up on its own; the thread is not searched for names.
    expect(f.state.reads.channels.filter((id) => id !== SOURCE)).toEqual([]);
  });

  it.each([
    ['outside the list', 'C0PRIVATE', 'channel_not_listed'],
    ['that is shared', 'C0SHARED', 'channel_shared'],
    ['that is the general one', 'C0GENERAL', 'channel_general'],
    ['that is the source', SOURCE, 'same_channel'],
  ])('refuses the whole described set for one channel %s', async (_, channel, code) => {
    const f = await own({
      channels: [
        listed(SOURCE),
        listed('C0ONE'),
        listed('C0SHARED', { is_ext_shared: true }),
        listed('C0GENERAL', { is_general: true }),
      ],
    });
    // Named in the thread too: a described set is checked against the list only.
    f.state.thread = [{ ts: rootTs, user: 'U1', text: `<#${channel}>` }];
    f.state.channels[channel] ??= publicChannel();
    expect(await f.prepare({ targets: ['C0ONE', channel], described: true })).toEqual({
      outcome: 'refused',
      code,
      refused: [{ channel, code }],
    });
  });

  it('reads no list for up to twenty named channels, at the card or the send', async () => {
    const f = await own(new Error('listing down'));
    const targets = Array.from({ length: 20 }, (_, i) => `C0N${i}`);
    for (const id of targets) f.state.channels[id] = publicChannel({ is_member: false });
    f.state.thread = [{ ts: rootTs, user: 'U1', text: targets.map((id) => `<#${id}>`).join(' ') }];
    expect(await f.prepare({ targets })).toMatchObject({ outcome: 'prepared', channels: targets });
    expect((await f.send({ target: 'C0N1' })).outcome).toBe('sent');
    expect(f.state.lists).toHaveLength(0);
  });

  it('checks more than twenty named channels against the list, and unjoined ones on their own', async () => {
    const members = Array.from({ length: 18 }, (_, i) => `C0N${i}`);
    const f = await own({
      channels: [
        ...members.map((id) => listed(id)),
        listed('C0SHARED', { is_org_shared: true }),
        listed('C0GENERAL', { is_general: true }),
      ],
    });
    f.state.channels.C0UNJOINED = publicChannel({ is_member: false });
    f.state.channels.C0PRIVATE = publicChannel({ is_private: true });
    const targets = [...members, 'C0SHARED', 'C0GENERAL', 'C0UNJOINED', 'C0PRIVATE'];
    f.state.thread = [{ ts: rootTs, user: 'U1', text: targets.map((id) => `<#${id}>`).join(' ') }];
    expect(await f.prepare({ targets })).toMatchObject({
      outcome: 'prepared',
      channels: [...members, 'C0UNJOINED'],
      refused: [
        { channel: 'C0SHARED', code: 'channel_shared' },
        { channel: 'C0GENERAL', code: 'channel_general' },
        { channel: 'C0PRIVATE', code: 'channel_unavailable' },
      ],
    });
    expect(f.state.lists).toHaveLength(1);
    expect(f.state.reads.channels.filter((id) => id !== SOURCE)).toEqual([
      'C0UNJOINED',
      'C0PRIVATE',
    ]);
    // Not named in the thread: refused as with fewer channels.
    expect((await f.prepare({ targets: [...targets, 'C0OTHER'] })).code).toBe(
      'channel_not_in_thread',
    );
    expect((await f.sendListed({ target: 'C0UNJOINED', described: false })).outcome).toBe('sent');
    expect(await f.sendListed({ target: 'C0PRIVATE', described: false })).toEqual({
      outcome: 'refused',
      code: 'channel_unavailable',
    });
  });

  it('reads one list for the sends of ten seconds, never that of the card', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const f = await own();
    await f.prepare({ targets: ['C0ONE', 'C0TWO'], described: true });
    expect((await f.sendListed({ target: 'C0ONE' })).outcome).toBe('sent');
    expect(f.state.lists).toHaveLength(2);
    expect((await f.sendListed({ target: 'C0TWO' })).outcome).toBe('sent');
    expect(f.state.lists).toHaveLength(2);
    await f.sendListed({ target: 'C0TWO', fresh: true });
    expect(f.state.lists).toHaveLength(3);
    vi.setSystemTime(Date.now() + 10_000);
    await f.sendListed({ target: 'C0TWO' });
    expect(f.state.lists).toHaveLength(4);
  });

  it('does not take the checks of a plain send, which read no list', async () => {
    const f = await own();
    expect((await f.send()).outcome).toBe('sent');
    expect(f.state.lists).toHaveLength(0);
    expect(await f.sendListed()).toEqual({ outcome: 'refused', code: 'channel_not_listed' });
    expect(f.state.lists).toHaveLength(1);
  });

  it.each([
    ['left the list', undefined, 'channel_not_listed'],
    ['became private', { is_private: true }, 'channel_not_listed'],
    ['became shared', { is_ext_shared: true }, 'channel_shared'],
    ['became the general one', { is_general: true }, 'channel_general'],
  ])('posts nothing in a described channel that %s after the card', async (_, flags, code) => {
    const f = await own();
    expect((await f.prepare({ targets: ['C0ONE'], described: true })).outcome).toBe('prepared');
    f.state.pages = [{ channels: flags ? [listed('C0ONE', flags)] : [] }];
    f.state.channels.C0ONE = publicChannel();
    expect(await f.sendListed({ target: 'C0ONE' })).toEqual({ outcome: 'refused', code });
    expect(f.state.posts).toHaveLength(0);
  });

  it('checks the switch before every send, also with a list to reuse', async () => {
    const f = await own();
    expect((await f.sendListed({ target: 'C0ONE' })).outcome).toBe('sent');
    fixtures.crossPosts.clear();
    expect(await f.sendListed({ target: 'C0TWO' })).toEqual({
      outcome: 'refused',
      code: 'cross_post_disabled',
    });
    expect(f.state.posts).toHaveLength(1);
  });

  it('reports a read-only channel, which the list does not show, as Slack refuses it', async () => {
    const f = await own();
    f.state.postError = Object.assign(new Error('An API error occurred'), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'restricted_action_read_only_channel' },
    });
    expect(await f.sendListed({ target: 'C0ONE' })).toEqual({
      outcome: 'refused',
      code: 'channel_unavailable',
    });
  });

  it('looks up no link when the agent wants none, and needs to know the kind', async () => {
    const f = await own();
    expect(await f.sendListed({ target: 'C0ONE', link: false })).toEqual({
      outcome: 'sent',
      ts: '1792940000.300001',
    });
    expect(f.state.permalinks).toBe(0);
    expect(await f.sendListed({ target: 'C0ONE' })).toHaveProperty('link');
    expect(await f.sendListed({ target: 'C0ONE', described: undefined })).not.toHaveProperty(
      'outcome',
    );
    expect(f.state.posts).toHaveLength(2);
  });
});

describe('cross-post destinations', () => {
  const named = (name: string, changes: Flags = {}) =>
    publicChannel({ name, is_member: false, ...changes });

  it('returns the first three allowed channels with their current names, after one round of shared checks', async () => {
    const { destinations, state } = await setup();
    const ids = ['C0ONE', 'C0TWO', 'C0THREE', 'C0FOUR'];
    for (const id of ids) state.channels[id] = named(`${id.toLowerCase()}-now`);
    state.reads.channels.length = 0;
    state.reads.users = 0;
    expect(await destinations(['C0ONE', 'C0ONE', 'C0TWO', 'C0THREE', 'C0FOUR'])).toEqual({
      outcome: 'checked',
      channels: [
        { id: 'C0ONE', name: 'c0one-now' },
        { id: 'C0TWO', name: 'c0two-now' },
        { id: 'C0THREE', name: 'c0three-now' },
      ],
    });
    const found = state.reads.channels.filter((id) => id !== SOURCE);
    expect(found).toEqual(['C0ONE', 'C0TWO', 'C0THREE']);
    // As many reads of the source and the requester as for a single channel.
    const shared = [state.reads.channels.length - found.length, state.reads.users];
    state.reads.channels.length = 0;
    state.reads.users = 0;
    await destinations(['C0ONE']);
    expect([state.reads.channels.length - 1, state.reads.users]).toEqual(shared);
    expect(state.posts).toHaveLength(0);
  });

  it.each([
    ['private', { is_private: true, is_member: true }],
    ['archived', { is_archived: true }],
    ['read-only', { is_read_only: true }],
    ['shared', { is_shared: true, is_ext_shared: true }],
    ['pending shared', { is_pending_ext_shared: true }],
    ['org shared', { is_org_shared: true }],
    ['the general channel', { is_general: true }],
    ['without a name', { name: undefined }],
  ])('leaves out a channel that is %s and never names it', async (_, flags) => {
    const { destinations, state } = await setup();
    state.channels.C0ONE = named('hidden-name', flags);
    state.channels.C0TWO = named('incidents');
    const answer = await destinations(['C0ONE', SOURCE, 'C0UNKNOWN', 'G0PRIVATE', 'C0TWO']);
    expect(answer).toEqual({
      outcome: 'checked',
      channels: [{ id: 'C0TWO', name: 'incidents' }],
    });
    expect(await destinations(['C0ONE'])).toEqual({ outcome: 'checked', channels: [] });
  });

  it('leaves out an unjoined channel without chat:write.public', async () => {
    const { destinations, state } = await setup();
    state.scopes = ['chat:write', 'channels:read'];
    state.channels.C0ONE = named('unjoined');
    state.channels.C0TWO = named('joined', { is_member: true });
    expect(await destinations(['C0ONE', 'C0TWO'])).toEqual({
      outcome: 'checked',
      channels: [{ id: 'C0TWO', name: 'joined' }],
    });
  });

  it('refuses with the shared check’s own code before it reads any found channel', async () => {
    const { destinations, state } = await setup();
    state.channels.C0ONE = named('incidents');
    const refused = async (code: string) => {
      state.reads.channels.length = 0;
      expect(await destinations(['C0ONE'])).toEqual({ outcome: 'refused', code });
      expect(state.reads.channels).not.toContain('C0ONE');
    };
    fixtures.crossPosts.clear();
    await refused('cross_post_disabled');
    fixtures.crossPosts.add(`T1/${SOURCE}`);
    state.user = { team_id: 'T1', is_restricted: true };
    await refused('requester_not_allowed');
    state.user = { team_id: 'T1' };
    state.channels[SOURCE] = publicChannel({ is_ext_shared: true });
    state.reads.channels.length = 0;
    expect((await destinations(['C0ONE'])).code).toMatch(/^source_/);
    expect(state.reads.channels).not.toContain('C0ONE');
  });

  it('takes at most ten channel IDs, and names no channel when Slack cannot be read', async () => {
    const { call, identity, destinations, state } = await setup();
    for (const channels of [
      Array.from({ length: 11 }, (_, i) => `C0N${i}`),
      [5],
      'C0ONE',
      undefined,
    ])
      expect(
        (await call('/native-cross-post/destinations', { identity, channels })).status,
      ).not.toBe(200);
    state.channels.C0ONE = named('incidents');
    Object.defineProperty(state.channels, 'C0TWO', {
      get: () => {
        throw new Error('socket hang up');
      },
    });
    expect(await destinations(['C0ONE', 'C0TWO'])).toEqual({
      outcome: 'refused',
      code: 'temporarily_unavailable',
    });
  });
});

describe('the bot removed from a channel (KAU-391)', () => {
  it('stops ordinary delivery, status lines and merge request status there', async () => {
    const { call, state } = await setup();
    const identity = { installationId: 'UBOT', teamId: 'T1', channelId: SOURCE, rootTs };
    const deliver = () =>
      call('/native-delivery', {
        operationId: '00000000-0000-4000-8000-000000000392',
        taskKey: buildTaskKey(identity),
        channel: SOURCE,
        rootTs,
        requesterUserId: 'U1',
        text: 'Answer.',
      });
    const status = () =>
      call('/native-status', {
        taskKey: buildTaskKey(identity),
        channel: SOURCE,
        rootTs,
        messageTs: rootTs,
        requesterUserId: 'U1',
        authorBotId: null,
        runId: '00000000-0000-4000-8000-000000000393',
        text: 'Working…',
        editOnly: false,
      });
    const mergeRequest = () =>
      call('/native-mr-status', {
        taskKey: buildTaskKey(identity),
        channel: SOURCE,
        rootTs,
        requesterUserId: 'U1',
        messageTs: rootTs,
        authorBotId: null,
        mergeRequest: 'https://gitlab.example.com/group/project/-/merge_requests/1',
        text: 'Pipeline running.',
      });
    state.channels[SOURCE] = publicChannel({ is_member: false });
    expect((await deliver()).status).toBe(503);
    await status();
    expect((await mergeRequest()).status).toBe(503);
    expect(state.posts).toHaveLength(0);
    state.channels[SOURCE] = publicChannel();
    expect((await deliver()).status).toBe(200);
    expect(state.posts).toHaveLength(1);
  });
});
