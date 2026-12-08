import { describe, expect, it } from 'vitest';
import {
  OptimizelyApiProvider,
  audienceConditionText,
} from '../../src/integrations/optimizely/optimizely-provider.js';
import {
  resolveOptimizelyProject,
  validateOptimizelyOperation,
  type ValidatedOptimizelyArgs,
} from '../../src/integrations/optimizely/optimizely-operations.js';
import {
  APP,
  OTHER_PROJECT,
  PERSONAL_EMAIL,
  PERSONAL_USER_ID,
  SHOP,
  fakeOptimizely,
} from './helpers/optimizely-api.js';

const TOKEN = '2:optimizely-test-token';
const BOUNDS = { timeoutMs: 5000, maxOutputBytes: 48_000 };
const NO_RETRY = { attempts: 1, retryDelayMs: 0 };

async function ready(api = fakeOptimizely()) {
  const provider = new OptimizelyApiProvider({ token: TOKEN }, api.fetchImpl, Date.now, NO_RETRY);
  await provider.refresh();
  return { provider, api };
}

async function read(provider: OptimizelyApiProvider, args: ValidatedOptimizelyArgs) {
  const result = await provider.read(args, BOUNDS);
  return { ...result, data: result.status === 'completed' ? JSON.parse(result.output) : null };
}

describe('Optimizely operations', () => {
  it('validates the arguments of each operation', () => {
    expect(validateOptimizelyOperation('flag', { flagKey: 'shop_banner' })).toEqual({
      kind: 'flag',
      flagKey: 'shop_banner',
      environment: 'production',
    });
    expect(validateOptimizelyOperation('search', { query: ' pdp ', project: 'Shop' })).toEqual({
      kind: 'search',
      query: 'pdp',
      archived: false,
      project: 'Shop',
    });
    for (const [op, args] of [
      ['archive', { flagKey: 'f' }],
      ['flag', { flagKey: 'f/archive' }],
      ['flag', { flagKey: 'f', method: 'PATCH' }],
      ['results', { flagKey: 'f', experimentId: '7001' }],
      ['changes', { flagKey: 'f', page: 2 }],
      ['search', { query: 'x'.repeat(101) }],
      ['search', { query: 'a', archived: 'yes' }],
    ] as const)
      expect(
        () => validateOptimizelyOperation(op, args),
        `${op} ${JSON.stringify(args)}`,
      ).toThrow();
  });

  it('resolves a project by name or ID among the discovered ones only', () => {
    expect(resolveOptimizelyProject([SHOP, APP], 'shop')).toEqual(SHOP);
    expect(resolveOptimizelyProject([SHOP, APP], '1002')).toEqual(APP);
    expect(resolveOptimizelyProject([SHOP], undefined)).toEqual(SHOP);
    expect(() => resolveOptimizelyProject([SHOP, APP], undefined)).toThrow('name the project');
    expect(() => resolveOptimizelyProject([SHOP, APP], OTHER_PROJECT)).toThrow('not available');
  });

  it('prefers an exact ID and refuses a name shared by two projects', () => {
    const numeric = { name: '1002', projectId: '1009' };
    expect(resolveOptimizelyProject([numeric, APP], '1002')).toEqual(APP);
    const twin = { name: 'SHOP', projectId: '1005' };
    expect(() => resolveOptimizelyProject([SHOP, twin], 'shop')).toThrow('more than one');
    expect(resolveOptimizelyProject([SHOP, twin], '1005')).toEqual(twin);
  });

  it('hides condition values of personal attributes', () => {
    expect(
      audienceConditionText(
        JSON.stringify([
          'or',
          { name: 'user_id', match_type: 'exact', value: 'U1' },
          { name: 'x-storefront', match_type: 'exact', value: 'de' },
        ]),
      ),
    ).toBe('(user_id exact <hidden> OR x-storefront exact "de")');
  });
});

describe('Optimizely provider', () => {
  it('discovers the active flag projects of the token and probes their environments', async () => {
    const { provider, api } = await ready();
    expect(provider.state).toMatchObject({
      ready: true,
      status: 'ready',
      detail: 'read-only API access to App, Shop',
      projects: [
        { ...APP, environments: ['production'] },
        {
          ...SHOP,
          description: 'The web shop and its webviews',
          environments: ['production', 'development'],
        },
      ],
    });
    expect(provider.state.projects[0]).not.toHaveProperty('description');
    expect(api.seen.map((r) => r.url)).toEqual([
      '/v2/projects?per_page=100',
      '/flags/v1/projects/1002/environments',
      '/flags/v1/projects/1001/environments',
    ]);
    expect(provider.secrets()).toEqual([TOKEN]);
  });

  it('keeps at most ten projects by name and says how many it left out', async () => {
    const listing = Array.from({ length: 12 }, (_, i) => ({
      id: 2000 + i,
      name: `P${String(i).padStart(2, '0')}`,
      status: 'active',
      is_flags_enabled: true,
    }));
    const environments = Object.fromEntries(
      listing.map((p) => [
        `/flags/v1/projects/${p.id}/environments`,
        () => Response.json({ items: [{ key: 'production', archived: false }] }),
      ]),
    );
    const { provider } = await ready(
      fakeOptimizely({ '/v2/projects': Response.json(listing), ...environments }),
    );
    expect(provider.state.projects.map((p) => p.name)).toEqual(
      listing.slice(0, 10).map((p) => p.name),
    );
    expect(provider.state.detail).toContain('(2 more not listed)');
    const hidden = await ready(
      fakeOptimizely({
        '/v2/projects': Response.json(listing),
        ...environments,
        '/flags/v1/projects/2000/environments': new Response('', { status: 403 }),
      }),
    );
    expect(hidden.provider.state.projects.map((p) => p.name)).toEqual(
      listing.slice(1, 11).map((p) => p.name),
    );
    expect(hidden.provider.state.detail).toContain('(1 more not listed)');
  });

  it('says when the project listing filled its only page', async () => {
    const listing = Array.from({ length: 100 }, (_, i) => ({
      id: 3000 + i,
      name: `Q${String(i).padStart(3, '0')}`,
      status: 'active',
      is_flags_enabled: i === 0,
    }));
    const { provider } = await ready(
      fakeOptimizely({
        '/v2/projects': Response.json(listing),
        '/flags/v1/projects/3000/environments': Response.json({
          items: [{ key: 'production', archived: false }],
        }),
      }),
    );
    expect(provider.state.detail).toBe(
      'read-only API access to Q000 (only the first page of projects read)',
    );
  });

  it('skips a listed project whose flags the token cannot read', async () => {
    const { provider } = await ready(
      fakeOptimizely({ '/flags/v1/projects/1002/environments': new Response('', { status: 403 }) }),
    );
    expect(provider.state).toMatchObject({ ready: true });
    expect(provider.state.projects.map((p) => p.projectId)).toEqual([SHOP.projectId]);
  });

  it('is not ready when the token is rejected or reads no flag project', async () => {
    const rejected = await ready(
      fakeOptimizely({ '/v2/projects': new Response('', { status: 401 }) }),
    );
    expect(rejected.provider.state).toMatchObject({ ready: false, status: 'invalid_auth' });
    const empty = await ready(
      fakeOptimizely({
        '/v2/projects': Response.json([{ id: 1003, status: 'active', is_flags_enabled: false }]),
      }),
    );
    expect(empty.provider.state).toMatchObject({ ready: false, status: 'no_projects' });
  });

  it('refuses a project the token did not list without a request', async () => {
    const { provider, api } = await ready();
    const before = api.seen.length;
    const result = await provider.read(
      { kind: 'flag', flagKey: 'shop_banner', environment: 'production', project: OTHER_PROJECT },
      BOUNDS,
    );
    expect(result).toMatchObject({ status: 'not_run' });
    expect(api.seen.length).toBe(before);
  });

  it('lists every discovered project for an empty search without naming one', async () => {
    const { provider, api } = await ready();
    const before = api.seen.length;
    const result = await read(provider, { kind: 'search', query: '', archived: false });
    expect(result.status).toBe('completed');
    expect(result.data.projects.map((p: { projectId: string }) => p.projectId)).toEqual([
      APP.projectId,
      SHOP.projectId,
    ]);
    expect(result.data.projects[1].description).toBe('The web shop and its webviews');
    expect(api.seen.length).toBe(before);
  });

  it('searches flags with running experiments first, and returns a whole page without a partial note', async () => {
    const { provider } = await ready();
    const { data } = await read(provider, {
      kind: 'search',
      query: 'banner',
      archived: false,
      project: 'Shop',
    });
    expect(data.flags.map((f: { key: string }) => f.key)).toEqual([
      'shop_banner',
      'shop_banner_old',
    ]);
    expect(data.flags[0].environments[0].rules[0]).toMatchObject({
      key: 'banner_test',
      percentIncluded: 50,
    });
    expect(data.partial).toBeUndefined();
  });

  it('reads one flag with its rules, audiences and variables, and never returns personal values', async () => {
    const { provider, api } = await ready();
    const result = await read(provider, {
      kind: 'flag',
      flagKey: 'shop_banner',
      environment: 'production',
      project: 'Shop',
    });
    expect(result.status).toBe('completed');
    const { data } = result;
    expect(data.flag).toMatchObject({ key: 'shop_banner', owner: 'owner@example.com' });
    expect(data.otherEnvironments).toEqual([
      {
        environment: 'development',
        enabled: false,
        status: 'paused',
        rules: ['banner_dev (a/b, paused)'],
      },
    ]);
    expect(data.environment.rules.map((r: { key: string }) => r.key)).toEqual([
      'banner_test',
      'banner_rollout',
    ]);
    expect(data.environment.rules[0]).toMatchObject({
      audience: 'Testers in DE',
      percentIncluded: 50,
      variations: [
        { key: 'a', percent: 50 },
        { key: 'b', percent: 50 },
      ],
      allowListedUsers: 1,
      metrics: ['Clicks'],
    });
    expect(data.environment.rules[0].audiences[0].conditions).toBe(
      '(x-storefront exact "de" AND user_id exact <hidden>)',
    );
    expect(data.environment.rules[1].audiences[0].conditions).toBe('email substring <hidden>');
    expect(data.variations[1]).toMatchObject({ key: 'b', variables: { banner_text: 'Hey' } });
    expect(result.output).not.toContain(PERSONAL_USER_ID);
    expect(result.output).not.toContain(PERSONAL_EMAIL);
    expect(api.seen.every((r) => r.method === 'GET' && !r.hasBody)).toBe(true);
  });

  it('says when a flag does not exist', async () => {
    const { provider } = await ready();
    const { data } = await read(provider, {
      kind: 'flag',
      flagKey: 'gone',
      environment: 'production',
      project: 'Shop',
    });
    expect(data).toMatchObject({ found: false });
  });

  it('reads results of the experiment rule taken from the ruleset, never from the model', async () => {
    const { provider, api } = await ready();
    const { data } = await read(provider, {
      kind: 'results',
      flagKey: 'shop_banner',
      environment: 'production',
      project: 'Shop',
    });
    expect(data).toMatchObject({ rule: 'banner_test', isStale: false });
    expect(data.metrics[0]).toMatchObject({ name: 'Clicks', primary: true });
    expect(data.metrics[0].variations[1].lift).toMatchObject({ value: 0.2, isSignificant: true });
    expect(api.seen.map((r) => r.url).slice(-2)).toEqual([
      '/flags/v1/projects/1001/flags/shop_banner/environments/production/ruleset',
      '/v2/experiments/7001/results',
    ]);
    const missing = await provider.read(
      {
        kind: 'results',
        flagKey: 'shop_banner',
        environment: 'production',
        ruleKey: 'nope',
        project: 'Shop',
      },
      BOUNDS,
    );
    expect(missing).toMatchObject({ status: 'failed' });
    expect(missing.output).toContain('nope is not an experiment rule');
    expect(missing.output).toContain('banner_test');
  });

  it('reads the change history of a flag and its rulesets without audience, allow-list or variable values', async () => {
    const { provider, api } = await ready();
    const result = await read(provider, {
      kind: 'changes',
      flagKey: 'shop_banner',
      project: 'Shop',
    });
    expect(api.seen.at(-1)!.url).toBe(
      '/v2/changes?project_id=1001&per_page=25&entity=flag%3A501&entity=ruleset%3A9001&entity=ruleset%3A9002',
    );
    const [change] = result.data.changes;
    expect(change).toMatchObject({ author: 'editor@example.com', environment: 'production' });
    expect(change.changes).toEqual([
      { property: 'enabled', before: false, after: true },
      {
        property: 'rule banner_test',
        before: { enabled: false, archived: null, percentIncluded: 0, variations: { a: 50 } },
        after: { enabled: true, archived: null, percentIncluded: 50, variations: { a: 50 } },
      },
    ]);
    expect(change.otherChanges).toEqual(['audience_conditions']);
    expect(result.output).not.toContain(PERSONAL_USER_ID);
    expect(result.output).not.toContain(PERSONAL_EMAIL);
  });

  it('lists every change of a project in a window, each naming its flag and rule', async () => {
    const rule = (flag: string, name: string, created: string) => ({
      created,
      environment: { key: 'production' },
      entity: {
        type: 'rule',
        name,
        api_url: `https://api.optimizely.com/v2/projects/1001/flags/${flag}/rules/production/edit/x`,
      },
      summary: `Updated rule '${name}'`,
      source: 'ui',
      user: { email: 'editor@example.com' },
      changes: [{ property: 'enabled', before: false, after: true }],
    });
    const api = fakeOptimizely({
      '/v2/changes': () =>
        Response.json([
          rule('uts_proxy', 'A/A test', '2026-12-01T10:27:00Z'),
          { ...rule('x', 'Project setting', '2026-12-01T10:00:00Z'), entity: { type: 'project' } },
        ]),
    });
    const { provider } = await ready(api);
    const result = await read(provider, {
      kind: 'changes',
      project: 'Shop',
      since: '2026-12-01T10:00:00Z',
      until: '2026-12-01T11:00:00Z',
    });
    expect(api.seen.at(-1)!.url).toBe(
      '/v2/changes?project_id=1001&per_page=25&start_time=2026-12-01T10%3A00%3A00Z&end_time=2026-12-01T11%3A00%3A00Z',
    );
    expect(result.data).toMatchObject({
      since: '2026-12-01T10:00:00Z',
      until: '2026-12-01T11:00:00Z',
    });
    expect(result.data.changes).toMatchObject([
      { flag: 'uts_proxy', name: 'A/A test', entity: 'rule', time: '2026-12-01T10:27:00Z' },
      { entity: 'project' },
    ]);
    expect(result.data.changes[1]).not.toHaveProperty('flag');
    expect(result.data.note).toMatch(/^Every change in the window/);
  });

  it('narrows a flag history to a window, and validates the window', async () => {
    const { provider, api } = await ready();
    const windowed = await read(provider, {
      kind: 'changes',
      flagKey: 'shop_banner',
      project: 'Shop',
      since: '2026-11-01T00:00:00Z',
    });
    expect(windowed.data).toMatchObject({ flag: 'shop_banner', since: '2026-11-01T00:00:00Z' });
    expect(windowed.data.note).toMatch(/^The last 25 changes in the window/);
    expect(api.seen.at(-1)!.url).toBe(
      '/v2/changes?project_id=1001&per_page=25&start_time=2026-11-01T00%3A00%3A00Z&entity=flag%3A501&entity=ruleset%3A9001&entity=ruleset%3A9002',
    );
    expect(validateOptimizelyOperation('changes', { since: '2026-12-01T12:00:00+02:00' })).toEqual({
      kind: 'changes',
      since: '2026-12-01T10:00:00Z',
    });
    expect(() => validateOptimizelyOperation('changes', {})).toThrow(
      "name a flagKey, or since for the project's changes",
    );
    expect(() => validateOptimizelyOperation('changes', { until: '2026-12-01T10:00:00Z' })).toThrow(
      "name a flagKey, or since for the project's changes",
    );
    for (const bad of [
      '2026-12-01',
      'yesterday',
      '2026-13-01T00:00:00Z',
      '2026-11-31T00:00:00Z',
      5,
    ])
      expect(() => validateOptimizelyOperation('changes', { since: bad }), String(bad)).toThrow(
        'since must be an RFC 3339 timestamp',
      );
    expect(() =>
      validateOptimizelyOperation('changes', {
        since: '2026-12-01T11:00:00Z',
        until: '2026-12-01T10:00:00Z',
      }),
    ).toThrow('since must not be later than until');
  });

  it('marks readiness stale when a call is rejected, and maps errors to fixed sentences', async () => {
    const api = fakeOptimizely({
      '/flags/v1/projects/1001/flags/shop_banner': () =>
        new Response('token details', { status: 401 }),
    });
    const { provider } = await ready(api);
    expect(provider.isStale()).toBe(false);
    const result = await provider.read(
      { kind: 'flag', flagKey: 'shop_banner', environment: 'production', project: 'Shop' },
      BOUNDS,
    );
    expect(result).toMatchObject({ status: 'failed', errorCategory: 'invalid_auth' });
    expect(result.output).not.toContain('token details');
    expect(provider.isStale()).toBe(true);
  });

  it('shortens an answer to the byte bound', async () => {
    const { provider } = await ready();
    const result = await provider.read(
      { kind: 'flag', flagKey: 'shop_banner', environment: 'production', project: 'Shop' },
      { ...BOUNDS, maxOutputBytes: 1500 },
    );
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1500);
    expect(result.status).toBe('completed');
    expect(JSON.parse(result.output).truncated).toBeTruthy();
  });
});
