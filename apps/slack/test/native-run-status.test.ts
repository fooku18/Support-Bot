import { afterEach, describe, expect, it, vi } from 'vitest';
import { testInstallation } from './helpers/installations.js';
import { buildTaskKey } from '../../agent/src/contracts/task-key.js';
import { blocks, createRunStatuses, escapeStatusText, fallbackText } from '../src/run-status.js';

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
/** The run's request: a mention in the thread, by the synthetic test sender's bot user. */
const messageTs = `${second}.200001`;

function slackChat(failPost = false) {
  return {
    postMessage: vi.fn(async (_args: Record<string, unknown>) => {
      if (failPost) throw new Error('ratelimited');
      return { ok: true, ts: statusTs };
    }),
    update: vi.fn(async (_args: Record<string, unknown>) => ({ ok: true })),
    delete: vi.fn(async (_args: Record<string, unknown>) => ({ ok: true })),
  };
}

async function setup(
  chat = slackChat(),
  thread = { requestDeleted: false },
  coldPage?: (cursor?: string) => unknown,
) {
  fixtures.installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      conversations: {
        members: async () => ({ ok: true, members: ['U1'], response_metadata: {} }),
        info: async () => ({
          ok: true,
          channel: {
            is_ext_shared: false,
            is_pending_ext_shared: false,
            is_org_shared: false,
            is_member: true,
          },
        }),
        replies: async (args: { latest?: string; cursor?: string }) =>
          args.latest && coldPage
            ? coldPage(args.cursor)
            : {
                ok: true,
                messages: [
                  { ts: rootTs, user: 'U1' },
                  ...(thread.requestDeleted
                    ? []
                    : [{ ts: messageTs, user: 'U1', bot_id: 'BSENDER' }]),
                ],
                response_metadata: {},
              },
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
  const identity = { installationId: 'UBOT', teamId: 'T1', channelId: 'C1', rootTs };
  const status = (text: string, changes: Record<string, unknown> = {}) =>
    realFetch(`http://127.0.0.1:${adapter!.port}/native-status`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({
        taskKey: buildTaskKey(identity),
        channel: 'C1',
        rootTs,
        messageTs,
        requesterUserId: 'U1',
        authorBotId: 'BSENDER',
        runId: 'run-1',
        text,
        editOnly: false,
        ...changes,
      }),
    });
  const deliver = (runId: unknown) =>
    realFetch(`http://127.0.0.1:${adapter!.port}/native-delivery`, {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: '00000000-0000-4000-8000-000000000204',
        taskKey: buildTaskKey(identity),
        channel: 'C1',
        rootTs,
        requesterUserId: 'U1',
        text: 'No confirmed answer.',
        runId,
      }),
    });
  return { chat, status, thread, deliver };
}

describe('run status in the Slack adapter', () => {
  it("deletes a run's status line when the agent delivers for that run", async () => {
    const { chat, status, deliver } = await setup();
    const runId = '00000000-0000-4000-8000-000000000205';
    expect((await status('Working…', { runId })).status).toBe(200);
    expect((await deliver(runId)).status).toBe(200);
    await vi.waitFor(() => expect(chat.delete).toHaveBeenCalledTimes(1));
    expect(chat.delete.mock.calls[0]![0]).toMatchObject({ channel: 'C1', ts: statusTs });
    expect((await deliver('not-a-run')).status).toBe(503);
  });

  it.each([false, true])(
    'recovers the exact status after restart (another progress step: %s)',
    async (step) => {
      const runId = '00000000-0000-4000-8000-000000000205';
      const first = await setup();
      expect((await first.status('Thinking…', { runId })).status).toBe(200);
      const metadata = first.chat.postMessage.mock.calls[0]![0].metadata;
      expect(metadata).toEqual({
        event_type: 'support_agent_run_status',
        event_payload: { runId },
      });
      await adapter!.close();
      const row = { ts: statusTs, user: 'UBOT', bot_id: 'B1', thread_ts: rootTs, metadata };
      const coldPage = vi.fn((cursor?: string) =>
        cursor
          ? { messages: [row] }
          : {
              messages: [
                { ...row, ts: `${second}.200002`, user: 'U2', bot_id: undefined },
                {
                  ...row,
                  ts: `${second}.200003`,
                  metadata: {
                    event_type: 'support_agent_run_status',
                    event_payload: { runId: 'other' },
                  },
                },
                { ...row, ts: `${second}.200004`, thread_ts: `${second}.000001` },
              ],
              response_metadata: { next_cursor: 'more' },
            },
      );
      const rebooted = await setup(slackChat(), { requestDeleted: false }, coldPage);
      if (step) {
        expect((await rebooted.status('Checking…', { runId, editOnly: true })).status).toBe(200);
        expect(rebooted.chat.postMessage).not.toHaveBeenCalled();
        expect(rebooted.chat.update).toHaveBeenCalledWith(
          expect.objectContaining({ ts: statusTs, metadata }),
        );
      }
      expect((await rebooted.deliver(runId)).status).toBe(200);
      await vi.waitFor(() =>
        expect(rebooted.chat.delete.mock.calls).toEqual([[{ channel: 'C1', ts: statusTs }]]),
      );
      expect(coldPage).toHaveBeenCalledTimes(2);
    },
  );

  it('rechecks the original request before editing a recovered line but can still remove it', async () => {
    const runId = '00000000-0000-4000-8000-000000000205';
    const { chat, status, deliver } = await setup(slackChat(), { requestDeleted: true }, () => ({
      messages: [
        {
          ts: statusTs,
          bot_id: 'B1',
          thread_ts: rootTs,
          metadata: { event_type: 'support_agent_run_status', event_payload: { runId } },
        },
      ],
    }));
    expect((await status('Checking…', { runId, editOnly: true })).status).toBe(503);
    expect((await status('Still checking…', { runId })).status).toBe(503);
    expect(chat.update).not.toHaveBeenCalled();
    expect(chat.postMessage).not.toHaveBeenCalled();
    expect((await deliver(runId)).status).toBe(200);
    await vi.waitFor(() =>
      expect(chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: statusTs }),
    );
  });

  it('delivers the answer and leaves the thread alone when cold lookup fails', async () => {
    const { chat, deliver } = await setup(slackChat(), { requestDeleted: false }, () => {
      throw new Error('ratelimited');
    });
    expect((await deliver('00000000-0000-4000-8000-000000000205')).status).toBe(200);
    await adapter!.close();
    adapter = undefined;
    expect(chat.postMessage).toHaveBeenCalledOnce();
    expect(chat.delete).not.toHaveBeenCalled();
  });

  it('posts one status message in the thread and edits it for later lines', async () => {
    const { chat, status } = await setup();
    expect((await status('Thinking…')).status).toBe(200);
    expect((await status('Checking Datadog…')).status).toBe(200);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.postMessage.mock.calls[0]![0]).toMatchObject({
      channel: 'C1',
      thread_ts: rootTs,
      text: 'Thinking…',
    });
    expect(chat.update).toHaveBeenCalledTimes(1);
    expect(chat.update.mock.calls[0]![0]).toMatchObject({
      channel: 'C1',
      ts: statusTs,
      text: 'Checking Datadog…',
    });
  });

  it('refuses a status for another thread or an overlong line', async () => {
    const { chat, status } = await setup();
    expect((await status('x', { rootTs: `${second}.999999` })).status).toBe(503);
    expect((await status('x'.repeat(121))).status).toBe(503);
    expect((await status('x', { messageTs: undefined })).status).toBe(503);
    expect((await status('x', { authorBotId: 7 })).status).toBe(503);
    expect((await status('x', { editOnly: undefined })).status).toBe(503);
    expect((await status('x', { editOnly: 'yes' })).status).toBe(503);
    // Another author than the request's (here a human instead of the bot sender).
    expect((await status('x', { authorBotId: null })).status).toBe(503);
    expect(chat.postMessage).not.toHaveBeenCalled();
  });

  it("posts no run's first line once its request's message is deleted", async () => {
    // The stub suite's lifecycle scenario deletes a held request: its run
    // started before the delete, and its first line, sent after it, must not
    // appear in the thread (only the root's authority was checked before).
    const { chat, status } = await setup(slackChat(), { requestDeleted: true });
    expect((await status('Thinking…')).status).toBe(503);
    expect(chat.postMessage).not.toHaveBeenCalled();
  });

  it("edits a shown line without rereading the request's message", async () => {
    const { chat, status, thread } = await setup();
    expect((await status('Thinking…')).status).toBe(200);
    thread.requestDeleted = true;
    expect((await status('Checking Datadog…')).status).toBe(200);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.update).toHaveBeenCalledTimes(1);
  });

  it('edits a shown line with an edit-only line and never posts one', async () => {
    const { chat, status } = await setup();
    expect((await status('Working…', { editOnly: true })).status).toBe(200);
    expect(chat.postMessage).not.toHaveBeenCalled();
    expect((await status('Thinking…')).status).toBe(200);
    expect((await status('Checking Datadog…', { editOnly: true })).status).toBe(200);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.update).toHaveBeenCalledTimes(1);
  });

  it('carries on when Slack refuses the status post', async () => {
    const { chat, status } = await setup(slackChat(true));
    expect((await status('Thinking…')).status).toBe(200);
    expect(chat.update).not.toHaveBeenCalled();
  });

  it('refuses an edit once the installation is gone', async () => {
    const { chat, status } = await setup();
    expect((await status('Thinking…')).status).toBe(200);
    fixtures.installation = undefined;
    expect((await status('Checking Datadog…')).status).toBe(503);
    expect(chat.update).not.toHaveBeenCalled();
  });

  it('checks the request again before it posts after a refused first post', async () => {
    // Slack refused the first post, so no line is shown; the request is then
    // deleted. The next line must not post a fresh message for it.
    const { chat, status, thread } = await setup(slackChat(true));
    expect((await status('Thinking…')).status).toBe(200);
    thread.requestDeleted = true;
    expect((await status('Checking Datadog…')).status).toBe(503);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.update).not.toHaveBeenCalled();
  });
});

describe('run statuses', () => {
  it('deletes the shown message on clear and posts afresh for the next segment', async () => {
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    const authorized = async () => slack;
    const statuses = createRunStatuses();
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', authorized);
    await statuses.clear('run-1');
    expect(chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: statusTs });
    await statuses.clear('run-1');
    expect(chat.delete).toHaveBeenCalledTimes(1);
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', authorized);
    expect(chat.postMessage).toHaveBeenCalledTimes(2);
  });

  it('makes the cleanup wait for a first line whose request check is still running', async () => {
    // The request check (Slack's replies) is slow; the run's presentation
    // and cleanup happen meanwhile. The line posted afterwards must not stay.
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const statuses = createRunStatuses();
    const shown = statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => {
      await held;
      return slack;
    });
    const cleared = statuses.clear('run-1');
    release();
    await shown;
    await cleared;
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: statusTs });
  });

  it('posts nothing when the request check refuses, also with the cleanup waiting', async () => {
    const chat = slackChat();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const statuses = createRunStatuses();
    const shown = statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => {
      await held;
      throw new Error('request deleted');
    });
    const cleared = statuses.clear('run-1');
    release();
    await expect(shown).rejects.toThrow('request deleted');
    await cleared;
    expect(chat.postMessage).not.toHaveBeenCalled();
    expect(chat.delete).not.toHaveBeenCalled();
  });

  it('leaves no entry behind for a refused line after the cleanup', async () => {
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    const statuses = createRunStatuses();
    await statuses.clear('run-1');
    await expect(
      statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => {
        throw new Error('request deleted');
      }),
    ).rejects.toThrow('request deleted');
    await new Promise((resolve) => setImmediate(resolve));
    expect(statuses.size()).toBe(0);
    // A line that is shown keeps its entry until the cleanup.
    await statuses.show('run-2', 'C1', rootTs, 'Thinking…', async () => slack);
    await new Promise((resolve) => setImmediate(resolve));
    expect(statuses.size()).toBe(1);
  });

  it('keeps the next step working after a refused one', async () => {
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    const statuses = createRunStatuses();
    await expect(
      statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => slack);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
  });
  it('posts nothing for an edit-only line after the cleanup (send nine after a failed presentation)', async () => {
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    const authorized = vi.fn(async () => slack);
    const statuses = createRunStatuses();
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', authorized);
    await statuses.show('run-1', 'C1', rootTs, 'Working…', authorized, { editOnly: true });
    expect(chat.update).toHaveBeenCalledTimes(1);
    await statuses.clear('run-1');
    await expect(
      statuses.show('run-1', 'C1', rootTs, 'Working…', authorized, { editOnly: true }),
    ).resolves.toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(authorized).toHaveBeenCalledTimes(1);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(statuses.size()).toBe(0);
  });

  it('coalesces lines while Slack is slow', async () => {
    const chat = slackChat();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    chat.update.mockImplementationOnce(async () => {
      await held;
      return { ok: true };
    });
    const slack = { webClient: { chat } } as never;
    const statuses = createRunStatuses();
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => slack);
    await new Promise((resolve) => setImmediate(resolve));
    const first = statuses.show('run-1', 'C1', rootTs, 'a', async () => slack);
    const replaced = ['b', 'c'].map((text) =>
      statuses.show('run-1', 'C1', rootTs, text, async () => slack),
    );
    const latest = statuses.show('run-1', 'C1', rootTs, 'd', async () => slack);
    for (const call of replaced) await expect(call).resolves.toBeUndefined();
    release();
    await first;
    await expect(latest).resolves.toMatchObject({ ts: statusTs });
    expect(chat.update.mock.calls.map(([args]) => args.text)).toEqual(['a', 'd']);
  });

  it('clear waits only for the operation in flight and drops the pending line', async () => {
    const chat = slackChat();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    chat.update.mockImplementationOnce(async () => {
      await held;
      return { ok: true };
    });
    const slack = { webClient: { chat } } as never;
    const statuses = createRunStatuses();
    await statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => slack);
    await new Promise((resolve) => setImmediate(resolve));
    void statuses.show('run-1', 'C1', rootTs, 'a', async () => slack);
    const pending = statuses.show('run-1', 'C1', rootTs, 'b', async () => slack);
    const cleared = statuses.clear('run-1');
    await expect(pending).resolves.toBeUndefined();
    expect(chat.delete).not.toHaveBeenCalled();
    release();
    await cleared;
    expect(chat.update.mock.calls.map(([args]) => args.text)).toEqual(['a']);
    expect(chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: statusTs });
  });

  it('posts a queued line with its own authorization after a refused first post', async () => {
    const chat = slackChat();
    const slack = { webClient: { chat } } as never;
    let refuse!: () => void;
    const held = new Promise<void>((resolve) => (refuse = resolve));
    const statuses = createRunStatuses();
    const first = statuses.show('run-1', 'C1', rootTs, 'a', async () => {
      await held;
      throw new Error('request deleted');
    });
    const replacedAuth = vi.fn(async () => slack);
    const replaced = statuses.show('run-1', 'C1', rootTs, 'b', replacedAuth);
    const latestAuth = vi.fn(async () => slack);
    const latest = statuses.show('run-1', 'C1', rootTs, 'c', latestAuth);
    await expect(replaced).resolves.toBeUndefined();
    refuse();
    await expect(first).rejects.toThrow('request deleted');
    await expect(latest).resolves.toMatchObject({ ts: statusTs });
    expect(replacedAuth).not.toHaveBeenCalled();
    expect(latestAuth).toHaveBeenCalledTimes(1);
    expect(chat.postMessage.mock.calls.map(([args]) => args.text)).toEqual(['c']);
  });

  it('an edit-only line that replaces a queued postable one edits the post or posts nothing', async () => {
    for (const outcome of ['posted', 'refused'] as const) {
      const chat = slackChat();
      const slack = { webClient: { chat } } as never;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const statuses = createRunStatuses();
      const first = statuses.show('run-1', 'C1', rootTs, 'Thinking…', async () => {
        await held;
        if (outcome === 'refused') throw new Error('request deleted');
        return slack;
      });
      void statuses.show('run-1', 'C1', rootTs, 'Working…', async () => slack);
      const editAuth = vi.fn(async () => slack);
      const edit = statuses.show('run-1', 'C1', rootTs, 'Checking Datadog…', editAuth, {
        editOnly: true,
      });
      release();
      await first.catch(() => undefined);
      const shown = await edit;
      expect(editAuth).not.toHaveBeenCalled();
      if (outcome === 'posted') {
        expect(shown).toMatchObject({ ts: statusTs });
        expect(chat.update.mock.calls.map(([args]) => args.text)).toEqual(['Checking Datadog…']);
      } else {
        expect(shown).toBeUndefined();
        expect(chat.postMessage).not.toHaveBeenCalled();
        expect(chat.update).not.toHaveBeenCalled();
      }
    }
  });

  it('renders checklist blocks with escaping, verbatim mrkdwn, safe bounds and model-text-free fallback', () => {
    const worst = '&'.repeat(80);
    const rendered = blocks({
      text: 'Checking *Datadog* <@U1>…',
      checklist: {
        steps: [
          { title: 'Done step', status: 'done' },
          { title: 'Check <!here> <https://evil.example|spoof> *bold*', status: 'in_progress' },
          { title: 'Blocked step', status: 'failed' },
          { title: 'Skipped step', status: 'skipped' },
          { title: worst, status: 'pending' },
          { title: worst, status: 'pending' },
          { title: worst, status: 'pending' },
          { title: worst, status: 'pending' },
        ],
      },
    });
    expect(rendered).toHaveLength(3);
    const header = (rendered[0] as { elements: Array<{ text: string; verbatim: boolean }> })
      .elements[0]!;
    const body = (rendered[1] as { text: { text: string; verbatim: boolean } }).text;
    const footer = (rendered[2] as { elements: Array<{ text: string; verbatim: boolean }> })
      .elements[0]!;
    expect(header).toEqual({ type: 'mrkdwn', text: '*Working* · 1/8 done', verbatim: true });
    expect(body.verbatim).toBe(true);
    expect(body.text.length).toBeLessThan(3000);
    expect(body.text).toContain('✓ Done step');
    expect(body.text).toContain('▸ *Check &lt;!here&gt; &lt;https://evil.example|spoof&gt; bold*');
    expect(body.text).toContain('✕ Blocked step');
    expect(body.text).toContain('– Skipped step');
    expect(footer).toEqual({
      type: 'mrkdwn',
      text: '_Checking Datadog &lt;@U1&gt;…_',
      verbatim: true,
    });
    // Truncation never splits an HTML entity, and 8 worst-case 80-char `&` titles stay strictly below Slack's 3,000-char section limit.
    expect(escapeStatusText('&'.repeat(80), 12)).toBe('&amp;&amp;…');
    const allWorst = blocks({
      text: 'Working…',
      checklist: {
        steps: Array.from({ length: 8 }, (_, index) => ({
          title: worst,
          status: index === 0 ? 'in_progress' : 'pending',
        })),
      },
    });
    const allWorstBody = (allWorst[1] as { text: { text: string; verbatim: boolean } }).text;
    expect(allWorstBody.verbatim).toBe(true);
    expect(allWorstBody.text.length).toBeLessThan(3000);
    expect(allWorstBody.text).not.toMatch(/&(?!amp;|lt;|gt;)/);
    expect(
      fallbackText({
        text: 'Thinking…',
        checklist: {
          steps: [
            { title: '<!here> secret', status: 'done' },
            { title: 'next', status: 'in_progress' },
          ],
        },
      }),
    ).toBe('Working (1/2 steps)…');
  });

  it('validates checklist on /native-status and sets unfurl flags on postMessage only', async () => {
    const chat = slackChat();
    const { status } = await setup(chat);
    const bad = await status('Thinking…', {
      checklist: { steps: [{ title: '***', status: 'in_progress' }] },
    });
    expect(bad.status).toBe(503);
    expect(chat.postMessage).not.toHaveBeenCalled();

    const first = await status('Thinking…');
    expect(first.status).toBe(200);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.postMessage.mock.calls[0]![0]).toMatchObject({
      unfurl_links: false,
      unfurl_media: false,
    });

    const upgraded = await status('Checking Datadog…', {
      checklist: {
        steps: [
          { title: 'Check metrics', status: 'in_progress' },
          { title: 'Check deploy', status: 'pending' },
        ],
      },
    });
    expect(upgraded.status).toBe(200);
    expect(chat.postMessage).toHaveBeenCalledTimes(1);
    expect(chat.update).toHaveBeenCalledTimes(1);
    const updateArgs = chat.update.mock.calls[0]![0];
    expect(updateArgs.text).toBe('Working (0/2 steps)…');
    expect('unfurl_links' in updateArgs).toBe(false);
    expect('unfurl_media' in updateArgs).toBe(false);
  });
});
