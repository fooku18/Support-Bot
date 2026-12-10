import http from 'node:http';
import type net from 'node:net';
import { cidrContains, type Cidr } from './net.js';
import { defaultDialer, parseTarget } from './proxy.js';
import { mcpDestinationPolicy } from './mcp-destination.js';

// Leave capacity for other destinations even when multiple bindings share a hostname.
const MAX_CONNECTIONS_PER_HOST = 16;

/** The caller binds this listener to the private MCP interface only. TLS stays end to end. */
export function mcpConnectServer(
  subnet: Cidr,
  hosts: { require(host: string): readonly string[] | void },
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
          : reason === 'DNS lookup failed'
            ? 'MCP-Failed-Check: dns\r\n'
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
      let active = 0;
      for (const destination of tunnels.values()) {
        if (destination === host) active++;
      }
      if (active >= MAX_CONNECTIONS_PER_HOST) {
        log('MCP destination connection limit reached');
        client.end(
          'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      // Reserve before DNS or dialing so concurrent CONNECTs count as well.
      tunnels.set(client, host);
      const addresses = await policy.resolve(host);
      const deadline = Date.now() + 5000;
      for (const [i, address] of addresses.entries()) {
        hosts.require(host);
        if (client.destroyed) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          upstream = await dial(
            address.address,
            443,
            Math.ceil(remaining / (addresses.length - i)),
          );
          break;
        } catch {
          /* No tunnel or request bytes have been sent. */
        }
      }
      if (!upstream) return refuse('Destination connection failed');
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      const serverIds = hosts.require(host);
      console.log(
        JSON.stringify({
          event: 'mcp-connect',
          decision: 'admitted',
          host,
          port: target.port,
          serverIds,
        }),
      );
      upstream.on('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    } catch (error) {
      upstream?.destroy();
      const reason = ['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(
        (error as NodeJS.ErrnoException)?.code ?? '',
      )
        ? 'DNS lookup failed'
        : error instanceof Error
          ? error.message
          : '';
      refuse(
        [
          'DNS lookup failed',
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
