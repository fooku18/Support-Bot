/**
 * A simulated Kubernetes API for the sandbox provider's tests: an HTTP server
 * with the endpoints the provider calls (pods, claims, events, access
 * reviews), driven by a fake clock. Pods follow a script (schedule, start,
 * Ready, failure, termination message, events per UID); claims bind
 * immediately, on schedule or never; deletes honour UID and resource-version
 * preconditions and take time (finalizer-like), claims wait for the pods that
 * use them; merge patches honour `metadata.uid` and `metadata.resourceVersion`;
 * creates go through an optional admission policy (`admission`, e.g.
 * `sandboxPolicy()`), and a `dryRun=All` create answers like a real one but
 * stores nothing; any request can be answered with an injected error.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Clock } from '../../../src/infrastructure/sandbox/clock.js';

export class FakeClock implements Clock {
  constructor(public t = Date.UTC(2026, 10, 30, 8)) {}
  now() {
    return this.t;
  }
  async sleep(ms: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.t += ms;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export interface PodScript {
  /** ms after create; null: never scheduled. */
  scheduleAt?: number | null;
  nodeName?: string;
  /** ms after create the container starts (scheduled and claim Bound); null: never. */
  startAt?: number | null;
  /** Waiting reason while scheduled but not started. */
  waitingReason?: string;
  readyAt?: number;
  /** ms after create the started pod fails. */
  failAt?: number;
  terminationMessage?: string;
  statusReason?: string;
  failBeforeStart?: { at: number; reason: string };
  unknownAt?: number;
  events?: { at: number; reason: string; message: string; type?: string }[];
  /** A graceful delete takes this long. */
  terminationMs?: number;
  /** `graceful`: only a grace-period-0 delete removes it; `always`: nothing does. */
  stuck?: 'graceful' | 'always';
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
/** A created object as the tests see it. */
export type FakeObjectBody = Json & {
  metadata: Json & { name: string; uid: string; resourceVersion: string };
};

interface FakeObject {
  object: Json;
  createdAt: number;
  deletionAt?: number;
}
interface FakePod extends FakeObject {
  script: PodScript;
  emitted: Set<number>;
}
interface FakeClaim extends FakeObject {
  binding: 'immediate' | 'onSchedule' | 'never';
  terminationMs: number;
  stuck: boolean;
}

interface Injection {
  method: string;
  path: RegExp;
  status: number;
  reason?: string;
  message?: string;
  times: number;
  /** Answer 200 with this body instead of an error. */
  body?: (object: Json | undefined) => Json;
}

interface Hold {
  method: string;
  path: RegExp;
  stage: 'request' | 'response';
  used: boolean;
  arrive: () => void;
  gate: Promise<void>;
}

export const NAMESPACE = 'sandboxes';
export const SA_TOKEN = 'synthetic-service-account-token';

const DEFAULT_SCRIPT: PodScript = { scheduleAt: 1000, startAt: 3000, readyAt: 5000 };

/** A create's admission: a refusal reason, or null to admit it. */
export type AdmissionPolicy = (
  resource: 'pods' | 'persistentvolumeclaims',
  body: Json,
) => string | null;

/** The webhook name the fake's admission refusals carry. */
export const POLICY_WEBHOOK = 'validate.policy.example.com';

const QUANTITY = /^(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+)|(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei))?$/;
const DECIMAL_SUFFIX: Record<string, number> = {
  n: -9,
  u: -6,
  m: -3,
  k: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18,
};
const BINARY_SUFFIX: Record<string, bigint> = {
  Ki: 10n,
  Mi: 20n,
  Gi: 30n,
  Ti: 40n,
  Pi: 50n,
  Ei: 60n,
};

/** A quantity as `digits × 2^binary × 10^decimal` base units, exactly. */
interface FakeQuantity {
  digits: bigint;
  binary: bigint;
  decimal: number;
}

/**
 * Reads a Kubernetes quantity (plain or decimal number, an exponent such as
 * `20e9`, or a decimal or binary suffix) exactly; null when unreadable. The
 * fake's own reader, independent of the check's, so a test of the check
 * does not lean on the code it tests.
 */
function quantity(value: unknown): FakeQuantity | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = QUANTITY.exec(String(value));
  if (!match) return null;
  const [whole = '', fraction = ''] = match[1]!.split('.');
  const suffix = match[3] ?? '';
  return {
    digits: BigInt(`${whole}${fraction}` || '0'),
    binary: BINARY_SUFFIX[suffix] ?? 0n,
    decimal: Number(match[2] ?? 0) + (DECIMAL_SUFFIX[suffix] ?? 0) - fraction.length,
  };
}

/** Whether `a` is above `b`, compared exactly. */
function above(a: FakeQuantity, b: FakeQuantity): boolean {
  const low = Math.min(a.decimal, b.decimal);
  const scale = (q: FakeQuantity) => q.digits * 2n ** q.binary * 10n ** BigInt(q.decimal - low);
  return scale(a) > scale(b);
}

/**
 * Refuses a value that is missing, unreadable or above `cap`: a value the
 * fake cannot read fails closed instead of slipping past the comparison.
 */
function overCap(value: unknown, cap: FakeQuantity, what: string): string | null {
  const read = quantity(value);
  if (!read) return `the ${what} is not a readable quantity`;
  return above(read, cap) ? `the ${what} exceeds its cap` : null;
}

function readCap(value: string, name: string): FakeQuantity {
  const cap = quantity(value);
  if (!cap) throw new Error(`sandboxPolicy: the ${name} cap ${value} is not a quantity`);
  return cap;
}

/**
 * A synthetic version of the deployment's sandbox policy: a pod must use the
 * runtime class, mount no Secret but the allowed ones, and stay within the
 * CPU and memory caps; a claim stays within the storage cap and starts empty.
 * The caps are quantities; a missing or unreadable limit or size is refused.
 */
export function sandboxPolicy(
  options: {
    runtimeClass?: string;
    secrets?: string[];
    cpu?: string;
    memory?: string;
    storage?: string;
  } = {},
): AdmissionPolicy {
  const {
    runtimeClass = 'gvisor',
    secrets = ['sandbox-docker-config'],
    cpu = '8',
    memory = '12Gi',
    storage = '20Gi',
  } = options;
  const caps = {
    cpu: readCap(cpu, 'CPU'),
    memory: readCap(memory, 'memory'),
    storage: readCap(storage, 'storage'),
  };
  return (resource, body) => {
    const spec = body.spec ?? {};
    if (resource === 'persistentvolumeclaims') {
      const storageRefusal = overCap(
        spec.resources?.requests?.storage,
        caps.storage,
        'storage request',
      );
      if (storageRefusal) return storageRefusal;
      if (spec.dataSource || spec.dataSourceRef) return 'a claim must start empty';
      return null;
    }
    if (spec.runtimeClassName !== runtimeClass) return `the pod must use ${runtimeClass}`;
    if ((spec.volumes ?? []).some((v: Json) => v.secret && !secrets.includes(v.secret.secretName)))
      return 'the pod mounts a Secret that is not allowed';
    for (const c of spec.containers ?? []) {
      const refusal =
        overCap(c.resources?.limits?.cpu, caps.cpu, 'CPU limit') ??
        overCap(c.resources?.limits?.memory, caps.memory, 'memory limit');
      if (refusal) return refusal;
    }
    return null;
  };
}

export class FakeKube {
  readonly pods = new Map<string, FakePod>();
  readonly claims = new Map<string, FakeClaim>();
  readonly events: Json[] = [];
  readonly requests: {
    method: string;
    path: string;
    query: string;
    body?: Json;
    contentType?: string;
  }[] = [];
  readonly tokens: string[] = [];
  /** Scripts for the next created pods, in order; then `defaultScript`. */
  readonly podScripts: PodScript[] = [];
  defaultScript: PodScript = DEFAULT_SCRIPT;
  claimBinding: FakeClaim['binding'] = 'onSchedule';
  claimTerminationMs = 1000;
  expectedToken = SA_TOKEN;
  readonly denied = new Set<string>();
  /** Admission of every create, real or dry run (none: everything is admitted). */
  admission: AdmissionPolicy | undefined;
  /** Runs before each request is answered (an outside actor racing the provider). */
  beforeRequest: ((method: string, path: string) => void) | undefined;
  private readonly injections: Injection[] = [];
  private readonly holds: Hold[] = [];
  private readonly heldResponses = new WeakMap<http.ServerResponse, Promise<void>>();
  private readonly timers: { at: number; run: () => void }[] = [];
  private counter = 0;
  private resourceVersion = 100;
  private server!: http.Server;
  url = '';

  constructor(readonly clock: FakeClock) {}

  static async start(clock: FakeClock): Promise<FakeKube> {
    const kube = new FakeKube(clock);
    kube.server = http.createServer((req, res) => kube.handle(req, res));
    await new Promise<void>((resolve) => kube.server.listen(0, '127.0.0.1', resolve));
    kube.url = `http://127.0.0.1:${(kube.server.address() as AddressInfo).port}`;
    return kube;
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Answer matching requests with an error (or `body`) `times` times. */
  inject(injection: Omit<Injection, 'times'> & { times?: number }) {
    this.injections.push({ times: 1, ...injection });
  }

  /**
   * Holds the next matching request not held yet (holds match in the order
   * they were set up): `request` before it is processed, `response` after
   * it (the answer shows the state on arrival and is sent on release).
   */
  hold(match: { method: string; path: RegExp; stage: Hold['stage'] }) {
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.holds.push({ ...match, used: false, arrive, gate });
    return { arrived, release };
  }

  /** Runs `run` once the fake clock passed `afterMs` from now. */
  after(afterMs: number, run: () => void) {
    this.timers.push({ at: this.clock.now() + afterMs, run });
  }

  private uid(kind: string) {
    this.counter += 1;
    return `${kind}-uid-${this.counter}`;
  }

  private nextVersion() {
    this.resourceVersion += 1;
    return String(this.resourceVersion);
  }

  private iso(t = this.clock.now()) {
    return new Date(t).toISOString();
  }

  // ---- seeding and outside actors ---------------------------------------------

  addClaim(object: Json, options: { binding?: FakeClaim['binding'] } = {}): FakeObjectBody {
    const metadata = {
      namespace: NAMESPACE,
      uid: this.uid('claim'),
      resourceVersion: this.nextVersion(),
      creationTimestamp: this.iso(),
      ...object.metadata,
    };
    const claim: FakeClaim = {
      object: { apiVersion: 'v1', kind: 'PersistentVolumeClaim', ...object, metadata },
      createdAt: this.clock.now(),
      binding: options.binding ?? this.claimBinding,
      terminationMs: this.claimTerminationMs,
      stuck: false,
    };
    claim.object.status = { phase: claim.binding === 'immediate' ? 'Bound' : 'Pending' };
    if (claim.binding === 'immediate')
      claim.object.spec = { ...claim.object.spec, volumeName: `pvc-${metadata.uid}` };
    this.claims.set(metadata.name, claim);
    return claim.object as FakeObjectBody;
  }

  addPod(
    object: Json,
    script: PodScript = this.podScripts.shift() ?? this.defaultScript,
  ): FakeObjectBody {
    const metadata = {
      namespace: NAMESPACE,
      uid: this.uid('pod'),
      resourceVersion: this.nextVersion(),
      creationTimestamp: this.iso(),
      ...object.metadata,
    };
    const pod: FakePod = {
      object: {
        apiVersion: 'v1',
        kind: 'Pod',
        spec: {},
        ...object,
        metadata,
        status: { phase: 'Pending' },
      },
      createdAt: this.clock.now(),
      script,
      emitted: new Set(),
    };
    this.pods.set(metadata.name, pod);
    this.refresh();
    return pod.object as FakeObjectBody;
  }

  /** Someone else deletes the claim (it waits for its pods). */
  deleteClaimOutside(name: string) {
    const claim = this.claims.get(name);
    if (claim && claim.deletionAt === undefined) this.markDeleted(claim, claim.terminationMs);
  }

  /** The deployment's backstop: a delete with UID and resource-version preconditions. */
  backstopDelete(
    name: string,
    seen: { uid: string; resourceVersion: string },
  ): 'deleted' | 'conflict' {
    const claim = this.claims.get(name);
    if (
      !claim ||
      claim.object.metadata.uid !== seen.uid ||
      claim.object.metadata.resourceVersion !== seen.resourceVersion
    )
      return 'conflict';
    this.markDeleted(claim, claim.terminationMs);
    return 'deleted';
  }

  podToken(uid: string): string | undefined {
    for (const pod of this.pods.values())
      if (pod.object.metadata.uid === uid)
        return pod.object.spec.containers
          ?.find((c: Json) => c.name === 'sandbox')
          ?.env?.find((e: Json) => e.name === 'SANDBOX_TOKEN')?.value;
    return undefined;
  }

  stuckClaim(name: string) {
    const claim = this.claims.get(name);
    if (claim) claim.stuck = true;
  }

  // ---- simulation -------------------------------------------------------------

  private markDeleted(entry: FakeObject, delay: number) {
    entry.object.metadata.deletionTimestamp ??= this.iso();
    entry.object.metadata.resourceVersion = this.nextVersion();
    entry.deletionAt = Math.min(entry.deletionAt ?? Infinity, this.clock.now() + delay);
  }

  private claimOf(pod: FakePod): FakeClaim | undefined {
    const volume = (pod.object.spec.volumes ?? []).find((v: Json) => v.name === 'workspace');
    return this.claims.get(volume?.persistentVolumeClaim?.claimName ?? '');
  }

  refresh() {
    const now = this.clock.now();
    for (const timer of this.timers.splice(0).sort((a, b) => a.at - b.at))
      if (timer.at <= now) timer.run();
      else this.timers.push(timer);
    for (const pod of this.pods.values()) this.advancePod(pod, now);
    for (const [name, pod] of this.pods)
      if (pod.deletionAt !== undefined && pod.deletionAt <= now) this.pods.delete(name);
    for (const [name, claim] of this.claims) {
      if (claim.deletionAt === undefined || claim.deletionAt > now || claim.stuck) continue;
      const used = [...this.pods.values()].some((p) => this.claimOf(p) === claim);
      if (!used) this.claims.delete(name);
    }
  }

  private advancePod(pod: FakePod, now: number) {
    const s = pod.script;
    const t = now - pod.createdAt;
    const status = pod.object.status;
    for (const [index, event] of (s.events ?? []).entries())
      if (t >= event.at && !pod.emitted.has(index)) {
        pod.emitted.add(index);
        this.events.push({
          involvedObject: {
            kind: 'Pod',
            name: pod.object.metadata.name,
            uid: pod.object.metadata.uid,
          },
          reason: event.reason,
          message: event.message,
          type: event.type ?? 'Warning',
        });
      }
    if (status.phase === 'Failed' || status.phase === 'Succeeded') return;
    if (s.unknownAt !== undefined && t >= s.unknownAt) {
      status.phase = 'Unknown';
      return;
    }
    if (s.failBeforeStart && t >= s.failBeforeStart.at) {
      pod.object.status = {
        phase: 'Failed',
        reason: s.failBeforeStart.reason,
        containerStatuses: [],
      };
      return;
    }
    const claim = this.claimOf(pod);
    const scheduleAt = s.scheduleAt === undefined ? 1000 : s.scheduleAt;
    const scheduled =
      scheduleAt !== null && t >= scheduleAt && claim !== undefined && claim.binding !== 'never';
    if (scheduled) {
      pod.object.spec.nodeName ??= s.nodeName ?? 'node-a';
      if (claim.object.status.phase !== 'Bound') {
        claim.object.status = { phase: 'Bound' };
        claim.object.spec = {
          ...claim.object.spec,
          volumeName: `pvc-${claim.object.metadata.uid}`,
        };
      }
    }
    const bound = claim?.object.status.phase === 'Bound';
    const startAt = s.startAt === undefined ? 3000 : s.startAt;
    const started = scheduled && bound && startAt !== null && t >= startAt;
    if (started && s.failAt !== undefined && t >= s.failAt) {
      pod.object.status = {
        phase: 'Failed',
        ...(s.statusReason ? { reason: s.statusReason } : {}),
        containerStatuses: [
          {
            name: 'sandbox',
            ready: false,
            state: { terminated: { exitCode: 1, message: s.terminationMessage ?? '' } },
          },
        ],
      };
      return;
    }
    if (started) {
      const ready = t >= (s.readyAt ?? startAt + 2000);
      pod.object.status = {
        phase: 'Running',
        podIP: `10.0.0.${this.counter % 250}`,
        conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
        containerStatuses: [
          { name: 'sandbox', ready, state: { running: { startedAt: this.iso() } } },
        ],
      };
      return;
    }
    pod.object.status = {
      phase: 'Pending',
      conditions: [{ type: 'PodScheduled', status: scheduled ? 'True' : 'False' }],
      containerStatuses: scheduled
        ? [
            {
              name: 'sandbox',
              ready: false,
              state: { waiting: { reason: s.waitingReason ?? 'ContainerCreating' } },
            },
          ]
        : [],
    };
  }

  // ---- HTTP ---------------------------------------------------------------------

  private send(res: http.ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body);
    const write = () => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };
    const held = this.heldResponses.get(res);
    if (held) void held.then(write);
    else write();
  }

  private error(res: http.ServerResponse, status: number, reason: string, message: string) {
    this.send(res, status, { kind: 'Status', status: 'Failure', reason, message, code: status });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? (JSON.parse(text) as Json) : undefined;
      const url = new URL(req.url ?? '/', 'http://fake');
      const method = req.method ?? 'GET';
      this.requests.push({
        method,
        path: url.pathname,
        query: url.search,
        body,
        contentType: req.headers['content-type'],
      });
      const hold = this.holds.find(
        (h) => !h.used && h.method === method && h.path.test(url.pathname),
      );
      if (hold) {
        hold.used = true;
        hold.arrive();
        if (hold.stage === 'request') await hold.gate;
        else this.heldResponses.set(res, hold.gate);
      }
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      this.tokens.push(token);
      if (token !== this.expectedToken) return this.error(res, 401, 'Unauthorized', 'Unauthorized');
      this.refresh();
      this.beforeRequest?.(method, url.pathname);
      const injection = this.injections.find(
        (i) => i.times > 0 && i.method === method && i.path.test(url.pathname),
      );
      if (injection) {
        injection.times -= 1;
        if (injection.body) {
          const name = url.pathname.split('/').pop() ?? '';
          const target = (this.claims.get(name) ?? this.pods.get(name))?.object;
          return this.send(res, 200, injection.body(target));
        }
        return this.error(
          res,
          injection.status,
          injection.reason ?? String(injection.status),
          injection.message ?? `injected ${injection.status}`,
        );
      }
      if (url.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
        const attributes = body?.spec?.resourceAttributes ?? {};
        return this.send(res, 201, {
          ...body,
          status: { allowed: !this.denied.has(`${attributes.verb} ${attributes.resource}`) },
        });
      }
      const match =
        /^\/api\/v1\/namespaces\/([^/]+)\/(pods|persistentvolumeclaims|events)(?:\/([^/]+))?$/.exec(
          url.pathname,
        );
      if (!match || match[1] !== NAMESPACE) return this.error(res, 404, 'NotFound', 'no route');
      const [, , resource, name] = match;
      if (resource === 'events') {
        const uid = (url.searchParams.get('fieldSelector') ?? '').replace(
          'involvedObject.uid=',
          '',
        );
        return this.send(res, 200, {
          items: this.events.filter((e) => e.involvedObject.uid === uid),
        });
      }
      const store = (resource === 'pods' ? this.pods : this.claims) as Map<string, FakeObject>;
      const kind = resource === 'pods' ? 'pods' : 'persistentvolumeclaims';
      if (name === undefined && method === 'GET') {
        const selector = Object.fromEntries(
          (url.searchParams.get('labelSelector') ?? '')
            .split(',')
            .filter(Boolean)
            .map((pair) => pair.split('=') as [string, string]),
        );
        const items = [...store.values()]
          .map((e) => e.object)
          .filter((o) => Object.entries(selector).every(([k, v]) => o.metadata.labels?.[k] === v));
        return this.send(res, 200, { items: structuredClone(items) });
      }
      if (name === undefined && method === 'POST') {
        if (store.has(body?.metadata?.name))
          return this.error(
            res,
            409,
            'AlreadyExists',
            `${kind} "${body?.metadata?.name}" already exists`,
          );
        // As the API server: a webhook denial without its own code answers 400.
        const refusal = this.admission?.(kind, body ?? {});
        if (refusal)
          return this.error(
            res,
            400,
            'BadRequest',
            `admission webhook "${POLICY_WEBHOOK}" denied the request: ${refusal}`,
          );
        if (url.searchParams.get('dryRun') === 'All')
          return this.send(res, 201, {
            ...structuredClone(body),
            metadata: { ...body?.metadata, uid: this.uid('dry-run') },
          });
        const created = resource === 'pods' ? this.addPod(body ?? {}) : this.addClaim(body ?? {});
        return this.send(res, 201, structuredClone(created));
      }
      const entry = name === undefined ? undefined : store.get(name);
      if (!entry) return this.error(res, 404, 'NotFound', `${kind} "${name}" not found`);
      if (method === 'GET') return this.send(res, 200, structuredClone(entry.object));
      if (method === 'PATCH') {
        // As the API server: a patched `metadata.uid` must equal the object's
        // (immutable field, 422) and a `metadata.resourceVersion` must be current (409).
        const meta = body?.metadata ?? {};
        if (meta.uid !== undefined && meta.uid !== entry.object.metadata.uid)
          return this.error(res, 422, 'Invalid', 'metadata.uid: Invalid value: field is immutable');
        if (
          meta.resourceVersion !== undefined &&
          meta.resourceVersion !== entry.object.metadata.resourceVersion
        )
          return this.error(res, 409, 'Conflict', 'the object has been modified');
        merge(entry.object, body ?? {});
        entry.object.metadata.resourceVersion = this.nextVersion();
        return this.send(res, 200, structuredClone(entry.object));
      }
      if (method === 'DELETE') {
        const preconditions = body?.preconditions ?? {};
        if (
          (preconditions.uid && preconditions.uid !== entry.object.metadata.uid) ||
          (preconditions.resourceVersion &&
            preconditions.resourceVersion !== entry.object.metadata.resourceVersion)
        )
          return this.error(res, 409, 'Conflict', 'Precondition failed');
        if (resource === 'pods') {
          const script = (entry as FakePod).script;
          const forced = body?.gracePeriodSeconds === 0;
          const delay =
            script.stuck === 'always' || (script.stuck === 'graceful' && !forced)
              ? Infinity
              : forced
                ? 0
                : (script.terminationMs ?? 2000);
          this.markDeleted(entry, delay);
        } else this.markDeleted(entry, (entry as FakeClaim).terminationMs);
        this.refresh();
        return this.send(res, 200, structuredClone(entry.object));
      }
      return this.error(res, 405, 'MethodNotAllowed', method);
    });
  }
}

function merge(target: Json, patch: Json) {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete target[key];
    else if (typeof value === 'object' && !Array.isArray(value)) {
      if (typeof target[key] !== 'object' || target[key] === null) target[key] = {};
      merge(target[key], value);
    } else target[key] = value;
  }
}
