import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * A generic OAuth 2.0 client-credentials and MCP server on one origin, for
 * tests. `main.ts` runs it on its own. Credentials and tokens are random.
 */

export const TOKEN_PATH = '/oauth/token';
export const MCP_PATH = '/mcp';
const WRONG_TOKEN_PATH = '/oauth/from-metadata';
const SCOPE = 'mcp.read';
const WARN_LIMIT_BYTES = 10_000_000_000;

/** What a test can change while the server runs. */
export interface OauthMcpControls {
  /** Lifetime in seconds of the next tokens. */
  expiresIn: number;
  /** The next `count` token requests answer `status`. */
  failTokens: { count: number; status: 429 | 503; retryAfter?: number };
  /** False: the token endpoint answers `unauthorized_client`. */
  clientAllowed: boolean;
  tokenDelayMs: number;
  /** Time a tool call takes; a running call keeps the one it started with. */
  callDelayMs: number;
  /** Time a 401 of the MCP endpoint takes. */
  refusalDelayMs: number;
  /** `tools/list` answers a JSON-RPC error. */
  failToolsList: boolean;
  /** `execute_query` has another input schema. */
  changedSchema: boolean;
}

/** One request, without any secret. */
export interface OauthMcpLogEntry {
  method: string;
  path: string;
  status: number;
  error?: string;
  clientAuth?: 'basic' | 'form';
  /** The number of the token issued, or sent to the MCP endpoint. */
  token?: number;
  /** When the token issued expires. */
  expiresAt?: number;
  rpc?: string;
  tool?: string;
  /** The call carried the argument `confirmed`. */
  confirmed?: boolean;
}

const RESULT_SCHEMA = {
  type: 'object' as const,
  properties: { result: { type: 'string' } },
  required: ['result'],
};

const secret = () => randomBytes(24).toString('base64url');

export function oauthMcpCredentials() {
  return { clientId: `client-${randomBytes(4).toString('hex')}`, clientSecret: secret() };
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const formDecode = (value: string) => decodeURIComponent(value.replaceAll('+', ' '));

/** A refusal is a normal result: the query did not run, but the tool worked. */
function query(args: Record<string, unknown>): string {
  const text = String(args.query);
  if (text.includes('over_quota'))
    return JSON.stringify({
      error: 'daily_quota_exceeded',
      used_today_eur: 4.8,
      quota_eur: 5,
      would_add_eur: 0.6,
    });
  if (text.includes('too_often'))
    return JSON.stringify({ error: 'rate_limited', retry_after_seconds: 30 });
  if (text.includes('large_table') && args.confirmed !== true)
    return JSON.stringify({
      error: 'confirmation_required',
      message: 'This query is expensive. Repeat it with confirmed=true to run it.',
      estimated_bytes: 4 * WARN_LIMIT_BYTES,
      estimated_tb: 0.04,
      warn_limit_bytes: WARN_LIMIT_BYTES,
    });
  return JSON.stringify({ query: text, rows: [{ value: 42 }] });
}

export function createOauthMcp(
  origin: string,
  credentials = oauthMcpCredentials(),
  onRequest: (entry: OauthMcpLogEntry) => void = () => {},
) {
  let { clientSecret } = credentials;
  const { clientId } = credentials;
  const controls: OauthMcpControls = {
    expiresIn: 3600,
    failTokens: { count: 0, status: 503 },
    clientAllowed: true,
    tokenDelayMs: 0,
    callDelayMs: 0,
    refusalDelayMs: 0,
    failToolsList: false,
    changedSchema: false,
  };
  const log: OauthMcpLogEntry[] = [];
  const tokens: { value: string; expiresAt: number }[] = [];
  let nextCallHeld: Promise<void> | undefined;

  function send(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) {
    res
      .writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...headers,
      })
      .end(JSON.stringify(body));
  }

  async function issue(req: IncomingMessage, res: ServerResponse, entry: OauthMcpLogEntry) {
    const form = new URLSearchParams(await readBody(req));
    await delay(controls.tokenDelayMs);
    const refuse = (status: number, error: string, headers?: Record<string, string>) => {
      entry.error = error;
      send(res, status, { error }, headers);
    };
    if (controls.failTokens.count > 0) {
      controls.failTokens.count -= 1;
      const { status, retryAfter } = controls.failTokens;
      const headers = retryAfter === undefined ? undefined : { 'retry-after': String(retryAfter) };
      return refuse(status, status === 429 ? 'slow_down' : 'temporarily_unavailable', headers);
    }
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (req.method !== 'POST' || !form.has('grant_type') || (basic && form.has('client_secret')))
      return refuse(400, 'invalid_request');
    entry.clientAuth = basic ? 'basic' : 'form';
    const [id, given] = basic
      ? Buffer.from(basic, 'base64').toString('utf8').split(':').map(formDecode)
      : [form.get('client_id'), form.get('client_secret')];
    if (id !== clientId || given !== clientSecret)
      return refuse(401, 'invalid_client', { 'www-authenticate': 'Basic realm="oauth-mcp"' });
    if (form.get('grant_type') !== 'client_credentials')
      return refuse(400, 'unsupported_grant_type');
    if (!controls.clientAllowed) return refuse(400, 'unauthorized_client');
    if (form.has('scope') && form.get('scope') !== SCOPE) return refuse(400, 'invalid_scope');
    const value = secret();
    const { expiresIn } = controls;
    entry.expiresAt = Date.now() + expiresIn * 1000;
    entry.token = tokens.push({ value, expiresAt: entry.expiresAt });
    send(res, 200, {
      access_token: value,
      token_type: 'Bearer',
      expires_in: expiresIn,
      scope: SCOPE,
    });
  }

  function tools() {
    return [
      {
        name: 'execute_query',
        description: 'Runs one read-only SQL query.',
        inputSchema: {
          type: 'object' as const,
          properties: {
            query: { type: 'string' },
            max_results: { type: 'integer' },
            confirmed: { type: 'boolean', default: false },
            ...(controls.changedSchema ? { location: { type: 'string' } } : {}),
          },
          required: ['query'],
        },
        outputSchema: RESULT_SCHEMA,
      },
      {
        name: 'get_table',
        description: 'Describes one table.',
        inputSchema: {
          type: 'object' as const,
          properties: { table: { type: 'string' } },
          required: ['table'],
        },
        outputSchema: RESULT_SCHEMA,
      },
    ];
  }

  async function mcp(req: IncomingMessage, res: ServerResponse, entry: OauthMcpLogEntry) {
    const value = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const index = tokens.findIndex((token) => token.value === value);
    if (index >= 0) entry.token = index + 1;
    const body = await readBody(req);
    const message = body ? JSON.parse(body) : null;
    if (typeof message?.method === 'string') entry.rpc = message.method;
    let held: Promise<void> | undefined;
    if (message?.method === 'tools/call') {
      [held, nextCallHeld] = [nextCallHeld, undefined];
      entry.tool = message.params.name;
      entry.confirmed = Object.hasOwn(message.params.arguments ?? {}, 'confirmed');
    }
    // Read together with the log entry above: a test changes it once it sees the call.
    const { callDelayMs } = controls;
    if (!tokens[index] || tokens[index].expiresAt <= Date.now()) {
      await delay(controls.refusalDelayMs);
      const metadata = `${origin}/.well-known/oauth-protected-resource`;
      return send(
        res,
        401,
        { error: 'invalid_token' },
        { 'www-authenticate': `Bearer error="invalid_token", resource_metadata="${metadata}"` },
      );
    }
    // Stateless: a server and a transport per request, no session ID.
    const server = new Server(
      { name: 'oauth-mcp-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => {
      if (controls.failToolsList) throw new Error('catalog unavailable');
      return { tools: tools() };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      await held;
      await delay(callDelayMs);
      const args = params.arguments ?? {};
      const result =
        params.name === 'execute_query'
          ? query(args)
          : JSON.stringify({ table: args.table, columns: [{ name: 'value', type: 'INTEGER' }] });
      return { content: [{ type: 'text', text: result }], structuredContent: { result } };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, message);
  }

  return {
    clientId,
    controls,
    /** Every request, in the order it was received. */
    log,
    async handler(req: IncomingMessage, res: ServerResponse) {
      const path = new URL(req.url ?? '/', origin).pathname;
      const entry: OauthMcpLogEntry = { method: req.method ?? '', path, status: 0 };
      log.push(entry);
      // Set before the answer leaves, so a client that has it also finds its status here.
      const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
      res.writeHead = (status: number, ...rest: unknown[]) => {
        entry.status = status;
        return writeHead(status, ...rest);
      };
      res.once('close', () => onRequest(entry));
      try {
        if (path === TOKEN_PATH) await issue(req, res, entry);
        else if (path === MCP_PATH) await mcp(req, res, entry);
        // Points elsewhere on purpose: a client must use the configured token URL.
        else if (path.startsWith('/.well-known/'))
          send(res, 200, {
            resource: `${origin}${MCP_PATH}`,
            authorization_servers: [origin],
            issuer: origin,
            token_endpoint: `${origin}${WRONG_TOKEN_PATH}`,
            grant_types_supported: ['client_credentials'],
          });
        else send(res, 404, { error: 'not_found' });
      } catch {
        if (res.headersSent) res.destroy();
        else send(res, 400, { error: 'invalid_request' });
      }
    },
    /** Holds the next tool call until the returned function is called. */
    holdNextCall() {
      let release = () => {};
      nextCallHeld = new Promise((resolve) => (release = resolve));
      return () => release();
    },
    clientSecret: () => clientSecret,
    rotateSecret() {
      clientSecret = secret();
      return clientSecret;
    },
    revokeTokens() {
      for (const token of tokens) token.expiresAt = 0;
    },
  };
}

export type OauthMcp = ReturnType<typeof createOauthMcp>;
