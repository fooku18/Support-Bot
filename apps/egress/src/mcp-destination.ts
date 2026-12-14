import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { isPrivateAddress, readsAsIpAddress } from './net.js';

// IANA globally-reachable column, with conservative IPv4 protocol and 6to4 exclusions.
// https://www.iana.org/assignments/iana-ipv4-special-registry/
// https://www.iana.org/assignments/iana-ipv6-special-registry/
const registry = {
  excluded: [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '224.0.0.0/4',
    '240.0.0.0/4',
    '2001::/23',
    '2001:db8::/32',
    '3fff::/20',
    '2002::/16',
    '192.0.0.0/24',
    '192.0.2.0/24',
    '192.88.99.0/24',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
  ],
  reachableWithinExcluded: [
    '2001:1::1',
    '2001:1::2',
    '2001:1::3',
    '2001:3::/32',
    '2001:4:112::/48',
    '2001:20::/28',
    '2001:30::/28',
  ],
};

function parseNetworks(entries: string[]): BlockList {
  const ranges = new BlockList();
  for (const [index, raw] of entries.entries()) {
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
      throw new Error(`MCP_DENY_CIDRS: invalid entry at position ${index + 1}`);
    ranges.addSubnet(address, bits, family === 4 ? 'ipv4' : 'ipv6');
  }
  return ranges;
}

const specialNetworks = parseNetworks(registry.excluded);
const globalUnicast = parseNetworks(['2000::/3']);
// More-specific globally reachable assignments within 2001::/23.
const reachableExceptions = parseNetworks(registry.reachableWithinExcluded);
const hostname =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const normalizeHost = (value: string) => value.toLowerCase().replace(/\.$/, '');

export function mcpDestinationPolicy(env: NodeJS.ProcessEnv) {
  const cidrs = env.MCP_DENY_CIDRS?.trim();
  const networks = parseNetworks(cidrs ? cidrs.split(',') : []);
  const hostList = env.MCP_MESH_ROUTED_HOSTS?.trim();
  const mesh = hostList
    ? hostList.split(',').map((raw, index) => {
        const pattern = normalizeHost(raw.trim());
        if (!hostname.test(pattern.replace(/^\*\./, '')))
          throw new Error(`MCP_MESH_ROUTED_HOSTS: invalid entry at position ${index + 1}`);
        return pattern;
      })
    : [];
  function checkHost(raw: string) {
    const host = normalizeHost(raw);
    if (
      !hostname.test(host) ||
      readsAsIpAddress(host) ||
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
      const addresses = await resolveAll(host).catch(() => []);
      if (!addresses.length)
        throw Object.assign(new Error('DNS lookup failed'), { code: 'ENOTFOUND' });
      if (
        addresses.some(({ address, family }) => {
          if (isIP(address) !== family || isPrivateAddress(address)) return true;
          const type = family === 4 ? 'ipv4' : 'ipv6';
          return (
            (family === 6 && !globalUnicast.check(address, type)) ||
            (specialNetworks.check(address, type) && !reachableExceptions.check(address, type)) ||
            networks.check(address, type)
          );
        })
      )
        throw new Error('Endpoint resolves to a denied network');
      // Validate the entire answer before bounding the number of connection attempts.
      const firstFamily = addresses[0]!.family;
      const first = addresses.filter((a) => a.family === firstFamily);
      const second = addresses.filter((a) => a.family !== firstFamily);
      const candidates = [];
      for (let i = 0; candidates.length < 8 && (i < first.length || i < second.length); i++) {
        if (first[i]) candidates.push(first[i]!);
        if (second[i] && candidates.length < 8) candidates.push(second[i]!);
      }
      return candidates;
    },
  };
}
