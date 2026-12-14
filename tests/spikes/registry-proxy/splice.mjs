// Stand-in for the egress proxy's exact-host CONNECT passthrough (KAU-320 spike).
//
//   node splice.mjs <host>=<upstream>:<port> [...]
//
// Listens on 3128. A CONNECT to <host>:443 for a mapped host is spliced as
// raw TCP to its upstream, without terminating TLS. Every other request,
// host or port is refused with 403; an unreachable upstream answers 502.
// Logs one JSON line per request (target and decision only).
import net from 'node:net';

const routes = new Map();
for (const arg of process.argv.slice(2)) {
  const match = /^([a-z0-9.-]+)=([a-z0-9.-]+):(\d+)$/.exec(arg);
  if (!match) throw new Error(`bad mapping ${arg}`);
  routes.set(match[1], { host: match[2], port: Number(match[3]) });
}

const log = (entry) => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

net
  .createServer((client) => {
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) {
        if (head.length > 8192) client.destroy();
        return;
      }
      client.off('data', onData);
      const rest = head.subarray(end + 4);
      const [method, target] = head.subarray(0, head.indexOf('\r\n')).toString('latin1').split(' ');
      const match = /^([^:]+):(\d+)$/.exec(target ?? '');
      const route =
        method === 'CONNECT' && match && match[2] === '443'
          ? routes.get(match[1].toLowerCase())
          : undefined;
      if (!route) {
        log({ method, target, decision: 'refused' });
        client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = net.connect(route.port, route.host);
      upstream.once('error', (error) => {
        log({ method, target, decision: 'upstream-failed', error: error.code });
        if (!client.destroyed)
          client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      });
      upstream.once('connect', () => {
        log({ method, target, decision: 'spliced', upstream: `${route.host}:${route.port}` });
        upstream.removeAllListeners('error');
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
    };
    client.on('data', onData);
    client.on('error', () => undefined);
  })
  .listen(3128, () => log({ listening: 3128, hosts: [...routes.keys()] }));
