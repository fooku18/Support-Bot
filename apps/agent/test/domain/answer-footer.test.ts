import { describe, expect, it } from 'vitest';
import { buildAnswerFooter } from '../../src/domain/delivery/replies.js';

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
});
