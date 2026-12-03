export interface TokenRates {
  input: number;
  output: number;
  read?: number;
  write?: number;
  inputAbove200k?: number;
  outputAbove200k?: number;
  readAbove200k?: number;
  writeAbove200k?: number;
}

const bounded = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const tokens = (n: unknown): n is number => bounded(n) && Number.isSafeInteger(n);
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const publicListRates: Readonly<Record<string, TokenRates>> = {
  'anthropic/claude-sonnet-5-5': { input: 2e-6, output: 10e-6, read: 0.1e-6, write: 2.5e-6 },
  'vertex_ai/claude-sonnet-5-5@default': {
    input: 2e-6,
    output: 10e-6,
    read: 0.1e-6,
    write: 2.5e-6,
  },
};

export function stepEstimate(rates: TokenRates | undefined, usage: unknown): number | null {
  if (!rates) return null;
  const raw = object(object(usage).raw);
  const input = object(raw.inputTokens);
  const output = object(raw.outputTokens);
  const { total, cacheRead, cacheWrite } = input;
  if (!tokens(total) || !tokens(cacheRead) || !tokens(cacheWrite) || !tokens(output.total))
    return null;
  const plain = input.noCache ?? total - cacheRead - cacheWrite;
  if (!tokens(plain) || plain + cacheRead + cacheWrite !== total) return null;
  const long = total > 200_000;
  const components = [
    [plain, long ? rates.inputAbove200k : rates.input],
    [cacheRead, long ? rates.readAbove200k : rates.read],
    [cacheWrite, long ? rates.writeAbove200k : rates.write],
    [output.total, long ? rates.outputAbove200k : rates.output],
  ] as const;
  let usd = 0;
  for (const [count, rate] of components) {
    if (count === 0) continue;
    if (!bounded(rate)) return null;
    usd += count * rate;
  }
  return bounded(usd) && usd < 1_000_000 ? usd : null;
}

const fields = {
  input: 'input_cost_per_token',
  output: 'output_cost_per_token',
  read: 'cache_read_input_token_cost',
  write: 'cache_creation_input_token_cost',
  inputAbove200k: 'input_cost_per_token_above_200k_tokens',
  outputAbove200k: 'output_cost_per_token_above_200k_tokens',
  readAbove200k: 'cache_read_input_token_cost_above_200k_tokens',
  writeAbove200k: 'cache_creation_input_token_cost_above_200k_tokens',
} as const;

export function catalogRates(body: unknown, model: string): TokenRates | undefined {
  const rows = object(body).data;
  if (!Array.isArray(rows)) return;
  let found: TokenRates | undefined;
  for (const entry of rows) {
    if (object(entry).model_name !== model) continue;
    const info = object(object(entry).model_info);
    const rates: Partial<TokenRates> = {};
    for (const [key, name] of Object.entries(fields)) {
      const value = info[name];
      if (value === undefined || value === null) continue;
      if (!bounded(value)) return;
      rates[key as keyof TokenRates] = value;
    }
    if (rates.input === undefined && rates.output === undefined) {
      const upstream = object(object(entry).litellm_params).model;
      if (typeof upstream !== 'string' || !Object.hasOwn(publicListRates, upstream)) return;
      Object.assign(rates, publicListRates[upstream]);
    }
    if (rates.input === undefined || rates.output === undefined) return;
    if (found && JSON.stringify(found) !== JSON.stringify(rates)) return;
    found = { ...rates, input: rates.input, output: rates.output };
  }
  return found;
}
