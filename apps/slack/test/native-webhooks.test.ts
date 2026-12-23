import { afterEach, expect, it, vi } from 'vitest';
import type { SlackChannelTopic } from '../../agent/src/contracts/slack-messages.js';
import { testInstallation } from './helpers/installations.js';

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

async function setup(channelTopic?: (channelId: string) => Promise<SlackChannelTopic>) {
  const members = new Set(['U0123456789']);
  const posts: Array<Record<string, unknown>> = [];
  const channel: Record<string, boolean | undefined> = {
    is_ext_shared: false,
    is_pending_ext_shared: false,
    is_org_shared: false,
    is_archived: false,
    is_member: true,
  };
  const installation = testInstallation(
    {
      teamId: 'T0123456789',
      installationId: 'U0BOT',
      botUserId: 'U0BOT',
      botId: 'B0BOT',
      trustedBotSenders: [],
    },
    {
      conversations: {
        members: async () => ({ ok: true, members: [...members], response_metadata: {} }),
        info: async () => ({ ok: true, channel }),
        replies: vi.fn(),
      },
      chat: {
        postMessage: async (args: Record<string, unknown>) => {
          posts.push(args);
          return { ok: true, message: { ts: '1792940000.100001' } };
        },
      },
    },
  );
  if (channelTopic) installation.slack.channelTopic = channelTopic;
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
    installationId: 'U0BOT',
    teamId: 'T0123456789',
    channelId: 'C0123456789',
    userId: 'U0123456789',
  };
  const post = (path: string, body: object, token = 'synthetic-service') =>
    realFetch(`http://127.0.0.1:${adapter!.port}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { members, posts, channel, identity, post };
}

it('checks a human channel member without a thread', async () => {
  const { members, channel, identity, post } = await setup();
  const route = '/native-authority/channel';
  expect((await post(route, identity, 'wrong')).status).toBe(401);
  const allowed = await post(route, identity);
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ ok: true });
  expect((await post(route, { ...identity, userId: 'B0BOT' })).status).toBe(503);
  expect((await post(route, { ...identity, installationId: 'U0OLD' })).status).toBe(503);
  members.delete('U0123456789');
  expect((await post(route, identity)).status).toBe(403);
  members.add('U0123456789');
  channel.is_ext_shared = true;
  expect((await post(route, identity)).status).toBe(503);
});

it('refuses a channel run and its post in an archived channel', async () => {
  const { posts, channel, identity, post } = await setup();
  channel.is_archived = undefined;
  expect((await post('/native-authority/channel', identity)).status).toBe(200);
  channel.is_archived = true;
  expect((await post('/native-authority/channel', identity)).status).toBe(403);
  const body = {
    ...identity,
    kind: 'schedule',
    deliveryId: 'occurrence_1',
    name: 'Digest',
    text: 'x',
  };
  expect((await post('/native-webhook-post', body)).status).toBe(403);
  expect(posts).toHaveLength(0);
});

// With `chat:write.public` Slack would accept these posts in a public channel
// the bot has left: the adapter refuses them itself (KAU-391).
it('refuses webhook and schedule runs and their posts once the bot was removed from the channel', async () => {
  const { posts, channel, identity, post } = await setup();
  expect((await post('/native-authority/channel', identity)).status).toBe(200);
  for (const removed of [false, undefined]) {
    channel.is_member = removed;
    expect((await post('/native-authority/channel', identity)).status).toBe(403);
    for (const kind of ['webhook', 'schedule'])
      expect(
        (
          await post('/native-webhook-post', {
            ...identity,
            kind,
            deliveryId: 'delivery_1',
            name: 'Alerts',
            text: 'x',
          })
        ).status,
      ).toBe(403);
  }
  expect(posts).toHaveLength(0);
  channel.is_member = true;
  expect((await post('/native-authority/channel', identity)).status).toBe(200);
});

it("gives a channel run its own channel's topic, only while its creator is a member", async () => {
  const route = '/native-messages/channel-topic';
  const answers: SlackChannelTopic[] = [
    { status: 'set', text: 'First responder: <@U0123456789>' },
    { status: 'none' },
    { status: 'unavailable' },
  ];
  let answer = answers[0]!;
  const channelTopic = vi.fn(async () => answer);
  const { members, channel, identity, post } = await setup(channelTopic);
  for (answer of answers) {
    // A channel beside the identity is ignored, as for a request's topic.
    const read = await post(route, { identity, channelId: 'C0OTHER' });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(answer);
  }
  expect(channelTopic.mock.calls).toEqual([['C0123456789'], ['C0123456789'], ['C0123456789']]);

  channelTopic.mockClear();
  expect((await post(route, { identity }, 'wrong')).status).toBe(401);
  expect((await post(route, {})).status).toBe(503);
  expect((await post(route, { identity: { ...identity, userId: 'B0BOT' } })).status).toBe(503);
  // The thread's route keeps refusing an identity without a request message.
  const threadless = { ...identity, rootTs: '', messageTs: '', authorBotId: null };
  for (const refused of [identity, threadless])
    expect((await post('/native-messages/topic', { identity: refused })).status).toBe(503);
  members.delete('U0123456789');
  expect((await post(route, { identity })).status).toBe(503);
  members.add('U0123456789');
  channel.is_member = false;
  expect((await post(route, { identity })).status).toBe(503);
  channel.is_member = true;
  expect(channelTopic).not.toHaveBeenCalled();

  channelTopic.mockImplementationOnce(async () => {
    const { identity: bot } = fixtures.installation as ReturnType<typeof testInstallation>;
    fixtures.installation = testInstallation(bot);
    return answer;
  });
  expect((await post(route, { identity })).status).toBe(503);
});

it('posts a webhook answer as a new root message with its footer and no channel-wide mentions', async () => {
  const { members, posts, identity, post } = await setup();
  const route = '/native-webhook-post';
  const body = {
    ...identity,
    kind: 'webhook',
    deliveryId: 'delivery_1',
    name: 'Alerts <&>',
    text: 'Hi <!here> and <!channel|channel>, <!everyone> @here @channel @everyone mail@here.example <@U0OTHER>',
  };
  const posted = await post(route, body);
  expect(posted.status).toBe(200);
  expect(await posted.json()).toEqual({ ts: '1792940000.100001' });
  expect(posts).toHaveLength(1);
  const [message] = posts as Array<{ blocks: Array<Record<string, unknown>> } & object>;
  expect(message).not.toHaveProperty('thread_ts');
  expect(message).toMatchObject({ channel: 'C0123456789' });
  expect(message!.blocks).toEqual([
    {
      type: 'markdown',
      text: 'Hi  and ,  here channel everyone mail@here.example <@U0OTHER>',
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '⚡ Webhook *Alerts &lt;&amp;&gt;* · added by <@U0123456789>',
        },
      ],
    },
  ]);
  expect(JSON.stringify(message)).not.toMatch(/<!| @here| @channel| @everyone/);

  await post(route, { ...body, text: 'a <!<!here>here> b @<!channel>channel c' });
  expect(JSON.stringify(posts[1])).not.toMatch(/<!|@here|@channel/);
  posts.pop();

  await post(route, { ...body, text: 'x'.repeat(20_000) });
  expect((posts[1] as { blocks: Array<{ text: string }> }).blocks[0]!.text).toHaveLength(12_000);

  expect((await post(route, { ...body, name: 'n'.repeat(81) })).status).toBe(503);
  expect((await post(route, { ...body, text: '<!here>' })).status).toBe(503);
  expect((await post(route, { ...body, kind: 'followup' })).status).toBe(503);
  members.delete('U0123456789');
  expect((await post(route, body)).status).toBe(403);
  expect(posts).toHaveLength(2);
});

it('posts a schedule answer with the schedule footer', async () => {
  const { posts, identity, post } = await setup();
  const posted = await post('/native-webhook-post', {
    ...identity,
    kind: 'schedule',
    deliveryId: 'occurrence_1',
    name: 'Morning alerts',
    text: 'Two alerts are open.',
  });
  expect(posted.status).toBe(200);
  const [message] = posts as Array<{ blocks: Array<Record<string, unknown>> } & object>;
  expect(message).not.toHaveProperty('thread_ts');
  expect(message!.blocks[1]).toEqual({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: '⏰ Schedule *Morning alerts* · added by <@U0123456789>' }],
  });
});
