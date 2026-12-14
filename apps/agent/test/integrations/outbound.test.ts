import { afterEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';
import {
  RoutingDispatcher,
  configureOutbound,
  egressProxyUrlFromEnv,
  egressProxyUrlProblem,
  modelFetch,
  outboundProxyUrl,
  proxiedHost,
  toolFetch,
} from '../../src/infrastructure/outbound.js';
import {
  buildGitlabRequest,
  sendGitlabRequest,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { validateTransportGitlabArgs } from '../../src/integrations/gitlab/gitlab-operations.js';
import { probeGitlab } from '../../../tool-runtime/src/main.js';

function recorder(name: string, calls: string[]): Dispatcher {
  return {
    dispatch: (options: Dispatcher.DispatchOptions) => {
      calls.push(`${name}:${String(options.origin)}`);
      return true;
    },
    close: async () => undefined,
    destroy: async () => undefined,
  } as unknown as Dispatcher;
}

const original = getGlobalDispatcher();
afterEach(() => {
  configureOutbound(undefined);
  setGlobalDispatcher(original);
});

describe('proxiedHost', () => {
  it('sends dotted names and IP literals through the proxy, service names and loopback direct', () => {
    for (const host of [
      'gateway.example.com',
      'gitlab.com',
      'api.atlassian.com',
      'mcp.datadoghq.eu',
      '93.184.216.34',
      '[2606:4700::1111]',
    ])
      expect(proxiedHost(host), host).toBe(true);
    for (const host of [
      'native-answer',
      'admin',
      'executor',
      'cli-runtime',
      'web-runtime',
      'egress',
      'admin-app',
      'admin-app.namespace.svc',
      'admin-app.namespace.svc.cluster.local',
      'kubernetes.default.svc',
      'Kubernetes.Default.SVC.Cluster.Local.',
      'localhost',
      '127.0.0.1',
      '::1',
    ])
      expect(proxiedHost(host), host).toBe(false);
    // Only the in-cluster suffixes stay direct, not a public name that ends in them.
    for (const host of ['svc.example.com', 'example.local', 'cluster.local.example.com'])
      expect(proxiedHost(host), host).toBe(true);
    // Loopback means IP literals only, not a DNS name that starts with 127.
    for (const host of ['127.reader.example.com', '127.0.0.1.example.com', '127.x'])
      expect(proxiedHost(host), host).toBe(true);
  });
});

describe('modelFetch', () => {
  it('tunnels every model and web reader request through a configured proxy', async () => {
    // A synthetic CONNECT proxy that records the requested authority and refuses it.
    const connects: string[] = [];
    const proxy = createServer((socket) => {
      socket.once('data', (chunk) => {
        connects.push(chunk.toString('latin1').split(' ')[1] ?? '');
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    try {
      configureOutbound(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
      for (const url of [
        // A name the reader validation accepts that starts with 127.
        'https://127.reader.example.com/v1beta/models',
        // A configured name under the in-cluster suffix, e.g. an ExternalName Service.
        'https://gateway.namespace.svc/v1/messages',
        'https://gateway.namespace.svc.cluster.local/v1/messages',
        'https://gateway/v1/messages',
      ])
        await expect(modelFetch(url, { method: 'POST' }), url).rejects.toThrow();
      expect(connects).toEqual([
        '127.reader.example.com:443',
        'gateway.namespace.svc:443',
        'gateway.namespace.svc.cluster.local:443',
        'gateway:443',
      ]);
    } finally {
      proxy.close();
    }
  });
});

describe('toolFetch', () => {
  it('tunnels credential-bearing tool requests and probes through a configured proxy', async () => {
    // A synthetic CONNECT proxy that records the requested authority and refuses it.
    const connects: string[] = [];
    const proxy = createServer((socket) => {
      socket.once('data', (chunk) => {
        connects.push(chunk.toString('latin1').split(' ')[1] ?? '');
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const token = 'synthetic-gitlab-token-for-testing-only';
    try {
      configureOutbound(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
      // A configured GitLab instance under the in-cluster suffix: the cli-runtime
      // probe and a read both leave as CONNECT requests, never direct.
      expect((await probeGitlab('gitlab.example.svc', token)).ok).toBe(false);
      const read = await sendGitlabRequest(
        buildGitlabRequest(validateTransportGitlabArgs('get_current_user', {})),
        'gitlab.example.svc.cluster.local',
        token,
        { timeoutMs: 5_000, maxOutputBytes: 1_000 },
      );
      expect(read.status).toBe('failed');
      for (const url of ['https://gitlab/api/v4/user', 'https://localhost:8443/api/v4/user'])
        await expect(toolFetch(url), url).rejects.toThrow();
      expect(connects).toEqual([
        'gitlab.example.svc:443',
        'gitlab.example.svc.cluster.local:443',
        'gitlab:443',
        'localhost:8443',
      ]);
    } finally {
      proxy.close();
    }
  });
});

describe('RoutingDispatcher', () => {
  it('routes the Gateway upstream through the proxy and internal services direct', () => {
    const calls: string[] = [];
    const dispatcher = new RoutingDispatcher(recorder('proxy', calls), recorder('direct', calls));
    const handler = {} as Dispatcher.DispatchHandler;
    dispatcher.dispatch(
      { origin: 'https://gateway.example.com', path: '/v1', method: 'POST' },
      handler,
    );
    dispatcher.dispatch(
      { origin: 'http://executor:9878', path: '/healthz', method: 'GET' },
      handler,
    );
    dispatcher.dispatch(
      { origin: new URL('http://127.0.0.1:41234'), path: '/', method: 'POST' },
      handler,
    );
    expect(calls).toEqual([
      'proxy:https://gateway.example.com',
      'direct:http://executor:9878',
      'direct:http://127.0.0.1:41234/',
    ]);
  });
});

describe('EGRESS_PROXY_URL', () => {
  it('accepts empty (direct) and http(s) URLs, refuses anything else by name only', () => {
    expect(egressProxyUrlProblem('')).toBeNull();
    expect(egressProxyUrlProblem('http://egress:3128')).toBeNull();
    expect(egressProxyUrlProblem('socks5://egress:1080')).toMatch(/http\(s\) URL/);
    expect(egressProxyUrlProblem('egress:3128')).toMatch(/http\(s\) URL/);
    expect(egressProxyUrlFromEnv({})).toBeUndefined();
    expect(egressProxyUrlFromEnv({ EGRESS_PROXY_URL: '  ' })).toBeUndefined();
    expect(egressProxyUrlFromEnv({ EGRESS_PROXY_URL: 'http://egress:3128' })).toBe(
      'http://egress:3128',
    );
    expect(() => egressProxyUrlFromEnv({ EGRESS_PROXY_URL: 'ftp://x' })).toThrow(
      /^EGRESS_PROXY_URL must be/,
    );
  });
});

describe('configureOutbound', () => {
  it('installs the routing dispatcher only with a proxy and remembers the URL', () => {
    expect(configureOutbound(undefined)).toBeUndefined();
    expect(getGlobalDispatcher()).toBe(original);
    expect(outboundProxyUrl()).toBeUndefined();
    const proxyEnvironment = [process.env.HTTPS_PROXY, process.env.https_proxy];
    const dispatcher = configureOutbound('http://egress:3128');
    expect(dispatcher).toBeInstanceOf(RoutingDispatcher);
    expect(getGlobalDispatcher()).toBe(dispatcher);
    expect(outboundProxyUrl()).toBe('http://egress:3128');
    expect([process.env.HTTPS_PROXY, process.env.https_proxy]).toEqual(proxyEnvironment);
  });
});
