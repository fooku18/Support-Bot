import {
  MCP_RESPONSE_MAX_MS,
  McpTransportError,
  capBody,
  type McpErrorCategory,
  type McpFetch,
  type McpTokenSource,
} from '../../agent/src/integrations/mcp/mcp-client.js';

export interface McpClientCredentials {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
}

const TOKEN_TIMEOUT_MS = 10_000;
const TOKEN_RESPONSE_MAX_BYTES = 16_384;
/** A renewal starts at most once in this time, whatever the previous one answered. */
const RETRY_MS = 15_000;
/** The longest `Retry-After` taken at its word. */
const RETRY_AFTER_MAX_MS = 3_600_000;

interface Token {
  value: string;
  /** Half its lifetime: later requests still use it, and renew it in the background. */
  renewAt: number;
  /** Shortly before it expires: later requests wait for another one. */
  usableUntil: number;
  /** The last moment a request sent with it may still run. */
  inUseUntil: number;
}

function unavailable(category: McpErrorCategory = 'token_unavailable') {
  return new McpTransportError(category);
}

function retryAfterMs(header: string | null, now: number): number {
  if (!header) return 0;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return ms > 0 ? Math.min(ms, RETRY_AFTER_MAX_MS) : 0;
}

/**
 * The access tokens of one server configuration (OAuth 2.0 client credentials,
 * RFC 6749 section 4.4), in memory only. `send` must reach nothing but the token
 * URL. The server's OAuth metadata is never read.
 */
export function clientCredentialsTokens(
  { tokenUrl, clientId, clientSecret }: McpClientCredentials,
  send: McpFetch,
  { retryMs = RETRY_MS, now = Date.now }: { retryMs?: number; now?: () => number } = {},
): McpTokenSource {
  const basic = Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
  ).toString('base64');
  const ownSecrets = [
    clientSecret,
    encodeURIComponent(clientSecret),
    // As it appears inside a JSON text.
    JSON.stringify(clientSecret).slice(1, -1),
    basic,
  ];
  let current: Token | undefined;
  let issued: Token[] = [];
  let renewal: Promise<Token> | undefined;
  let retryAt = 0;
  /** Why there is no usable token; null after a success. */
  let failure: McpErrorCategory | null = null;

  async function request(): Promise<Token> {
    const started = now();
    retryAt = started + retryMs;
    const signal = AbortSignal.timeout(TOKEN_TIMEOUT_MS);
    const response = await send(new URL(tokenUrl), {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      redirect: 'manual',
      signal,
    });
    if (response.status !== 200 || !response.body) {
      retryAt = Math.max(retryAt, now() + retryAfterMs(response.headers.get('retry-after'), now()));
      await response.body?.cancel().catch(() => {});
      throw unavailable([400, 401].includes(response.status) ? 'invalid_auth' : undefined);
    }
    const answer = (await new Response(
      capBody(response.body, TOKEN_RESPONSE_MAX_BYTES, signal),
    ).json()) as Record<string, unknown> | null;
    const { access_token: value, token_type: type, expires_in: seconds } = answer ?? {};
    if (
      typeof value !== 'string' ||
      !/^[A-Za-z0-9._~+/-]{16,}=*$/.test(value) ||
      typeof type !== 'string' ||
      type.toLowerCase() !== 'bearer' ||
      typeof seconds !== 'number' ||
      !(seconds > 0)
    )
      throw unavailable();
    const lifetime = seconds * 1000;
    return {
      value,
      renewAt: started + lifetime / 2,
      usableUntil: started + lifetime - Math.min(lifetime / 10, 30_000),
      inUseUntil: started + lifetime + MCP_RESPONSE_MAX_MS,
    };
  }

  /** The renewal in flight, or a new one unless the last attempt was too recent. */
  function renew(): Promise<Token> {
    if (renewal) return renewal;
    if (now() < retryAt) return Promise.reject(unavailable(failure ?? undefined));
    renewal = request()
      .then(
        (token) => {
          failure = null;
          current = token;
          issued = [...issued.filter((old) => now() < old.inUseUntil), token];
          return token;
        },
        (err: unknown) => {
          const error = err instanceof McpTransportError ? err : unavailable();
          failure = error.category === 'invalid_auth' ? 'invalid_auth' : 'token_unavailable';
          throw unavailable(failure);
        },
      )
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  }

  return {
    async get() {
      if (!current || now() >= current.usableUntil) return (await renew()).value;
      if (now() >= current.renewAt) renew().catch(() => {});
      return current.value;
    },
    refused(token) {
      if (current?.value !== token) return;
      current = undefined;
      failure ??= 'invalid_auth';
    },
    secrets() {
      const tokens = issued.filter((token) => now() < token.inUseUntil);
      // Longest first: one value may contain another.
      return [...new Set([...ownSecrets, ...tokens.map((token) => token.value)])].sort(
        (a, b) => b.length - a.length,
      );
    },
  };
}
