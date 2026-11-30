import type { OptimizelyFetch } from '../../../src/integrations/optimizely/optimizely-api.js';

export const SHOP = { name: 'Shop', projectId: '1001' };
export const APP = { name: 'App', projectId: '1002' };
export const OTHER_PROJECT = '1003';
export const PERSONAL_USER_ID = 'U-PERSONAL-123';
export const PERSONAL_EMAIL = 'someone@example.org';

const rules = {
  banner_test: {
    key: 'banner_test',
    name: 'Banner test',
    type: 'a/b',
    status: 'running',
    enabled: true,
    audience_conditions: ['or', { audience_id: 301 }],
    audience_ids: [301],
    percentage_included: 5000,
    variations: {
      a: { key: 'a', percentage_included: 5000 },
      b: { key: 'b', percentage_included: 5000 },
    },
    allow_list: { [PERSONAL_USER_ID]: { user_id: PERSONAL_USER_ID, variation: { key: 'b' } } },
    metrics: [{ display_title: 'Clicks', event_id: 11 }],
    hypothesis: 'More clicks',
    layer_experiment_id: 7001,
    created_time: '2026-11-01T00:00:00Z',
    updated_time: '2026-11-02T00:00:00Z',
    fetch_results_ui_url: 'https://app.optimizely.com/v2/projects/1001/results/1/experiments/7001',
  },
  banner_rollout: {
    key: 'banner_rollout',
    name: 'Banner rollout',
    type: 'targeted_delivery',
    status: 'running',
    enabled: true,
    audience_conditions: [],
    audience_ids: [302],
    percentage_included: 10000,
    variations: { a: { key: 'a', percentage_included: 10000 } },
    allow_list: {},
    metrics: [],
  },
};

const fixtures: Record<string, unknown> = {
  '/v2/projects': [
    { id: 1002, name: 'App', description: '', status: 'active', is_flags_enabled: true },
    {
      id: 1001,
      name: 'Shop',
      description: 'The web shop\n  and its webviews',
      status: 'active',
      is_flags_enabled: true,
    },
    { id: 1003, name: 'Web', status: 'active', is_flags_enabled: false },
    { id: 1004, name: 'Old', status: 'archived', is_flags_enabled: true },
  ],
  '/flags/v1/projects/1001/environments': {
    items: [
      { key: 'production', archived: false },
      { key: 'development', archived: false },
      { key: 'testing', archived: true },
    ],
  },
  '/flags/v1/projects/1002/environments': { items: [{ key: 'production', archived: false }] },
  '/flags/v1/projects/1001/flags': {
    total_count: 2,
    items: [
      {
        key: 'shop_banner_old',
        name: 'Old banner',
        archived: false,
        environments: {
          production: { enabled: false, status: 'paused', rules_detail: [] },
        },
      },
      {
        key: 'shop_banner',
        name: 'Banner',
        archived: false,
        environments: {
          production: {
            enabled: true,
            status: 'running',
            rules_detail: [
              {
                key: 'banner_test',
                type: 'a/b',
                status: 'running',
                enabled: true,
                traffic_allocation: 5000,
                primary_metric: 'Clicks',
                days_running: 3,
              },
            ],
          },
        },
      },
    ],
  },
  '/flags/v1/projects/1001/flags/shop_banner': {
    id: 501,
    key: 'shop_banner',
    name: 'Banner',
    description: 'The shop banner',
    archived: false,
    created_by_user_email: 'owner@example.com',
    created_time: '2026-10-01T00:00:00Z',
    updated_time: '2026-11-02T00:00:00Z',
    variable_definitions: {
      banner_text: { key: 'banner_text', type: 'string', default_value: 'Hello' },
    },
    environments: {
      production: { enabled: true, status: 'running', rules_detail: [] },
      development: {
        enabled: false,
        status: 'paused',
        rules_detail: [{ key: 'banner_dev', type: 'a/b', status: 'paused' }],
      },
    },
  },
  '/flags/v1/projects/1001/flags/shop_banner/environments/production/ruleset': {
    id: 9001,
    enabled: true,
    default_variation_key: 'off',
    rule_priorities: ['banner_test', 'banner_rollout'],
    rules,
  },
  '/flags/v1/projects/1001/flags/shop_banner/environments/development/ruleset': {
    id: 9002,
    enabled: false,
    rule_priorities: [],
    rules: {},
  },
  '/flags/v1/projects/1001/flags/shop_banner/variations': {
    items: [
      { key: 'a', name: 'A', enabled: true, variables: { banner_text: { value: 'Hi' } } },
      { key: 'b', name: 'B', enabled: true, variables: { banner_text: { value: 'Hey' } } },
    ],
  },
  '/v2/audiences/301': {
    name: 'Testers in DE',
    conditions: JSON.stringify([
      'and',
      ['or', { name: 'x-storefront', match_type: 'exact', value: 'de' }],
      ['or', { name: 'user_id', match_type: 'exact', value: PERSONAL_USER_ID }],
    ]),
  },
  '/v2/audiences/302': {
    name: 'Staff',
    conditions: JSON.stringify([
      'or',
      { name: 'email', match_type: 'substring', value: PERSONAL_EMAIL },
    ]),
  },
  '/v2/experiments/7001/results': {
    start_time: '2026-11-01T00:00:00Z',
    last_calculated_time: '2026-11-03T00:00:00Z',
    is_stale: false,
    confidence_threshold: 0.9,
    reach: {
      total_count: 200,
      variations: { '1': { name: 'a', count: 100, variation_reach: 0.5 } },
    },
    metrics: [
      {
        name: 'Clicks',
        aggregator: 'unique',
        scope: 'visitor',
        winning_direction: 'increasing',
        results: {
          '1': { name: 'a', is_baseline: true, samples: 100, value: 10 },
          '2': {
            name: 'b',
            is_baseline: false,
            samples: 100,
            value: 12,
            lift: {
              value: 0.2,
              confidence_interval: [0.1, 0.3],
              significance: 0.95,
              is_significant: true,
              lift_status: 'better',
              visitors_remaining: 0,
            },
          },
        },
      },
    ],
  },
  '/v2/changes': [
    {
      created: '2026-11-02T00:00:00Z',
      environment: { key: 'production' },
      entity: { type: 'ruleset' },
      summary: 'Updated ruleset',
      source: 'ui',
      user: { email: 'editor@example.com' },
      changes: [
        { property: 'enabled', before: false, after: true },
        {
          property: 'rules',
          before: {
            banner_test: {
              enabled: false,
              percentage_included: 0,
              audience_conditions: [],
              allow_list: {},
              variations: { a: { percentage_included: 5000 } },
            },
          },
          after: {
            banner_test: {
              enabled: true,
              percentage_included: 5000,
              audience_conditions: ['or', { audience_id: 301 }],
              allow_list: { [PERSONAL_USER_ID]: { user_id: PERSONAL_USER_ID } },
              variations: { a: { percentage_included: 5000 } },
            },
          },
        },
        { property: 'audience_conditions', before: '[]', after: PERSONAL_EMAIL },
        { property: 'updated_time', before: 'x', after: 'y' },
      ],
    },
  ],
};

export interface SeenRequest {
  method: string;
  url: string;
  hasBody: boolean;
  authorization: string | null;
}

export function fakeOptimizely(overrides: Record<string, Response | (() => Response)> = {}) {
  const seen: SeenRequest[] = [];
  const fetchImpl: OptimizelyFetch = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    seen.push({
      method: init.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      hasBody: init.body !== undefined && init.body !== null,
      authorization: headers.get('authorization'),
    });
    const override = overrides[url.pathname];
    if (override !== undefined) return typeof override === 'function' ? override() : override;
    if (!(url.pathname in fixtures))
      return new Response('{"message":"not found"}', { status: 404 });
    return new Response(JSON.stringify(fixtures[url.pathname]), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, seen };
}
