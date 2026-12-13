/**
 * The few Kubernetes API calls the sandbox provider makes, over plain
 * `node:https` (no client library): pods and claims in one namespace (creates
 * also as dry runs), events per pod UID, and `SelfSubjectAccessReview`. In a cluster it authenticates
 * with the pod's service account; the token file is read on every request,
 * because the kubelet rotates it. It never goes through the egress proxy (the
 * global `fetch` dispatcher would send an IP literal there).
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const REQUEST_TIMEOUT_MS = 30_000;

export interface KubeConnection {
  /** `https://host:port` of the API server (`http:` only in tests). */
  baseUrl: string;
  /** Bearer token, read per request. */
  token(): string;
  /** CA bundle that signs the API server's certificate. */
  ca?: Buffer;
}

/** The pod's own service account and `KUBERNETES_SERVICE_HOST`/`_PORT`. */
export function inClusterConnection(
  env: NodeJS.ProcessEnv,
  serviceAccountDir: string,
): KubeConnection {
  const host = env.KUBERNETES_SERVICE_HOST?.trim();
  const port = env.KUBERNETES_SERVICE_PORT?.trim();
  if (!host || !port) throw new Error('KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT unset');
  let ca: Buffer;
  try {
    ca = fs.readFileSync(path.join(serviceAccountDir, 'ca.crt'));
  } catch {
    throw new Error('service account CA unreadable');
  }
  return {
    baseUrl: `https://${host.includes(':') ? `[${host}]` : host}:${port}`,
    ca,
    token: () => {
      try {
        return fs.readFileSync(path.join(serviceAccountDir, 'token'), 'utf8').trim();
      } catch {
        throw new Error('service account token unreadable');
      }
    },
  };
}

export interface ObjectMeta {
  name: string;
  namespace?: string;
  uid: string;
  resourceVersion?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  deletionTimestamp?: string;
  creationTimestamp?: string;
}

export interface ContainerState {
  waiting?: { reason?: string; message?: string };
  running?: { startedAt?: string };
  terminated?: { exitCode?: number; reason?: string; message?: string };
}

export interface ContainerStatus {
  name: string;
  ready?: boolean;
  state?: ContainerState;
  lastState?: ContainerState;
}

export interface Pod {
  metadata: ObjectMeta;
  spec?: { nodeName?: string };
  status?: {
    phase?: string;
    reason?: string;
    message?: string;
    podIP?: string;
    conditions?: { type: string; status: string }[];
    containerStatuses?: ContainerStatus[];
  };
}

export interface Claim {
  metadata: ObjectMeta;
  spec?: { volumeName?: string };
  status?: { phase?: string };
}

export interface KubeEvent {
  reason?: string;
  message?: string;
  type?: string;
}

/** A non-2xx answer; `reason` is the Status reason (`NotFound`, `Conflict`, …). */
export class KubeApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'KubeApiError';
  }
}

/** The outcome of a delete with a UID precondition. */
export type DeleteOutcome = 'deleting' | 'gone';

/**
 * `dryRun`: the API server runs authentication, authorization, validation and
 * every admission step (`dryRun=All`) and answers as for a real create, but
 * persists nothing.
 */
export interface CreateOptions {
  dryRun?: boolean;
}

export interface AccessCheck {
  verb: string;
  resource: string;
}

export class KubeClient {
  private readonly agent: http.Agent;

  constructor(
    private readonly connection: KubeConnection,
    readonly namespace: string,
  ) {
    this.agent = connection.baseUrl.startsWith('https:')
      ? new https.Agent({ keepAlive: true, ca: connection.ca })
      : new http.Agent({ keepAlive: true });
  }

  private async request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    contentType = 'application/json',
  ): Promise<T> {
    const url = new URL(pathname, this.connection.baseUrl);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${this.connection.token()}`,
    };
    if (payload) {
      headers['content-type'] = contentType;
      headers['content-length'] = String(payload.length);
    }
    const transport = url.protocol === 'https:' ? https : http;
    const { status, text } = await new Promise<{ status: number; text: string }>(
      (resolve, reject) => {
        const request = transport.request(
          url,
          { method, headers, agent: this.agent, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                text: Buffer.concat(chunks).toString('utf8'),
              }),
            );
            response.on('error', reject);
          },
        );
        request.on('error', reject);
        request.end(payload);
      },
    );
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (status < 200 || status > 299) {
      const statusBody = (parsed ?? {}) as { reason?: unknown; message?: unknown };
      throw new KubeApiError(
        status,
        typeof statusBody.reason === 'string' ? statusBody.reason : String(status),
        typeof statusBody.message === 'string'
          ? statusBody.message.slice(0, 500)
          : `Kubernetes API ${method} answered ${status}`,
      );
    }
    return parsed as T;
  }

  private path(resource: 'pods' | 'persistentvolumeclaims' | 'events', name?: string) {
    const base = `/api/v1/namespaces/${encodeURIComponent(this.namespace)}/${resource}`;
    return name === undefined ? base : `${base}/${encodeURIComponent(name)}`;
  }

  private createPath(resource: 'pods' | 'persistentvolumeclaims', options: CreateOptions) {
    return `${this.path(resource)}${options.dryRun ? '?dryRun=All' : ''}`;
  }

  private async get<T>(resource: 'pods' | 'persistentvolumeclaims', name: string) {
    try {
      return await this.request<T>('GET', this.path(resource, name));
    } catch (error) {
      if (error instanceof KubeApiError && error.status === 404) return null;
      throw error;
    }
  }

  private async list<T>(
    resource: 'pods' | 'persistentvolumeclaims',
    labels: Record<string, string>,
  ) {
    const selector = Object.entries(labels)
      .map(([key, value]) => `${key}=${value}`)
      .join(',');
    const result = await this.request<{ items?: T[] }>(
      'GET',
      `${this.path(resource)}?labelSelector=${encodeURIComponent(selector)}`,
    );
    return result.items ?? [];
  }

  /**
   * Deletes only the object with `uid`: a replacement under the same name
   * fails the precondition (409) and counts as `gone` for the caller.
   */
  private async delete(
    resource: 'pods' | 'persistentvolumeclaims',
    name: string,
    uid: string,
    gracePeriodSeconds?: number,
  ): Promise<DeleteOutcome> {
    try {
      await this.request('DELETE', this.path(resource, name), {
        apiVersion: 'v1',
        kind: 'DeleteOptions',
        preconditions: { uid },
        propagationPolicy: 'Background',
        ...(gracePeriodSeconds === undefined ? {} : { gracePeriodSeconds }),
      });
      return 'deleting';
    } catch (error) {
      if (error instanceof KubeApiError && (error.status === 404 || error.status === 409))
        return 'gone';
      throw error;
    }
  }

  getPod(name: string) {
    return this.get<Pod>('pods', name);
  }

  createPod(body: object, options: CreateOptions = {}) {
    return this.request<Pod>('POST', this.createPath('pods', options), body);
  }

  deletePod(name: string, uid: string, gracePeriodSeconds?: number) {
    return this.delete('pods', name, uid, gracePeriodSeconds);
  }

  listPods(labels: Record<string, string>) {
    return this.list<Pod>('pods', labels);
  }

  getClaim(name: string) {
    return this.get<Claim>('persistentvolumeclaims', name);
  }

  createClaim(body: object, options: CreateOptions = {}) {
    return this.request<Claim>('POST', this.createPath('persistentvolumeclaims', options), body);
  }

  deleteClaim(name: string, uid: string) {
    return this.delete('persistentvolumeclaims', name, uid);
  }

  /** JSON merge patch (RFC 7386), e.g. an annotation. */
  patchClaim(name: string, patch: object) {
    return this.request<Claim>(
      'PATCH',
      this.path('persistentvolumeclaims', name),
      patch,
      'application/merge-patch+json',
    );
  }

  listClaims(labels: Record<string, string>) {
    return this.list<Claim>('persistentvolumeclaims', labels);
  }

  /** Events of exactly one object UID (a recreated pod reuses the name). */
  async listEvents(uid: string): Promise<KubeEvent[]> {
    const result = await this.request<{ items?: KubeEvent[] }>(
      'GET',
      `${this.path('events')}?fieldSelector=${encodeURIComponent(`involvedObject.uid=${uid}`)}`,
    );
    return result.items ?? [];
  }

  /** `SelfSubjectAccessReview` for each check; returns the denied ones. */
  async deniedAccess(checks: AccessCheck[]): Promise<AccessCheck[]> {
    const denied: AccessCheck[] = [];
    for (const check of checks) {
      const review = await this.request<{ status?: { allowed?: boolean } }>(
        'POST',
        '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews',
        {
          apiVersion: 'authorization.k8s.io/v1',
          kind: 'SelfSubjectAccessReview',
          spec: {
            resourceAttributes: {
              namespace: this.namespace,
              group: '',
              verb: check.verb,
              resource: check.resource,
            },
          },
        },
      );
      if (review.status?.allowed !== true) denied.push(check);
    }
    return denied;
  }

  close() {
    this.agent.destroy();
  }
}

/** What the provider needs (`patch` for the last-used annotation). */
export const SANDBOX_ACCESS: AccessCheck[] = [
  ...['create', 'get', 'list', 'delete'].map((verb) => ({ verb, resource: 'pods' })),
  ...['create', 'get', 'list', 'delete', 'patch'].map((verb) => ({
    verb,
    resource: 'persistentvolumeclaims',
  })),
  { verb: 'list', resource: 'events' },
];
