/**
 * The registry proxy's TLS server. Sandboxes reach it through the egress
 * proxy's passthrough under the registry's own name and pull without any
 * credential: the proxy answers `/v2/` itself and fetches manifests and
 * blobs of allowed repositories with its own pull token.
 *
 * - TLS: only the configured name (SNI) and authority (`Host`) are served;
 *   another name fails the handshake, another authority gets 421.
 * - Requests: see routes.ts. Client headers are not forwarded, except
 *   `Accept` and a byte `Range`; `Authorization` and `Cookie` are dropped.
 * - Responses: status, a fixed set of headers (type, length, range, digest,
 *   ETag, Last-Modified) and the body. Never `WWW-Authenticate`,
 *   `Set-Cookie`, `Location`, a token or an upstream error body: errors get
 *   the proxy's own registry-style JSON. A manifest `HEAD` answers with the
 *   upstream's digest, length and type and no body. An upstream success with
 *   a content coding other than `identity` is refused (502) before any
 *   header goes out; every upstream hop asks for `identity`.
 * - Bounds: manifests up to 4 MiB, blobs up to 16 GiB, a body idle for 60 s
 *   is cut, at most 256 upstream requests at once (then 503), counting the
 *   handlers under way and every upstream request not yet closed, also one
 *   given up while it waited for a pooled socket. An upstream
 *   response the proxy replaces with its own is not drained: unless it has
 *   already arrived, it is destroyed.
 * - Logs: one JSON line per request with method, repository, reference,
 *   status, the upstream status, the redirect host, bytes and duration;
 *   never a header value, a query string, a token or an upstream body.
 */

import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { Transform, pipeline } from 'node:stream';
import { normalizeHost } from '../policy.js';
import type { RegistryProxyConfig } from './config.js';
import { route, type Route } from './routes.js';
import {
  discard,
  identityCoded,
  Upstream,
  UpstreamError,
  type UpstreamOptions,
} from './upstream.js';

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_BLOB_BYTES = 16 * 1024 ** 3;
const DEFAULT_MAX_IN_FLIGHT = 256;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
const DEFAULT_BODY_IDLE_MS = 60_000;
const DIGEST = /^(?:sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128})$/;
const RANGE = /^bytes=\d{0,20}-\d{0,20}$/;
const HEADER_VALUE = /^[\x20-\x7e]{1,1024}$/;
const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'docker-content-digest',
  'etag',
  'last-modified',
] as const;
const OVER_BOUND = 'body over its bound';
const API_VERSION = { 'docker-distribution-api-version': 'registry/2.0' };

export interface RegistryProxyOptions {
  config: Pick<
    RegistryProxyConfig,
    'host' | 'prefixes' | 'realm' | 'service' | 'redirectHosts' | 'credentialsFile' | 'leaf'
  >;
  log: (line: Record<string, unknown>) => void;
  maxInFlight?: number;
  upstreamTimeoutMs?: number;
  bodyIdleMs?: number;
  /** Tests: trust roots, name resolution and port of the upstream connections. */
  upstream?: Pick<UpstreamOptions, 'ca' | 'lookup' | 'port' | 'now' | 'maxSockets'>;
}

export interface RegistryProxy {
  server: https.Server;
  /** Upstream requests in flight, as admission counts them. */
  inFlight(): number;
  close(): Promise<void>;
}

type Fields = Record<string, unknown>;

function errorBody(code: string, message: string): string {
  return `${JSON.stringify({ errors: [{ code, message }] })}\n`;
}

function forwardedHeaders(response: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = response.headers[name];
    if (typeof value !== 'string' || !HEADER_VALUE.test(value)) continue;
    if (name === 'content-length' && !/^\d{1,20}$/.test(value)) continue;
    if (name === 'docker-content-digest' && !DIGEST.test(value)) continue;
    headers[name] = value;
  }
  return headers;
}

/** Counts the bytes passing, refuses more than `limit` and reports each chunk. */
class Limit extends Transform {
  bytes = 0;
  constructor(
    private readonly limit: number,
    private readonly onChunk: () => void,
  ) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    this.onChunk();
    this.bytes += chunk.length;
    if (this.bytes > this.limit) return done(new Error(OVER_BOUND));
    this.push(chunk);
    done();
  }
}

export function createRegistryProxy(options: RegistryProxyOptions): RegistryProxy {
  const { config, log } = options;
  const host = config.host;
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const bodyIdleMs = options.bodyIdleMs ?? DEFAULT_BODY_IDLE_MS;
  const upstream = new Upstream({
    host,
    realm: config.realm,
    service: config.service,
    redirectHosts: config.redirectHosts,
    credentialsFile: config.credentialsFile,
    timeoutMs: options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
    ...options.upstream,
  });
  let inFlight = 0;
  // Handlers under way, or upstream requests still open after theirs gave up.
  const busy = (): number => Math.max(inFlight, upstream.openRequests());

  const answer = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    extra: Record<string, string> = {},
  ): void => {
    const body = req.method === 'HEAD' ? '' : errorBody(code, message);
    res.writeHead(status, {
      ...API_VERSION,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
      ...extra,
    });
    res.end(body);
  };

  const forward = async (
    req: IncomingMessage,
    res: ServerResponse,
    target: Extract<Route, { repository: string }>,
    fields: Fields,
  ): Promise<void> => {
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers: Record<string, string> = {};
    const accept = req.headers.accept;
    if (typeof accept === 'string' && HEADER_VALUE.test(accept)) headers.accept = accept;
    const range = req.headers.range;
    if (typeof range === 'string' && RANGE.test(range)) headers.range = range;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    const pathname = `/v2/${target.repository}/${target.kind}s/${target.reference}`;
    let result;
    try {
      result = await upstream.fetch(
        method,
        target.kind,
        target.repository,
        pathname,
        headers,
        controller.signal,
      );
    } catch (error) {
      const failure = error instanceof UpstreamError ? error : new UpstreamError('connect');
      fields.reason = failure.reason;
      if (failure.status !== undefined) fields.upstreamStatus = failure.status;
      if (res.destroyed) return;
      answer(
        req,
        res,
        502,
        'UNAVAILABLE',
        `the registry proxy could not reach the registry (${failure.reason})`,
      );
      return;
    }
    const { response, redirectedTo, tokenFetched } = result;
    const status = response.statusCode ?? 502;
    fields.upstreamStatus = status;
    if (redirectedTo !== null) fields.redirectedTo = redirectedTo;
    if (tokenFetched) fields.tokenFetched = true;
    if (status !== 200 && status !== 206) {
      discard(response);
      if (status === 404)
        answer(
          req,
          res,
          404,
          target.kind === 'manifest' ? 'MANIFEST_UNKNOWN' : 'BLOB_UNKNOWN',
          `${target.kind} unknown`,
        );
      else if (status === 401 || status === 403)
        answer(req, res, 403, 'DENIED', 'the registry refused the registry proxy');
      else if (status === 416) answer(req, res, 416, 'RANGE_INVALID', 'range not satisfiable');
      else if (status === 429) {
        const retry = response.headers['retry-after'];
        answer(req, res, 429, 'TOOMANYREQUESTS', 'the registry asks to slow down', {
          ...(typeof retry === 'string' && /^\d{1,6}$/.test(retry) ? { 'retry-after': retry } : {}),
        });
      } else {
        fields.reason = 'upstream-status';
        answer(req, res, 502, 'UNAVAILABLE', 'the registry answered with an error');
      }
      return;
    }
    if (!identityCoded(response)) {
      // The proxy forwards no Content-Encoding: a coded body would reach the
      // client as if it were the manifest or blob itself.
      response.destroy();
      fields.reason = 'content-coding';
      answer(req, res, 502, 'UNAVAILABLE', 'the registry answered with a content coding');
      return;
    }
    const limit = target.kind === 'manifest' ? MAX_MANIFEST_BYTES : MAX_BLOB_BYTES;
    const out = forwardedHeaders(response);
    if (out['content-length'] !== undefined && Number(out['content-length']) > limit) {
      response.destroy();
      fields.reason = 'too-large';
      answer(
        req,
        res,
        502,
        'UNAVAILABLE',
        `the ${target.kind} is larger than the registry proxy serves`,
      );
      return;
    }
    res.writeHead(status, { ...API_VERSION, ...out });
    if (method === 'HEAD') {
      discard(response);
      res.end();
      return;
    }
    const cut = () => response.destroy(new Error('idle'));
    const idle = setTimeout(cut, bodyIdleMs);
    const counter = new Limit(limit, () => idle.refresh());
    await new Promise<void>((done) => {
      pipeline(response, counter, res, (error) => {
        clearTimeout(idle);
        fields.bytes = counter.bytes;
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          fields.reason =
            error.message === 'idle'
              ? 'idle'
              : error.message === OVER_BOUND
                ? 'too-large'
                : code === 'ERR_STREAM_PREMATURE_CLOSE'
                  ? 'client-closed'
                  : 'body';
          res.destroy();
        }
        done();
      });
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, fields: Fields) => {
    const socket = req.socket as TLSSocket;
    const servername =
      typeof socket.servername === 'string' ? normalizeHost(socket.servername) : '';
    const authority = (req.headers.host ?? '').toLowerCase();
    if (servername !== host || (authority !== host && authority !== `${host}:443`)) {
      fields.reason = servername !== host ? 'tls-name' : 'authority';
      answer(req, res, 421, 'DENIED', `the registry proxy serves ${host} only`);
      return;
    }
    const target = route(req.method, req.url, config.prefixes);
    if ('status' in target) {
      fields.reason = target.reason;
      if (target.repository !== undefined) fields.repository = target.repository;
      answer(
        req,
        res,
        target.status,
        target.code,
        target.message,
        target.status === 405 ? { allow: 'GET, HEAD' } : {},
      );
      return;
    }
    if (target.kind === 'ping') {
      fields.kind = 'ping';
      const body = req.method === 'HEAD' ? '' : '{}\n';
      res.writeHead(200, {
        ...API_VERSION,
        'content-type': 'application/json; charset=utf-8',
        'content-length': '3',
      });
      res.end(body);
      return;
    }
    fields.kind = target.kind;
    fields.repository = target.repository;
    fields.reference = target.reference;
    if (busy() >= maxInFlight) {
      fields.reason = 'limit';
      answer(req, res, 503, 'TOOMANYREQUESTS', 'the registry proxy is busy', {
        'retry-after': '1',
      });
      return;
    }
    inFlight += 1;
    try {
      await forward(req, res, target, fields);
    } finally {
      inFlight -= 1;
    }
  };

  const server = https.createServer(
    {
      cert: config.leaf.cert,
      key: config.leaf.key,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
      SNICallback: (name, done) =>
        normalizeHost(name) === host ? done(null) : done(new Error('unknown server name')),
    },
    (req, res) => {
      const started = Date.now();
      const fields: Fields = { method: req.method };
      if (req.headers.authorization !== undefined || req.headers.cookie !== undefined)
        fields.strippedCredentials = true;
      // One line once the response has closed and the handler is done.
      let pending = 2;
      const settle = (): void => {
        pending -= 1;
        if (pending === 0)
          log({ event: 'request', ...fields, status: res.statusCode, ms: Date.now() - started });
      };
      res.on('close', settle);
      handle(req, res, fields)
        .catch(() => {
          fields.reason = 'internal';
          if (!res.headersSent) answer(req, res, 500, 'UNKNOWN', 'registry proxy failure');
          else res.destroy();
        })
        .finally(settle);
    },
  );
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 30_000;
  server.timeout = 120_000;
  server.maxHeadersCount = 100;
  server.on('secureConnection', (socket: TLSSocket) => {
    if (typeof socket.servername !== 'string' || normalizeHost(socket.servername) !== host) {
      log({ event: 'tls-refused', reason: 'no-server-name' });
      socket.destroy();
    }
  });
  server.on('tlsClientError', (error: NodeJS.ErrnoException) => {
    log({ event: 'tls-refused', reason: error.code ?? 'handshake' });
  });

  return {
    server,
    inFlight: busy,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
        upstream.close();
      }),
  };
}
