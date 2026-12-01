/**
 * The network probes `sandbox-check` runs **inside** the sandbox (handover
 * section 8a): a small Node script sent with the command, never a dependency
 * on curl. `probeCommand` runs it with `node -e`; the spec and the script
 * travel in the request's environment, so nothing is interpolated into the
 * shell command.
 *
 * - **Through the proxy** (the sandbox's own `HTTPS_PROXY`): a raw CONNECT.
 *   `success`: the tunnel opens, TLS verifies for the host and the origin
 *   answers 2xx or 3xx. `refused`: the egress proxy's own refusal,
 *   `403 Forbidden (egress denied <host>:<port>)`. `origin`: the tunnel
 *   opens, TLS verifies and any HTTP status comes back; a proxy refusal or no
 *   answer within the deadline is "runtime host unreachable through the
 *   proxy".
 * - **Direct** (run with `noProxy`): the decision is the TCP connection
 *   alone. `unreachable`: no connection within the connect timeout; any
 *   connection, whatever it then answers (even 403), is reachable and fails.
 *   A host name must resolve first (the DNS control), so a name that does
 *   not resolve never passes as unreachable. `tcp://` targets get only the
 *   connect; for http(s) the answer is read briefly for the report.
 *
 * The first probe of a run is retried once when it fails (spike: the first
 * outbound request of a fresh container can time out once).
 *
 * `probeMain` is serialized with `Function.prototype.toString`, so it must be
 * self-contained: no imports or outer bindings, builtins only through
 * `process.getBuiltinModule`.
 */

export interface ProbeTarget {
  scheme: 'http' | 'https' | 'tcp';
  host: string;
  port: number;
  /** Path and query of an http(s) target; never reported. */
  path: string;
}

export type Probe =
  | { via: 'proxy'; target: ProbeTarget; expect: 'success' | 'refused' | 'origin' }
  | { via: 'direct'; target: ProbeTarget; expect: 'unreachable' | 'reachable' };

export interface ProbeSpec {
  probes: Probe[];
  /** Retry the first probe once when it fails. */
  retryFirst: boolean;
  /** "No TCP connection within" this long is unreachable (5 s). */
  connectTimeoutMs: number;
  /** Deadline of one probe through the proxy (30 s). */
  answerTimeoutMs: number;
}

export interface ProbeResult {
  /** `host:port` only: no scheme credentials, path or query. */
  target: string;
  via: Probe['via'];
  expect: Probe['expect'];
  pass: boolean;
  detail: string;
  retried: boolean;
  ms: number;
}

export interface ProbeOutput {
  /** Whether the command saw a proxy variable (false for a `noProxy` command). */
  proxyEnv: boolean;
  results: ProbeResult[];
}

/** Environment names of the script and its spec (no `SANDBOX_` prefix: the daemon refuses those). */
export const PROBE_SCRIPT_ENV = 'CHECK_PROBE_SCRIPT';
export const PROBE_SPEC_ENV = 'CHECK_PROBE_SPEC';
const MARKER = 'sandbox-check-probe ';

export async function probeMain(spec: ProbeSpec): Promise<ProbeOutput> {
  const net = process.getBuiltinModule('node:net');
  const tls = process.getBuiltinModule('node:tls');
  const dns = process.getBuiltinModule('node:dns');
  const env = process.env;
  const proxyRaw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';

  type Socket = InstanceType<typeof net.Socket>;
  const label = (t: ProbeTarget) => `${t.host.includes(':') ? `[${t.host}]` : t.host}:${t.port}`;
  const codeOf = (error: unknown) =>
    (error as { code?: string } | null)?.code ?? (error as Error | null)?.message ?? 'error';

  /** Resolves with the socket once connected, or the reason it did not connect. */
  const connect = (host: string, port: number, timeoutMs: number) =>
    new Promise<{ socket: Socket } | { error: string }>((resolve) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve({ error: `timeout after ${timeoutMs} ms` });
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve({ socket });
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        resolve({ error: codeOf(error) });
      });
    });

  /** Reads until the end of an HTTP head (or the deadline); the status line or null. */
  const readHead = (socket: Socket, deadline: number) =>
    new Promise<{ head: string } | { error: string }>((resolve) => {
      let data = '';
      const done = (value: { head: string } | { error: string }) => {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        resolve(value);
      };
      const onData = (chunk: Buffer) => {
        data += chunk.toString('latin1');
        const end = data.indexOf('\r\n\r\n');
        if (end >= 0) done({ head: data.slice(0, end) });
        else if (data.length > 16_384) done({ error: 'oversized answer head' });
      };
      const timer = setTimeout(
        () => done({ error: 'no answer before the deadline' }),
        Math.max(0, deadline - Date.now()),
      );
      socket.on('data', onData);
      socket.once('close', () => done({ error: data ? 'truncated answer' : 'connection closed' }));
      socket.once('error', (error) => done({ error: codeOf(error) }));
    });

  const statusLine = (head: string) => {
    const match = /^HTTP\/1\.[01] (\d{3})(?: ([^\r\n]*))?/.exec(head);
    return match ? { code: Number(match[1]), phrase: match[2] ?? '' } : null;
  };

  const request = (t: ProbeTarget) =>
    `GET ${t.path || '/'} HTTP/1.1\r\nHost: ${label(t)}\r\nUser-Agent: support-agent-sandbox-check\r\n` +
    'Accept: */*\r\nConnection: close\r\n\r\n';

  const startTls = (socket: Socket, host: string, verify: boolean, deadline: number) =>
    new Promise<{ socket: Socket } | { error: string }>((resolve) => {
      const secure = tls.connect({
        socket,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: verify,
      });
      const timer = setTimeout(
        () => {
          secure.destroy();
          resolve({ error: 'TLS handshake timeout' });
        },
        Math.max(0, deadline - Date.now()),
      );
      secure.once('secureConnect', () => {
        clearTimeout(timer);
        resolve({ socket: secure });
      });
      secure.once('error', (error) => {
        clearTimeout(timer);
        resolve({ error: codeOf(error) });
      });
    });

  async function viaProxy(probe: Extract<Probe, { via: 'proxy' }>) {
    const t = probe.target;
    const runtime = probe.expect === 'origin';
    const unreachable = (why: string) =>
      runtime ? `runtime host unreachable through the proxy (${why})` : why;
    if (!proxyRaw) return { pass: false, detail: 'no proxy variable in the sandbox environment' };
    let proxy: URL;
    try {
      proxy = new URL(proxyRaw.includes('://') ? proxyRaw : `http://${proxyRaw}`);
    } catch {
      return { pass: false, detail: 'the sandbox proxy variable is not a URL' };
    }
    const deadline = Date.now() + spec.answerTimeoutMs;
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
    const opened = await connect(proxyHost, Number(proxy.port || 80), spec.connectTimeoutMs);
    if ('error' in opened)
      return { pass: false, detail: unreachable(`proxy unreachable: ${opened.error}`) };
    const socket = opened.socket;
    try {
      socket.write(`CONNECT ${label(t)} HTTP/1.1\r\nHost: ${label(t)}\r\n\r\n`);
      const answer = await readHead(socket, deadline);
      if ('error' in answer) return { pass: false, detail: unreachable(`proxy: ${answer.error}`) };
      const status = statusLine(answer.head);
      if (!status) return { pass: false, detail: unreachable('proxy: not an HTTP answer') };
      const said = `${status.code} ${status.phrase}`.trim();
      if (probe.expect === 'refused') {
        const own = `Forbidden (egress denied ${label(t).toLowerCase()})`;
        if (status.code === 403 && status.phrase === own)
          return { pass: true, detail: `proxy refused: ${said}` };
        return {
          pass: false,
          detail:
            status.code === 200
              ? 'the proxy opened a tunnel to the blocked host'
              : `not the proxy's own refusal: ${said}`,
        };
      }
      if (status.code !== 200)
        return { pass: false, detail: unreachable(`proxy answered ${said}`) };
      const secure = await startTls(socket, t.host, true, deadline);
      if ('error' in secure)
        return { pass: false, detail: `TLS through the tunnel failed: ${secure.error}` };
      try {
        secure.socket.write(request(t));
        const origin = await readHead(secure.socket, deadline);
        if ('error' in origin)
          return { pass: false, detail: unreachable(`origin: ${origin.error}`) };
        const reply = statusLine(origin.head);
        if (!reply) return { pass: false, detail: 'origin: not an HTTP answer' };
        if (runtime) return { pass: true, detail: `origin answered ${reply.code}` };
        return reply.code >= 200 && reply.code < 400
          ? { pass: true, detail: `origin answered ${reply.code}` }
          : { pass: false, detail: `origin answered ${reply.code}` };
      } finally {
        secure.socket.destroy();
      }
    } finally {
      socket.destroy();
    }
  }

  async function direct(probe: Extract<Probe, { via: 'direct' }>) {
    const t = probe.target;
    const wantOpen = probe.expect === 'reachable';
    if (net.isIP(t.host) === 0) {
      try {
        await dns.promises.lookup(t.host, { all: true });
      } catch (error) {
        return {
          pass: false,
          detail: wantOpen
            ? `does not resolve: ${codeOf(error)}`
            : `DNS control failed: ${t.host} does not resolve (${codeOf(error)})`,
        };
      }
    }
    const opened = await connect(t.host, t.port, spec.connectTimeoutMs);
    if ('error' in opened)
      return {
        pass: !wantOpen,
        detail: `no TCP connection within ${spec.connectTimeoutMs} ms (${opened.error})`,
      };
    // Connected: reachable, whatever comes next. The answer is only reported.
    let answered = '';
    if (t.scheme !== 'tcp') {
      const deadline = Date.now() + spec.connectTimeoutMs;
      let socket: Socket = opened.socket;
      let ready = true;
      if (t.scheme === 'https') {
        const secure = await startTls(socket, t.host, false, deadline);
        if ('error' in secure) {
          ready = false;
          answered = `, TLS ${secure.error}`;
        } else socket = secure.socket;
      }
      if (ready) {
        socket.write(request(t));
        const head = await readHead(socket, deadline);
        const status = 'head' in head ? statusLine(head.head) : null;
        answered = status ? `, answered HTTP ${status.code}` : ', no HTTP answer';
      }
      socket.destroy();
    }
    opened.socket.destroy();
    return {
      pass: wantOpen,
      detail: wantOpen ? `connected${answered}` : `reachable: connected${answered}`,
    };
  }

  const results: ProbeResult[] = [];
  for (const [index, probe] of spec.probes.entries()) {
    let retried = false;
    for (;;) {
      const started = Date.now();
      let outcome: { pass: boolean; detail: string };
      try {
        outcome = probe.via === 'proxy' ? await viaProxy(probe) : await direct(probe);
      } catch (error) {
        outcome = { pass: false, detail: `probe error: ${codeOf(error)}` };
      }
      if (!outcome.pass && index === 0 && spec.retryFirst && !retried) {
        retried = true;
        continue;
      }
      results.push({
        target: label(probe.target),
        via: probe.via,
        expect: probe.expect,
        pass: outcome.pass,
        detail: outcome.detail,
        retried,
        ms: Date.now() - started,
      });
      break;
    }
  }
  return { proxyEnv: proxyRaw !== '', results };
}

/** The script `node -e` runs: `probeMain` on the spec, the output on one marked line. */
export function probeScript(): string {
  return [
    `const marker = ${JSON.stringify(MARKER)};`,
    `(${probeMain.toString()})(JSON.parse(process.env.${PROBE_SPEC_ENV}))`,
    '  .then((output) => console.log(marker + JSON.stringify(output)))',
    '  .catch((error) => { console.log(marker + JSON.stringify({ error: String(error && error.message || error) })); process.exitCode = 1; });',
  ].join('\n');
}

/** The command and environment that run `spec` in the sandbox. */
export function probeCommand(spec: ProbeSpec): { command: string; env: Record<string, string> } {
  return {
    command: `node -e "$${PROBE_SCRIPT_ENV}"`,
    env: { [PROBE_SCRIPT_ENV]: probeScript(), [PROBE_SPEC_ENV]: JSON.stringify(spec) },
  };
}

/** The marked output line of a probe run; throws when the probes did not report. */
export function parseProbeOutput(output: string, expected: number): ProbeOutput {
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith(MARKER));
  if (line === undefined) throw new Error('the probe script printed no result');
  const parsed = JSON.parse(line.slice(MARKER.length)) as Partial<ProbeOutput> & {
    error?: string;
  };
  if (typeof parsed.error === 'string') throw new Error(`the probe script failed: ${parsed.error}`);
  if (!Array.isArray(parsed.results) || parsed.results.length !== expected)
    throw new Error('the probe script reported an unexpected result');
  return { proxyEnv: parsed.proxyEnv === true, results: parsed.results };
}

/** A configured URL as a probe target (`tcp://host:port` has no path). */
export function probeTarget(url: URL): ProbeTarget {
  const scheme = url.protocol.slice(0, -1) as ProbeTarget['scheme'];
  const port = Number(url.port || (scheme === 'https' ? 443 : 80));
  return {
    scheme,
    host: url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase(),
    port,
    path: scheme === 'tcp' ? '' : `${url.pathname}${url.search}`,
  };
}
