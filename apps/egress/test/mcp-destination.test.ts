import { expect, it, vi } from 'vitest';
import { mcpDestinationPolicy } from '../src/mcp-destination.js';
const policy = mcpDestinationPolicy({
  MCP_DENY_CIDRS: ' 8.8.8.0/24 , 2606:4700:4700::/48 , 1.1.1.2 ',
  MCP_MESH_ROUTED_HOSTS: 'api.example.org, *.mesh.example.org',
});
it.each([
  ['8.8.8.8', 4],
  ['::ffff:808:808', 6],
  ['64:ff9b::808:808', 6],
  ['2606:4700:4700::1111', 6],
  ['1.1.1.2', 4],
  ['10.0.0.1', 4],
] as const)('rejects an entire mixed response containing %s', async (address, family) => {
  await expect(
    policy.resolve('public.example.org', async () => [
      { address: '1.1.1.1', family: 4 },
      { address, family },
    ]),
  ).rejects.toThrow('denied network');
});
it.each(['API.EXAMPLE.ORG.', 'a.mesh.example.org', 'b.a.mesh.example.org'])(
  'refuses %s before DNS',
  async (host) => {
    const lookup = vi.fn();
    await expect(policy.resolve(host, lookup)).rejects.toThrow('cluster mesh');
    expect(lookup).not.toHaveBeenCalled();
  },
);
it('returns the checked address for an unrelated host', async () => {
  const result = { address: '1.1.1.1', family: 4 };
  expect(await policy.resolve('nonmesh.example.org', async () => [result])).toEqual([result]);
});
it.each(['8.8.8.8,', '8.8.8.8/33', '1::2/129', 'host', '1.2.3.4//8'])(
  'refuses malformed CIDR list %s',
  (value) => {
    expect(() => mcpDestinationPolicy({ MCP_DENY_CIDRS: value })).toThrow('MCP_DENY_CIDRS');
  },
);

it.each([
  '3fff::1',
  '2001:2::1',
  '2001:10::1',
  '2001:100::1',
  '5f00::1',
  '4000::1',
  'fec0::1',
  '100:0:0:1::1',
  '::ffff:1.1.1.1',
  '64:ff9b::101:101',
])('rejects %s alone and alongside a public sibling', async (address) => {
  for (const prefix of [[], [{ address: '1.1.1.1', family: 4 }]])
    await expect(
      policy.resolve('public.example.org', async () => [...prefix, { address, family: 6 }]),
    ).rejects.toThrow('denied network');
});

it('validates every answer before bounding attempts and preserves both validated families', async () => {
  const v4 = { address: '1.1.1.1', family: 4 };
  const v6 = Array.from({ length: 10 }, (_, i) => ({
    address: '2606:4700::' + (i + 1),
    family: 6,
  }));
  const resolved = await policy.resolve('public.example.org', async () => [...v6, v4]);
  expect(resolved).toHaveLength(8);
  expect(resolved.slice(0, 2)).toEqual([v6[0], v4]);
  await expect(
    policy.resolve('public.example.org', async () => [...v6, { address: '3fff::1', family: 6 }]),
  ).rejects.toThrow('denied network');
});
it.each(['2001:3::1', '2001:1::3', '2001:4:112::1', '2001:20::1', '2001:30::1'])(
  'keeps globally reachable more-specific assignment %s',
  async (address) => {
    const answer = { address, family: 6 };
    expect(await policy.resolve('public.example.org', async () => [answer])).toEqual([answer]);
  },
);
