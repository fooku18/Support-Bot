import { Readable } from 'node:stream';
import { Agent, Pool, ProxyAgent, type Dispatcher } from 'undici';
import { mcpDestinationPolicy } from '../../egress/src/mcp-destination.js';
import type { McpFetch } from '../../agent/src/integrations/mcp/mcp-client.js';

// ProxyAgent reduces every refused CONNECT to its HTTP status. Preserve the listener's
// bounded network check so admin can distinguish a denied address from an initialization failure.
const readProxyCheck: Dispatcher.DispatcherComposeInterceptor =
  (dispatch) => (options, handler) => {
    const upgraded = handler.onRequestUpgrade;
    handler.onRequestUpgrade = function (controller, status, headers, socket) {
      const check = headers['mcp-failed-check'];
      if (status === 403 && (check === 'publicAddress' || check === 'dns')) {
        socket.destroy();
        this.onResponseError?.(
          controller,
          check === 'dns'
            ? Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' })
            : new Error('Endpoint resolves to a denied network'),
        );
        return;
      }
      upgraded?.call(this, controller, status, headers, socket);
    };
    return dispatch(options, handler);
  };

/** One dispatcher per endpoint binding. Never inherits the global proxy or its bypass rules. */
export function mcpTransport(
  endpoint: URL,
  policy: ReturnType<typeof mcpDestinationPolicy>,
  proxy?: string,
) {
  const host = policy.checkHost(endpoint.hostname);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.port ||
    endpoint.hostname.endsWith('.') ||
    endpoint.username ||
    endpoint.password ||
    /[?#]/.test(endpoint.href)
  )
    throw new Error('Invalid public MCP endpoint');
  const dispatcher = proxy
    ? new ProxyAgent({
        uri: proxy,
        requestTls: { rejectUnauthorized: true, servername: host },
        clientFactory: (origin, opts) => new Pool(origin, opts).compose(readProxyCheck),
      })
    : new Agent({
        connect: {
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 250,
          rejectUnauthorized: true,
          servername: host,
          lookup(requested, options, done) {
            if (requested !== host) return done(new Error('Unbound MCP hostname'), []);
            void policy.resolve(host).then(
              (addresses) => {
                if (options.all) done(null, addresses);
                else done(new Error('MCP connection requires all validated addresses'), []);
              },
              (error) => done(error, []),
            );
          },
        },
      });
  const fetchImpl: McpFetch = async (url, init) => {
    if (url.href !== endpoint.href) throw new Error('Unbound MCP endpoint');
    const method = init.method;
    if (method !== 'POST' && method !== 'DELETE') throw new Error('Unsupported MCP method');
    // Fetch retries a replayable POST on 421. Dispatch once, including for discovery:
    // the session alone decides whether another discovery attempt is appropriate.
    const requestBody = init.body == null ? null : new Response(init.body).body;
    const { statusCode, headers, body } = await dispatcher
      .request({
        origin: url.origin,
        path: url.pathname,
        method,
        idempotent: false,
        headers: Object.fromEntries(new Headers(init.headers)),
        body: requestBody ? Readable.from(requestBody) : null,
        signal: init.signal,
      })
      .catch((cause: unknown) => {
        throw new Error('MCP request failed', { cause });
      });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) for (const entry of value) responseHeaders.append(name, entry);
      else if (value !== undefined) responseHeaders.set(name, value);
    }
    const empty = statusCode === 204 || statusCode === 205 || statusCode === 304;
    if (empty) await body.dump();
    return new Response(empty ? null : (Readable.toWeb(body) as ReadableStream<Uint8Array>), {
      status: statusCode,
      headers: responseHeaders,
    });
  };
  return { fetchImpl, close: () => dispatcher.destroy() };
}
