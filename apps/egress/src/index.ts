/**
 * Egress proxy entry point. Listens for CONNECT
 * on EGRESS_PROXY_PORT (default 3128) on every container interface, relays
 * the inbound forwards in EGRESS_FORWARDS (host-published ports to internal
 * services, e.g. 9880:native-answer:9879) and serves /healthz and /metrics on the
 * loopback status port EGRESS_STATUS_PORT (default 3129) for the Compose
 * healthcheck. The policy
 * comes from the process environment only (the same instance env file as the
 * other services); it is logged at start, without secrets (host names and
 * subnets only). EGRESS_MODE=sandbox selects the sandbox allowlist instead of
 * the subnet policy (config.ts); a refused configuration exits 1 with
 * `egress startup refused: <reason>` on stderr.
 */

import http from 'node:http';
import { egressConfigFromEnv, positiveIntOr, type EgressConfig } from './config.js';
import { parseForwards, startForwards, type Forwarder } from './forward.js';
import { createProxyServer } from './proxy.js';

function main(): void {
  const log = (line: Record<string, unknown>): void => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), ...line }));
  };
  let config: EgressConfig;
  try {
    config = egressConfigFromEnv((name) => process.env[name]);
  } catch (error) {
    console.error(
      `egress startup refused: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  const proxy = createProxyServer({
    policy: config.policy,
    log,
    idleTimeoutMs: positiveIntOr(process.env.EGRESS_IDLE_TIMEOUT_MS, 600_000, 2 ** 31 - 1),
  });
  const port = config.port;
  const statusPort = positiveIntOr(process.env.EGRESS_STATUS_PORT, 3129, 65535);

  const status = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    if (req.url === '/metrics') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(`${JSON.stringify(proxy.stats())}\n`);
      return;
    }
    res.writeHead(404).end();
  });

  // Inbound relays exist only in the subnet mode (sandbox mode refuses them).
  let forwarder: Promise<Forwarder> | null = null;
  if (config.mode === 'subnet') {
    const forwards = parseForwards(process.env.EGRESS_FORWARDS);
    for (const problem of forwards.problems) log({ event: 'config-problem', problem });
    forwarder = startForwards(forwards.forwards, { log, policy: config.policy });
    forwarder.catch((err: unknown) => {
      log({ event: 'forward-failed', error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
  }

  proxy.server.listen(port, '0.0.0.0', () => {
    if (config.mode === 'sandbox') {
      const hosts = (list: string) =>
        [...config.policy.hosts]
          .filter(([, l]) => l === list)
          .map(([host]) => host)
          .sort();
      log({
        event: 'listening',
        mode: 'sandbox',
        port,
        statusPort,
        buildHosts: hosts('build'),
        runtimeHosts: hosts('runtime'),
      });
      return;
    }
    const policy = config.policy;
    log({
      event: 'listening',
      port,
      statusPort,
      subnets: {
        frontend: policy.subnets.frontend !== null,
        tools: policy.subnets.tools !== null,
        web: policy.subnets.web !== null,
      },
      frontendHosts: [...policy.frontendHosts].sort(),
      toolsHosts: [...policy.toolsHosts].sort(),
      problems: policy.problems,
    });
  });
  status.listen(statusPort, '127.0.0.1');

  const stop = (signal: string): void => {
    log({ event: 'stopping', signal });
    status.close();
    void Promise.all([
      proxy.close(),
      forwarder?.then(
        (f) => f.close(),
        () => undefined,
      ),
    ]).then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main();
