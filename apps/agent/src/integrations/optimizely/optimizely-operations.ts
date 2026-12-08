import { OPTIMIZELY_KEY } from '../../contracts/tool-kinds.js';

export interface OptimizelyProject {
  name: string;
  projectId: string;
}

export const OPTIMIZELY_ADAPTER = 'optimizely-rest-v1';
export const OPTIMIZELY_CONTRACT_VERSION = 'optimizely-read-v1';
export const OPTIMIZELY_OPERATIONS = ['search', 'flag', 'results', 'changes'] as const;
export type OptimizelyOperation = (typeof OPTIMIZELY_OPERATIONS)[number];
export const MAX_OPTIMIZELY_QUERY_CHARS = 100;

export type ValidatedOptimizelyArgs =
  | { kind: 'search'; query: string; project?: string; archived: boolean }
  | { kind: 'flag'; flagKey: string; project?: string; environment: string }
  | { kind: 'results'; flagKey: string; project?: string; environment: string; ruleKey?: string }
  | { kind: 'changes'; flagKey?: string; project?: string; since?: string; until?: string };

export class OptimizelyOperationError extends Error {
  override name = 'OptimizelyOperationError';
}

const FIELDS: Record<OptimizelyOperation, string[]> = {
  search: ['query', 'project', 'archived'],
  flag: ['flagKey', 'project', 'environment'],
  results: ['flagKey', 'project', 'environment', 'ruleKey'],
  changes: ['flagKey', 'project', 'since', 'until'],
};

export function isOptimizelyOperation(value: unknown): value is OptimizelyOperation {
  return typeof value === 'string' && (OPTIMIZELY_OPERATIONS as readonly string[]).includes(value);
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

function printable(value: string): boolean {
  return ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

export function validateOptimizelyOperation(
  operation: unknown,
  args: unknown,
): ValidatedOptimizelyArgs {
  if (!isOptimizelyOperation(operation))
    throw new OptimizelyOperationError('unknown Optimizely operation');
  if (args === null || typeof args !== 'object' || Array.isArray(args))
    throw new OptimizelyOperationError('arguments must be an object');
  const input = Object.fromEntries(
    Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined),
  );
  if (Object.keys(input).some((key) => !FIELDS[operation].includes(key)))
    throw new OptimizelyOperationError('unknown argument');
  const key = (name: string, fallback?: string): string => {
    const value = input[name] ?? fallback;
    if (typeof value !== 'string' || !OPTIMIZELY_KEY.test(value))
      throw new OptimizelyOperationError(
        `${name} must be an Optimizely key (1 to 64 letters, digits, - or _)`,
      );
    return value;
  };
  const optionalKey = (name: string) => (input[name] === undefined ? undefined : key(name));
  const project = (): string | undefined => {
    const value = input.project;
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > 64 || !printable(value))
      throw new OptimizelyOperationError('project must be a configured project name or ID');
    return value.trim();
  };
  const withProject = <T extends Record<string, unknown>>(value: T, p = project()) =>
    p === undefined ? value : { ...value, project: p };
  switch (operation) {
    case 'search': {
      const query = input.query ?? '';
      if (
        typeof query !== 'string' ||
        query.length > MAX_OPTIMIZELY_QUERY_CHARS ||
        !printable(query)
      )
        throw new OptimizelyOperationError(
          `query must be text of at most ${MAX_OPTIMIZELY_QUERY_CHARS} characters`,
        );
      const archived = input.archived ?? false;
      if (typeof archived !== 'boolean')
        throw new OptimizelyOperationError('archived must be true or false');
      return withProject({ kind: 'search' as const, query: query.trim(), archived });
    }
    case 'flag':
      return withProject({
        kind: 'flag' as const,
        flagKey: key('flagKey'),
        environment: key('environment', 'production'),
      });
    case 'results': {
      const ruleKey = optionalKey('ruleKey');
      return withProject({
        kind: 'results' as const,
        flagKey: key('flagKey'),
        environment: key('environment', 'production'),
        ...(ruleKey === undefined ? {} : { ruleKey }),
      });
    }
    case 'changes': {
      const time = (name: string): string | undefined => {
        const value = input[name];
        if (value === undefined) return undefined;
        const [year, month, day] =
          typeof value === 'string' ? value.split(/[-T]/, 3).map(Number) : [];
        if (
          typeof value !== 'string' ||
          !RFC3339.test(value) ||
          Number.isNaN(Date.parse(value)) ||
          new Date(Date.UTC(year!, month! - 1, day!)).getUTCDate() !== day
        )
          throw new OptimizelyOperationError(`${name} must be an RFC 3339 timestamp`);
        return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
      };
      const flagKey = optionalKey('flagKey');
      const since = time('since');
      const until = time('until');
      if (flagKey === undefined && since === undefined)
        throw new OptimizelyOperationError("name a flagKey, or since for the project's changes");
      if (since !== undefined && until !== undefined && since > until)
        throw new OptimizelyOperationError('since must not be later than until');
      return withProject({
        kind: 'changes' as const,
        ...(flagKey === undefined ? {} : { flagKey }),
        ...(since === undefined ? {} : { since }),
        ...(until === undefined ? {} : { until }),
      });
    }
  }
}

export function validateTransportOptimizelyArgs(
  operation: string,
  args: unknown,
): ValidatedOptimizelyArgs {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const { kind, ...rest } = args as Record<string, unknown>;
    if (kind !== undefined && kind !== operation)
      throw new OptimizelyOperationError('operation mismatch');
    return validateOptimizelyOperation(operation, rest);
  }
  return validateOptimizelyOperation(operation, args);
}

export function resolveOptimizelyProject(
  projects: readonly OptimizelyProject[],
  project: string | undefined,
): OptimizelyProject {
  if (project === undefined) {
    if (projects.length === 1) return projects[0]!;
    throw new OptimizelyOperationError(
      `name the project: ${projects.map((p) => `${p.name} (${p.projectId})`).join(', ')}`,
    );
  }
  const byId = projects.find((p) => p.projectId === project);
  if (byId !== undefined) return byId;
  const wanted = project.toLowerCase();
  const byName = projects.filter((p) => p.name.toLowerCase() === wanted);
  const listing = projects.map((p) => `${p.name} (${p.projectId})`).join(', ');
  if (byName.length > 1)
    throw new OptimizelyOperationError(
      `project ${project.slice(0, 64)} names more than one project; use its ID: ${listing}`,
    );
  if (byName.length === 0)
    throw new OptimizelyOperationError(
      `project ${project.slice(0, 64)} is not available; use one of: ${listing}`,
    );
  return byName[0]!;
}

export const OPTIMIZELY_SEARCH_TOOL = 'optimizely_search';
export const OPTIMIZELY_FLAG_TOOL = 'optimizely_flag';
export const OPTIMIZELY_RESULTS_TOOL = 'optimizely_results';
export const OPTIMIZELY_CHANGES_TOOL = 'optimizely_changes';
export const OPTIMIZELY_TOOLS: Record<OptimizelyOperation, string> = {
  search: OPTIMIZELY_SEARCH_TOOL,
  flag: OPTIMIZELY_FLAG_TOOL,
  results: OPTIMIZELY_RESULTS_TOOL,
  changes: OPTIMIZELY_CHANGES_TOOL,
};

const READ_ONLY =
  'Read-only Optimizely Feature Experimentation API, live data. It cannot bucket a user ID (say which variation a given user gets).';
export const OPTIMIZELY_DESCRIPTIONS: Record<OptimizelyOperation, string> = {
  search: `Search the Optimizely flags of one configured project by text in the flag key, name or description (not rule keys, IDs or audience names; rule keys usually contain the flag key). Returns up to 100 flags with their status and rules per environment (running experiments first). "partial" means more flags matched: narrow the query, never conclude a key is missing from a partial answer. Set archived to search archived flags, which explains SDK errors like "Feature key X is not in datafile". An empty query lists the configured projects and their environments. ${READ_ONLY}`,
  flag: `Read one Optimizely flag by its exact key: description, owner, variables with defaults, the other environments in one line each, and for one environment (default production) the rules in evaluation order with type, status, audiences and their conditions, traffic per variation in percent, variable values per variation, metrics, hypothesis, start and update times, the results page URL and the number of allow-listed users. A variation with the flag off serves the variable defaults. ${READ_ONLY}`,
  results: `Read the results of an experiment rule of one Optimizely flag: per metric (primary first) and variation the samples, value, lift with confidence interval and significance as Optimizely last calculated them, and the reach. Name the flag and environment (default production); ruleKey is needed only when the flag has more than one experiment rule. A results page URL contains the project ID; find its flag with optimizely_search or optimizely_flag. Results are as fresh as Optimizely's last calculation (see is_stale and lastCalculated). ${READ_ONLY}`,
  changes: `Read up to 25 Optimizely changes, newest first: time, environment, summary, source, author e-mail, and per changed property the before and after values where they are plain settings (enabled, status, traffic, variation percentages). With flagKey: the changes of that flag and its rulesets ("who changed X", "when was X turned on"). Without it, since (and optionally until, RFC 3339) lists every change in the project in that window, each naming its flag and rule: use it for "what changed in Optimizely before this alert" when no flag is known. 25 rows means there may be more: move until back to the oldest time shown. ${READ_ONLY}`,
};
