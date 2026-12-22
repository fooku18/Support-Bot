/**
 * Who must have written a run's source message. After a teammate's Create MR
 * press the run's requester is not its author: `messageAuthor` names the
 * author, only for that message and that presser. Checked on every route that
 * confirms a source message; anyone else is refused as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testInstallation } from './helpers/installations.js';
import { buildTaskKey } from '../../agent/src/contracts/task-key.js';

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

const second = Math.floor(Date.now() / 1000) - 60;
const rootTs = `${second}.100001`;
/** The answered request, written by U1. */
const messageTs = `${second}.200001`;
const forkedTs = `${second}.300001`;
const request = { ts: messageTs, user: 'U1', text: 'What is wrong?' };
/** U2 pressed Create MR on the answer to U1's message. */
const pressed = { messageTs, userId: 'U1', pressedBy: 'U2' };
type Changes = Record<string, unknown>;

async function setup({ messages = [request] as unknown[], members = ['U1', 'U2', 'U3'] } = {}) {
  const chat = {
    postMessage: vi.fn(async () => ({ ok: true, ts: `${second}.900001` })),
    update: vi.fn(async () => ({ ok: true })),
    delete: vi.fn(async () => ({ ok: true })),
  };
  const threads: Record<string, unknown[]> = {
    [rootTs]: [{ ts: rootTs, user: 'U9', text: 'An alert' }, ...messages],
    // The root this app posted for U1's `!fork`.
    [forkedTs]: [
      {
        ts: forkedTs,
        user: 'UBOT',
        bot_id: 'B1',
        text: 'Forked',
        metadata: {
          event_type: 'support_agent_fork',
          event_payload: { forkId: 'a'.repeat(32), requester: 'U1' },
        },
      },
    ],
  };
  fixtures.installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      conversations: {
        members: async () => ({ ok: true, members, response_metadata: {} }),
        info: async () => ({
          ok: true,
          channel: {
            is_ext_shared: false,
            is_pending_ext_shared: false,
            is_org_shared: false,
            is_member: true,
          },
        }),
        replies: async ({ ts }: { ts: string }) => ({
          ok: true,
          messages: threads[ts] ?? [],
          response_metadata: {},
        }),
      },
      chat,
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
  const post = async (route: string, body: object) =>
    (
      await realFetch(`http://127.0.0.1:${adapter!.port}${route}`, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status;
  const identityOf = (changes: Changes) => ({
    installationId: 'UBOT',
    teamId: 'T1',
    channelId: 'C1',
    rootTs,
    messageTs,
    userId: 'U2',
    authorBotId: null,
    ...changes,
  });
  /** A status message names the task and the request in single fields. */
  const statusOf = (changes: Changes) => {
    const { userId, installationId, teamId, channelId, ...rest } = identityOf(changes);
    return {
      ...rest,
      taskKey: buildTaskKey({ installationId, teamId, channelId, rootTs: rest.rootTs }),
      channel: channelId,
      requesterUserId: userId,
    };
  };
  const routes: Record<string, (changes: Changes) => Promise<number>> = {
    check: (changes) => post('/native-authority/check', identityOf(changes)),
    step: (changes) => post('/native-authority/check', { ...identityOf(changes), step: true }),
    'mention check': (changes) =>
      post('/native-authority/check', { ...identityOf(changes), mention: { noteId: 1 } }),
    'request text': (changes) => post('/native-authority/request-text', identityOf(changes)),
    'thread read': (changes) =>
      post('/native-messages/thread', { identity: identityOf(changes), after: null }),
    'run status': (changes) =>
      post('/native-status', {
        ...statusOf(changes),
        runId: `run-${Math.random()}`,
        text: 'Thinking…',
        editOnly: false,
      }),
    'merge request status': (changes) =>
      post('/native-mr-status', {
        ...statusOf(changes),
        mergeRequest: 'https://gitlab.example.com/group/app/-/merge_requests/7',
        text: 'Draft.',
      }),
  };
  return { chat, routes };
}

const ROUTES = [
  'check',
  'step',
  'mention check',
  'request text',
  'thread read',
  'run status',
  'merge request status',
];

describe.each(ROUTES)('the author of the source message: %s', (name) => {
  it('accepts the author, and a presser whose identity names that author', async () => {
    const { routes } = await setup();
    const route = routes[name]!;
    expect(await route({ userId: 'U1' })).toBe(200);
    expect(await route({ messageAuthor: pressed })).toBe(200);
    // The author's own identity needs no field and is not hurt by one.
    expect(await route({ userId: 'U1', messageAuthor: pressed })).toBe(200);
  });

  it('refuses everyone and everything else', async () => {
    const { routes, chat } = await setup({
      messages: [request, { ts: `${second}.250001`, user: 'U1' }],
    });
    const route = routes[name]!;
    const refused: Array<[string, Changes]> = [
      ['a foreign message', {}],
      ['another person with the original message', { userId: 'U3', messageAuthor: pressed }],
      [
        'another message of the same author',
        { messageTs: `${second}.250001`, messageAuthor: pressed },
      ],
      ['a wrong author', { messageAuthor: { ...pressed, userId: 'U9' } }],
      ['a bot identity', { authorBotId: 'B2', messageAuthor: pressed }],
      ['no presser', { messageAuthor: { messageTs, userId: 'U1' } }],
      ['a malformed author', { messageAuthor: { ...pressed, userId: ['U1'] } }],
      ['a malformed field on an own message', { userId: 'U1', messageAuthor: 'U1' }],
      ['null', { userId: 'U1', messageAuthor: null }],
    ];
    for (const [why, changes] of refused) expect([why, await route(changes)]).toEqual([why, 503]);
    expect(chat.postMessage).not.toHaveBeenCalled();
  });

  it('accepts the presser on the root of a fork, and nobody else', async () => {
    const { routes } = await setup();
    const route = routes[name]!;
    const forked = { rootTs: forkedTs, messageTs: forkedTs };
    const author = { ...pressed, messageTs: forkedTs };
    // A read of the thread before its own root is refused for its bounds, not its author.
    expect(await route({ ...forked, userId: 'U1' })).toBe(200);
    expect(await route({ ...forked, messageAuthor: author })).toBe(200);
    expect(await route(forked)).toBe(503);
    expect(await route({ ...forked, userId: 'U3', messageAuthor: author })).toBe(503);
    expect(await route({ ...forked, messageAuthor: { ...author, userId: 'U9' } })).toBe(503);
  });

  it('still needs the presser in the channel and the message in the thread', async () => {
    const left = await setup({ members: ['U1'] });
    expect(await left.routes[name]!({ messageAuthor: pressed })).not.toBe(200);
    await adapter!.close();
    for (const messages of [
      [],
      [{ ts: messageTs, user: 'USLACKBOT', subtype: 'tombstone', text: '' }],
    ]) {
      const deleted = await setup({ messages });
      expect(await deleted.routes[name]!({ messageAuthor: pressed })).not.toBe(200);
      await adapter!.close();
    }
    // The author left the channel: the presser's request stands on its own.
    const authorLeft = await setup({ members: ['U2'] });
    expect(await authorLeft.routes[name]!({ messageAuthor: pressed })).toBe(200);
  });
});

it('never reuses a step check for another expected author', async () => {
  const { routes } = await setup();
  expect(await routes.step!({ messageAuthor: pressed })).toBe(200);
  expect(await routes.step!({})).toBe(503);
  expect(await routes.step!({ messageAuthor: { ...pressed, userId: 'U9' } })).toBe(503);
  expect(await routes.step!({ messageAuthor: pressed })).toBe(200);
});
