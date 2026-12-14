/** GENERATED from apps/agent/src/infrastructure/outbound-routing.ts. Run npm run generate:protocol. */
import { isIP } from 'node:net';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

function loopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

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
    readonly proxy: Dispatcher,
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

export function configureOutbound(proxyUrl: string | undefined): RoutingDispatcher | undefined {
  if (proxyUrl === undefined) return undefined;
  const dispatcher = new RoutingDispatcher(new ProxyAgent(proxyUrl), new Agent());
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}
