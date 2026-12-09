import { describe, expect, it } from 'vitest';
import {
  MAX_OPSGENIE_REQUESTS_PER_CALL,
  OpsgenieApiProvider,
} from '../../src/integrations/opsgenie/opsgenie-provider.js';
import {
  parseOpsgenieAlert,
  validateOpsgenieOperation,
  type ValidatedOpsgenieArgs,
} from '../../src/integrations/opsgenie/opsgenie-operations.js';
import {
  ALERT_ALIAS,
  ALERT_CONTENT,
  ALERT_ID,
  ALERT_TINY,
  TEAM_BETA,
  fakeOpsgenie,
} from './helpers/opsgenie-api.js';

const KEY = 'opsgenie-test-key-0001';
const BOUNDS = { timeoutMs: 5000, maxOutputBytes: 48_000 };
const NO_RETRY = { attempts: 1, retryDelayMs: 0 };
const NOW = Date.parse('2026-12-08T12:00:00Z');

const providerOf = (api: ReturnType<typeof fakeOpsgenie>) =>
  new OpsgenieApiProvider({ key: KEY }, api.fetchImpl, Date.now, NO_RETRY);

async function ready(api = fakeOpsgenie()) {
  const provider = providerOf(api);
  await provider.refresh();
  api.seen.splice(0);
  return { provider, api };
}

async function read(provider: OpsgenieApiProvider, args: ValidatedOpsgenieArgs) {
  const result = await provider.read(args, BOUNDS);
  return { ...result, data: result.status === 'completed' ? JSON.parse(result.output) : null };
}

const routing = (target: string, at?: string): ValidatedOpsgenieArgs => ({
  kind: 'routing',
  target,
  ...(at ? { at } : {}),
});

describe('Opsgenie operations', () => {
  it('validates the arguments of each operation and normalizes the on-call time', () => {
    expect(
      validateOpsgenieOperation('routing', { target: ' @opsgenie-day_alpha_datadog ' }, NOW),
    ).toEqual({ kind: 'routing', target: '@opsgenie-day_alpha_datadog' });
    expect(
      validateOpsgenieOperation('routing', { target: 'x', at: '2026-12-08T23:00:00+01:00' }, NOW),
    ).toEqual({ kind: 'routing', target: 'x', at: '2026-12-08T22:00:00.000Z' });
    expect(
      validateOpsgenieOperation('routing', { target: 'x', at: '2026-12-08t22:00:00z' }, NOW),
    ).toEqual({ kind: 'routing', target: 'x', at: '2026-12-08T22:00:00.000Z' });
    expect(
      validateOpsgenieOperation('routing', { target: 'x', at: '2027-03-08T12:00:00Z' }, NOW),
    ).toEqual({ kind: 'routing', target: 'x', at: '2027-03-08T12:00:00.000Z' });
    expect(validateOpsgenieOperation('alertStatus', { alert: ALERT_TINY }, NOW)).toEqual({
      kind: 'alertStatus',
      alert: ALERT_TINY,
    });
    for (const [op, args] of [
      ['acknowledge', { alert: '1' }],
      ['routing', { target: 'x', method: 'POST' }],
      ['routing', { target: '' }],
      ['routing', { target: 'x'.repeat(201) }],
      ['routing', { target: 'a\nb' }],
      ['routing', { target: 'x', at: 'tonight' }],
      ['routing', { target: 'x', at: '2026-12-08T22:00:00' }],
      ['routing', { target: 'x', at: '2026-12-07T12:00:00Z' }],
      ['routing', { target: 'x', at: '2027-03-08T12:00:01Z' }],
      ['routing', { target: 'x', at: '2026-02-30T12:00:00Z' }],
      ['alertStatus', { alert: '1', target: 'x' }],
      ['alertStatus', { alert: 'a b' }],
    ] as const)
      expect(
        () => validateOpsgenieOperation(op, args, NOW),
        `${op} ${JSON.stringify(args)}`,
      ).toThrow();
  });

  it('reads an alert from a link, a tiny ID, an alert ID or an alias', () => {
    for (const link of [
      `https://acme.app.opsgenie.com/alert/detail/${ALERT_ID}/details`,
      `https://app.opsgenie.com/alert/detail/${ALERT_ID}`,
      `https://app.eu.opsgenie.com/alert/detail/${ALERT_ID}/logs?x=1#y`,
    ])
      expect(parseOpsgenieAlert(link), link).toEqual({ alertId: ALERT_ID, identifierType: 'id' });
    expect(parseOpsgenieAlert(ALERT_TINY)).toEqual({ alertId: ALERT_TINY, identifierType: 'tiny' });
    expect(parseOpsgenieAlert(ALERT_ID)).toEqual({ alertId: ALERT_ID, identifierType: 'id' });
    expect(parseOpsgenieAlert(ALERT_ALIAS)).toEqual({ alias: ALERT_ALIAS });
  });

  it.each([
    ['dot segments', '..'],
    ['dot segments in a link', 'https://acme.app.opsgenie.com/alert/detail/../../v2/users'],
    ['an encoded slash', '42%2Flogs'],
    ['an encoded slash in a link', 'https://app.opsgenie.com/alert/detail/42%2Flogs'],
    ['a query', '42?identifierType=id'],
    ['a fragment', '42#x'],
    ['a foreign link host', `https://evil.example/alert/detail/${ALERT_ID}`],
    ['a look-alike host', `https://app.opsgenie.com.evil.example/alert/detail/${ALERT_ID}`],
    ['a plain HTTP link', `http://app.opsgenie.com/alert/detail/${ALERT_ID}`],
    ['a link with userinfo', `https://u:p@app.opsgenie.com/alert/detail/${ALERT_ID}`],
    ['a link with a port', `https://app.opsgenie.com:8443/alert/detail/${ALERT_ID}`],
    ['another link path', `https://app.opsgenie.com/incident/detail/${ALERT_ID}`],
    ['a bad ID in a link', 'https://app.opsgenie.com/alert/detail/not-an-id'],
    ['an over-long tiny ID in a link', 'https://app.opsgenie.com/alert/detail/12345678901'],
    ['an alias with spaces', 'dd monitor'],
    ['an alias with quotes', 'x" OR status:"open'],
  ])('refuses %s', (_label, alert) => {
    expect(() => parseOpsgenieAlert(alert)).toThrow();
  });
});

describe('Opsgenie provider', () => {
  it('probes /v2/account only and reports ready', async () => {
    const api = fakeOpsgenie();
    const provider = providerOf(api);
    const state = await provider.refresh();
    expect(state).toMatchObject({ ready: true, status: 'ready', tool: 'opsgenie' });
    expect(api.seen.map((r) => r.url)).toEqual(['/v2/account']);
    expect(api.seen[0]!.authorization).toBe(`GenieKey ${KEY}`);
    expect(provider.secrets()).toEqual([KEY]);
  });

  it('reports a rejected key as invalid_auth', async () => {
    const provider = providerOf(
      fakeOpsgenie({ '/v2/account': new Response('{}', { status: 401 }) }),
    );
    expect(await provider.refresh()).toMatchObject({ ready: false, status: 'invalid_auth' });
    expect(await provider.read(routing('day_alpha'), BOUNDS)).toMatchObject({ status: 'not_run' });
  });

  it('resolves a Datadog handle to its team and answers the routing chain', async () => {
    const { provider, api } = await ready();
    const { data, status } = await read(provider, routing('@opsgenie-day_alpha_datadog'));
    expect(status).toBe('completed');
    expect(data.resolved).toBe('team day_alpha (by integration day_alpha_datadog)');
    expect(data.at).toBe('now');
    const [alpha, beta] = data.teams;
    expect(alpha.routingRules).toEqual([
      {
        name: 'high priority',
        default: false,
        when: 'priority less than P4 and extra-properties[env] not equals test',
        notifies: 'escalation day_alpha_high',
      },
      {
        name: 'Default Rule',
        default: true,
        when: 'every alert',
        timeRestriction: 'every day 09:00 to 17:30 (Europe/Berlin)',
        notifies: 'escalation day_alpha_low',
      },
    ]);
    expect(alpha.escalations[0]).toEqual({
      name: 'day_alpha_high',
      steps: [
        {
          delayMinutes: 0,
          condition: 'if-not-acked',
          notifyType: 'default',
          recipient: { type: 'schedule', name: 'day_alpha_schedule' },
        },
        {
          delayMinutes: 5,
          condition: 'if-not-acked',
          notifyType: 'default',
          recipient: { type: 'team', name: 'night_beta' },
        },
      ],
    });
    expect(alpha.enabledAlertPolicies).toEqual(['P1 to night_beta']);
    expect(beta).toMatchObject({
      team: 'night_beta',
      followedFrom: 'day_alpha',
      enabledAlertPolicies: ['out of hours'],
    });
    expect(beta.escalations.map((e: { name: string }) => e.name)).toEqual([
      'night_beta_escalation',
    ]);
    expect(beta.escalations[0].steps.at(-1).recipient).toEqual({
      type: 'user',
      name: 'carol@example.com',
    });
    expect(data.onCall).toEqual([
      { schedule: 'day_alpha_schedule', enabled: true, onCall: ['alice@example.com'] },
      { schedule: 'night_beta_schedule', enabled: true, onCall: ['bob@example.com'] },
    ]);
    expect(data).not.toHaveProperty('notFollowed');
    expect(api.seen).toHaveLength(8);
    expect(api.seen.every((r) => r.method === 'GET' && !r.hasBody)).toBe(true);
    expect(api.seen.some((r) => r.url.includes('/v2/users'))).toBe(false);
  });

  it('resolves exact team and schedule names, and a word from a team description', async () => {
    const { provider } = await ready();
    expect((await read(provider, routing('NIGHT_BETA'))).data.resolved).toBe(
      'team night_beta (by team)',
    );
    expect((await read(provider, routing('day_alpha_schedule'))).data.resolved).toBe(
      'team day_alpha (by schedule)',
    );
    expect((await read(provider, routing('gadget'))).data.resolved).toBe(
      'team day_gamma (by search)',
    );
  });

  it('keeps the requested schedule in the on-call of the team that owns it', async () => {
    const { provider } = await ready();
    const { data } = await read(provider, routing('day_alpha_backup_schedule'));
    expect(data.resolved).toBe('team day_alpha (by schedule)');
    expect(data.onCall).toEqual([
      { schedule: 'day_alpha_backup_schedule', enabled: true, onCall: ['erin@example.com'] },
      { schedule: 'day_alpha_schedule', enabled: true, onCall: ['alice@example.com'] },
      { schedule: 'night_beta_schedule', enabled: true, onCall: ['bob@example.com'] },
    ]);
  });

  it('answers only the on-call of a schedule no single team owns', async () => {
    const { provider, api } = await ready();
    const { data } = await read(provider, routing('orphan_schedule'));
    expect(data).toMatchObject({
      resolved: 'schedule orphan_schedule (no single owning team found)',
      onCall: [{ schedule: 'orphan_schedule', enabled: false, onCall: ['dave@example.com'] }],
    });
    expect(data).not.toHaveProperty('teams');
    expect(api.seen).toHaveLength(4);
  });

  it('lists candidates and resolves nothing when several match', async () => {
    const { provider, api } = await ready();
    const { data } = await read(provider, routing('day_'));
    expect(data).toMatchObject({
      resolved: null,
      candidates: ['team day_alpha', 'team day_gamma'],
    });
    expect(api.seen.some((r) => r.url.includes('routing-rules'))).toBe(false);
    expect((await read(provider, routing('nothing-like-this'))).data).toMatchObject({
      resolved: null,
      candidates: [],
    });
  });

  it('follows one foreign team recipient and names the others, within the request cap', async () => {
    const { provider, api } = await ready();
    const { data } = await read(provider, routing('opsgenie-day_gamma_datadog'));
    expect(data.teams.map((t: { team: string }) => t.team)).toEqual(['day_gamma', 'night_beta']);
    expect(data.notFollowed).toEqual(['day_alpha']);
    expect(api.seen).toHaveLength(MAX_OPSGENIE_REQUESTS_PER_CALL);
  });

  it('asks for the on-call at the given time', async () => {
    const { provider, api } = await ready();
    const { data } = await read(provider, routing('night_beta', '2026-12-09T20:00:00.000Z'));
    expect(data.at).toBe('2026-12-09T20:00:00.000Z');
    expect(api.seen.find((r) => r.url.startsWith('/v2/schedules/on-calls'))!.url).toBe(
      '/v2/schedules/on-calls?flat=false&date=2026-12-09T20%3A00%3A00.000Z',
    );
  });

  it('answers a rate limit without a retry', async () => {
    const { provider, api } = await ready(
      fakeOpsgenie({ '/v2/escalations': () => new Response('{}', { status: 429 }) }),
    );
    expect(await provider.read(routing('day_alpha'), BOUNDS)).toEqual({
      status: 'failed',
      errorCategory: 'rate_limit',
      output: 'escalations: Opsgenie rate limit, try again shortly',
    });
    expect(api.seen.filter((r) => r.url === '/v2/escalations')).toHaveLength(1);
  });

  it('answers the response to an alert from a link, without its content', async () => {
    const { provider, api } = await ready();
    const { data, output } = await read(provider, {
      kind: 'alertStatus',
      alert: `https://acme.app.opsgenie.com/alert/detail/${ALERT_ID}/details`,
    });
    expect(data).toEqual({
      alert: ALERT_TINY,
      status: 'open',
      acknowledged: true,
      snoozed: false,
      ownerTeam: 'day_alpha',
      responders: ['team day_alpha', 'user'],
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-01T10:05:00Z',
      log: [
        {
          time: '2026-12-01T10:06:30Z',
          type: 'alertRecipient',
          text: 'received push notification',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:06:20Z',
          type: 'alertAction',
          text: 'Alert acknowledged via Web (note omitted)',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:06:10Z',
          type: 'note',
          text: 'note or comment added',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:04:30Z',
          type: 'alertRecipient',
          text: 'recipient event',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:04:00Z',
          type: 'alertRecipient',
          text: 'viewed',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:03:00Z',
          type: 'alertRecipient',
          text: 'received push notification',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:02:40Z',
          type: 'comment',
          text: 'note or comment added',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:02:30Z',
          type: 'alertAction',
          text: 'note or comment added',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:05:00Z',
          type: 'alertAction',
          text: 'Alert acknowledged via Web',
          owner: 'alice@example.com',
        },
        {
          time: '2026-12-01T10:00:00Z',
          type: 'system',
          text: 'Alert created via Datadog',
          owner: 'System',
        },
      ],
      note: expect.stringContaining('Datadog'),
    });
    expect(output).not.toContain(ALERT_CONTENT);
    expect(output).not.toMatch(/Phone|Laptop|og-internal|runbook|details/i);
    expect(api.seen.map((r) => r.url)).toEqual([
      `/v2/alerts/${ALERT_ID}?identifierType=id`,
      `/v2/alerts/${ALERT_ID}/logs?identifierType=id&limit=10&order=desc`,
      '/v2/teams',
    ]);
  });

  it('reads an alert by tiny ID and by Datadog alias', async () => {
    const { provider, api } = await ready();
    expect((await read(provider, { kind: 'alertStatus', alert: ALERT_TINY })).data.status).toBe(
      'open',
    );
    expect(api.seen[0]!.url).toBe(`/v2/alerts/${ALERT_TINY}?identifierType=tiny`);
    api.seen.splice(0);
    expect((await read(provider, { kind: 'alertStatus', alert: ALERT_ALIAS })).data.alert).toBe(
      ALERT_TINY,
    );
    expect(api.seen.map((r) => r.url)).toEqual([
      `/v2/alerts?query=alias%3A%22${ALERT_ALIAS}%22&limit=1`,
      `/v2/alerts/${ALERT_ID}?identifierType=id`,
      `/v2/alerts/${ALERT_ID}/logs?identifierType=id&limit=10&order=desc`,
      '/v2/teams',
    ]);
    api.seen.splice(0);
    expect((await read(provider, { kind: 'alertStatus', alert: 'dd-other' })).data).toMatchObject({
      found: false,
    });
    expect(api.seen).toHaveLength(1);
  });

  it('maps an unknown alert to not found', async () => {
    const { provider } = await ready(
      fakeOpsgenie({ [`/v2/alerts/${ALERT_TINY}`]: new Response('{}', { status: 404 }) }),
    );
    expect(await provider.read({ kind: 'alertStatus', alert: ALERT_TINY }, BOUNDS)).toMatchObject({
      status: 'failed',
      errorCategory: 'not_found',
    });
  });

  it('keeps every answer valid JSON within the output bound', async () => {
    const { provider } = await ready();
    const full = await provider.read(routing('day_alpha'), BOUNDS);
    if (full.status !== 'completed') throw new Error('expected a completed read');
    const bound = Buffer.byteLength(full.output) - 200;
    const cut = await provider.read(routing('day_alpha'), { ...BOUNDS, maxOutputBytes: bound });
    if (cut.status !== 'completed') throw new Error('expected a truncated read');
    expect(Buffer.byteLength(cut.output)).toBeLessThanOrEqual(bound);
    expect(JSON.parse(cut.output).truncated).toEqual(expect.any(String));
    expect(
      await provider.read(routing('day_alpha'), { ...BOUNDS, maxOutputBytes: 300 }),
    ).toMatchObject({ status: 'failed', errorCategory: 'output_limit' });
  });

  it('ignores team IDs that are not UUIDs', async () => {
    const api = fakeOpsgenie({
      '/v2/integrations': () =>
        new Response(
          JSON.stringify({
            data: [{ name: 'evil_datadog', teamId: `${TEAM_BETA}/../../users` }],
          }),
        ),
    });
    const { provider } = await ready(api);
    expect((await read(provider, routing('evil_datadog'))).data).toMatchObject({
      resolved: null,
      candidates: [],
    });
    expect(api.seen.some((r) => r.url.includes('users'))).toBe(false);
  });
});
