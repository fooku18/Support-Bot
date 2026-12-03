import { Agent, ProxyAgent } from 'undici';
import { mcpDestinationPolicy } from '../../egress/src/mcp-destination.js';
import type { McpFetch } from '../../agent/src/integrations/mcp/mcp-client.js';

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
    ? new ProxyAgent(proxy)
    : new Agent({
        connect: {
          rejectUnauthorized: true,
          servername: host,
          lookup(requested, options, done) {
            if (requested !== host) return done(new Error('Unbound MCP hostname'), []);
            void policy.resolve(host).then(
              (address) => {
                if (options.all) done(null, [address]);
                else done(null, address.address, address.family);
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
