import { createServer } from 'node:http';
import { createSlackClient } from '../src/slackclient.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelCommandHandler,
  CommandClient,
  configureModal,
  configureReply,
  CONFIGURE_CALLBACK,
  CONFIGURE_ACTION,
  CommandError,
  SEND_FEEDBACK_ACTION,
  FEEDBACK_FORM_CALLBACK,
  feedbackModal,
  splitPrompt,
  receiptBlocks,
} from '../src/channel-commands.js';
import {
  classifyChannelCommand,
  CROSS_POST_HELP,
} from '../../agent/src/contracts/channel-commands.js';
import type { Installation } from '../src/installations.js';
import { handleEnvelope } from '../src/receiver.js';
function setup() {
  const webClient = {
    chat: {
      postEphemeral: vi.fn().mockResolvedValue({ ok: true }),
      postMessage: vi.fn().mockResolvedValue({ ts: '1792940000.999999' }),
    },
    views: { open: vi.fn().mockResolvedValue({ ok: true }) },
    conversations: {
      members: vi.fn(async () => ({ ok: true, members: ['U1'], response_metadata: {} })),
      replies: vi.fn().mockResolvedValue({ messages: [] }),
      info: vi.fn().mockResolvedValue({ ok: true, channel: { is_member: true } }),
    },
  };
  const installation = {
    identity: {
      teamId: 'T1',
      installationId: 'UBOT',
      botUserId: 'UBOT',
      botId: 'B1',
      trustedBotSenders: [],
    },
    slack: { webClient, receiptWebClient: webClient },
  } as unknown as Installation;
  const client = new CommandClient('http://unused', 'synthetic', 'synthetic-adapter');
  const request = vi.spyOn(client, 'request');
  const handler = new ChannelCommandHandler(client, { get: () => installation }, vi.fn());
  const event = {
    type: 'app_mention',
    channel: 'C1',
    user: 'U1',
    ts: '1792940000.123456',
    text: '<@UBOT> !config',
  };
  return { handler, request, installation, event, webClient };
}
const draft = {
  session: 'session-id',
  channelName: 'general',
  model: null,
  effort: null,
  prompt: null,
  autoReplies: true,
  newThreads: false,
  keys: ['sonnet', 'opus'],
  labels: { sonnet: 'Claude Sonnet', opus: 'Claude Opus' },
  efforts: ['low', 'medium', 'high'],
  inheritedModel: 'opus',
  inheritedEffort: null,
};
describe('private Configure and deterministic routing', () => {
  type Block = {
    block_id?: string;
    type?: string;
    text?: { text: string };
    hint?: { text: string };
    element?: {
      initial_value?: string;
      options?: Array<{ value: string; text: { text: string } }>;
      initial_option?: { value: string };
    };
  };
  const blocksOf = (value: Parameters<typeof configureModal>[0]) =>
    (configureModal(value) as { blocks: Block[] }).blocks;
  it('offers triggers, model, effort and instructions with catalog labels and the inherited values', () => {
    const blocks = blocksOf(draft);
    expect(blocks.filter((b) => b.block_id).map((b) => b.block_id)).toEqual([
      'replies',
      'model',
      'effort',
      'part1',
      'part2',
    ]);
    const model = blocks.find((b) => b.block_id === 'model')!.element!;
    expect(model.options?.map((o) => o.text.text)).toEqual([
      'Workspace default (Claude Opus)',
      'Claude Sonnet',
      'Claude Opus',
    ]);
    expect(model.initial_option?.value).toBe('inherit');
    const effort = blocks.find((b) => b.block_id === 'effort')!.element!;
    expect(effort.options?.map((o) => o.value)).toEqual(['inherit', 'low', 'medium', 'high']);
    expect(effort.options?.[0]?.text.text).toBe('Workspace default (provider default)');
    expect(blocks.find((b) => b.block_id === 'part1')?.hint?.text).toContain(
      'workspace instructions first',
    );
    expect(blocks.find((b) => b.block_id === 'part1')?.element?.initial_value).toBeUndefined();
  });

  it('offers one coding model where the channel can code, and keeps separate ones read-only', () => {
    const one = blocksOf({
      ...draft,
      coding: { kind: 'one', value: 'opus', inherited: 'sonnet' },
    });
    const coding = one.find((b) => b.block_id === 'coding')!.element!;
    expect(coding.options?.[0]?.text.text).toBe('Default (Claude Sonnet)');
    expect(coding.initial_option?.value).toBe('opus');
    const split = blocksOf({
      ...draft,
      coding: { kind: 'split', planning: 'opus', coding: 'sonnet' },
    });
    expect(split.some((b) => b.block_id === 'coding')).toBe(false);
    expect(split.find((b) => b.type === 'section')?.text?.text).toBe(
      'Coding model: Claude Opus plans and Claude Sonnet carries out code changes. They are set separately in the full settings.',
    );
    expect(blocksOf(draft).some((b) => b.type === 'section')).toBe(false);
  });

  it('replies to !config with the summary, a warning only when needed, and the full settings link', () => {
    const reply = configureReply('grant-id', {
      text: 'In #general I answer mentions.',
      warning: '1 tool is not working: Jira',
      settingsUrl: 'https://settings.example.com/workspaces/T1/channels/C1/settings',
    });
    expect(reply.text).toBe('In #general I answer mentions.');
    expect(JSON.stringify(reply.blocks)).toContain('⚠ 1 tool is not working: Jira');
    const actions = reply.blocks.find((b) => (b as { type: string }).type === 'actions') as {
      elements: Array<{ action_id: string; value?: string; url?: string }>;
    };
    expect(actions.elements).toEqual([
      expect.objectContaining({ action_id: CONFIGURE_ACTION, value: 'grant-id', style: 'primary' }),
      expect.objectContaining({
        url: 'https://settings.example.com/workspaces/T1/channels/C1/settings',
      }),
    ]);
    const plainReply = configureReply('grant-id', {
      text: 'Here I answer mentions.',
      warning: null,
      settingsUrl: null,
    });
    expect(JSON.stringify(plainReply.blocks)).not.toContain('⚠');
    expect(JSON.stringify(plainReply.blocks)).not.toContain('"url"');
  });

  it('shows "Automatic thread replies" checked by default and unchecked when saved off', () => {
    type Modal = {
      blocks: Array<{
        block_id?: string;
        label?: { text: string };
        element?: {
          type?: string;
          options?: Array<{ value: string; description?: { text: string } }>;
          initial_options?: Array<{ value: string }>;
        };
      }>;
    };
    const on = (configureModal(draft) as Modal).blocks.find((b) => b.block_id === 'replies')!;
    expect(on.label?.text).toBe('When I answer');
    expect(on.element?.type).toBe('checkboxes');
    expect(on.element?.initial_options?.map((o) => o.value)).toEqual(['on']);
    expect(on.element?.options?.map((o) => o.value)).toEqual(['on', 'new_threads']);
    const off = (configureModal({ ...draft, autoReplies: false }) as Modal).blocks.find(
      (b) => b.block_id === 'replies',
    )!;
    expect(off.element?.initial_options).toBeUndefined();
    const both = (configureModal({ ...draft, newThreads: true }) as Modal).blocks.find(
      (b) => b.block_id === 'replies',
    )!;
    expect(both.element?.initial_options?.map((o) => o.value)).toEqual(['on', 'new_threads']);
  });

  it('regression: stays within Slack view limits (views.open refuses the whole modal otherwise)', () => {
    // Found live 2026-10-28: a 239-character option description made every
    // "Configure channel" click fail with "Could not open configuration in time".
    const texts: Array<{ where: string; text: string; max: number }> = [];
    const walk = (node: unknown, where: string): void => {
      if (Array.isArray(node)) return node.forEach((child, i) => walk(child, `${where}/${i}`));
      if (node === null || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      for (const [key, value] of Object.entries(record)) {
        const path = `${where}/${key}`;
        const text = (value as { text?: unknown } | null)?.text;
        if (typeof text === 'string') {
          // Slack Block Kit limits (plain_text objects).
          const max =
            key === 'description'
              ? 75
              : key === 'label'
                ? 2000
                : key === 'title' || key === 'submit' || key === 'close'
                  ? 24
                  : path.includes('/options/') && key === 'text'
                    ? 75
                    : 3000;
          texts.push({ where: path, text, max });
        }
        walk(value, path);
      }
    };
    const long = 'L'.repeat(48);
    for (const autoReplies of [true, false])
      walk(
        configureModal({
          ...draft,
          autoReplies,
          newThreads: autoReplies,
          prompt: 'p'.repeat(4000),
          keys: ['sonnet', 'opus'],
          labels: { sonnet: long, opus: long },
          model: 'retired',
          coding: autoReplies
            ? { kind: 'one', value: 'retired', inherited: 'opus' }
            : { kind: 'split', planning: 'opus', coding: 'sonnet' },
        }),
        '',
      );
    const over = texts
      .filter((t) => t.text.length > t.max)
      .map((t) => `${t.where} ${t.text.length}>${t.max}`);
    expect(over).toEqual([]);
    expect(texts.some((t) => t.where.endsWith('/description'))).toBe(true);
  });

  it('acknowledges only after the durable grant, then posts only to its requester without a top-level thread_ts', async () => {
    const { handler, request, installation, event, webClient } = setup();
    const ack = vi.fn();
    request.mockImplementation(async () => {
      expect(ack).not.toHaveBeenCalled();
      return { kind: 'configure', grant: 'grant-id' };
    });
    await handler.mention(event, 'Ev1', installation, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(webClient.chat.postMessage).not.toHaveBeenCalled();
    expect(webClient.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', user: 'U1' }),
    );
    expect(webClient.chat.postEphemeral.mock.calls[0]?.[0]?.thread_ts).toBeUndefined();
  });
  it('retains bot filtering before command routing', async () => {
    const { installation, event } = setup();
    const command = vi.fn();
    for (const bot_id of ['B1', 'BOTHER'])
      await handleEnvelope(
        {
          type: 'events_api',
          ack: vi.fn(),
          body: { type: 'event_callback', team_id: 'T1', event: { ...event, bot_id } },
        },
        {
          appToken: 'fake',
          installations: { get: () => installation },
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          intake: vi.fn(),
          command,
        },
      );
    expect(command).not.toHaveBeenCalled();
  });
  it('opens only from ephemeral containers and stores only the opaque session in metadata', async () => {
    const { handler, request, installation, webClient } = setup();
    request.mockResolvedValue(draft);
    const ack = vi.fn();
    const body = {
      type: 'block_actions',
      team: { id: 'T1' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: { is_ephemeral: true, channel_id: 'C1' },
      trigger_id: 'trigger',
      actions: [{ action_id: CONFIGURE_ACTION, value: 'grant' }],
    };
    await handler.interaction({ type: 'interactive', ack, body }, installation);
    expect(request).toHaveBeenCalledWith(
      'open',
      { teamId: 'T1', channelId: 'C1', userId: 'U1', grant: 'grant' },
      1500,
    );
    expect(webClient.views.open.mock.calls[0]?.[0]?.view.private_metadata).toBe('session-id');
    request.mockClear();
    await handler.interaction(
      {
        type: 'interactive',
        ack,
        body: { ...body, container: { is_ephemeral: false, channel_id: 'C1' } },
      },
      installation,
    );
    expect(request).not.toHaveBeenCalled();
  });
  it('regression: a Slack refusal of the form is reported truthfully and logged by code', async () => {
    const { installation, webClient } = setup();
    const warn = vi.fn();
    const handler = new ChannelCommandHandler(
      new CommandClient('http://unused', 'synthetic', 'synthetic-adapter'),
      { get: () => installation },
      warn,
    );
    vi.spyOn((handler as unknown as { client: CommandClient }).client, 'request').mockResolvedValue(
      draft,
    );
    webClient.views.open.mockRejectedValue(
      Object.assign(new Error('An API error occurred: invalid_arguments'), {
        code: 'slack_webapi_platform_error',
        data: { ok: false, error: 'invalid_arguments' },
      }),
    );
    const ack = vi.fn();
    await handler.interaction(
      {
        type: 'interactive',
        ack,
        body: {
          type: 'block_actions',
          team: { id: 'T1' },
          user: { id: 'U1' },
          channel: { id: 'C1' },
          container: { is_ephemeral: true, channel_id: 'C1' },
          trigger_id: 'trigger',
          actions: [{ action_id: CONFIGURE_ACTION, value: 'grant' }],
        },
      },
      installation,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(webClient.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Slack refused the configuration form. Nothing was changed; please report this to the operator.',
      }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('views.open failed (definite'));
  });
  it('joins prompt parts exactly, waits for save, and reports unknown outcomes inline', async () => {
    const { handler, request, installation } = setup();
    const ack = vi.fn();
    const body = {
      type: 'view_submission',
      team: { id: 'T1' },
      user: { id: 'U1' },
      view: {
        callback_id: CONFIGURE_CALLBACK,
        private_metadata: 'session',
        state: {
          values: {
            model: { value: { selected_option: { value: 'inherit' } } },
            part1: { value: { value: 'first ' } },
            part2: { value: { value: '\nsecond' } },
          },
        },
      },
    };
    request.mockImplementation(async () => {
      expect(ack).not.toHaveBeenCalled();
      return { changed: true };
    });
    await handler.interaction({ type: 'interactive', ack, body }, installation);
    expect(ack).toHaveBeenCalledWith();
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      model: null,
      part1: 'first ',
      part2: '\nsecond',
      // No checkbox selected: both settings are saved off.
      autoReplies: false,
      newThreads: false,
    });
    request.mockRejectedValue(new Error('timeout'));
    ack.mockClear();
    await handler.interaction({ type: 'interactive', ack, body }, installation);
    expect(ack).toHaveBeenCalledWith({
      response_action: 'errors',
      errors: { part1: expect.stringContaining('Save outcome unknown') },
    });
  });
  it('leaves submissions of other views unhandled', async () => {
    const { handler, request, installation } = setup();
    expect(
      await handler.interaction(
        {
          type: 'interactive',
          ack: vi.fn(),
          body: { type: 'view_submission', view: { callback_id: 'other' } },
        },
        installation,
      ),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
  it('round-trips the full prompt including a surrogate pair at the split', () => {
    for (const text of [
      'a'.repeat(3001),
      'a'.repeat(4000),
      'a'.repeat(2999) + '😀' + '\n ' + 'b'.repeat(998),
    ]) {
      const [a, b] = splitPrompt(text);
      expect(a.length).toBeLessThanOrEqual(3000);
      expect(b.length).toBeLessThanOrEqual(3000);
      expect(a + b).toBe(text);
      expect(a.endsWith('\ud83d')).toBe(false);
      const modal = configureModal({ ...draft, prompt: text }) as {
        blocks: Array<{ block_id?: string; element?: { initial_value?: string } }>;
      };
      expect(
        (modal.blocks.find((b) => b.block_id === 'part1')?.element?.initial_value ?? '') +
          (modal.blocks.find((b) => b.block_id === 'part2')?.element?.initial_value ?? ''),
      ).toBe(text);
    }
  });
});
describe('written feedback', () => {
  type Modal = {
    callback_id: string;
    private_metadata: string;
    title: { text: string };
    blocks: Array<{
      block_id?: string;
      text?: { text: string };
      element?: { initial_value?: string; max_length?: number; multiline?: boolean };
    }>;
  };
  const click = (container: Record<string, unknown>) => ({
    type: 'block_actions',
    team: { id: 'T1' },
    user: { id: 'U1' },
    channel: { id: 'C1' },
    container: { is_ephemeral: true, channel_id: 'C1', ...container },
    trigger_id: 'trigger',
    actions: [{ action_id: SEND_FEEDBACK_ACTION, value: 'grant-id' }],
  });
  const submission = (text: string) => ({
    type: 'view_submission',
    team: { id: 'T1' },
    user: { id: 'U1' },
    view: {
      callback_id: FEEDBACK_FORM_CALLBACK,
      private_metadata: 'grant-id',
      state: { values: { feedback: { value: { value: text } } } },
    },
  });

  it('answers !feedback with a private Send feedback button in the thread', async () => {
    const { handler, request, installation, event, webClient } = setup();
    const ack = vi.fn();
    request.mockImplementation(async () => {
      expect(ack).not.toHaveBeenCalled();
      return { kind: 'feedback', grant: 'grant-id' };
    });
    await handler.mention(
      { ...event, text: '<@UBOT> !feedback slow answers', thread_ts: '1792940000.000001' },
      'Ev1',
      installation,
      ack,
    );
    expect(request.mock.calls[0]?.[0]).toBe('execute');
    expect(ack).toHaveBeenCalledOnce();
    expect(webClient.chat.postMessage).not.toHaveBeenCalled();
    const sent = webClient.chat.postEphemeral.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ channel: 'C1', user: 'U1', thread_ts: '1792940000.000001' });
    expect(sent.blocks[0].elements[0]).toMatchObject({
      action_id: SEND_FEEDBACK_ACTION,
      value: 'grant-id',
      text: { text: 'Send feedback' },
    });
  });

  describe('a message longer than the command limit', () => {
    const attribution = '\n*Sent using* <@UAPP|Claude>';
    // What the adapter sends, and the draft the admin reads from it.
    const sendLong = async (text: string) => {
      const { handler, request, installation, event } = setup();
      request.mockResolvedValue({ kind: 'feedback', grant: 'grant-id' });
      await handler.mention({ ...event, text }, 'Ev1', installation, vi.fn());
      const sent = (request.mock.calls[0]?.[1] as { text: string }).text;
      expect(sent.length).toBeLessThanOrEqual(16000);
      const read = classifyChannelCommand(sent, 'UBOT');
      expect(read).toMatchObject({ kind: 'feedback' });
      return { sent, draft: (read as { text: string }).text };
    };
    const room = 16000 - '<@UBOT> !feedback '.length - ' Sent using <@UBOT>'.length;

    it('sends a message at the limit unchanged, attribution included', async () => {
      const atLimit = '<@UBOT> !feedback '.padEnd(15979, 'x') + ' *Sent using* <@UAPP>';
      expect(atLimit).toHaveLength(16000);
      const { sent, draft } = await sendLong(atLimit);
      expect(sent).toBe(atLimit);
      expect(draft).toBe('x'.repeat(15979 - 18));
    });

    it('cuts the draft, without a fragment of the app attribution', async () => {
      const { draft } = await sendLong('<@UBOT> !feedback ' + 'x'.repeat(17000) + attribution);
      expect(draft).toBe('x'.repeat(room));
    });

    it('keeps a carriage return at the end of the draft', async () => {
      const pad = `<@UBOT>${' '.repeat(16000)}`;
      expect((await sendLong(`${pad}!feedback hello\r`)).draft).toBe('hello\r');
      // The cut splits a CRLF.
      const split = 'x'.repeat(room - 1) + '\r\n' + 'y'.repeat(100);
      expect((await sendLong(`<@UBOT> !feedback ${split}`)).draft).toBe(split.slice(0, room));
    });

    it('keeps whitespace at the end of the cut draft', async () => {
      const ending = 'x'.repeat(room - 4) + ' \t\n ';
      const { draft } = await sendLong(`<@UBOT> !feedback ${ending}${'y'.repeat(100)}`);
      expect(draft).toBe(ending);
    });

    it('reads a draft that is only whitespace, before or after the cut, as no draft', async () => {
      expect((await sendLong(`<@UBOT>${' '.repeat(16000)}!feedback${attribution}`)).draft).toBe('');
      expect((await sendLong(`<@UBOT> !feedback ${' '.repeat(16000)}x`)).draft).toBe('');
    });

    it('drops a lone surrogate half at the cut', async () => {
      const text = '<@UBOT> !feedback ' + 'x'.repeat(room - 1) + '😀' + 'y'.repeat(100);
      const { draft } = await sendLong(text);
      expect(draft).toBe('x'.repeat(room - 1));
    });

    it('keeps text the person wrote that looks like an attribution', async () => {
      const literal = ' *Sent using* <@UAPP>';
      // Whitespace before the command is not part of the draft and is not sent.
      const spaced = `<@UBOT>${' '.repeat(16000)}!feedback slow answers${literal} more`;
      expect(spaced.length).toBeGreaterThan(16000);
      expect((await sendLong(spaced + attribution)).draft).toBe(`slow answers${literal} more`);
      // At the very end of the cut draft, followed by whitespace with CRLF.
      const ending = 'x'.repeat(room - literal.length) + literal;
      const cut = `<@UBOT> !feedback ${ending}\r\n  ${'y'.repeat(100)}`;
      expect(cut.length).toBeGreaterThan(16000);
      expect((await sendLong(cut)).draft).toBe(ending);
      // A literal right before the app's own attribution, in a short draft.
      const short = `<@UBOT>${' '.repeat(16000)}!feedback slow answers${literal}${attribution}`;
      expect((await sendLong(short)).draft).toBe(`slow answers${literal}`);
      // Two attributions: only the app's own last one goes.
      const twice = 'x'.repeat(16000) + literal;
      expect((await sendLong(`<@UBOT> !feedback ${twice}${attribution}`)).draft).toBe(
        twice.slice(0, room),
      );
    });
  });

  it('opens the prefilled form only from the private entry in its channel', async () => {
    const { handler, request, installation, webClient } = setup();
    request.mockResolvedValue({ grant: 'grant-id', draft: 'slow answers' });
    const ack = vi.fn();
    expect(
      await handler.interaction({ type: 'interactive', ack, body: click({}) }, installation),
    ).toBe(true);
    expect(request).toHaveBeenCalledWith(
      'feedback-open',
      { teamId: 'T1', channelId: 'C1', userId: 'U1', grant: 'grant-id' },
      1500,
    );
    expect(ack).toHaveBeenCalledOnce();
    const view = webClient.views.open.mock.calls[0]?.[0]?.view as Modal;
    expect(view.callback_id).toBe(FEEDBACK_FORM_CALLBACK);
    expect(view.private_metadata).toBe('grant-id');
    expect(view.blocks.find((b) => b.block_id === 'feedback')?.element?.initial_value).toBe(
      'slow answers',
    );
    request.mockClear();
    for (const container of [{ is_ephemeral: false }, { channel_id: 'C2' }])
      await handler.interaction({ type: 'interactive', ack, body: click(container) }, installation);
    expect(request).not.toHaveBeenCalled();
  });

  it('tells the requester privately when the entry expired', async () => {
    const { handler, request, installation, webClient } = setup();
    request.mockRejectedValue(
      new CommandError(403, 'This feedback entry expired; send `!feedback` again.'),
    );
    const ack = vi.fn();
    await handler.interaction(
      { type: 'interactive', ack, body: click({ thread_ts: '1792940000.000001' }) },
      installation,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(webClient.views.open).not.toHaveBeenCalled();
    expect(webClient.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'U1',
        thread_ts: '1792940000.000001',
        text: 'This feedback entry expired; send `!feedback` again.',
      }),
    );
  });

  it('cuts a long draft to Slack limits and says so; an empty draft leaves the field empty', () => {
    const long = feedbackModal({ grant: 'g', draft: 'x'.repeat(3500) }) as Modal;
    const field = long.blocks.find((b) => b.block_id === 'feedback')!;
    expect(field.element).toMatchObject({ max_length: 3000, multiline: true });
    expect(field.element?.initial_value).toHaveLength(3000);
    expect(long.blocks[0]?.text?.text).toContain('cut to 3,000 characters');
    expect(long.blocks[0]?.text?.text).toContain('your Slack user, this channel');
    expect(long.title.text.length).toBeLessThanOrEqual(24);
    const empty = feedbackModal({ grant: 'g', draft: '' }) as Modal;
    expect(
      empty.blocks.find((b) => b.block_id === 'feedback')?.element?.initial_value,
    ).toBeUndefined();
    expect(empty.blocks[0]?.text?.text).not.toContain('cut to');
  });

  it('sends the report, closes the form and thanks the sender privately where they asked', async () => {
    const { handler, request, installation, webClient } = setup();
    const ack = vi.fn();
    request.mockImplementation(async () => {
      expect(ack).not.toHaveBeenCalled();
      return { channelId: 'C1', threadTs: '1792940000.000001' };
    });
    await handler.interaction(
      { type: 'interactive', ack, body: submission('line one\nline two') },
      installation,
    );
    expect(request).toHaveBeenCalledWith(
      'feedback-report',
      expect.objectContaining({
        teamId: 'T1',
        userId: 'U1',
        grant: 'grant-id',
        text: 'line one\nline two',
        deadline: expect.any(Number),
      }),
      2200,
    );
    expect(ack).toHaveBeenCalledWith();
    expect(webClient.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'C1',
        user: 'U1',
        thread_ts: '1792940000.000001',
        text: 'Thanks, your feedback was sent.',
      }),
    );
  });

  it('keeps the form open with the refusal or an unknown outcome inline', async () => {
    const { handler, request, installation, webClient } = setup();
    const ack = vi.fn();
    request.mockRejectedValueOnce(new CommandError(400, 'Write your feedback first.'));
    await handler.interaction({ type: 'interactive', ack, body: submission(' ') }, installation);
    expect(ack).toHaveBeenCalledWith({
      response_action: 'errors',
      errors: { feedback: 'Write your feedback first.' },
    });
    request.mockRejectedValueOnce(new Error('timeout'));
    await handler.interaction({ type: 'interactive', ack, body: submission('x') }, installation);
    expect(ack).toHaveBeenLastCalledWith({
      response_action: 'errors',
      errors: { feedback: expect.stringContaining('stored only once') },
    });
    request.mockRejectedValueOnce(new CommandError(500, 'database is locked'));
    await handler.interaction({ type: 'interactive', ack, body: submission('x') }, installation);
    expect(ack).toHaveBeenLastCalledWith({
      response_action: 'errors',
      errors: { feedback: expect.stringContaining('stored only once') },
    });
    expect(webClient.chat.postEphemeral).not.toHaveBeenCalled();
  });

  it('shows an upstream failure on open as a retry hint, not its message', async () => {
    const { handler, request, installation, webClient } = setup();
    request.mockRejectedValue(new CommandError(502, 'upstream detail'));
    await handler.interaction({ type: 'interactive', ack: vi.fn(), body: click({}) }, installation);
    expect(webClient.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Could not open the feedback form in time; try the button again.',
      }),
    );
  });
});

describe('receipt reconciliation', () => {
  it('waits for the in-flight receipt attempt when stopping the adapter worker', async () => {
    const { handler, request } = setup();
    let release!: (value: null) => void;
    request.mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          release = resolve;
        }),
    );
    handler.start();
    let stopped = false;
    const closing = handler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release(null);
    await closing;
    expect(stopped).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  });
  it('polls for receipts every second until stopped', async () => {
    vi.useFakeTimers();
    try {
      const { handler, request } = setup();
      request.mockResolvedValue(null);
      handler.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledTimes(2);
      await handler.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('posts no receipt in a channel the bot was removed from (KAU-391)', async () => {
    const { handler, request, webClient, installation } = setup();
    // The membership read goes through the bounded receipt transport too.
    const unbounded = vi.fn();
    installation.slack.webClient = {
      ...webClient,
      conversations: { ...webClient.conversations, info: unbounded },
    } as never;
    request
      .mockResolvedValueOnce({
        id: 'op:0',
        teamId: 'T1',
        channelId: 'C1',
        threadTs: '1792940000.123456',
        body: 'text',
        reconcile: false,
        lease: 'lease',
      })
      .mockResolvedValue({ ok: true });
    webClient.conversations.info.mockResolvedValue({ ok: true, channel: { is_member: false } });
    await handler.deliverOne();
    expect(webClient.conversations.info).toHaveBeenCalledWith({ channel: 'C1' });
    expect(unbounded).not.toHaveBeenCalled();
    expect(webClient.chat.postMessage).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([route]) => route)).toEqual([
      'claim-receipt',
      'authorize-receipt',
    ]);
  });
  it('reconciles a possibly posted receipt before any repost', async () => {
    const { handler, request, webClient } = setup();
    request
      .mockResolvedValueOnce({
        id: 'op:0',
        teamId: 'T1',
        channelId: 'C1',
        threadTs: '1792940000.123456',
        body: 'text',
        reconcile: true,
        lease: 'lease',
      })
      .mockResolvedValue({ ok: true });
    webClient.conversations.replies.mockResolvedValue({
      messages: [
        {
          ts: '1792940000.999999',
          user: 'UBOT',
          metadata: {
            event_type: 'support_agent_command_receipt',
            event_payload: { receiptId: 'op:0' },
          },
        },
      ],
    });
    await handler.deliverOne();
    expect(webClient.chat.postMessage).not.toHaveBeenCalled();
    expect(request).toHaveBeenLastCalledWith('report-receipt', {
      id: 'op:0',
      lease: 'lease',
      state: 'delivered',
      ts: '1792940000.999999',
    });
  });
  it('never reposts after an incomplete history search', async () => {
    const { handler, request, webClient } = setup();
    request
      .mockResolvedValueOnce({
        id: 'op:0',
        teamId: 'T1',
        channelId: 'C1',
        threadTs: '1792940000.123456',
        body: 'text',
        reconcile: true,
        lease: 'lease',
      })
      .mockResolvedValue({ ok: true });
    webClient.conversations.replies.mockResolvedValue({ messages: [], is_limited: true });
    await handler.deliverOne();
    expect(webClient.chat.postMessage).not.toHaveBeenCalled();
    expect(request).toHaveBeenLastCalledWith(
      'report-receipt',
      expect.objectContaining({ state: 'uncertain' }),
    );
  });
  it('renders literal notes as plain text and marks receipts as non-answer metadata', async () => {
    const { handler, request, webClient } = setup();
    request
      .mockResolvedValueOnce({
        id: 'op:0',
        teamId: 'T1',
        channelId: 'C1',
        threadTs: '1792940000.123456',
        body: '<!channel> <@U1>',
        reconcile: false,
        lease: 'lease',
      })
      .mockResolvedValue({ ok: true });
    await handler.deliverOne();
    expect(webClient.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Channel command receipt.',
        parse: 'none',
        unfurl_links: false,
        blocks: [
          { type: 'section', text: { type: 'plain_text', emoji: false, text: '<!channel> <@U1>' } },
        ],
        metadata: {
          event_type: 'support_agent_command_receipt',
          event_payload: { receiptId: 'op:0' },
        },
      }),
    );
  });
});

it('does not retry an accepted receipt whose HTTP response was lost; reconciles it next time', async () => {
  let posts = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith('chat.postMessage')) {
      posts++;
      req.resume();
      req.on('end', () => req.socket.destroy());
    } else if (req.url?.endsWith('conversations.info')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, channel: { id: 'C1', is_member: true } }));
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ok: true,
          messages: [
            {
              ts: '1792940000.999999',
              user: 'UBOT',
              metadata: {
                event_type: 'support_agent_command_receipt',
                event_payload: { receiptId: 'op:0' },
              },
            },
          ],
        }),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  try {
    const { handler, request, installation } = setup();
    installation.slack.receiptWebClient = createSlackClient('synthetic', {
      slackApiUrl: `http://127.0.0.1:${address.port}/`,
      timeoutMs: 5_000,
    });
    let reconcile = false;
    request.mockImplementation(async (route) =>
      route === 'claim-receipt'
        ? {
            id: 'op:0',
            teamId: 'T1',
            channelId: 'C1',
            threadTs: '1792940000.123456',
            body: 'text',
            reconcile,
            lease: 'lease',
          }
        : { ok: true },
    );
    await handler.deliverOne();
    expect(posts).toBe(1);
    expect(request).toHaveBeenLastCalledWith(
      'report-receipt',
      expect.objectContaining({ state: 'uncertain' }),
    );
    reconcile = true;
    await handler.deliverOne();
    expect(posts).toBe(1);
    expect(request).toHaveBeenLastCalledWith(
      'report-receipt',
      expect.objectContaining({ state: 'delivered' }),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
it('holds a receipt when authorization is revoked during reconciliation', async () => {
  const { handler, request, webClient } = setup();
  request
    .mockResolvedValueOnce({
      id: 'op:0',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '1792940000.123456',
      body: 'text',
      reconcile: true,
      lease: 'lease',
    })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false });
  await handler.deliverOne();
  expect(webClient.conversations.replies).toHaveBeenCalledOnce();
  expect(webClient.chat.postMessage).not.toHaveBeenCalled();
});

it('honors history reconciliation rate-limit delays beyond the default receipt backoff', async () => {
  const { handler, request, webClient } = setup();
  request
    .mockResolvedValueOnce({
      id: 'op:0',
      teamId: 'T1',
      channelId: 'C1',
      threadTs: '1792940000.123456',
      body: 'text',
      reconcile: true,
      lease: 'lease',
    })
    .mockResolvedValue({ ok: true });
  webClient.conversations.replies.mockRejectedValue({
    code: 'slack_webapi_rate_limited_error',
    retryAfter: 120,
  });
  await handler.deliverOne();
  expect(webClient.chat.postMessage).not.toHaveBeenCalled();
  expect(request).toHaveBeenLastCalledWith(
    'report-receipt',
    expect.objectContaining({ state: 'uncertain', retryAfterMs: 120000 }),
  );
});

it('renders memory lists as wrapped native tables with literal cells', () => {
  const blocks = receiptBlocks({
    body: 'Channel memory · revision 1 · page 1/1',
    table: { rows: [['#1', '<!channel> *literal*\nsecond line', '2026-10-25 20:58 UTC\nAlex']] },
  });
  expect(blocks[1]).toEqual({
    type: 'table',
    column_settings: [{ is_wrapped: false }, { is_wrapped: true }, { is_wrapped: true }],
    rows: [
      ['ID', 'Note', 'Last confirmed'].map((text) => ({ type: 'raw_text', text })),
      ['#1', '<!channel> *literal*\nsecond line', '2026-10-25 20:58 UTC\nAlex'].map((text) => ({
        type: 'raw_text',
        text,
      })),
    ],
  });
  expect(receiptBlocks({ body: 'No saved notes.', table: { rows: [] } })).toHaveLength(1);
});

it('shows who made a change as the only mention, and the rest literally', () => {
  const note = 'saved note #1 (revision 1).\n<!channel> <@U2> *literal* :tada:';
  expect(receiptBlocks({ body: note, actor: 'U1' })).toEqual([
    {
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_section',
          elements: [
            { type: 'user', user_id: 'U1' },
            { type: 'text', text: ` ${note}` },
          ],
        },
      ],
    },
  ]);
  const listed = receiptBlocks({
    body: 'Channel memory',
    table: { rows: [['#1', '<@U2>', '2026-10-25 20:58 UTC', 'U1']] },
  });
  expect((listed[1] as { rows: unknown[] }).rows[1]).toEqual([
    { type: 'raw_text', text: '#1' },
    { type: 'raw_text', text: '<@U2>' },
    {
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_section',
          elements: [
            { type: 'text', text: '2026-10-25 20:58 UTC\n' },
            { type: 'user', user_id: 'U1' },
          ],
        },
      ],
    },
  ]);
});

it('renders the help reply as formatted sections with escaped labels and a settings link', () => {
  const blocks = receiptBlocks({
    body: 'Tools here: GitLab.',
    help: {
      tools: ['GitLab', '<!channel> & <@U1>'],
      missing: ['Datadog'],
      examples: ['Why did this pipeline fail?'],
      settingsUrl: 'https://settings.example.com/workspaces/T1/channels/C1/tools',
    },
  });
  const text = JSON.stringify(blocks);
  expect(blocks.every((b) => b.type === 'section' || b.type === 'context')).toBe(true);
  expect(text).toContain('*Tools here*');
  expect(text).toContain('GitLab · &lt;!channel&gt; &amp; &lt;@U1&gt;');
  expect(text).not.toContain('<!channel>');
  expect(text).toContain('*Not available here*');
  expect(text).toContain(
    '<https://settings.example.com/workspaces/T1/channels/C1/tools|channel settings>',
  );
  expect(text).toContain('• Why did this pipeline fail?');
  expect(text).toContain('`!config`');
  const empty = JSON.stringify(
    receiptBlocks({ body: 'x', help: { tools: [], missing: [], examples: ['Q?'] } }),
  );
  expect(empty).toContain('_None yet._');
  const long = receiptBlocks({
    body: 'x',
    help: {
      tools: Array.from({ length: 26 }, () => '&'.repeat(80)),
      missing: [],
      examples: ['Q?'],
    },
  }) as Array<{ type: string; text?: { text: string } }>;
  const sections = long.filter((b) => b.text?.text.includes('&amp;'));
  expect(sections.length).toBeGreaterThan(1);
  expect(sections.every((b) => b.text!.text.length <= 3000)).toBe(true);
  expect(sections.map((b) => b.text!.text.match(/&amp;/g)!.length).reduce((x, y) => x + y)).toBe(
    26 * 80,
  );
  expect(empty).not.toContain('Not available here');
  expect(empty).not.toContain('another public channel');
  const shared = JSON.stringify(
    receiptBlocks({
      body: 'x',
      help: { tools: [], missing: [], examples: ['Q?'], crossPost: true },
    }),
  );
  expect(shared).toContain(JSON.stringify(CROSS_POST_HELP).slice(1, -1));
});

describe('the help section of MCP servers that are off in the channel', () => {
  type Section = { type: string; text?: { type: string; text: string } };
  const base = { tools: ['GitLab'], missing: ['Datadog'], examples: ['Q?'] };
  const settingsUrl = 'https://settings.example.com/workspaces/T1/channels/C1/tools';
  const render = (offHere?: { open: string[]; adminOnly: string[] }, url?: string) =>
    receiptBlocks({
      body: 'x',
      help: { ...base, ...(url ? { settingsUrl: url } : {}), ...(offHere ? { offHere } : {}) },
    }) as Section[];
  const sectionOf = (blocks: Section[]) =>
    blocks.filter((block) => block.text?.text.startsWith('*In this workspace, off here*'));

  it('names each server under who can add it, after the missing tools', () => {
    const offHere = { open: ['Inventory data', 'Release notes'], adminOnly: ['Audit archive'] };
    const blocks = render(offHere, settingsUrl);
    const index = blocks.findIndex((b) => b.text?.text.startsWith('*Not available here*'));
    expect(blocks[index + 1]).toEqual({
      type: 'section',
      text: expect.objectContaining({
        type: 'mrkdwn',
        text: [
          '*In this workspace, off here*',
          'Channel members can add (not guests): Inventory data · Release notes',
          'An admin can add: Audit archive',
          `Add a server on the Tools tab in the <${settingsUrl}|channel settings>.`,
        ].join('\n'),
      }),
    });
    expect(sectionOf(render(offHere))[0]!.text!.text).toMatch(
      /\nAdd a server on the Tools tab in the channel settings\.$/,
    );
  });
  it('leaves out an empty line, and the section without any server', () => {
    const open = sectionOf(render({ open: ['Inventory data'], adminOnly: [] }))[0]!.text!.text;
    expect(open).toContain('Channel members can add');
    expect(open).not.toContain('An admin can add');
    const admin = sectionOf(render({ open: [], adminOnly: ['Audit archive'] }))[0]!.text!.text;
    expect(admin).not.toContain('Channel members can add');
    expect(admin).toContain('An admin can add: Audit archive');
    const before = render();
    expect(before.map((block) => block.text?.text.split('\n')[0])).toEqual([
      '*What I can do here*',
      '*Tools here*',
      '*Not available here*',
      '*Try asking*',
      undefined,
    ]);
    expect(render({ open: [], adminOnly: [] })).toEqual(before);
  });
  it('escapes labels, so that they mention nobody', () => {
    const { text } = sectionOf(render({ open: ['<!channel>'], adminOnly: ['<@U0123456789>'] }))[0]!
      .text!;
    expect(text).toContain('(not guests): &lt;!channel&gt;\n');
    expect(text).toContain('An admin can add: &lt;@U0123456789&gt;\n');
    expect(text).not.toMatch(/<[!@]/);
  });

  const many = (count: number, fill: string, prefix = '') =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}-`.padEnd(80, fill));
  it.each(
    ['x', '&'].flatMap((fill) =>
      [
        [200, 0],
        [0, 200],
        [100, 100],
        [199, 1],
        [1, 199],
      ].map(([open, admin]) => ({ fill, open: open!, admin: admin! })),
    ),
  )(
    'fits $open open and $admin admin-only labels of "$fill" in one section',
    ({ fill, open, admin }) => {
      const offHere = { open: many(open, fill, 'o'), adminOnly: many(admin, fill, 'a') };
      const sections = sectionOf(render(offHere, settingsUrl));
      expect(sections).toHaveLength(1);
      const { text } = sections[0]!.text!;
      expect(text.length).toBeLessThanOrEqual(3000);
      const lines = text.split('\n');
      expect(lines).toHaveLength(2 + Number(open > 0) + Number(admin > 0));
      let shownInAll = 0;
      for (const [intro, labels] of [
        ['Channel members can add (not guests): ', offHere.open],
        ['An admin can add: ', offHere.adminOnly],
      ] as const) {
        const line = lines.find((candidate) => candidate.startsWith(intro));
        expect(line !== undefined).toBe(labels.length > 0);
        if (!line) continue;
        const [, list, more] = /^(.*?)(?: and (\d+) more)?$/.exec(line.slice(intro.length))!;
        const shown = list!.split(' · ');
        // Whole labels in order, and the count covers exactly the rest.
        const escaped = labels.map((label) => label.replaceAll('&', '&amp;'));
        expect(shown).toEqual(escaped.slice(0, shown.length));
        expect(Number(more ?? 0)).toBe(labels.length - shown.length);
        shownInAll += shown.length;
      }
      // The room is used: one more label would not have fitted.
      const size = fill === '&' ? 390 : 80;
      expect(text.length + (lines.length - 2) * (size + 3)).toBeGreaterThan(3000);
      expect(shownInAll).toBeLessThan(200);
    },
  );

  const internal = { is_ext_shared: false, is_pending_ext_shared: false, is_org_shared: false };
  const deliver = async (flags: Record<string, unknown>) => {
    const { handler, request, webClient } = setup();
    webClient.conversations.info.mockResolvedValue({
      ok: true,
      channel: { is_member: true, ...flags },
    });
    request
      .mockResolvedValueOnce({
        id: 'op:0',
        teamId: 'T1',
        channelId: 'C1',
        threadTs: '1792940000.123456',
        body: 'text',
        help: { ...base, offHere: { open: ['Inventory data'], adminOnly: ['Audit archive'] } },
        reconcile: false,
        lease: 'lease',
      })
      .mockResolvedValue({ ok: true });
    await handler.deliverOne();
    expect(webClient.conversations.info).toHaveBeenCalledOnce();
    expect(webClient.chat.postMessage).toHaveBeenCalledOnce();
    return webClient.chat.postMessage.mock.calls[0]![0].blocks as Section[];
  };
  it('is posted in a channel that is not shared', async () => {
    expect(await deliver(internal)).toEqual(
      render({ open: ['Inventory data'], adminOnly: ['Audit archive'] }),
    );
  });
  it.each(
    Object.keys(internal).flatMap((flag) => [
      { flag, value: true },
      { flag, value: undefined },
    ]),
  )('is left out of a queued receipt when $flag is $value at delivery', async ({ flag, value }) => {
    const flags: Record<string, unknown> = { ...internal, [flag]: value };
    if (value === undefined) delete flags[flag];
    expect(await deliver(flags)).toEqual(render());
  });
});

it('never sends the admin credentials after a redirect', async () => {
  const seen: string[] = [];
  const elsewhere = createServer((req, res) => {
    seen.push(String(req.headers.authorization));
    res.end('{}');
  });
  const admin = createServer((_req, res) => {
    const { port } = elsewhere.address() as { port: number };
    res.writeHead(307, { location: `http://127.0.0.1:${port}/` }).end();
  });
  await Promise.all(
    [elsewhere, admin].map(
      (s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve)),
    ),
  );
  const { port } = admin.address() as { port: number };
  try {
    await expect(
      new CommandClient(`http://127.0.0.1:${port}`, 'synthetic', 'synthetic-adapter').request(
        'claim-receipt',
        {},
      ),
    ).rejects.toThrow();
    expect(seen).toEqual([]);
  } finally {
    await Promise.all([admin, elsewhere].map((s) => new Promise((resolve) => s.close(resolve))));
  }
});
