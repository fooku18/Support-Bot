/**
 * The plan confirmation rule (decision of 2026-12-01) on the text as it
 * reaches the agent's resume: for a plan question the Slack adapter forwards
 * a thread reply or an explicit mention as Slack delivered it (raw `<@U…>`
 * mentions, entities escaped, every * line), and quoted thread text names the bot `@assistant`. The button's
 * value is the label itself.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CHANGE_PLAN,
  CONFIRM_PLAN,
  isPlanConfirmation,
} from '../../src/contracts/plan-confirmation.js';

/** Shared with the Slack adapter's routing test, so both sides agree on every case. */
const shared = JSON.parse(
  readFileSync(
    new URL('../../../../tests/fixtures/plan-confirmation-cases.json', import.meta.url),
    'utf8',
  ),
) as { cases: Array<{ text: string; confirms: boolean; why: string }> };

describe('isPlanConfirmation', () => {
  it.each(shared.cases)('decides the shared case %j', (c) => {
    expect(isPlanConfirmation(c.text)).toBe(c.confirms);
  });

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

  it("accepts an app's attribution at the end of the first line, as Slack delivers it", () => {
    // The deployment's reply (2026-12-02): Claude's Slack app posted for the
    // requester, and Slack's text carried the attribution after a space.
    expect(isPlanConfirmation('<@UBOT> Confirm plan *Sent using* <@U0APP|Claude>')).toBe(true);
    expect(isPlanConfirmation('Confirm plan *Sent using* <@U0APP>')).toBe(true);
    expect(isPlanConfirmation('confirm plan  Sent using <@W0APP|Claude>  ')).toBe(true);
    // Only that form, only at the end: everything else on the line still counts.
    for (const text of [
      'Confirm plan, but use yarn *Sent using* <@U0APP>',
      'Confirm plan <@UBOT> *Sent using* <@U0APP>',
      'Confirm plan *Sent using* <@U0APP> later',
      'Confirm plan *Sent using* Claude',
      'Confirm plan *Sent using* <!here>',
      '*Sent using* <@U0APP>',
    ])
      expect(isPlanConfirmation(text), text).toBe(false);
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
