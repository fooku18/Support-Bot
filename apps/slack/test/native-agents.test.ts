import { afterEach, expect, it, vi } from 'vitest';
import { createNativeAgentAdapter, nativeThreadReply } from '../src/native-agents.js';
import type { SlackDeps } from '../src/slackclient.js';
const identity = {
  teamId: 'TTEST',
  installationId: 'UBOT',
  botUserId: 'UBOT',
  botId: 'BBOT',
  trustedBotSenders: [],
};
const slack = {} as SlackDeps;
const adapter = () =>
  createNativeAgentAdapter({
    baseUrl: 'http://native.internal',
    token: 'service-only',
    identity,
    slack,
  });
afterEach(() => vi.restoreAllMocks());
it('native ingress forwards the action token and uses the authenticated event identity', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ runId: 'run', owner: 'owner' }));
  await adapter().mention(
    {
      type: 'app_mention',
      channel: 'CTEST',
      user: 'UACTOR',
      ts: '1794740000.1',
      text: 'Question',
      action_token: 'scoped-never-retain',
    },
    'EV1',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe('http://native.internal/agents/start');
  const body = JSON.parse(String(init?.body));
  expect(body.userId).toBe('UACTOR');
  expect(body.teamId).toBe('TTEST');
  expect(body.actionToken).toBe('scoped-never-retain');
});
it('rejects bot impersonation before any native service call', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  await expect(
    adapter().mention(
      {
        type: 'app_mention',
        channel: 'CTEST',
        user: 'UACTOR',
        bot_id: 'BOTHER',
        ts: '1794740000.1',
      },
      'EV2',
    ),
  ).rejects.toThrow('identity');
  expect(fetch).not.toHaveBeenCalled();
});
it('forwards bounded public descriptors, never event download URLs or tokens', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ runId: 'r', owner: 'o' }));
  await adapter().mention(
    {
      type: 'app_mention',
      channel: 'CTEST',
      user: 'UACTOR',
      ts: '1794740000.1',
      files: [
        {
          id: 'FFILE',
          name: 'report.csv',
          mimetype: 'text/csv',
          size: 12,
          mode: 'snippet',
          is_external: false,
          updated: 1,
          user: 'UACTOR',
          url_private_download: 'https://files.slack.com/never-forward',
        },
      ],
    },
    'EV4',
  );
  const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
  expect(body.files).toHaveLength(1);
  expect(body.files[0]).toMatchObject({
    id: 'FFILE',
    sourceTs: '1794740000.1',
    mime: 'text/csv',
    bytes: 12,
    hosted: true,
  });
  expect(body.files[0].revision).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(body)).not.toContain('never-forward');
});
it('forwards every attachment for the agent to read or skip, on mentions, replies and new threads', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ runId: 'r', owner: 'o' }));
  const file = {
    id: 'FFILE',
    name: 'report.json',
    mimetype: 'application/json',
    size: 12,
    mode: 'snippet',
    is_external: false,
    updated: 1,
  };
  const files = [
    file,
    { ...file, id: 'FPDF', name: 'report.pdf', mimetype: 'application/pdf', mode: 'hosted' },
    { ...file, id: 'FLINK', is_external: true },
    ...Array.from({ length: 21 }, (_, i) => ({
      ...file,
      id: `FIMAGE${i}`,
      mimetype: 'image/png',
      mode: 'hosted',
      size: 4 * 1024 ** 2,
    })),
  ];
  const event = {
    type: 'app_mention',
    channel: 'CTEST',
    user: 'UACTOR',
    ts: '1794740000.1',
    files,
  };
  await adapter().mention(event, 'EV5');
  await adapter().mention(event, 'EV6', 'owner');
  await adapter().mention(event, 'EV7', undefined, false, true);
  expect(fetch.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
    'start',
    'followup',
    'start',
  ]);
  for (const [, init] of fetch.mock.calls) {
    const body = JSON.parse(String(init?.body));
    expect(body.files).toHaveLength(files.length);
    expect(
      body.files.slice(0, 3).map((f: { mime: string; hosted: boolean }) => [f.mime, f.hosted]),
    ).toEqual([
      ['application/json', true],
      ['application/pdf', true],
      ['application/json', false],
    ]);
  }
  expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body)).newThread).toBe(true);
});
it('refuses malformed attachment lists before service admission', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const event = { type: 'app_mention', channel: 'CTEST', user: 'UACTOR', ts: '1794740000.1' };
  for (const files of [
    Array.from({ length: 201 }, (_, i) => ({ id: `FFILE${i}` })),
    [{ id: 'https://example.com/file' }],
  ])
    await expect(adapter().mention({ ...event, files }, 'EV8')).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('fails closed on denied resume without falling back to a coordinator route', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 409 }));
  await expect(
    adapter().resume({
      runId: 'run',
      actor: 'UACTOR',
      owner: 'stale',
      toolCallId: 'ask',
      answer: 'choice',
    }),
  ).rejects.toThrow('409');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]![0])).toContain('/agents/resume');
});

it('routes only eligible unmentioned thread messages through the existing sender policy', async () => {
  const { nativeThreadReply } = await import('../src/native-agents.js');
  const message = {
    type: 'message',
    channel: 'CTEST',
    user: 'UACTOR',
    ts: '1794740001.1',
    thread_ts: '1794740000.1',
    text: 'What about the earlier answer?',
  };
  expect(nativeThreadReply(message, identity)?.type).toBe('app_mention');
  for (const changed of [
    { thread_ts: undefined },
    { thread_ts: message.ts },
    { user: 'UBOT' },
    { bot_id: 'BOTHER' },
    { subtype: 'message_changed' },
    { subtype: 'message_deleted' },
    { text: '<@UBOT> explicitly mentioned' },
    { type: 'app_mention' },
  ])
    expect(nativeThreadReply({ ...message, ...changed }, identity)).toBeNull();
  const trusted = {
    ...identity,
    trustedBotSenders: [
      {
        teamId: 'TTEST',
        userId: 'UACTOR',
        botId: 'BTRUSTED',
        channelIds: ['CTEST'],
      },
    ],
  };
  expect(
    nativeThreadReply({ ...message, bot_id: 'BTRUSTED', subtype: 'bot_message' }, trusted),
  ).not.toBeNull();
});

const threadReply = {
  type: 'message',
  channel: 'CTEST',
  user: 'UACTOR',
  ts: '1794740001.1',
  thread_ts: '1794740000.1',
};
const longLog = Array.from({ length: 600 }, (_, i) => `2026-11-27T10:00:${i} ERROR boom`).join(
  '\n',
);

it('treats an unmentioned thread reply that is also sent to the channel as a follow-up', () => {
  const reply = {
    ...threadReply,
    subtype: 'thread_broadcast',
    text: 'And how do I do the same for Poland?',
  };
  expect(nativeThreadReply(reply, identity)?.type).toBe('app_mention');
});

it('answers an unmentioned forward of a message that mentioned the bot', () => {
  const forward = {
    ...threadReply,
    text: 'this one',
    attachments: [{ is_share: true, author_id: 'UOTHER', text: '<@UBOT> why did checkout fail?' }],
  };
  expect(nativeThreadReply(forward, identity)?.type).toBe('app_mention');
});

it('ignores the message copy of a mention beyond the flattened content cap', () => {
  const copy = { ...threadReply, text: `${longLog}\n<@UBOT> what does this log mean?` };
  expect(Buffer.byteLength(copy.text)).toBeGreaterThan(16 * 1024);
  expect(nativeThreadReply(copy, identity)).toBeNull();
});

it('ignores the message copy of a rich-text mention beyond the flattened content cap', () => {
  const blocks = (userId: string) => [
    {
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_section',
          elements: [
            { type: 'text', text: `${longLog}\n` },
            { type: 'user', user_id: userId },
            { type: 'text', text: ' please check' },
          ],
        },
      ],
    },
  ];
  expect(nativeThreadReply({ ...threadReply, blocks: blocks('UBOT') }, identity)).toBeNull();
  expect(nativeThreadReply({ ...threadReply, blocks: blocks('UOTHER') }, identity)).not.toBeNull();
});

it('ignores the message copy of a mention made in a section block or an attachment', () => {
  const section = [{ type: 'section', text: { type: 'mrkdwn', text: '<@UBOT> alert fired' } }];
  expect(nativeThreadReply({ ...threadReply, blocks: section }, identity)).toBeNull();
  expect(
    nativeThreadReply({ ...threadReply, attachments: [{ text: '<@UBOT> alert fired' }] }, identity),
  ).toBeNull();
  expect(
    nativeThreadReply(
      { ...threadReply, text: longLog, attachments: [{ text: '<@UBOT> alert fired' }] },
      identity,
    ),
  ).toBeNull();
});

it('turns an unmentioned top-level message into a new-thread request', async () => {
  const { nativeNewThread } = await import('../src/native-agents.js');
  const message = {
    type: 'message',
    channel: 'CTEST',
    user: 'UACTOR',
    ts: '1794740000.1',
    text: 'Checkout is down',
  };
  expect(nativeNewThread(message, identity)?.type).toBe('app_mention');
  expect(nativeNewThread({ ...message, thread_ts: message.ts }, identity)).not.toBeNull();
  expect(nativeNewThread({ ...message, subtype: 'file_share' }, identity)).not.toBeNull();
  for (const changed of [
    { thread_ts: '1794739999.1' },
    { user: 'UBOT' },
    { bot_id: 'BOTHER', subtype: 'bot_message' },
    { subtype: 'channel_join' },
    { subtype: 'message_changed' },
    { subtype: 'thread_broadcast', thread_ts: '1794739999.1' },
    { text: '<@UBOT> explicitly mentioned' },
    { text: '!help' },
    { channel: 'D123' },
    { type: 'app_mention' },
  ])
    expect(nativeNewThread({ ...message, ...changed }, identity)).toBeNull();
  const trusted = {
    ...identity,
    trustedBotSenders: [
      {
        teamId: 'TTEST',
        userId: 'UINCIDENT',
        botId: 'BINCIDENT',
        channelIds: ['CRED', 'CTEST'],
      },
      { teamId: 'TTEST', userId: 'UALERT', botId: 'BALERT', channelIds: ['CTEST'] },
    ],
  };
  const card = { ...message, user: 'UINCIDENT', bot_id: 'BINCIDENT', subtype: 'bot_message' };
  expect(nativeNewThread(card, trusted)).not.toBeNull();
  const alert = { ...message, user: 'UALERT', bot_id: 'BALERT', text: '', subtype: 'bot_message' };
  expect(
    nativeNewThread({ ...alert, attachments: [{ text: 'Monitor alert' }] }, trusted),
  ).not.toBeNull();
  expect(nativeNewThread({ ...card, channel: 'COTHER' }, trusted)).toBeNull();
});

it('asks the agent to start a new thread with the newThread flag and surfaces its refusal code', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ error: 'new_threads_disabled' }, { status: 409 }));
  const { NativeAgentRefusal } = await import('../src/native-agents.js');
  const error = await adapter()
    .mention(
      { type: 'app_mention', channel: 'CTEST', user: 'UACTOR', ts: '1794740000.1', text: 'Hi' },
      'EV2',
      undefined,
      false,
      true,
    )
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(NativeAgentRefusal);
  expect((error as InstanceType<typeof NativeAgentRefusal>).code).toBe('new_threads_disabled');
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe('http://native.internal/agents/start');
  expect(JSON.parse(String(init?.body))).toMatchObject({ newThread: true });
});
it('forwards the action token of an unmentioned reply as a follow-up', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ runId: 'run', owner: 'owner' }));
  const reply = nativeThreadReply(
    {
      type: 'message',
      channel: 'CTEST',
      user: 'UACTOR',
      ts: '1794740000.2',
      thread_ts: '1794740000.1',
      text: 'more detail',
      action_token: 'scoped-never-retain',
    },
    identity,
  );
  expect(reply?.action_token).toBe('scoped-never-retain');
  await adapter().mention(reply!, 'EV2', 'owner');
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe('http://native.internal/agents/followup');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    actionToken: 'scoped-never-retain',
    expectedOwner: 'owner',
  });
});
it("forwards the requester's Slack time zone and starts without it when the profile read fails", async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ runId: 'run', owner: 'owner' }));
  const info = vi.fn().mockResolvedValueOnce({ ok: true, user: { tz: 'Europe/Berlin' } });
  info.mockRejectedValueOnce(new Error('ratelimited'));
  const withProfile = createNativeAgentAdapter({
    baseUrl: 'http://native.internal',
    token: 'service-only',
    identity,
    slack: { receiptWebClient: { users: { info } } } as unknown as SlackDeps,
  });
  const event = {
    type: 'app_mention',
    channel: 'CTEST',
    user: 'UACTOR',
    ts: '1794740000.1',
    text: 'Q',
  };
  await withProfile.mention(event, 'EV1');
  await withProfile.mention(event, 'EV2');
  expect(info).toHaveBeenCalledWith({ user: 'UACTOR' });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).timeZone).toBe('Europe/Berlin');
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).not.toHaveProperty('timeZone');
});
it('starts in UTC when the profile lookup stalls', async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ runId: 'run', owner: 'owner' }));
    const stalled = createNativeAgentAdapter({
      baseUrl: 'http://native.internal',
      token: 'service-only',
      identity,
      slack: {
        receiptWebClient: { users: { info: () => new Promise(() => {}) } },
      } as unknown as SlackDeps,
    });
    const started = stalled.mention(
      { type: 'app_mention', channel: 'CTEST', user: 'UACTOR', ts: '1794740000.1', text: 'Q' },
      'EV1',
    );
    await vi.advanceTimersByTimeAsync(2000);
    await started;
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).not.toHaveProperty('timeZone');
  } finally {
    vi.useRealTimers();
  }
});
