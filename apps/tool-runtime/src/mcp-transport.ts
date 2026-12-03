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
  const fetchImpl: McpFetch = (url, init) => {
    if (url.href !== endpoint.href) throw new Error('Unbound MCP endpoint');
    return fetch(url, { ...init, dispatcher, redirect: 'manual' });
  };
  return { fetchImpl, close: () => dispatcher.destroy() };
}
