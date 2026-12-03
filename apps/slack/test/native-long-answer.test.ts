import { afterEach, describe, expect, it, vi } from 'vitest';
import { testInstallation } from './helpers/installations.js';
import {
  longAnswerNotice,
  SLACK_MARKDOWN_CHARS,
  splitLongAnswer,
} from '../src/generated/long-answer.js';
import { buildTaskKey } from '../src/taskkey.js';

const fixtures = vi.hoisted(() => ({ installation: undefined as unknown, transfers: 0 }));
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
vi.mock('../src/file-upload.js', async (original) => ({
  ...(await original<typeof import('../src/file-upload.js')>()),
  transferSlackFile: async () => {
    fixtures.transfers++;
  },
}));
import { DELIVERY_SETTLE_MS, startNativeAdapter } from '../src/native-application.js';

const realFetch = globalThis.fetch;
let adapter: Awaited<ReturnType<typeof startNativeAdapter>> | undefined;
afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const rootTs = '1792940000.100001';
const long = Array.from(
  { length: 450 },
  (_, i) => `Line ${String(i + 1).padStart(5, '0')} of the long answer.`,
).join('\n');

async function setup(
  options: {
    complete?: () => Promise<unknown>;
    authority?: () => Response;
    thread?: Array<Record<string, unknown>>;
    members?: () => Promise<unknown>;
    post?: () => Promise<unknown>;
  } = {},
) {
  fixtures.transfers = 0;
  const order: string[] = [];
  const split = splitLongAnswer(long)!;
  const postMessage = vi.fn(async () => {
    order.push('post');
    if (options.post) return options.post();
    return { ok: true, message: { ts: '1792940000.200001' } };
  });
  const installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      conversations: {
        members:
          options.members ?? (async () => ({ ok: true, members: ['U1'], response_metadata: {} })),
        info: async () => ({
          ok: true,
          channel: { is_ext_shared: false, is_pending_ext_shared: false, is_org_shared: false },
        }),
        replies: async () => ({
          ok: true,
          messages: options.thread ?? [{ ts: rootTs, user: 'U1' }],
          response_metadata: {},
        }),
      },
      chat: { postMessage },
      files: {
        getUploadURLExternal: async () => {
          order.push('allocate');
          return { ok: true, file_id: 'F0ANSWER', upload_url: 'https://files.slack.com/u/1' };
        },
        completeUploadExternal:
          options.complete ??
          (async () => {
            order.push('complete');
            return { ok: true, files: [{ id: 'F0ANSWER' }] };
          }),
        info: async () => ({
          ok: true,
          file: {
            id: 'F0ANSWER',
            user: 'UBOT',
            size: split.file.bytes,
            permalink: 'https://slack.com/files/F0ANSWER',
            shares: { private: { C1: [{ ts: '1792940000.150001', thread_ts: rootTs }] } },
          },
        }),
      },
    },
  );
  fixtures.installation = installation;
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/agents/delivery-authority' && options.authority) return options.authority();
      return Response.json({ ok: true });
    }),
  );
  adapter = await startNativeAdapter({
    SERVICE_TOKEN: 'synthetic-service',
    NATIVE_APPLICATION_URL: 'http://application',
    ADMIN_URL: 'http://admin',
    ADMIN_INTERNAL_TOKEN: 'synthetic-admin',
    SLACK_APP_TOKEN: 'synthetic-app',
    NATIVE_ADAPTER_PORT: '0',
    NATIVE_BIND_HOST: '127.0.0.1',
  });
  const identity = { installationId: 'UBOT', teamId: 'T1', channelId: 'C1', rootTs };
  const deliver = (changes: Record<string, unknown> = {}, signal?: AbortSignal) =>
    realFetch(`http://127.0.0.1:${adapter!.port}/native-delivery`, {
      method: 'POST',
      ...(signal ? { signal } : {}),
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: '00000000-0000-4000-8000-000000000203',
        taskKey: buildTaskKey(identity),
        channel: 'C1',
        rootTs,
        requesterUserId: 'U1',
        text: split.preview,
        footer: '✅ Done · *fixture*',
        answerFile: split.file,
        authority: { runId: 'run-1', actor: 'U1', owner: 'owner-1' },
        ...changes,
      }),
    });
  const check = (messageTs: string) =>
    realFetch(`http://127.0.0.1:${adapter!.port}/native-authority/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({ ...identity, userId: 'U1', messageTs, authorBotId: null }),
    });
  const states = async (operationIds: string[]) =>
    (await (
      await realFetch(`http://127.0.0.1:${adapter!.port}/native-delivery-state`, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
        body: JSON.stringify({ operationIds }),
      })
    ).json()) as { inFlight: boolean };
  const state = (operationId: string) => states([operationId]);
  return { deliver, postMessage, order, calls, split, check, state, states };
}

describe('answer deliveries under way in the Slack adapter (C-R8-02 side effect)', () => {
  const short = (operationId: string) => ({
    operationId,
    text: 'The short answer.',
    answerFile: undefined,
    feedbackRunId: '00000000-0000-4000-8000-0000000003ff',
  });
  /** Fakes the wall clock and the monotonic one; only the monotonic one
   * (`elapse`) bounds the windows. */
  function clocks() {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
  }
  const elapse = (ms: number) => vi.advanceTimersByTime(ms);
  /** Starts the adapter on fake clocks and lets its first window pass. */
  async function settled(options: Parameters<typeof setup>[0] = {}) {
    clocks();
    const f = await setup(options);
    elapse(DELIVERY_SETTLE_MS);
    return f;
  }

  it("can't vouch for an earlier process's posts: every operation is under way for its first window", async () => {
    clocks();
    const { state } = await setup();
    const operationId = '00000000-0000-4000-8000-000000000300';
    expect(await state(operationId)).toEqual({ inFlight: true });
    // A wall-clock step forward doesn't end the window (F-R3-01).
    vi.setSystemTime(Date.now() + 2 * DELIVERY_SETTLE_MS);
    expect(await state(operationId)).toEqual({ inFlight: true });
    elapse(DELIVERY_SETTLE_MS - 1000);
    expect(await state(operationId)).toEqual({ inFlight: true });
    elapse(1000);
    expect(await state(operationId)).toEqual({ inFlight: false });
  });

  it('reports a delivery the agent stopped waiting for as under way until it ended (F-R1-01)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let lookups = 0;
    const { deliver, postMessage, state, states } = await settled({
      // The first membership lookup (the delivery's authority) holds.
      members: async () => {
        if (lookups++ === 0) await held;
        return { ok: true, members: ['U1'], response_metadata: {} };
      },
    });
    try {
      const operationId = '00000000-0000-4000-8000-000000000301';
      expect(await state(operationId)).toEqual({ inFlight: false });
      // The agent's wait ends (it timed out or stopped) before the post.
      const agent = new AbortController();
      const request = deliver(short(operationId), agent.signal).catch(() => undefined);
      await vi.waitFor(() => expect(lookups).toBe(1));
      agent.abort();
      await request;
      // The delivery still runs here: it may still post the answer.
      expect(await state(operationId)).toEqual({ inFlight: true });
      expect(await state('00000000-0000-4000-8000-000000000302')).toEqual({ inFlight: false });
      // One under way among several operations of the thread (F-R5-01).
      expect(await states(['00000000-0000-4000-8000-000000000302', operationId])).toEqual({
        inFlight: true,
      });
      release();
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
      // Posted with its receipt: nothing more can show.
      await vi.waitFor(async () => expect(await state(operationId)).toEqual({ inFlight: false }));
    } finally {
      release();
    }
  });

  it('holds a post without receipt as under way for the window after it (F-R2-01)', async () => {
    const { deliver, postMessage, state } = await settled({
      // Slack may have received the post; the connection was lost before its reply.
      post: async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'slack_webapi_request_error' });
      },
    });
    const operationId = '00000000-0000-4000-8000-000000000303';
    expect((await deliver(short(operationId))).status).toBe(503);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(await state(operationId)).toEqual({ inFlight: true });
    // A wall-clock step forward doesn't end the hold (F-R3-01).
    vi.setSystemTime(Date.now() + 2 * DELIVERY_SETTLE_MS);
    expect(await state(operationId)).toEqual({ inFlight: true });
    elapse(DELIVERY_SETTLE_MS - 1000);
    expect(await state(operationId)).toEqual({ inFlight: true });
    elapse(1000);
    expect(await state(operationId)).toEqual({ inFlight: false });
  });

  it('holds nothing for a long answer refused before its file was shared (F-R3-02)', async () => {
    const { deliver, postMessage, state, order } = await settled({
      authority: () => Response.json({ error: 'stale_owner' }, { status: 409 }),
    });
    const operationId = '00000000-0000-4000-8000-000000000306';
    expect((await deliver({ operationId })).status).toBe(503);
    expect(order).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
    expect(await state(operationId)).toEqual({ inFlight: false });
  });

  it('holds a long answer whose file share got no receipt (F-R3-02)', async () => {
    const { deliver, state, order } = await settled({
      complete: async () => {
        order.push('complete');
        throw Object.assign(new Error('socket hang up'), { code: 'slack_webapi_request_error' });
      },
    });
    const operationId = '00000000-0000-4000-8000-000000000307';
    // The preview still posts, saying the file is missing; the share may still show.
    expect((await deliver({ operationId })).status).toBe(200);
    expect(order).toEqual(['allocate', 'complete', 'post']);
    expect(await state(operationId)).toEqual({ inFlight: true });
    elapse(DELIVERY_SETTLE_MS);
    expect(await state(operationId)).toEqual({ inFlight: false });
  });

  it('never posts an answer whose delivery authority a fix run ended, even a request read after the report (F-R2-02)', async () => {
    const { deliver, postMessage, state, calls } = await settled({
      // The fix run took the thread: the agent refuses the old run's authority.
      authority: () => Response.json({ error: 'stale_owner' }, { status: 409 }),
    });
    const operationId = '00000000-0000-4000-8000-000000000304';
    expect(await state(operationId)).toEqual({ inFlight: false });
    // The old request reaches the Slack app only now.
    expect((await deliver(short(operationId))).status).toBe(503);
    expect(calls).toContain('/agents/delivery-authority');
    expect(postMessage).not.toHaveBeenCalled();
    // Nothing was posted, so nothing is held.
    expect(await state(operationId)).toEqual({ inFlight: false });
    // An answer without its authority isn't posted either.
    expect(
      (await deliver({ ...short('00000000-0000-4000-8000-000000000305'), authority: undefined }))
        .status,
    ).toBe(503);
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe('long answer delivery in the Slack adapter', () => {
  it('uploads the full answer to the thread first, then posts the notice and preview', async () => {
    const { deliver, postMessage, order, calls, split } = await setup();
    const response = await deliver();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ts: '1792940000.200001',
      answerFile: {
        attached: true,
        fileId: 'F0ANSWER',
        permalink: 'https://slack.com/files/F0ANSWER',
        sha256: split.file.sha256,
        bytes: split.file.bytes,
      },
    });
    expect(order).toEqual(['allocate', 'complete', 'post']);
    expect(fixtures.transfers).toBe(1);
    // Current delivery authority before each external call of the upload and the post.
    expect(calls.filter((p) => p === '/agents/delivery-authority').length).toBeGreaterThan(4);
    const args = (
      postMessage.mock.calls[0] as unknown as [{ blocks: unknown[]; metadata: unknown }]
    )[0];
    const text = `${longAnswerNotice(true)}\n\n${split.preview}`;
    expect(args.blocks[0]).toEqual({ type: 'markdown', text });
    expect((args.blocks[0] as { text: string }).text.length).toBeLessThan(SLACK_MARKDOWN_CHARS);
    expect(args.metadata).toEqual({
      event_type: 'support_agent_delivery',
      event_payload: {
        operation_id: '00000000-0000-4000-8000-000000000203',
        revision: 1,
        answer: true,
        result_files: [{ id: 'F0ANSWER', sha256: split.file.sha256 }],
      },
    });
  });

  it('posts the preview with a failure notice when the upload fails, without a retry', async () => {
    let completions = 0;
    const { deliver, postMessage, order } = await setup({
      complete: async () => {
        completions++;
        throw new Error('socket hang up');
      },
    });
    const response = await deliver();
    expect(response.status).toBe(200);
    expect(((await response.json()) as { answerFile: unknown }).answerFile).toEqual({
      attached: false,
    });
    expect(completions).toBe(1);
    expect(order).toEqual(['allocate', 'post']);
    const args = (
      postMessage.mock.calls[0] as unknown as [{ blocks: unknown[]; metadata: unknown }]
    )[0];
    expect((args.blocks[0] as { text: string }).text).toContain(longAnswerNotice(false));
    expect(args.metadata).not.toHaveProperty('event_payload.result_files');
  });

  it('sends nothing more once current delivery authority is refused', async () => {
    let checks = 0;
    const { deliver, postMessage, order } = await setup({
      authority: () => (++checks > 2 ? new Response('{}', { status: 409 }) : Response.json({})),
    });
    const response = await deliver();
    expect(response.status).toBe(503);
    expect(postMessage).not.toHaveBeenCalled();
    expect(order).not.toContain('post');
  });

  it('refuses an over-limit text without a file and a mismatched file before any Slack write', async () => {
    const { deliver, postMessage, order, split } = await setup();
    expect((await deliver({ text: long, answerFile: undefined })).status).toBe(503);
    expect((await deliver({ answerFile: { ...split.file, sha256: '0'.repeat(64) } })).status).toBe(
      503,
    );
    expect(postMessage).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('refuses a thread whose deleted root remains as a tombstone', async () => {
    const reply = '1792940000.100002';
    const live = await setup({
      thread: [
        { ts: rootTs, user: 'U1' },
        { ts: reply, user: 'U1' },
      ],
    });
    expect((await live.check(reply)).status).toBe(200);
    await adapter?.close();
    const deleted = await setup({
      thread: [
        { ts: rootTs, user: 'USLACKBOT', subtype: 'tombstone', text: 'This message was deleted.' },
        { ts: reply, user: 'U1' },
      ],
    });
    expect((await deleted.check(reply)).ok).toBe(false);
  });
});
