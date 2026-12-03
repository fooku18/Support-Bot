import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { isPrivateAddress } from './net.js';

const special = [
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '2002::/16',
  '2001::/32',
  '64:ff9b:1::/48',
];

function parseNetworks(entries: string[]): BlockList {
  const ranges = new BlockList();
  for (const raw of entries) {
    const entry = raw.trim();
    const [address = '', prefix, ...extra] = entry.split('/');
    const family = isIP(address);
    const max = family === 4 ? 32 : 128;
    const bits = prefix === undefined ? max : Number(prefix);
    if (
      !family ||
      address.includes('%') ||
      extra.length ||
      (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
      bits > max
    )
      throw new Error(`MCP_DENY_CIDRS: invalid entry "${entry}"`);
    ranges.addSubnet(address, bits, family === 4 ? 'ipv4' : 'ipv6');
    // BlockList matches mapped IPv4 automatically. Also check the well-known NAT64 translation.
    if (family === 4) ranges.addSubnet(`64:ff9b::${address}`, 96 + bits, 'ipv6');
  }
  return ranges;
}

const specialNetworks = parseNetworks(special);
const hostname =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const normalizeHost = (value: string) => value.toLowerCase().replace(/\.$/, '');

export function mcpDestinationPolicy(env: NodeJS.ProcessEnv) {
  const cidrs = env.MCP_DENY_CIDRS?.trim();
  const networks = parseNetworks(cidrs ? cidrs.split(',') : []);
  const hostList = env.MCP_MESH_ROUTED_HOSTS?.trim();
  const mesh = hostList
    ? hostList.split(',').map((raw) => {
        const pattern = normalizeHost(raw.trim());
        if (!hostname.test(pattern.replace(/^\*\./, '')))
          throw new Error('MCP_MESH_ROUTED_HOSTS: invalid hostname pattern');
        return pattern;
      })
    : [];
  function checkHost(raw: string) {
    const host = normalizeHost(raw);
    if (
      !hostname.test(host) ||
      isIP(host) ||
      /\.(?:localhost|local|internal|localdomain|svc|lan|home|corp|arpa)$/.test(host)
    )
      throw new Error('Invalid MCP hostname');
    if (mesh.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p)))
      throw new Error('Endpoint routed by the cluster mesh');
    return host;
  }
  return {
    checkHost,
    async resolve(
      raw: string,
      resolveAll = (host: string) => lookup(host, { all: true, verbatim: true }),
    ) {
      const host = checkHost(raw);
      const addresses = await resolveAll(host);
      if (
        !addresses.length ||
        addresses.some(({ address, family }) => {
          if (isIP(address) !== family || isPrivateAddress(address)) return true;
          const type = family === 4 ? 'ipv4' : 'ipv6';
          return specialNetworks.check(address, type) || networks.check(address, type);
        })
      )
        throw new Error('Endpoint resolves to a denied network');
      return addresses[0]!;
    },
  };
}
