/** Deterministic commands and private Configure UI; no task/model admission. */
import {
  classifyChannelCommand,
  isThreadCommand,
  COMMAND_RECEIPT_TYPE,
  type CommandReceiptHelp,
  CROSS_POST_HELP,
  type CommandReceiptTable,
} from '../../agent/src/contracts/channel-commands.js';
import type { Installation, InstallationLookup } from './installations.js';
import { botInChannel } from './file-upload.js';
import type { MentionEvent } from './intake.js';
import type { EnvelopeArgs, JoinEvent } from './receiver.js';
import {
  fetchRepliesPage,
  mrkdwnEscape,
  openView,
  postEphemeral,
  SlackPostError,
} from './slackclient.js';
import { ChannelJoins } from './channel-joins.js';

export const CONFIGURE_ACTION = 'support_agent_configure_channel';
export const CONFIGURE_CALLBACK = 'support_agent_channel_settings';
export const OPEN_SETTINGS_ACTION = 'support_agent_open_channel_settings';
export const SEND_FEEDBACK_ACTION = 'support_agent_send_feedback';
export const FEEDBACK_FORM_CALLBACK = 'support_agent_feedback';
/** Slack's limit for a plain-text input, and the stored report's. */
const FEEDBACK_MAX = 3000;
interface FeedbackDraft {
  grant: string;
  draft: string;
}
interface Draft {
  session: string;
  channelName: string | null;
  model: string | null;
  effort: string | null;
  prompt: string | null;
  /** "Automatic thread replies" (default on). */
  autoReplies: boolean;
  newThreads: boolean;
  keys: string[];
  labels: Record<string, string>;
  efforts: string[];
  inheritedModel: string | null;
  inheritedEffort: string | null;
  coding?:
    | { kind: 'one'; value: string | null; inherited: string | null }
    | { kind: 'split'; planning: string | null; coding: string | null };
}
interface Summary {
  text: string;
  warning: string | null;
  settingsUrl: string | null;
}
interface Receipt {
  id: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  body: string;
  table?: CommandReceiptTable;
  help?: CommandReceiptHelp;
  /** Slack user ID of the person who made the change; the body continues the sentence. */
  actor?: string;
  reconcile: boolean;
  lease: string;
}
export class CommandError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export class CommandClient {
  /**
   * `adapterToken` proves that a request comes from the adapter: the admin
   * takes a Slack user's identity only from the holder of that credential.
   */
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly adapterToken: string,
  ) {}
  async request<T>(route: string, body: unknown, timeout = 2000): Promise<T> {
    const response = await fetch(`${this.url}/internal/channel-commands/${route}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'x-support-agent-adapter-token': this.adapterToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    const data = (await response.json()) as { error?: string };
    if (!response.ok)
      throw new CommandError(
        response.status,
        typeof data.error === 'string' ? data.error : 'Command service unavailable.',
      );
    return data as T;
  }
}
export function splitPrompt(text: string): [string, string] {
  let split = Math.min(3000, text.length);
  if (split > 0 && /[\uD800-\uDBFF]/.test(text[split - 1]!)) split--;
  return [text.slice(0, split), text.slice(split)];
}
const plain = (text: string) => ({ type: 'plain_text' as const, text, emoji: false });
const mrkdwn = (text: string) => ({ type: 'mrkdwn' as const, text });
const AUTO_REPLIES_OPTION = {
  text: plain('Follow-ups in a thread where I was mentioned'),
  description: plain('I answer clear follow-ups without a mention, not during discussion.'),
  value: 'on',
};
const NEW_THREADS_OPTION = {
  text: plain('New top-level messages in the channel'),
  description: plain('For alert channels: every new message starts an answer without a mention.'),
  value: 'new_threads',
};
/** Slack refuses a whole view with an option text over 75 characters. */
const OPTION_MAX = 75;
const clip = (text: string, max = OPTION_MAX) =>
  text.length <= max ? text : `${Array.from(text.slice(0, max - 1)).join('')}…`;
const INHERIT = 'inherit';
export function configureModal(draft: Draft): unknown {
  const checked = [
    ...(draft.autoReplies ? [AUTO_REPLIES_OPTION] : []),
    ...(draft.newThreads ? [NEW_THREADS_OPTION] : []),
  ];
  const [first, second] = splitPrompt(draft.prompt ?? '');
  const option = (value: string, text: string) => ({ text: plain(clip(text)), value });
  const name = (key: string | null) =>
    key === null ? 'deployment default' : (draft.labels[key] ?? key);
  const select = (
    inherited: string,
    selected: string | null,
    values: string[],
    text: (v: string) => string,
  ) => {
    const shown = selected !== null && !values.includes(selected) ? [...values, selected] : values;
    const options = [
      option(INHERIT, inherited),
      ...shown.map((v) => option(v, values.includes(v) ? text(v) : `${text(v)} (unavailable)`)),
    ];
    return {
      type: 'static_select',
      action_id: 'value',
      options,
      initial_option: options.find((o) => o.value === selected) ?? options[0],
    };
  };
  const field = (id: string, label: string, element: unknown, hint?: string, optional = false) => ({
    type: 'input',
    block_id: id,
    label: plain(label),
    element,
    optional,
    ...(hint ? { hint: plain(hint) } : {}),
  });
  const coding = draft.coding;
  return {
    type: 'modal',
    callback_id: CONFIGURE_CALLBACK,
    private_metadata: draft.session,
    title: plain('Channel settings'),
    submit: plain('Save'),
    close: plain('Cancel'),
    blocks: [
      {
        type: 'context',
        elements: [
          plain(
            `Applies to later runs${draft.channelName ? ` in #${draft.channelName}` : ' in this channel'}.`,
          ),
        ],
      },
      field(
        'replies',
        'When I answer',
        {
          type: 'checkboxes',
          action_id: 'value',
          options: [AUTO_REPLIES_OPTION, NEW_THREADS_OPTION],
          ...(checked.length ? { initial_options: checked } : {}),
        },
        'I always answer when mentioned.',
        true,
      ),
      field(
        'model',
        'Model',
        select(`Workspace default (${name(draft.inheritedModel)})`, draft.model, draft.keys, name),
        'A new model starts a fresh conversation in running threads.',
      ),
      ...(coding?.kind === 'one'
        ? [
            field(
              'coding',
              'Coding model',
              select(`Default (${name(coding.inherited)})`, coding.value, draft.keys, name),
              'Plans and carries out code changes.',
            ),
          ]
        : coding?.kind === 'split'
          ? [
              {
                type: 'section',
                text: plain(
                  `Coding model: ${name(coding.planning)} plans and ${name(coding.coding)} carries out code changes. They are set separately in the full settings.`,
                ),
              },
            ]
          : []),
      field(
        'effort',
        'Effort',
        select(
          `Workspace default (${draft.inheritedEffort ?? 'provider default'})`,
          draft.effort,
          draft.efforts,
          (v) => v,
        ),
        'Applies to every model. More effort answers slower and costs more.',
      ),
      field(
        'part1',
        'Instructions',
        {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: 3000,
          ...(first ? { initial_value: first } : {}),
        },
        'What I should know or do in this channel. I read the workspace instructions first, then these.',
        true,
      ),
      field(
        'part2',
        'Instructions, continued',
        {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: 3000,
          ...(second ? { initial_value: second } : {}),
        },
        "Only for text beyond 3,000 characters (Slack's limit per box). Joined directly to the box above, 4,000 in total.",
        true,
      ),
    ],
  };
}
/** The private reply to `!config`: the channel's settings in one sentence, and where to change them. */
export function configureReply(
  grant: string,
  summary: Summary | undefined,
): { text: string; blocks: unknown[] } {
  const text =
    summary?.text ??
    'Configure this channel. This private entry expires in 15 minutes; send !config again if it disappears.';
  return {
    text,
    blocks: [
      { type: 'section', text: plain(text) },
      ...(summary?.warning ? [{ type: 'context', elements: [plain(`⚠ ${summary.warning}`)] }] : []),
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: CONFIGURE_ACTION,
            style: 'primary',
            text: plain('Edit settings'),
            value: grant,
          },
          ...(summary?.settingsUrl
            ? [
                {
                  type: 'button',
                  action_id: OPEN_SETTINGS_ACTION,
                  text: plain('Open full settings'),
                  url: summary.settingsUrl,
                },
              ]
            : []),
        ],
      },
      {
        type: 'context',
        elements: [
          plain(
            'Tools, skills, schedules, webhooks and the budget are in the full settings. Edit settings expires in 15 minutes; send !config again if it disappears.',
          ),
        ],
      },
    ],
  };
}
/** The admin's limit for command text. */
const COMMAND_TEXT_MAX = 16000;
/**
 * The `!feedback` message the admin classifies again. A message within the
 * admin's limit goes as it is. A longer one is rebuilt from the draft this
 * adapter already read (its Slack app attribution removed), cut to fit, and
 * closed with one attribution of its own. The admin removes exactly that one,
 * so it reads the same draft, and text the person wrote at the end of the draft
 * (even text that looks like an attribution) stays as it is.
 */
function feedbackText(text: string, draft: string, botUserId: string): string {
  if (text.length <= COMMAND_TEXT_MAX) return text;
  const head = `<@${botUserId}> !feedback `;
  // A space, not a line break: a draft that ends in `\r` keeps it.
  // A cut draft that is only whitespace reads as no draft. Its kept part
  // is far longer than the form shows, so the form looks the same.
  const tail = ` Sent using <@${botUserId}>`;
  let end = COMMAND_TEXT_MAX - head.length - tail.length;
  if (draft.length > end) {
    if (/[\uD800-\uDBFF]/.test(draft[end - 1]!)) end--;
    draft = draft.slice(0, end);
  }
  return head + draft + tail;
}
/** An admin refusal is shown as is; an upstream failure only as a retry hint. */
const refusal = (error: unknown): string | null =>
  error instanceof CommandError && error.status < 500 ? error.message : null;

/** The `!feedback` form, prefilled with the command's text. */
export function feedbackModal(draft: FeedbackDraft): unknown {
  const [text, rest] = splitPrompt(draft.draft);
  return {
    type: 'modal',
    callback_id: FEEDBACK_FORM_CALLBACK,
    private_metadata: draft.grant,
    title: plain('Send feedback'),
    submit: plain('Send'),
    close: plain('Cancel'),
    blocks: [
      {
        type: 'section',
        text: plain(
          "Your feedback is stored in this bot's settings, where its admins and everyone with access to the settings can read it. A report contains your Slack user, this channel, a link to the thread if you sent the command in one, and the text below. Messages of the thread are not attached." +
            (rest
              ? ` Your text was cut to ${FEEDBACK_MAX.toLocaleString('en-US')} characters.`
              : ''),
        ),
      },
      {
        type: 'input',
        block_id: 'feedback',
        label: plain('Feedback'),
        element: {
          type: 'plain_text_input',
          action_id: 'value',
          multiline: true,
          max_length: FEEDBACK_MAX,
          ...(text.trim() ? { initial_value: text } : {}),
        },
      },
    ],
  };
}
export class ChannelCommandHandler {
  /** The joins a mention refused in a channel that is still off waits for. */
  readonly joins = new ChannelJoins();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private pendingReceipt: Promise<void> | undefined;
  constructor(
    private readonly client: CommandClient,
    private readonly installations: InstallationLookup,
    private readonly warn: (message: string) => void,
  ) {}
  async mention(
    event: MentionEvent,
    eventId: string | undefined,
    installation: Installation,
    ack: () => Promise<void>,
  ): Promise<boolean> {
    const command = classifyChannelCommand(event.text ?? '', installation.identity.botUserId);
    // Thread commands (`!mute`, `!unmute`, `!restart`) belong to the agent's intake.
    if (command === null || isThreadCommand(command)) return false;
    let outcome: { kind: string; grant?: string; summary?: Summary };
    try {
      outcome = await this.client.request('execute', {
        teamId: installation.identity.teamId,
        channelId: event.channel,
        userId: event.user,
        messageTs: event.ts,
        threadTs: event.thread_ts,
        eventId,
        // A feedback draft longer than the command limit is cut here; the form
        // shows at most 3,000 characters of it and says that it was cut.
        text:
          command.kind === 'feedback'
            ? feedbackText(event.text ?? '', command.text, installation.identity.botUserId)
            : event.text,
      });
    } catch (error) {
      if (!(error instanceof CommandError) || error.status >= 500) throw error;
      await ack();
      await this.privateReply(
        installation,
        event.channel,
        event.user!,
        error.message,
        event.thread_ts,
      );
      return true;
    }
    await ack();
    if (outcome.kind === 'configure') {
      const reply = configureReply(outcome.grant!, outcome.summary);
      await this.privateReply(
        installation,
        event.channel,
        event.user!,
        reply.text,
        event.thread_ts,
        reply.blocks,
      );
    } else if (outcome.kind === 'feedback') {
      await this.privateReply(
        installation,
        event.channel,
        event.user!,
        'Send feedback to the people who run this bot. This private entry expires in 15 minutes; send !feedback again if it disappears.',
        event.thread_ts,
        [
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: SEND_FEEDBACK_ACTION,
                text: plain('Send feedback'),
                value: outcome.grant,
              },
            ],
          },
        ],
      );
    }
    return true;
  }
  async joined(event: JoinEvent, installation: Installation): Promise<void> {
    const { teamId } = installation.identity;
    const request = this.client.request<{ outcome: string; settingsUrl?: string }>(
      'joined',
      {
        teamId,
        channelId: event.channel,
        ...(event.inviter ? { inviter: event.inviter } : {}),
      },
      10_000,
    );
    this.joins.add(
      teamId,
      event.channel,
      request.then(
        ({ outcome }) => outcome === 'enabled',
        () => false,
      ),
    );
    let joined: { outcome: string; settingsUrl?: string };
    try {
      joined = await request;
    } catch (error) {
      if (!(error instanceof CommandError) || error.status >= 500) throw error;
      this.warn(`Channel join refused: ${error.message.slice(0, 120)}`);
      return;
    }
    const text = joinMessage(joined, installation.identity.botUserId, event.inviter);
    if (text === null) return;
    // A redelivered join after the bot was removed again posts no welcome.
    if (!(await botInChannel(installation.slack, event.channel))) return;
    try {
      await installation.slack.webClient.chat.postMessage({
        channel: event.channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch {
      this.warn('Channel welcome could not be delivered; the channel is on.');
    }
  }
  private async privateReply(
    installation: Installation,
    channel: string,
    user: string,
    text: string,
    thread?: string,
    blocks?: unknown[],
  ): Promise<void> {
    try {
      await postEphemeral(installation.slack, {
        channel,
        user,
        text,
        ...(thread ? { thread_ts: thread } : {}),
        ...(blocks ? { blocks } : {}),
      });
    } catch {
      this.warn('Private command response could not be delivered; reissue the command.');
    }
  }
  async interaction(envelope: EnvelopeArgs, installation: Installation): Promise<boolean> {
    const b = envelope.body as {
      type?: string;
      user?: { id?: string };
      team?: { id?: string };
      channel?: { id?: string };
      container?: { is_ephemeral?: boolean; channel_id?: string; thread_ts?: string };
      trigger_id?: string;
      actions?: Array<{ action_id?: string; value?: string }>;
      view?: {
        callback_id?: string;
        private_metadata?: string;
        state?: {
          values?: Record<
            string,
            Record<
              string,
              {
                value?: string | null;
                selected_option?: { value?: string };
                selected_options?: Array<{ value?: string }>;
              }
            >
          >;
        };
      };
    };
    const feedbackAction = b.actions?.find((a) => a.action_id === SEND_FEEDBACK_ACTION);
    const feedbackSubmission =
      b.type === 'view_submission' && b.view?.callback_id === FEEDBACK_FORM_CALLBACK;
    const action = b.actions?.find((a) => a.action_id === CONFIGURE_ACTION);
    const submission = b.type === 'view_submission' && b.view?.callback_id === CONFIGURE_CALLBACK;
    if (!action && !submission && !feedbackAction && !feedbackSubmission) return false;
    const team = installation.identity.teamId,
      actor = b.user?.id;
    if (b.team?.id !== team || !actor) {
      await envelope.ack();
      return true;
    }
    if (feedbackSubmission) {
      await this.sendFeedback(envelope, installation, actor, b.view);
      return true;
    }
    if (submission) {
      const fields = b.view?.state?.values;
      const selected = (name: string) => fields?.[name]?.value?.selected_option?.value;
      const choice = (name: string) => (selected(name) === INHERIT ? null : selected(name));
      const checked = new Set(
        (fields?.replies?.value?.selected_options ?? []).map((option) => option.value),
      );
      try {
        await this.client.request(
          'save',
          {
            teamId: team,
            userId: actor,
            session: b.view?.private_metadata,
            model: choice('model'),
            ...(fields?.effort ? { effort: choice('effort') ?? null } : {}),
            ...(fields?.coding ? { coding: choice('coding') ?? null } : {}),
            part1: fields?.part1?.value?.value ?? '',
            part2: fields?.part2?.value?.value ?? '',
            autoReplies: checked.has('on'),
            newThreads: checked.has('new_threads'),
            deadline: Date.now() + 1800,
          },
          2200,
        );
        await envelope.ack();
      } catch (error) {
        const message =
          error instanceof CommandError
            ? error.message
            : 'Save outcome unknown. Check the public receipt, then retry this same form.';
        await envelope.ack({
          response_action: 'errors',
          errors: { part1: message.slice(0, 500) },
        });
      }
      return true;
    }
    const channel = b.channel?.id;
    const clicked = action ?? feedbackAction;
    // Only the private entry in its own channel opens a form.
    if (
      !channel ||
      b.container?.is_ephemeral !== true ||
      b.container.channel_id !== channel ||
      !b.trigger_id ||
      !clicked?.value
    ) {
      await envelope.ack();
      return true;
    }
    if (feedbackAction) {
      await this.openFeedback(
        envelope,
        installation,
        { channel, actor, grant: feedbackAction.value!, trigger: b.trigger_id },
        b.container.thread_ts,
      );
      return true;
    }
    let acknowledged = false;
    try {
      const draft = await this.client.request<Draft>(
        'open',
        { teamId: team, channelId: channel, userId: actor, grant: clicked.value },
        1500,
      );
      await envelope.ack();
      acknowledged = true;
      await openView(installation.slack, b.trigger_id, configureModal(draft));
    } catch (error) {
      if (!acknowledged) await envelope.ack();
      // Bounded outcome only (the Slack error summary, never the view or a token).
      if (error instanceof SlackPostError)
        this.warn(
          `Configure channel: views.open failed (${error.failure.kind}: ${error.failure.summary.slice(0, 120)})`,
        );
      await this.privateReply(
        installation,
        channel,
        actor,
        error instanceof CommandError
          ? error.message
          : error instanceof SlackPostError && error.failure.kind === 'definite'
            ? 'Slack refused the configuration form. Nothing was changed; please report this to the operator.'
            : 'Could not open configuration in time; try the button again.',
        b.container.thread_ts,
      );
    }
    return true;
  }
  private async openFeedback(
    envelope: EnvelopeArgs,
    installation: Installation,
    click: { channel: string; actor: string; grant: string; trigger: string },
    thread: string | undefined,
  ): Promise<void> {
    let acknowledged = false;
    try {
      const draft = await this.client.request<FeedbackDraft>(
        'feedback-open',
        {
          teamId: installation.identity.teamId,
          channelId: click.channel,
          userId: click.actor,
          grant: click.grant,
        },
        1500,
      );
      await envelope.ack();
      acknowledged = true;
      await openView(installation.slack, click.trigger, feedbackModal(draft));
    } catch (error) {
      if (!acknowledged) await envelope.ack();
      if (error instanceof SlackPostError)
        this.warn(
          `Send feedback: views.open failed (${error.failure.kind}: ${error.failure.summary.slice(0, 120)})`,
        );
      await this.privateReply(
        installation,
        click.channel,
        click.actor,
        refusal(error) ??
          (error instanceof SlackPostError && error.failure.kind === 'definite'
            ? 'Slack refused the feedback form; please report this to the operator.'
            : 'Could not open the feedback form in time; try the button again.'),
        thread,
      );
    }
  }
  private async sendFeedback(
    envelope: EnvelopeArgs,
    installation: Installation,
    actor: string,
    view:
      | {
          private_metadata?: string;
          state?: { values?: Record<string, Record<string, { value?: string | null }>> };
        }
      | undefined,
  ): Promise<void> {
    let sent: { channelId: string; threadTs: string | null };
    try {
      sent = await this.client.request(
        'feedback-report',
        {
          teamId: installation.identity.teamId,
          userId: actor,
          grant: view?.private_metadata,
          text: view?.state?.values?.feedback?.value?.value ?? '',
          deadline: Date.now() + 1800,
        },
        2200,
      );
    } catch (error) {
      const message =
        refusal(error) ??
        'Could not send your feedback in time. Send the form again; it is stored only once.';
      await envelope.ack({
        response_action: 'errors',
        errors: { feedback: message.slice(0, 500) },
      });
      return;
    }
    await envelope.ack();
    await this.privateReply(
      installation,
      sent.channelId,
      actor,
      'Thanks, your feedback was sent.',
      sent.threadTs ?? undefined,
    );
  }
  start(): void {
    this.stopped = false;
    void this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.pendingReceipt?.catch(() => {});
  }
  private async tick(): Promise<void> {
    const attempt = this.deliverOne();
    this.pendingReceipt = attempt;
    try {
      await attempt;
    } catch {
      this.warn('Command receipt delivery deferred; durable state retained.');
    } finally {
      this.pendingReceipt = undefined;
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.tick(), 1000);
  }
  async deliverOne(): Promise<void> {
    const receipt = await this.client.request<Receipt | null>('claim-receipt', {});
    if (!receipt) return;
    const installation = this.installations.get(receipt.teamId);
    if (!installation?.slack.receiptWebClient) return; // Lease expires; re-enable resumes reconciliation.
    const receiptSlack = { ...installation.slack, webClient: installation.slack.receiptWebClient };
    const authorized = async () =>
      (
        await this.client.request<{ ok: boolean }>('authorize-receipt', {
          id: receipt.id,
          lease: receipt.lease,
        })
      ).ok;
    const report = (state: string, ts?: string, retryAfterMs?: number) =>
      this.client.request('report-receipt', {
        id: receipt.id,
        lease: receipt.lease,
        state,
        ts,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    try {
      if (receipt.reconcile) {
        let cursor: string | undefined;
        let complete = false;
        for (let page = 0; page < 20; page++) {
          if (!(await authorized())) return;
          const replies = await fetchRepliesPage(receiptSlack, {
            channel: receipt.channelId,
            rootTs: receipt.threadTs,
            cursor,
            limit: 100,
          });
          const match = replies.messages.find(
            (m) =>
              m.commandReceiptId === receipt.id &&
              (m.user === installation.identity.botUserId ||
                m.bot_id === installation.identity.botId),
          );
          if (match) {
            await report('delivered', match.ts);
            return;
          }
          if (replies.isLimited) break;
          cursor = replies.nextCursor;
          if (!cursor) {
            complete = true;
            break;
          }
        }
        if (!complete) {
          await report('uncertain');
          return;
        }
      }
      if (!(await authorized())) return;
      // Only where the bot still is a member: with `chat:write.public` Slack
      // would accept a post in a public channel it has left. Like a revoked
      // receipt, the lease then expires.
      const channel = await receiptSlack.webClient.conversations.info({
        channel: receipt.channelId,
      });
      if (channel.channel?.is_member !== true) return;
      // Other organizations do not learn which servers this workspace has. Checked
      // here, not when the receipt was stored; a missing flag counts as shared.
      const { is_ext_shared, is_pending_ext_shared, is_org_shared } = channel.channel;
      const internal =
        is_ext_shared === false && is_pending_ext_shared === false && is_org_shared === false;
      if (receipt.help && !internal) delete receipt.help.offHere;
      const result = await receiptSlack.webClient.chat.postMessage({
        channel: receipt.channelId,
        thread_ts: receipt.threadTs,
        text: receipt.help
          ? 'What I can do in this channel'
          : receipt.table
            ? receipt.body
            : 'Channel command receipt.',
        blocks: receiptBlocks(receipt),
        parse: 'none',
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
        metadata: { event_type: COMMAND_RECEIPT_TYPE, event_payload: { receiptId: receipt.id } },
      });
      const ts = result.ts ?? result.message?.ts;
      if (typeof ts !== 'string') throw new Error('Missing receipt timestamp');
      await report('delivered', ts);
    } catch (error) {
      const retryAfter = (error as { retryAfter?: unknown })?.retryAfter;
      await report(
        'uncertain',
        undefined,
        error instanceof SlackPostError && error.failure.kind === 'rate_limited'
          ? error.failure.retryAfterMs
          : typeof retryAfter === 'number'
            ? retryAfter * 1000
            : undefined,
      );
    }
  }
}

function joinMessage(
  joined: { outcome: string; settingsUrl?: string },
  bot: string,
  inviter: string | undefined,
): string | null {
  if (joined.outcome === 'shared')
    return 'This channel is shared beyond this workspace, so I stay off here until an administrator of this workspace turns me on.';
  if (joined.outcome !== 'enabled') return null;
  const settings = joined.settingsUrl
    ? `<${joined.settingsUrl}|channel settings>`
    : 'channel settings';
  return [
    `${inviter ? `Thanks for adding me, <@${inviter}>. ` : ''}I'm on in this channel now, and everyone here can use me.`,
    `• Mention <@${bot}> with a question. By default I also answer clear follow-ups in threads where I was mentioned.`,
    `• <@${bot}> \`!help\` lists the tools this channel has and the ones it is missing.`,
    `• <@${bot}> \`!config\` shows this channel's settings and changes when I answer, the model, effort and the channel instructions.`,
    `• A new channel starts with the tools your admins give to new channels. \`!help\` shows what else is available. Add or remove tools in the ${settings}.`,
  ].join('\n');
}

function toolSections(tools: string[]) {
  const texts = ['*Tools here*\n'];
  for (const label of tools.map(mrkdwnEscape)) {
    const last = texts.length - 1;
    const joined = texts[last]!.endsWith('\n') ? texts[last] + label : `${texts[last]} · ${label}`;
    if (joined.length <= 3000) texts[last] = joined;
    else texts.push(label);
  }
  if (!tools.length) texts[0] += '_None yet._';
  return texts.map((text) => ({ type: 'section', text: mrkdwn(text) }));
}

/** Whole labels within `room` characters, then how many are left out. */
function fitLabels(labels: string[], room: number): string {
  let text = labels.join(' · ');
  for (let shown = labels.length - 1; text.length > room && shown >= 0; shown--)
    text = `${labels.slice(0, shown).join(' · ')}${shown ? ' and ' : ''}${labels.length - shown} more`;
  return text;
}

/** The workspace's MCP servers that are off in the channel, in one section Slack accepts. */
function offHereSection(offHere: CommandReceiptHelp['offHere'], settings: string) {
  const lines = [
    { intro: 'Channel members can add (not guests): ', labels: offHere?.open ?? [] },
    { intro: 'An admin can add: ', labels: offHere?.adminOnly ?? [] },
  ]
    .filter((line) => line.labels.length)
    .map((line) => ({ ...line, labels: line.labels.map(mrkdwnEscape) }));
  if (!lines.length) return [];
  const section = (lists: string[]) =>
    [
      '*In this workspace, off here*',
      ...lines.map((line, index) => line.intro + lists[index]),
      `Add a server on the Tools tab in the ${settings}.`,
    ].join('\n');
  let room = 3000 - section(lines.map(() => '')).length;
  const lists = lines.map(({ labels }, index) => {
    // A list may use what the next one leaves, and at least an equal share.
    const next = lines[index + 1]?.labels.join(' · ').length ?? 0;
    const list = fitLabels(
      labels,
      Math.max(room - next, Math.floor(room / (lines.length - index))),
    );
    room -= list.length;
    return list;
  });
  return [{ type: 'section', text: mrkdwn(section(lists)) }];
}

function helpBlocks(help: CommandReceiptHelp) {
  const settings = help.settingsUrl
    ? `<${mrkdwnEscape(help.settingsUrl)}|channel settings>`
    : 'channel settings';
  return [
    {
      type: 'section',
      text: mrkdwn(
        [
          '*What I can do here*\nMention me with a question and I answer in its thread. I can also summarize a thread and chart numbers you share.',
          ...(help.crossPost ? [CROSS_POST_HELP] : []),
        ].join('\n'),
      ),
    },
    ...toolSections(help.tools),
    ...(help.missing.length
      ? [
          {
            type: 'section',
            text: mrkdwn(
              `*Not available here*\n${help.missing.map(mrkdwnEscape).join(' · ')}\nAssign a ready connection on the Tools tab in the ${settings}.`,
            ),
          },
        ]
      : []),
    ...offHereSection(help.offHere, settings),
    {
      type: 'section',
      text: mrkdwn(`*Try asking*\n${help.examples.map((q) => `• ${mrkdwnEscape(q)}`).join('\n')}`),
    },
    {
      type: 'context',
      elements: [
        mrkdwn(
          '`!config` channel settings · `!feedback` · `!memory` channel notes · in a thread: `!mute` `!unmute` `!restart` `!fork &lt;prompt&gt;`',
        ),
      ],
    },
  ];
}

const richText = (...elements: object[]) => ({
  type: 'rich_text',
  elements: [{ type: 'rich_text_section', elements }],
});
const raw = (text: string) => ({ type: 'raw_text', text });
const literal = (text: string) => ({ type: 'text', text });
const person = (user: string) => ({ type: 'user', user_id: user });

/**
 * Text elements and raw_text cells keep saved notes literal, including Slack
 * markup and mentions. The only mention is the person who made the change.
 */
export function receiptBlocks(receipt: Pick<Receipt, 'body' | 'table' | 'help' | 'actor'>) {
  if (receipt.help) return helpBlocks(receipt.help);
  if (receipt.actor) return [richText(person(receipt.actor), literal(` ${receipt.body}`))];
  const heading = { type: 'section', text: plain(receipt.body) };
  if (!receipt.table?.rows.length) return [heading];
  return [
    heading,
    {
      type: 'table',
      column_settings: [{ is_wrapped: false }, { is_wrapped: true }, { is_wrapped: true }],
      rows: [
        ['ID', 'Note', 'Last confirmed'].map(raw),
        ...receipt.table.rows.map(([id, note, confirmed, editor]) => [
          raw(id),
          raw(note),
          editor ? richText(literal(`${confirmed}\n`), person(editor)) : raw(confirmed),
        ]),
      ],
    },
  ];
}
