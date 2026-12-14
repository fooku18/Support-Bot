/**
 * The registry proxy's upstream side. It holds the only credential: the pull
 * login it exchanges for a Bearer token at the configured realm, always with
 * `repository:<name>:pull` scope, and it follows blob redirects itself.
 *
 * - Token exchange: before the first request of a repository and after a 401
 *   whose challenge names exactly the configured realm and service (quoted
 *   pairs decoded). A challenge that names anything else is refused, so the
 *   login never goes to another host. Tokens are cached per repository until
 *   shortly before they expire; a 401 evicts only the token it rejected, and
 *   a newer cached one is retried without another exchange.
 * - Redirects: blob redirects are followed only to `https://` URLs on the
 *   allowed redirect hosts (default port, no user info), at most three, and
 *   never with the token. A manifest redirect is refused before its target
 *   is contacted.
 * - Deadline: response headers must arrive within `timeoutMs` of submitting
 *   a request, the wait for a pooled socket included. The body's time is the
 *   reader's to bound. A request given up while it waits for a socket stays
 *   in the Agent's queue until a socket frees; `openRequests()` counts it
 *   until it has closed, so the server's admission bounds the queue too.
 * - A response the proxy does not read (an error, a challenge, a redirect)
 *   is destroyed unless it has already arrived in full, so a stalled body
 *   never holds a pooled socket.
 * - Every hop asks for `Accept-Encoding: identity`.
 * - Every upstream connection verifies TLS against the system roots (plus
 *   NODE_EXTRA_CA_CERTS) and dials directly: no proxy from the environment.
 *
 * Errors carry fixed reasons, never a URL, a header or an upstream body.
 */

import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { normalizeHost } from '../policy.js';
import { readCredentials } from './config.js';

const MAX_REDIRECTS = 3;
const MAX_TOKEN_BODY = 64 * 1024;
const MAX_TOKEN_LENGTH = 16 * 1024;
/** A token is used until this long before it expires. */
const TOKEN_MARGIN_S = 15;
const DEFAULT_TOKEN_LIFETIME_S = 60;
const MAX_TOKEN_LIFETIME_S = 3600;
const MAX_CACHED_TOKENS = 1024;
const USER_AGENT = 'support-agent-registry-proxy';

export type UpstreamFailure =
  | 'connect'
  | 'timeout'
  | 'token'
  | 'credentials'
  | 'challenge'
  | 'redirect'
  | 'redirect-limit'
  | 'manifest-redirect';

/** What a registry request asks for: only blobs may be redirected. */
export type UpstreamKind = 'manifest' | 'blob';

/** An upstream failure with a fixed reason; `status` is the upstream's when one answered. */
export class UpstreamError extends Error {
  constructor(
    readonly reason: UpstreamFailure,
    readonly status?: number,
  ) {
    super(`upstream ${reason}${status === undefined ? '' : ` ${status}`}`);
  }
}

export interface UpstreamOptions {
  host: string;
  realm: URL;
  service: string;
  redirectHosts: ReadonlySet<string>;
  credentialsFile: string;
  /** From submitting a request to its response headers, socket wait included. */
  timeoutMs: number;
  /** Pooled sockets per upstream origin (default 64). */
  maxSockets?: number;
  /** Tests: trust roots instead of the system's. */
  ca?: string | Buffer;
  /** Tests: name resolution. */
  lookup?: LookupFunction;
  /** Tests: the port of every upstream connection instead of the URL's. */
  port?: number;
  now?: () => number;
}

export interface UpstreamResponse {
  response: IncomingMessage;
  /** The host that answered, when it was a redirect target. */
  redirectedTo: string | null;
  /** Whether a token was fetched for this request (not taken from the cache). */
  tokenFetched: boolean;
}

/**
 * The parameters of a `Bearer` challenge, or null when it is not one. Values
 * are quoted strings; their quoted pairs (`\"`, `\\`) are decoded.
 */
export function parseBearerChallenge(header: string | undefined): Map<string, string> | null {
  const match = /^\s*Bearer\s+(.+)$/i.exec(header ?? '');
  if (match === null) return null;
  const params = new Map<string, string>();
  const pattern = /\s*([A-Za-z_]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:,|$)/y;
  const text = match[1] ?? '';
  let position = 0;
  while (position < text.length) {
    pattern.lastIndex = position;
    const param = pattern.exec(text);
    if (param === null) return null;
    const key = (param[1] ?? '').toLowerCase();
    if (params.has(key)) return null;
    params.set(key, (param[2] ?? '').replace(/\\(.)/g, '$1'));
    position = pattern.lastIndex;
  }
  return params;
}

function sameRealm(given: string | undefined, realm: URL): boolean {
  if (given === undefined) return false;
  try {
    return new URL(given).href === realm.href;
  } catch {
    return false;
  }
}

export class Upstream {
  private readonly agent: https.Agent;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  private readonly now: () => number;
  private open = 0;

  constructor(private readonly options: UpstreamOptions) {
    this.agent = new https.Agent({
      keepAlive: true,
      maxSockets: options.maxSockets ?? 64,
      ...(options.ca === undefined ? {} : { ca: options.ca }),
    });
    this.now = options.now ?? Date.now;
  }

  close(): void {
    this.agent.destroy();
  }

  /** Upstream requests submitted and not yet closed, those given up in the Agent's queue included. */
  openRequests(): number {
    return this.open;
  }

  /**
   * One registry request for an allowed repository. Resolves with the final
   * response (after a token refresh and redirects); the caller consumes it.
   */
  async fetch(
    method: 'GET' | 'HEAD',
    kind: UpstreamKind,
    repository: string,
    pathname: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<UpstreamResponse> {
    const url = new URL(pathname, `https://${this.options.host}/`);
    const cached = this.cachedToken(repository);
    let tokenFetched = cached === null;
    let token = cached ?? (await this.token(repository));
    let response = await this.request(
      method,
      url,
      { ...headers, authorization: `Bearer ${token}` },
      signal,
    );
    if (response.statusCode === 401) {
      const challenge = parseBearerChallenge(response.headers['www-authenticate']);
      discard(response);
      if (
        challenge === null ||
        !sameRealm(challenge.get('realm'), this.options.realm) ||
        challenge.get('service') !== this.options.service
      )
        throw new UpstreamError('challenge', 401);
      // A concurrent request may already have replaced the rejected token.
      const current = this.cachedToken(repository);
      if (current !== null && current !== token) token = current;
      else {
        this.tokens.delete(repository);
        token = await this.token(repository);
        tokenFetched = true;
      }
      response = await this.request(
        method,
        url,
        { ...headers, authorization: `Bearer ${token}` },
        signal,
      );
    }
    let redirectedTo: string | null = null;
    let current = url;
    for (let hops = 0; isRedirect(response.statusCode); hops += 1) {
      const location = response.headers.location;
      discard(response);
      // A manifest is served by the registry itself, with the token: never elsewhere.
      if (kind !== 'blob') throw new UpstreamError('manifest-redirect', response.statusCode);
      if (hops >= MAX_REDIRECTS) throw new UpstreamError('redirect-limit', response.statusCode);
      const next = this.redirectTarget(location, current);
      if (next === null) throw new UpstreamError('redirect', response.statusCode);
      current = next;
      redirectedTo = next.hostname;
      // Only the content negotiation and range go along: no token, no cookie.
      response = await this.request(method, next, headers, signal);
    }
    return { response, redirectedTo, tokenFetched };
  }

  /** A followed redirect's URL, or null when it may not be followed. */
  private redirectTarget(location: string | undefined, base: URL): URL | null {
    if (location === undefined || location.length === 0) return null;
    let next: URL;
    try {
      next = new URL(location, base);
    } catch {
      return null;
    }
    if (
      next.protocol !== 'https:' ||
      next.port !== '' ||
      next.username !== '' ||
      next.password !== ''
    )
      return null;
    return this.options.redirectHosts.has(normalizeHost(next.hostname)) ? next : null;
  }

  private cachedToken(repository: string): string | null {
    const cached = this.tokens.get(repository);
    if (cached === undefined) return null;
    if (cached.expiresAt > this.now()) return cached.token;
    this.tokens.delete(repository);
    return null;
  }

  /** A fresh pull token for the repository; concurrent requests share one exchange. */
  private token(repository: string): Promise<string> {
    const running = this.pending.get(repository);
    if (running !== undefined) return running;
    const exchange = this.exchange(repository).finally(() => this.pending.delete(repository));
    this.pending.set(repository, exchange);
    return exchange;
  }

  private async exchange(repository: string): Promise<string> {
    let login: { username: string; password: string };
    try {
      login = readCredentials(this.options.credentialsFile, this.options.host);
    } catch {
      throw new UpstreamError('credentials');
    }
    const url = new URL(this.options.realm.href);
    url.searchParams.set('service', this.options.service);
    url.searchParams.set('scope', `repository:${repository}:pull`);
    const basic = Buffer.from(`${login.username}:${login.password}`).toString('base64');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      return await this.readToken(repository, url, basic, controller);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readToken(
    repository: string,
    url: URL,
    basic: string,
    controller: AbortController,
  ): Promise<string> {
    const response = await this.request(
      'GET',
      url,
      { accept: 'application/json', authorization: `Basic ${basic}` },
      controller.signal,
    );
    if (response.statusCode !== 200) {
      discard(response);
      throw new UpstreamError('token', response.statusCode);
    }
    if (!identityCoded(response)) {
      discard(response);
      throw new UpstreamError('token', 200);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_TOKEN_BODY) {
          controller.abort();
          throw new UpstreamError('token', 200);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      throw new UpstreamError('token', 200);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new UpstreamError('token', 200);
    }
    const body = (parsed ?? {}) as Record<string, unknown>;
    const token = typeof body.token === 'string' ? body.token : body.access_token;
    if (
      typeof token !== 'string' ||
      !/^[\x21-\x7e]+$/.test(token) ||
      token.length > MAX_TOKEN_LENGTH
    )
      throw new UpstreamError('token', 200);
    const lifetime =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
        ? Math.min(body.expires_in, MAX_TOKEN_LIFETIME_S)
        : DEFAULT_TOKEN_LIFETIME_S;
    if (lifetime > TOKEN_MARGIN_S) {
      if (this.tokens.size >= MAX_CACHED_TOKENS) {
        const oldest = this.tokens.keys().next().value;
        if (oldest !== undefined) this.tokens.delete(oldest);
      }
      this.tokens.set(repository, {
        token,
        expiresAt: this.now() + (lifetime - TOKEN_MARGIN_S) * 1000,
      });
    }
    return token;
  }

  private request(
    method: 'GET' | 'HEAD',
    url: URL,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      // An absolute deadline from submission to the response headers: an idle
      // timeout neither covers the wait for a pooled socket nor headers that
      // trickle in a byte at a time.
      // A request still queued for a socket reports no error on destroy until
      // it gets one, so the deadline settles the promise itself.
      const deadline = setTimeout(() => {
        const timeout = new UpstreamError('timeout');
        reject(timeout);
        request.destroy(timeout);
      }, this.options.timeoutMs);
      const request = https.request(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: this.options.port ?? (url.port === '' ? 443 : Number(url.port)),
          servername: url.hostname,
          path: `${url.pathname}${url.search}`,
          method,
          headers: {
            ...headers,
            host: url.host,
            'user-agent': USER_AGENT,
            'accept-encoding': 'identity',
          },
          agent: this.agent,
          signal,
          ...(this.options.lookup === undefined ? {} : { lookup: this.options.lookup }),
        },
        (response) => {
          // The body's time is the reader's to bound.
          clearTimeout(deadline);
          resolve(response);
        },
      );
      this.open += 1;
      request.once('close', () => {
        this.open -= 1;
      });
      request.on('error', (error) => {
        clearTimeout(deadline);
        reject(error instanceof UpstreamError ? error : new UpstreamError('connect'));
      });
      request.end();
    });
  }
}

/**
 * Lets go of a response the proxy does not read. One that has fully arrived
 * is drained, which returns its socket to the pool; any other is destroyed,
 * so a body that stalls cannot hold a socket.
 */
export function discard(response: IncomingMessage): void {
  if (response.complete) response.resume();
  else response.destroy();
}

/** Whether a response carries no content coding (absent or `identity`). */
export function identityCoded(response: IncomingMessage): boolean {
  const coding = response.headers['content-encoding'];
  return coding === undefined || coding.trim().toLowerCase() === 'identity';
}

function isRedirect(status: number | undefined): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}
