/**
 * Outbound HTTP through the instance's egress proxy.
 * The adapter sits on an internal Compose network with no route out; its
 * Slack traffic tunnels through the proxy as CONNECT requests:
 *
 * - `createOutboundDispatcher`: the undici dispatcher for the Slack Web API
 *   client, Slack file transfers and the Socket Mode websocket.
 * - `configureOutbound` (the agent's `infrastructure/outbound-routing.ts`): undici's global
 *   dispatcher for `fetch` (the interaction response_url on hooks.slack.com).
 *   Requests to service names (native-answer, admin, fake-slack, in-cluster
 *   names) and loopback stay direct.
 */

import { Agent, type Dispatcher, ProxyAgent, fetch } from 'undici';

/** CONNECT dispatcher for the Slack Web API client, file transfers and the Socket Mode websocket; undefined is direct. */
export function createOutboundDispatcher(proxyUrl: string | undefined): Dispatcher | undefined {
  if (proxyUrl === undefined) return undefined;
  return new ProxyAgent({ uri: proxyUrl, proxyTunnel: true });
}

export function createServiceDispatcher(): Dispatcher {
  return new Agent({ headersTimeout: 0, bodyTimeout: 0 });
}

export function dispatchedFetch(dispatcher: Dispatcher | undefined): typeof fetch {
  return (input, init) => fetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) });
}
