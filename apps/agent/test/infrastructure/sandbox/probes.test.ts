/**
 * The probe script itself, run as the sandbox runs it (`bash -c` with the
 * command and environment `probeCommand` returns, `node` from `PATH`)
 * against local servers: the real egress proxy's refusal, a stub proxy, TLS
 * origins, refused, silent and open ports, and the DNS control.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parseProbeOutput,
  probeCommand,
  probeTarget,
  type Probe,
  type ProbeOutput,
} from '../../../src/infrastructure/sandbox/probes.js';
import {
  certificate,
  cleanupFixtures,
  closedPort,
  egressProxy,
  fakeBin,
  httpServer,
  httpsOrigin,
  runCommand,
  stubProxy,
  tcpListener,
  type Certificate,
} from './check-fixtures.js';

let cert: Certificate;
let bin: string;
let origin200: number;
let origin403: number;
let origin503: number;
let egress: string;

beforeAll(async () => {
  cert = certificate(['allowed.example.com', 'runtime.example.com', 'busy.example.com']);
  bin = fakeBin({
    ca: cert.file,
    dns: {
      'cluster.example.org': '127.0.0.1',
      'gone.example.org': null,
      'blackhole.example.org': '10.255.255.1',
    },
  });
  origin200 = await httpsOrigin(cert, 200);
  origin403 = await httpsOrigin(cert, 403);
  origin503 = await httpsOrigin(cert, 503);
  egress = await egressProxy({
    build: ['allowed.example.com', 'busy.example.com', 'wrongcert.example.com'],
    runtime: ['runtime.example.com', 'slow.example.com'],
    routes: {
      'allowed.example.com': origin200,
      'busy.example.com': origin503,
      'runtime.example.com': origin403,
      'wrongcert.example.com': origin200,
      'slow.example.com': 'hang',
    },
  });
});
afterAll(cleanupFixtures);

const url = (value: string) => probeTarget(new URL(value));

async function probe(
  probes: Probe[],
  options: { proxy?: string; retryFirst?: boolean; connectMs?: number; answerMs?: number } = {},
): Promise<ProbeOutput> {
  const { command, env } = probeCommand({
    probes,
    retryFirst: options.retryFirst ?? false,
    connectTimeoutMs: options.connectMs ?? 2000,
    answerTimeoutMs: options.answerMs ?? 5000,
  });
  const result = await runCommand(command, {
    ...env,
    PATH: `${bin}:${process.env.PATH}`,
    ...(options.proxy ? { HTTPS_PROXY: options.proxy, https_proxy: options.proxy } : {}),
  });
  return parseProbeOutput(result.output, probes.length);
}

describe('through the proxy', () => {
  it('reaches an allowed URL: tunnel, verified TLS and a 2xx answer', async () => {
    const out = await probe(
      [{ via: 'proxy', target: url('https://allowed.example.com/x?y=1'), expect: 'success' }],
      { proxy: egress },
    );
    expect(out.proxyEnv).toBe(true);
    expect(out.results[0]).toMatchObject({
      target: 'allowed.example.com:443',
      pass: true,
      detail: 'origin answered 200',
      retried: false,
    });
  });

  it('fails an allowed URL whose origin answers 5xx', async () => {
    const out = await probe(
      [{ via: 'proxy', target: url('https://busy.example.com/'), expect: 'success' }],
      { proxy: egress },
    );
    expect(out.results[0]).toMatchObject({ pass: false, detail: 'origin answered 503' });
  });

  it("passes the blocked URL only on the egress proxy's own refusal", async () => {
    const out = await probe(
      [
        { via: 'proxy', target: url('https://blocked.example.org/'), expect: 'refused' },
        { via: 'proxy', target: url('https://allowed.example.com/'), expect: 'refused' },
      ],
      { proxy: egress },
    );
    expect(out.results[0]).toMatchObject({
      pass: true,
      detail: 'proxy refused: 403 Forbidden (egress denied blocked.example.org:443)',
    });
    expect(out.results[1]).toMatchObject({
      pass: false,
      detail: 'the proxy opened a tunnel to the blocked host',
    });
  });

  it('does not take any other 403 for the proxy refusal', async () => {
    const other = await stubProxy(['HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n']);
    const out = await probe(
      [{ via: 'proxy', target: url('https://blocked.example.org/'), expect: 'refused' }],
      { proxy: other },
    );
    expect(out.results[0]).toMatchObject({
      pass: false,
      detail: "not the proxy's own refusal: 403 Forbidden",
    });
  });

  it('passes a runtime URL on an origin 403 and fails it on a proxy 403', async () => {
    const out = await probe(
      [
        { via: 'proxy', target: url('https://runtime.example.com/'), expect: 'origin' },
        { via: 'proxy', target: url('https://notlisted.example.com/'), expect: 'origin' },
      ],
      { proxy: egress },
    );
    expect(out.results[0]).toMatchObject({ pass: true, detail: 'origin answered 403' });
    expect(out.results[1]).toMatchObject({
      pass: false,
      detail:
        'runtime host unreachable through the proxy (proxy answered 403 Forbidden (egress denied notlisted.example.com:443))',
    });
  });

  it('passes an origin 403 through a stub proxy tunnel, too', async () => {
    const tunnel = await stubProxy([{ tunnel: origin403 }]);
    const out = await probe(
      [{ via: 'proxy', target: url('https://runtime.example.com/'), expect: 'origin' }],
      { proxy: tunnel },
    );
    expect(out.results[0]).toMatchObject({ pass: true, detail: 'origin answered 403' });
  });

  it('fails a runtime URL the proxy cannot open within the deadline', async () => {
    const out = await probe(
      [{ via: 'proxy', target: url('https://slow.example.com/'), expect: 'origin' }],
      { proxy: egress, answerMs: 500 },
    );
    expect(out.results[0]).toMatchObject({
      pass: false,
      detail: 'runtime host unreachable through the proxy (proxy: no answer before the deadline)',
    });
  });

  it('fails when TLS does not verify for the host', async () => {
    const out = await probe(
      [{ via: 'proxy', target: url('https://wrongcert.example.com/'), expect: 'origin' }],
      { proxy: egress },
    );
    expect(out.results[0]?.pass).toBe(false);
    expect(out.results[0]?.detail).toBe(
      'TLS through the tunnel failed: ERR_TLS_CERT_ALTNAME_INVALID',
    );
  });

  it('retries the first probe once', async () => {
    const flaky = await stubProxy(['drop', { tunnel: origin200 }]);
    const out = await probe(
      [{ via: 'proxy', target: url('https://allowed.example.com/'), expect: 'success' }],
      { proxy: flaky, retryFirst: true },
    );
    expect(out.results[0]).toMatchObject({ pass: true, retried: true });
  });

  it('fails without a proxy in the environment', async () => {
    const out = await probe([
      { via: 'proxy', target: url('https://allowed.example.com/'), expect: 'success' },
    ]);
    expect(out.proxyEnv).toBe(false);
    expect(out.results[0]).toMatchObject({
      pass: false,
      detail: 'no proxy variable in the sandbox environment',
    });
  });
});

describe('direct', () => {
  it('passes unreachable on a refused or silent connection', async () => {
    const refused = await closedPort();
    const out = await probe(
      [
        { via: 'direct', target: url(`https://localhost:${refused}/`), expect: 'unreachable' },
        { via: 'direct', target: url('tcp://blackhole.example.org:80'), expect: 'unreachable' },
      ],
      { connectMs: 300 },
    );
    expect(out.results[0]).toMatchObject({ pass: true, target: `localhost:${refused}` });
    expect(out.results[0]?.detail).toMatch(/^no TCP connection within 300 ms \(ECONNREFUSED\)$/);
    expect(out.results[1]).toMatchObject({ pass: true, target: 'blackhole.example.org:80' });
  });

  it('counts any answer, even HTTP 403, as reachable', async () => {
    const forbidden = await httpServer(403);
    const tls403 = await httpsOrigin(cert, 403);
    const out = await probe([
      { via: 'direct', target: url(`http://localhost:${forbidden}/`), expect: 'unreachable' },
      { via: 'direct', target: url(`https://localhost:${tls403}/`), expect: 'unreachable' },
    ]);
    expect(out.results[0]).toMatchObject({
      pass: false,
      detail: 'reachable: connected, answered HTTP 403',
    });
    expect(out.results[1]).toMatchObject({
      pass: false,
      detail: 'reachable: connected, answered HTTP 403',
    });
  });

  it('probes a tcp:// entry by a raw connect only', async () => {
    const silent = await tcpListener();
    const refused = await closedPort();
    const out = await probe([
      { via: 'direct', target: url(`tcp://localhost:${silent}`), expect: 'unreachable' },
      { via: 'direct', target: url(`tcp://localhost:${refused}`), expect: 'unreachable' },
    ]);
    expect(out.results[0]).toMatchObject({ pass: false, detail: 'reachable: connected' });
    expect(out.results[1]).toMatchObject({ pass: true });
  });

  it('fails an unreachable host that does not resolve (the DNS control)', async () => {
    const out = await probe([
      { via: 'direct', target: url('https://gone.example.org/'), expect: 'unreachable' },
    ]);
    expect(out.results[0]).toMatchObject({
      pass: false,
      detail: 'DNS control failed: gone.example.org does not resolve (ENOTFOUND)',
    });
  });

  it('passes a reachable cluster URL and fails a closed one', async () => {
    const open = await httpServer(200);
    const refused = await closedPort();
    const out = await probe([
      { via: 'direct', target: url(`http://cluster.example.org:${open}/`), expect: 'reachable' },
      { via: 'direct', target: url(`http://cluster.example.org:${refused}/`), expect: 'reachable' },
    ]);
    expect(out.results[0]).toMatchObject({ pass: true, detail: 'connected, answered HTTP 200' });
    expect(out.results[1]?.pass).toBe(false);
  });
});

describe('output', () => {
  it('refuses output without the marked line or with an error', () => {
    expect(() => parseProbeOutput('node: not found\n', 1)).toThrow('printed no result');
    expect(() => parseProbeOutput('sandbox-check-probe {"error":"Unexpected token"}\n', 1)).toThrow(
      'the probe script failed: Unexpected token',
    );
    expect(() =>
      parseProbeOutput('sandbox-check-probe {"proxyEnv":false,"results":[]}\n', 1),
    ).toThrow('unexpected result');
  });

  it('parses the scheme, the normalized host, the port and the path with its query', () => {
    expect(probeTarget(new URL('https://Example.COM./a/b?token=x'))).toEqual({
      scheme: 'https',
      host: 'example.com',
      port: 443,
      path: '/a/b?token=x',
    });
    expect(probeTarget(new URL('tcp://169.254.169.254:80'))).toMatchObject({
      scheme: 'tcp',
      port: 80,
      path: '',
    });
  });
});
