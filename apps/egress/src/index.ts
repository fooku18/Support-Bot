/**
 * Egress proxy entry point. Listens for CONNECT
 * on EGRESS_PROXY_PORT (default 3128) on every container interface and serves
 * /healthz and /metrics on the loopback status port EGRESS_STATUS_PORT
 * (default 3129) for the Compose healthcheck. The policy
 * comes from the process environment only (the same instance env file as the
 * other services); it is logged at start, without secrets (host names and
 * subnets only). EGRESS_MODE=sandbox selects the sandbox allowlist instead of
 * the subnet policy (config.ts), with its tunnel limits per client and in
 * total; a refused configuration exits 1 with
 * `egress startup refused: <reason>` on stderr.
 */

import http from 'node:http';
import { egressConfigFromEnv, positiveIntOr, type EgressConfig } from './config.js';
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
    ...(config.mode === 'sandbox'
      ? { maxTunnelsPerClient: config.tunnels.perClient, maxTunnels: config.tunnels.total }
      : {}),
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
        maxTunnelsPerClient: config.tunnels.perClient,
        maxTunnels: config.tunnels.total,
        buildHosts: hosts('build'),
        runtimeHosts: hosts('runtime'),
        passthrough: Object.fromEntries(
          [...config.policy.passthrough]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([host, to]) => [host, `${to.host}:${to.port}`]),
        ),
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
    void proxy.close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main();
