/**
 * The `registry-proxy` role: a pull-only TLS proxy for one private
 * registry, so that sandboxes pull private images without any registry
 * credential (registry/server.ts). Settings in registry/config.ts.
 *
 *   support-agent registry-proxy                            serve
 *   support-agent admin-cli config-check --role registry-proxy   check the settings and files
 *
 * A refused configuration exits 1 with `registry-proxy startup refused:
 * <reason>` (`config-check: registry-proxy configuration refused: <reason>`).
 * At startup, and once a day, it logs the leaf certificate's expiry; under
 * 30 days left the line is `tls-leaf-expiring`.
 */

import { parseArgs } from 'node:util';
import {
  LEAF_WARNING_DAYS,
  leafDaysLeft,
  registryProxyConfigFromEnv,
  type RegistryProxyConfig,
} from './registry/config.js';
import { createRegistryProxy } from './registry/server.js';

const DAY_MS = 86_400_000;

function log(line: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...line }));
}

function logLeaf(config: RegistryProxyConfig): void {
  const daysLeft = leafDaysLeft(config.leaf, new Date());
  log({
    event: daysLeft < LEAF_WARNING_DAYS ? 'tls-leaf-expiring' : 'tls-leaf',
    host: config.host,
    notAfter: config.leaf.notAfter.toISOString(),
    daysLeft,
  });
}

function main(): void {
  const { values } = parseArgs({
    options: {
      role: { type: 'string' },
      offline: { type: 'boolean' },
      'config-check': { type: 'boolean' },
    },
  });
  const check = values.role === 'registry-proxy' || values['config-check'] === true;
  if (!check && (values.role !== undefined || values.offline !== undefined))
    throw new Error('invalid registry-proxy command');
  let config: RegistryProxyConfig;
  try {
    config = registryProxyConfigFromEnv((name) => process.env[name]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'invalid configuration';
    console.error(
      check
        ? `config-check: registry-proxy configuration refused: ${reason}`
        : `registry-proxy startup refused: ${reason}`,
    );
    process.exitCode = 1;
    return;
  }
  if (check) {
    const daysLeft = leafDaysLeft(config.leaf, new Date());
    console.log(
      `config-check: registry-proxy configuration accepted (leaf valid until ${config.leaf.notAfter.toISOString()}, ${daysLeft} days)`,
    );
    if (daysLeft < LEAF_WARNING_DAYS)
      console.log(`config-check: warning: the leaf certificate expires in ${daysLeft} days`);
    return;
  }
  const proxy = createRegistryProxy({ config, log });
  logLeaf(config);
  setInterval(() => logLeaf(config), DAY_MS).unref();
  proxy.server.listen(config.port, '0.0.0.0', () =>
    log({
      event: 'listening',
      port: config.port,
      host: config.host,
      prefixes: config.prefixes.map((segments) => segments.join('/')),
      realm: `${config.realm.host}${config.realm.pathname}`,
      service: config.service,
      redirectHosts: [...config.redirectHosts].sort(),
    }),
  );
  const stop = (signal: string): void => {
    log({ event: 'stopping', signal });
    void proxy.close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1]?.endsWith('/registry-proxy.js')) {
  try {
    main();
  } catch (error) {
    console.error(
      `registry-proxy refused: ${error instanceof Error ? error.message : 'invalid command'}`,
    );
    process.exitCode = 1;
  }
}
