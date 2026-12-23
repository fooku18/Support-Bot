import { describe, expect, it } from 'vitest';
import {
  channelsModal,
  readTicks,
  windowError,
  windowSubmission,
} from '../src/cross-post-window.js';

const card = {
  runId: '0a1b2c3d-0000-4000-8000-000000000001',
  toolCallId: `call_${'x'.repeat(60)}`,
  channel: 'C0123456789',
  rootTs: '1700000000.000100',
  ts: '1700000000.000200',
};
const ids = (n: number) => Array.from({ length: n }, (_, i) => `C0${String(i).padStart(9, '0')}`);
type Option = { text: { type: string; text: string }; value: string };
type Block = {
  type: string;
  block_id: string;
  optional: boolean;
  label: { text: string };
  element: { type: string; action_id: string; options: Option[]; initial_options?: Option[] };
};
const modal = (channels: Array<{ id: string; selected: boolean }>) =>
  channelsModal(card, channels) as unknown as {
    callback_id: string;
    private_metadata: string;
    blocks: Block[];
  };
/** `view.state.values` as Slack sends them: one entry per group, an unticked one an empty list. */
const values = (channels: string[], ticked: string[]) =>
  Object.fromEntries(
    modal(channels.map((id) => ({ id, selected: false }))).blocks.map((block) => [
      block.block_id,
      {
        [block.element.action_id]: {
          type: 'checkboxes',
          selected_options: block.element.options.filter(({ value }) => ticked.includes(value)),
        },
      },
    ]),
  );

describe('the Change channels window', () => {
  it.each([
    [2, [2]],
    [11, [10, 1]],
    [80, Array(8).fill(10)],
  ])('lists %i channels in groups Slack accepts', (n, sizes) => {
    const channels = ids(n);
    const view = modal(channels.map((id, i) => ({ id, selected: i !== 1 })));
    expect(view.blocks.map((block) => block.element.options.length)).toEqual(sizes);
    expect(view.blocks.flatMap((b) => b.element.options.map(({ value }) => value))).toEqual(
      channels,
    );
    expect(
      view.blocks.flatMap((b) => (b.element.initial_options ?? []).map(({ value }) => value)),
    ).toEqual(channels.filter((_, i) => i !== 1));
    expect(view.blocks[0]!.element.options[0]!.text).toEqual({
      type: 'mrkdwn',
      text: `<#${channels[0]}>`,
    });
    expect(view.private_metadata.length).toBeLessThanOrEqual(3000);
    // What was opened is what a submission names.
    const read = windowSubmission({
      type: 'view_submission',
      view: { ...view, state: { values: values(channels, channels) } },
    })!;
    expect(read.card).toEqual({ ...card, channels });
    expect(readTicks(read.values, read.card!.channels)).toEqual({ ticked: channels });
  });

  it('leaves out initial_options for a group with nothing ticked', () => {
    const view = modal(ids(12).map((id, i) => ({ id, selected: i < 10 })));
    expect(view.blocks[0]!.element.initial_options).toHaveLength(10);
    expect(view.blocks[1]!.element).not.toHaveProperty('initial_options');
  });

  it('reads a selection only when every group is there and holds its own channels', () => {
    const channels = ids(11);
    const [first] = channels;
    // One group with nothing ticked beside a ticked one is a valid selection.
    expect(readTicks(values(channels, [first!]), channels)).toEqual({ ticked: [first] });
    expect(readTicks(values(channels, []), channels)).toEqual({ refused: 'nothing_ticked' });
    const missing = { channels_0: values(channels, [first!]).channels_0 };
    expect(readTicks(missing, channels)).toEqual({ refused: 'incomplete' });
    for (const none of [undefined, null, {}, { channels_0: { value: {} } }])
      expect(readTicks(none, channels)).toEqual({ refused: 'incomplete' });
    const foreign = values(channels, [first!]);
    foreign.channels_1!.value!.selected_options = [
      { text: { type: 'mrkdwn', text: '<#C0OTHER>' }, value: 'C0OTHER' },
    ];
    expect(readTicks(foreign, channels)).toEqual({ refused: 'unknown_channel' });
  });

  it('knows its own submission, and no card behind unreadable metadata', () => {
    expect(windowSubmission({ type: 'view_submission', view: { callback_id: 'other' } })).toBe(
      undefined,
    );
    expect(windowSubmission({ type: 'block_actions' })).toBeUndefined();
    const { callback_id } = modal([{ id: 'C0A', selected: true }]);
    for (const private_metadata of [undefined, '', '{', 'null', '{}', JSON.stringify(card)])
      expect(
        windowSubmission({ type: 'view_submission', view: { callback_id, private_metadata } }),
      ).toEqual({ card: undefined, values: undefined });
    expect(windowError('No.')).toEqual({
      response_action: 'errors',
      errors: { channels_0: 'No.' },
    });
  });
});
