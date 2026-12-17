/**
 * `/native-mr-status` (`CODING_MR_STATUS=on`): a task merge request's status
 * message, posted once and edited in place, under the same installation,
 * channel, membership, thread and request checks as a run's status line. The
 * saved timestamp is a hint: only the app's own status message of this merge
 * request in the thread is edited.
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
const statusTs = `${second}.300001`;
const MR = 'https://gitlab.example.com/group/app/-/merge_requests/7';
const metadata = { event_type: 'support_agent_mr_status', event_payload: { mergeRequest: MR } };
/** The app's own status message of the merge request. */
const own = (ts: string, meta: unknown = metadata) => ({
  ts,
  user: 'UBOT',
  bot_id: 'B1',
  metadata: meta,
});

/** The thread's replies after the root; a post adds its message. */
let replies: unknown[] = [];
/** Runs at each thread read, by its number (1: the authority check's). */
let onRead: (read: number) => void = () => {};

function slackChat(updateError?: string) {
  return {
    postMessage: vi.fn(async (args: Record<string, unknown>) => {
      replies.push(own(statusTs, args.metadata));
      return { ok: true, ts: statusTs };
    }),
    update: vi.fn(async (_args: Record<string, unknown>) => {
      if (updateError)
        throw Object.assign(new Error(updateError), { data: { error: updateError } });
      return { ok: true };
    }),
  };
}

const installation = (chat: ReturnType<typeof slackChat>, members: string[]) => {
  let reads = 0;
  return testInstallation(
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
        replies: async () => {
          onRead(++reads);
          return {
            ok: true,
            messages: [{ ts: rootTs, user: 'U1' }, ...replies],
            response_metadata: {},
          };
        },
      },
      chat,
    },
  );
};

async function setup(chat = slackChat(), { members = ['U1'], thread = [] as unknown[] } = {}) {
  replies = [...thread];
  onRead = () => {};
  fixtures.installation = installation(chat, members);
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
  const identity = { installationId: 'UBOT', teamId: 'T1', channelId: 'C1', rootTs };
  const show = async (text: string, changes: Record<string, unknown> = {}) => {
    const response = await realFetch(`http://127.0.0.1:${adapter!.port}/native-mr-status`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({
        taskKey: buildTaskKey(identity),
        channel: 'C1',
        rootTs,
        requesterUserId: 'U1',
        messageTs: rootTs,
        authorBotId: null,
        mergeRequest: MR,
        text,
        ...changes,
      }),
    });
    return { status: response.status, body: response.ok ? await response.json() : undefined };
  };
  return { chat, show };
}

describe('the status message of a task merge request', () => {
  it('posts it once with its metadata, then edits it by its timestamp', async () => {
    const { chat, show } = await setup();
    expect(await show('Task merge request !7: draft.')).toEqual({
      status: 200,
      body: { ts: statusTs },
    });
    expect(chat.postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      thread_ts: rootTs,
      text: 'Task merge request !7: draft.',
      metadata,
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(await show('Task merge request !7: ready.', { ts: statusTs })).toEqual({
      status: 200,
      body: { ts: statusTs },
    });
    expect(chat.postMessage).toHaveBeenCalledOnce();
    expect(chat.update).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      ts: statusTs,
      text: 'Task merge request !7: ready.',
      metadata,
    });
  });

  it("edits the thread's own status message of the merge request when no timestamp was saved", async () => {
    const { chat, show } = await setup(slackChat(), {
      thread: [
        // Another user's message and another merge request's status message don't count.
        { ts: `${second}.200001`, user: 'U2', metadata },
        {
          ts: `${second}.200002`,
          user: 'UBOT',
          bot_id: 'B1',
          metadata: { ...metadata, event_payload: { mergeRequest: `${MR}0` } },
        },
        { ts: statusTs, user: 'UBOT', bot_id: 'B1', metadata },
      ],
    });
    expect(await show('Task merge request !7: ready.')).toEqual({
      status: 200,
      body: { ts: statusTs },
    });
    expect(chat.postMessage).not.toHaveBeenCalled();
    expect(chat.update).toHaveBeenCalledWith(expect.objectContaining({ ts: statusTs }));
  });

  it('posts a new message when the saved one is gone', async () => {
    const gone = await setup(slackChat());
    expect(
      (await gone.show('Task merge request !7: ready.', { ts: `${second}.250001` })).body,
    ).toEqual({
      ts: statusTs,
    });
    expect(gone.chat.update).not.toHaveBeenCalled();
    expect(gone.chat.postMessage).toHaveBeenCalledOnce();
    await adapter!.close();
    // Deleted between the thread read and the edit.
    const raced = await setup(slackChat('message_not_found'), {
      thread: [own(`${second}.250001`)],
    });
    expect(
      (await raced.show('Task merge request !7: ready.', { ts: `${second}.250001` })).body,
    ).toEqual({
      ts: statusTs,
    });
    expect(raced.chat.update).toHaveBeenCalledOnce();
    expect(raced.chat.postMessage).toHaveBeenCalledOnce();
  });

  it("never edits a saved timestamp that is not this merge request's own message in the thread", async () => {
    const other = `${second}.200002`;
    const answer = `${second}.200003`;
    const { chat, show } = await setup(slackChat(), {
      thread: [
        // The app's answer, another merge request's status message, and a
        // person's message that copies the metadata.
        { ts: answer, user: 'UBOT', bot_id: 'B1' },
        own(other, { ...metadata, event_payload: { mergeRequest: `${MR}0` } }),
        { ts: `${second}.200004`, user: 'U2', metadata },
        own(statusTs),
      ],
    });
    for (const ts of [answer, other, `${second}.200004`]) {
      expect((await show('Task merge request !7: ready.', { ts })).body).toEqual({ ts: statusTs });
    }
    expect(chat.update.mock.calls.map(([args]) => args.ts)).toEqual([statusTs, statusTs, statusTs]);
    expect(chat.postMessage).not.toHaveBeenCalled();
    await adapter!.close();
    // Without the merge request's own message the saved one is not edited: a new one is posted.
    const fresh = await setup(slackChat(), {
      thread: [{ ts: answer, user: 'UBOT', bot_id: 'B1' }],
    });
    expect((await fresh.show('Task merge request !7: ready.', { ts: answer })).body).toEqual({
      ts: statusTs,
    });
    expect(fresh.chat.update).not.toHaveBeenCalled();
    expect(fresh.chat.postMessage).toHaveBeenCalledOnce();
  });

  it('writes nothing through an installation replaced while the thread was read', async () => {
    for (const thread of [[own(statusTs)], []]) {
      const { chat, show } = await setup(slackChat(), { thread });
      // Replaced after the authority check, during the status message lookup.
      onRead = (read) => {
        if (read === 2) fixtures.installation = installation(slackChat(), ['U1']);
      };
      expect((await show('Task merge request !7: ready.', { ts: statusTs })).status).toBe(503);
      expect(chat.update).not.toHaveBeenCalled();
      expect(chat.postMessage).not.toHaveBeenCalled();
      await adapter!.close();
    }
    // Replaced while an edit failed because the message is gone: no fallback post.
    const gone = slackChat('message_not_found');
    const { show } = await setup(gone, { thread: [own(statusTs)] });
    gone.update.mockImplementationOnce(async () => {
      fixtures.installation = installation(slackChat(), ['U1']);
      throw Object.assign(new Error('message_not_found'), { data: { error: 'message_not_found' } });
    });
    expect((await show('Task merge request !7: ready.', { ts: statusTs })).status).toBe(503);
    expect(gone.update).toHaveBeenCalledOnce();
    expect(gone.postMessage).not.toHaveBeenCalled();
  });

  it('refuses another failed edit (also cant_update_message), a requester who left the channel and a malformed request', async () => {
    // `cant_update_message` is a refusal, not a gone message: no second message is posted.
    for (const code of ['ratelimited', 'cant_update_message']) {
      const failing = await setup(slackChat(code), { thread: [own(statusTs)] });
      expect((await failing.show('x', { ts: statusTs })).status).toBe(503);
      expect(failing.chat.update).toHaveBeenCalledOnce();
      expect(failing.chat.postMessage).not.toHaveBeenCalled();
      await adapter!.close();
    }
    const malformed = await setup();
    for (const changes of [
      { channel: 'C2' },
      { text: '' },
      { text: 'x'.repeat(3001) },
      { mergeRequest: '' },
      { ts: 'not-a-ts' },
      { messageTs: undefined },
      { authorBotId: 7 },
      // A request that is not in the thread (deleted), or from another author.
      { messageTs: `${second}.900001` },
      { authorBotId: 'B9' },
    ])
      expect((await malformed.show('x', changes)).status).toBe(503);
    expect(malformed.chat.postMessage).not.toHaveBeenCalled();
    expect(malformed.chat.update).not.toHaveBeenCalled();
    await adapter!.close();
    const left = await setup(slackChat(), { members: ['U2'] });
    expect((await left.show('x')).status).toBe(503);
    expect(left.chat.postMessage).not.toHaveBeenCalled();
  });
});
