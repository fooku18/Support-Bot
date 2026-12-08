import { expect, it } from 'vitest';
import {
  catalogRates,
  providerEstimate,
  stepEstimate,
} from '../../../src/integrations/providers/estimate.js';

const rates = { input: 0.000002, output: 0.00001, read: 0.0000001, write: 0.0000025 };
const usage = {
  raw: {
    inputTokens: { total: 100, cacheRead: 50, cacheWrite: 10 },
    outputTokens: { total: 20, reasoning: 5 },
  },
};

it('prices disjoint token classes without counting reasoning twice', () => {
  expect(stepEstimate(rates, usage)).toBeCloseTo(0.00031, 12);
  expect(stepEstimate({ ...rates, read: undefined }, usage)).toBeNull();
  expect(stepEstimate(rates, { raw: { ...usage.raw, inputTokens: { total: 100 } } })).toBeNull();
  expect(
    stepEstimate(rates, {
      raw: { ...usage.raw, inputTokens: { total: 200001, cacheRead: 0, cacheWrite: 0 } },
    }),
  ).toBeNull();
  expect(
    stepEstimate(
      { ...rates, inputAbove200k: 0, outputAbove200k: 0 },
      { raw: { ...usage.raw, inputTokens: { total: 200001, cacheRead: 0, cacheWrite: 0 } } },
    ),
  ).toBe(0);
});

it('requires an exact catalog alias and consistent deployment rates', () => {
  const row = (output: number) => ({
    model_name: 'alias',
    model_info: { input_cost_per_token: 0, output_cost_per_token: output },
  });
  expect(catalogRates({ data: [row(3), row(3)] }, 'alias')).toEqual({ input: 0, output: 3 });
  expect(catalogRates({ data: [row(3), row(4)] }, 'alias')).toBeUndefined();
  expect(catalogRates({ data: [row(3)] }, 'alias-latest')).toBeUndefined();
  const entry = {
    model_name: 'alias',
    model_info: {},
    litellm_params: { model: 'anthropic/claude-sonnet-5-5' },
  };
  expect(catalogRates({ data: [entry] }, 'alias')).toMatchObject({
    input: 0.000002,
    output: 0.00001,
  });
  expect(
    catalogRates({ data: [{ ...entry, litellm_params: { model: 'alias' } }] }, 'alias'),
  ).toBeUndefined();
});

it('preserves unknown cache classes and prices a Gemini read with no cache creation charge', () => {
  const gemini = { promptTokenCount: 100, candidatesTokenCount: 3, thoughtsTokenCount: 2 };
  expect(providerEstimate(rates, 'vertex-gemini', gemini)).toBeNull();
  expect(
    providerEstimate(rates, 'vertex-gemini', { ...gemini, cachedContentTokenCount: 0 }),
  ).toBeCloseTo(0.00025, 12);
  for (const route of ['anthropic', 'vertex-claude', 'openai'] as const)
    expect(providerEstimate(rates, route, { input_tokens: 100, output_tokens: 5 })).toBeNull();
});

const anthropicUsage = {
  input_tokens: 40,
  output_tokens: 20,
  cache_read_input_tokens: 50,
  cache_creation_input_tokens: 10,
};

it.each([
  { route: 'anthropic', wire: anthropicUsage, totalInput: 100, usd: 0.00031 },
  { route: 'vertex-claude', wire: anthropicUsage, totalInput: 100, usd: 0.00031 },
  {
    route: 'openai',
    wire: {
      input_tokens: 100,
      output_tokens: 20,
      input_tokens_details: { cached_tokens: 50, cache_write_tokens: 10 },
    },
    totalInput: 100,
    usd: 0.00031,
  },
  {
    route: 'vertex-gemini',
    wire: {
      promptTokenCount: 95,
      toolUsePromptTokenCount: 5,
      cachedContentTokenCount: 50,
      candidatesTokenCount: 15,
      thoughtsTokenCount: 5,
    },
    totalInput: 100,
    usd: 0.000305,
  },
] as const)(
  'maps the input total and USD for a cached $route response',
  ({ route, wire, totalInput, usd }) => {
    const countInput = { input: 1, read: 1, write: 1, output: 0 };
    expect(providerEstimate(countInput, route, wire)).toBe(totalInput);
    expect(providerEstimate(rates, route, wire)).toBeCloseTo(usd, 12);
  },
);
