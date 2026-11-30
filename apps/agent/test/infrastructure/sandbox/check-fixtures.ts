/**
 * Network and tool fixtures for the `sandbox-check` tests: a self-signed
 * certificate, origins, the real egress proxy in sandbox mode (its own 403
 * refusals) with the upstream resolution and dial injected, a minimal stub
 * CONNECT proxy for the cases the real one never produces, and a fake `bin`
 * directory whose `node` maps test host names (a DNS preload) and trusts the
 * test CA, and whose `docker` keeps its images on the "claim".
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sandboxPolicyFromEnv } from '../../../../egress/src/policy.js';
import { createProxyServer } from '../../../../egress/src/proxy.js';

const cleanups: Array<() => Promise<void> | void> = [];

/** Stops every fixture the test started. */
export async function cleanupFixtures(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function track(server: net.Server): Promise<number> {
  const open = new Set<net.Socket>();
  server.on('connection', (socket: net.Socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
  );
}

export interface Certificate {
  key: string;
  cert: string;
  /** PEM file of the certificate (the CA a client trusts). */
  file: string;
}

/** A self-signed certificate for `names` (openssl, as `runtime-image.sh` does). */
export function certificate(names: string[]): Certificate {
  const dir = tempDir('check-cert-');
  const key = path.join(dir, 'key.pem');
  const file = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=sandbox-check-test',
      '-addext',
      `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`,
      '-keyout',
      key,
      '-out',
      file,
    ],
    { stdio: 'ignore' },
  );
  return { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(file, 'utf8'), file };
}

/** An HTTPS origin answering `status` to everything; resolves its port. */
export function httpsOrigin(cert: Certificate, status: number): Promise<number> {
  return track(
    https.createServer({ key: cert.key, cert: cert.cert }, (_req, res) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(`status ${status}\n`);
    }),
  );
}

/** A plain HTTP server answering `status` (or `html` with 200). */
export function httpServer(status: number, html?: string): Promise<number> {
  return track(
    http.createServer((_req, res) => {
      res.writeHead(html ? 200 : status, { 'content-type': html ? 'text/html' : 'text/plain' });
      res.end(html ?? `status ${status}\n`);
    }),
  );
}

/** A raw TCP listener that accepts and says nothing. */
export function tcpListener(): Promise<number> {
  return track(net.createServer(() => undefined));
}

/** A port nothing listens on (bound once, then released). */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
  );
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * The egress proxy in sandbox mode with its real policy and refusals. The
 * admitted hosts "resolve" to a private address and are dialled to a local
 * port from `routes` (`hang`: the dial never completes).
 */
export async function egressProxy(options: {
  build: string[];
  runtime?: string[];
  routes: Record<string, number | 'hang'>;
}): Promise<string> {
  const env: Record<string, string> = {
    EXECUTOR_EGRESS_HOSTS: options.build.join(','),
    EXECUTOR_EGRESS_RUNTIME_HOSTS: (options.runtime ?? []).join(','),
  };
  const host = new Map<string, string>();
  Object.keys(options.routes).forEach((name, i) => host.set(`10.77.0.${i + 1}`, name));
  const proxy = createProxyServer({
    policy: sandboxPolicyFromEnv((name) => env[name]),
    log: () => undefined,
    connectTimeoutMs: 60_000,
    resolve: async (name) => {
      const entry = [...host.entries()].find(([, n]) => n === name);
      return entry ? [entry[0]] : [];
    },
    dial: (address, _port, timeoutMs) => {
      const route = options.routes[host.get(address) ?? ''];
      if (route === undefined || route === 'hang')
        return new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('connect timeout')), timeoutMs).unref(),
        );
      return new Promise((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port: route });
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    },
  });
  cleanups.push(() => proxy.close());
  return `http://127.0.0.1:${await track(proxy.server)}`;
}

/**
 * A stub CONNECT proxy: each CONNECT gets the next scripted answer (the
 * last one repeats). `drop` closes the connection, `tunnel` opens a tunnel
 * to a local port, a string is written as the whole answer.
 */
export async function stubProxy(script: Array<'drop' | { tunnel: number } | string>) {
  let n = 0;
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (_req, socket: net.Socket) => {
    const step = script[Math.min(n, script.length - 1)]!;
    n += 1;
    socket.on('error', () => undefined);
    if (step === 'drop') return void socket.destroy();
    if (typeof step === 'string') return void socket.end(step);
    const upstream = net.connect({ host: '127.0.0.1', port: step.tunnel }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  return `http://127.0.0.1:${await track(server)}`;
}

/**
 * The `docker` CLI as the check uses it, in bash: images (pull, build,
 * inspect, the sentinel run) and Compose projects (up, ps, down), kept in
 * `state` (a directory on the claim, so a resume keeps them and a close
 * loses them). Pulling an image whose name contains `missing` fails.
 */
function fakeDocker(state: string, sentinel: string): string {
  return `#!/bin/bash
state=${JSON.stringify(state)}
mkdir -p "$state/images" "$state/compose"
echo "$*" >> "$state/calls.log"
key() { printf '%s' "$1" | tr '/:@' '___'; }
touch "$state/images/$(key ${JSON.stringify(sentinel)})"
case "$1" in
  pull)
    case "$2" in *missing*) echo "Error response from daemon: manifest unknown" >&2; exit 1 ;; esac
    touch "$state/images/$(key "$2")"; echo "pulled $2" ;;
  build)
    shift; tag=
    while [ $# -gt 0 ]; do case "$1" in -t) tag=$2; shift ;; esac; shift; done
    cat > /dev/null
    touch "$state/images/$(key "$tag")"; echo "sha256:built" ;;
  image)
    [ "$2" = inspect ] && [ -e "$state/images/$(key "$3")" ] || { echo "No such image: $3" >&2; exit 1; } ;;
  run)
    shift; while [ "$1" = --rm ]; do shift; done
    [ "$1" = ${JSON.stringify(sentinel)} ] && [ "$2" = --exit ] && [ -e "$state/images/$(key "$1")" ] || exit 125 ;;
  compose)
    shift; project=; file=
    while [ $# -gt 0 ]; do
      case "$1" in
        -p) project=$2; shift ;;
        -f) file=$2; shift ;;
        up) grep -E '^  [a-z0-9-]+:$' "$file" | tr -d ' :' > "$state/compose/$project"; exit 0 ;;
        ps) [ -e "$state/compose/$project" ] && cat "$state/compose/$project"; exit 0 ;;
        down) rm -f "$state/compose/$project"; exit 0 ;;
      esac
      shift
    done
    exit 2 ;;
  *) echo "fake docker: unsupported $1" >&2; exit 2 ;;
esac
`;
}

/** Maps test host names: an address, or null for "does not resolve". */
export type DnsMap = Record<string, string | null>;

const DNS_PRELOAD = `
import dns from 'node:dns';
import fs from 'node:fs';
const map = JSON.parse(fs.readFileSync(new URL('./dns.json', import.meta.url), 'utf8'));
const hit = (host) => (Object.hasOwn(map, String(host).toLowerCase()) ? map[String(host).toLowerCase()] : undefined);
const notFound = (host) => Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND', hostname: host });
const answer = (address, all) => {
  const family = address.includes(':') ? 6 : 4;
  return all ? [{ address, family }] : { address, family };
};
const lookup = dns.lookup;
dns.lookup = function (host, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  const address = hit(host);
  if (address === undefined) return lookup.call(this, host, options, callback);
  if (address === null) return process.nextTick(callback, notFound(host));
  const result = answer(address, options && options.all);
  if (options && options.all) return process.nextTick(callback, null, result);
  process.nextTick(callback, null, result.address, result.family);
};
const promised = dns.promises.lookup;
dns.promises.lookup = async function (host, options) {
  const address = hit(host);
  if (address === undefined) return promised.call(this, host, options);
  if (address === null) throw notFound(host);
  return answer(address, options && options.all);
};
`;

/**
 * A `bin` directory for the sandbox's `PATH`: `node` (the real one, with the
 * DNS preload and the test CA) and, with `dockerState`, the fake `docker`.
 */
export function fakeBin(options: {
  dns: DnsMap;
  ca?: string;
  dockerState?: string;
  sentinel?: string;
}): string {
  const dir = tempDir('check-bin-');
  fs.writeFileSync(path.join(dir, 'dns.json'), JSON.stringify(options.dns));
  fs.writeFileSync(path.join(dir, 'dns-preload.mjs'), DNS_PRELOAD);
  const ca = options.ca ? `NODE_EXTRA_CA_CERTS=${JSON.stringify(options.ca)} ` : '';
  fs.writeFileSync(
    path.join(dir, 'node'),
    `#!/bin/sh\n${ca}exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(path.join(dir, 'dns-preload.mjs'))} "$@"\n`,
    { mode: 0o755 },
  );
  if (options.dockerState)
    fs.writeFileSync(
      path.join(dir, 'docker'),
      fakeDocker(options.dockerState, options.sentinel ?? 'support-agent/sentinel:1'),
      { mode: 0o755 },
    );
  return dir;
}

/** Runs `command` with bash and `env` only (as the daemon does); the output. */
export function runCommand(
  command: string,
  env: Record<string, string>,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}
