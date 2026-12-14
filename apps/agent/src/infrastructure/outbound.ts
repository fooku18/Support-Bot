/**
 * Outbound HTTP through the instance's egress proxy.
 * The runner, executor, cli-runtime and web-runtime sit on internal Compose
 * networks with no route out; their external HTTPS tunnels through the
 * proxy as CONNECT requests:
 *
 * - `configureOutbound`: undici's global dispatcher for `fetch`. Requests
 *   to Compose service names (no dot: native-answer, admin, executor,
 *   cli-runtime, web-runtime), Kubernetes Service names (a single label, or a
 *   name under `.svc` or `.cluster.local`) and loopback stay direct.
 * - `modelFetch`: model gateway, price catalogue and web reader requests.
 *   They carry credentials and always name an external API, so with a proxy
 *   configured they always tunnel through it, whatever the host name.
 * - `toolFetch`: the credential-bearing tool requests and their readiness
 *   probes (GitLab, Atlassian, Datadog MCP, Cloudflare, Slack, Optimizely,
 *   Opsgenie). Like `modelFetch`, with a proxy configured they always tunnel
 *   through it, whatever the host name.
 * - `outboundProxyUrl`: the configured proxy for git's `http.proxy` and the
 *   web runtime's CONNECT page transport.
 *
 */

import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { refusedModelAddress } from '../contracts/model-address.js';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

/** `localhost` and loopback IP literals (127.0.0.0/8, ::1); never a DNS name such as `127.example.com`. */
function loopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

/**
 * Dotted host names and IP literals leave through the proxy; service names,
 * in-cluster DNS names and loopback do not.
 */
export function proxiedHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (loopbackHost(host)) return false;
  if (/\.(svc|cluster\.local)$/.test(host)) return false;
  return host.includes('.') || host.includes(':');
}

export class RoutingDispatcher extends Dispatcher {
  constructor(
    private readonly proxy: Dispatcher,
    private readonly direct: Dispatcher,
  ) {
    super();
  }

  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const origin = options.origin;
    const hostname =
      typeof origin === 'string' ? new URL(origin).hostname : (origin?.hostname ?? '');
    return (proxiedHost(hostname) ? this.proxy : this.direct).dispatch(options, handler);
  }

  override async close(): Promise<void> {
    await Promise.all([this.proxy.close(), this.direct.close()]);
  }

  override async destroy(): Promise<void> {
    await Promise.all([this.proxy.destroy(), this.direct.destroy()]);
  }
}

/** Validation problem of an EGRESS_PROXY_URL value, or null when usable (empty is direct). */
export function egressProxyUrlProblem(raw: string): string | null {
  if (raw.length === 0) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? null
      : 'must be an absolute http(s) URL of the egress proxy';
  } catch {
    return 'must be an absolute http(s) URL of the egress proxy';
  }
}

/** EGRESS_PROXY_URL from an environment (services without the runner config); throws by name only. */
export function egressProxyUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.EGRESS_PROXY_URL ?? '').trim();
  const problem = egressProxyUrlProblem(raw);
  if (problem !== null) throw new Error(`EGRESS_PROXY_URL ${problem}`);
  return raw.length > 0 ? raw : undefined;
}

let configuredProxyUrl: string | undefined;
let configuredProxy: Dispatcher | undefined;

/** Routes the global fetch through the proxy when a proxy URL is configured. */
export function configureOutbound(proxyUrl: string | undefined): RoutingDispatcher | undefined {
  configuredProxyUrl = proxyUrl;
  configuredProxy = undefined;
  if (proxyUrl === undefined) return undefined;
  configuredProxy = new ProxyAgent(proxyUrl);
  const dispatcher = new RoutingDispatcher(configuredProxy, new Agent());
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}

/** The proxy installed by `configureOutbound`, or undefined (direct). */
export function outboundProxyUrl(): string | undefined {
  return configuredProxyUrl;
}

const modelDispatcher = new Agent({
  connect: {
    lookup(host, options, callback) {
      lookup(host, { ...options, all: true }, (error, addresses) => {
        if (
          error ||
          !addresses?.length ||
          addresses.some(({ address }) => refusedModelAddress(address))
        ) {
          callback(error ?? new Error('Model destination refused'), []);
          return;
        }
        const first = addresses[0]!;
        if (options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      });
    },
  },
});

/**
 * Model and web reader requests. With a proxy configured they always tunnel
 * through it, with no service-name or loopback exception, so the egress
 * allowlist decides every credential-bearing request; the CONNECT proxy
 * checks its own DNS answers. Without a proxy, connections use the checked
 * lookup.
 */
export const modelFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, dispatcher: configuredProxy ?? modelDispatcher });

/**
 * Credential-bearing tool requests and their probes. With a proxy configured
 * they always tunnel through it, with no service-name or loopback exception,
 * so the egress host, port and address policy decides every one. Without a
 * proxy they use the global `fetch`.
 */
export const toolFetch = (input: string | URL | Request, init?: RequestInit) =>
  configuredProxy ? fetch(input, { ...init, dispatcher: configuredProxy }) : fetch(input, init);
