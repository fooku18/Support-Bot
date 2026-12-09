import type { OpsgenieFetch } from '../../../src/integrations/opsgenie/opsgenie-api.js';

export const TEAM_ALPHA = '11111111-1111-4111-8111-111111111111';
export const TEAM_BETA = '22222222-2222-4222-8222-222222222222';
const TEAM_GAMMA = '33333333-3333-4333-8333-333333333333';
export const ALERT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee-1700000000000';
export const ALERT_TINY = '4242';
export const ALERT_ALIAS = 'dd-monitor-123';
export const ALERT_CONTENT = 'SYNTHETIC_ALERT_CONTENT';

const schedule = (id: string, name: string) => ({ type: 'schedule', id, name });
const team = (id: string, name: string) => ({ type: 'team', id, name });
const step = (delay: number, recipient: Record<string, string>, notifyType = 'default') => ({
  condition: 'if-not-acked',
  notifyType,
  delay: { timeAmount: delay, timeUnit: 'minutes' },
  recipient,
});
const rule = (
  order: number,
  escalation: [string, string],
  extra: Record<string, unknown> = {},
) => ({
  id: `rr-${order}`,
  name: order === 0 ? 'high priority' : 'Default Rule',
  isDefault: order !== 0,
  order,
  criteria: { type: 'match-all', conditions: [] },
  timezone: 'Europe/Berlin',
  notify: { type: 'escalation', id: escalation[0], name: escalation[1] },
  ...extra,
});

const fixtures: Record<string, unknown> = {
  '/v2/account': { name: 'Synthetic', userCount: 3, plan: { name: 'Synthetic' } },
  '/v2/integrations': [
    { id: 'i1', name: 'day_alpha_datadog', enabled: true, type: 'Datadog', teamId: TEAM_ALPHA },
    { id: 'i2', name: 'night_beta_datadog', enabled: true, type: 'Datadog', teamId: TEAM_BETA },
    { id: 'i3', name: 'day_gamma_datadog', enabled: true, type: 'Datadog', teamId: TEAM_GAMMA },
    { id: 'i4', name: 'global_api', enabled: true, type: 'API', teamId: null },
  ],
  '/v2/teams': [
    { id: TEAM_ALPHA, name: 'day_alpha', description: 'Owns the widget pages' },
    { id: TEAM_BETA, name: 'night_beta', description: 'Emergency response' },
    { id: TEAM_GAMMA, name: 'day_gamma', description: 'Owns the gadget pages' },
  ],
  '/v2/escalations': [
    {
      id: 'e1',
      name: 'day_alpha_high',
      ownerTeam: { id: TEAM_ALPHA, name: 'day_alpha' },
      rules: [
        step(0, schedule('s-a', 'day_alpha_schedule')),
        step(5, team(TEAM_BETA, 'night_beta')),
      ],
    },
    {
      id: 'e2',
      name: 'day_alpha_low',
      ownerTeam: { id: TEAM_ALPHA, name: 'day_alpha' },
      rules: [
        step(0, schedule('s-a', 'day_alpha_schedule')),
        step(90, team(TEAM_ALPHA, 'day_alpha'), 'all'),
      ],
    },
    {
      id: 'e3',
      name: 'night_beta_escalation',
      ownerTeam: { id: TEAM_BETA, name: 'night_beta' },
      rules: [
        step(0, schedule('s-b', 'night_beta_schedule')),
        step(15, team(TEAM_BETA, 'night_beta')),
        step(30, { type: 'user', id: 'u-c', username: 'carol@example.com' }),
      ],
    },
    {
      id: 'e4',
      name: 'day_gamma_escalation',
      ownerTeam: { id: TEAM_GAMMA, name: 'day_gamma' },
      rules: [
        step(0, schedule('s-c', 'day_gamma_schedule')),
        step(10, team(TEAM_BETA, 'night_beta')),
        step(20, team(TEAM_ALPHA, 'day_alpha')),
      ],
    },
    {
      id: 'e5',
      name: 'day_alpha_unrouted',
      ownerTeam: { id: TEAM_ALPHA, name: 'day_alpha' },
      rules: [step(0, schedule('s-d', 'day_alpha_backup_schedule'))],
    },
  ],
  '/v2/schedules/on-calls': [
    {
      _parent: { id: 's-a', name: 'day_alpha_schedule', enabled: true },
      onCallParticipants: [{ id: 'u1', name: 'alice@example.com', type: 'user' }],
    },
    {
      _parent: { id: 's-b', name: 'night_beta_schedule', enabled: true },
      onCallParticipants: [{ id: 'u2', name: 'bob@example.com', type: 'user' }],
    },
    {
      _parent: { id: 's-c', name: 'day_gamma_schedule', enabled: true },
      onCallParticipants: [{ id: 'u3', name: 'carol@example.com', type: 'user' }],
    },
    {
      _parent: { id: 's-d', name: 'day_alpha_backup_schedule', enabled: true },
      onCallParticipants: [{ id: 'u5', name: 'erin@example.com', type: 'user' }],
    },
    {
      _parent: { id: 's-x', name: 'orphan_schedule', enabled: false },
      onCallParticipants: [{ id: 'u4', name: 'dave@example.com', type: 'user' }],
    },
  ],
  [`/v2/teams/${TEAM_ALPHA}/routing-rules`]: [
    rule(1, ['e2', 'day_alpha_low'], {
      timeRestriction: {
        type: 'time-of-day',
        restriction: { startHour: 9, startMin: 0, endHour: 17, endMin: 30 },
      },
    }),
    rule(0, ['e1', 'day_alpha_high'], {
      criteria: {
        type: 'match-all-conditions',
        conditions: [
          { field: 'priority', not: false, operation: 'less-than', expectedValue: 'P4', order: 0 },
          {
            field: 'extra-properties',
            key: 'env',
            not: true,
            operation: 'equals',
            expectedValue: 'test',
            order: 1,
          },
        ],
      },
    }),
  ],
  [`/v2/teams/${TEAM_BETA}/routing-rules`]: [rule(1, ['e3', 'night_beta_escalation'])],
  [`/v2/teams/${TEAM_GAMMA}/routing-rules`]: [rule(1, ['e4', 'day_gamma_escalation'])],
  '/v2/alerts/logs': [
    {
      log: 'Rule[3] -> Received push notification on Alice Galaxy Note 20',
      type: 'alertRecipient',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:06:30Z',
      offset: '12',
    },
    {
      log: `Alert acknowledged via Web with note: ${ALERT_CONTENT}`,
      type: 'alertAction',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:06:20Z',
      offset: '11',
    },
    {
      log: `${ALERT_CONTENT} is the plan`,
      type: 'note',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:06:10Z',
      offset: '10',
    },
    {
      log: 'Rule[2] -> Sent Alice-Work-Laptop notification to alice',
      type: 'alertRecipient',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:04:30Z',
      offset: '6',
    },
    {
      log: 'Viewed on Alice Phone 15 (app 9.1)',
      type: 'alertRecipient',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:04:00Z',
      offset: '5',
    },
    {
      log: 'Rule[1] -> Received push notification on Alice Phone 15, MobileStatus: received',
      type: 'alertRecipient',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:03:00Z',
      offset: '4',
    },
    {
      log: `${ALERT_CONTENT} is the cause`,
      type: 'comment',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:02:40Z',
      offset: '9',
    },
    {
      log: `Added note: ${ALERT_CONTENT}`,
      type: 'alertAction',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:02:30Z',
      offset: '8',
    },
    {
      log: `{runbook=${ALERT_CONTENT}} added to details`,
      type: 'alertAction',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:02:20Z',
      offset: '7',
    },
    {
      log: `[runbook] Removed From Details`,
      type: 'alertAction',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:02:10Z',
      offset: '6',
    },
    {
      log: '{og-internal-slackapp-0000=1.2} added to details',
      type: 'alertAction',
      owner: 'System',
      createdAt: '2026-12-01T10:02:00Z',
      offset: '3',
    },
    {
      log: 'Alert acknowledged via Web',
      type: 'alertAction',
      owner: 'alice@example.com',
      createdAt: '2026-12-01T10:05:00Z',
      offset: '2',
    },
    {
      log: 'Alert created via Datadog',
      type: 'system',
      owner: 'System',
      createdAt: '2026-12-01T10:00:00Z',
      offset: '1',
    },
  ],
  '/v2/alerts/one': {
    id: ALERT_ID,
    tinyId: ALERT_TINY,
    alias: ALERT_ALIAS,
    message: ALERT_CONTENT,
    description: ALERT_CONTENT,
    details: { key: ALERT_CONTENT },
    tags: [ALERT_CONTENT],
    status: 'open',
    acknowledged: true,
    snoozed: false,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:05:00Z',
    ownerTeamId: TEAM_ALPHA,
    responders: [
      { type: 'team', id: TEAM_ALPHA },
      { type: 'user', id: 'u9' },
    ],
  },
};

const POLICIES: Record<string, unknown[]> = {
  [TEAM_ALPHA]: [
    { id: 'p2', name: 'disabled policy', type: 'alert', order: 1, enabled: false },
    { id: 'p1', name: 'P1 to night_beta', type: 'alert', order: 0, enabled: true },
  ],
  [TEAM_BETA]: [{ id: 'p3', name: 'out of hours', type: 'alert', order: 0, enabled: true }],
};

function route(url: URL): unknown {
  const path = url.pathname;
  if (path === '/v2/policies/alert') return POLICIES[url.searchParams.get('teamId') ?? ''] ?? [];
  if (path === '/v2/alerts')
    return url.searchParams.get('query') === `alias:"${ALERT_ALIAS}"`
      ? [fixtures['/v2/alerts/one']]
      : [];
  if (/^\/v2\/alerts\/[^/]+\/logs$/.test(path)) return fixtures['/v2/alerts/logs'];
  if (/^\/v2\/alerts\/[^/]+$/.test(path)) return fixtures['/v2/alerts/one'];
  return fixtures[path];
}

interface SeenRequest {
  method: string;
  url: string;
  hasBody: boolean;
  authorization: string | null;
}

export function fakeOpsgenie(overrides: Record<string, Response | (() => Response)> = {}) {
  const seen: SeenRequest[] = [];
  const fetchImpl: OpsgenieFetch = async (input, init) => {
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
    const data = route(url);
    if (data === undefined)
      return new Response('{"message":"not found","took":0,"requestId":"r"}', { status: 404 });
    return new Response(JSON.stringify({ data, took: 0, requestId: 'r' }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, seen };
}
