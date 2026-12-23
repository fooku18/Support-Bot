/**
 * The Change channels window of a cross-post card: one checkbox per channel of
 * the card, in groups of ten (Slack's limit for one element). It can only
 * untick channels of this card or tick them again. See docs/cross-post.md.
 */
const CALLBACK = 'cross_post_channels_window';
const TICKS = 'value';
const GROUP = 10;
const groupId = (index: number) => `channels_${index}`;

/** The card a window belongs to, with the channels it lists. Travels in `private_metadata`. */
export interface ChannelWindow {
  runId: string;
  toolCallId: string;
  channel: string;
  rootTs: string;
  /** The card's message. */
  ts: string;
  channels: string[];
}

const groups = (channels: readonly string[]) =>
  Array.from({ length: Math.ceil(channels.length / GROUP) }, (_, i) =>
    channels.slice(i * GROUP, (i + 1) * GROUP),
  );

export function channelsModal(
  card: Omit<ChannelWindow, 'channels'>,
  channels: ReadonlyArray<{ id: string; selected: boolean }>,
) {
  const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
  const ids = channels.map(({ id }) => id);
  const selected = new Set(channels.filter((c) => c.selected).map(({ id }) => id));
  return {
    type: 'modal',
    callback_id: CALLBACK,
    private_metadata: JSON.stringify({ ...card, channels: ids } satisfies ChannelWindow),
    title: plain('Change channels'),
    submit: plain('Save'),
    close: plain('Close'),
    blocks: groups(ids).map((group, index) => {
      // Slack shows the channel's current name for a reference.
      const options = group.map((id) => ({
        text: { type: 'mrkdwn', text: `<#${id}>` },
        value: id,
      }));
      const ticked = options.filter(({ value }) => selected.has(value));
      const first = index * GROUP + 1;
      return {
        type: 'input',
        block_id: groupId(index),
        // Whether any channel is left is checked over all groups.
        optional: true,
        label: plain(
          ids.length <= GROUP
            ? 'Post in these channels'
            : `Channels ${first} to ${first + group.length - 1}`,
        ),
        element: {
          type: 'checkboxes',
          action_id: TICKS,
          options,
          // Slack refuses an empty list.
          ...(ticked.length ? { initial_options: ticked } : {}),
        },
      };
    }),
  };
}

/** The acknowledgement that keeps the window open with `text`. */
export const windowError = (text: string) => ({
  response_action: 'errors',
  errors: { [groupId(0)]: text },
});

function parseWindow(metadata: unknown): ChannelWindow | undefined {
  let value: Partial<Record<keyof ChannelWindow, unknown>> | null;
  try {
    value = JSON.parse(String(metadata));
  } catch {
    return undefined;
  }
  const strings = [value?.runId, value?.toolCallId, value?.channel, value?.rootTs, value?.ts];
  return strings.every((entry) => typeof entry === 'string' && entry) &&
    Array.isArray(value?.channels) &&
    value.channels.length > 0 &&
    value.channels.every((id) => typeof id === 'string')
    ? (value as ChannelWindow)
    : undefined;
}

export type Submission =
  { ticked: string[] } | { refused: 'nothing_ticked' | 'incomplete' | 'unknown_channel' };

/** Every group of the window must be there and hold only its own channels. */
export function readTicks(values: unknown, channels: readonly string[]): Submission {
  const ticked: string[] = [];
  for (const [index, group] of groups(channels).entries()) {
    const selected = (
      values as
        | Record<string, Record<string, { selected_options?: unknown } | undefined> | undefined>
        | null
        | undefined
    )?.[groupId(index)]?.[TICKS]?.selected_options;
    if (!Array.isArray(selected)) return { refused: 'incomplete' };
    for (const option of selected as Array<{ value?: unknown } | null>) {
      const id = group.find((channel) => channel === option?.value);
      if (!id) return { refused: 'unknown_channel' };
      ticked.push(id);
    }
  }
  return ticked.length ? { ticked } : { refused: 'nothing_ticked' };
}

/** The window's submission; undefined for any other interaction. */
export function windowSubmission(
  body: unknown,
): { card: ChannelWindow | undefined; values: unknown } | undefined {
  const b = body as {
    type?: unknown;
    view?: { callback_id?: unknown; private_metadata?: unknown; state?: { values?: unknown } };
  } | null;
  if (b?.type !== 'view_submission' || b.view?.callback_id !== CALLBACK) return undefined;
  return { card: parseWindow(b.view.private_metadata), values: b.view.state?.values };
}
