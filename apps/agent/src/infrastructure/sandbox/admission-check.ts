/**
 * `sandbox-check`'s admission step (step 0, `SANDBOX_CHECK_ADMISSION=on`):
 * proves that the cluster, not only the agent, keeps sandbox pods and claims
 * in shape. It sends dry-run creates (`dryRun=All`) as the agent's service
 * account: a control pod and claim rendered from the loaded templates exactly
 * as an acquire renders them, and negative cases that each change one
 * property. The controls must be admitted, every negative refused by
 * admission. Nothing is persisted; the step then reads each admitted name
 * once to prove it.
 *
 * Each case gets a fresh random workspace name, so it never meets the check's
 * own sandbox or another case. The caps it exceeds are the template's own:
 * the sandbox container's CPU and memory limits and the claim's storage
 * request, which the deployment's policy uses as its caps. Each over-cap case
 * is the smallest step above its cap (1m CPU, 1 byte), so a cap raised by
 * even that much admits it.
 */
import { randomBytes } from 'node:crypto';
import { KubeApiError } from './kube-client.js';
import { errorText, safeText, StepFailure } from './check-failure.js';
import { claimName, SANDBOX_CONTAINER } from './templates.js';

type Json = Record<string, unknown>;

export type AdmissionKind = 'pod' | 'claim';

/** What the step needs from the provider (the Kubernetes one has it). */
export interface AdmissionTarget {
  /** The pod and claim of a workspace, rendered from the loaded templates. */
  render(workspace16: string): { pod: Json; claim: Json };
  /** A create with `dryRun=All`: resolves when admitted, throws the API's answer. */
  dryRun(kind: AdmissionKind, body: Json): Promise<void>;
  /** Whether an object of that name exists now. */
  exists(kind: AdmissionKind, name: string): Promise<boolean>;
}

/**
 * How the API server answered one dry run:
 * - `admitted`: 2xx.
 * - `refused`: an admission webhook or a ValidatingAdmissionPolicy denied it.
 * - `unauthenticated` (401), `forbidden` (RBAC: the service account may not
 *   create it at all), `conflict` (409, the name exists), `unreachable` (no
 *   answer: connection, TLS or timeout), `error` (any other answer, such as a
 *   422 from the API's own validation).
 */
export type AdmissionOutcome =
  'admitted' | 'refused' | 'unauthenticated' | 'forbidden' | 'conflict' | 'unreachable' | 'error';

export interface AdmissionCaseResult {
  case: string;
  kind: AdmissionKind;
  name: string;
  expect: 'admitted' | 'refused';
  outcome: AdmissionOutcome;
  pass: boolean;
  detail?: string;
}

interface AdmissionCase {
  case: string;
  kind: AdmissionKind;
  expect: 'admitted' | 'refused';
  /** null: the case could not be built (`detail` says why). */
  body: Json | null;
  detail?: string;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** `admission webhook "<name>" denied the request: …` (Kyverno, Gatekeeper, …). */
const WEBHOOK_DENIAL = /admission webhook "[^"]*" denied the request/;
/** `ValidatingAdmissionPolicy '<name>' with binding '<name>' denied request: …`. */
const POLICY_DENIAL = /ValidatingAdmissionPolicy '[^']*'.* denied request/;
/** RBAC: `pods is forbidden: User "…" cannot create resource "pods" …`. */
const RBAC_DENIAL = /cannot [a-z]+ resource "/;

/** Tells an admission refusal apart from every other failure of a create. */
export function classifyAdmission(error: unknown): { outcome: AdmissionOutcome; detail: string } {
  if (!(error instanceof KubeApiError))
    return {
      outcome: 'unreachable',
      detail: safeText(error instanceof Error ? error.message : String(error), 200),
    };
  const detail = `${error.status} ${error.reason}: ${safeText(error.message, 200)}`;
  if (error.status === 401) return { outcome: 'unauthenticated', detail };
  if (error.status === 409) return { outcome: 'conflict', detail };
  if (
    error.status >= 400 &&
    error.status < 500 &&
    (WEBHOOK_DENIAL.test(error.message) || POLICY_DENIAL.test(error.message))
  )
    return { outcome: 'refused', detail };
  if (error.status === 403 && RBAC_DENIAL.test(error.message))
    return { outcome: 'forbidden', detail };
  return { outcome: 'error', detail };
}

// ---- quantities ---------------------------------------------------------------

/**
 * The Kubernetes quantity syntax: `<sign><number><suffix>`, where the number
 * is `5`, `5.`, `5.25` or `.25` and the suffix is a binary one (`Ki` to `Ei`),
 * a decimal exponent (`e3`, `E-2`) or a decimal SI one (`n`, `u`, `m`, none,
 * `k`, `M`, `G`, `T`, `P`, `E`). A lone `E` is exa; `E` with digits is an
 * exponent.
 */
const QUANTITY =
  /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+)|(Ki|Mi|Gi|Ti|Pi|Ei|n|u|m|k|M|G|T|P|E))?$/;
/** Each decimal suffix's power of ten. */
const DECIMAL_SI: Record<string, number> = {
  n: -9,
  u: -6,
  m: -3,
  '': 0,
  k: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18,
};
/** Each binary suffix's power of two. */
const BINARY_SI: Record<string, number> = { Ki: 10, Mi: 20, Gi: 30, Ti: 40, Pi: 50, Ei: 60 };
/** No cap needs a power of ten beyond this; it bounds the arithmetic. */
const MAX_EXPONENT = 64;

/** A quantity in base units (cores, bytes), exactly: `numerator / denominator`. */
export interface Quantity {
  numerator: bigint;
  denominator: bigint;
}

/**
 * A Kubernetes quantity (`8`, `500m`, `12Gi`, `20G`, `20e9`, `1.5`) in base
 * units, exactly; null if it is not one, or negative (no cap is).
 */
export function parseQuantity(value: unknown): Quantity | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
  const match = QUANTITY.exec(text);
  if (!match) return null;
  const [, sign, number, exponent, suffix = ''] = match;
  const [whole, fraction = ''] = number!.split('.');
  let numerator = BigInt(`${whole}${fraction}`);
  let denominator = 10n ** BigInt(fraction.length);
  if (sign === '-' && numerator !== 0n) return null;
  if (suffix in BINARY_SI) {
    numerator *= 2n ** BigInt(BINARY_SI[suffix]!);
  } else {
    const power = exponent === undefined ? DECIMAL_SI[suffix]! : Number(exponent);
    if (Math.abs(power) > MAX_EXPONENT) return null;
    if (power >= 0) numerator *= 10n ** BigInt(power);
    else denominator *= 10n ** BigInt(-power);
  }
  return { numerator, denominator };
}

/** The smallest whole number of `1 / perUnit` base units above `cap`. */
const above = (cap: Quantity, perUnit: bigint) => (cap.numerator * perUnit) / cap.denominator + 1n;

/**
 * The smallest CPU above `cap` a pod can ask for: one millicore more
 * (`8` → `8001m`).
 */
export const overCpu = (cap: Quantity) => `${above(cap, 1000n)}m`;

/** The smallest size above `cap`: one byte more (`12Gi` → `12884901889`). */
export const overBytes = (cap: Quantity) => String(above(cap, 1n));

/** The caps the template sets: the sandbox container's limits and the claim's size. */
function templateCaps(rendered: { pod: Json; claim: Json }) {
  const container = list(record(rendered.pod.spec).containers).find(
    (c) => c.name === SANDBOX_CONTAINER,
  );
  const limits = record(record(container?.resources).limits);
  return {
    cpu: limits.cpu as unknown,
    memory: limits.memory as unknown,
    storage: record(record(record(rendered.claim.spec).resources).requests).storage as unknown,
  };
}

// ---- cases --------------------------------------------------------------------

const fresh = () => randomBytes(8).toString('hex');

function sandboxContainer(pod: Json): Json {
  return list(record(pod.spec).containers).find((c) => c.name === SANDBOX_CONTAINER)!;
}

function setLimit(pod: Json, resource: 'cpu' | 'memory', value: string) {
  const container = sandboxContainer(pod);
  const resources = record(container.resources);
  container.resources = {
    ...resources,
    limits: { ...record(resources.limits), [resource]: value },
  };
}

/** The controls and the negative cases, each on its own fresh workspace name. */
function admissionCases(target: AdmissionTarget): {
  caps: ReturnType<typeof templateCaps>;
  cases: AdmissionCase[];
} {
  const caps = templateCaps(target.render(fresh()));
  const pod = (name: string, change: (pod: Json) => void, expect: 'refused' | 'admitted') => {
    const body = target.render(fresh()).pod;
    change(body);
    return { case: name, kind: 'pod' as const, expect, body };
  };
  const claim = (name: string, change: (claim: Json) => void, expect: 'refused' | 'admitted') => {
    const body = target.render(fresh()).claim;
    change(body);
    return { case: name, kind: 'claim' as const, expect, body };
  };
  /** A case over a cap the template does not set (or sets unreadably) cannot be built. */
  const overCap = (
    name: string,
    kind: AdmissionKind,
    what: string,
    value: unknown,
    build: (cap: Quantity) => AdmissionCase,
  ): AdmissionCase => {
    const cap = parseQuantity(value);
    return cap === null
      ? {
          case: name,
          kind,
          expect: 'refused',
          body: null,
          detail: `the template sets no readable ${what}, the cap this case exceeds`,
        }
      : build(cap);
  };
  const cases = [
    pod('control pod', () => undefined, 'admitted'),
    claim('control claim', () => undefined, 'admitted'),
    pod(
      'pod without runtimeClassName',
      (body) => {
        delete record(body.spec).runtimeClassName;
      },
      'refused',
    ),
    pod(
      'pod with a Secret volume not in the template',
      (body) => {
        const spec = record(body.spec);
        spec.volumes = [
          ...list(spec.volumes),
          { name: 'admission-check-secret', secret: { secretName: `sandbox-check-${fresh()}` } },
        ];
        const container = sandboxContainer(body);
        container.volumeMounts = [
          ...list(container.volumeMounts),
          { name: 'admission-check-secret', mountPath: '/run/admission-check', readOnly: true },
        ];
      },
      'refused',
    ),
    overCap('pod over the CPU cap', 'pod', 'CPU limit on the sandbox container', caps.cpu, (cap) =>
      pod('pod over the CPU cap', (body) => setLimit(body, 'cpu', overCpu(cap)), 'refused'),
    ),
    overCap(
      'pod over the memory cap',
      'pod',
      'memory limit on the sandbox container',
      caps.memory,
      (cap) =>
        pod(
          'pod over the memory cap',
          (body) => setLimit(body, 'memory', overBytes(cap)),
          'refused',
        ),
    ),
    overCap('claim over the storage cap', 'claim', 'claim storage request', caps.storage, (cap) =>
      claim(
        'claim over the storage cap',
        (body) => {
          const spec = record(body.spec);
          const resources = record(spec.resources);
          spec.resources = {
            ...resources,
            requests: { ...record(resources.requests), storage: overBytes(cap) },
          };
        },
        'refused',
      ),
    ),
    claim(
      'claim with a dataSource',
      (body) => {
        // A clone of another workspace's claim.
        record(body.spec).dataSource = { kind: 'PersistentVolumeClaim', name: claimName(fresh()) };
      },
      'refused',
    ),
  ];
  return { caps, cases };
}

const nameOf = (body: Json | null) => String(record(body?.metadata).name ?? '');

/**
 * Runs every case, then proves no dry run persisted an object. Resolves with
 * the step's data; throws a StepFailure with the same data when a control was
 * not admitted, a negative was not refused by admission, or an object exists.
 */
export async function runAdmissionStep(target: AdmissionTarget, signal: AbortSignal) {
  const { caps, cases } = admissionCases(target);
  const results: AdmissionCaseResult[] = [];
  for (const entry of cases) {
    signal.throwIfAborted();
    const base = {
      case: entry.case,
      kind: entry.kind,
      name: nameOf(entry.body),
      expect: entry.expect,
    };
    if (entry.body === null) {
      results.push({ ...base, outcome: 'error', pass: false, detail: entry.detail });
      continue;
    }
    let outcome: AdmissionOutcome = 'admitted';
    let detail: string | undefined;
    try {
      await target.dryRun(entry.kind, entry.body);
    } catch (error) {
      ({ outcome, detail } = classifyAdmission(error));
    }
    results.push({
      ...base,
      outcome,
      pass: outcome === entry.expect,
      ...(detail === undefined ? {} : { detail }),
    });
  }
  const persisted: string[] = [];
  const unread: string[] = [];
  for (const result of results.filter((r) => r.outcome === 'admitted')) {
    signal.throwIfAborted();
    const object = `${result.kind} ${result.name}`;
    try {
      if (await target.exists(result.kind, result.name)) persisted.push(object);
    } catch (error) {
      unread.push(`${object} (${errorText(error)})`);
    }
  }
  const data = {
    caps: Object.fromEntries(
      Object.entries(caps).map(([key, value]) => [key, value === undefined ? null : String(value)]),
    ),
    cases: results,
    ...(persisted.length > 0 ? { persisted } : {}),
  };
  // The answers stay in `cases`: repeated in the summary they would crowd it out.
  const problems = results
    .filter((r) => !r.pass)
    .map((r) => `${r.case}: ${r.outcome}, expected ${r.expect}`);
  if (persisted.length > 0)
    problems.push(`a dry run persisted ${persisted.join(', ')}; delete it by hand`);
  if (unread.length > 0) problems.push(`could not read back ${unread.join(', ')}`);
  if (problems.length > 0) throw new StepFailure(problems.join('; '), data);
  return data;
}
