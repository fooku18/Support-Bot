import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const OAUTH_MCP_HOST = 'mcp-dummy.test';
/**
 * The dummy's address must pass the MCP destination policy, which takes no
 * exception for tests: AS112 service space (RFC 7535) is globally reachable by
 * registry, and nothing on a host routes to it. Docker refuses a second
 * network with it, so two runs on one machine cannot overlap.
 */
const DUMMY_SUBNET = '192.31.196.0/24';

/** The client sets the dummy's switches first, so it must not start before the socket answers. */
async function controlAnswers(socketPath) {
  const end = Date.now() + 30_000;
  const answers = () =>
    new Promise((resolve) => {
      http
        .get({ socketPath, timeout: 1000 }, (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        })
        .once('timeout', () => resolve(false))
        .once('error', () => resolve(false));
    });
  while (!(await answers())) {
    if (Date.now() > end) throw new Error('the OAuth + MCP dummy did not answer in 30 seconds');
    await sleep(250);
  }
}

/**
 * Starts the OAuth + MCP dummy with its own CLI runtime, MCP proxy and client
 * (mastra/native-mcp-vertical.ts). Only the proxy shares a network with the
 * dummy. Returns the client's name; its exit code is the result.
 */
export async function startMcpDummy({
  root,
  prefix,
  label,
  tag,
  user,
  mounts,
  tls: { ca, key, cert },
  credentialFile,
  docker,
  toolsContainer,
  networks,
  random,
}) {
  const name = (role) => `${prefix}-oauth-${role}`;
  const createNetwork = (role, ...options) => {
    docker('network', 'create', '--internal', '--label', label, ...options, name(role));
    networks.push(name(role));
  };
  createNetwork('mcp');
  createNetwork('admin');
  createNetwork('dummy', '--subnet', DUMMY_SUBNET);
  const subnet = docker(
    'network',
    'inspect',
    name('mcp'),
    '--format',
    '{{(index .IPAM.Config 0).Subnet}}',
  ).trim();

  const runtimeImage = `support-agent/cli-runtime:${tag}`;
  const control = path.join(path.dirname(credentialFile), 'mcp.sock');
  const tokens = {
    NATIVE_TEST_RUNTIME_TOKEN: random(),
    NATIVE_TEST_ADMIN_TOKEN: random(),
    NATIVE_TEST_SECRET_TOKEN: random(),
  };
  const shared = {
    OAUTH_MCP_HOST,
    OAUTH_MCP_CREDENTIALS: credentialFile,
    OAUTH_MCP_CONTROL: control,
  };
  const caInImage = '/etc/ssl/certs/support-agent-tools-suite-ca.pem';

  toolsContainer(name('dummy'), runtimeImage, {
    network: name('dummy'),
    aliases: [OAUTH_MCP_HOST],
    user,
    args: [`${root}/fixture/oauth-mcp.mjs`],
    env: { ...shared, OAUTH_MCP_TLS_KEY: key, OAUTH_MCP_TLS_CERT: cert },
    opts: [
      '--entrypoint',
      'node',
      '--cap-drop',
      'ALL',
      '--sysctl',
      'net.ipv4.ip_unprivileged_port_start=0',
      '--memory',
      '128m',
      ...mounts,
    ],
  });
  toolsContainer(name('client'), runtimeImage, {
    network: name('admin'),
    aliases: ['admin'],
    user,
    args: [`${root}/fixture/mcp-vertical.mjs`],
    env: { ...shared, ...tokens, NATIVE_TEST_ROOT: root },
    opts: ['--entrypoint', 'node', '--cap-drop', 'ALL', '--memory', '384m', ...mounts],
  });
  // As Compose runs them, plus the run's CA as a trusted root of the CLI runtime.
  toolsContainer(name('mcp-egress'), `support-agent/egress:${tag}`, {
    network: name('mcp'),
    aliases: ['mcp-egress'],
    args: ['apps/egress/dist/mcp-egress.js'],
    env: {
      ADMIN_URL: 'http://admin:9883',
      ADMIN_INTERNAL_TOKEN: tokens.NATIVE_TEST_ADMIN_TOKEN,
      SUPPORT_AGENT_MCP_SUBNET: subnet,
    },
    opts: ['--entrypoint', 'node', '--cap-drop', 'ALL', '--memory', '128m'],
  });
  for (const other of ['admin', 'dummy'])
    docker('network', 'connect', name(other), name('mcp-egress'));
  toolsContainer(name('cli-runtime'), runtimeImage, {
    network: name('mcp'),
    env: {
      CLI_RUNTIME_PORT: '9877',
      CLI_RUNTIME_TOKEN: tokens.NATIVE_TEST_RUNTIME_TOKEN,
      ADMIN_URL: 'http://admin:9883',
      ADMIN_INTERNAL_TOKEN: tokens.NATIVE_TEST_ADMIN_TOKEN,
      ADMIN_SECRET_TOKEN: tokens.NATIVE_TEST_SECRET_TOKEN,
      MCP_EGRESS_PROXY_URL: 'http://mcp-egress:3128',
      NODE_EXTRA_CA_CERTS: caInImage,
    },
    opts: [
      '--init',
      '--cap-drop',
      'ALL',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=64m',
      '--memory',
      '256m',
      '--mount',
      `type=bind,src=${ca},dst=${caInImage},readonly`,
    ],
  });
  docker('network', 'connect', '--alias', 'cli-runtime', name('admin'), name('cli-runtime'));
  docker('start', name('dummy'));
  await controlAnswers(control);
  for (const role of ['client', 'mcp-egress', 'cli-runtime']) docker('start', name(role));
  return name('client');
}
