/**
 * The provider's view of a sandbox daemon: `GET /v1/health` (the protocol
 * check) and `GET /v1/workspace` (the resume wait). Both carry the bearer
 * token. Direct `node:http(s)`, never the egress proxy: the daemon is a pod
 * IP or, for the static provider, a service name.
 */
import http from 'node:http';
import https from 'node:https';
import type { HealthResponse, WorkspaceReport } from '../../../../sandbox/src/protocol.js';

export type { HealthResponse, WorkspaceReport };

const REQUEST_TIMEOUT_MS = 10_000;

/** A daemon answer other than 200; `status` 0 means no answer at all. */
export class DaemonError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonError';
  }
}

export class DaemonClient {
  constructor(
    /** Base URL, e.g. `http://10.0.0.5:8080/`. */
    readonly endpoint: string,
    private readonly token: string,
  ) {}

  private async get<T>(pathname: string): Promise<T> {
    const base = this.endpoint.endsWith('/') ? this.endpoint : `${this.endpoint}/`;
    const url = new URL(pathname, base);
    const transport = url.protocol === 'https:' ? https : http;
    const { status, text } = await new Promise<{ status: number; text: string }>(
      (resolve, reject) => {
        const request = transport.request(
          url,
          {
            method: 'GET',
            headers: { accept: 'application/json', authorization: `Bearer ${this.token}` },
            agent: false,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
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
        request.end();
      },
    ).catch((error: unknown) => {
      throw new DaemonError(0, `sandbox daemon unreachable: ${(error as Error).message}`);
    });
    if (status !== 200) throw new DaemonError(status, `sandbox daemon answered ${status}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new DaemonError(status, 'sandbox daemon answered invalid JSON');
    }
  }

  health() {
    return this.get<HealthResponse>('v1/health');
  }

  workspace() {
    return this.get<WorkspaceReport>('v1/workspace');
  }
}

/**
 * The first step may run once the daemon finished its start work: digests
 * computed and no Docker reset in flight (`deleteFailed` is terminal).
 */
export function workspaceSettled(report: WorkspaceReport): boolean {
  return (
    report.digestsPending === false &&
    (report.dockerReset === null || report.dockerReset.phase === 'deleteFailed')
  );
}
