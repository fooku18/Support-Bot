import { describe, expect, it } from 'vitest';
import {
  assertOpsgenieReadUrl,
  buildOpsgenieUrl,
  sendOpsgenieGet,
  type OpsgenieEndpoint,
} from '../../src/integrations/opsgenie/opsgenie-api.js';
import { ALERT_ID, TEAM_ALPHA } from './helpers/opsgenie-api.js';

const KEY = 'opsgenie-test-key-0001';

const ENDPOINTS: Array<[OpsgenieEndpoint, string]> = [
  [{ name: 'account' }, '/v2/account'],
  [{ name: 'integrations' }, '/v2/integrations'],
  [{ name: 'teams' }, '/v2/teams'],
  [{ name: 'escalations' }, '/v2/escalations'],
  [{ name: 'onCalls' }, '/v2/schedules/on-calls?flat=false'],
  [
    { name: 'onCalls', date: '2026-12-09T20:00:00.000Z' },
    '/v2/schedules/on-calls?flat=false&date=2026-12-09T20%3A00%3A00.000Z',
  ],
  [{ name: 'routingRules', teamId: TEAM_ALPHA }, `/v2/teams/${TEAM_ALPHA}/routing-rules`],
  [{ name: 'alertPolicies', teamId: TEAM_ALPHA }, `/v2/policies/alert?teamId=${TEAM_ALPHA}`],
  [
    { name: 'alert', alertId: ALERT_ID, identifierType: 'id' },
    `/v2/alerts/${ALERT_ID}?identifierType=id`,
  ],
  [
    { name: 'alert', alertId: '4242', identifierType: 'tiny' },
    '/v2/alerts/4242?identifierType=tiny',
  ],
  [
    { name: 'alertLogs', alertId: '4242', identifierType: 'tiny' },
    '/v2/alerts/4242/logs?identifierType=tiny&limit=10&order=desc',
  ],
  [
    { name: 'alertByAlias', alias: 'dd-monitor:1.2_x' },
    '/v2/alerts?query=alias%3A%22dd-monitor%3A1.2_x%22&limit=1',
  ],
];

function recordingFetch(response: () => Response = () => new Response('{"data":{}}')) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetchImpl: async (url: URL, init: RequestInit) => {
      calls.push({ url: url.href, init });
      return response();
    },
  };
}

const send = (endpoint: OpsgenieEndpoint, f: ReturnType<typeof recordingFetch>) =>
  sendOpsgenieGet(endpoint, KEY, { timeoutMs: 1000, fetchImpl: f.fetchImpl });

describe('Opsgenie read surface', () => {
  it.each(ENDPOINTS)('builds %o as a bodiless GET on its template', async (endpoint, path) => {
    const built = buildOpsgenieUrl(endpoint);
    expect(`${built.pathname}${built.search}`).toBe(path);
    const f = recordingFetch();
    expect((await send(endpoint, f)).ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0]!;
    expect(url).toBe(`https://api.opsgenie.com${path}`);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('manual');
    expect(init.headers).toEqual({ accept: 'application/json', authorization: `GenieKey ${KEY}` });
  });

  const crafted: Array<[string, OpsgenieEndpoint]> = [
    ['dot segments as an alert', { name: 'alert', alertId: '..', identifierType: 'tiny' }],
    ['an encoded slash', { name: 'alert', alertId: '42%2Flogs', identifierType: 'tiny' }],
    ['a query in an alert', { name: 'alert', alertId: '42?x=1', identifierType: 'tiny' }],
    ['a fragment in an alert', { name: 'alertLogs', alertId: '42#x', identifierType: 'tiny' }],
    ['an over-long tiny ID', { name: 'alert', alertId: '12345678901', identifierType: 'tiny' }],
    ['a tiny ID as a full ID', { name: 'alert', alertId: '4242', identifierType: 'id' }],
    [
      'an unknown identifier type',
      { name: 'alert', alertId: '4242', identifierType: 'alias' as 'id' },
    ],
    ['a path in a team ID', { name: 'routingRules', teamId: `${TEAM_ALPHA}/../users` }],
    ['a team name as team ID', { name: 'alertPolicies', teamId: 'day_alpha' }],
    ['an alias with a space', { name: 'alertByAlias', alias: 'a b' }],
    ['an alias with a quote', { name: 'alertByAlias', alias: 'a" OR status:"open' }],
    ['dot segments as an alias', { name: 'alertByAlias', alias: '..' }],
    ['an on-call time in another form', { name: 'onCalls', date: '2026-12-09T20:00:00+01:00' }],
    ['an unknown endpoint', { name: 'users' } as unknown as OpsgenieEndpoint],
  ];

  it.each(crafted)('refuses %s before fetch', async (_label, endpoint) => {
    const f = recordingFetch();
    await expect(send(endpoint, f)).rejects.toThrow();
    expect(f.calls).toEqual([]);
  });

  it('refuses a URL outside its template, a foreign origin and duplicate or unknown query keys', () => {
    const bad = [
      ['teams', 'https://api.opsgenie.com/v2/users'],
      ['alert', 'https://api.opsgenie.com/v2/alerts/42/acknowledge'],
      ['alert', 'https://api.opsgenie.com/v2/alerts/abc'],
      ['routingRules', `https://api.opsgenie.com/v2/teams/${TEAM_ALPHA}/routing-rules/1`],
      ['teams', 'https://api.eu.opsgenie.com/v2/teams'],
      ['teams', 'http://api.opsgenie.com/v2/teams'],
      ['teams', 'https://user:pw@api.opsgenie.com/v2/teams'],
      ['teams', 'https://api.opsgenie.com/v2/teams#x'],
      ['alert', 'https://api.opsgenie.com/v2/alerts/42?identifierType=tiny&identifierType=id'],
      ['alertByAlias', 'https://api.opsgenie.com/v2/alerts?query=x&limit=1&offset=5'],
    ] as const;
    for (const [name, url] of bad)
      expect(() => assertOpsgenieReadUrl(name, new URL(url)), url).toThrow(
        'outside the read-only API surface',
      );
  });

  it('answers a redirect without following it', async () => {
    const f = recordingFetch(
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
    );
    expect(await send({ name: 'teams' }, f)).toMatchObject({
      ok: false,
      category: 'redirect_refused',
    });
    expect(f.calls).toHaveLength(1);
  });

  it.each([
    [401, 'invalid_auth'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limit'],
    [500, 'upstream_error'],
  ])('classifies HTTP %i as %s without a retry', async (status, category) => {
    const f = recordingFetch(() => new Response('{"message":"detail"}', { status }));
    expect(await send({ name: 'teams' }, f)).toEqual({ ok: false, category });
    expect(f.calls).toHaveLength(1);
  });

  it('caps the body at 2 MB', async () => {
    const f = recordingFetch(() => new Response(JSON.stringify({ data: 'y'.repeat(2_000_000) })));
    expect(await send({ name: 'teams' }, f)).toMatchObject({
      ok: false,
      category: 'output_limit',
    });
  });
});
