import { createHash } from 'node:crypto';
import {
  OPSGENIE_ALERT_ID,
  OPSGENIE_ERROR_TEXT,
  OPSGENIE_TEAM_ID,
  sendOpsgenieGet,
  type OpsgenieEndpoint,
  type OpsgenieErrorCategory,
  type OpsgenieFetch,
} from './opsgenie-api.js';
import {
  OPSGENIE_ADAPTER,
  OPSGENIE_CONTRACT_VERSION,
  parseOpsgenieAlert,
  type ValidatedOpsgenieArgs,
} from './opsgenie-operations.js';
import {
  ReadinessGrace,
  probeWithRetry,
  type ReadinessRetryOptions,
} from '../tools/readiness-grace.js';
import type { OpsgenieRuntimeProviderStatus } from '../tools/tool-runtime-readiness.js';

const READINESS_REFRESH_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
export const MAX_OPSGENIE_REQUESTS_PER_CALL = 8;
const MAX_CANDIDATES = 5;
const MAX_NAME_CHARS = 200;
const MAX_LOG_CHARS = 300;
const READY_DETAIL = 'read-only Opsgenie API access';

export function opsgenieCredentialFingerprint(key: string): string {
  return createHash('sha256')
    .update(`support-agent-opsgenie-v1\0${key}`)
    .digest('hex')
    .slice(0, 16);
}

export interface OpsgenieCallResult {
  status: 'completed' | 'failed' | 'timed_out' | 'not_run';
  output: string;
  errorCategory?: string;
  truncated?: boolean;
  refused?: string;
}

class CallFailure extends Error {
  constructor(
    readonly category: OpsgenieErrorCategory,
    what: string,
  ) {
    super(`${what}: ${OPSGENIE_ERROR_TEXT[category]}`);
  }
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const cap = (value: string | null, max: number): string | null =>
  value === null ? null : value.length > max ? `${value.slice(0, max)}…` : value;
const teamId = (value: unknown): string | null => {
  const id = str(value);
  return id !== null && OPSGENIE_TEAM_ID.test(id) ? id : null;
};
const byOrder = (a: Json, b: Json) => (num(a.order) ?? 0) - (num(b.order) ?? 0);

interface Team {
  id: string;
  name: string;
  description: string | null;
}
const teamsOf = (raw: unknown): Team[] =>
  arr(raw)
    .map(obj)
    .flatMap((t) => {
      const id = teamId(t.id);
      return id === null
        ? []
        : [
            {
              id,
              name: cap(str(t.name), MAX_NAME_CHARS) ?? id,
              description: cap(str(t.description), MAX_NAME_CHARS),
            },
          ];
    });
interface Recipient {
  type: string;
  id: string | null;
  name: string | null;
}
interface Escalation {
  id: string;
  name: string;
  ownerTeamId: string | null;
  rules: Array<{
    condition: string | null;
    notifyType: string | null;
    delayMinutes: number | null;
    recipient: Recipient;
  }>;
}
interface Schedule {
  id: string;
  name: string;
  enabled: boolean | null;
  onCall: string[];
}

const MINUTES: Record<string, number> = { minutes: 1, hours: 60, days: 1440 };

function escalationOf(raw: unknown): Escalation | null {
  const e = obj(raw);
  const id = str(e.id);
  if (id === null) return null;
  return {
    id,
    name: cap(str(e.name), MAX_NAME_CHARS) ?? id,
    ownerTeamId: teamId(obj(e.ownerTeam).id),
    rules: arr(e.rules)
      .map(obj)
      .map((rule) => {
        const delay = obj(rule.delay);
        const amount = num(delay.timeAmount);
        const unit = MINUTES[str(delay.timeUnit) ?? 'minutes'];
        const recipient = obj(rule.recipient);
        return {
          condition: str(rule.condition),
          notifyType: str(rule.notifyType),
          delayMinutes: amount === null || unit === undefined ? null : amount * unit,
          recipient: {
            type: str(recipient.type) ?? 'unknown',
            id: str(recipient.id),
            name: cap(str(recipient.name) ?? str(recipient.username), MAX_NAME_CHARS),
          },
        };
      }),
  };
}

function participantText(raw: unknown): string {
  const p = obj(raw);
  const name = cap(str(p.name), MAX_NAME_CHARS) ?? '?';
  const type = str(p.type) ?? 'user';
  return type === 'user' ? name : `${type} ${name}`;
}

function scheduleOf(raw: unknown): Schedule | null {
  const s = obj(raw);
  const parent = obj(s._parent);
  const id = str(parent.id);
  if (id === null) return null;
  return {
    id,
    name: cap(str(parent.name), MAX_NAME_CHARS) ?? id,
    enabled: bool(parent.enabled),
    onCall: arr(s.onCallParticipants).map(participantText),
  };
}

const pad = (value: unknown) => String(num(value) ?? 0).padStart(2, '0');
const clock = (hour: unknown, minute: unknown) => `${pad(hour)}:${pad(minute)}`;

function restrictionText(raw: unknown, timezone: string | null): string | null {
  const restriction = obj(raw);
  const zone = timezone ? ` (${cap(timezone, 64)})` : '';
  const type = str(restriction.type);
  if (type === 'time-of-day') {
    const r = obj(restriction.restriction);
    return `every day ${clock(r.startHour, r.startMin)} to ${clock(r.endHour, r.endMin)}${zone}`;
  }
  if (type === 'weekday-and-time-of-day') {
    const spans = arr(restriction.restrictions)
      .map(obj)
      .map(
        (r) =>
          `${str(r.startDay) ?? '?'} ${clock(r.startHour, r.startMin)} to ${str(r.endDay) ?? '?'} ${clock(r.endHour, r.endMin)}`,
      );
    return `${spans.join(', ')}${zone}`;
  }
  return type === null ? null : `${cap(type, 64)}${zone}`;
}

function conditionText(raw: unknown): string {
  const c = obj(raw);
  const field = str(c.field) ?? '?';
  const key = str(c.key);
  const operation = (str(c.operation) ?? '?').replaceAll('-', ' ');
  const expected = cap(str(c.expectedValue), MAX_NAME_CHARS);
  return [
    key ? `${field}[${cap(key, 64)}]` : field,
    c.not === true ? 'not' : null,
    operation,
    expected,
  ]
    .filter((part) => part !== null && part !== '')
    .join(' ');
}

function criteriaText(raw: unknown): string {
  const criteria = obj(raw);
  const type = str(criteria.type);
  const conditions = arr(criteria.conditions).map(obj).sort(byOrder).map(conditionText);
  if (type === 'match-all' || conditions.length === 0) return 'every alert';
  return conditions.join(type === 'match-any-condition' ? ' or ' : ' and ');
}

function fit(result: Json, lists: string[], maxBytes: number): OpsgenieCallResult {
  let output = JSON.stringify(result);
  let truncated = false;
  for (const name of lists) {
    while (Buffer.byteLength(output) > maxBytes) {
      const list = result[name];
      if (!Array.isArray(list) || list.length <= 1) break;
      list.pop();
      truncated = true;
      result.truncated = 'the answer was shortened to fit; ask a narrower question';
      output = JSON.stringify(result);
    }
  }
  if (Buffer.byteLength(output) > maxBytes)
    return {
      status: 'failed',
      errorCategory: 'output_limit',
      output: 'the Opsgenie answer is too large; name one team or schedule',
    };
  return { status: 'completed', output, truncated };
}

const ROUTING_NOTE =
  "Routing rules apply in order and the first match wins, so who is paged depends on the alert's priority and the time; enabled alert policies can re-route or change alerts before routing. On-call entries are Opsgenie logins: name people, never @-mention or page them.";
const ALERT_NOTE =
  'Only the human response to the alert. What fired, why and its history are in Datadog. Logins are Opsgenie users: name them, never @-mention or page them.';

export interface OpsgenieInstanceConfig {
  key: string;
}

type Get = (endpoint: OpsgenieEndpoint, what: string) => Promise<unknown>;

export class OpsgenieApiProvider {
  readonly state: OpsgenieRuntimeProviderStatus;
  readonly grace: ReadinessGrace;
  private readonly key: string;
  private checkedAtMs = 0;
  private probing: Promise<OpsgenieRuntimeProviderStatus> | null = null;

  constructor(
    config: OpsgenieInstanceConfig,
    private readonly fetchImpl?: OpsgenieFetch,
    private readonly now: () => number = Date.now,
    private readonly retry: ReadinessRetryOptions = {},
  ) {
    this.grace = new ReadinessGrace(now, retry);
    this.key = config.key.trim();
    const configured = !!this.key && !/[\s\0]/.test(this.key);
    this.state = {
      tool: 'opsgenie',
      enabled: true,
      ready: false,
      status: configured ? 'error' : 'missing_config',
      detail: configured
        ? 'readiness has not been established yet'
        : 'the Opsgenie instance needs an API key',
      adapter: OPSGENIE_ADAPTER,
      contractVersion: OPSGENIE_CONTRACT_VERSION,
      credentialFingerprint: configured ? opsgenieCredentialFingerprint(this.key) : null,
      checkedAt: null,
    };
  }

  get configured(): boolean {
    return this.state.status !== 'missing_config';
  }

  secrets(): string[] {
    return this.key.length >= 4 ? [this.key] : [];
  }

  private async probeOnce(): Promise<OpsgenieErrorCategory | null> {
    const response = await sendOpsgenieGet({ name: 'account' }, this.key, {
      timeoutMs: PROBE_TIMEOUT_MS,
      fetchImpl: this.fetchImpl,
    });
    return response.ok ? null : response.category;
  }

  async refresh(): Promise<OpsgenieRuntimeProviderStatus> {
    if (!this.configured) return this.state;
    this.probing ??= (async () => {
      try {
        const category = await probeWithRetry(
          () => this.probeOnce(),
          (c) => c,
          this.retry,
        );
        this.checkedAtMs = this.now();
        this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
        if (this.grace.hold(category, this.state.ready)) {
          this.state.detail = `${READY_DETAIL}${this.grace.note()}`;
          return this.state;
        }
        this.state.ready = category === null;
        this.state.status = category ?? 'ready';
        this.state.detail =
          category === null ? READY_DETAIL : `${category} (see docs/opsgenie.md troubleshooting)`;
        return this.state;
      } finally {
        this.probing = null;
      }
    })();
    return this.probing;
  }

  isStale(): boolean {
    return (
      this.configured &&
      this.probing === null &&
      this.now() - this.checkedAtMs >= READINESS_REFRESH_MS
    );
  }

  async read(
    args: ValidatedOpsgenieArgs,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<OpsgenieCallResult> {
    if (!this.state.ready)
      return { status: 'not_run', output: 'Opsgenie is not ready', refused: 'not ready' };
    const deadline = AbortSignal.timeout(bounds.timeoutMs);
    const signal = bounds.signal ? AbortSignal.any([bounds.signal, deadline]) : deadline;
    let requests = 0;
    const get: Get = async (endpoint, what) => {
      requests += 1;
      if (requests > MAX_OPSGENIE_REQUESTS_PER_CALL)
        throw new CallFailure('output_limit', 'too many Opsgenie requests for one answer');
      const response = await sendOpsgenieGet(endpoint, this.key, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        fetchImpl: this.fetchImpl,
      });
      if (!response.ok) {
        if (response.category === 'invalid_auth') this.checkedAtMs = 0;
        throw new CallFailure(response.category, what);
      }
      return obj(response.data).data;
    };
    try {
      return args.kind === 'routing'
        ? await routing(args, get, bounds.maxOutputBytes)
        : await alertStatus(args, get, bounds.maxOutputBytes);
    } catch (err) {
      if (err instanceof CallFailure)
        return {
          status: err.category === 'timeout' ? 'timed_out' : 'failed',
          errorCategory: err.category,
          output: err.message,
        };
      return {
        status: signal.aborted ? 'timed_out' : 'failed',
        errorCategory: signal.aborted ? 'timeout' : 'error',
        output: signal.aborted ? OPSGENIE_ERROR_TEXT.timeout : 'the Opsgenie read failed',
      };
    }
  }
}

function stripHandle(target: string): string {
  return target.replace(/^@?opsgenie-/i, '').trim();
}

type Resolution = { team: Team; fromSchedule?: Schedule } | { schedule: Schedule };

async function routing(
  args: Extract<ValidatedOpsgenieArgs, { kind: 'routing' }>,
  get: Get,
  maxBytes: number,
): Promise<OpsgenieCallResult> {
  const integrations = arr(await get({ name: 'integrations' }, 'integrations'))
    .map(obj)
    .map((i) => ({ name: str(i.name) ?? '', teamId: teamId(i.teamId) }))
    .filter((i) => i.name !== '');
  const teams = teamsOf(await get({ name: 'teams' }, 'teams'));
  const escalations = arr(await get({ name: 'escalations' }, 'escalations')).flatMap(
    (raw) => escalationOf(raw) ?? [],
  );
  const schedules = arr(
    await get({ name: 'onCalls', ...(args.at ? { date: args.at } : {}) }, 'on-call schedules'),
  ).flatMap((raw) => scheduleOf(raw) ?? []);
  const teamById = new Map(teams.map((t) => [t.id, t]));
  const scheduleOwner = (schedule: Schedule): Team | null => {
    const owners = new Set(
      escalations
        .filter((e) =>
          e.rules.some((r) => r.recipient.type === 'schedule' && r.recipient.id === schedule.id),
        )
        .flatMap((e) =>
          e.ownerTeamId !== null && teamById.has(e.ownerTeamId) ? [e.ownerTeamId] : [],
        ),
    );
    return owners.size === 1 ? teamById.get([...owners][0]!)! : null;
  };
  const forSchedule = (schedule: Schedule): Resolution => {
    const owner = scheduleOwner(schedule);
    return owner ? { team: owner, fromSchedule: schedule } : { schedule };
  };
  const wanted = stripHandle(args.target).toLowerCase();
  const same = (name: string | null) => name !== null && name.toLowerCase() === wanted;
  const contains = (name: string | null) => !!wanted && !!name?.toLowerCase().includes(wanted);
  const teamOf = (id: string | null) => (id === null ? [] : (teamById.get(id) ?? []));
  const viaIntegration = (match: (name: string) => boolean): Resolution[] =>
    integrations
      .filter((i) => match(i.name))
      .flatMap((i) => teamOf(i.teamId))
      .map((team) => ({ team }));
  const stages: Array<{ via: string; hits: Resolution[] }> = [
    { via: 'integration', hits: viaIntegration(same) },
    { via: 'team', hits: teams.filter((t) => same(t.name)).map((team) => ({ team })) },
    { via: 'schedule', hits: schedules.filter((s) => same(s.name)).map(forSchedule) },
    {
      via: 'search',
      hits: [
        ...viaIntegration(contains),
        ...teams
          .filter((t) => contains(t.name) || contains(t.description))
          .map((team) => ({ team })),
        ...schedules.filter((s) => contains(s.name)).map(forSchedule),
      ],
    },
  ];
  const stage = stages.find((s) => s.hits.length > 0);
  const distinct = new Map(
    (stage?.hits ?? []).map((hit) => [
      'team' in hit ? `team:${hit.team.id}` : `schedule:${hit.schedule.id}`,
      hit,
    ]),
  );
  const at = args.at ?? 'now';
  if (stage === undefined || distinct.size !== 1) {
    const candidates = [...distinct.values()]
      .map((hit) => ('team' in hit ? `team ${hit.team.name}` : `schedule ${hit.schedule.name}`))
      .sort()
      .slice(0, MAX_CANDIDATES);
    return fit(
      {
        target: args.target,
        resolved: null,
        candidates,
        note:
          candidates.length === 0
            ? 'No Opsgenie integration, team or schedule matches. Use the @opsgenie-… handle of a Datadog monitor, or a team or schedule name.'
            : `${distinct.size} matches; nothing was resolved. Call again with one of these names.`,
      },
      [],
      maxBytes,
    );
  }
  const hit = [...distinct.values()][0]!;
  const scheduleOnCall = (s: Schedule) => ({
    schedule: s.name,
    enabled: s.enabled,
    onCall: s.onCall,
  });
  if ('schedule' in hit)
    return fit(
      {
        target: args.target,
        resolved: `schedule ${hit.schedule.name} (no single owning team found)`,
        at,
        onCall: [scheduleOnCall(hit.schedule)],
        note: ROUTING_NOTE,
      },
      [],
      maxBytes,
    );
  const escalationById = new Map(escalations.map((e) => [e.id, e]));
  const scheduleById = new Map(schedules.map((s) => [s.id, s]));
  const chainSchedules = new Set<string>(hit.fromSchedule ? [hit.fromSchedule.id] : []);
  const readTeam = async (team: Team) => {
    const rules = arr(
      await get({ name: 'routingRules', teamId: team.id }, `routing rules of ${team.name}`),
    )
      .map(obj)
      .sort(byOrder);
    const policies = arr(
      await get({ name: 'alertPolicies', teamId: team.id }, `alert policies of ${team.name}`),
    )
      .map(obj)
      .filter((p) => p.enabled === true)
      .sort(byOrder)
      .map((p) => cap(str(p.name), MAX_NAME_CHARS) ?? '?');
    const used: Escalation[] = [];
    const routingRules = rules.map((rule) => {
      const notify = obj(rule.notify);
      const type = str(notify.type);
      const id = str(notify.id);
      const escalation = type === 'escalation' && id !== null ? escalationById.get(id) : undefined;
      if (escalation && !used.includes(escalation)) used.push(escalation);
      if (type === 'schedule' && id !== null) chainSchedules.add(id);
      const restriction = restrictionText(rule.timeRestriction, str(rule.timezone));
      return {
        name: cap(str(rule.name), MAX_NAME_CHARS),
        default: rule.isDefault === true,
        when: criteriaText(rule.criteria),
        ...(restriction === null ? {} : { timeRestriction: restriction }),
        notifies:
          type === 'none' || type === null
            ? 'no one'
            : `${type} ${cap(str(notify.name), MAX_NAME_CHARS) ?? escalation?.name ?? id ?? '?'}`,
      };
    });
    for (const escalation of used)
      for (const rule of escalation.rules)
        if (rule.recipient.type === 'schedule' && rule.recipient.id !== null)
          chainSchedules.add(rule.recipient.id);
    return {
      entry: {
        team: team.name,
        ...(team.description ? { description: team.description } : {}),
        routingRules,
        escalations: used.map((e) => ({
          name: e.name,
          steps: e.rules.map((r) => ({
            delayMinutes: r.delayMinutes,
            condition: r.condition,
            notifyType: r.notifyType,
            recipient: { type: r.recipient.type, name: r.recipient.name },
          })),
        })),
        enabledAlertPolicies: policies,
      },
      teamRecipients: used.flatMap((e) =>
        e.rules.flatMap((r) => (r.recipient.type === 'team' ? teamOf(teamId(r.recipient.id)) : [])),
      ),
    };
  };
  const first = await readTeam(hit.team);
  const others = [
    ...new Map(
      first.teamRecipients.filter((t) => t.id !== hit.team.id).map((t) => [t.id, t]),
    ).values(),
  ];
  const followed = others[0];
  const second = followed === undefined ? undefined : await readTeam(followed);
  const via = stage.via === 'integration' ? `integration ${stripHandle(args.target)}` : stage.via;
  return fit(
    {
      target: args.target,
      resolved: `team ${hit.team.name} (by ${via})`,
      at,
      teams: [
        first.entry,
        ...(second === undefined ? [] : [{ ...second.entry, followedFrom: hit.team.name }]),
      ],
      ...(others.length > 1 ? { notFollowed: others.slice(1).map((t) => t.name) } : {}),
      onCall: [...chainSchedules].flatMap((id) => {
        const schedule = scheduleById.get(id);
        return schedule === undefined ? [] : [scheduleOnCall(schedule)];
      }),
      note: ROUTING_NOTE,
    },
    ['notFollowed', 'onCall', 'teams'],
    maxBytes,
  );
}

async function alertStatus(
  args: Extract<ValidatedOpsgenieArgs, { kind: 'alertStatus' }>,
  get: Get,
  maxBytes: number,
): Promise<OpsgenieCallResult> {
  const ref = parseOpsgenieAlert(args.alert);
  let target: Extract<OpsgenieEndpoint, { name: 'alert' }>;
  if ('alias' in ref) {
    const found = obj(
      arr(await get({ name: 'alertByAlias', alias: ref.alias }, 'alert search'))[0],
    );
    const id = str(found.id);
    if (id === null)
      return fit(
        {
          alert: args.alert,
          found: false,
          note: 'No Opsgenie alert has this alias. Check the alert link or tiny ID in the alert channel.',
        },
        [],
        maxBytes,
      );
    if (!OPSGENIE_ALERT_ID.test(id)) throw new CallFailure('invalid_json', 'alert search');
    target = { name: 'alert', alertId: id, identifierType: 'id' };
  } else target = { name: 'alert', ...ref };
  const alert = obj(await get(target, 'alert'));
  const logs = arr(await get({ ...target, name: 'alertLogs' }, 'alert log')).map(obj);
  const teamNames = new Map(
    teamsOf(await get({ name: 'teams' }, 'teams')).map((t) => [t.id, t.name]),
  );
  const owner = teamId(alert.ownerTeamId);
  return fit(
    {
      alert: str(alert.tinyId) ?? args.alert,
      status: str(alert.status),
      acknowledged: bool(alert.acknowledged),
      snoozed: bool(alert.snoozed),
      ownerTeam: owner === null ? null : (teamNames.get(owner) ?? null),
      responders: arr(alert.responders)
        .map(obj)
        .map((r) => {
          const type = str(r.type) ?? 'unknown';
          const id = teamId(r.id);
          return type === 'team' && id !== null && teamNames.has(id)
            ? `team ${teamNames.get(id)}`
            : type;
        }),
      createdAt: str(alert.createdAt),
      updatedAt: str(alert.updatedAt),
      log: logs
        .filter((entry) => !/added to details|removed from details/i.test(str(entry.log) ?? ''))
        .map((entry) => ({
          time: str(entry.createdAt),
          type: str(entry.type),
          text: logText(entry),
          owner: cap(str(entry.owner), MAX_NAME_CHARS),
        })),
      note: ALERT_NOTE,
    },
    ['log'],
    maxBytes,
  );
}

function logText(entry: Json): string | null {
  const text = str(entry.log) ?? '';
  const type = str(entry.type)?.toLowerCase();
  if (type === 'alertrecipient') {
    const delivery = /\b(sent|received)\s+(push|email|sms|voice|mobile)\s+notification/i.exec(text);
    if (delivery) return `${delivery[1]!.toLowerCase()} ${delivery[2]!.toLowerCase()} notification`;
    return /^\s*viewed\b/i.test(text) ? 'viewed' : 'recipient event';
  }
  if (type === 'comment' || type === 'note') return 'note or comment added';
  const note = /[\s,.;:]*(?:\b(?:with|added)\s+)?\b(?:notes?|comment(?:ed|s)?)\b/i.exec(text);
  if (note === null) return cap(text, MAX_LOG_CHARS);
  return note.index === 0
    ? 'note or comment added'
    : `${cap(text.slice(0, note.index), MAX_LOG_CHARS)} (note omitted)`;
}
