import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Installation } from '../src/installations.js';
import type { ReceiverDeps } from '../src/receiver.js';
import { handleEnvelope } from '../src/receiver.js';
import { testInstallation } from './helpers/installations.js';
import {
  CONFIGURE_ACTION,
  CONFIGURE_CALLBACK,
  FEEDBACK_FORM_CALLBACK,
  SEND_FEEDBACK_ACTION,
} from '../src/channel-commands.js';
import {
  CHANGE_CHANNELS_ACTION,
  CREATE_CHANGE_ACTION,
  FEEDBACK_ACTION,
  FEEDBACK_REASON_CALLBACK,
  QUESTION_ACTION,
  REANSWER_ACTION,
  RESUME_STOP_ACTION,
} from '../src/slackclient.js';
import { classifyChannelCommand } from '../../agent/src/contracts/channel-commands.js';
import type { MentionEvent } from '../src/intake.js';
// The agent's rule, to read what the adapter forwards as the agent will.
import { isPlanConfirmation } from '../../agent/src/contracts/plan-confirmation.js';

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

/** A run whose question is open; its buttons carry the ID. */
const QUESTION_RUN = '0a1b2c3d-0000-4000-8000-000000000001';

const realFetch = globalThis.fetch;
let adapter: Awaited<ReturnType<typeof startNativeAdapter>> | undefined;
afterEach(async () => {
  await adapter?.close();
  adapter = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A promise and its resolver. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function setup(env: Record<string, string> = {}) {
  const postMessage = vi.fn().mockResolvedValue({ ok: true });
  const postEphemeral = vi.fn().mockResolvedValue({ ok: true });
  const open = vi.fn().mockResolvedValue({ ok: true });
  const update = vi.fn().mockResolvedValue({ ok: true });
  const installation = testInstallation(
    { teamId: 'T1', installationId: 'UBOT', botUserId: 'UBOT', botId: 'B1', trustedBotSenders: [] },
    {
      chat: { postMessage, postEphemeral, update },
      views: { open },
      reactions: { add: vi.fn(), remove: vi.fn() },
    },
  );
  // The bot is a member of C1 unless a test removes it.
  const botMember = { value: true };
  Object.assign(installation.slack.webClient.conversations, {
    info: vi.fn(async ({ channel }: { channel: string }) => ({
      ok: true,
      channel: { id: channel, is_member: botMember.value },
    })),
  });
  fixtures.installation = installation;
  fixtures.newThreads = false;
  const calls: Array<{ path: string; body: unknown }> = [];
  const responses = new Map<string, () => Response | Promise<Response>>();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const respond = responses.get(path);
      if (respond) return respond();
      return Response.json(
        path.endsWith('/execute')
          ? classifyChannelCommand(JSON.parse(String(init?.body)).text, 'UBOT')?.kind ===
            'configure'
            ? { kind: 'configure', grant: 'grant' }
            : { kind: 'receipt' }
          : path.endsWith('/open')
            ? {
                session: 'session',
                channelName: 'general',
                model: null,
                effort: null,
                prompt: null,
                autoReplies: true,
                newThreads: false,
                keys: ['sonnet'],
                labels: {},
                efforts: ['low'],
                inheritedModel: 'sonnet',
                inheritedEffort: null,
              }
            : path.endsWith('/claim-receipt')
              ? null
              : {
                  runId: 'synthetic-run',
                  owner: 'U1',
                  autoReplies: true,
                  requester: true,
                },
      );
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
    ...env,
  });
  const ack = vi.fn();
  // Slack gives every event its own event_id; a redelivery repeats it.
  let sequence = 0;
  const send = (text: string, changes: Partial<MentionEvent> = {}, eventId = `Ev${++sequence}`) =>
    handleEnvelope(
      {
        type: 'events_api',
        ack,
        body: {
          type: 'event_callback',
          team_id: 'T1',
          event_id: eventId,
          event: {
            type: 'app_mention',
            user: 'U1',
            channel: 'C1',
            ts: '1792940000.123456',
            text,
            ...changes,
          },
        },
      },
      receiver.deps!,
    );
  const interact = (body: unknown, interactionAck = vi.fn()) =>
    handleEnvelope({ type: 'interactive', body, ack: interactionAck }, receiver.deps!);
  return {
    send,
    calls,
    postMessage,
    postEphemeral,
    ack,
    interact,
    open,
    update,
    responses,
    installation,
    botMember,
  };
}

describe('native startup command routing at the Socket Mode call site', () => {
  it('routes !config to the retained admin grant and private button without agent admission', async () => {
    const { send, calls, postEphemeral, ack } = await setup();
    await send('<@UBOT> !config');
    expect(calls.filter((c) => c.path.endsWith('/execute'))).toHaveLength(1);
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    expect(postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'C1',
        user: 'U1',
        blocks: expect.any(Array),
      }),
    );
    expect(ack).toHaveBeenCalledOnce();
  });

  it.each(['<@UBOT>!CONFIG', '<@UBOT> !'])(
    'reserves %j before native agent admission',
    async (text) => {
      const { send, calls } = await setup();
      await send(text);
      expect(calls.filter((c) => c.path.endsWith('/execute'))).toHaveLength(1);
      expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    },
  );

  it('retains command-service failure for Slack redelivery without inference or acknowledgement', async () => {
    const { send, calls, ack, responses } = await setup();
    responses.set('/internal/channel-commands/execute', () =>
      Response.json({ error: 'unavailable' }, { status: 503 }),
    );
    await expect(send('<@UBOT> !config')).rejects.toThrow('unavailable');
    expect(ack).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('keeps an admin policy denial private without admitting a run', async () => {
    const { send, calls, ack, responses, postEphemeral } = await setup();
    responses.set('/internal/channel-commands/execute', () =>
      Response.json({ error: 'Access revoked' }, { status: 403 }),
    );
    await send('<@UBOT> !config');
    expect(ack).toHaveBeenCalledOnce();
    expect(postEphemeral).toHaveBeenCalledWith(expect.objectContaining({ text: 'Access revoked' }));
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('wires Configure open and save before acknowledgement, leaving unrelated interactions acknowledged', async () => {
    const { interact, calls, open, responses } = await setup();
    await interact({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: { is_ephemeral: true, channel_id: 'C1' },
      trigger_id: 'trigger',
      actions: [{ action_id: CONFIGURE_ACTION, value: 'grant' }],
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger_id: 'trigger',
        view: expect.objectContaining({ private_metadata: 'session' }),
      }),
    );
    const ack = vi.fn();
    responses.set('/internal/channel-commands/save', () => {
      expect(ack).not.toHaveBeenCalled();
      return Response.json({ changed: false });
    });
    await interact(
      {
        type: 'view_submission',
        team: { id: 'T1' },
        user: { id: 'U1' },
        view: {
          callback_id: CONFIGURE_CALLBACK,
          private_metadata: 'session',
          state: {
            values: {
              model: { value: { selected_option: { value: 'inherit' } } },
              replies: { value: { selected_options: [{ value: 'on' }] } },
            },
          },
        },
      },
      ack,
    );
    expect(ack).toHaveBeenCalledWith();
    expect(calls.find((c) => c.path.endsWith('/save'))?.body).toMatchObject({
      session: 'session',
      model: null,
      part1: '',
      part2: '',
      autoReplies: true,
    });
    const unrelated = vi.fn();
    await interact(
      { team: { id: 'T1' }, type: 'block_actions', actions: [{ action_id: 'unrelated' }] },
      unrelated,
    );
    expect(unrelated).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('routes !feedback to a private button, form and report without agent admission', async () => {
    const { send, interact, calls, open, postEphemeral, responses } = await setup();
    responses.set('/internal/channel-commands/execute', () =>
      Response.json({ kind: 'feedback', grant: 'feedback-grant' }),
    );
    await send('<@UBOT> !feedback slow answers', { thread_ts: '1792940000.000001' });
    expect(calls.find((c) => c.path.endsWith('/execute'))?.body).toMatchObject({
      text: '<@UBOT> !feedback slow answers',
    });
    expect(postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', user: 'U1', thread_ts: '1792940000.000001' }),
    );
    responses.set('/internal/channel-commands/feedback-open', () =>
      Response.json({ grant: 'feedback-grant', draft: 'slow answers' }),
    );
    await interact({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: { is_ephemeral: true, channel_id: 'C1' },
      trigger_id: 'trigger',
      actions: [{ action_id: SEND_FEEDBACK_ACTION, value: 'feedback-grant' }],
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        view: expect.objectContaining({
          callback_id: FEEDBACK_FORM_CALLBACK,
          private_metadata: 'feedback-grant',
        }),
      }),
    );
    const ack = vi.fn();
    responses.set('/internal/channel-commands/feedback-report', () => {
      expect(ack).not.toHaveBeenCalled();
      return Response.json({ channelId: 'C1', threadTs: '1792940000.000001' });
    });
    await interact(
      {
        type: 'view_submission',
        team: { id: 'T1' },
        user: { id: 'U1' },
        view: {
          callback_id: FEEDBACK_FORM_CALLBACK,
          private_metadata: 'feedback-grant',
          state: { values: { feedback: { value: { value: 'slow answers' } } } },
        },
      },
      ack,
    );
    expect(ack).toHaveBeenCalledWith();
    expect(calls.find((c) => c.path.endsWith('/feedback-report'))?.body).toMatchObject({
      grant: 'feedback-grant',
      text: 'slow answers',
    });
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'Thanks, your feedback was sent.' }),
    );
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('checks current Slack membership before a command and before opening the editor', async () => {
    const { send, interact, installation, calls, open } = await setup();
    installation.slack.webClient.conversations.members = vi
      .fn()
      .mockResolvedValue({ ok: true, members: [] });
    await send('<@UBOT> !config');
    await interact({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: { is_ephemeral: true, channel_id: 'C1' },
      trigger_id: 'trigger',
      actions: [{ action_id: CONFIGURE_ACTION, value: 'grant' }],
    });
    expect(calls.filter((c) => /\/execute$|\/open$|\/agents\//.test(c.path))).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['<@UBOT> ordinary question', '> <@UBOT> !config'])(
    'preserves ordinary mention handling for %j',
    async (text) => {
      const { send, calls } = await setup();
      await send(text);
      expect(calls.filter((c) => c.path.endsWith('/execute'))).toEqual([]);
      expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(1);
    },
  );

  it('preserves normal follow-ups but keeps unmentioned reserved commands out of inference', async () => {
    const { send, calls } = await setup();
    for (const text of ['!config', ' !unknown', '<@UBOT> !config'])
      await send(text, { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    await send('Please explain more', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    expect(calls.filter((c) => c.path.endsWith('/execute'))).toEqual([]);
  });

  it.each([
    ['stop', {}],
    ['accept', { accept: '' }],
    ['<@UBOT> accept !42 abc case', { accept: '!42 abc case' }],
    ['Close it', { close: 'one' }],
    ['close the MRs', { close: 'all' }],
    [
      '<@UBOT> close the MR for group/app *Sent using* <@UAPP>',
      { close: 'one', project: 'group/app' },
    ],
  ])(
    'routes %s from the actual participant before questions or classification',
    async (text, control) => {
      const { send, calls, responses } = await setup();
      responses.set('/agents/thread', () =>
        Response.json({ requester: true, question: 'pending', questionTool: 'propose_plan' }),
      );
      await send(text, {
        type: text.startsWith('<@') ? 'app_mention' : 'message',
        thread_ts: '1792940000.000001',
        user: 'U2',
      });
      const route = 'accept' in control ? '/agents/accept' : '/agents/stop';
      expect(calls.filter((c) => c.path.startsWith('/agents/')).map((c) => c.path)).toEqual([
        route,
      ]);
      expect(calls.find((c) => c.path === route)?.body).toMatchObject({
        userId: 'U2',
        messageTs: '1792940000.123456',
        ...control,
      });
    },
  );

  it.each([
    ['<@UBOT> !mute', 'mute', ':mute: Muted in this thread by <@U2>.'],
    ['<@UBOT> !UNMUTE ', 'unmute', ':loud_sound: Unmuted in this thread by <@U2>.'],
    ['<@UBOT> !restart', 'restart', ':arrows_counterclockwise: Restarted by <@U2>.'],
    // Sent by a Slack app for the person: its attribution is not part of the command.
    ['<@UBOT> !mute\n*Sent using* <@UAPP|Claude>', 'mute', ':mute: Muted in this thread by <@U2>.'],
  ])(
    'sends %j in a thread to the agent and confirms it once in the thread',
    async (text, command, confirmation) => {
      const { send, calls, responses, postMessage, postEphemeral, ack } = await setup();
      const outcome = { mute: 'muted', unmute: 'unmuted', restart: 'restarted' }[command];
      responses.set('/agents/thread-command', () => Response.json({ outcome }));
      for (let n = 0; n < 2; n++)
        await send(text, { thread_ts: '1792940000.000001', user: 'U2' }, 'EvSame');
      expect(calls.filter((c) => c.path.endsWith('/execute'))).toEqual([]);
      expect(calls.filter((c) => c.path.startsWith('/agents/')).map((c) => c.path)).toEqual([
        '/agents/thread-command',
      ]);
      expect(calls.find((c) => c.path === '/agents/thread-command')?.body).toMatchObject({
        command,
        userId: 'U2',
        rootTs: '1792940000.000001',
        messageTs: '1792940000.123456',
        eventId: 'EvSame',
      });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({
        channel: 'C1',
        thread_ts: '1792940000.000001',
        text: expect.stringContaining(confirmation),
      });
      expect(postEphemeral).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['top_level', 'mute', {}, 'Muting works per thread: send `<@UBOT> !mute`'],
    ['top_level', 'restart', {}, 'Restarting works per thread'],
    ['no_task', 'unmute', { thread_ts: '1792940000.000001' }, 'I’m not active in this thread.'],
    ['already_muted', 'mute', { thread_ts: '1792940000.000001' }, 'Already muted.'],
    ['not_muted', 'unmute', { thread_ts: '1792940000.000001' }, 'Not muted.'],
    [
      'busy',
      'restart',
      { thread_ts: '1792940000.000001' },
      'I’m still working or waiting for an answer in this thread.',
    ],
  ])('answers a %s %s privately and changes nothing', async (outcome, command, changes, notice) => {
    const { send, responses, postMessage, postEphemeral } = await setup();
    responses.set('/agents/thread-command', () => Response.json({ outcome }));
    await send(`<@UBOT> !${command}`, changes);
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      user: 'U1',
      ...('thread_ts' in changes ? { thread_ts: changes.thread_ts } : {}),
      text: expect.stringContaining(notice),
    });
  });

  it('posts no confirmation in a channel the bot was removed from (KAU-391)', async () => {
    const { send, responses, postMessage, postEphemeral, botMember, installation } = await setup();
    responses.set('/agents/thread-command', () => Response.json({ outcome: 'muted' }));
    botMember.value = false;
    await send('<@UBOT> !mute', { thread_ts: '1792940000.000001', user: 'U2' });
    expect(installation.slack.webClient.conversations.info).toHaveBeenCalledWith({
      channel: 'C1',
    });
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
    // A failed membership read is no membership either.
    vi.mocked(installation.slack.webClient.conversations.info).mockRejectedValueOnce(
      new Error('timeout'),
    );
    botMember.value = true;
    await send('<@UBOT> !mute', { thread_ts: '1792940000.000001', user: 'U2' });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('posts no digest, budget or busy reply after the bot was removed during intake (KAU-391)', async () => {
    const { send, responses, postMessage, botMember } = await setup();
    // The bot is removed while the agent admits the message.
    const removed = (response: Response) => () => {
      botMember.value = false;
      return response;
    };
    responses.set('/agents/start', removed(Response.json({ reply: 'Comment digests are on.' })));
    await send('<@UBOT> watch !7', { thread_ts: '1792940000.000001' });
    botMember.value = true;
    responses.set(
      '/agents/start',
      removed(Response.json({ error: 'channel_budget_exhausted' }, { status: 409 })),
    );
    await send('<@UBOT> check the build', { thread_ts: '1792940000.000001' });
    botMember.value = true;
    responses.set(
      '/agents/followup',
      removed(Response.json({ error: 'task_busy' }, { status: 409 })),
    );
    await send('Keep the exit code.', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('posts nothing for a restart the agent already recorded', async () => {
    const { send, responses, postMessage, postEphemeral } = await setup();
    responses.set('/agents/thread-command', () => Response.json({ outcome: 'duplicate' }));
    await send('<@UBOT> !restart', { thread_ts: '1792940000.000001' });
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('gives a thread command with more text the command usage', async () => {
    const { send, calls } = await setup();
    await send('<@UBOT> !mute please', { thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path.endsWith('/execute'))).toHaveLength(1);
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('keeps a muted thread silent except for the requester controls', async () => {
    const { send, calls, responses } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    responses.set('/v1/classify', () =>
      Response.json({ answers: { reply: { type: 'choice', choice: 'reply', probabilities: {} } } }),
    );
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: true,
        muted: true,
        requester: true,
        requesterId: 'U1',
        question: 'tool-1',
      }),
    );
    const reply = (text: string) => send(text, { type: 'message', thread_ts: '1792940000.000001' });
    await reply('and for yesterday?');
    await reply('my answer is 42');
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
    expect(
      calls.filter((c) => c.path.startsWith('/agents/') && c.path !== '/agents/thread'),
    ).toEqual([]);
    await reply('cancel');
    expect(calls.filter((c) => c.path === '/agents/cancel')).toHaveLength(1);
  });

  it('stays silent when the agent refuses an automatic reply in a muted thread', async () => {
    const { send, responses, postMessage, postEphemeral } = await setup();
    responses.set('/agents/followup', () =>
      Response.json({ error: 'thread_muted' }, { status: 409 }),
    );
    await send('Keep the exit code.', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('stays silent on a bare accept in an unowned thread', async () => {
    const { send, calls, responses, postMessage, postEphemeral } = await setup();
    responses.set('/agents/accept', () =>
      Response.json({ error: 'thread_owner_required' }, { status: 409 }),
    );
    await send('accept', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path.startsWith('/agents/')).map((c) => c.path)).toEqual([
      '/agents/accept',
    ]);
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('tells the requester how to stop a busy thread once on redelivery', async () => {
    const { send, postMessage, responses } = await setup();
    responses.set('/agents/followup', () => Response.json({ error: 'task_busy' }, { status: 409 }));
    for (let n = 0; n < 2; n++)
      await send(
        'Keep the exit code.',
        { type: 'message', thread_ts: '1792940000.000001' },
        'EvSame',
      );
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: '1792940000.000001',
        text: expect.stringContaining('stop'),
      }),
    );
  });

  it('asks the requester for a mention when an unmentioned reply needs one', async () => {
    const { send, postMessage, postEphemeral, responses } = await setup();
    responses.set('/agents/followup', () =>
      Response.json({ error: 'thread_requires_explicit_mention' }, { status: 409 }),
    );
    await send('do that again', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'Mention me to continue: at this point I act in this thread only on messages that mention me.',
      }),
    );
  });

  it('marks a correction the running task took and starts no presentation for it', async () => {
    const { send, calls, postMessage, responses, installation } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ runId: 'synthetic-run', owner: 'U1', steered: true }),
    );
    await send('<@UBOT> use the staging branch', {
      thread_ts: '1792940000.000001',
      ts: '1792940000.000009',
    });
    expect(installation.slack.webClient.reactions.add).toHaveBeenCalledWith(
      expect.objectContaining({ timestamp: '1792940000.000009', name: 'eyes' }),
    );
    expect(installation.slack.webClient.reactions.add).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.path === '/agents/present')).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("posts a comment digest command's fixed answer once in the thread and presents no run", async () => {
    const { send, calls, postMessage, responses } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ reply: 'Comment digests are on for task merge request !7.' }),
    );
    for (let n = 0; n < 2; n++)
      await send(
        '<@UBOT> watch !7',
        { thread_ts: '1792940000.000001', ts: '1792940000.000009' },
        'EvSame',
      );
    // The phrase reaches the agent as Slack delivered it: the agent decides.
    expect(calls.find((c) => c.path === '/agents/start')?.body).toMatchObject({
      text: '<@UBOT> watch !7',
      rootTs: '1792940000.000001',
    });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      thread_ts: '1792940000.000001',
      text: 'Comment digests are on for task merge request !7.',
    });
    expect(calls.some((c) => c.path === '/agents/present')).toBe(false);
  });

  it('starts an unmentioned follow-up only when the reply decider says it is meant for the bot', async () => {
    const { send, calls, responses, ack } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    let choice = 'silent';
    responses.set('/v1/classify', () =>
      Response.json({ answers: { reply: { type: 'choice', choice, probabilities: {} } } }),
    );
    const reply = (text: string) => send(text, { type: 'message', thread_ts: '1792940000.000001' });
    await reply('thanks!');
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/followup')).toEqual([]);
    expect(ack).toHaveBeenCalledOnce();
    choice = 'reply';
    await reply('and for yesterday?');
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    await reply('cancel');
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(2);
    expect(calls.filter((c) => c.path === '/agents/cancel')).toHaveLength(1);
  });

  it('starts a follow-up of the requester but not of another participant while the reply decider is down', async () => {
    const { send, calls, responses } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    responses.set('/v1/classify', () => new Response('no healthy upstream', { status: 503 }));
    await send('please check the change', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: true,
        requester: false,
        requesterId: 'U9',
      }),
    );
    await send('please check the change', {
      type: 'message',
      user: 'U2',
      thread_ts: '1792940000.000001',
    });
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(2);
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
  });

  it('lets the reply decider judge messages of other thread participants', async () => {
    const { send, calls, responses, installation } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: true,
        requester: false,
        requesterId: 'U9',
      }),
    );
    responses.set('/v1/classify', () =>
      Response.json({ answers: { reply: { type: 'choice', choice: 'reply', probabilities: {} } } }),
    );
    Object.assign(installation.slack.webClient.conversations, {
      replies: async () => ({
        ok: true,
        messages: [
          { ts: '1792940000.000001', user: 'U1', text: '<@UBOT> error rate today?' },
          { ts: '1792940000.000002', bot_id: 'B1', text: 'It is 0.4%.' },
          { ts: '1792940000.200000', user: 'UOTHER', text: 'later message' },
        ],
        response_metadata: {},
      }),
    });
    const reply = (text: string) =>
      send(text, { type: 'message', user: 'U2', thread_ts: '1792940000.000001' });
    await reply('does the bot also know the error rate?');
    expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      userId: 'U2',
      anyParticipant: true,
    });
    const state = (calls.find((c) => c.path === '/v1/classify')?.body as { state: string }).state;
    expect(state).toContain('the assistant: It is 0.4%.');
    expect(state).toContain('another person: @assistant error rate today?');
    expect(state).not.toContain('later message');
    expect(state).toContain('Someone in the thread now wrote');
    expect(calls.find((c) => c.path === '/agents/followup')?.body).toMatchObject({
      userId: 'U2',
      expectedOwner: 'owner',
      anyParticipant: true,
    });
    await send('cancel *Sent using* <@U0FAKEBOT01>', {
      type: 'message',
      user: 'U2',
      thread_ts: '1792940000.000001',
      blocks: [
        {
          type: 'rich_text',
          elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'cancel' }] }],
        },
        { type: 'context', elements: [{ type: 'mrkdwn', text: '*Sent using* <@U0FAKEBOT01>' }] },
      ],
    } as Partial<MentionEvent>);
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/thread').at(-1)?.body).toMatchObject({
      userId: 'U2',
      anyParticipant: true,
      control: 'task.cancel',
    });
    expect(calls.find((c) => c.path === '/agents/cancel')?.body).toMatchObject({
      runId: 'synthetic-run',
      owner: 'owner',
      actor: 'U9',
    });
  });

  it.each([
    ['continue use A', 'task.steer'],
    ['CANCEL', 'task.cancel'],
    ['status', 'task.read'],
    ['retry', 'task.start'],
  ])('routes each mention of %s once across the two Slack envelopes', async (command, control) => {
    const { send, calls, responses } = await setup();
    responses.set('/agents/inspect', () => Response.json({ suspended: { toolCallId: 'tool-1' } }));
    for (const [ts, text] of [
      ['1792940000.000002', `<@UBOT> ${command}`],
      ['1792940000.000003', `<@UBOT|assistant> ${command}\n*Sent using* <@UAPP|Claude>`],
    ] as const) {
      const thread = { ts, thread_ts: '1792940000.000001' };
      await send(text, thread);
      const dispatched = calls.length;
      await send(text, { ...thread, type: 'message' });
      // An eligible message copy would look up the thread before routing.
      expect(calls.slice(dispatched).some((c) => c.path === '/agents/thread')).toBe(false);
    }
    if (control === 'task.start') {
      expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(2);
    } else {
      expect(calls.filter((c) => c.path === '/agents/thread').map((c) => c.body)).toEqual(
        Array(2).fill(expect.objectContaining({ control, userId: 'U1' })),
      );
    }
    if (control === 'task.steer') {
      expect(calls.filter((c) => c.path === '/agents/resume').map((c) => c.body)).toEqual(
        Array(2).fill(expect.objectContaining({ answer: 'use A' })),
      );
    }
  });

  it('sends an attributed cancel of a stopped request with the actual Slack actor', async () => {
    const { send, calls, responses } = await setup();
    responses.set('/agents/thread', () =>
      Response.json({
        requester: false,
        requesterId: 'U2',
        runId: 'status-run',
        stoppedRunId: 'length-run',
        owner: 'owner',
      }),
    );
    responses.set('/agents/cancel-stop', () => Response.json({ recorded: true }));
    await send('<@UBOT|assistant> cancel\n*Sent using* <@UAPP|Claude>', {
      thread_ts: '1792940000.000001',
    });
    expect(calls.find((c) => c.path === '/agents/cancel-stop')?.body).toMatchObject({
      userId: 'U1',
      stoppedRunId: 'length-run',
    });
    expect(calls.some((c) => c.path === '/agents/cancel')).toBe(false);
  });

  it('reads controls decoded and falls back to the blocks when Slack sends no text', async () => {
    const { send, calls, responses } = await setup();
    responses.set('/agents/inspect', () => Response.json({ suspended: { toolCallId: 'tool-1' } }));
    await send('<@UBOT> continue use A &amp; B where x &lt; 5');
    expect(calls.find((c) => c.path === '/agents/resume')?.body).toMatchObject({
      toolCallId: 'tool-1',
      answer: 'use A & B where x < 5',
    });
    await send('', {
      type: 'message',
      thread_ts: '1792940000.000001',
      blocks: [
        {
          type: 'rich_text',
          elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'cancel' }] }],
        },
      ],
    } as Partial<MentionEvent>);
    expect(calls.filter((c) => c.path === '/agents/cancel')).toHaveLength(1);
  });

  it('asks the requester to repost a stopped request with its files', async () => {
    const { send, responses, postEphemeral } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ error: 'retry_requires_original_files' }, { status: 409 }),
    );
    await send('<@UBOT> retry');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'The original request had files that a retry cannot carry over. Mention me in a new thread with the request and its files.',
      }),
    );
  });

  it('explains why a retry with a missing original request was refused', async () => {
    const { send, responses, postEphemeral } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ error: 'retry_source_unavailable' }, { status: 409 }),
    );
    await send('<@UBOT> retry');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('couldn’t recover the original request'),
      }),
    );
  });

  it('says in the thread, for everyone, that a used-up budget refused a mention, reply or continue', async () => {
    const channel =
      'This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.';
    const workspace =
      'This workspace has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.';
    const { send, responses, postMessage, postEphemeral } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ error: 'channel_budget_exhausted' }, { status: 409 }),
    );
    await send('<@UBOT> check the build', { thread_ts: '1792940000.000001' });
    expect(postMessage).toHaveBeenLastCalledWith({
      channel: 'C1',
      thread_ts: '1792940000.000001',
      text: channel,
    });
    // An automatic reply the decider chose to answer.
    responses.set('/agents/followup', () =>
      Response.json({ error: 'workspace_budget_exhausted' }, { status: 409 }),
    );
    await send('Keep the exit code.', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread_ts: '1792940000.000001', text: workspace }),
    );
    // A bare `continue` of a stopped request.
    responses.set('/agents/resume-stop', () =>
      Response.json({ error: 'channel_budget_exhausted' }, { status: 409 }),
    );
    await send('<@UBOT> continue', { thread_ts: '1792940000.000001' });
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: channel }));
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('says so in a new thread a used-up budget refused after the channel chose to answer it', async () => {
    const { send, responses, postMessage, postEphemeral } = await setup();
    fixtures.newThreads = true;
    responses.set('/agents/start', () =>
      Response.json({ error: 'workspace_budget_exhausted' }, { status: 409 }),
    );
    await send('checkout is down', { type: 'message' });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_ts: '1792940000.123456',
        text: expect.stringMatching(/^This workspace has used its monthly budget\./),
      }),
    );
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('says nothing in a failed fork’s new thread: a mention, a digest command and a reply', async () => {
    const { send, responses, calls, postMessage, postEphemeral, ack, installation } = await setup();
    const refused = () => Response.json({ error: 'fork_failed' }, { status: 409 });
    responses.set('/agents/start', refused);
    responses.set('/agents/followup', refused);
    await send('<@UBOT> check the build', { thread_ts: '1792940000.000001' }, 'EvMention');
    await send(
      '<@UBOT> watch !7',
      { thread_ts: '1792940000.000001', ts: '1792940000.000009' },
      'EvDigest',
    );
    await send(
      'Keep the exit code.',
      { type: 'message', thread_ts: '1792940000.000001', ts: '1792940000.000010' },
      'EvReply',
    );
    expect(postMessage).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
    expect(installation.slack.webClient.reactions.add).not.toHaveBeenCalled();
    expect(calls.map((c) => c.path).filter((p) => /^\/agents\/(start|followup)$/.test(p))).toEqual([
      '/agents/start',
      '/agents/start',
      '/agents/followup',
    ]);
    expect(ack).toHaveBeenCalledTimes(3);
  });

  it('names the deploy fence and capacity on intake and keeps other unavailable responses generic', async () => {
    const { send, responses, postEphemeral } = await setup();
    responses.set('/agents/start', () =>
      Response.json({ error: 'native_agent_fenced' }, { status: 503 }),
    );
    await send('<@UBOT> check the build');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'I’m being updated. Try again in a few minutes.',
      }),
    );
    responses.set('/agents/start', () =>
      Response.json({ error: 'native_capacity' }, { status: 409 }),
    );
    await send('<@UBOT> check the build');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: 'I’m handling too many requests right now. Try again in a few minutes.',
      }),
    );
    for (const body of [JSON.stringify({ error: 'native_agent_closing' }), 'bad gateway']) {
      responses.set('/agents/start', () => new Response(body, { status: 503 }));
      await send('<@UBOT> check the build');
      expect(postEphemeral).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: 'I can’t take this request right now.' }),
      );
    }
  });

  it('finishes a newly admitted run in an old thread without searching for a status line', async () => {
    const { send, installation, calls } = await setup();
    const replies = vi.fn().mockResolvedValue({ messages: [] });
    installation.slack.webClient.conversations.replies = replies;
    const second = Math.floor(Date.now() / 1000) - 60;
    await send('<@UBOT> check the build', {
      thread_ts: `${second}.000001`,
      ts: `${second + 60}.200001`,
    });
    await vi.waitFor(() =>
      expect(installation.slack.webClient.reactions.remove).toHaveBeenCalledOnce(),
    );
    expect(calls.some(({ path }) => path === '/agents/present')).toBe(true);
    expect(replies).not.toHaveBeenCalled();
  });

  it('leaves the historical status alone after an unconfirmed presentation', async () => {
    const { send, installation, responses, calls } = await setup();
    responses.set('/agents/present', () => new Response(null, { status: 503 }));
    const replies = vi.fn().mockResolvedValue({ messages: [] });
    installation.slack.webClient.conversations.replies = replies;
    const second = Math.floor(Date.now() / 1000) - 60;
    await send('<@UBOT> status', { thread_ts: `${second}.000001`, ts: `${second}.200001` });
    await adapter!.close();
    adapter = undefined;
    expect(calls.some(({ path }) => path === '/agents/present')).toBe(true);
    expect(replies).not.toHaveBeenCalled();
  });

  it('finds the previous status when presentation ends without a new delivery', async () => {
    const { send, installation } = await setup();
    const second = Math.floor(Date.now() / 1000) - 60;
    const rootTs = `${second}.000001`;
    const ts = `${second}.100001`;
    installation.slack.webClient.conversations.replies = vi.fn().mockResolvedValue({
      messages: [
        {
          ts,
          thread_ts: rootTs,
          bot_id: 'B1',
          metadata: {
            event_type: 'support_agent_run_status',
            event_payload: { runId: 'synthetic-run' },
          },
        },
      ],
    });
    const remove = vi.fn().mockResolvedValue({ ok: true });
    installation.slack.webClient.chat.delete = remove;
    await send('<@UBOT> status', { thread_ts: rootTs, ts: `${second}.200001` });
    await vi.waitFor(() => expect(remove.mock.calls).toEqual([[{ channel: 'C1', ts }]]));
  });

  it('posts no notice for unmentioned chat the service refuses, but does for controls and outages', async () => {
    const { send, calls, responses, postEphemeral } = await setup();
    responses.set('/agents/followup', () =>
      Response.json({ error: 'thread_requires_explicit_control' }, { status: 409 }),
    );
    await send('looks like it is still working on it', {
      type: 'message',
      thread_ts: '1792940000.000001',
    });
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    expect(postEphemeral).not.toHaveBeenCalled();
    responses.set('/agents/cancel', () => Response.json({ error: 'forbidden' }, { status: 403 }));
    await send('cancel', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postEphemeral).toHaveBeenCalledOnce();
    responses.set('/agents/followup', () => new Response('unavailable', { status: 503 }));
    await send('and for yesterday?', { type: 'message', thread_ts: '1792940000.000001' });
    expect(postEphemeral).toHaveBeenCalledTimes(2);
  });

  it('leaves a fenced unmentioned new-thread event available for redelivery', async () => {
    const { send, responses, ack, calls, postEphemeral } = await setup();
    fixtures.newThreads = true;
    responses.set('/agents/start', () =>
      Response.json({ error: 'native_agent_fenced' }, { status: 503 }),
    );
    const retry = () => send('checkout is down', { type: 'message' }, 'EvFenced');
    await retry();
    expect(ack).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();

    responses.delete('/agents/start');
    await retry();
    expect(ack).toHaveBeenCalledOnce();
    expect(calls.filter(({ path }) => path === '/agents/start')).toHaveLength(2);
  });

  it('starts an unmentioned top-level message only in a channel that answers new threads, silently on refusal', async () => {
    const { send, calls, responses, postEphemeral, ack } = await setup();
    await send('checkout is down', { type: 'message' });
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    expect(ack).toHaveBeenCalledOnce();
    fixtures.newThreads = true;
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) =>
      lines.push(args.map(String).join(' ')),
    );
    await send(
      'Alert #1 is open',
      { type: 'message', bot_id: 'BINCIDENT', subtype: 'bot_message' },
      'EvBot',
    );
    expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    expect(lines).toEqual([
      expect.stringContaining(
        'bot message skipped reason=sender_not_trusted channel=C1 message_ts=1792940000.123456 event_id=EvBot',
      ),
    ]);
    lines.length = 0;
    await send(
      'Alert #2 is open',
      { type: 'message', bot_id: 'B1', subtype: 'bot_message' },
      'EvSelf',
    );
    expect(lines).toEqual([]);
    const senders = (fixtures.installation as Installation).identity.trustedBotSenders;
    senders.push({ teamId: 'T1', botId: 'BINCIDENT', channelIds: ['C1'] });
    await send(
      'Alert #3 is open',
      { type: 'message', bot_id: 'BINCIDENT', subtype: 'bot_message' },
      'EvTrustedBot',
    );
    expect(lines).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(1);
    await send(
      'Status: resolved',
      {
        type: 'message',
        thread_ts: '1792940000.000001',
        bot_id: 'BINCIDENT',
        subtype: 'bot_message',
      },
      'EvTrustedReply',
    );
    expect(lines).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/thread').length).toBeGreaterThan(0);
    senders.length = 0;
    await send('cancel', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/start').at(-1)?.body).toMatchObject({
      newThread: true,
      rootTs: '1792940000.123456',
      messageTs: '1792940000.123456',
    });
    expect(calls.filter((c) => c.path === '/agents/cancel')).toEqual([]);
    responses.set('/agents/start', () =>
      Response.json({ error: 'new_threads_disabled' }, { status: 409 }),
    );
    await send('checkout is down', { type: 'message' });
    expect(ack).toHaveBeenCalledTimes(7);
    responses.set('/agents/start', () => new Response('unavailable', { status: 503 }));
    await send('checkout is down', { type: 'message' });
    expect(ack).toHaveBeenCalledTimes(7);
    expect(postEphemeral).not.toHaveBeenCalled();
    await send('<@UBOT> checkout is down', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(4);
    const before = calls.length;
    await send('Status: resolved', {
      type: 'message',
      thread_ts: '1792940000.000001',
      bot_id: 'BINCIDENT',
      subtype: 'bot_message',
    });
    expect(calls.length).toBe(before);
  });

  it('starts a new thread unless the decider, or its retry after a failure, says it needs no answer', async () => {
    const { send, calls, responses, ack } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    fixtures.newThreads = true;
    let decider = () =>
      Response.json({
        answers: { reply: { type: 'choice', choice: 'silent', probabilities: {} } },
      });
    responses.set('/v1/classify', () => decider());
    await send('Thanks all for the quick reaction yesterday', { type: 'message' });
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect((calls.find((c) => c.path === '/v1/classify')?.body as { state: string }).state).toMatch(
      /^A person posted/,
    );
    expect(calls.filter((c) => c.path === '/agents/start')).toEqual([]);
    expect(ack).toHaveBeenCalledOnce();
    decider = () =>
      Response.json({ answers: { reply: { type: 'choice', choice: 'reply', probabilities: {} } } });
    await send('checkout is down', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(1);
    let busy = 1;
    decider = () =>
      busy-- > 0
        ? new Response('busy', { status: 503 })
        : Response.json({
            answers: { reply: { type: 'choice', choice: 'silent', probabilities: {} } },
          });
    await send('System closed alert #1', { type: 'message' });
    expect(ack).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(4));
    decider = () => new Response('busy', { status: 503 });
    await send('checkout is down', { type: 'message' });
    expect(ack).toHaveBeenCalledTimes(4);
    await vi.waitFor(() => expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(2));
    expect(calls.filter((c) => c.path === '/agents/start').map((c) => c.body)).toEqual([
      expect.objectContaining({ newThread: true }),
      expect.objectContaining({ newThread: true }),
    ]);
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(6);
    await send('<@UBOT> thanks, all fixed', { type: 'app_mention' });
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(3);
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(6);
  });

  it('keeps unmentioned follow-ups to the requester without a reply decider', async () => {
    const { send, calls } = await setup();
    await send('and for yesterday?', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      anyParticipant: false,
    });
    expect(calls.find((c) => c.path === '/agents/followup')?.body).not.toHaveProperty(
      'anyParticipant',
    );
  });

  it("answers a suspended question with the requester's plain reply only", async () => {
    const { send, calls, responses, postEphemeral } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    const thread = (requester: boolean, question?: string) =>
      responses.set('/agents/thread', () =>
        Response.json({
          runId: 'synthetic-run',
          owner: 'owner',
          autoReplies: false,
          requester,
          requesterId: 'U1',
          question,
        }),
      );
    thread(true, 'tool-1');
    const reply = (text: string, changes: Partial<MentionEvent> = {}) =>
      send(text, { type: 'message', thread_ts: '1792940000.000001', ...changes });
    const resumes = () => calls.filter((c) => c.path === '/agents/resume');
    await reply('De');
    expect(resumes().map((c) => c.body)).toEqual([
      {
        runId: 'synthetic-run',
        owner: 'owner',
        actor: 'U1',
        toolCallId: 'tool-1',
        answer: 'De',
        via: 'reply',
        unprompted: true,
      },
    ]);
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/followup')).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/inspect')).toEqual([]);
    await reply('<@UBOT> De');
    expect(resumes()).toHaveLength(1);
    thread(false, 'tool-1');
    await reply('PL', { user: 'U2' });
    expect(resumes()).toHaveLength(1);
    thread(true);
    await reply('still there?');
    expect(resumes()).toHaveLength(1);
    expect(postEphemeral).not.toHaveBeenCalled();
    thread(true, 'tool-1');
    responses.set('/agents/resume', () =>
      Response.json({ error: 'execution_policy_changed' }, { status: 409 }),
    );
    await reply('CZ');
    expect(resumes()).toHaveLength(2);
    expect(postEphemeral).toHaveBeenCalledOnce();
    // Muted after the thread check: the agent refuses, and the reply stays silent.
    responses.set('/agents/resume', () =>
      Response.json({ error: 'thread_muted' }, { status: 409 }),
    );
    await reply('HU');
    expect(resumes()).toHaveLength(3);
    expect(postEphemeral).toHaveBeenCalledOnce();
  });

  it.each([
    ['button', 'ask_user'],
    ['reply', 'ask_user'],
    ['reply', 'propose_plan'],
    ['mention', 'propose_plan'],
    ['continue', 'ask_user'],
    ['continue', 'propose_plan'],
  ])(
    'has the agent end an expired question that a %s answers (%s), without a refusal of its own',
    async (via, tool) => {
      const { send, interact, calls, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/thread', () =>
        Response.json({
          runId: QUESTION_RUN,
          owner: 'owner',
          autoReplies: false,
          requester: true,
          requesterId: 'U1',
          question: 'tool-1',
          questionTool: tool,
        }),
      );
      responses.set('/agents/inspect', () =>
        Response.json({ suspended: { toolCallId: 'tool-1', tool } }),
      );
      responses.set('/agents/resume', () =>
        Response.json({ error: 'execution_policy_changed_start_fresh' }, { status: 409 }),
      );
      const thread_ts = '1792940000.000001';
      if (via === 'button')
        await interact({
          team: { id: 'T1' },
          type: 'block_actions',
          user: { id: 'U1' },
          channel: { id: 'C1' },
          container: { message_ts: '1792940000.000009', thread_ts },
          message: { thread_ts },
          actions: [
            {
              action_id: `${QUESTION_ACTION}:0`,
              block_id: 'tool-1',
              value: `${QUESTION_RUN}:DE`,
            },
          ],
        });
      else if (via === 'reply') await send('Confirm plan', { type: 'message', thread_ts });
      else
        await send(`<@UBOT> ${via === 'continue' ? 'continue DE' : 'Confirm plan'}`, { thread_ts });
      await vi.waitFor(() =>
        expect(calls.filter((c) => c.path === '/agents/present')).toHaveLength(1),
      );
      expect(calls.filter((c) => c.path === '/agents/resume')).toHaveLength(1);
      expect(calls.find((c) => c.path === '/agents/present')?.body).toMatchObject({
        runId: QUESTION_RUN,
        owner: 'owner',
        actor: 'U1',
      });
      expect(calls.filter((c) => /^\/agents\/(start|followup)$/.test(c.path))).toEqual([]);
      expect(postMessage).not.toHaveBeenCalled();
      expect(postEphemeral).not.toHaveBeenCalled();
    },
  );

  it('answers once when Slack redelivers a reply while the resume is slow, and again after a failed handling', async () => {
    const { calls, responses, postEphemeral, ack } = await setup();
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'tool-1',
      }),
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    responses.set('/agents/resume', async () => {
      await held;
      return Response.json({ ok: true });
    });
    const reply = (eventId: string) =>
      handleEnvelope(
        {
          type: 'events_api',
          ack,
          retry_num: 0,
          body: {
            type: 'event_callback',
            team_id: 'T1',
            event_id: eventId,
            event: {
              type: 'message',
              user: 'U1',
              channel: 'C1',
              ts: '1792940000.123456',
              thread_ts: '1792940000.000001',
              text: 'De',
            },
          },
        },
        receiver.deps!,
      );
    const resumes = () => calls.filter((c) => c.path === '/agents/resume');
    // Slack redelivers after 3 s without an acknowledgement, with the same event_id.
    const first = reply('EvReply');
    await vi.waitFor(() => expect(resumes()).toHaveLength(1));
    const redelivered = reply('EvReply');
    release();
    await Promise.all([first, redelivered]);
    // A later redelivery of the handled event is acknowledged as well.
    await reply('EvReply');
    expect(resumes()).toHaveLength(1);
    expect(ack).toHaveBeenCalledTimes(3);
    expect(postEphemeral).not.toHaveBeenCalled();

    // A failed handling stays unacknowledged, and the next delivery handles it again.
    ack.mockClear();
    responses.set('/agents/thread', () => new Response('unavailable', { status: 503 }));
    await reply('EvRetry');
    expect(ack).not.toHaveBeenCalled();
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'tool-1',
      }),
    );
    await reply('EvRetry');
    expect(resumes()).toHaveLength(2);
    expect(ack).toHaveBeenCalledOnce();
  });

  it('admits a redelivered mention once while its first delivery is still in flight', async () => {
    const { send, calls, responses } = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    responses.set('/agents/start', async () => {
      await held;
      return Response.json({ runId: 'synthetic-run', owner: 'U1' });
    });
    const mentions = () => calls.filter((c) => c.path === '/agents/start');
    const first = send('<@UBOT> hello', {}, 'EvMention');
    await vi.waitFor(() => expect(mentions()).toHaveLength(1));
    const redelivered = send('<@UBOT> hello', {}, 'EvMention');
    release();
    await Promise.all([first, redelivered]);
    expect(mentions()).toHaveLength(1);
  });

  it("answers a pending plan with the requester's explicit mention, a confirmation or feedback, as typed", async () => {
    const { send, calls, responses } = await setup();
    const thread = (requester: boolean, question?: string) =>
      responses.set('/agents/thread', () =>
        Response.json({
          runId: 'synthetic-run',
          owner: 'owner',
          autoReplies: false,
          requester,
          requesterId: 'U1',
          question,
          ...(question ? { questionTool: 'propose_plan' } : {}),
        }),
      );
    const resumes = () =>
      calls.filter((c) => c.path === '/agents/resume').map((c) => c.body as { answer: string });
    const started = () => calls.filter((c) => /^\/agents\/(start|followup)$/.test(c.path)).length;
    const mention = (text: string) => send(text, { thread_ts: '1792940000.000001' });
    const answered = (answer: string) => ({
      runId: 'synthetic-run',
      owner: 'owner',
      actor: 'U1',
      toolCallId: 'tool-plan',
      answer,
      via: 'reply',
    });
    thread(true, 'tool-plan');
    // A test sender's message: the bot's mention first, its app's attribution on a second line.
    await mention('<@UBOT> Confirm plan\n*Sent using* <@A0SENDER>');
    // Anything else is feedback for the same tool.
    await mention('<@UBOT> Confirm plan, but use yarn');
    await mention('<@UBOT> please use pnpm');
    // As typed: the leading mention and the later line kept; the agent's
    // rule reads the first line only (plan-confirmation.test.ts).
    expect(resumes()).toEqual([
      answered('<@UBOT> Confirm plan\n*Sent using* <@A0SENDER>'),
      answered('<@UBOT> Confirm plan, but use yarn'),
      answered('<@UBOT> please use pnpm'),
    ]);
    expect(resumes().map((r) => isPlanConfirmation(r.answer))).toEqual([true, false, false]);
    expect(started()).toBe(0);
    // No question waits (or not the requester's): a request as before.
    thread(true);
    await mention('<@UBOT> confirm plan');
    thread(false, 'tool-plan');
    await mention('<@UBOT> Confirm plan');
    expect(resumes()).toHaveLength(3);
    expect(started()).toBe(2);
  });

  it.each(['<@UBOT> watch !7', '<@UBOT> stop watching', '<@UBOT> stop watching !7'])(
    'sends %j past a pending plan, which stays pending; without the mark it is feedback',
    async (phrase) => {
      const { send, calls, postMessage, responses } = await setup();
      const thread = (digestCommand: boolean) =>
        responses.set('/agents/thread', () =>
          Response.json({
            runId: 'synthetic-run',
            owner: 'owner',
            autoReplies: false,
            requester: true,
            requesterId: 'U1',
            question: 'tool-plan',
            questionTool: 'propose_plan',
            // The agent marks it only with CODING_MR_DIGESTS=on.
            ...(digestCommand ? { digestCommand } : {}),
          }),
        );
      responses.set('/agents/start', () => Response.json({ reply: 'fixed answer' }));
      const count = (path: string) => calls.filter((c) => c.path === path).length;
      thread(true);
      await send(phrase, { thread_ts: '1792940000.000001' });
      expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
        text: phrase,
        installationId: 'UBOT',
      });
      expect([count('/agents/start'), count('/agents/resume')]).toEqual([1, 0]);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: 'fixed answer', thread_ts: '1792940000.000001' }),
      );
      thread(false);
      await send(phrase, { thread_ts: '1792940000.000001' });
      expect([count('/agents/start'), count('/agents/resume')]).toEqual([1, 1]);
    },
  );

  it('starts a request for `@bot Confirm plan` while an ordinary ask_user question waits (off/answer mode)', async () => {
    // The answer-only service names no question tool: the pending question is
    // `ask_user`'s, which an explicit mention never answered.
    const { send, calls, responses } = await setup();
    const thread = (question?: string) =>
      responses.set('/agents/thread', () =>
        Response.json({
          runId: 'synthetic-run',
          owner: 'owner',
          autoReplies: false,
          requester: true,
          requesterId: 'U1',
          question,
        }),
      );
    const started = () =>
      calls
        .filter((c) => /^\/agents\/(start|followup)$/.test(c.path))
        // Each mention is its own Slack event.
        .map((c) => ({ ...(c.body as object), eventId: undefined }));
    const mention = (text: string) => send(text, { thread_ts: '1792940000.000001' });
    thread('tool-ask');
    await mention('<@UBOT> Confirm plan');
    await mention('<@UBOT> please use pnpm');
    thread();
    await mention('<@UBOT> Confirm plan');
    await mention('<@UBOT> please use pnpm');
    expect(calls.filter((c) => c.path === '/agents/resume')).toEqual([]);
    // The same requests as with no question pending.
    expect(started()).toHaveLength(4);
    expect(started()[0]).toEqual(started()[2]);
    expect(started()[1]).toEqual(started()[3]);
    expect(started()[0]).toMatchObject({ text: '<@UBOT> Confirm plan' });
    expect(started()[1]).toMatchObject({ text: '<@UBOT> please use pnpm' });
  });

  it('submits the clicked stop and signed actor, presents a win and privately explains a refusal', async () => {
    const { interact, calls, responses, postEphemeral } = await setup();
    const stopped = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
    const click = (user: string) =>
      interact({
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: user },
        channel: { id: 'C1' },
        container: {
          type: 'message',
          message_ts: '1792940000.000002',
          thread_ts: '1792940000.000001',
        },
        actions: [
          {
            type: 'button',
            action_id: RESUME_STOP_ACTION,
            value: stopped,
            action_ts: '1792940000.000005',
          },
        ],
      });
    await click('U1');
    expect(calls.filter((c) => c.path === '/agents/resume-stop')).toMatchObject([
      {
        body: {
          stoppedRunId: stopped,
          userId: 'U1',
          rootTs: '1792940000.000001',
          messageTs: '1792940000.000005',
        },
      },
    ]);
    expect(calls.filter((c) => c.path === '/agents/present')).toHaveLength(1);
    responses.set('/agents/resume-stop', () =>
      Response.json({ error: 'stop_requester_required' }, { status: 409 }),
    );
    await click('U2');
    expect(postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'U2',
        text: 'Only the person who asked can try this again.',
      }),
    );
    expect(calls.filter((c) => c.path === '/agents/present')).toHaveLength(1);
    // A button press is answered to the presser alone.
    responses.set('/agents/resume-stop', () =>
      Response.json({ error: 'channel_budget_exhausted' }, { status: 409 }),
    );
    await click('U1');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        user: 'U1',
        text: expect.stringMatching(/^This channel has used its monthly budget\./),
      }),
    );
  });

  describe('a Create MR click', () => {
    const answer = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
    const click = (user = 'U1', value = answer, actionTs = '1792940000.000005') => ({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: user },
      channel: { id: 'C1' },
      container: {
        type: 'message',
        message_ts: '1792940000.000002',
        thread_ts: '1792940000.000001',
      },
      actions: [{ type: 'button', action_id: CREATE_CHANGE_ACTION, value, action_ts: actionTs }],
    });
    const of = (calls: Array<{ path: string; body: unknown }>, path: string) =>
      calls.filter((c) => c.path === path);

    it('submits the answer run and the signed actor, acknowledges and presents the run', async () => {
      const { interact, calls, postEphemeral } = await setup();
      const ack = vi.fn();
      await interact(click(), ack);
      expect(ack).toHaveBeenCalledOnce();
      expect(of(calls, '/agents/create-change')).toMatchObject([
        {
          body: {
            answerRunId: answer,
            userId: 'U1',
            rootTs: '1792940000.000001',
            messageTs: '1792940000.000005',
          },
        },
      ]);
      expect(of(calls, '/agents/present')).toHaveLength(1);
      expect(postEphemeral).not.toHaveBeenCalled();
      // No run, no request.
      await interact(click('U1', 'not-a-run'));
      expect(of(calls, '/agents/create-change')).toHaveLength(1);
    });

    it('sends a double click once and tells a later one that the button was used', async () => {
      const { interact, calls, responses, postEphemeral } = await setup();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      responses.set('/agents/create-change', async () => {
        await held;
        return Response.json({ runId: 'synthetic-run', owner: 'o' });
      });
      const first = interact(click());
      await vi.waitFor(() => expect(of(calls, '/agents/create-change')).toHaveLength(1));
      await interact(click('U1', answer, '1792940000.000006'));
      release();
      await first;
      expect(of(calls, '/agents/create-change')).toHaveLength(1);
      expect(postEphemeral).not.toHaveBeenCalled();
      responses.set('/agents/create-change', () =>
        Response.json({ runId: 'synthetic-run', owner: 'o', duplicate: true }),
      );
      await interact(click('U1', answer, '1792940000.000009'));
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          user: 'U1',
          thread_ts: '1792940000.000001',
          text: expect.stringMatching(/^Create MR was already pressed for this answer\./),
        }),
      );
    });

    it("presents an answer's run to its requester and tells a second person privately", async () => {
      const { interact, calls, responses, postEphemeral, postMessage } = await setup();
      responses.set('/agents/create-change', () =>
        Response.json({ runId: 'synthetic-run', owner: 'o', actor: 'U1', duplicate: true }),
      );
      await interact(click('U2'));
      expect(of(calls, '/agents/create-change')).toMatchObject([{ body: { userId: 'U2' } }]);
      expect(of(calls, '/agents/present')).toMatchObject([
        { body: { runId: 'synthetic-run', owner: 'o', actor: 'U1' } },
      ]);
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          user: 'U2',
          text: expect.stringMatching(/^Create MR was already pressed for this answer\./),
        }),
      );
      expect(postMessage).not.toHaveBeenCalled();
    });

    it.each([
      ['origin_revoked', /^You can’t start requests in this channel\.$/],
      ['authorization_revoked', /^You can’t start requests in this channel\.$/],
      ['change_offer_unavailable', /no longer offers a merge request/],
      ['change_unavailable', /can’t create merge requests in this channel/],
      ['change_already_started', /already has a confirmed plan or a merge request/],
      ['change_stop_outstanding', /Press Try again or reply `cancel` first/],
      ['thread_requires_explicit_control', /still waits for an answer/],
      ['task_busy', /still working in this thread/],
      ['channel_budget_exhausted', /^This channel has used its monthly budget/],
      ['workspace_budget_exhausted', /^This workspace has used its monthly budget/],
      ['something_else', /could not be started/],
    ])('explains %s privately and presents nothing', async (code, notice) => {
      const { interact, calls, responses, postEphemeral, postMessage } = await setup();
      responses.set('/agents/create-change', () => Response.json({ error: code }, { status: 409 }));
      await interact(click('U2'));
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ user: 'U2', text: expect.stringMatching(notice) }),
      );
      expect(of(calls, '/agents/present')).toEqual([]);
      expect(postMessage).not.toHaveBeenCalled();
    });
  });

  it('stores a feedback click through admin and confirms it privately', async () => {
    const { interact, calls, responses, postEphemeral } = await setup();
    const run = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
    const click = (vote: string, value = run, ack = vi.fn()) =>
      interact(
        {
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: 'U2' },
          channel: { id: 'C1' },
          container: {
            type: 'message',
            message_ts: '1792940000.000002',
            thread_ts: '1792940000.000001',
          },
          actions: [{ type: 'button', action_id: `${FEEDBACK_ACTION}:${vote}`, value }],
        },
        ack,
      );
    const ack = vi.fn();
    await click('up', run, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c.path.endsWith('/feedback')).map((c) => c.body)).toEqual([
      {
        teamId: 'T1',
        channelId: 'C1',
        rootTs: '1792940000.000001',
        answerTs: '1792940000.000002',
        runId: run,
        userId: 'U2',
        vote: 'up',
      },
    ]);
    expect(calls.find((c) => c.path.endsWith('/feedback'))?.path).toBe(
      '/internal/channel-commands/feedback',
    );
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      user: 'U2',
      thread_ts: '1792940000.000001',
      text: 'Thanks, your vote was saved: Helpful.',
    });
    await click('sideways');
    await click('down', 'not-a-run');
    expect(calls.filter((c) => c.path.endsWith('/feedback'))).toHaveLength(1);
    responses.set('/internal/channel-commands/feedback', () =>
      Response.json({ error: 'You do not currently belong to this channel.' }, { status: 403 }),
    );
    await click('down');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'Your vote could not be saved.' }),
    );
    expect(calls.some((c) => c.path.startsWith('/agents/'))).toBe(false);
  });

  describe('a Not helpful vote and the offer to answer again', () => {
    const run = '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90';
    const of = (calls: Array<{ path: string; body: unknown }>, path: string) =>
      calls.filter((c) => c.path === path);
    const vote = (v: string, trigger = 'trigger-1') => ({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U2' },
      channel: { id: 'C1' },
      trigger_id: trigger,
      container: {
        type: 'message',
        message_ts: '1792940000.000002',
        thread_ts: '1792940000.000001',
      },
      actions: [{ type: 'button', action_id: `${FEEDBACK_ACTION}:${v}`, value: run }],
    });
    const metadata = JSON.stringify({
      r: run,
      c: 'C1',
      t: '1792940000.000001',
      a: '1792940000.000002',
    });
    const submit = (reason: string | undefined, note: string | null = null, user = 'U2') => ({
      type: 'view_submission',
      team: { id: 'T1' },
      user: { id: user },
      view: {
        callback_id: FEEDBACK_REASON_CALLBACK,
        private_metadata: metadata,
        state: {
          values: {
            reason: { value: reason ? { selected_option: { value: reason } } : {} },
            note: { value: { value: note } },
          },
        },
      },
    });
    const OPTIONS = [
      { option: 'retry', label: 'Try again' },
      { option: 'upgrade', label: 'Upgrade to Claude Opus 5.5' },
    ];
    const ROOT = '1792940000.000001';
    const retry = { r: run, t: ROOT, k: 'incomplete', n: 'Check the logs.' };
    const value = JSON.stringify(retry);
    /** A click in an ephemeral message: Slack sends no `message`, and maybe no timestamps. */
    const press = (
      option: string,
      user = 'UOTHER',
      v: string | undefined = value,
      where: { container?: Record<string, unknown>; message?: Record<string, unknown> } = {
        container: { type: 'message', is_ephemeral: true },
      },
      action = `${REANSWER_ACTION}:${option}`,
    ) => ({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: user },
      channel: { id: 'C1' },
      ...where,
      actions: [{ type: 'button', action_id: action, value: v, action_ts: '1792940000.000010' }],
    });
    const thanks = {
      channel: 'C1',
      user: 'U2',
      thread_ts: ROOT,
      text: 'Thanks, your feedback was saved.',
    };

    it('opens the form before it saves the vote, and thanks privately only without one', async () => {
      const { interact, calls, open, postEphemeral } = await setup();
      let savedBeforeOpen = -1;
      open.mockImplementationOnce(async () => {
        savedBeforeOpen = of(calls, '/internal/channel-commands/feedback').length;
        return { ok: true };
      });
      await interact(vote('down'));
      expect(savedBeforeOpen).toBe(0);
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          trigger_id: 'trigger-1',
          view: expect.objectContaining({
            callback_id: FEEDBACK_REASON_CALLBACK,
            private_metadata: metadata,
          }),
        }),
      );
      expect(of(calls, '/internal/channel-commands/feedback')).toHaveLength(1);
      expect(postEphemeral).not.toHaveBeenCalled();
      await interact(vote('up'));
      expect(open).toHaveBeenCalledOnce();
      open.mockRejectedValueOnce(new Error('expired_trigger_id'));
      await interact(vote('down'));
      expect(postEphemeral).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: 'Thanks, your vote was saved: Not helpful.' }),
      );
    });

    it('says in the form that the details are not posted, and offers No answer needed', async () => {
      const { interact, open } = await setup();
      await interact(vote('down'));
      const [reasons, note] = open.mock.calls[0]![0].view.blocks;
      expect(note.hint.text).toBe('Not posted in the thread. Used if you ask me to try again.');
      expect(reasons.element.options).toContainEqual({
        text: { type: 'plain_text', text: 'No answer needed', emoji: false },
        value: 'unneeded',
      });
    });

    it('saves the reason and offers the retry to the voter alone, without name or note', async () => {
      const { interact, calls, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/reanswer-offer', () => Response.json({ options: OPTIONS }));
      const ack = vi.fn();
      await interact(submit('incomplete', ' Check the <logs>. '), ack);
      expect(ack).toHaveBeenCalledExactlyOnceWith();
      expect(of(calls, '/internal/channel-commands/feedback').map((c) => c.body)).toEqual([
        expect.objectContaining({ runId: run, userId: 'U2', vote: 'down', reason: 'incomplete' }),
      ]);
      expect(of(calls, '/agents/reanswer-offer')).toMatchObject([
        { body: { answerRunId: run, userId: 'U2', rootTs: ROOT } },
      ]);
      const text =
        'Thanks, your feedback was saved. Want me to try again? The new answer appears in the thread.';
      const button = (option: string, label: string) => ({
        type: 'button',
        action_id: `${REANSWER_ACTION}:${option}`,
        text: { type: 'plain_text', text: label },
        value: JSON.stringify({ r: run, t: ROOT, k: 'incomplete', n: 'Check the <logs>.' }),
      });
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith({
        channel: 'C1',
        user: 'U2',
        thread_ts: ROOT,
        text,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text } },
          {
            type: 'actions',
            block_id: REANSWER_ACTION,
            elements: [
              button('retry', 'Try again'),
              button('upgrade', 'Upgrade to Claude Opus 5.5'),
            ],
          },
        ],
      });
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('offers the buttons to a second voter too, and a posted one starts the run', async () => {
      const { interact, calls, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/reanswer-offer', () => Response.json({ options: OPTIONS }));
      await interact(submit('incomplete'));
      await interact(submit('wrong', null, 'UOTHER'));
      expect(postEphemeral.mock.calls.map(([m]) => [m.user, m.blocks?.length])).toEqual([
        ['U2', 2],
        ['UOTHER', 2],
      ]);
      const posted = postEphemeral.mock.calls[1]![0].blocks[1].elements[0];
      await interact(press('retry', 'UOTHER', posted.value));
      expect(of(calls, '/agents/reanswer')).toMatchObject([
        { body: { answerRunId: run, rootTs: ROOT, reason: 'wrong', userId: 'UOTHER' } },
      ]);
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('thanks the voter when the offer can’t be posted', async () => {
      const { interact, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/reanswer-offer', () => Response.json({ options: OPTIONS }));
      postEphemeral.mockRejectedValueOnce(new Error('invalid_blocks'));
      await interact(submit('incomplete'));
      expect(postEphemeral).toHaveBeenCalledTimes(2);
      expect(postEphemeral).toHaveBeenLastCalledWith(thanks);
      expect(postMessage).not.toHaveBeenCalled();
    });

    it.each([
      ['nothing', () => Response.json({ options: [] })],
      ['a refusal', () => Response.json({ error: 'authorization_revoked' }, { status: 409 })],
    ])('thanks privately when the agent answers the offer with %s', async (_what, respond) => {
      const { interact, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/reanswer-offer', respond);
      const ack = vi.fn();
      await interact(submit('other'), ack);
      expect(ack).toHaveBeenCalledExactlyOnceWith();
      expect(postMessage).not.toHaveBeenCalled();
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(thanks);
    });

    it('saves No answer needed and thanks privately without asking for a retry', async () => {
      const { interact, calls, responses, postMessage, postEphemeral } = await setup();
      responses.set('/agents/reanswer-offer', () => Response.json({ options: OPTIONS }));
      await interact(submit('unneeded', 'We were talking to each other.'));
      expect(of(calls, '/internal/channel-commands/feedback')).toMatchObject([
        { body: { runId: run, vote: 'down', reason: 'unneeded' } },
      ]);
      expect(calls.some((c) => c.path.startsWith('/agents/'))).toBe(false);
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(thanks);
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('keeps the form open on a long note and drops invalid or foreign submissions', async () => {
      const { interact, calls } = await setup();
      const ack = vi.fn();
      await interact(submit('other', 'x'.repeat(501)), ack);
      expect(ack).toHaveBeenCalledWith(
        expect.objectContaining({
          response_action: 'errors',
          errors: { note: expect.any(String) },
        }),
      );
      await interact(submit(undefined));
      await interact(submit('angry'));
      await interact(submit('other', null, 'UNOTMEMBER'));
      expect(of(calls, '/internal/channel-commands/feedback')).toEqual([]);
      expect(of(calls, '/agents/reanswer-offer')).toEqual([]);
    });

    it.each<[string, Parameters<typeof press>[3], string]>([
      ['no container', {}, 'container_fields=none message=no'],
      [
        'an empty container',
        { container: { type: 'message', is_ephemeral: true } },
        'container_fields=is_ephemeral,type message=no',
      ],
      [
        'a message timestamp only',
        { container: { message_ts: '1792940000.000009' } },
        'container_fields=message_ts message=no',
      ],
      [
        'a thread timestamp only',
        { container: { thread_ts: ROOT } },
        'container_fields=thread_ts message=no',
      ],
      [
        'both timestamps',
        { container: { thread_ts: ROOT, message_ts: '1792940000.000009' } },
        'container_fields=message_ts,thread_ts message=no',
      ],
      [
        'a message',
        { container: { message_ts: '1792940000.000009' }, message: { thread_ts: ROOT } },
        'container_fields=message_ts message=yes',
      ],
    ])(
      'starts the run on a press with %s, presents it as the requester and logs the fields',
      async (_w, where, fields) => {
        const { interact, calls, responses, update, postMessage, postEphemeral } = await setup();
        responses.set('/agents/reanswer', () =>
          Response.json({ runId: 'synthetic-run', owner: 'o', actor: 'U1' }),
        );
        const ack = vi.fn();
        const lines: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) =>
          lines.push(args.map(String).join(' ')),
        );
        await interact(press('upgrade', 'UOTHER', value, where), ack);
        const pressed = lines.filter((line) => line.includes('reanswer pressed'));
        expect(pressed).toEqual([
          expect.stringMatching(new RegExp(`reanswer pressed answer_run_id=${run} ${fields}$`)),
        ]);
        expect(pressed[0]).not.toMatch(/UOTHER|C1|1792940000/);
        expect(ack).toHaveBeenCalledOnce();
        expect(of(calls, '/agents/reanswer')).toMatchObject([
          {
            body: {
              answerRunId: run,
              option: 'upgrade',
              reason: 'incomplete',
              note: 'Check the logs.',
              channelId: 'C1',
              rootTs: ROOT,
              userId: 'UOTHER',
              messageTs: '1792940000.000010',
            },
          },
        ]);
        expect(of(calls, '/agents/present')).toMatchObject([
          { body: { runId: 'synthetic-run', actor: 'U1' } },
        ]);
        // The new answer is the only public result.
        expect(update).not.toHaveBeenCalled();
        expect(postMessage).not.toHaveBeenCalled();
        expect(postEphemeral).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['no thread', { t: undefined }],
      ['an invalid thread', { t: 'C1' }],
      ['a numeric thread', { t: 1792940000.000001 }],
      ['no run', { r: 'not-a-run' }],
    ])('acknowledges and ignores a press whose value has %s', async (_what, changes) => {
      const { interact, calls, postEphemeral } = await setup();
      const ack = vi.fn();
      const container = { message_ts: '1792940000.000009', thread_ts: ROOT };
      await interact(
        press('retry', 'UOTHER', JSON.stringify({ ...retry, ...changes }), { container }),
        ack,
      );
      expect(ack).toHaveBeenCalledOnce();
      expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
      expect(postEphemeral).not.toHaveBeenCalled();
    });

    it.each([
      ['Create MR', CREATE_CHANGE_ACTION],
      ['Try again after a stop', RESUME_STOP_ACTION],
    ])('still ignores a %s click without a message or thread timestamp', async (_what, action) => {
      const { interact, calls } = await setup();
      for (const container of [undefined, { message_ts: '1792940000.000009' }, { thread_ts: ROOT }])
        await interact(press('', 'U1', run, { container }, action));
      expect(calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
    });

    it('tells a later presser privately that the answer was already answered again', async () => {
      const { interact, responses, postEphemeral } = await setup();
      responses.set('/agents/reanswer', () =>
        Response.json({ runId: 'synthetic-run', owner: 'o', actor: 'U1', duplicate: true }),
      );
      await interact(press('retry'));
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          user: 'UOTHER',
          thread_ts: ROOT,
          text: expect.stringMatching(/already answered again/),
        }),
      );
    });

    it.each([
      ['reanswer_superseded', /thread moved on/],
      ['reanswer_unavailable', /can’t be answered again/],
      ['retry_source_unavailable', /edited or deleted/],
      ['authorization_revoked', /can’t start requests/],
      ['task_busy', /still working/],
      ['channel_budget_exhausted', /^This channel has used its monthly budget/],
      ['something_else', /could not be started again/],
    ])('explains %s privately', async (code, notice) => {
      const { interact, calls, responses, postEphemeral } = await setup();
      responses.set('/agents/reanswer', () => Response.json({ error: code }, { status: 409 }));
      await interact(press('retry'));
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ user: 'UOTHER', text: expect.stringMatching(notice) }),
      );
      expect(of(calls, '/agents/present')).toEqual([]);
    });
  });

  it("answers a suspended question with the requester's button click only", async () => {
    const { interact, calls, responses, update, postEphemeral } = await setup();
    const thread = (requester: boolean, question?: string) =>
      responses.set('/agents/thread', () =>
        Response.json({
          runId: QUESTION_RUN,
          owner: 'owner',
          autoReplies: false,
          requester,
          requesterId: 'U1',
          question,
        }),
      );
    const click = (blockId = 'tool-1', ack = vi.fn()) =>
      interact(
        {
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: 'U1' },
          channel: { id: 'C1' },
          container: {
            type: 'message',
            channel_id: 'C1',
            message_ts: '1792940000.000002',
            thread_ts: '1792940000.000001',
          },
          message: {
            ts: '1792940000.000002',
            thread_ts: '1792940000.000001',
            text: 'Which market?',
            blocks: [
              { type: 'markdown', text: 'Which market?' },
              { type: 'actions', block_id: blockId, elements: [] },
            ],
          },
          actions: [
            {
              type: 'button',
              action_id: `${QUESTION_ACTION}:1`,
              block_id: blockId,
              value: `${QUESTION_RUN}:PL`,
            },
          ],
        },
        ack,
      );
    const resumes = () => calls.filter((c) => c.path === '/agents/resume');
    thread(true, 'tool-1');
    let marksAtResume: number | undefined;
    responses.set('/agents/resume', () => {
      marksAtResume = update.mock.calls.length;
      return Response.json({ ok: true });
    });
    const ack = vi.fn();
    await click('tool-1', ack);
    expect(marksAtResume).toBe(0);
    expect(ack).toHaveBeenCalledOnce();
    expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      teamId: 'T1',
      channelId: 'C1',
      rootTs: '1792940000.000001',
      userId: 'U1',
    });
    expect(resumes().map((c) => c.body)).toEqual([
      {
        runId: QUESTION_RUN,
        owner: 'owner',
        actor: 'U1',
        toolCallId: 'tool-1',
        answer: 'PL',
        via: 'button',
      },
    ]);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      channel: 'C1',
      ts: '1792940000.000002',
      text: 'Which market?',
      blocks: [
        { type: 'markdown', text: 'Which market?' },
        { type: 'context', elements: [{ type: 'plain_text', text: '✓ PL' }] },
      ],
    });
    expect(postEphemeral).not.toHaveBeenCalled();
    // Answered: the agent refuses the card, and every further press is told so.
    responses.set('/agents/thread', () =>
      Response.json({ error: 'question_closed' }, { status: 409 }),
    );
    await click();
    expect(calls.findLast((c) => c.path === '/agents/thread')?.body).toMatchObject({
      pressed: { runId: QUESTION_RUN, toolCallId: 'tool-1' },
    });
    thread(true, 'tool-1');
    await click('tool-0');
    thread(true);
    await click();
    expect(postEphemeral).toHaveBeenCalledTimes(3);
    for (const [notice] of postEphemeral.mock.calls)
      expect(notice).toMatchObject({ user: 'U1', text: expect.stringMatching(/no longer work/) });
    thread(false, 'tool-1');
    await click();
    expect(resumes()).toHaveLength(1);
    responses.set('/agents/thread', () =>
      Response.json({ error: 'thread_owner_required' }, { status: 409 }),
    );
    await click('tool-2');
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({
        user: 'U1',
        text: 'Only the person who asked can answer this question.',
      }),
    );
    thread(true, 'tool-2');
    responses.set('/agents/resume', () =>
      Response.json({ error: 'execution_policy_changed' }, { status: 409 }),
    );
    await click('tool-2');
    await click('tool-2');
    expect(resumes()).toHaveLength(3);
    expect(postEphemeral).toHaveBeenCalledTimes(6);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['cross-post', 'Post', 'Post this summary to #incidents?'],
    ['review', 'Start review', 'Start the review?'],
  ])(
    "resumes a %s card only on the requester's own %s click, never another person's",
    async (_card, label, text) => {
      const { interact, calls, responses, update, postEphemeral } = await setup();
      // The agent's thread lookup refuses anyone but the requester.
      const clicker = () =>
        (calls.findLast((c) => c.path === '/agents/thread')?.body as { userId?: string }).userId;
      responses.set('/agents/thread', () =>
        clicker() === 'U1'
          ? Response.json({
              runId: QUESTION_RUN,
              owner: 'owner',
              autoReplies: false,
              requester: true,
              requesterId: 'U1',
              question: 'call-1',
            })
          : Response.json({ error: 'thread_owner_required' }, { status: 409 }),
      );
      responses.set('/agents/resume', () => Response.json({ ok: true }));
      const click = (user: string) =>
        interact({
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: user },
          channel: { id: 'C1' },
          container: { message_ts: '1792940000.000002', thread_ts: '1792940000.000001' },
          message: {
            thread_ts: '1792940000.000001',
            text,
            blocks: [{ type: 'actions', block_id: 'call-1', elements: [] }],
          },
          actions: [
            {
              action_id: `${QUESTION_ACTION}:0`,
              block_id: 'call-1',
              value: `${QUESTION_RUN}:${label}`,
            },
          ],
        });
      await click('U2');
      expect(calls.filter((c) => c.path === '/agents/resume')).toEqual([]);
      expect(update).not.toHaveBeenCalled();
      expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          user: 'U2',
          text: 'Only the person who asked can answer this question.',
        }),
      );
      await click('U1');
      expect(calls.filter((c) => c.path === '/agents/resume').map((c) => c.body)).toEqual([
        expect.objectContaining({
          actor: 'U1',
          toolCallId: 'call-1',
          answer: label,
          via: 'button',
        }),
      ]);
    },
  );

  it('keeps the buttons until an answer is accepted, and takes one click at a time', async () => {
    const { interact, calls, responses, update, postEphemeral } = await setup();
    responses.set('/agents/thread', () =>
      Response.json({
        runId: QUESTION_RUN,
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'call-1',
      }),
    );
    const click = () =>
      interact({
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: 'U1' },
        channel: { id: 'C1' },
        container: { message_ts: '1792940000.000002', thread_ts: '1792940000.000001' },
        message: {
          thread_ts: '1792940000.000001',
          text: 'Run this call?',
          blocks: [{ type: 'actions', block_id: 'call-1', elements: [] }],
        },
        actions: [
          {
            action_id: `${QUESTION_ACTION}:0`,
            block_id: 'call-1',
            value: `${QUESTION_RUN}:Run`,
          },
        ],
      });
    const resumes = () => calls.filter((c) => c.path === '/agents/resume').length;
    responses.set('/agents/resume', () =>
      Response.json({ error: 'native_capacity' }, { status: 503 }),
    );
    await click();
    expect(resumes()).toBe(1);
    expect(postEphemeral).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();

    // The next click works. Another one while its answer is open does nothing.
    let accept!: () => void;
    const held = new Promise<void>((resolve) => (accept = resolve));
    responses.set('/agents/resume', async () => {
      await held;
      return Response.json({ ok: true });
    });
    const first = click();
    await vi.waitFor(() => expect(resumes()).toBe(2));
    await click();
    expect(resumes()).toBe(2);
    expect(update).not.toHaveBeenCalled();
    accept();
    await first;
    expect(resumes()).toBe(2);
    expect(postEphemeral).toHaveBeenCalledOnce();
    // Handled: a later press is no double press and gets the notice.
    responses.set('/agents/thread', () =>
      Response.json({ error: 'question_closed' }, { status: 409 }),
    );
    await click();
    expect(resumes()).toBe(2);
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: expect.stringMatching(/no longer work/) }),
    );
    expect(update).toHaveBeenCalledOnce();
    expect(JSON.stringify(update.mock.calls[0])).toContain('✓ Run');
  });

  it('answers no question of another run, even with the same tool-call ID', async () => {
    const { interact, calls, responses, update, postEphemeral } = await setup();
    responses.set('/agents/thread', () =>
      Response.json({
        runId: QUESTION_RUN,
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'call-1',
      }),
    );
    responses.set('/agents/resume', () => Response.json({ ok: true }));
    const click = (value: string) =>
      interact({
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: 'U1' },
        channel: { id: 'C1' },
        container: { message_ts: '1792940000.000002', thread_ts: '1792940000.000001' },
        message: {
          thread_ts: '1792940000.000001',
          text: 'Run this call?',
          blocks: [{ type: 'actions', block_id: 'call-1', elements: [] }],
        },
        actions: [{ action_id: `${QUESTION_ACTION}:0`, block_id: 'call-1', value }],
      });
    // The card of an earlier run, one from before the buttons carried their run, and a cut one.
    const earlier = QUESTION_RUN.replace(/1$/, '2');
    for (const value of [`${earlier}:Run`, 'Run', `${QUESTION_RUN}:`]) await click(value);
    expect(calls.filter((c) => c.path === '/agents/resume')).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(postEphemeral).toHaveBeenCalledTimes(3);
    expect(postEphemeral).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: 'U1', text: expect.stringMatching(/no longer work/) }),
    );
    // The open question is still answered by its own card.
    await click(`${QUESTION_RUN}:Run`);
    expect(calls.filter((c) => c.path === '/agents/resume').map((c) => c.body)).toEqual([
      expect.objectContaining({ runId: QUESTION_RUN, toolCallId: 'call-1', answer: 'Run' }),
    ]);
  });

  it.each([
    ['replies are disabled', { autoReplies: false }],
    ['a posted question awaits an answer', { autoReplies: true, question: 'tool-1' }],
  ])('never sends the message to the reply decider when %s', async (_name, thread) => {
    const { send, calls, responses } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    responses.set('/agents/thread', () =>
      Response.json({ runId: 'synthetic-run', owner: 'U1', requester: false, ...thread }),
    );
    await send('and for yesterday?', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
  });

  it('sends a plain retry after a failed run to the reply decider like any follow-up', async () => {
    const { send, calls, responses } = await setup({
      THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
      THREAD_REPLY_DECIDER_MODEL: 'decider-model',
    });
    responses.set('/agents/thread', () =>
      Response.json({ runId: 'failed-run', owner: 'U1', requester: true, autoReplies: true }),
    );
    responses.set('/v1/classify', () =>
      Response.json({ answers: { reply: { type: 'choice', choice: 'reply', probabilities: {} } } }),
    );
    await send('try again', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect(calls.find((c) => c.path === '/agents/followup')?.body).toMatchObject({
      expectedOwner: 'U1',
      text: 'try again',
    });
  });

  it('silently acknowledges automatic replies disabled by current service config while mentions and controls keep their routes', async () => {
    const { send, calls, responses, postEphemeral, ack } = await setup();
    responses.set('/agents/followup', () =>
      Response.json({ error: 'automatic_replies_disabled' }, { status: 409 }),
    );
    await send('Ordinary follow-up', { type: 'message', thread_ts: '1792940000.000001' });
    expect(ack).toHaveBeenCalledOnce();
    expect(postEphemeral).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.path === '/agents/present')).toEqual([]);
    await send('<@UBOT> Explicit request');
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(1);
    await send('cancel', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/agents/cancel')).toHaveLength(1);
    await send('status', { type: 'message', thread_ts: '1792940000.000001' });
    expect(calls.filter((c) => c.path === '/agents/thread').length).toBeGreaterThanOrEqual(3);
    await send('<@UBOT> !config');
    expect(calls.filter((c) => c.path.endsWith('/execute'))).toHaveLength(1);
  });

  it('starts and drains the retained durable receipt worker with adapter lifecycle', async () => {
    const { ChannelCommandHandler } = await import('../src/channel-commands.js');
    const stop = vi.spyOn(ChannelCommandHandler.prototype, 'stop');
    try {
      const { calls } = await setup();
      expect(calls.some((c) => c.path.endsWith('/claim-receipt'))).toBe(true);
      await adapter!.close();
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      stop.mockRestore();
    }
  });
});

// Ported from the retained thread-root-deletion-coding live scenario: the live
// driver may not delete Slack messages, so the deleted-root branch is proven here.
/** Shared with the agent's matcher test (plan-confirmation.test.ts). */
const planCases = (
  JSON.parse(
    readFileSync(
      new URL('../../../tests/fixtures/plan-confirmation-cases.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: Array<{ text: string; confirms: boolean; why: string }> }
).cases;

describe('the bot joining a channel', () => {
  const join = (
    t: Awaited<ReturnType<typeof setup>>,
    changes: Record<string, unknown> = {},
    eventId?: string,
  ) =>
    t.send(
      '',
      {
        type: 'member_joined_channel',
        user: 'UBOT',
        inviter: 'U1',
        ...changes,
      } as Partial<MentionEvent>,
      eventId,
    );
  const joins = (t: Awaited<ReturnType<typeof setup>>) =>
    t.calls.filter((c) => c.path === '/internal/channel-commands/joined');

  it('turns the channel on and welcomes it once, also when Slack redelivers the event', async () => {
    const t = await setup();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'enabled', settingsUrl: 'https://admin.example.com/c' }),
    );
    await Promise.all([join(t, {}, 'EvJoin'), join(t, {}, 'EvJoin')]);
    expect(joins(t).map((c) => c.body)).toEqual([{ teamId: 'T1', channelId: 'C1', inviter: 'U1' }]);
    expect(t.postMessage).toHaveBeenCalledOnce();
    const welcome = t.postMessage.mock.calls[0]![0] as { channel: string; text: string };
    expect(welcome.channel).toBe('C1');
    expect(welcome.text).toContain('Thanks for adding me, <@U1>.');
    expect(welcome.text).toContain('<https://admin.example.com/c|channel settings>');
    expect(welcome.text).toContain('<@UBOT> `!help`');
    expect(t.ack).toHaveBeenCalledTimes(2);
    expect(t.calls.filter((c) => c.path.startsWith('/agents/'))).toEqual([]);
  });

  it('tells a shared channel it stays off, and says nothing when admin ignores the join', async () => {
    const t = await setup();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'shared' }),
    );
    await join(t, { inviter: undefined });
    expect(joins(t).map((c) => c.body)).toEqual([{ teamId: 'T1', channelId: 'C1' }]);
    const note = t.postMessage.mock.calls[0]![0] as { text: string };
    expect(note.text).toContain('shared beyond this workspace');
    expect(note.text).not.toContain('http');
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'ignored' }),
    );
    await join(t);
    expect(t.postMessage).toHaveBeenCalledOnce();
    expect(t.ack).toHaveBeenCalledTimes(2);
  });

  it('ignores other members joining and keeps a failed join for redelivery', async () => {
    const t = await setup();
    await join(t, { user: 'U2' });
    expect(joins(t)).toEqual([]);
    expect(t.ack).toHaveBeenCalledOnce();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ error: 'unavailable' }, { status: 503 }),
    );
    await join(t, {}, 'EvRetry');
    expect(t.ack).toHaveBeenCalledOnce();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'enabled' }),
    );
    await join(t, {}, 'EvRetry');
    expect(t.ack).toHaveBeenCalledTimes(2);
    expect(t.postMessage).toHaveBeenCalledOnce();
    const { text } = t.postMessage.mock.calls[0]![0] as { text: string };
    expect(text).toContain(
      '• A new channel starts with the tools your admins give to new channels. `!help` shows what else is available. Add or remove tools in the channel settings.',
    );
    expect(text).not.toContain('every tool');
  });

  it('acknowledges a join the settings service refuses, without a welcome', async () => {
    const t = await setup();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ error: 'invalid channel join' }, { status: 400 }),
    );
    await join(t);
    expect(t.ack).toHaveBeenCalledOnce();
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it('posts no welcome for a join redelivered after the bot was removed (KAU-391)', async () => {
    const t = await setup();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'enabled' }),
    );
    t.botMember.value = false;
    await join(t);
    expect(joins(t)).toHaveLength(1);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('acknowledges the join even when the welcome cannot be posted', async () => {
    const t = await setup();
    t.responses.set('/internal/channel-commands/joined', () =>
      Response.json({ outcome: 'enabled' }),
    );
    t.postMessage.mockRejectedValueOnce(new Error('channel_not_found'));
    await join(t);
    expect(t.ack).toHaveBeenCalledOnce();
  });
});

/**
 * Slack delivers the mention that adds the bot and the join it causes in no
 * fixed order. The agent refuses a mention until the join turned the channel on.
 */
describe('a mention that adds the bot to a channel', () => {
  const REFUSED = 'I can’t take this request right now.';
  type Test = Awaited<ReturnType<typeof setup>>;
  const starts = (t: Test) => t.calls.filter((c) => c.path === '/agents/start');
  const join = (t: Test, eventId?: string) =>
    t.send(
      '',
      { type: 'member_joined_channel', user: 'UBOT', inviter: 'U1' } as Partial<MentionEvent>,
      eventId,
    );
  /** The channel is off until a join turns it on; `outcome` is what the join gets. */
  async function off(outcome: () => Response | Promise<Response>) {
    const t = await setup();
    const channel = { on: false };
    t.responses.set('/internal/channel-commands/joined', async () => {
      const response = await outcome();
      channel.on = ((await response.clone().json()) as { outcome?: string }).outcome === 'enabled';
      return response;
    });
    t.responses.set('/agents/start', () =>
      channel.on
        ? Response.json({ runId: 'synthetic-run', owner: 'U1' })
        : Response.json({ error: 'authorization_revoked' }, { status: 409 }),
    );
    return { ...t, channel };
  }
  const enabled = () => Response.json({ outcome: 'enabled' });
  const presented = (t: Test) => t.calls.filter((c) => c.path === '/agents/present');

  it('starts once when the join is handled first', async () => {
    const t = await off(enabled);
    await join(t);
    await t.send('<@UBOT> hello');
    expect(starts(t)).toHaveLength(1);
    expect(presented(t)).toHaveLength(1);
    expect(t.postEphemeral).not.toHaveBeenCalled();
  });

  it('is sent once more, after the settings request, when it is handled first', async () => {
    const settings = deferred<void>();
    const t = await off(async () => {
      await settings.promise;
      return enabled();
    });
    // The welcome message is not waited for.
    const welcome = deferred<{ ok: true }>();
    t.postMessage.mockReturnValueOnce(welcome.promise);
    const mention = t.send('<@UBOT> hello', {}, 'EvMention');
    await vi.waitFor(() => expect(starts(t)).toHaveLength(1));
    const joined = join(t);
    // Slack's redelivery of the unacknowledged mention joins its handling.
    const redelivered = t.send('<@UBOT> hello', {}, 'EvMention');
    expect(t.ack).not.toHaveBeenCalled();
    settings.resolve();
    await Promise.all([mention, redelivered]);
    expect(starts(t)).toHaveLength(2);
    expect(starts(t)[1]!.body).toEqual(starts(t)[0]!.body);
    expect(presented(t)).toHaveLength(1);
    expect(t.postEphemeral).not.toHaveBeenCalled();
    welcome.resolve({ ok: true });
    await joined;
    expect(t.ack).toHaveBeenCalledTimes(3);
  });

  it('gets the private notice once when the second try is refused too', async () => {
    const t = await off(enabled);
    await join(t);
    t.channel.on = false;
    await t.send('<@UBOT> hello');
    expect(starts(t)).toHaveLength(2);
    expect(t.postEphemeral).toHaveBeenCalledOnce();
  });

  it.each([
    ['fails', () => Response.json({ error: 'unavailable' }, { status: 503 })],
    ['leaves a shared channel off', () => Response.json({ outcome: 'shared' })],
  ])('gets the private notice at once when the join %s', async (_name, outcome) => {
    const t = await off(outcome);
    await join(t);
    const began = Date.now();
    await t.send('<@UBOT> hello');
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(starts(t)).toHaveLength(1);
    expect(t.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', user: 'U1', text: REFUSED }),
    );
  });

  it('gets the private notice after about 3 s without a join of its own workspace', async () => {
    const t = await off(enabled);
    const began = Date.now();
    const mention = t.send('<@UBOT> hello');
    await vi.waitFor(() => expect(starts(t)).toHaveLength(1));
    // The same channel ID in another workspace turns nothing on here.
    const { identity } = t.installation;
    fixtures.installation = { ...t.installation, identity: { ...identity, teamId: 'T2' } };
    await join(t);
    fixtures.installation = t.installation;
    expect(t.calls.find((c) => c.path.endsWith('/joined'))?.body).toMatchObject({ teamId: 'T2' });
    await mention;
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(2_900);
    expect(took).toBeLessThan(4_500);
    expect(starts(t)).toHaveLength(1);
    expect(t.postEphemeral).toHaveBeenCalledWith(expect.objectContaining({ text: REFUSED }));
    expect(t.ack).toHaveBeenCalledTimes(2);
  });

  it('does not wait for another refusal, a follow-up or an unmentioned new thread', async () => {
    const t = await off(enabled);
    await join(t);
    t.channel.on = false;
    t.responses.set('/agents/followup', () =>
      Response.json({ error: 'authorization_revoked' }, { status: 409 }),
    );
    await t.send('and yesterday?', { type: 'message', thread_ts: '1792940000.000001' });
    expect(t.calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    fixtures.newThreads = true;
    await t.send('An alert', { type: 'message' });
    expect(starts(t)).toHaveLength(1);
    t.responses.set('/agents/start', () =>
      Response.json({ error: 'origin_revoked' }, { status: 409 }),
    );
    await t.send('<@UBOT> hello');
    expect(starts(t)).toHaveLength(2);
  });
});

/**
 * Plan confirmation from the adapter to the agent's resume: with a plan
 * question pending, every route forwards Slack's `event.text` unchanged (or
 * nothing), and the agent's rule reads the forwarded answer as it would read
 * that text.
 */
describe('plan confirmation from the Slack reply to the resume', () => {
  async function planPending() {
    const t = await setup();
    t.responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'tool-plan',
        questionTool: 'propose_plan',
      }),
    );
    t.responses.set('/agents/inspect', () =>
      Response.json({ suspended: { toolCallId: 'tool-plan', tool: 'propose_plan' } }),
    );
    const resumes = () =>
      t.calls
        .filter((c) => c.path === '/agents/resume')
        .map((c) => c.body as { answer: string; toolCallId: string; via: string });
    const started = () => t.calls.filter((c) => /^\/agents\/(start|followup)$/.test(c.path));
    // Slack sends an app_mention for a message that mentions the bot anywhere,
    // and a plain thread message otherwise.
    const post = (text: string) =>
      t.send(text, {
        thread_ts: '1792940000.000001',
        ...(text.includes('<@UBOT>') ? {} : { type: 'message' }),
      });
    return { ...t, post, resumes, started };
  }

  /** The thread and the suspended question as `continue` sees them. */
  function pendingQuestion(
    t: Awaited<ReturnType<typeof setup>>,
    { requester, tool }: { requester: boolean; tool?: 'propose_plan' },
  ) {
    const toolCallId = tool ? 'tool-plan' : 'tool-ask';
    t.responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: false,
        requester,
        requesterId: 'U1',
        question: toolCallId,
        ...(tool ? { questionTool: tool } : {}),
      }),
    );
    t.responses.set('/agents/inspect', () =>
      Response.json({ suspended: { toolCallId, ...(tool ? { tool } : {}) } }),
    );
  }

  const thread = { thread_ts: '1792940000.000001' };

  it('does not take a reply to a colleague as the answer to a pending plan', async () => {
    const t = await planPending();
    await t.post('<@U2> I am not sure I want to confirm this, what do you think?');
    await t.post('<!subteam^S1|@team> please check the plan');
    await t.post('<@UOTHER> Confirm plan');
    expect(t.resumes()).toEqual([]);
    expect(t.started()).toEqual([]);
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.postEphemeral).not.toHaveBeenCalled();
    await t.post('&gt; <@U2> should review\nConfirm plan');
    expect(t.resumes()).toHaveLength(1);
  });

  it('still takes a reply that names a colleague as the answer to an ordinary question', async () => {
    const t = await setup();
    pendingQuestion(t, { requester: true });
    await t.send('<@U2> should review it', { type: 'message', ...thread });
    expect(t.calls.filter((c) => c.path === '/agents/resume').map((c) => c.body)).toEqual([
      expect.objectContaining({ toolCallId: 'tool-ask', answer: '<@U2> should review it' }),
    ]);
  });

  it('resumes an outstanding stop on attributed continue only when no question is pending', async () => {
    const t = await setup();
    await t.send('<@UBOT|assistant> continue\n*Sent using* <@U0SENDER|Claude>', thread);
    expect(t.calls.filter((c) => c.path === '/agents/resume-stop')).toHaveLength(1);
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toEqual([]);
  });

  it('presents a retried bot request as the bot, whether pressed or typed', async () => {
    const t = await setup();
    t.responses.set('/agents/resume-stop', () =>
      Response.json({ runId: 'synthetic-run', owner: 'owner', actor: 'UALERTS' }),
    );
    const presented = () =>
      t.calls
        .filter((c) => c.path === '/agents/present')
        .map((c) => (c.body as { actor: string }).actor);
    await t.send('<@UBOT> continue', { ...thread, user: 'U2' });
    await vi.waitFor(() => expect(presented()).toEqual(['UALERTS']));
    await t.interact({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U2' },
      channel: { id: 'C1' },
      container: { type: 'message', message_ts: '1792940000.000002', ...thread },
      actions: [
        {
          type: 'button',
          action_id: RESUME_STOP_ACTION,
          value: '0b6f4c1e-8d2a-4c39-9b8e-2f7d1a5c3e90',
          action_ts: '1792940000.000005',
        },
      ],
    });
    await vi.waitFor(() => expect(presented()).toEqual(['UALERTS', 'UALERTS']));
  });

  it.each([
    { actions: [{ action: 'notice:failure' }], path: '/agents/resume-stop' },
    { actions: [], path: '/agents/resume' },
  ])(
    'routes bare continue to $path for a snapshot with $actions and no posted question',
    async ({ actions, path }) => {
      const t = await setup();
      t.responses.set('/agents/inspect', () =>
        Response.json({
          suspended: { toolCallId: 'pending', tool: 'propose_plan' },
          actions,
        }),
      );
      await t.send('<@UBOT|assistant> continue\n*Sent using* <@U0SENDER|Claude>', thread);
      expect(
        t.calls
          .filter((c) => ['/agents/resume-stop', '/agents/resume'].includes(c.path))
          .map((c) => c.path),
      ).toEqual([path]);
    },
  );

  it('resumes `continue Confirm plan` on a pending plan as feedback, with the reply as typed', async () => {
    // The control strips `continue`, and the plan must not
    // be decided on what remains.
    const t = await planPending();
    await t.post('<@UBOT> continue Confirm plan');
    await t.post('continue Confirm plan');
    const feedback = (answer: string) => ({
      runId: 'synthetic-run',
      owner: 'owner',
      actor: 'U1',
      toolCallId: 'tool-plan',
      answer,
      via: 'reply',
    });
    expect(t.resumes()).toEqual([
      feedback('<@UBOT> continue Confirm plan'),
      feedback('continue Confirm plan'),
    ]);
    for (const resumed of t.resumes()) expect(isPlanConfirmation(resumed.answer)).toBe(false);
    expect(t.started()).toHaveLength(0);
  });

  it("resumes a participant's `continue` on a pending plan as that participant, and the agent's authorization decides", async () => {
    const t = await setup();
    pendingQuestion(t, { requester: false, tool: 'propose_plan' });
    // The agent's resume admits only the run's requester today.
    t.responses.set('/agents/resume', () =>
      Response.json({ error: 'stale_or_wrong_owner' }, { status: 403 }),
    );
    await t.send('<@UBOT> continue Confirm plan', { user: 'U2', ...thread });
    expect(t.calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      userId: 'U2',
      control: 'task.steer',
    });
    expect(t.calls.filter((c) => c.path === '/agents/resume').map((c) => c.body)).toEqual([
      {
        runId: 'synthetic-run',
        owner: 'owner',
        actor: 'U2',
        toolCallId: 'tool-plan',
        answer: '<@UBOT> continue Confirm plan',
        via: 'reply',
      },
    ]);
    // Refused: the participant learns it privately and nothing is presented.
    expect(t.postEphemeral).toHaveBeenCalledOnce();
    expect(t.postEphemeral).toHaveBeenCalledWith(expect.objectContaining({ user: 'U2' }));
    expect(t.calls.filter((c) => c.path === '/agents/present')).toEqual([]);
  });

  it('keeps `continue` for an ordinary ask_user question: the text after it, answered as the requester', async () => {
    const t = await setup();
    const resumes = () => t.calls.filter((c) => c.path === '/agents/resume').map((c) => c.body);
    pendingQuestion(t, { requester: true });
    await t.send('<@UBOT> continue Confirm plan', thread);
    pendingQuestion(t, { requester: false });
    await t.send('<@UBOT> continue Confirm plan', { user: 'U2', ...thread });
    const answer = {
      runId: 'synthetic-run',
      owner: 'owner',
      actor: 'U1',
      toolCallId: 'tool-ask',
      answer: 'Confirm plan',
      via: 'reply',
    };
    expect(resumes()).toEqual([answer, answer]);
    expect(t.postEphemeral).not.toHaveBeenCalled();
  });

  it('resumes a pending plan once on a bare `continue`, in any case and with or without a leading mention, with the reply as feedback', async () => {
    // Regression: the empty text after `continue` was refused before the
    // suspended tool was read, so the model never got the reply.
    const texts = ['continue', 'CONTINUE', '<@UBOT> continue', '<@UBOT> Continue  '];
    for (const text of texts) {
      const t = await planPending();
      await t.post(text);
      expect(t.resumes()).toEqual([
        {
          runId: 'synthetic-run',
          owner: 'owner',
          actor: 'U1',
          toolCallId: 'tool-plan',
          answer: text,
          via: 'reply',
        },
      ]);
      expect(isPlanConfirmation(t.resumes()[0]!.answer)).toBe(false);
      expect(t.started()).toHaveLength(0);
      expect(t.postEphemeral).not.toHaveBeenCalled();
      await adapter?.close();
      adapter = undefined;
    }
  });

  it('keeps refusing a bare `continue` on an ordinary ask_user question: it needs an answer after `continue`', async () => {
    const t = await setup();
    pendingQuestion(t, { requester: true });
    await t.send('<@UBOT> continue', thread);
    await t.send('continue', { type: 'message', ...thread });
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toEqual([]);
    expect(t.postEphemeral).toHaveBeenCalledTimes(2);
    expect(t.calls.filter((c) => /^\/agents\/(start|followup)$/.test(c.path))).toEqual([]);
  });

  it.each(planCases.filter(({ text }) => text !== '<@UOTHER> Confirm plan'))(
    'agrees with the agent on the shared case %j',
    async ({ text, confirms }) => {
      const { post, resumes, started, calls } = await planPending();
      await post(text);
      // A plain reply, an explicit mention and a `continue` control alike
      // answer the plan, confirming or not, and start nothing; the agent decides.
      expect(resumes()).toHaveLength(1);
      expect(started()).toHaveLength(0);
      // Only the `continue` route inspects the suspended tool.
      expect(calls.some((c) => c.path === '/agents/inspect')).toBe(/continue/i.test(text));
      // Exactly Slack's text: not decoded, trimmed or cut.
      expect(resumes()[0]!.answer).toBe(text);
      expect(isPlanConfirmation(resumes()[0]!.answer)).toBe(confirms);
    },
  );

  /** Two characters past the 16 KiB display cap, well inside the resume's 10,000 characters. */
  const wide = '\u3000'.repeat(5500);

  it("decides a plan reply on Slack's text, not the 16 KiB display text: `Confirm plan`, wide spaces past the cap and a condition stay feedback on every route", async () => {
    // Regression: the display cap cut the condition off the first line
    // and put `[truncated]` on a line of its own.
    const texts = [
      `Confirm plan${wide}, but use yarn`,
      `<@UBOT> Confirm plan${wide}, but use yarn`,
      `<@UBOT> continue Confirm plan${wide}, but use yarn`,
    ];
    for (const text of texts) {
      expect(Buffer.byteLength(text)).toBeGreaterThan(16 * 1024);
      expect(text.length).toBeLessThanOrEqual(10_000);
    }
    const { post, resumes, started, postEphemeral } = await planPending();
    for (const text of texts) await post(text);
    expect(resumes().map((r) => r.answer)).toEqual(texts);
    for (const resumed of resumes()) expect(isPlanConfirmation(resumed.answer)).toBe(false);
    expect(started()).toHaveLength(0);
    expect(postEphemeral).not.toHaveBeenCalled();
  });

  it('never forwards a plan reply longer than the resume accepts, even one whose first line confirms: a notice on every route, no resume, no request', async () => {
    const long = 'ü'.repeat(12_000);
    const { post, resumes, started, postEphemeral } = await planPending();
    // Plain reply, explicit mention, `continue` control.
    for (const text of [
      `Confirm plan\n${long}`,
      `<@UBOT> Confirm plan\n${long}`,
      `<@UBOT> continue please\n${long}`,
    ])
      await post(text);
    // One character over the bound, too.
    await post(`Confirm plan\n${'x'.repeat(10_000 - 'Confirm plan\n'.length + 1)}`);
    expect(resumes()).toEqual([]);
    expect(started()).toHaveLength(0);
    expect(postEphemeral).toHaveBeenCalledTimes(4);
    for (const [notice] of postEphemeral.mock.calls)
      expect(notice).toMatchObject({
        user: 'U1',
        thread_ts: '1792940000.000001',
        text: expect.stringContaining('at most 10,000 characters'),
      });
    // At the bound the reply goes whole, and its first line decides.
    const atBound = `Confirm plan\n${'x'.repeat(10_000 - 'Confirm plan\n'.length)}`;
    await post(atBound);
    expect(resumes().map((r) => r.answer)).toEqual([atBound]);
    expect(isPlanConfirmation(resumes()[0]!.answer)).toBe(true);
  });

  it("reads a plan reply from Slack's text alone: the blocks never decide, and a reply without text is refused, never confirmed", async () => {
    const richText = (...elements: unknown[]) => [
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] },
    ];
    const confirmBlocks = richText({ type: 'text', text: 'Confirm plan' });
    const { send, resumes, started, postEphemeral } = await planPending();
    const reply = { type: 'message', ...thread };
    // Text and blocks disagree: the text decides, either way round.
    await send('Confirm plan, but use yarn', { ...reply, blocks: confirmBlocks });
    await send('Confirm plan', {
      ...reply,
      blocks: richText({ type: 'text', text: 'Confirm plan, but use yarn' }),
    });
    expect(resumes().map((r) => r.answer)).toEqual(['Confirm plan, but use yarn', 'Confirm plan']);
    expect(resumes().map((r) => isPlanConfirmation(r.answer))).toEqual([false, true]);
    // No text: the blocks' `Confirm plan` (a plain reply, an explicit mention) confirms nothing.
    await send('', { ...reply, blocks: confirmBlocks });
    await send('', {
      ...thread,
      blocks: richText({ type: 'user', user_id: 'UBOT' }, { type: 'text', text: ' Confirm plan' }),
    });
    expect(resumes()).toHaveLength(2);
    expect(started()).toHaveLength(0);
    expect(postEphemeral).toHaveBeenCalledTimes(2);
  });

  it('answers a pending plan with a mention-only reply as feedback; with no plan pending it starts a request as before', async () => {
    const t = await planPending();
    await t.post('<@UBOT>');
    expect(t.resumes()).toEqual([expect.objectContaining({ answer: '<@UBOT>', via: 'reply' })]);
    expect(isPlanConfirmation(t.resumes()[0]!.answer)).toBe(false);
    expect(t.started()).toHaveLength(0);
    pendingQuestion(t, { requester: true });
    await t.post('<@UBOT>');
    expect(t.resumes()).toHaveLength(1);
    expect(t.started()).toHaveLength(1);
  });
});

describe('native source authority', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const STEP_AUTHORITY_MS = 10_000;
  const laterStep = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + STEP_AUTHORITY_MS + 1);
  };

  it('refuses a thread whose root is gone and admits it while the root and source exist', async () => {
    const { installation } = await setup();
    const rootTs = '1792940000.100001',
      sourceTs = '1792940000.100002';
    let messages: Array<Record<string, unknown>> = [
      { ts: rootTs, user: 'U1', text: 'neighbor' },
      { ts: sourceTs, user: 'U1', attachments: [{ text: 'Build slides for Poland' }] },
    ];
    Object.assign(installation.slack.webClient.conversations, {
      info: async () => ({
        ok: true,
        channel: {
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_org_shared: false,
          is_member: true,
        },
      }),
      replies: async () => ({ ok: true, messages, response_metadata: {} }),
    });
    const check = (body: Record<string, unknown>, route = 'check') => {
      laterStep();
      return realFetch(`http://127.0.0.1:${adapter!.port}/native-authority/${route}`, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic-service', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    };
    const identity = {
      installationId: 'UBOT',
      teamId: 'T1',
      channelId: 'C1',
      rootTs,
      userId: 'U1',
      messageTs: sourceTs,
      authorBotId: null,
    };
    expect((await check(identity)).status).toBe(200);
    expect(await (await check(identity, 'request-text')).json()).toEqual({
      text: 'Build slides for Poland',
    });
    messages[1] = { ...messages[1], edited: { user: 'U1', ts: sourceTs } };
    expect(await (await check(identity, 'request-text')).json()).toEqual({ text: null });
    messages[1] = { ts: sourceTs, user: 'U1', subtype: 'tombstone', text: 'deleted' };
    expect(await (await check(identity, 'request-text')).json()).toEqual({ text: null });
    // Slack keeps replies but drops a deleted root from conversations.replies.
    messages = [{ ts: sourceTs, user: 'U1' }];
    expect((await check(identity)).ok).toBe(false);
    // A source message by someone else is refused as well.
    messages = [
      { ts: rootTs, user: 'U1' },
      { ts: sourceTs, user: 'U2' },
    ];
    expect((await check(identity)).ok).toBe(false);
    expect((await check(identity, 'request-text')).ok).toBe(false);
  });

  async function stepChecks(roster: string[]) {
    const { installation } = await setup();
    const rootTs = '1792940000.200001';
    const members = vi.fn(async () => ({ ok: true, members: roster, response_metadata: {} }));
    Object.assign(installation.slack.webClient.conversations, {
      info: async () => ({
        ok: true,
        channel: {
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_org_shared: false,
          is_member: true,
        },
      }),
      replies: async () => ({
        ok: true,
        messages: [{ ts: rootTs, user: 'U1' }],
        response_metadata: {},
      }),
      members,
    });
    const identity = {
      installationId: 'UBOT',
      teamId: 'T1',
      channelId: 'C1',
      rootTs,
      userId: 'U1',
      step: true,
    };
    const check = async (extra: Record<string, unknown> = {}, sameStep = false) => {
      if (!sameStep) laterStep();
      return (
        await realFetch(`http://127.0.0.1:${adapter!.port}/native-authority/check`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer synthetic-service',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ ...identity, ...extra }),
        })
      ).status;
    };
    return { members, check, installation };
  }

  it('reuses a confirmed check of the same request within one step window, never a refused one', async () => {
    const { check, installation } = await stepChecks(['U1']);
    const conversations = installation.slack.webClient.conversations;
    const replies = vi.spyOn(conversations, 'replies');
    const info = vi.spyOn(conversations, 'info');
    expect([await check(), await check({}, true), await check({}, true)]).toEqual([200, 200, 200]);
    expect([replies.mock.calls.length, info.mock.calls.length]).toEqual([1, 1]);
    expect(await check({ userId: 'U2' }, true)).toBe(503);
    expect(await check({ userId: 'U2' }, true)).toBe(503);
    expect(replies).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(3);
    expect(await check()).toBe(200);
    expect(replies).toHaveBeenCalledTimes(2);
    fixtures.installation = { identity: installation.identity, slack: { ...installation.slack } };
    expect(await check({}, true)).toBe(200);
    expect(replies).toHaveBeenCalledTimes(3);
    expect([await check(MENTION, true), await check(MENTION, true)]).toEqual([200, 200]);
    expect(replies).toHaveBeenCalledTimes(5);
    expect([await check({ step: false }, true), await check({ step: false }, true)]).toEqual([
      200, 200,
    ]);
    expect(replies).toHaveBeenCalledTimes(7);
  });

  it('reuses a confirmed check no longer than the membership it rests on', async () => {
    const { members, check } = await stepChecks(['U1']);
    expect(await check()).toBe(200);
    const confirmed = Date.now();
    vi.setSystemTime(confirmed + 55_000);
    expect(await check({}, true)).toBe(200);
    expect(members).toHaveBeenCalledTimes(1);
    vi.setSystemTime(confirmed + 60_001);
    expect(await check({}, true)).toBe(200);
    expect(members).toHaveBeenCalledTimes(2);
  });

  it('admits a check across a trusted-sender update and refuses one across a new Slack client', async () => {
    const { check, installation } = await stepChecks(['U1']);
    const replies = installation.slack.webClient.conversations.replies;
    let next: unknown;
    installation.slack.webClient.conversations.replies = (async (...args: unknown[]) => {
      fixtures.installation = next;
      return (replies as (...a: unknown[]) => unknown)(...args);
    }) as typeof replies;
    next = {
      identity: { ...installation.identity, trustedBotSenders: [{ botId: 'B9' }] },
      slack: installation.slack,
    };
    expect(await check()).toBe(200);
    next = { identity: installation.identity, slack: { ...installation.slack } };
    expect(await check()).toBe(503);
  });

  it('pages the channel roster once per minute for per-step checks of one requester', async () => {
    const { members, check } = await stepChecks(['U1']);
    expect([await check(), await check(), await check()]).toEqual([200, 200, 200]);
    expect(members).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 60_001);
    expect(await check()).toBe(200);
    expect(members).toHaveBeenCalledTimes(2);
  });

  it('checks the roster again on every step while the requester is not a member', async () => {
    const { members, check } = await stepChecks([]);
    expect(await check()).not.toBe(200);
    expect(await check()).not.toBe(200);
    expect(members).toHaveBeenCalledTimes(2);
  });

  /** A mention run's check (`CODING_MR_MENTIONS=on`) carries its GitLab comment. */
  const MENTION = {
    mention: {
      host: 'gitlab.example.com',
      projectId: 42,
      mrIid: 3,
      noteId: 99,
      discussionId: 'd'.repeat(40),
      userId: 7,
      username: 'dev',
      assignmentId: 'ti_0000000000000001',
      targetBranch: 'main',
    },
  };

  it("answers a mention run's verified revocation with 403, and any other run's or a Slack failure with 503", async () => {
    // The requester left the channel: a definite answer for a mention run.
    const left = await stepChecks([]);
    expect(await left.check(MENTION)).toBe(403);
    // Any other run's check keeps the plain failure.
    expect(await left.check()).toBe(503);
    // The roster can't be read: maybe later.
    const failing = await stepChecks(['U1']);
    failing.members.mockImplementation(async () => ({
      ok: false,
      members: undefined as unknown as string[],
      response_metadata: {},
    }));
    expect(await failing.check(MENTION)).toBe(503);
    expect(await failing.check()).toBe(503);
  });

  it("answers a mention run's request verified deleted with 403, and an incomplete or failed thread read with 503", async () => {
    const { installation, check } = await stepChecks(['U1']);
    const rootTs = '1792940000.200001';
    const sourceTs = '1792940000.200002';
    let pages: Array<{ messages: Array<Record<string, unknown>>; next?: string }> = [];
    let failing = false;
    let gone = false;
    installation.slack.webClient.conversations.replies = (async (args: { cursor?: string }) => {
      // The Web API client throws on a failed call.
      if (failing) throw new Error('An API error occurred: ratelimited');
      if (gone)
        throw Object.assign(new Error('An API error occurred: thread_not_found'), {
          data: { ok: false, error: 'thread_not_found' },
        });
      const index = args.cursor ? Number(args.cursor) : 0;
      const page = pages[index]!;
      return {
        ok: true,
        messages: page.messages,
        response_metadata: page.next ? { next_cursor: page.next } : {},
      };
    }) as never;
    const mention = (body: Record<string, unknown> = {}) => check({ ...MENTION, ...body });
    const withSource = (body: Record<string, unknown>) => mention({ messageTs: sourceTs, ...body });
    // The root is a tombstone: deleted, with replies left.
    pages = [{ messages: [{ ts: rootTs, user: 'USLACKBOT', subtype: 'tombstone' }] }];
    expect(await mention()).toBe(403);
    expect(await check()).toBe(503);
    // The source request is a tombstone, by Slack or keeping the requester.
    for (const user of ['USLACKBOT', 'U1']) {
      pages = [
        {
          messages: [
            { ts: rootTs, user: 'U1' },
            { ts: sourceTs, user, subtype: 'tombstone' },
          ],
        },
      ];
      expect(await withSource({}), user).toBe(403);
    }
    // Absent from the whole thread, read to its last page.
    pages = [{ messages: [{ ts: rootTs, user: 'U1' }], next: '1' }, { messages: [] }];
    expect(await withSource({})).toBe(403);
    pages = [{ messages: [] }];
    expect(await mention()).toBe(403);
    expect(await check()).toBe(503);
    // Past the pages read: it may still be there.
    pages = Array.from({ length: 10 }, (_, i) => ({
      messages: i === 0 ? [{ ts: rootTs, user: 'U1' }] : [],
      next: String(i + 1),
    }));
    expect(await withSource({})).toBe(503);
    // Slack failed to answer.
    failing = true;
    expect(await mention()).toBe(503);
    failing = false;
    // Retention removed the thread: Slack answers it is gone.
    gone = true;
    expect(await mention()).toBe(403);
    expect(await withSource({})).toBe(403);
    expect(await check()).toBe(503);
    gone = false;
    // Present again: admitted.
    pages = [
      {
        messages: [
          { ts: rootTs, user: 'U1' },
          { ts: sourceTs, user: 'U1' },
        ],
      },
    ];
    expect(await withSource({})).toBe(200);
  });

  it("passes an ordinary run's live root and tombstoned source request that keeps the requester, and refuses it for a mention run", async () => {
    const { installation, check } = await stepChecks(['U1']);
    const rootTs = '1792940000.200001';
    const sourceTs = '1792940000.200002';
    let source: Record<string, unknown> = { ts: sourceTs, user: 'U1', subtype: 'tombstone' };
    installation.slack.webClient.conversations.replies = (async () => ({
      ok: true,
      messages: [{ ts: rootTs, user: 'U1' }, source],
      response_metadata: {},
    })) as never;
    expect(await check({ messageTs: sourceTs })).toBe(200);
    expect(await check({ messageTs: sourceTs, ...MENTION })).toBe(403);
    // A tombstone Slack wrote as its own: another author for an ordinary
    // run's check (503), a deleted request for a mention run's (403).
    source = { ts: sourceTs, user: 'USLACKBOT', subtype: 'tombstone' };
    expect(await check({ messageTs: sourceTs })).toBe(503);
    expect(await check({ messageTs: sourceTs, ...MENTION })).toBe(403);
  });
});

/**
 * A question is visible in Slack before the previous segment's presentation
 * has finished its cleanup. A resume in that window must get its own
 * presentation: joining the finishing one would leave the resumed segment
 * unpresented (no answer until an explicit `status`).
 */
describe('presentation of a resumed segment', () => {
  const root = '1792940000.000001';

  async function finishingPresentation() {
    const t = await setup();
    const remove = (
      t.installation as unknown as {
        slack: { webClient: { reactions: { remove: ReturnType<typeof vi.fn> } } };
      }
    ).slack.webClient.reactions.remove;
    let releaseOld!: () => void;
    const oldCleanup = new Promise<void>((resolve) => (releaseOld = resolve));
    remove.mockImplementationOnce(async () => {
      await oldCleanup;
      return { ok: true };
    });
    let releaseNew!: () => void;
    const newPresentation = new Promise<void>((resolve) => (releaseNew = resolve));
    let presents = 0;
    t.responses.set('/agents/present', async () => {
      presents += 1;
      if (presents > 1) await newPresentation;
      return Response.json({ ok: true });
    });
    const presented = () => t.calls.filter((c) => c.path === '/agents/present');
    // The first segment: a mention, presented up to its held cleanup.
    for (const path of ['/agents/start', '/agents/followup'])
      t.responses.set(path, () =>
        Response.json({ runId: QUESTION_RUN, owner: 'U1', autoReplies: true, requester: true }),
      );
    await t.send('<@UBOT> hello', { thread_ts: root });
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    expect(presented()).toHaveLength(1);
    t.responses.set('/agents/thread', () =>
      Response.json({
        runId: QUESTION_RUN,
        owner: 'U1',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'tool-1',
      }),
    );
    t.responses.set('/agents/inspect', () =>
      Response.json({ suspended: { toolCallId: 'tool-1' } }),
    );
    /** Releases the old cleanup, then `status` must join the fresh presentation. */
    const settle = async () => {
      releaseOld();
      await new Promise((resolve) => setImmediate(resolve));
      await t.send('<@UBOT> status', { thread_ts: root, ts: '1792940000.000009' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(presented()).toHaveLength(2);
      releaseNew();
    };
    return { ...t, presented, settle, releaseOld: () => releaseOld() };
  }

  it('presents a button answer afresh while the previous presentation still finishes', async () => {
    const t = await finishingPresentation();
    await t.interact({
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: {
        type: 'message',
        channel_id: 'C1',
        message_ts: '1792940000.000002',
        thread_ts: root,
      },
      message: {
        ts: '1792940000.000002',
        thread_ts: root,
        text: 'Which market?',
        blocks: [
          { type: 'markdown', text: 'Which market?' },
          { type: 'actions', block_id: 'tool-1', elements: [] },
        ],
      },
      actions: [
        {
          type: 'button',
          action_id: `${QUESTION_ACTION}:1`,
          block_id: 'tool-1',
          value: `${QUESTION_RUN}:PL`,
        },
      ],
    });
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toHaveLength(1);
    await vi.waitFor(() => expect(t.presented()).toHaveLength(2));
    await t.settle();
  });

  it('presents a `continue` answer afresh while the previous presentation still finishes', async () => {
    const t = await finishingPresentation();
    await t.send('<@UBOT> continue PL', { thread_ts: root, ts: '1792940000.000008' });
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toHaveLength(1);
    await vi.waitFor(() => expect(t.presented()).toHaveLength(2));
    await t.settle();
  });

  it('lets `status` and `cancel` join a presentation in flight', async () => {
    const t = await finishingPresentation();
    await t.send('<@UBOT> status', { thread_ts: root, ts: '1792940000.000008' });
    await t.send('<@UBOT> cancel', { thread_ts: root, ts: '1792940000.000009' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.presented()).toHaveLength(1);
    t.releaseOld();
  });
});

describe('a mention whose request or result is refused', () => {
  const thread_ts = '1792940000.000001';
  const OLD_RECORD = 'input_provenance_unconfirmed_start_fresh_thread';
  const OLD_RECORD_NOTICE =
    'I can’t continue in this thread, because it has files from before 10 December. Ask again in a new thread and link this one.';
  const WITHHELD_NOTICE =
    'I can’t show the result here, because access to this thread or its files changed. Ask again in a new thread.';
  const refused = (error: string, unsent = false) =>
    Response.json({ error, ...(unsent ? { unsent } : {}) }, { status: 409 });
  const told = (text: string, user = 'U1') => ({ channel: 'C1', user, thread_ts, text });
  /** The thread's open question, or none; `U1` is its run's requester. */
  const threadOf = (question?: 'ask_user' | 'propose_plan', requester = true) =>
    Response.json({
      runId: QUESTION_RUN,
      owner: 'owner',
      autoReplies: true,
      requester,
      requesterId: 'U1',
      ...(question ? { question: 'tool-1', questionTool: question } : {}),
    });
  /** Until every presentation (and its private message) ended. */
  const settled = async (t: Awaited<ReturnType<typeof setup>>, presents = 1) => {
    await vi.waitFor(() =>
      expect(t.calls.filter((c) => c.path === '/agents/present')).toHaveLength(presents),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const click = (action: Record<string, unknown>, user = 'U1') => ({
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: user },
    channel: { id: 'C1' },
    container: { type: 'message', message_ts: '1792940000.000002', thread_ts },
    message: { thread_ts },
    actions: [{ type: 'button', action_ts: '1792940000.000005', ...action }],
  });

  it('tells the writer privately that the thread has old files, and presents nothing', async () => {
    const t = await setup();
    t.responses.set('/agents/start', () => refused(OLD_RECORD));
    await t.send('<@UBOT> and today?', { thread_ts });
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(OLD_RECORD_NOTICE));
    expect(t.postMessage).not.toHaveBeenCalled();
    expect(t.calls.some((c) => c.path === '/agents/present')).toBe(false);
  });

  it.each(['and today?', 'continue'])(
    'says nothing to an unmentioned %j in a thread with old files',
    async (text) => {
      const t = await setup();
      t.responses.set('/agents/followup', () => refused(OLD_RECORD));
      t.responses.set('/agents/inspect', () => refused(OLD_RECORD));
      t.responses.set('/agents/thread', () => threadOf());
      await t.send(text, { type: 'message', thread_ts });
      expect(t.calls.some((c) => /^\/agents\/(followup|inspect)$/.test(c.path))).toBe(true);
      expect(t.postEphemeral).not.toHaveBeenCalled();
      expect(t.postMessage).not.toHaveBeenCalled();
      expect(t.ack).toHaveBeenCalledOnce();
    },
  );

  it.each(['/agents/inspect', '/agents/resume-stop'])(
    'gives a mentioned `continue` the reason when %s refuses for old files',
    async (path) => {
      const t = await setup();
      t.responses.set('/agents/thread', () => threadOf());
      t.responses.set('/agents/inspect', () => Response.json({ actions: [] }));
      t.responses.set(path, () => refused(OLD_RECORD));
      await t.send('<@UBOT> continue', { thread_ts });
      expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(OLD_RECORD_NOTICE));
    },
  );

  it('gives a plan reply the reason only when it mentions the bot', async () => {
    const t = await setup();
    t.responses.set('/agents/thread', () => threadOf('propose_plan'));
    t.responses.set('/agents/resume', () => refused(OLD_RECORD));
    await t.send('Confirm plan', { type: 'message', thread_ts });
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toHaveLength(1);
    expect(t.postEphemeral).not.toHaveBeenCalled();
    await t.send('<@UBOT> Confirm plan', { thread_ts });
    expect(t.calls.filter((c) => c.path === '/agents/resume')).toHaveLength(2);
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(OLD_RECORD_NOTICE));
  });

  it.each([
    ['Try again', '/agents/resume-stop', { action_id: RESUME_STOP_ACTION, value: QUESTION_RUN }],
    [
      'Create MR',
      '/agents/create-change',
      { action_id: CREATE_CHANGE_ACTION, value: QUESTION_RUN },
    ],
    [
      'an answer-again button',
      '/agents/reanswer',
      {
        action_id: `${REANSWER_ACTION}:retry`,
        value: JSON.stringify({ r: QUESTION_RUN, t: thread_ts, k: 'wrong', n: '' }),
      },
    ],
  ])('explains old files to the person who presses %s', async (_name, path, action) => {
    const t = await setup();
    t.responses.set(path, () => refused(OLD_RECORD));
    await t.interact(click(action, 'U2'));
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(OLD_RECORD_NOTICE, 'U2'));
    expect(t.calls.some((c) => c.path === '/agents/present')).toBe(false);
  });

  it.each<[string, () => Response, string]>([
    ['refused unsent', () => refused('authorization_revoked', true), WITHHELD_NOTICE],
    [
      'withheld',
      () => Response.json({ outcome: 'withheld', reason: 'authorization_revoked' }),
      WITHHELD_NOTICE,
    ],
    ['refused unsent for old files', () => refused(OLD_RECORD, true), OLD_RECORD_NOTICE],
    [
      'withheld for old files',
      () => Response.json({ outcome: 'withheld', reason: OLD_RECORD }),
      OLD_RECORD_NOTICE,
    ],
  ])('tells the writer once, privately, when the result is %s', async (_name, present, text) => {
    const t = await setup();
    t.responses.set('/agents/present', present);
    await t.send('<@UBOT> and today?', { thread_ts });
    await settled(t);
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(text));
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['a delivered answer', () => Response.json({ outcome: 'delivered' })],
    ['an unknown send', () => Response.json({ outcome: 'uncertain' })],
    ['an unknown notice', () => Response.json({ notice: 'notice:failure', outcome: 'uncertain' })],
    [
      'an answer withheld before',
      () =>
        Response.json({ duplicate: true, outcome: 'withheld', reason: 'authorization_revoked' }),
    ],
    ['a refusal that may follow a send', () => refused('authorization_revoked')],
    ['an outage', () => Response.json({ error: 'native_agent_unavailable' }, { status: 503 })],
    ['a lost connection', () => Promise.reject(new Error('socket hang up'))],
    ...['native_run_still_active', 'stale_owner', 'stale_or_wrong_owner', 'cancelled_no_replay']
      // The agent marks none of these; the adapter tells nobody even if it did.
      .flatMap((code): Array<[string, () => Response]> => [
        [`${code} as a refusal`, () => refused(code, true)],
        [`${code} withheld`, () => Response.json({ outcome: 'withheld', reason: code })],
      ]),
  ])('sends no private message after %s, and presents once', async (_name, present) => {
    const t = await setup();
    t.responses.set('/agents/present', present);
    await t.send('<@UBOT> and today?', { thread_ts });
    await settled(t);
    expect(t.calls.filter((c) => c.path === '/agents/present')).toHaveLength(1);
    expect(t.postEphemeral).not.toHaveBeenCalled();
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it('sends none for a redelivered mention, an unmentioned reply, a fork and buttons', async () => {
    const t = await setup();
    t.responses.set('/agents/present', () => refused('authorization_revoked', true));
    const run = (more = {}) => Response.json({ runId: QUESTION_RUN, owner: 'owner', ...more });
    t.responses.set('/agents/start', () => run({ duplicate: true }));
    await t.send('<@UBOT> and today?', { thread_ts });
    await settled(t, 1);
    t.responses.set('/agents/followup', () => run());
    await t.send('and today?', { type: 'message', thread_ts });
    await settled(t, 2);
    for (const [index, [path, action]] of (
      [
        ['/agents/resume-stop', { action_id: RESUME_STOP_ACTION, value: QUESTION_RUN }],
        ['/agents/create-change', { action_id: CREATE_CHANGE_ACTION, value: QUESTION_RUN }],
      ] as const
    ).entries()) {
      t.responses.set(path, () => run({ actor: 'U1' }));
      await t.interact(click(action));
      await settled(t, 3 + index);
    }
    t.responses.set('/agents/thread', () => threadOf('ask_user'));
    // An unmentioned answer to a question, then a press of its button.
    await t.send('DE', { type: 'message', thread_ts });
    await settled(t, 5);
    await t.interact(
      click({
        action_id: `${QUESTION_ACTION}:0`,
        block_id: 'tool-1',
        value: `${QUESTION_RUN}:DE`,
      }),
    );
    await settled(t, 6);
    expect(t.postEphemeral).not.toHaveBeenCalled();
    expect(t.postMessage).not.toHaveBeenCalled();
  });

  it.each(['status', 'cancel', 'continue DE'])(
    'tells the person who wrote `%s`, not the run’s requester',
    async (command) => {
      const t = await setup();
      t.responses.set('/agents/thread', () => threadOf('ask_user', false));
      t.responses.set('/agents/inspect', () =>
        Response.json({ suspended: { toolCallId: 'tool-1', tool: 'ask_user' } }),
      );
      t.responses.set('/agents/present', () => refused('authorization_revoked', true));
      await t.send(`<@UBOT> ${command}`, { thread_ts, user: 'U2' });
      await settled(t);
      expect(t.calls.find((c) => c.path === '/agents/present')?.body).toMatchObject({
        actor: 'U1',
      });
      expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(WITHHELD_NOTICE, 'U2'));
    },
  );

  // The agent posts why an expired question ended (KAU-440): the private
  // message comes only when that presentation showed nothing.
  it.each([
    ['a mention', '<@UBOT> Confirm plan', 'propose_plan'],
    ['`continue`', '<@UBOT> continue DE', 'ask_user'],
  ] as const)(
    'adds nothing to the public notice of an expired question that %s answers',
    async (_name, text, tool) => {
      for (const accepted of [false, true])
        for (const [present, notices] of [
          [() => Response.json({ notice: 'notice:failure', outcome: 'delivered' }), []],
          [() => Response.json({ notice: 'notice:failure', outcome: 'uncertain' }), []],
          [() => refused('authorization_revoked', true), [[told(WITHHELD_NOTICE)]]],
        ] as const) {
          const t = await setup();
          t.responses.set('/agents/thread', () => threadOf(tool));
          t.responses.set('/agents/inspect', () =>
            Response.json({ suspended: { toolCallId: 'tool-1', tool } }),
          );
          t.responses.set('/agents/resume', () =>
            accepted
              ? Response.json({ ok: true })
              : refused('execution_policy_changed_start_fresh'),
          );
          t.responses.set('/agents/present', present);
          await t.send(text, { thread_ts });
          await settled(t);
          expect(t.calls.filter((c) => c.path === '/agents/resume')).toHaveLength(1);
          expect(t.postEphemeral.mock.calls).toEqual(notices);
          await adapter?.close();
          adapter = undefined;
        }
    },
  );

  it('keeps one message per presentation, also for a mention that joins one without', async () => {
    const t = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    t.responses.set('/agents/followup', () =>
      Response.json({ runId: QUESTION_RUN, owner: 'owner' }),
    );
    t.responses.set('/agents/thread', () => threadOf());
    t.responses.set('/agents/present', async () => {
      await held;
      return refused('authorization_revoked', true);
    });
    // An unmentioned reply's presentation tells nobody; two mentions join it.
    await t.send('and today?', { type: 'message', thread_ts });
    await settled(t);
    await t.send('<@UBOT> status', { thread_ts, ts: '1792940000.000008', user: 'U2' });
    await t.send('<@UBOT> status', { thread_ts, ts: '1792940000.000009', user: 'U1' });
    release();
    await settled(t);
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(WITHHELD_NOTICE, 'U2'));
    // The next mention starts a presentation of its own.
    await t.send('<@UBOT> status', { thread_ts, ts: '1792940000.000010', user: 'U1' });
    await settled(t, 2);
    expect(t.postEphemeral).toHaveBeenCalledTimes(2);
    expect(t.postEphemeral).toHaveBeenLastCalledWith(told(WITHHELD_NOTICE, 'U1'));
  });

  it('does not lose a mention that joins while the presentation cleans up', async () => {
    const t = await setup();
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => (release = resolve));
    const { remove } = t.installation.slack.webClient.reactions as unknown as {
      remove: ReturnType<typeof vi.fn>;
    };
    remove.mockImplementationOnce(async () => cleanup);
    t.responses.set('/agents/followup', () =>
      Response.json({ runId: QUESTION_RUN, owner: 'owner' }),
    );
    t.responses.set('/agents/thread', () => threadOf());
    t.responses.set('/agents/present', () => refused('authorization_revoked', true));
    await t.send('and today?', { type: 'message', thread_ts });
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    await t.send('<@UBOT> status', { thread_ts, ts: '1792940000.000008', user: 'U2' });
    release();
    await settled(t);
    expect(t.postEphemeral).toHaveBeenCalledExactlyOnceWith(told(WITHHELD_NOTICE, 'U2'));
  });
});

describe('thread replies decided by the agent model', () => {
  const env = {
    THREAD_REPLY_MODEL: 'sonnet',
    THREAD_REPLY_DECIDER_URL: 'https://decider/v1/classify',
    THREAD_REPLY_DECIDER_MODEL: 'decider-model',
  };
  const history = (installation: Installation, replies: () => Promise<unknown>) =>
    Object.assign(installation.slack.webClient.conversations, { replies });
  const earlier = async () => ({
    ok: true,
    messages: [
      { ts: '1792940000.000001', user: 'U1', text: '<@UBOT> error rate today?' },
      { ts: '1792940000.000002', bot_id: 'B1', text: 'It is 0.4%.' },
      { ts: '1792940000.000003', user: 'U2', text: 'I can add the dashboard' },
      { ts: '1792940000.200000', user: 'U3', text: 'later message' },
    ],
    response_metadata: {},
  });
  const reply = (send: Awaited<ReturnType<typeof setup>>['send'], text: string) =>
    send(text, { type: 'message', thread_ts: '1792940000.000001' });

  it('asks the agent with the thread as the answering run reads it and follows the verdict', async () => {
    const { send, calls, responses, installation } = await setup(env);
    history(installation, earlier);
    let verdict = 'silent';
    responses.set('/agents/decide-reply', () => Response.json({ verdict }));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) =>
      lines.push(args.map(String).join(' ')),
    );
    await reply(send, 'thanks <@U2>, please do');
    expect(calls.filter((c) => c.path === '/agents/followup')).toEqual([]);
    expect(lines).toEqual([
      expect.stringContaining(
        'automatic reply skipped reason=decider channel=C1 message_ts=1792940000.123456 thread_ts=1792940000.000001',
      ),
    ]);
    verdict = 'reply';
    await reply(send, 'and for yesterday?');
    expect(calls.filter((c) => c.path === '/agents/followup')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/decide-reply').map((c) => c.body)).toEqual([
      {
        thread: [
          'Thread, oldest first (the last 3 messages before the newest):',
          '[Writer] @Assistant error rate today?',
          '[Assistant] It is 0.4%.',
          '[Colleague A] I can add the dashboard',
          '',
          'Newest message, from Writer:',
          'thanks @Colleague A, please do',
        ].join('\n'),
      },
      { thread: expect.stringMatching(/\nand for yesterday\?$/) },
    ]);
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
    expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      anyParticipant: true,
    });
  });

  it('judges another participant without a classifier configured', async () => {
    const { send, calls, responses, installation } = await setup({ THREAD_REPLY_MODEL: 'sonnet' });
    history(installation, earlier);
    responses.set('/agents/thread', () =>
      Response.json({
        runId: 'synthetic-run',
        owner: 'owner',
        autoReplies: true,
        requester: false,
        requesterId: 'U9',
      }),
    );
    responses.set('/agents/decide-reply', () => Response.json({ verdict: 'reply' }));
    await send('and for yesterday?', {
      type: 'message',
      user: 'U2',
      thread_ts: '1792940000.000001',
    });
    expect(calls.find((c) => c.path === '/agents/thread')?.body).toMatchObject({
      userId: 'U2',
      anyParticipant: true,
    });
    expect(calls.find((c) => c.path === '/agents/decide-reply')?.body).toEqual({
      thread: expect.stringContaining('[Writer] I can add the dashboard'),
    });
    expect(calls.find((c) => c.path === '/agents/followup')?.body).toMatchObject({
      userId: 'U2',
      anyParticipant: true,
    });
  });

  it('stays silent for the requester too when the decision or the history fails', async () => {
    const { send, calls, responses, installation } = await setup(env);
    history(installation, earlier);
    responses.set('/agents/decide-reply', () =>
      Response.json({ error: 'reply_decider_unavailable' }, { status: 503 }),
    );
    await reply(send, 'create MR');
    expect(calls.filter((c) => c.path === '/agents/decide-reply')).toHaveLength(1);
    history(installation, async () => {
      throw new Error('slack unavailable');
    });
    await reply(send, 'create MR');
    expect(calls.filter((c) => c.path === '/agents/decide-reply')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/followup')).toEqual([]);
  });

  it('leaves a new top-level message that starts with a mention of someone else alone', async () => {
    const { send, calls, responses } = await setup(env);
    fixtures.newThreads = true;
    responses.set('/v1/classify', () =>
      Response.json({ answers: { reply: { type: 'choice', choice: 'reply', probabilities: {} } } }),
    );
    responses.set('/agents/decide-reply', () => Response.json({ verdict: 'reply' }));
    await send('<@U2> is this fine?', { type: 'message' });
    await send('<!subteam^S1|@team> deploy is done', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/decide-reply')).toEqual([]);
    expect(calls.filter((c) => c.path === '/agents/start')).toEqual([]);
    await send('checkout is down, cc <@U2>', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
    (fixtures.installation as Installation).identity.trustedBotSenders.push({
      teamId: 'T1',
      botId: 'BINCIDENT',
      channelIds: ['C1'],
    });
    await send('<!subteam^S1|@oncall> checkout is down', {
      type: 'message',
      bot_id: 'BINCIDENT',
      subtype: 'bot_message',
    });
    expect(calls.filter((c) => c.path === '/agents/start')).toHaveLength(2);
    expect(calls.filter((c) => c.path === '/v1/classify')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/agents/decide-reply')).toHaveLength(1);
  });

  it("follows the agent's verdict on a person's new top-level message and stays silent when it fails", async () => {
    const { send, calls, responses } = await setup(env);
    fixtures.newThreads = true;
    const lines: string[] = [];
    for (const level of ['log', 'warn'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) =>
        lines.push(args.map(String).join(' ')),
      );
    responses.set('/agents/decide-reply', () => Response.json({ verdict: 'silent' }));
    await send('will mute this for 4 hours', { type: 'message' });
    await send('', {
      type: 'message',
      subtype: 'file_share',
      files: [{ id: 'F1', name: 'image.png', mimetype: 'image/png', size: 10 }],
    });
    responses.set('/agents/decide-reply', () =>
      Response.json({ error: 'reply_decider_unavailable' }, { status: 503 }),
    );
    await send('checkout is down', { type: 'message' });
    expect(calls.filter((c) => c.path === '/agents/start')).toEqual([]);
    expect(lines).toEqual([
      expect.stringContaining('new thread skipped reason=decider channel=C1'),
      expect.stringContaining('new thread skipped reason=decider channel=C1'),
      expect.stringContaining('new thread decider unavailable; new thread skipped'),
    ]);
    expect(calls.filter((c) => c.path === '/agents/decide-reply').map((c) => c.body)).toEqual([
      {
        thread: 'will mute this for 4 hours',
        newIn: { teamId: 'T1', channelId: 'C1' },
      },
      { thread: 'Attached files: 1', newIn: { teamId: 'T1', channelId: 'C1' } },
      { thread: 'checkout is down', newIn: { teamId: 'T1', channelId: 'C1' } },
    ]);
    expect(calls.filter((c) => c.path === '/v1/classify')).toEqual([]);
  });
});

describe('a cross-post card for several channels', () => {
  const CARD = { runId: QUESTION_RUN, toolCallId: 'call-1' };
  const TS = '1792940000.000002';
  const ROOT_TS = '1792940000.000001';
  const NO_LONGER = expect.stringMatching(/no longer work/);

  /** The agent's side of one card: its saved channels, and whether it still waits. */
  async function cardSetup() {
    const base = await setup();
    const { responses, calls, interact, update } = base;
    const agent = { saved: ['C0A', 'C0B', 'C0C'], open: true };
    const all = [...agent.saved];
    const digest = (ids: string[]) =>
      Buffer.from(ids.join()).toString('hex').padEnd(16, '0').slice(0, 16);
    const view = () => ({
      text: `**Post this as a new message in ${agent.saved.length} channels?** ${agent.saved.map((id) => `<#${id}>`).join(', ')}.\nThe message.`,
      options: ['Post', 'Cancel'],
      buttons: { digest: digest(agent.saved), change: true },
      channels: all.map((id) => ({ id, selected: agent.saved.includes(id) })),
    });
    const closed = () => Response.json({ error: 'question_closed' }, { status: 409 });
    const last = (path: string) =>
      calls.findLast((c) => c.path === path)?.body as Record<string, unknown>;
    const gate = (path: string, answer: () => Response) =>
      responses.set(path, () =>
        !agent.open
          ? closed()
          : last(path).userId === 'U1'
            ? answer()
            : Response.json({ error: 'thread_owner_required' }, { status: 409 }),
      );
    gate('/agents/thread', () =>
      Response.json({
        runId: QUESTION_RUN,
        owner: 'owner',
        autoReplies: false,
        requester: true,
        requesterId: 'U1',
        question: 'call-1',
      }),
    );
    gate('/agents/cross-post/channels', () => Response.json(view()));
    gate('/agents/cross-post/save', () => {
      agent.saved = all.filter((id) =>
        (last('/agents/cross-post/save').selected as string[]).includes(id),
      );
      return Response.json(view());
    });
    responses.set('/agents/resume', () => {
      if (!agent.open) return closed();
      const { answer, channels } = last('/agents/resume');
      if (answer === 'Post' && channels !== digest(agent.saved))
        return Response.json({ error: 'cross_post_card_changed' }, { status: 409 });
      agent.open = false;
      return Response.json({ ok: true });
    });
    const press = (action: { action_id: string; value: string }, user = 'U1', ack = vi.fn()) =>
      interact(
        {
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: user },
          channel: { id: 'C1' },
          container: { message_ts: TS, thread_ts: ROOT_TS },
          trigger_id: 'trigger',
          message: {
            thread_ts: ROOT_TS,
            text: 'card',
            blocks: [
              { type: 'markdown', text: 'card' },
              { type: 'actions', block_id: 'call-1', elements: [] },
            ],
          },
          actions: [{ ...action, block_id: 'call-1' }],
        },
        ack,
      );
    const change = (user?: string) =>
      press({ action_id: CHANGE_CHANNELS_ACTION, value: QUESTION_RUN }, user);
    const answer = (label: string, shown: string[] | undefined = agent.saved, user?: string) =>
      press(
        {
          action_id: `${QUESTION_ACTION}:0${shown.length ? `:${digest(shown)}` : ''}`,
          value: `${QUESTION_RUN}:${label}`,
        },
        user,
      );
    /** Submits the window with a selection per group, as Slack sends it. */
    const submit = async (
      selected: string[],
      { user = 'U1', values, ack = vi.fn() }: { user?: string; values?: unknown; ack?: Mock } = {},
    ) => {
      await interact(
        {
          type: 'view_submission',
          team: { id: 'T1' },
          user: { id: user },
          view: {
            callback_id: 'cross_post_channels_window',
            private_metadata: JSON.stringify({
              ...CARD,
              channel: 'C1',
              rootTs: ROOT_TS,
              ts: TS,
              channels: all,
            }),
            state: {
              values: values ?? {
                channels_0: {
                  value: {
                    type: 'checkboxes',
                    selected_options: selected.map((value) => ({
                      text: { type: 'mrkdwn', text: `<#${value}>`, verbatim: false },
                      value,
                    })),
                  },
                },
              },
            },
          },
        },
        ack,
      );
      return ack;
    };
    const count = (path: string) => calls.filter((c) => c.path === path).length;
    const buttons = () =>
      (
        update.mock.lastCall![0].blocks as Array<{
          type: string;
          elements: Array<{ action_id: string; text: { text: string } }>;
        }>
      ).find((block) => block.type === 'actions')?.elements;
    return { ...base, agent, digest, change, answer, submit, count, buttons };
  }
  const error = (text: RegExp) => ({
    response_action: 'errors',
    errors: { channels_0: expect.stringMatching(text) },
  });

  it('opens the window with the saved channels ticked, for the requester only', async () => {
    const { agent, change, open, postEphemeral, calls } = await cardSetup();
    agent.saved = ['C0A', 'C0C'];
    await change('U2');
    expect(open).not.toHaveBeenCalled();
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        user: 'U2',
        text: 'Only the person who asked can answer this question.',
      }),
    );
    await change();
    expect(open).toHaveBeenCalledOnce();
    const { trigger_id, view } = open.mock.calls[0]![0];
    expect(trigger_id).toBe('trigger');
    const [{ element }] = view.blocks;
    expect(element.options.map((o: { value: string }) => o.value)).toEqual(['C0A', 'C0B', 'C0C']);
    expect(element.initial_options.map((o: { value: string }) => o.value)).toEqual(['C0A', 'C0C']);
    // Opening, and closing without a save, answers nothing.
    expect(calls.some((c) => c.path === '/agents/resume')).toBe(false);
  });

  it('asks to press again when Slack no longer opens the window', async () => {
    const { change, open, postEphemeral } = await cardSetup();
    open.mockRejectedValueOnce(new Error('expired_trigger_id'));
    await change();
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: 'U1', text: expect.stringMatching(/Press Change channels/) }),
    );
  });

  it('saves the ticked channels, updates the card and then posts from its new button', async () => {
    const { submit, answer, update, buttons, digest, agent, calls } = await cardSetup();
    const ack = await submit(['C0A', 'C0C']);
    expect(ack).toHaveBeenCalledExactlyOnceWith();
    expect(calls.find((c) => c.path === '/agents/cross-post/save')?.body).toMatchObject({
      userId: 'U1',
      rootTs: ROOT_TS,
      pressed: CARD,
      selected: ['C0A', 'C0C'],
    });
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![0]).toMatchObject({ channel: 'C1', ts: TS });
    expect(JSON.stringify(update.mock.calls[0])).toContain('in 2 channels?** <#C0A>, <#C0C>');
    expect(buttons()!.map((b) => [b.text.text, b.action_id])).toEqual([
      ['Post', `${QUESTION_ACTION}:0:${digest(['C0A', 'C0C'])}`],
      ['Change channels', CHANGE_CHANNELS_ACTION],
      ['Cancel', `${QUESTION_ACTION}:1:${digest(['C0A', 'C0C'])}`],
    ]);
    await answer('Post');
    expect(agent.open).toBe(false);
    expect(buttons()).toBeUndefined();
    expect(JSON.stringify(update.mock.lastCall)).toContain('✓ Post');
  });

  it('keeps the window open and saves nothing without a tick or with an incomplete selection', async () => {
    const { submit, count, update } = await cardSetup();
    expect(await submit([])).toHaveBeenCalledExactlyOnceWith(error(/at least one channel/));
    for (const values of [
      {},
      { channels_0: {} },
      { channels_0: { value: { selected_options: [{ value: 'C0FOREIGN' }] } } },
    ])
      expect(await submit([], { values })).toHaveBeenCalledExactlyOnceWith(
        error(/nothing was saved/),
      );
    expect(count('/agents/cross-post/save')).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('says in the window that the card is closed, someone else’s, or the bot is busy', async () => {
    const { submit, agent, responses, update } = await cardSetup();
    expect(await submit(['C0A'], { user: 'U2' })).toHaveBeenCalledExactlyOnceWith(
      error(/Only the person/),
    );
    responses.set('/agents/cross-post/save', () =>
      Response.json({ error: 'task_busy' }, { status: 409 }),
    );
    expect(await submit(['C0A'])).toHaveBeenCalledExactlyOnceWith(error(/busy/));
    agent.open = false;
    responses.set('/agents/cross-post/save', () =>
      Response.json({ error: 'question_closed' }, { status: 409 }),
    );
    expect(await submit(['C0A'])).toHaveBeenCalledExactlyOnceWith(error(/closed/));
    expect(update).not.toHaveBeenCalled();
  });

  it('answers the window in time when a save takes long, and still updates the card', async () => {
    const { submit, responses, update } = await cardSetup();
    const save = responses.get('/agents/cross-post/save')!;
    const held = deferred<void>();
    responses.set('/agents/cross-post/save', async () => {
      await held.promise;
      return save();
    });
    const ack = vi.fn();
    const saving = submit(['C0A'], { ack });
    await vi.waitFor(() => expect(ack).toHaveBeenCalledOnce(), { timeout: 2900 });
    expect(ack).toHaveBeenCalledWith(error(/busy/));
    expect(update).not.toHaveBeenCalled();
    held.resolve();
    await saving;
    expect(ack).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it('tells the requester when the card could not be updated; its old Post then posts nothing', async () => {
    const { submit, answer, agent, update, postEphemeral, buttons, digest } = await cardSetup();
    update.mockRejectedValueOnce(new Error('msg_too_long'));
    expect(await submit(['C0B'])).toHaveBeenCalledExactlyOnceWith();
    expect(postEphemeral).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: 'U1', text: expect.stringMatching(/couldn’t update/) }),
    );
    for (const shown of [['C0A', 'C0B', 'C0C'], []]) {
      await answer('Post', shown);
      expect(agent.open).toBe(true);
      expect(buttons()![0]!.action_id).toBe(`${QUESTION_ACTION}:0:${digest(['C0B'])}`);
      expect(postEphemeral).toHaveBeenLastCalledWith(
        expect.objectContaining({ user: 'U1', text: expect.stringMatching(/press Post again/) }),
      );
    }
    await answer('Post');
    expect(agent.open).toBe(false);
  });

  it('gives every press on a closed card the notice, whichever button and person', async () => {
    const { change, answer, agent, postEphemeral, open, count } = await cardSetup();
    agent.open = false;
    await change();
    await answer('Post');
    await answer('Cancel');
    await answer('Post', agent.saved, 'U2');
    await change('U2');
    expect(postEphemeral.mock.calls.map(([notice]) => notice.user)).toEqual([
      'U1',
      'U1',
      'U1',
      'U2',
      'U2',
    ]);
    for (const [notice] of postEphemeral.mock.calls) expect(notice.text).toEqual(NO_LONGER);
    expect(open).not.toHaveBeenCalled();
    expect(count('/agents/resume')).toBe(0);
  });

  it('never brings the buttons back: a late card update comes before the answer’s', async () => {
    const { submit, answer, update, buttons, agent } = await cardSetup();
    const held = deferred<void>();
    update.mockImplementationOnce(async () => {
      await held.promise;
      return { ok: true };
    });
    const saving = submit(['C0A']);
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    const answering = answer('Cancel');
    await new Promise((done) => setTimeout(done, 50));
    const second = submit(['C0B']);
    await new Promise((done) => setTimeout(done, 50));
    expect(update).toHaveBeenCalledOnce();
    expect(agent.open).toBe(true);
    held.resolve();
    await Promise.all([saving, answering]);
    expect(await second).toHaveBeenCalledExactlyOnceWith(error(/closed/));
    expect(update).toHaveBeenCalledTimes(2);
    expect(buttons()).toBeUndefined();
  });

  it('shows the last of two saves in a row', async () => {
    const { submit, update, agent } = await cardSetup();
    await Promise.all([submit(['C0A']), submit(['C0A', 'C0B'])]);
    expect(agent.saved).toEqual(['C0A', 'C0B']);
    expect(update).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(update.mock.lastCall)).toContain('<#C0A>, <#C0B>');
  });
});
