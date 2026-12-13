/**
 * `!fork <prompt>` at the adapter: the agent's fork operations, the root and
 * the link-back in Slack, private notes for every refusal, and which
 * failures delete the root (definite) or withhold the ack (transient).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReceiverDeps } from '../src/receiver.js';
import { handleEnvelope } from '../src/receiver.js';
import { testInstallation } from './helpers/installations.js';
import type { MentionEvent } from '../src/intake.js';
import { FORK_EXCERPT_CHARS, forkExcerpt } from '../src/fork.js';

const receiver = vi.hoisted(() => ({ deps: undefined as ReceiverDeps | undefined }));
const fixtures = vi.hoisted(() => ({ installation: undefined as unknown, newThreads: false }));
vi.mock('../src/receiver.js', async (original) => ({
  ...(await original<typeof import('../src/receiver.js')>()),
  createSocketModeReceiver: (deps: ReceiverDeps) => {
    receiver.deps = deps;
    return { start: async () => {}, stop: async () => {} };
  },
}));
vi.mock('../src/installations.js', async (original) => ({
  ...(await original<typeof import('../src/installations.js')>()),
  InstallationRegistry: class {
    synced = true;
    get() {
      return fixtures.installation;
    }
    answersNewThreads() {
      return fixtures.newThreads;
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const SOURCE_ROOT = '1792940000.000001';
const FORK_TS = '1792940000.123456';
const FORK_ID = 'a'.repeat(32);
const NEW_ROOT = '1792940001.000001';
const LINK_TS = '1792940001.000002';
/** A new fork's stored state, as `record` returns it. */
const recorded = {
  forkId: FORK_ID,
  existing: false,
  rootTs: null,
  runId: null,
  sourceReplyTs: null,
  failed: null,
  cleared: false,
};

/** What a test reads of a posted message. */
type Posted = {
  text: string;
  blocks: Array<{ text: { type: string; text: string; emoji?: boolean } }>;
};

type Op = (body: Record<string, unknown>) => Response | Promise<Response>;

async function setup(ops: Record<string, Op> = {}) {
  let posted = 0;
  const postMessage = vi.fn(async (args: { thread_ts?: string }) => ({
    ok: true,
    ts: args.thread_ts ? LINK_TS : [NEW_ROOT, '1792940002.000001'][posted++],
  }));
  const postEphemeral = vi.fn().mockResolvedValue({ ok: true });
  const del = vi.fn().mockResolvedValue({ ok: true });
  const getPermalink = vi.fn(async ({ message_ts }: { message_ts: string }) => ({
    ok: true,
    permalink: `https://example.slack.com/archives/C1/p${message_ts.replace('.', '')}`,
  }));
  const history = vi.fn().mockResolvedValue({ ok: true, messages: [], has_more: false });
  const replies = vi.fn().mockResolvedValue({ ok: true, messages: [], has_more: false });
  const installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      chat: { postMessage, postEphemeral, update: vi.fn(), delete: del, getPermalink },
      reactions: { add: vi.fn(), remove: vi.fn() },
    },
  );
  Object.assign(installation.slack.webClient.conversations, { history, replies });
  fixtures.installation = installation;
  fixtures.newThreads = false;
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const defaults: Record<string, Op> = {
    record: () => Response.json(recorded),
    root: (body) => Response.json({ rootTs: body.destinationRootTs }),
    admit: () => Response.json({ runId: 'run-1', owner: 'owner-1' }),
    link: (body) => Response.json({ sourceReplyTs: body.sourceReplyTs }),
    fail: (body) =>
      Response.json(
        body.phase === 'cleared'
          ? { cleared: true }
          : { outcome: 'marked', code: body.code, rootTs: NEW_ROOT, cleared: false },
      ),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path === '/agents/fork') return (ops[body.op] ?? defaults[body.op]!)(body);
      // Presentation of the admitted run: a finished one with nothing to show.
      return Response.json({ state: 'gone' });
    }),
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
  const ack = vi.fn();
  const send = (
    text: string,
    changes: Partial<MentionEvent> = { thread_ts: SOURCE_ROOT },
    eventId = 'EvFork',
  ) =>
    handleEnvelope(
      {
        type: 'events_api',
        ack,
        body: {
          type: 'event_callback',
          team_id: 'T1',
          event_id: eventId,
          event: { type: 'app_mention', user: 'U1', channel: 'C1', ts: FORK_TS, text, ...changes },
        },
      },
      receiver.deps!,
    );
  const ops_ = () =>
    calls.filter((c) => c.path === '/agents/fork').map((c) => String(c.body.op) + phase(c.body));
  const phase = (body: Record<string, unknown>) => (body.phase ? `:${body.phase}` : '');
  return {
    send,
    ack,
    calls,
    ops: ops_,
    postMessage,
    postEphemeral,
    del,
    getPermalink,
    history,
    replies,
    installation,
  };
}

const privately = (text: string, thread = true) => ({
  channel: 'C1',
  user: 'U1',
  ...(thread ? { thread_ts: SOURCE_ROOT } : {}),
  text,
});

describe('!fork at the adapter', () => {
  it('posts the root and the link-back once, admits the run there and acks', async () => {
    const t = await setup();
    await t.send('<@UBOT> !fork look at <@U2> &amp; <!channel> &lt;now&gt;');
    expect(t.ops()).toEqual(['record', 'root', 'admit', 'link']);
    const record = t.calls.find((c) => c.body?.op === 'record')!.body;
    // The source identity carries no prompt; `text` is the raw command once.
    expect(record).toMatchObject({
      identity: { rootTs: SOURCE_ROOT, messageTs: FORK_TS, userId: 'U1', text: '' },
      text: '<@UBOT> !fork look at <@U2> &amp; <!channel> &lt;now&gt;',
      hasFiles: false,
    });
    expect(t.postMessage).toHaveBeenCalledTimes(2);
    const [root, link] = t.postMessage.mock.calls.map(([args]) => args as Posted);
    expect(root).not.toHaveProperty('thread_ts');
    expect(root).toMatchObject({
      channel: 'C1',
      unfurl_links: false,
      unfurl_media: false,
      link_names: false,
      metadata: {
        event_type: 'support_agent_fork',
        event_payload: { forkId: FORK_ID, requester: 'U1' },
      },
    });
    expect(root!.blocks[0]!.text.text).toBe(
      `:twisted_rightwards_arrows: <@U1> continued <https://example.slack.com/archives/C1/p1792940000123456|a thread> here:`,
    );
    // The excerpt: decoded, without the broadcast, never formatted.
    expect(root!.blocks[1]!.text).toEqual({
      type: 'plain_text',
      text: 'look at <@U2> &  <now>',
      emoji: false,
    });
    // The fallback keeps a mention in the prompt inactive.
    expect(root!.text).toContain('look at &lt;@U2&gt; &amp;  &lt;now&gt;');
    expect(link).toMatchObject({
      channel: 'C1',
      thread_ts: SOURCE_ROOT,
      text: `Continued in <https://example.slack.com/archives/C1/p${NEW_ROOT.replace('.', '')}>.`,
      metadata: { event_type: 'support_agent_fork_link', event_payload: { forkId: FORK_ID } },
      link_names: false,
    });
    expect(t.calls.find((c) => c.body?.op === 'root')!.body.destinationRootTs).toBe(NEW_ROOT);
    expect(t.calls.find((c) => c.body?.op === 'link')!.body.sourceReplyTs).toBe(LINK_TS);
    expect(t.postEphemeral).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('finishes a redelivery from the stored state without a second root or link-back', async () => {
    const t = await setup({
      record: () =>
        Response.json({
          ...recorded,
          existing: true,
          rootTs: NEW_ROOT,
          runId: 'run-1',
          sourceReplyTs: LINK_TS,
        }),
      admit: () => Response.json({ runId: 'run-1', owner: 'owner-1', duplicate: true }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'admit']);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('finds a root posted before a crash by its metadata and a link-back already posted', async () => {
    const fork = { forkId: FORK_ID, requester: 'U1' };
    const t = await setup({
      record: () => Response.json({ ...recorded, existing: true, authorization: 'allowed' }),
    });
    t.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        // Another bot's message, a reply and another fork's root are no match.
        {
          ts: '1792940000.900001',
          bot_id: 'B9',
          metadata: { event_type: 'support_agent_fork', event_payload: fork },
        },
        {
          ts: '1792940000.900002',
          thread_ts: '1792940000.000009',
          bot_id: 'B1',
          metadata: { event_type: 'support_agent_fork', event_payload: fork },
        },
        {
          ts: '1792940000.900003',
          bot_id: 'B1',
          metadata: {
            event_type: 'support_agent_fork',
            event_payload: { ...fork, forkId: 'b'.repeat(32) },
          },
        },
      ],
      has_more: true,
      response_metadata: { next_cursor: 'page-2' },
    });
    t.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: NEW_ROOT,
          bot_id: 'B1',
          metadata: { event_type: 'support_agent_fork', event_payload: fork },
        },
      ],
      has_more: false,
    });
    t.replies.mockResolvedValueOnce({
      ok: true,
      messages: [
        { ts: SOURCE_ROOT, user: 'U1' },
        {
          ts: LINK_TS,
          bot_id: 'B1',
          metadata: { event_type: 'support_agent_fork_link', event_payload: { forkId: FORK_ID } },
        },
      ],
      has_more: false,
    });
    await t.send('<@UBOT> !fork look');
    expect(t.history).toHaveBeenCalledTimes(2);
    expect(t.history.mock.calls[1]![0]).toMatchObject({
      channel: 'C1',
      oldest: FORK_TS,
      cursor: 'page-2',
    });
    expect(t.calls.find((c) => c.body?.op === 'root')!.body.destinationRootTs).toBe(NEW_ROOT);
    expect(t.calls.find((c) => c.body?.op === 'link')!.body.sourceReplyTs).toBe(LINK_TS);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it.each([
    ['a limited page', { ok: true, messages: [], is_limited: true, has_more: false }],
    ['a page without messages', { ok: true, has_more: false }],
    ['more pages without a cursor', { ok: true, messages: [], has_more: true }],
    [
      'a repeated cursor',
      { ok: true, messages: [], has_more: true, response_metadata: { next_cursor: 'same' } },
    ],
  ])('never posts a root after a cut history read: %s', async (_what, page) => {
    const t = await setup({
      record: () => Response.json({ ...recorded, existing: true, authorization: 'allowed' }),
    });
    t.history.mockResolvedValue(page);
    await t.send('<@UBOT> !fork look');
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.ops()).toEqual(['record']);
    expect(t.ack).not.toHaveBeenCalled();
  });

  it('stops the root search after ten pages', async () => {
    const t = await setup({
      record: () => Response.json({ ...recorded, existing: true, authorization: 'allowed' }),
    });
    let n = 0;
    t.history.mockImplementation(async () => ({
      ok: true,
      messages: [],
      has_more: true,
      response_metadata: { next_cursor: `page-${++n}` },
    }));
    await t.send('<@UBOT> !fork look');
    expect(t.history).toHaveBeenCalledTimes(10);
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['top_level', false, '`!fork` works inside a thread'],
    ['no_task', true, 'I’m not active in this thread'],
    ['files', true, '`!fork` can’t carry files.'],
    ['no_prompt', true, 'Add what the new thread is about: `<@UBOT> !fork <prompt>`.'],
    ['other_channel', true, 'Forking to another channel is not supported yet'],
  ])('answers the %s hint privately and posts nothing', async (hint, thread, text) => {
    const t = await setup({ record: () => Response.json({ hint }) });
    await t.send('<@UBOT> !fork x', thread ? { thread_ts: SOURCE_ROOT } : {});
    expect(t.ops()).toEqual(['record']);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(
      privately(expect.stringContaining(text) as never, thread),
    );
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('sends a file-carrying fork to the agent as one with files', async () => {
    const t = await setup({ record: () => Response.json({ hint: 'files' }) });
    await t.send('<@UBOT> !fork x', {
      thread_ts: SOURCE_ROOT,
      files: [{ id: 'F1', name: 'a.txt' }] as never,
    });
    expect(t.calls.find((c) => c.body?.op === 'record')!.body.hasFiles).toBe(true);
  });

  it.each([
    ['channel_budget_exhausted', 'This channel has used its monthly budget.'],
    ['workspace_budget_exhausted', 'This workspace has used its monthly budget.'],
    ['authorization_revoked', 'You can’t start requests in this channel.'],
  ])('refuses a new fork for %s privately before anything is posted', async (code, text) => {
    const t = await setup({ record: () => Response.json({ error: code }, { status: 409 }) });
    await t.send('<@UBOT> !fork look');
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(
      privately(expect.stringContaining(text) as never),
    );
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('withholds the ack when the agent cannot check the fork', async () => {
    const t = await setup({
      record: () => Response.json({ error: 'unavailable' }, { status: 503 }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.postEphemeral).not.toHaveBeenCalled();
    expect(t.ack).not.toHaveBeenCalled();
  });

  it.each([
    'channel_budget_exhausted',
    'workspace_budget_exhausted',
    'authorization_revoked',
    'origin_revoked',
    'invalid_channel',
    'model_unavailable',
    'new_threads_disabled',
  ])('deletes the root after a definite %s refusal and tells the sender', async (code) => {
    const t = await setup({ admit: () => Response.json({ error: code }, { status: 409 }) });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'root', 'admit', 'fail:mark', 'fail:cleared']);
    expect(t.calls.find((c) => c.body?.phase === 'mark')!.body.code).toBe(code);
    expect(t.del).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', ts: NEW_ROOT });
    expect(t.postMessage).toHaveBeenCalledOnce();
    expect(t.postEphemeral).toHaveBeenCalledOnce();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it.each([
    ['task_busy', 409],
    ['native_capacity', 409],
    ['unknown_code', 409],
    ['invalid_input', 409],
    ['unavailable', 503],
  ])('keeps the root and withholds the ack after a transient %s', async (code, status) => {
    const t = await setup({ admit: () => Response.json({ error: code }, { status }) });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'root', 'admit']);
    expect(t.del).not.toHaveBeenCalled();
    expect(t.postEphemeral).not.toHaveBeenCalled();
    expect(t.ack).not.toHaveBeenCalled();
  });

  it('keeps the root and notes privately when the new thread is already in use', async () => {
    const t = await setup({
      admit: () =>
        Response.json({ settled: 'destination_in_use', rootTs: NEW_ROOT, cleared: false }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.del).not.toHaveBeenCalled();
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(
      privately('The new thread is open; mention me there to continue.'),
    );
    expect(t.ops()).toEqual(['record', 'root', 'admit']);
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('goes on with the run when a definite refusal finds the fork admitted meanwhile', async () => {
    let admits = 0;
    const t = await setup({
      admit: () =>
        ++admits === 1
          ? Response.json({ error: 'model_unavailable' }, { status: 409 })
          : Response.json({ runId: 'run-1', owner: 'owner-1', duplicate: true }),
      fail: () => Response.json({ outcome: 'admitted' }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'root', 'admit', 'fail:mark', 'admit', 'link']);
    expect(t.del).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('finishes the cleanup of a stored definite refusal on a redelivery', async () => {
    const t = await setup({
      record: () =>
        Response.json({
          ...recorded,
          existing: true,
          rootTs: NEW_ROOT,
          failed: 'channel_budget_exhausted',
        }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'fail:cleared']);
    expect(t.del).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', ts: NEW_ROOT });
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.postEphemeral).toHaveBeenCalledOnce();
  });

  it('settles a redelivery after the sender lost access, with the root it finds', async () => {
    const t = await setup({
      record: () => Response.json({ ...recorded, existing: true, authorization: 'origin_revoked' }),
    });
    t.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          ts: NEW_ROOT,
          bot_id: 'B1',
          metadata: {
            event_type: 'support_agent_fork',
            event_payload: { forkId: FORK_ID, requester: 'U1' },
          },
        },
      ],
      has_more: false,
    });
    await t.send('<@UBOT> !fork look');
    expect(t.calls.find((c) => c.body?.phase === 'mark')!.body).toMatchObject({
      code: 'origin_revoked',
      destinationRootTs: NEW_ROOT,
    });
    expect(t.del).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', ts: NEW_ROOT });
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it('withholds the ack on a redelivery whose authorization check is unavailable', async () => {
    const t = await setup({
      record: () => Response.json({ ...recorded, existing: true, authorization: 'unavailable' }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.del).not.toHaveBeenCalled();
    expect(t.ack).not.toHaveBeenCalled();
  });

  it('withholds the ack when the link-back fails, after the run was admitted', async () => {
    const t = await setup({
      link: () => Response.json({ error: 'unavailable' }, { status: 503 }),
    });
    await t.send('<@UBOT> !fork look');
    expect(t.ops()).toEqual(['record', 'root', 'admit', 'link']);
    expect(t.del).not.toHaveBeenCalled();
    expect(t.ack).not.toHaveBeenCalled();
  });

  it('keeps a root that lost a race and goes on with the frozen one', async () => {
    const other = '1792940000.999999';
    const t = await setup({ root: () => Response.json({ rootTs: other }) });
    await t.send('<@UBOT> !fork look');
    expect(t.del).not.toHaveBeenCalled();
    expect(t.postMessage.mock.calls[1]![0]).toMatchObject({
      text: `Continued in <https://example.slack.com/archives/C1/p${other.replace('.', '')}>.`,
    });
  });

  it('never answers its own root as a new thread', async () => {
    const t = await setup();
    fixtures.newThreads = true;
    await t.send(
      ':twisted_rightwards_arrows: <@U1> continued a thread here:',
      {
        type: 'message',
        ts: NEW_ROOT,
        user: 'UBOT',
        bot_id: 'B1',
        thread_ts: undefined,
      } as Partial<MentionEvent>,
      'EvRoot',
    );
    expect(t.calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('says "a thread" without a link when Slack gives no permalink', async () => {
    const t = await setup();
    t.getPermalink.mockRejectedValue(new Error('unavailable'));
    await t.send('<@UBOT> !fork look');
    const [root, link] = t.postMessage.mock.calls.map(([args]) => args as Posted);
    expect(root!.blocks[0]!.text.text).toBe(
      ':twisted_rightwards_arrows: <@U1> continued a thread here:',
    );
    expect(link!.text).toBe('Continued in a new thread.');
  });
});

describe('a fork root as the source of its requester’s run', () => {
  async function check(message: Record<string, unknown>, identity: Record<string, unknown> = {}) {
    const t = await setup();
    t.replies.mockResolvedValue({ ok: true, messages: [message], response_metadata: {} });
    Object.assign(t.installation.slack.webClient.conversations, {
      info: async () => ({
        ok: true,
        channel: { is_ext_shared: false, is_pending_ext_shared: false, is_org_shared: false },
      }),
    });
    const response = await realFetch(`http://127.0.0.1:${adapter!.port}/native-authority/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({
        installationId: 'UBOT',
        teamId: 'T1',
        channelId: 'C1',
        rootTs: NEW_ROOT,
        messageTs: NEW_ROOT,
        userId: 'U1',
        authorBotId: null,
        ...identity,
      }),
    });
    await adapter!.close();
    adapter = undefined;
    vi.unstubAllGlobals();
    return response.status;
  }
  const metadata = (payload: Record<string, unknown> = {}) => ({
    event_type: 'support_agent_fork',
    event_payload: { forkId: FORK_ID, requester: 'U1', ...payload },
  });
  const root = { ts: NEW_ROOT, bot_id: 'B1', user: 'UBOT', metadata: metadata() };

  it('passes for its requester and bot pair only', async () => {
    expect(await check(root)).toBe(200);
    expect(await check(root, { userId: 'U2' })).not.toBe(200);
    // A root whose metadata names a bot sender is not this person's.
    expect(
      await check({
        ...root,
        metadata: metadata({ requester: 'BSENDER', authorBotId: 'BSENDER' }),
      }),
    ).not.toBe(200);
  });

  it.each([
    ['a user message with the metadata', { ...root, bot_id: undefined, user: 'U2' }],
    ['another bot’s message with the metadata', { ...root, bot_id: 'B9', user: 'UOTHER' }],
    ['a tombstoned root', { ...root, subtype: 'tombstone' }],
    [
      'a link-back message',
      {
        ...root,
        metadata: { event_type: 'support_agent_fork_link', event_payload: { forkId: FORK_ID } },
      },
    ],
    ['metadata with a malformed fork', { ...root, metadata: metadata({ forkId: 'short' }) }],
  ])('fails for %s', async (_what, message) => {
    expect(await check(message)).not.toBe(200);
  });
});

describe('the root’s excerpt', () => {
  it('decodes the prompt, drops broadcasts and keeps short prompts whole', () => {
    expect(forkExcerpt(' &lt;b&gt; &amp; <!here> <!channel|channel> <!everyone> x ')).toBe(
      '<b> &    x',
    );
    expect(forkExcerpt('<!here>')).toBe('');
    expect(forkExcerpt('a'.repeat(FORK_EXCERPT_CHARS))).toBe('a'.repeat(FORK_EXCERPT_CHARS));
  });

  it('cuts a long prompt between code points with an ellipsis', () => {
    const cut = forkExcerpt('a'.repeat(FORK_EXCERPT_CHARS - 2) + '😀'.repeat(10));
    expect(cut).toBe(`${'a'.repeat(FORK_EXCERPT_CHARS - 2)}…`);
    expect(cut.length).toBeLessThanOrEqual(FORK_EXCERPT_CHARS);
    expect(forkExcerpt('b'.repeat(FORK_EXCERPT_CHARS + 1))).toHaveLength(FORK_EXCERPT_CHARS);
  });
});
