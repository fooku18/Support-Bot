/**
 * The plan confirmation rule (decision of 2026-12-01) on the text as it
 * reaches the agent's resume: a thread reply is `controlText` (raw `<@U…>`
 * mentions, the app attribution removed when Slack's form matches), an
 * explicit mention has the bot's own mention removed, and quoted thread text
 * names the bot `@assistant`. The button's value is the label itself.
 */
import { describe, expect, it } from 'vitest';
import {
  CHANGE_PLAN,
  CONFIRM_PLAN,
  isPlanConfirmation,
} from '../../src/contracts/plan-confirmation.js';

describe('isPlanConfirmation', () => {
  it('accepts the exact phrase, in any case and with surrounding spaces', () => {
    for (const text of [
      CONFIRM_PLAN,
      'confirm plan',
      'CONFIRM PLAN',
      '  Confirm Plan  ',
      '\tconfirm plan\n',
    ])
      expect(isPlanConfirmation(text), JSON.stringify(text)).toBe(true);
  });

  it('refuses near misses: other words, punctuation, the other choice', () => {
    for (const text of [
      'confirm plan please',
      'please confirm plan',
      'ok',
      'yes',
      'Confirm plan.',
      'Confirm plan!',
      'Confirmed plan',
      'Confirm  plan',
      'Confirm the plan',
      '*Confirm plan*',
      '`Confirm plan`',
      CHANGE_PLAN,
      '',
      '   ',
    ])
      expect(isPlanConfirmation(text), JSON.stringify(text)).toBe(false);
  });

  it('refuses a confirmation with a condition on the same line', () => {
    expect(isPlanConfirmation('Confirm plan, but use yarn')).toBe(false);
    expect(isPlanConfirmation('<@UBOT> Confirm plan, but use yarn')).toBe(false);
  });

  it('accepts a leading bot mention with a second attribution line', () => {
    // A message an app posts for a user: the bot's mention, then "Sent using …".
    expect(isPlanConfirmation('<@UBOT> Confirm plan\n*Sent using* <@A0SENDER>')).toBe(true);
    expect(isPlanConfirmation('<@UBOT>  Confirm plan\r\nSent using <@U0APP|Sender>')).toBe(true);
  });

  it('removes leading user mentions in the forms the agent receives', () => {
    for (const text of [
      '<@UBOT> Confirm plan',
      '<@UBOT|assistant> Confirm plan',
      '<@UOTHER> <@UBOT> confirm plan',
      '<@W123ABC>Confirm plan',
      '@assistant Confirm plan',
    ])
      expect(isPlanConfirmation(text), text).toBe(true);
    // Only leading mentions go: a mention after the phrase is part of the line.
    expect(isPlanConfirmation('Confirm plan <@UBOT>')).toBe(false);
    // A channel or group mention is not a user mention.
    expect(isPlanConfirmation('<!here> Confirm plan')).toBe(false);
  });

  it('reads the first non-empty line only; later lines are ignored', () => {
    expect(isPlanConfirmation('\n\n  \nConfirm plan\nand use yarn')).toBe(true);
    expect(isPlanConfirmation('Looks good\nConfirm plan')).toBe(false);
  });
});
