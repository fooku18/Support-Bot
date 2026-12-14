/**
 * The `mcp-egress` role: the dedicated CONNECT listener for remote MCP
 * servers (mcp-connect.ts). It admits only the hosts of the MCP servers the
 * admin service lists (mcp-hosts.ts), resolves them itself, checks every
 * address and dials a validated address on port 443.
 *
 * `MCP_EGRESS_MODE` selects how clients are restricted:
 *
 * - unset or `compose`: the Compose stack. `SUPPORT_AGENT_MCP_SUBNET` must
 *   be a private IPv4 subnet; the listener binds port 3128 on the one
 *   interface in it and admits clients from it only.
 * - `kubernetes`: the listener binds port 3128 on every interface and admits
 *   any client; a NetworkPolicy decides who may reach it.
 *   `SUPPORT_AGENT_MCP_SUBNET` refuses startup there, so a Compose setting
 *   never looks as if it restricted clients.
 *
 * Any other mode refuses startup. `admin-cli config-check --role mcp-egress`
 * runs the same rules without listening.
 */
import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';
import { parseCidr, cidrContains, type Cidr } from './net.js';
import { mcpConnectServer } from './mcp-connect.js';
import { mcpDestinationPolicy } from './mcp-destination.js';
import { McpHosts, mcpAdminConfig, MCP_HOST_REFRESH_MS } from './mcp-hosts.js';

export const MCP_EGRESS_PORT = 3128;

/** How the listener restricts its clients: a subnet (Compose) or a NetworkPolicy (Kubernetes). */
export type McpClients = { mode: 'compose'; subnet: Cidr } | { mode: 'kubernetes' };

function mcpClients(env: NodeJS.ProcessEnv): McpClients {
  const mode = env.MCP_EGRESS_MODE?.trim() || 'compose';
  const subnetSetting = env.SUPPORT_AGENT_MCP_SUBNET?.trim() ?? '';
  if (mode === 'kubernetes') {
    if (subnetSetting)
      throw new Error(
        'SUPPORT_AGENT_MCP_SUBNET is a Compose setting; MCP_EGRESS_MODE=kubernetes does not use it',
      );
    return { mode: 'kubernetes' };
  }
  if (mode !== 'compose') throw new Error('MCP_EGRESS_MODE must be compose, kubernetes or unset');
  const subnet = parseCidr(subnetSetting);
  const privateNetworks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
  if (
    !subnet ||
    !privateNetworks.some((s) => {
      const range = parseCidr(s)!;
      return subnet.prefix >= range.prefix && cidrContains(range, subnet.address.join('.'));
    })
  )
    throw new Error('SUPPORT_AGENT_MCP_SUBNET must be a private IPv4 subnet');
  return { mode: 'compose', subnet };
}

export function mcpEgressConfiguration(env: NodeJS.ProcessEnv) {
  const admin = mcpAdminConfig(env);
  const policy = mcpDestinationPolicy(env);
  const clients = mcpClients(env);
  return { admin, policy, clients };
}

/** The address to bind: the one private MCP interface (Compose) or every interface (Kubernetes). */
function listenAddress(clients: McpClients): string {
  if (clients.mode === 'kubernetes') return '0.0.0.0';
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i?.family === 'IPv4' && !i.internal && cidrContains(clients.subnet, i.address));
  if (ips.length !== 1) throw new Error('Exactly one private MCP interface is required');
  return ips[0]!.address;
}

function main() {
  const { values } = parseArgs({
    options: {
      role: { type: 'string' },
      offline: { type: 'boolean' },
      'config-check': { type: 'boolean' },
    },
  });
  const { admin, policy, clients } = mcpEgressConfiguration(process.env);
  if (values.role === 'mcp-egress' || values['config-check']) {
    console.log(`config-check: mcp-egress configuration accepted (${clients.mode} mode)`);
    return;
  }
  if (values.role || values.offline) throw new Error('invalid mcp-egress command');
  const address = listenAddress(clients);
  const hosts = new McpHosts(admin);
  const proxy = mcpConnectServer(clients.mode === 'compose' ? clients.subnet : null, hosts, policy);
  const refresh = async () => {
    await hosts.refresh();
    proxy.revoke();
  };
  void refresh();
  setInterval(() => void refresh(), MCP_HOST_REFRESH_MS).unref();
  proxy.server.listen(MCP_EGRESS_PORT, address, () => {
    console.log(
      JSON.stringify({ event: 'mcp-egress-listening', mode: clients.mode, port: MCP_EGRESS_PORT }),
    );
  });
  // As PID 1 in the runtime image, Node ignores SIGTERM without a handler.
  // The tunnels carry their own TLS sessions; ending them is safe.
  const stop = () => process.exit(0);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
if (process.argv[1]?.endsWith('/mcp-egress.js')) {
  try {
    main();
  } catch (e) {
    console.error(
      'mcp-egress refused: ' + (e instanceof Error ? e.message : 'invalid configuration'),
    );
    process.exitCode = 1;
  }
}
