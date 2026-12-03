import { catalogRates, type TokenRates } from './estimate.js';

export function gatewayPriceCatalog(
  base: string,
  key: string,
  models: readonly string[],
  fetchImpl: typeof fetch,
): (model: string) => TokenRates | undefined {
  const endpoint = new URL('/model/info', base);
  endpoint.searchParams.set('include_team_models', 'true');
  let rates = new Map<string, TokenRates>();
  let next = 0;
  let loading = false;
  const refresh = async () => {
    loading = true;
    try {
      const response = await fetchImpl(endpoint, {
        headers: { authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const body: unknown = await response.json();
      const latest = new Map<string, TokenRates>();
      for (const model of models) {
        const price = catalogRates(body, model);
        if (price) latest.set(model, price);
      }
      rates = latest;
    } catch {
      return;
    } finally {
      next = Date.now() + 300_000;
      loading = false;
    }
  };
  void refresh();
  return (model) => {
    if (!loading && Date.now() >= next) void refresh();
    return rates.get(model);
  };
}
