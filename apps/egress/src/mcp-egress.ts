import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';
import { parseCidr, cidrContains } from './net.js';
import { mcpConnectServer } from './mcp-connect.js';
import { mcpDestinationPolicy } from './mcp-destination.js';
import { McpHosts, mcpAdminConfig, MCP_HOST_REFRESH_MS } from './mcp-hosts.js';

export function mcpEgressConfiguration(env: NodeJS.ProcessEnv) {
  const admin = mcpAdminConfig(env);
  const policy = mcpDestinationPolicy(env);
  const subnet = parseCidr(env.SUPPORT_AGENT_MCP_SUBNET ?? '');
  const privateNetworks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
  if (
    !subnet ||
    !privateNetworks.some((s) => {
      const range = parseCidr(s)!;
      return subnet.prefix >= range.prefix && cidrContains(range, subnet.address.join('.'));
    })
  )
    throw new Error('SUPPORT_AGENT_MCP_SUBNET must be a private IPv4 subnet');
  return { admin, policy, subnet };
}
function main() {
  const { values } = parseArgs({
    options: {
      role: { type: 'string' },
      offline: { type: 'boolean' },
      'config-check': { type: 'boolean' },
    },
  });
  const { admin, policy, subnet } = mcpEgressConfiguration(process.env);
  if (values.role === 'mcp-egress' || values['config-check']) {
    console.log('config-check: mcp-egress configuration accepted');
    return;
  }
  if (values.role || values.offline) throw new Error('invalid mcp-egress command');
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i?.family === 'IPv4' && !i.internal && cidrContains(subnet, i.address));
  if (ips.length !== 1) throw new Error('Exactly one private MCP interface is required');
  const hosts = new McpHosts(admin);
  const proxy = mcpConnectServer(subnet, hosts, policy);
  const refresh = async () => {
    await hosts.refresh();
    proxy.revoke();
  };
  void refresh();
  setInterval(() => void refresh(), MCP_HOST_REFRESH_MS).unref();
  proxy.server.listen(3128, ips[0]!.address);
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
