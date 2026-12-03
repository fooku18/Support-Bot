import http from 'node:http';
import type net from 'node:net';
import { cidrContains, type Cidr } from './net.js';
import { defaultDialer, parseTarget } from './proxy.js';
import { mcpDestinationPolicy } from './mcp-destination.js';
import type { McpHosts } from './mcp-hosts.js';

/** The caller binds this listener to the private MCP interface only. TLS stays end to end. */
export function mcpConnectServer(
  subnet: Cidr,
  hosts: Pick<McpHosts, 'require'>,
  policy: ReturnType<typeof mcpDestinationPolicy>,
  log = (reason: string) => console.log(JSON.stringify({ event: 'mcp-connect-refused', reason })),
  dial = defaultDialer,
) {
  const tunnels = new Map<net.Socket, string>();
  const server = http.createServer((_req, res) => {
    res.writeHead(405, { allow: 'CONNECT', connection: 'close' }).end();
  });
  server.maxConnections = 128;
  server.on('connect', async (req, stream, head) => {
    const client = stream as net.Socket;
    let upstream: net.Socket | undefined;
    client.on('error', () => client.destroy());
    client.once('close', () => {
      tunnels.delete(client);
      upstream?.destroy();
    });
    client.setTimeout(60_000, () => client.destroy());
    const refuse = (reason: string) => {
      log(reason);
      const check =
        reason === 'Endpoint resolves to a denied network'
          ? 'MCP-Failed-Check: publicAddress\r\n'
          : '';
      client.end(
        `HTTP/1.1 403 ${reason}\r\n${check}Connection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    try {
      if (!cidrContains(subnet, client.remoteAddress ?? ''))
        return refuse('Private MCP clients only');
      const target = parseTarget(req.url);
      if (!target || target.port !== 443) return refuse('HTTPS port 443 required');
      const host = policy.checkHost(target.host);
      hosts.require(host);
      const address = await policy.resolve(host);
      hosts.require(host);
      if (client.destroyed) return;
      upstream = await dial(address.address, 443, 5000);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      hosts.require(host);
      tunnels.set(client, host);
      upstream.on('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    } catch (error) {
      upstream?.destroy();
      const reason = error instanceof Error ? error.message : '';
      refuse(
        [
          'Admin host list unavailable',
          'Endpoint host is not listed',
          'Invalid MCP hostname',
          'Endpoint routed by the cluster mesh',
          'Endpoint resolves to a denied network',
        ].includes(reason)
          ? reason
          : 'Destination connection failed',
      );
    }
  });
  return {
    server,
    revoke() {
      for (const [client, host] of tunnels) {
        try {
          hosts.require(host);
        } catch {
          client.destroy();
        }
      }
    },
  };
}
