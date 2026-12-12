import { describe, expect, it } from 'vitest';
import { buildAnswerFooter, noAnswerNotice } from '../../src/domain/delivery/replies.js';

describe('answer footer', () => {
  it.each([
    ['Claude Opus 5.5', 'high', '✅ Done · *Claude Opus 5.5 High*'],
    ['Claude Sonnet 5.5', 'medium', '✅ Done · *Claude Sonnet 5.5 Mid*'],
    ['Claude Sonnet 5.5', 'max', '✅ Done · *Claude Sonnet 5.5 Max*'],
    ['Claude Sonnet 5.5', 'low', '✅ Done · *Claude Sonnet 5.5 Low*'],
    ['Claude Sonnet 5.5', 'xhigh', '✅ Done · *Claude Sonnet 5.5 XHigh*'],
    ['Gemini 4 Carbon', 'high', '✅ Done · *Gemini 4 Carbon High*'],
    ['Claude Sonnet 5.5', undefined, '✅ Done · *Claude Sonnet 5.5*'],
    ['opus', 'high', '✅ Done · *opus High*'],
  ] as const)('names %s with effort %s', (label, effort, footer) => {
    expect(buildAnswerFooter(label, effort)).toBe(footer);
  });

  it('marks a run that ended without an answer as stopped, not done', () => {
    expect(buildAnswerFooter('Claude Sonnet 5.5', 'high', { stopped: true })).toBe(
      '⚠️ Stopped · *Claude Sonnet 5.5 High*',
    );
    expect(buildAnswerFooter('Claude Sonnet 5.5', undefined, { stopped: true })).toBe(
      '⚠️ Stopped · *Claude Sonnet 5.5*',
    );
    expect(buildAnswerFooter('Claude Sonnet 5.5', 'high', { stopped: false })).toBe(
      '✅ Done · *Claude Sonnet 5.5 High*',
    );
  });
});

describe('no-answer notice', () => {
  it.each([
    ['step_limit', 'I used all 80 steps before I could finish.'],
    ['deadline', 'I ran out of time before I could finish.'],
    ['none', 'I stopped before writing an answer.'],
    ['length', 'My answer hit the model’s output limit before I could finish.'],
  ] as const)('states the cause for %s', (reason, text) => {
    expect(noAnswerNotice({ reason, maxSteps: 80 })).toBe(text);
  });
});

it('lists confirmed publications on length', () => {
  expect(noAnswerNotice({ reason: 'length', maxSteps: 3, publications: ['MR !7 confirmed'] })).toBe(
    'My answer hit the model’s output limit before I could finish.\nConfirmed publications:\nMR !7 confirmed',
  );
});
