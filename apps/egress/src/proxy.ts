/**
 * CONNECT-only HTTP proxy. A client sends `CONNECT host:port`; the proxy
 * decides by the client's source network and the policy, resolves the host
 * itself (clients on internal networks have no external DNS), connects to the
 * target and pipes bytes both ways. It never parses the tunnelled bytes and
 * never sees credentials: TLS stays end to end. Any other request method is
 * refused.
 *
 * Every tunnel logs one structured line when it opens (source, host, port,
 * mode) and one when it ends (plus bytes, duration and why); denials are
 * logged and counted per source.
 *
 * With a sandbox policy (EGRESS_MODE=sandbox) every client is the source
 * `sandbox`, and its tunnels are limited per client address (one sandbox
 * pod) and in total. Each CONNECT logs its policy decision once: `allowed` with the
 * list that admitted the host, or `denied` with the reason; the later lines
 * of an admitted CONNECT carry the list too. Refusals name the target in the
 * status line and in a plain-text body, so a sandbox tool's output can name
 * the blocked host. Plain HTTP is refused (405) and logged with its host and
 * port only, never its path or query: forwarding it would mean reading the
 * requests, and only port 443 is admitted anyway. Admitted hosts may resolve
 * to cluster-private addresses (a runtime host can be an in-cluster ingress);
 * only local interfaces and cloud metadata addresses are refused.
 *
 * A host with a passthrough (EGRESS_CONNECT_PASSTHROUGH) is admitted like any
 * other, then spliced to its configured upstream instead of its own
 * addresses; its lines carry `via: "<upstream>:<port>"`. An upstream that
 * does not resolve or answer fails the CONNECT with 502: the proxy never
 * falls back to the host's own addresses.
 *
 * In sandbox mode an admitted host's `allowed` line is its policy decision
 * only: a later capacity, DNS, address or upstream failure adds a `denied`
 * line for the same CONNECT.
 *
 * With an allowlist policy (EGRESS_MODE=allowlist) every client is the source
 * `allowlist` and is treated like a sandbox client: the same tunnel limits,
 * named refusals, plain HTTP refused, and the same address check
 * (cluster-private addresses such as an internal gateway pass; loopback,
 * link-local and metadata addresses do not). Each CONNECT ends in exactly one
 * terminal line: `allowed` once the upstream connection is open (followed by
 * `open`), or `denied` when any check fails, the policy's or a later one. A
 * client that hangs up before then gets neither. Its lines carry no list and
 * never a passthrough. A malformed target
 * is logged without its host unless the host holds only host-name and
 * address characters, so a CONNECT line cannot put a path, query or payload
 * into the log.
 */

import { refusedModelAddress } from './generated/model-address.js';
import http from 'node:http';
import net, { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { DEFAULT_TUNNELS_PER_CLIENT, DEFAULT_TUNNELS_TOTAL } from './config.js';
import { isPrivateAddress, normalizeAddress } from './net.js';
import {
  decide,
  decideAllowlist,
  decideSandbox,
  normalizeHost,
  sourceOf,
  type AllowlistPolicy,
  type Policy,
  type SandboxList,
  type SandboxPolicy,
  type Source,
} from './policy.js';

export interface Resolver {
  (host: string): Promise<string[]>;
}

export interface Dialer {
  (address: string, port: number, timeoutMs: number): Promise<net.Socket>;
}

/** Every client of a sandbox or allowlist proxy counts as this one source. */
export type ProxySource = Source | 'sandbox' | 'allowlist';

export interface ProxyOptions {
  policy: Policy | SandboxPolicy | AllowlistPolicy;
  /** Host name to addresses (default: dns.lookup, all addresses). */
  resolve?: Resolver;
  /** Opens the upstream connection (default: net.connect with a timeout). */
  dial?: Dialer;
  connectTimeoutMs?: number;
  /** Both directions idle for this long ends the tunnel (default 10 min). */
  idleTimeoutMs?: number;
  /** Subnet mode: concurrent tunnels admitted per source (default 256). */
  maxTunnelsPerSource?: number;
  maxTunnelsPerClient?: number;
  maxTunnels?: number;
  clientOf?: (socket: net.Socket) => string;
  /** Delay before the single retry of an EAI_AGAIN lookup (default 300 ms). */
  resolveRetryMs?: number;
  log?: (line: Record<string, unknown>) => void;
}

/** Counters per source: the subnet sources, or `sandbox` or `allowlist` alone in those modes. */
export interface ProxyStats {
  active: Partial<Record<ProxySource, number>>;
  tunnels: Partial<Record<ProxySource, number>>;
  denied: Partial<Record<ProxySource, number>>;
  clients?: Record<string, number>;
}

export interface ProxyServer {
  server: http.Server;
  stats(): ProxyStats;
  close(): Promise<void>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const REFUSAL_FLUSH_TIMEOUT_MS = 1_000;
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TUNNELS = 256;
/** One retry after this delay when the resolver answers EAI_AGAIN. */
const DEFAULT_RESOLVE_RETRY_MS = 300;

const SUBNET_SOURCES: readonly ProxySource[] = ['frontend', 'tools', 'web', 'unknown'];

function counters(sources: readonly ProxySource[]): Partial<Record<ProxySource, number>> {
  return Object.fromEntries(sources.map((source) => [source, 0]));
}

type AnyPolicy = Policy | SandboxPolicy | AllowlistPolicy;

function isSandboxPolicy(policy: AnyPolicy): policy is SandboxPolicy {
  return 'mode' in policy && policy.mode === 'sandbox';
}

function isAllowlistPolicy(policy: AnyPolicy): policy is AllowlistPolicy {
  return 'mode' in policy && policy.mode === 'allowlist';
}

/** A host for the log: only when it holds host-name and address characters alone. */
function loggedHost(host: string): { host?: string } {
  return /^[a-z0-9.:[\]-]{1,260}$/.test(host) ? { host } : {};
}

/** A host as echoed to the client: host-name and address characters only. */
function echoed(host: string): string {
  return host.replace(/[^a-z0-9.:[\]-]/gi, '?').slice(0, 260);
}

const REFUSALS: Record<string, string> = {
  host: 'the host is not on the sandbox egress allowlist',
  port: 'only port 443 is allowed',
  malformed: 'not a host name',
  'private-address': 'the host resolves to a refused address',
  unresolved: 'the host does not resolve',
  upstream: 'the host is unreachable',
  limit: 'too many open tunnels from this sandbox',
  'limit-total': 'too many open tunnels in total',
};

const ALLOWLIST_REFUSALS: Record<string, string> = {
  ...REFUSALS,
  host: 'the host is not on the egress allowlist',
  limit: 'too many open tunnels from this client',
};

/**
 * The target and why it was refused, for the client (status line and body):
 * `denied` for the policy's 403, `failed` for an admitted target that could
 * not be reached (502, 503, 504).
 */
function namedRefusal(
  refusals: Record<string, string>,
  status: number,
  detail: Record<string, unknown>,
): { phrase: string; body: string } | null {
  if (typeof detail.host !== 'string' || typeof detail.port !== 'number') return null;
  const target = `${echoed(detail.host)}:${detail.port}`;
  const reason = refusals[String(detail.reason)] ?? 'refused';
  const verb = status === 403 ? 'denied' : 'failed';
  return { phrase: `egress ${verb} ${target}`, body: `egress ${verb}: ${target}: ${reason}\n` };
}

export const defaultResolver: Resolver = async (host) => {
  const answers = await lookup(host, { all: true });
  return answers.map((a) => a.address);
};

export const defaultDialer: Dialer = (address, port, timeoutMs) =>
  new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const timer = setTimeout(() => {
      socket.destroy(new Error('connect timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

/** The resolver error code for the `unresolved` log line, `empty` when no address came back. */
export function lookupErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'error';
}

/** `host:port` or `[v6]:port` as sent in the CONNECT request line. */
export function parseTarget(url: string | undefined): { host: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:\s/\\]+)):(\d{1,5})$/.exec(url ?? '');
  if (match === null) return null;
  const host = match[1] ?? match[2] ?? '';
  const port = Number.parseInt(match[3] ?? '', 10);
  if (host.length === 0 || port < 1 || port > 65535) return null;
  return { host, port };
}

export function createProxyServer(options: ProxyOptions): ProxyServer {
  const resolve = options.resolve ?? defaultResolver;
  const dial = options.dial ?? defaultDialer;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxTunnels = options.maxTunnelsPerSource ?? DEFAULT_MAX_TUNNELS;
  const maxPerClient = options.maxTunnelsPerClient ?? DEFAULT_TUNNELS_PER_CLIENT;
  const maxTotal = options.maxTunnels ?? DEFAULT_TUNNELS_TOTAL;
  const clientOf =
    options.clientOf ?? ((socket: net.Socket) => normalizeAddress(socket.remoteAddress ?? ''));
  const resolveRetryMs = options.resolveRetryMs ?? DEFAULT_RESOLVE_RETRY_MS;
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  const policy = options.policy;
  const sandbox = isSandboxPolicy(policy) ? policy : null;
  const allowlist = isAllowlistPolicy(policy) ? policy : null;
  const subnet = sandbox === null && allowlist === null ? (policy as Policy) : null;
  // Sandbox and allowlist mode: one source for every client, per-client
  // limits, named refusals and the plain-HTTP refusal.
  const single: 'sandbox' | 'allowlist' | null =
    sandbox !== null ? 'sandbox' : allowlist !== null ? 'allowlist' : null;
  const refusals = allowlist !== null ? ALLOWLIST_REFUSALS : REFUSALS;
  const sources: readonly ProxySource[] = single !== null ? [single] : SUBNET_SOURCES;
  const stats: ProxyStats = {
    active: counters(sources),
    tunnels: counters(sources),
    denied: counters(sources),
  };
  const add = (counter: Partial<Record<ProxySource, number>>, source: ProxySource, n: number) => {
    counter[source] = (counter[source] ?? 0) + n;
  };
  const clients = new Map<string, number>();
  const hold = (source: ProxySource, client: string): void => {
    add(stats.active, source, 1);
    clients.set(client, (clients.get(client) ?? 0) + 1);
  };
  const release = (source: ProxySource, client: string): void => {
    add(stats.active, source, -1);
    const left = (clients.get(client) ?? 0) - 1;
    if (left > 0) clients.set(client, left);
    else clients.delete(client);
  };
  const overLimit = (source: ProxySource, client: string): 'limit' | 'limit-total' | null => {
    if (single === null) return (stats.active[source] ?? 0) >= maxTunnels ? 'limit' : null;
    if ((stats.active[source] ?? 0) >= maxTotal) return 'limit-total';
    return (clients.get(client) ?? 0) >= maxPerClient ? 'limit' : null;
  };
  const sockets = new Set<net.Socket>();

  const refuse = (
    socket: net.Socket,
    status: number,
    source: ProxySource,
    detail: Record<string, unknown>,
  ): void => {
    if (socket.destroyed) return;
    add(stats.denied, source, 1);
    log({ event: 'denied', status, source, ...detail });
    const named = single !== null ? namedRefusal(refusals, status, detail) : null;
    const statusLine = `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}`;
    const response =
      named === null
        ? `${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
        : `${statusLine} (${named.phrase})\r\n` +
          'Connection: close\r\nContent-Type: text/plain; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(named.body)}\r\n\r\n${named.body}`;

    // CONNECT leaves HTTP socket cleanup to us. Close both halves even
    // when the peer never ends its side or a write stalls.
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), REFUSAL_FLUSH_TIMEOUT_MS);
    socket.once('close', () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    socket.end(response, () => socket.destroy());
  };

  const server = http.createServer((req, res) => {
    if (single === null) {
      res.writeHead(405, { allow: 'CONNECT', connection: 'close', 'content-length': '0' });
      res.end();
      return;
    }
    // Plain HTTP through the sandbox or allowlist proxy: refused, and logged
    // with the host and port of an absolute-form target only, never its path
    // or query.
    let target: { host: string; port: number } | Record<string, never> = {};
    try {
      const url = new URL(req.url ?? '');
      if (url.protocol === 'http:' || url.protocol === 'https:')
        target = {
          host: normalizeHost(url.hostname),
          port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
        };
    } catch {
      // origin-form or garbage: nothing to name
    }
    add(stats.denied, single, 1);
    log({
      event: 'denied',
      status: 405,
      source: single,
      reason: 'plain-http',
      method: req.method,
      ...target,
      client: clientOf(req.socket),
    });
    const named = 'host' in target ? ` (${echoed(target.host)}:${target.port})` : '';
    const body = `egress denied: plain HTTP is not forwarded${named}; use HTTPS (CONNECT to port 443)\n`;
    res.writeHead(405, {
      allow: 'CONNECT',
      connection: 'close',
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
    });
    res.end(body);
  });
  server.keepAliveTimeout = 5_000;

  server.on('connect', (req, clientSocket: net.Socket, head: Buffer) => {
    const startedAt = Date.now();
    clientSocket.on('error', () => undefined);
    const clientAddress = clientOf(clientSocket);
    const source: ProxySource = subnet !== null ? sourceOf(subnet, clientAddress) : single!;
    const target = parseTarget(req.url);
    if (target === null) {
      refuse(clientSocket, 400, source, { reason: 'malformed', client: clientAddress });
      return;
    }
    const host = normalizeHost(target.host);
    const port = target.port;
    const decision =
      sandbox !== null
        ? decideSandbox(sandbox, host, port)
        : allowlist !== null
          ? decideAllowlist(allowlist, host, port)
          : decide(subnet!, sourceOf(subnet!, clientAddress), host, port);
    if (!decision.allow) {
      refuse(clientSocket, 403, source, {
        reason: decision.reason,
        ...(allowlist !== null && decision.reason === 'malformed' ? loggedHost(host) : { host }),
        port,
        client: clientAddress,
      });
      return;
    }
    const mode = 'mode' in decision ? decision.mode : 'pinned';
    const passthrough = sandbox?.passthrough.get(host);
    // Sandbox mode: the list that admitted the host (and the passthrough
    // upstream), on every later line.
    const listed: { list?: SandboxList; via?: string } = {
      ...('list' in decision ? { list: decision.list as SandboxList } : {}),
      ...(passthrough === undefined ? {} : { via: `${passthrough.host}:${passthrough.port}` }),
    };
    // Sandbox mode logs its policy decision here, before the address and
    // upstream checks; allowlist mode logs `allowed` only once the upstream
    // is open, so each of its CONNECTs ends in exactly one `allowed` or
    // `denied` line.
    if (sandbox !== null)
      log({ event: 'allowed', source, host, port, ...listed, client: clientAddress });
    const limit = overLimit(source, clientAddress);
    if (limit !== null) {
      refuse(clientSocket, 503, source, {
        reason: limit,
        host,
        port,
        ...listed,
        client: clientAddress,
      });
      return;
    }
    hold(source, clientAddress);
    let opened = false;
    void (async () => {
      // A temporary resolver failure (EAI_AGAIN, typical right after boot)
      // gets one short retry; the log names the code either way.
      let addresses: string[] = [];
      let code = 'empty';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          addresses =
            passthrough === undefined
              ? await resolve(host)
              : isIP(passthrough.host) !== 0
                ? [passthrough.host]
                : await resolve(passthrough.host);
          code = 'empty';
        } catch (err) {
          addresses = [];
          code = lookupErrorCode(err);
        }
        if (addresses.length > 0 || code !== 'EAI_AGAIN' || attempt > 0) break;
        await new Promise((r) => setTimeout(r, resolveRetryMs));
        if (clientSocket.destroyed) return;
      }
      if (addresses.length === 0) {
        refuse(clientSocket, 502, source, { reason: 'unresolved', code, host, port, ...listed });
        return;
      }
      if (
        (mode === 'public' && addresses.some(isPrivateAddress)) ||
        ((subnet === null || subnet.modelHosts.has(host)) && addresses.some(refusedModelAddress))
      ) {
        refuse(clientSocket, 403, source, { reason: 'private-address', host, port, ...listed });
        return;
      }
      let upstream: net.Socket | null = null;
      let lastError = 'connect failed';
      const dialPort = passthrough?.port ?? port;
      for (const address of addresses) {
        if (clientSocket.destroyed) return;
        try {
          upstream = await dial(address, dialPort, connectTimeoutMs);
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      if (upstream === null) {
        // A passthrough fails closed with 502 whatever the cause.
        const status = passthrough === undefined && lastError.includes('timeout') ? 504 : 502;
        refuse(clientSocket, status, source, {
          reason: 'upstream',
          host,
          port,
          ...listed,
        });
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      opened = true;
      add(stats.tunnels, source, 1);
      if (allowlist !== null) log({ event: 'allowed', source, host, port, client: clientAddress });
      // Long-lived tunnels (Socket Mode, keep-alive pools) end hours later;
      // the open line makes them visible while they run.
      log({ event: 'open', source, host, port, mode, ...listed });
      sockets.add(clientSocket);
      sockets.add(upstream);
      const established = upstream;
      let finished = false;
      const finish = (why: string): void => {
        if (finished) return;
        finished = true;
        release(source, clientAddress);
        sockets.delete(clientSocket);
        sockets.delete(established);
        log({
          event: 'tunnel',
          source,
          host,
          port,
          mode,
          ...listed,
          bytesIn: established.bytesRead,
          bytesOut: established.bytesWritten,
          ms: Date.now() - startedAt,
          end: why,
        });
        clientSocket.destroy();
        established.destroy();
      };
      established.on('error', () => finish('upstream-error'));
      established.on('close', () => finish('upstream-closed'));
      clientSocket.on('close', () => finish('client-closed'));
      clientSocket.setTimeout(idleTimeoutMs, () => finish('idle'));
      established.setTimeout(idleTimeoutMs, () => finish('idle'));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) established.write(head);
      clientSocket.pipe(established);
      established.pipe(clientSocket);
    })().finally(() => {
      if (!opened) release(source, clientAddress);
    });
  });

  return {
    server,
    stats: () => ({
      active: { ...stats.active },
      tunnels: { ...stats.tunnels },
      denied: { ...stats.denied },
      ...(single !== null ? { clients: Object.fromEntries(clients) } : {}),
    }),
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
