import { createHash } from 'node:crypto';
import {
  NUMERIC_ID,
  OPTIMIZELY_ERROR_TEXT,
  PROJECTS_PER_PAGE,
  OptimizelyRequestError,
  sendOptimizelyGet,
  type OptimizelyEndpoint,
  type OptimizelyErrorCategory,
  type OptimizelyFetch,
} from './optimizely-api.js';
import {
  OPTIMIZELY_ADAPTER,
  OPTIMIZELY_CONTRACT_VERSION,
  OptimizelyOperationError,
  resolveOptimizelyProject,
  type OptimizelyProject,
  type ValidatedOptimizelyArgs,
} from './optimizely-operations.js';
import {
  ReadinessGrace,
  probeWithRetry,
  type ReadinessRetryOptions,
} from '../tools/readiness-grace.js';
import type {
  OptimizelyRuntimeProject,
  OptimizelyRuntimeProviderStatus,
} from '../tools/tool-runtime-readiness.js';

export const OPTIMIZELY_READINESS_REFRESH_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUESTS_PER_CALL = 10;
const MAX_AUDIENCES = 7;
const MAX_VALUE_CHARS = 2_000;
const MAX_PROJECTS = 10;
const MAX_PROJECT_NAME_CHARS = 64;
const MAX_PROJECT_DESCRIPTION_CHARS = 200;
const MAX_TEXT_CHARS = 1_000;
const MAX_CHANGE_VALUE_CHARS = 200;

export function optimizelyCredentialFingerprint(token: string): string {
  return createHash('sha256')
    .update(`support-agent-optimizely-v1\0${token}`)
    .digest('hex')
    .slice(0, 16);
}

export interface OptimizelyCallResult {
  status: 'completed' | 'failed' | 'timed_out' | 'not_run';
  output: string;
  errorCategory?: string;
  truncated?: boolean;
  refused?: string;
}

class CallFailure extends Error {
  constructor(
    readonly category: OptimizelyErrorCategory,
    readonly what: string,
  ) {
    super(`${what}: ${OPTIMIZELY_ERROR_TEXT[category]}`);
  }
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | null =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const cap = (value: string | null, max: number): string | null =>
  value === null ? null : value.length > max ? `${value.slice(0, max)}… (truncated)` : value;
const percent = (basisPoints: unknown): number | null => {
  const value = num(basisPoints);
  return value === null ? null : value / 100;
};

const PERSONAL_ATTRIBUTE =
  /(?:user|customer|visitor|client|device)[-_ ]?id$|e-?mail|phone|ip[-_ ]?address/i;
const OPERATORS = ['and', 'or', 'not'];

function treeText(node: unknown, leaf: (value: unknown) => string): string {
  if (!Array.isArray(node)) return leaf(node);
  const [head, ...rest] = node as unknown[];
  const explicit = typeof head === 'string' && OPERATORS.includes(head);
  const op = explicit ? head : 'or';
  const items = (explicit ? rest : node).map((child) => treeText(child, leaf));
  if (op === 'not') return `NOT (${items.join(' AND ')})`;
  if (items.length === 1) return items[0] as string;
  return `(${items.join(op === 'and' ? ' AND ' : ' OR ')})`;
}

function conditionLeaf(value: unknown): string {
  const leaf = obj(value);
  const name = String(leaf.name ?? '?');
  const match = str(leaf.match_type) ?? str(leaf.match) ?? 'exact';
  if (match === 'exists') return `${name} exists`;
  if (PERSONAL_ATTRIBUTE.test(name)) return `${name} ${match} <hidden>`;
  return `${name} ${match} ${cap(JSON.stringify(leaf.value) ?? 'null', 200)}`;
}

export function audienceConditionText(conditions: unknown): string {
  let tree = conditions;
  if (typeof tree === 'string') {
    try {
      tree = JSON.parse(tree);
    } catch {
      return 'unreadable conditions';
    }
  }
  return treeText(tree, conditionLeaf);
}

function audienceIds(rule: Json): string[] {
  const ids = new Set<string>();
  for (const id of arr(rule.audience_ids)) if (str(id)) ids.add(str(id)!);
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (typeof node === 'number' || (typeof node === 'string' && /^[0-9]+$/.test(node)))
      ids.add(String(node));
    else if (node && typeof node === 'object' && str(obj(node).audience_id))
      ids.add(str(obj(node).audience_id)!);
  };
  walk(rule.audience_conditions);
  return [...ids].filter((id) => /^[0-9]{1,20}$/.test(id));
}

function audienceLogic(rule: Json, names: Map<string, string>): string {
  const conditions = rule.audience_conditions;
  const ids = arr(rule.audience_ids);
  const tree =
    Array.isArray(conditions) && conditions.length > 0
      ? conditions
      : ids.length > 0
        ? ['or', ...ids]
        : null;
  if (tree === null) return 'everyone';
  return treeText(tree, (leaf) => {
    const id = str(leaf) ?? str(obj(leaf).audience_id) ?? '?';
    return names.get(id) ?? `audience ${id}`;
  });
}

const SAFE_CHANGE_PROPERTIES = new Set([
  'enabled',
  'status',
  'archived',
  'percentage_included',
  'traffic_allocation',
  'default_variation_key',
  'default_variation_name',
  'rule_priorities',
  'name',
  'key',
  'type',
  'distribution_mode',
]);
const NOISE_PROPERTIES =
  /(^|_)(url|urn|id|revision|time)$|^(created|updated|last_modified)|_url$|^rule_priorities\.\d+$/;

function changeValue(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return cap(value, MAX_CHANGE_VALUE_CHARS);
  if (Array.isArray(value) && value.every((v) => typeof v === 'string' || typeof v === 'number'))
    return cap(JSON.stringify(value), MAX_CHANGE_VALUE_CHARS);
  return '(changed)';
}

function ruleSettings(value: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj(value)).map(([ruleKey, raw]) => {
      const rule = obj(raw);
      return [
        ruleKey,
        {
          enabled: bool(rule.enabled),
          archived: bool(rule.archived),
          percentIncluded: percent(rule.percentage_included),
          variations: Object.fromEntries(
            Object.entries(obj(rule.variations)).map(([k, v]) => [
              k,
              percent(obj(v).percentage_included),
            ]),
          ),
        },
      ];
    }),
  );
}

function projectChange(raw: unknown) {
  const change = obj(raw);
  const user = obj(change.user);
  const values: Array<Record<string, unknown>> = [];
  const other = new Set<string>();
  for (const entry of arr(change.changes)) {
    const item = obj(entry);
    const property = str(item.property) ?? '';
    if (property === 'rules') {
      const before = ruleSettings(item.before);
      const after = ruleSettings(item.after);
      for (const ruleKey of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const b = JSON.stringify(before[ruleKey] ?? null);
        const a = JSON.stringify(after[ruleKey] ?? null);
        if (a !== b)
          values.push({
            property: `rule ${ruleKey}`,
            before: before[ruleKey] ?? null,
            after: after[ruleKey] ?? null,
          });
        else other.add(`rule ${ruleKey} (audiences, allow list or other details)`);
      }
    } else if (SAFE_CHANGE_PROPERTIES.has(property))
      values.push({
        property,
        before: changeValue(item.before),
        after: changeValue(item.after),
      });
    else if (property && !NOISE_PROPERTIES.test(property)) other.add(property);
  }
  return {
    time: str(change.created),
    environment: str(obj(change.environment).key),
    entity: str(obj(change.entity).type),
    summary: cap(str(change.summary), 300),
    source: str(change.source),
    author: str(user.email) ?? str(user.display_name),
    changes: values,
    ...(other.size > 0 ? { otherChanges: [...other] } : {}),
  };
}

function fit(result: Json, lists: string[][], maxBytes: number): OptimizelyCallResult {
  let output = JSON.stringify(result);
  let truncated = false;
  for (const path of lists) {
    while (Buffer.byteLength(output) > maxBytes) {
      let holder: unknown = result;
      for (const segment of path.slice(0, -1)) holder = obj(holder)[segment];
      const list = obj(holder)[path[path.length - 1]!];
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
      output: 'the Optimizely answer is too large; ask for one flag or environment',
    };
  return { status: 'completed', output, truncated };
}

export interface OptimizelyInstanceConfig {
  token: string;
}

function oneLine(value: string | null, max: number): string {
  // eslint-disable-next-line no-control-regex -- intentional control-character removal
  const flat = (value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : flat;
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function listedProjects(data: unknown): Array<Omit<OptimizelyRuntimeProject, 'environments'>> {
  return arr(data)
    .map(obj)
    .filter((p) => p.status === 'active' && p.is_flags_enabled === true)
    .map((p) => {
      const projectId = str(p.id) ?? '';
      const description = oneLine(str(p.description), MAX_PROJECT_DESCRIPTION_CHARS);
      return {
        name: oneLine(str(p.name), MAX_PROJECT_NAME_CHARS) || projectId,
        projectId,
        ...(description ? { description } : {}),
      };
    })
    .filter((p) => NUMERIC_ID.test(p.projectId))
    .sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.projectId, b.projectId));
}

export class OptimizelyApiProvider {
  readonly state: OptimizelyRuntimeProviderStatus;
  readonly grace: ReadinessGrace;
  private readonly token: string;
  private checkedAtMs = 0;
  private probing: Promise<OptimizelyRuntimeProviderStatus> | null = null;
  private readyDetail = '';

  constructor(
    config: OptimizelyInstanceConfig,
    private readonly fetchImpl?: OptimizelyFetch,
    private readonly now: () => number = Date.now,
    private readonly retry: ReadinessRetryOptions = {},
  ) {
    this.grace = new ReadinessGrace(now, retry);
    this.token = config.token.trim();
    const configured = !!this.token && !/[\s\0]/.test(this.token);
    this.state = {
      tool: 'optimizely',
      enabled: true,
      ready: false,
      status: configured ? 'error' : 'missing_config',
      detail: configured
        ? 'readiness has not been established yet'
        : 'the Optimizely instance needs a token',
      adapter: OPTIMIZELY_ADAPTER,
      contractVersion: OPTIMIZELY_CONTRACT_VERSION,
      projects: [],
      credentialFingerprint: configured ? optimizelyCredentialFingerprint(this.token) : null,
      checkedAt: null,
    };
  }

  get configured(): boolean {
    return this.state.status !== 'missing_config';
  }

  secrets(): string[] {
    return this.token.length >= 4 ? [this.token] : [];
  }

  private async probeGet(endpoint: OptimizelyEndpoint) {
    return sendOptimizelyGet(endpoint, this.token, {
      timeoutMs: PROBE_TIMEOUT_MS,
      fetchImpl: this.fetchImpl,
    }).catch((err: unknown) => {
      if (err instanceof OptimizelyRequestError) return err;
      return { ok: false as const, httpStatus: null, category: 'network' as const };
    });
  }

  private async probeOnce(): Promise<{
    category: string | null;
    detail: string;
    projects: OptimizelyRuntimeProviderStatus['projects'];
  }> {
    const failed = (category: string, detail = '') => ({ category, detail, projects: [] });
    const listing = await this.probeGet({ name: 'projects' });
    if (listing instanceof OptimizelyRequestError) return failed('invalid_config', listing.message);
    if (!listing.ok) return failed(listing.category);
    const listed = listedProjects(listing.data);
    const projects: OptimizelyRuntimeProviderStatus['projects'] = [];
    let left = 0;
    for (const [index, project] of listed.entries()) {
      if (projects.length === MAX_PROJECTS) {
        left = listed.length - index;
        break;
      }
      const response = await this.probeGet({ name: 'environments', projectId: project.projectId });
      if (response instanceof OptimizelyRequestError)
        return failed('invalid_config', `project ${project.projectId}: ${response.message}`);
      if (!response.ok) {
        if (response.category === 'forbidden' || response.category === 'not_found') continue;
        return failed(response.category);
      }
      const environments = arr(obj(response.data).items)
        .map(obj)
        .filter((e) => e.archived !== true && str(e.key))
        .map((e) => str(e.key)!);
      if (environments.length === 0) continue;
      projects.push({ ...project, environments });
    }
    if (projects.length === 0)
      return failed('no_projects', 'the token can read no active Optimizely project with flags');
    const notes = [
      ...(left ? [`${left} more not listed`] : []),
      ...(arr(listing.data).length >= PROJECTS_PER_PAGE
        ? ['only the first page of projects read']
        : []),
    ];
    return {
      category: null,
      detail: `read-only API access to ${projects.map((p) => p.name).join(', ')}${notes.length ? ` (${notes.join('; ')})` : ''}`,
      projects,
    };
  }

  async refresh(): Promise<OptimizelyRuntimeProviderStatus> {
    if (!this.configured) return this.state;
    this.probing ??= (async () => {
      try {
        const outcome = await probeWithRetry(
          () => this.probeOnce(),
          (o) => o.category,
          this.retry,
        );
        const { category, detail, projects } = outcome;
        this.checkedAtMs = this.now();
        this.state.checkedAt = new Date(this.checkedAtMs).toISOString();
        if (this.grace.hold(category, this.state.ready)) {
          this.state.detail = `${this.readyDetail}${this.grace.note()}`;
          return this.state;
        }
        this.state.ready = category === null;
        this.state.status = category ?? 'ready';
        this.state.projects = category === null ? projects : [];
        this.state.detail =
          category === null
            ? detail
            : `${detail || category} (see docs/optimizely.md troubleshooting)`;
        if (category === null) this.readyDetail = this.state.detail;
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
      this.now() - this.checkedAtMs >= OPTIMIZELY_READINESS_REFRESH_MS
    );
  }

  async read(
    args: ValidatedOptimizelyArgs,
    bounds: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
  ): Promise<OptimizelyCallResult> {
    if (!this.state.ready)
      return { status: 'not_run', output: 'Optimizely is not ready', refused: 'not ready' };
    if (args.kind === 'search' && !args.query && args.project === undefined)
      return fit({ projects: this.projectListing() }, [], bounds.maxOutputBytes);
    let project: OptimizelyProject;
    try {
      project = resolveOptimizelyProject(this.state.projects, args.project);
    } catch (err) {
      const reason = err instanceof OptimizelyOperationError ? err.message : 'invalid project';
      return { status: 'not_run', output: reason, refused: reason };
    }
    const deadline = AbortSignal.timeout(bounds.timeoutMs);
    const signal = bounds.signal ? AbortSignal.any([bounds.signal, deadline]) : deadline;
    let requests = 0;
    const get = async (endpoint: OptimizelyEndpoint, what: string): Promise<unknown> => {
      requests += 1;
      if (requests > MAX_REQUESTS_PER_CALL)
        throw new CallFailure('output_limit', 'too many Optimizely requests for one answer');
      const response = await sendOptimizelyGet(endpoint, this.token, {
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        fetchImpl: this.fetchImpl,
      });
      if (!response.ok) {
        if (response.category === 'invalid_auth') this.checkedAtMs = 0;
        throw new CallFailure(response.category, what);
      }
      return response.data;
    };
    try {
      const where = { project: project.name, projectId: project.projectId };
      switch (args.kind) {
        case 'search':
          return await this.search(args, project, where, get, bounds.maxOutputBytes);
        case 'flag':
          return await this.flag(args, project, where, get, bounds.maxOutputBytes);
        case 'results':
          return await this.results(args, project, where, get, bounds.maxOutputBytes);
        case 'changes':
          return await this.changes(args, project, where, get, bounds.maxOutputBytes);
      }
    } catch (err) {
      if (err instanceof CallFailure)
        return {
          status: err.category === 'timeout' ? 'timed_out' : 'failed',
          errorCategory: err.category,
          output: err.message,
        };
      if (err instanceof OptimizelyOperationError)
        return { status: 'failed', errorCategory: 'invalid_request', output: err.message };
      return {
        status: signal.aborted ? 'timed_out' : 'failed',
        errorCategory: signal.aborted ? 'timeout' : 'error',
        output: signal.aborted ? OPTIMIZELY_ERROR_TEXT.timeout : 'the Optimizely read failed',
      };
    }
  }

  private projectListing(): Json[] {
    return this.state.projects.map((p) => ({
      project: p.name,
      projectId: p.projectId,
      ...(p.description ? { description: p.description } : {}),
      environments: p.environments,
    }));
  }

  private environmentsOf(project: OptimizelyProject): string[] {
    return this.state.projects.find((p) => p.projectId === project.projectId)?.environments ?? [];
  }

  private async search(
    args: Extract<ValidatedOptimizelyArgs, { kind: 'search' }>,
    project: OptimizelyProject,
    where: Json,
    get: (e: OptimizelyEndpoint, what: string) => Promise<unknown>,
    maxBytes: number,
  ): Promise<OptimizelyCallResult> {
    if (!args.query) return fit({ projects: this.projectListing() }, [], maxBytes);
    const listed = obj(
      await get(
        {
          name: 'flags',
          projectId: project.projectId,
          query: args.query,
          archived: args.archived,
        },
        'flag search',
      ),
    );
    const items = arr(listed.items).map(obj);
    const flags = items.map((item) => {
      const environments = Object.entries(obj(item.environments)).map(([envKey, raw]) => {
        const env = obj(raw);
        return {
          environment: envKey,
          enabled: bool(env.enabled),
          status: str(env.status),
          rules: arr(env.rules_detail)
            .map(obj)
            .map((rule) => ({
              key: str(rule.key),
              type: str(rule.type),
              status: str(rule.status),
              enabled: bool(rule.enabled),
              percentIncluded: percent(rule.traffic_allocation),
              primaryMetric: str(rule.primary_metric),
              daysRunning: num(rule.days_running),
            })),
        };
      });
      const running = environments.some((e) =>
        e.rules.some((r) => r.status === 'running' && r.type !== 'targeted_delivery'),
      );
      return {
        key: str(item.key),
        name: str(item.name),
        archived: bool(item.archived),
        runningExperiment: running,
        environments,
      };
    });
    flags.sort((a, b) => Number(b.runningExperiment) - Number(a.runningExperiment));
    const total = num(listed.total_count) ?? flags.length;
    return fit(
      {
        ...where,
        query: args.query,
        archivedFlags: args.archived,
        flags,
        flagsMatched: total,
        ...(total > flags.length
          ? {
              partial: `${flags.length} of ${total} matching flags shown; narrow the query. Absence from this page proves nothing.`,
            }
          : {}),
        ...(flags.length === 0
          ? {
              note: args.archived
                ? 'No archived flag matches either: the key may have been deleted, or never existed in this project.'
                : 'No active flag matches. Search again with archived: true; a key the SDK reports as "not in datafile" is usually archived.',
            }
          : {}),
      },
      [['flags']],
      maxBytes,
    );
  }

  private async flag(
    args: Extract<ValidatedOptimizelyArgs, { kind: 'flag' }>,
    project: OptimizelyProject,
    where: Json,
    get: (e: OptimizelyEndpoint, what: string) => Promise<unknown>,
    maxBytes: number,
  ): Promise<OptimizelyCallResult> {
    let flag: Json;
    try {
      flag = obj(
        await get(
          { name: 'flag', projectId: project.projectId, flagKey: args.flagKey },
          `flag ${args.flagKey}`,
        ),
      );
    } catch (err) {
      if (err instanceof CallFailure && err.category === 'not_found')
        return fit(
          {
            ...where,
            flag: args.flagKey,
            found: false,
            note: 'No flag with this exact key, active or archived. Use optimizely_search to find similar keys.',
          },
          [],
          maxBytes,
        );
      throw err;
    }
    const environments = obj(flag.environments);
    if (!Object.hasOwn(environments, args.environment))
      return fit(
        {
          ...where,
          flag: args.flagKey,
          note: `environment ${args.environment} does not exist; environments: ${Object.keys(environments).join(', ')}`,
        },
        [],
        maxBytes,
      );
    const ruleset = obj(
      await get(
        {
          name: 'ruleset',
          projectId: project.projectId,
          flagKey: args.flagKey,
          environment: args.environment,
        },
        `ruleset of ${args.flagKey}`,
      ),
    );
    const variations = arr(
      obj(
        await get(
          { name: 'variations', projectId: project.projectId, flagKey: args.flagKey },
          `variations of ${args.flagKey}`,
        ),
      ).items,
    ).map(obj);
    const rules = obj(ruleset.rules);
    const order = arr(ruleset.rule_priorities)
      .map(str)
      .filter((k): k is string => k !== null && Object.hasOwn(rules, k));
    for (const ruleKey of Object.keys(rules)) if (!order.includes(ruleKey)) order.push(ruleKey);
    const ids = [...new Set(order.flatMap((k) => audienceIds(obj(rules[k]))))];
    const audiences = new Map<string, { name: string; conditions: string }>();
    for (const id of ids.slice(0, MAX_AUDIENCES)) {
      const audience = obj(await get({ name: 'audience', audienceId: id }, `audience ${id}`));
      audiences.set(id, {
        name: str(audience.name) ?? `audience ${id}`,
        conditions: cap(audienceConditionText(audience.conditions), MAX_TEXT_CHARS)!,
      });
    }
    const names = new Map([...audiences].map(([id, a]) => [id, a.name]));
    const environment = obj(environments[args.environment]);
    return fit(
      {
        ...where,
        flag: {
          key: str(flag.key),
          name: str(flag.name),
          description: cap(str(flag.description), MAX_TEXT_CHARS),
          archived: bool(flag.archived),
          owner: str(flag.created_by_user_email),
          created: str(flag.created_time),
          updated: str(flag.updated_time),
          variables: Object.values(obj(flag.variable_definitions))
            .map(obj)
            .map((v) => ({
              key: str(v.key),
              type: str(v.type),
              default: cap(str(v.default_value), MAX_VALUE_CHARS),
            })),
        },
        otherEnvironments: Object.entries(environments)
          .filter(([key]) => key !== args.environment)
          .map(([key, raw]) => {
            const env = obj(raw);
            return {
              environment: key,
              enabled: bool(env.enabled),
              status: str(env.status),
              rules: arr(env.rules_detail)
                .map(obj)
                .map((r) => `${str(r.key)} (${str(r.type)}, ${str(r.status)})`),
            };
          }),
        environment: {
          key: args.environment,
          enabled: bool(ruleset.enabled ?? environment.enabled),
          status: str(environment.status),
          defaultVariation: str(ruleset.default_variation_key),
          updated: str(ruleset.updated_time),
          rules: order.map((ruleKey, index) => {
            const rule = obj(rules[ruleKey]);
            return {
              position: index + 1,
              key: ruleKey,
              name: str(rule.name),
              type: str(rule.type),
              status: str(rule.status),
              enabled: bool(rule.enabled),
              audience: audienceLogic(rule, names),
              audiences: audienceIds(rule).map((id) => ({
                id,
                name: audiences.get(id)?.name ?? null,
                conditions: audiences.get(id)?.conditions ?? 'not read (too many audiences)',
              })),
              percentIncluded: percent(rule.percentage_included),
              variations: Object.values(obj(rule.variations))
                .map(obj)
                .map((v) => ({ key: str(v.key), percent: percent(v.percentage_included) })),
              metrics: arr(rule.metrics)
                .map(obj)
                .map((m) => str(m.display_title) ?? `event ${str(m.event_id)}`),
              hypothesis: cap(str(rule.hypothesis), MAX_TEXT_CHARS),
              created: str(rule.created_time),
              updated: str(rule.updated_time),
              resultsUrl: str(rule.fetch_results_ui_url),
              allowListedUsers: Object.keys(obj(rule.allow_list)).length,
            };
          }),
        },
        variations: variations.map((v) => ({
          key: str(v.key),
          name: str(v.name),
          enabled: bool(v.enabled),
          archived: bool(v.archived),
          variables: Object.fromEntries(
            Object.entries(obj(v.variables)).map(([k, raw]) => [
              k,
              cap(str(obj(raw).value) ?? str(raw), MAX_VALUE_CHARS),
            ]),
          ),
        })),
      },
      [['variations'], ['environment', 'rules'], ['otherEnvironments']],
      maxBytes,
    );
  }

  private async results(
    args: Extract<ValidatedOptimizelyArgs, { kind: 'results' }>,
    project: OptimizelyProject,
    where: Json,
    get: (e: OptimizelyEndpoint, what: string) => Promise<unknown>,
    maxBytes: number,
  ): Promise<OptimizelyCallResult> {
    const ruleset = obj(
      await get(
        {
          name: 'ruleset',
          projectId: project.projectId,
          flagKey: args.flagKey,
          environment: args.environment,
        },
        `ruleset of ${args.flagKey} in ${args.environment}`,
      ),
    );
    const rules = obj(ruleset.rules);
    const experiments = Object.entries(rules).filter(
      ([, raw]) => str(obj(raw).layer_experiment_id) && str(obj(raw).type) !== 'targeted_delivery',
    );
    const chosen =
      args.ruleKey !== undefined
        ? experiments.find(([key]) => key === args.ruleKey)
        : experiments.length === 1
          ? experiments[0]
          : undefined;
    if (chosen === undefined) {
      const valid = experiments.map(([key]) => key).join(', ');
      throw new OptimizelyOperationError(
        args.ruleKey !== undefined
          ? `${args.ruleKey} is not an experiment rule of ${args.flagKey} in ${args.environment}; experiment rules: ${valid || 'none'}`
          : experiments.length === 0
            ? `${args.flagKey} has no experiment rule in ${args.environment}`
            : `name the rule: ${valid}`,
      );
    }
    const [ruleKey, rawRule] = chosen;
    const rule = obj(rawRule);
    const experimentId = str(rule.layer_experiment_id)!;
    const results = obj(await get({ name: 'results', experimentId }, `results of ${ruleKey}`));
    const reach = obj(results.reach);
    return fit(
      {
        ...where,
        flag: args.flagKey,
        environment: args.environment,
        rule: ruleKey,
        ruleStatus: str(rule.status),
        resultsUrl: str(rule.fetch_results_ui_url),
        start: str(results.start_time),
        end: str(results.end_time),
        lastCalculated: str(results.last_calculated_time),
        isStale: bool(results.is_stale),
        confidenceThreshold: num(results.confidence_threshold),
        reach: {
          total: num(reach.total_count),
          variations: Object.values(obj(reach.variations))
            .map(obj)
            .map((v) => ({
              name: str(v.name),
              count: num(v.count),
              share: num(v.variation_reach),
            })),
        },
        metrics: arr(results.metrics)
          .map(obj)
          .map((metric, index) => ({
            name: str(metric.name),
            primary: index === 0,
            aggregator: str(metric.aggregator),
            scope: str(metric.scope),
            field: str(metric.field),
            winningDirection: str(metric.winning_direction),
            variations: Object.values(obj(metric.results))
              .map(obj)
              .map((v) => {
                const lift = obj(v.lift);
                return {
                  name: str(v.name),
                  baseline: bool(v.is_baseline),
                  samples: num(v.samples),
                  value: num(v.value),
                  rate: num(v.rate),
                  ...(Object.keys(lift).length > 0
                    ? {
                        lift: {
                          value: num(lift.value),
                          confidenceInterval: arr(lift.confidence_interval).map(num),
                          significance: num(lift.significance),
                          isSignificant: bool(lift.is_significant),
                          status: str(lift.lift_status),
                          visitorsRemaining: num(lift.visitors_remaining),
                        },
                      }
                    : {}),
                };
              }),
          })),
      },
      [['metrics']],
      maxBytes,
    );
  }

  private async changes(
    args: Extract<ValidatedOptimizelyArgs, { kind: 'changes' }>,
    project: OptimizelyProject,
    where: Json,
    get: (e: OptimizelyEndpoint, what: string) => Promise<unknown>,
    maxBytes: number,
  ): Promise<OptimizelyCallResult> {
    const window = {
      ...(args.since === undefined ? {} : { startTime: args.since }),
      ...(args.until === undefined ? {} : { endTime: args.until }),
    };
    if (args.flagKey === undefined) {
      const changes = arr(
        await get(
          { name: 'changes', projectId: project.projectId, entities: [], ...window },
          'change history',
        ),
      ).map((raw) => {
        const entity = obj(obj(raw).entity);
        const flag = /\/flags\/([A-Za-z0-9_-]{1,64})(?:\/|$)/.exec(str(entity.api_url) ?? '')?.[1];
        return {
          ...projectChange(raw),
          ...(flag === undefined ? {} : { flag }),
          name: cap(str(entity.name), 200),
        };
      });
      return fit(
        {
          ...where,
          since: args.since,
          ...(args.until === undefined ? {} : { until: args.until }),
          changes,
          note:
            changes.length >= 25
              ? 'The newest 25 changes in the window; there may be more: set until to the oldest time shown.'
              : 'Every change in the window, newest first. Audience, allow-list and variable values are not shown.',
        },
        [['changes']],
        maxBytes,
      );
    }
    const flagKey = args.flagKey;
    const flag = obj(
      await get({ name: 'flag', projectId: project.projectId, flagKey }, `flag ${flagKey}`),
    );
    const flagId = str(flag.id);
    if (flagId === null) throw new CallFailure('invalid_json', `flag ${flagKey}`);
    const entities: Array<{ type: 'flag' | 'ruleset'; id: string }> = [
      { type: 'flag', id: flagId },
    ];
    const known = this.environmentsOf(project);
    const all = Object.keys(obj(flag.environments))
      .filter((key) => known.length === 0 || known.includes(key))
      .sort((a, b) => Number(b === 'production') - Number(a === 'production'));
    const environments = all.slice(0, 3);
    const notCovered = all.slice(3);
    for (const environment of environments) {
      const ruleset = obj(
        await get(
          {
            name: 'ruleset',
            projectId: project.projectId,
            flagKey,
            environment,
          },
          `ruleset of ${flagKey} in ${environment}`,
        ),
      );
      const id = str(ruleset.id);
      if (id !== null) entities.push({ type: 'ruleset', id });
    }
    const changes = arr(
      await get(
        { name: 'changes', projectId: project.projectId, entities, ...window },
        'change history',
      ),
    ).map(projectChange);
    return fit(
      {
        ...where,
        flag: flagKey,
        ...(args.since === undefined ? {} : { since: args.since }),
        ...(args.until === undefined ? {} : { until: args.until }),
        environments,
        ...(notCovered.length > 0 ? { rulesetChangesNotRead: notCovered } : {}),
        changes,
        note: `The last 25 changes${args.since === undefined && args.until === undefined ? '' : ' in the window'}, newest first. Audience, allow-list and variable values are not shown.`,
      },
      [['changes']],
      maxBytes,
    );
  }
}
