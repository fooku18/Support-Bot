import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { parseModelKeys } from '../src/models.js';

const catalog = JSON.stringify([
  { key: 'sonnet', route: 'anthropic', model: 'claude-sonnet', webSearch: true },
  { key: 'opus', route: 'vertex-claude', model: 'claude-opus@20250514' },
]);

describe('parseModelKeys', () => {
  it('reads the keys of MODEL_CATALOG and the default key', () => {
    expect(parseModelKeys(catalog, 'sonnet')).toMatchObject({
      models: { keys: ['sonnet', 'opus'], defaultKey: 'sonnet' },
      problems: [],
    });
  });

  it('hides the model controls without an allowlist', () => {
    expect(parseModelKeys('', '')).toEqual({ models: null, problems: [] });
  });

  it('fails closed on malformed lists and a default outside the list', () => {
    const entry = (key: string) => ({ key, route: 'anthropic', model: `claude-${key}` });
    const list = (...keys: string[]) => JSON.stringify(keys.map(entry));
    for (const [models, defaultKey, problem] of [
      ['sonnet', 'sonnet', 'MODEL_CATALOG must be a JSON array'],
      ['', 'sonnet', 'MODEL_CATALOG must be a JSON array'],
      [list('default'), 'default', 'MODEL_CATALOG entry has an invalid or duplicate key'],
      [list('Sonnet'), 'Sonnet', 'MODEL_CATALOG entry has an invalid or duplicate key'],
      [list('sonnet', 'sonnet'), 'sonnet', 'MODEL_CATALOG entry has an invalid or duplicate key'],
      [list('sonnet'), 'opus', 'MODEL_DEFAULT_KEY must name a key in MODEL_CATALOG'],
    ] as const) {
      expect(parseModelKeys(models, defaultKey)).toEqual({
        models: null,
        problems: [`- ${problem}`],
      });
    }
  });

  it('is part of the admin configuration and names variables only', () => {
    const env: Record<string, string> = {
      ADMIN_PUBLIC_URL: 'https://admin.example.test',
      ADMIN_INTERNAL_TOKEN: 'i'.repeat(32),
      ADMIN_ADAPTER_TOKEN: 'a'.repeat(32),
      ADMIN_STORE_KEY: 'a'.repeat(64),
      ADMIN_SESSION_KEY: 'b'.repeat(64),
      SLACK_CLIENT_ID: 'client',
      SLACK_CLIENT_SECRET: 'secret',
      MODEL_CATALOG: catalog,
      MODEL_DEFAULT_KEY: 'opus',
    };
    expect(loadConfig((name) => env[name]).models).toMatchObject({
      keys: ['sonnet', 'opus'],
      defaultKey: 'opus',
    });
    expect(() => loadConfig((name) => ({ ...env, MODEL_DEFAULT_KEY: 'haiku' })[name])).toThrow(
      /MODEL_DEFAULT_KEY/,
    );
  });
});
