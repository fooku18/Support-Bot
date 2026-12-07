import { describe, expect, it } from 'vitest';
import { configuredOutputCaps, outputBudget } from '../../src/application/output-budget.js';
import { parseModelCatalog } from '../../src/contracts/model-catalog.js';

describe('output budgets', () => {
  const entry = { key: 'chosen', model: 'gemini-4-neon', route: 'vertex-gemini' };
  const catalog = (cap: unknown) =>
    parseModelCatalog(JSON.stringify([{ ...entry, maxOutputTokens: cap }]), 'chosen').models[0]!;
  it('uses the work mode and selected model independently', () => {
    const outputCaps = configuredOutputCaps({
      NATIVE_OUTPUT_TOKENS_EXPLORE: '1024',
      NATIVE_OUTPUT_TOKENS_SANDBOX: '4096',
    });
    const limits = { outputTokens: 32000, outputCaps };
    expect(outputBudget(limits, 'answer', catalog(undefined)).outputTokens).toBe(32000);
    expect(outputBudget(limits, 'explore', catalog(2048)).outputTokens).toBe(1024);
    expect(outputBudget(limits, 'sandbox', catalog(2048))).toEqual({
      outputTokens: 2048,
      source: 'model',
    });
    expect(outputBudget(limits, 'review', catalog(512)).outputTokens).toBe(512);
  });
  it.each([0, -2, 1.5, '2000', null])('rejects invalid model cap %s', (cap) => {
    expect(() => catalog(cap)).toThrow(/maxOutputTokens/);
  });
  it('validates deployment configuration before starting the agent', () => {
    expect(() => configuredOutputCaps({ NATIVE_OUTPUT_TOKENS_REVIEW: '-1' })).toThrow(/REVIEW/);
    expect(() => configuredOutputCaps({ NATIVE_DEFAULT_CODING_EFFORT: 'fast' })).toThrow(/EFFORT/);
  });
});
