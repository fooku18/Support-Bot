import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

/** Recreate Compose network membership with per-run, internal-only Docker bridges. */
export function verifyMcpIsolation({
  repo,
  prefix,
  label,
  docker,
  toolsContainer,
  networks,
  tag,
  adminToken,
}) {
  const compose = parse(fs.readFileSync(path.join(repo, 'deploy/compose.yaml'), 'utf8'));
  const network = (name) => `${prefix}-isolation-${name}`;
  const nameOf = (service) => `${prefix}-isolation-${service}`;
  const memberOf = (service) => {
    const membership = compose.services[service].networks;
    return Array.isArray(membership) ? membership : Object.keys(membership);
  };
  const roles = ['native-answer', 'native-cli-runtime', 'admin', 'mcp-egress'];
  for (const logical of new Set(roles.flatMap(memberOf))) {
    const name = network(logical);
    docker('network', 'create', '--internal', '--label', label, name);
    networks.push(name);
  }
  const subnet = docker(
    'network',
    'inspect',
    network('mcp'),
    '--format',
    '{{(index .IPAM.Config 0).Subnet}}',
  ).trim();
  const fixture = '/tmp/mcp-network-fixture.mjs';
  const src = path.join(repo, 'tests/integration/mastra/mcp-network-fixture.mjs');
  for (const role of roles) {
    const [first, ...others] = memberOf(role);
    const listener = role === 'mcp-egress';
    const target = listener ? 'egress' : role === 'native-answer' ? 'native-answer' : 'cli-runtime';
    toolsContainer(nameOf(role), `support-agent/${target}:${tag}`, {
      network: network(first),
      aliases: [role],
      args: listener ? ['apps/egress/dist/mcp-egress.js'] : [fixture, role],
      opts: [
        '--entrypoint',
        'node',
        '--cap-drop',
        'ALL',
        '--mount',
        `type=bind,src=${src},dst=${fixture},readonly`,
      ],
      env: {
        ...(listener || role === 'admin' ? { ADMIN_INTERNAL_TOKEN: adminToken } : {}),
        ...(listener ? { ADMIN_URL: 'http://admin:9883', SUPPORT_AGENT_MCP_SUBNET: subnet } : {}),
      },
    });
    for (const other of others)
      docker('network', 'connect', '--alias', role, network(other), nameOf(role));
    docker('start', nameOf(role));
  }
  const ip = (service, logical) =>
    docker(
      'inspect',
      '--format',
      `{{(index .NetworkSettings.Networks "${network(logical)}").IPAddress}}`,
      nameOf(service),
    ).trim();
  const check = (role, probe, ...args) =>
    docker('exec', nameOf(role), 'node', fixture, probe, ...args);
  check('native-cli-runtime', 'client-off');
  check('admin', 'admin-refused', ip('mcp-egress', 'mcp'));
  check(
    'native-answer',
    'answer-isolated',
    ip('mcp-egress', 'mcp'),
    ip('mcp-egress', 'mcp-admin'),
    ip('admin', 'mcp-admin'),
  );
  check('admin', 'list-only');
  return {
    clientWhileOff: 'refused',
    adminConnect: 'unreachable',
    answerPrivateInterfaces: 'unreachable',
    adminReads: 'host list only',
  };
}
