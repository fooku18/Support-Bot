import { describe, expect, it } from 'vitest';
import {
  assertOptimizelyReadUrl,
  buildOptimizelyUrl,
  sendOptimizelyGet,
  type OptimizelyEndpoint,
} from '../../src/integrations/optimizely/optimizely-api.js';

const TOKEN = '2:optimizely-test-token';

const ENDPOINTS: Array<[OptimizelyEndpoint, string]> = [
  [{ name: 'projects' }, '/v2/projects?per_page=100'],
  [{ name: 'environments', projectId: '1001' }, '/flags/v1/projects/1001/environments'],
  [
    { name: 'flags', projectId: '1001', query: 'pdp banner', archived: true },
    '/flags/v1/projects/1001/flags?per_page=100&query=pdp+banner&archived=true',
  ],
  [{ name: 'flag', projectId: '1001', flagKey: 'a_b-1' }, '/flags/v1/projects/1001/flags/a_b-1'],
  [
    { name: 'ruleset', projectId: '1001', flagKey: 'f', environment: 'production' },
    '/flags/v1/projects/1001/flags/f/environments/production/ruleset',
  ],
  [
    { name: 'variations', projectId: '1001', flagKey: 'f' },
    '/flags/v1/projects/1001/flags/f/variations',
  ],
  [{ name: 'audience', audienceId: '301' }, '/v2/audiences/301'],
  [{ name: 'results', experimentId: '7001' }, '/v2/experiments/7001/results'],
  [
    {
      name: 'changes',
      projectId: '1001',
      entities: [
        { type: 'flag', id: '5' },
        { type: 'ruleset', id: '6' },
      ],
    },
    '/v2/changes?project_id=1001&per_page=25&entity=flag%3A5&entity=ruleset%3A6',
  ],
];

function recordingFetch(response: () => Response = () => new Response('{}')) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetchImpl: async (url: URL, init: RequestInit) => {
      calls.push({ url: url.href, init });
      return response();
    },
  };
}

describe('Optimizely read surface', () => {
  it.each(ENDPOINTS)('builds %o as a bodiless GET on its template', async (endpoint, path) => {
    expect(`${buildOptimizelyUrl(endpoint).pathname}${buildOptimizelyUrl(endpoint).search}`).toBe(
      path,
    );
    const f = recordingFetch();
    const result = await sendOptimizelyGet(endpoint, TOKEN, {
      timeoutMs: 1000,
      fetchImpl: f.fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0]!;
    expect(url).toBe(`https://api.optimizely.com${path}`);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('manual');
    expect(Object.keys(init.headers as Record<string, string>).sort()).toEqual([
      'accept',
      'authorization',
    ]);
  });

  const crafted: Array<[string, OptimizelyEndpoint]> = [
    ['an encoded slash in a flag key', { name: 'flag', projectId: '1001', flagKey: 'a%2Farchive' }],
    ['a path in a flag key', { name: 'flag', projectId: '1001', flagKey: 'f/archive' }],
    ['dot segments', { name: 'flag', projectId: '1001', flagKey: '..' }],
    ['a query in a flag key', { name: 'flag', projectId: '1001', flagKey: 'f?x=1' }],
    [
      'a fragment in an environment',
      {
        name: 'ruleset',
        projectId: '1001',
        flagKey: 'f',
        environment: 'production#x',
      },
    ],
    ['a non-numeric project', { name: 'environments', projectId: '1001/flags' }],
    ['a non-numeric experiment', { name: 'results', experimentId: '7001/export' }],
    ['a non-numeric audience', { name: 'audience', audienceId: '-1' }],
    [
      'an unknown change entity',
      {
        name: 'changes',
        projectId: '1001',
        entities: [{ type: 'project' as 'flag', id: '1' }],
      },
    ],
    [
      'too many change entities',
      {
        name: 'changes',
        projectId: '1001',
        entities: Array.from({ length: 5 }, (_, i) => ({ type: 'flag' as const, id: String(i) })),
      },
    ],
    [
      'a project-wide change list without a window',
      { name: 'changes', projectId: '1001', entities: [] },
    ],
    [
      'a change window that is not a UTC timestamp',
      { name: 'changes', projectId: '1001', entities: [], startTime: '2026-12-01T10:00:00+02:00' },
    ],
    [
      'a control character in the search',
      {
        name: 'flags',
        projectId: '1001',
        query: 'a\nb',
        archived: false,
      },
    ],
    [
      'an unknown endpoint',
      { name: 'archive', projectId: '1001' } as unknown as OptimizelyEndpoint,
    ],
  ];

  it.each(crafted)('refuses %s before fetch', async (_label, endpoint) => {
    const f = recordingFetch();
    await expect(
      sendOptimizelyGet(endpoint, TOKEN, { timeoutMs: 1000, fetchImpl: f.fetchImpl }),
    ).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });

  it('refuses a URL outside its template, a foreign origin and duplicate or unknown query keys', () => {
    const bad = [
      ['flag', 'https://api.optimizely.com/flags/v1/projects/1/flags/f/archived'],
      [
        'ruleset',
        'https://api.optimizely.com/flags/v1/projects/1/flags/f/environments/p/ruleset/enabled',
      ],
      ['results', 'https://api.optimizely.com/v2/experiments/1/results/export'],
      ['flag', 'https://evil.example/flags/v1/projects/1/flags/f'],
      ['flag', 'http://api.optimizely.com/flags/v1/projects/1/flags/f'],
      ['flag', 'https://user:pw@api.optimizely.com/flags/v1/projects/1/flags/f'],
      ['flags', 'https://api.optimizely.com/flags/v1/projects/1/flags?per_page=1&per_page=2'],
      ['flags', 'https://api.optimizely.com/flags/v1/projects/1/flags?method=PATCH'],
      ['changes', 'https://api.optimizely.com/v2/changes?project_id=1&project_id=2'],
    ] as const;
    for (const [name, url] of bad)
      expect(() => assertOptimizelyReadUrl(name, new URL(url)), url).toThrow(
        'outside the read-only API surface',
      );
  });

  it('answers a redirect without following it', async () => {
    const f = recordingFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
    );
    const result = await sendOptimizelyGet({ name: 'flag', projectId: '1', flagKey: 'f' }, TOKEN, {
      timeoutMs: 1000,
      fetchImpl: f.fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, category: 'redirect_refused' });
    expect(f.calls).toHaveLength(1);
  });

  it.each([
    [401, 'invalid_auth'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limit'],
    [500, 'upstream_error'],
  ])('classifies HTTP %i as %s', async (status, category) => {
    const f = recordingFetch(() => new Response('secret detail', { status }));
    const result = await sendOptimizelyGet({ name: 'flag', projectId: '1', flagKey: 'f' }, TOKEN, {
      timeoutMs: 1000,
      fetchImpl: f.fetchImpl,
    });
    expect(result).toEqual({ ok: false, httpStatus: status, category });
  });

  it('caps the body', async () => {
    const f = recordingFetch(() => new Response(JSON.stringify({ x: 'y'.repeat(100) })));
    const result = await sendOptimizelyGet({ name: 'flag', projectId: '1', flagKey: 'f' }, TOKEN, {
      timeoutMs: 1000,
      maxBytes: 50,
      fetchImpl: f.fetchImpl,
    });
    expect(result).toMatchObject({ ok: false, category: 'output_limit' });
  });
});
