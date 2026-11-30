/**
 * A fake sandbox daemon with the two endpoints the providers use
 * (`GET /v1/health`, `GET /v1/workspace`). One server serves every pod under
 * `/pods/<key>/`; the expected token comes from `tokenFor(key)` (the pod's own
 * `SANDBOX_TOKEN` in the simulated API), and the answers per key are set by
 * the test.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  HealthResponse,
  WorkspaceReport,
} from '../../../src/infrastructure/sandbox/daemon-client.js';

export interface DaemonBehavior {
  protocol?: number;
  revision?: string;
  /** Answer `/v1/health` with this status instead. */
  healthStatus?: number;
  /** `digestsPending: true` for this many workspace polls. */
  pendingPolls?: number;
  report?: Partial<WorkspaceReport>;
}

export const SETTLED: WorkspaceReport = {
  freeBytes: 10 * 1024 ** 3,
  networkStateReset: true,
  dockerStateReset: false,
  dockerReset: null,
  volumesReset: false,
  dockerStoreSuspect: false,
  digestsPending: false,
  checkouts: {},
};

export class FakeDaemon {
  readonly behaviors = new Map<string, DaemonBehavior>();
  /** Applies to every key without its own behaviour. */
  defaults: DaemonBehavior = {};
  readonly polls = new Map<string, number>();
  readonly requests: { key: string; path: string; authorized: boolean }[] = [];
  private server!: http.Server;
  private base = '';

  constructor(private readonly tokenFor: (key: string) => string | undefined) {}

  static async start(tokenFor: (key: string) => string | undefined): Promise<FakeDaemon> {
    const daemon = new FakeDaemon(tokenFor);
    daemon.server = http.createServer((req, res) => daemon.handle(req, res));
    await new Promise<void>((resolve) => daemon.server.listen(0, '127.0.0.1', resolve));
    daemon.base = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
    return daemon;
  }

  url(key: string) {
    return `${this.base}/pods/${key}/`;
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const match = /^\/pods\/([^/]+)\/v1\/(health|workspace)$/.exec(req.url ?? '');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!match) return send(404, { error: { code: 'not_found', message: 'no route' } });
    const [, key, endpoint] = match as unknown as [string, string, string];
    const expected = this.tokenFor(key);
    const authorized = expected !== undefined && req.headers.authorization === `Bearer ${expected}`;
    this.requests.push({ key, path: endpoint, authorized });
    if (!authorized) return send(401, { error: { code: 'unauthorized', message: 'token' } });
    const behavior = { ...this.defaults, ...this.behaviors.get(key) };
    if (endpoint === 'health') {
      if (behavior.healthStatus)
        return send(behavior.healthStatus, { error: { code: 'x', message: 'x' } });
      const health: HealthResponse = {
        protocol: behavior.protocol ?? 1,
        version: '0.1.0',
        revision: behavior.revision ?? 'rev-a',
      };
      return send(200, health);
    }
    const polls = (this.polls.get(key) ?? 0) + 1;
    this.polls.set(key, polls);
    const pending = polls <= (behavior.pendingPolls ?? 0);
    return send(200, {
      ...SETTLED,
      ...behavior.report,
      ...(pending ? { digestsPending: true } : {}),
    });
  }
}
