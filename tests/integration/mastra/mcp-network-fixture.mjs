import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const [role, ...addresses] = process.argv.slice(2);
async function unreachable(host, port) {
  const socket = net.connect({ host, port });
  socket.setTimeout(1500, () =>
    socket.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
  );
  try {
    await assert.rejects(
      once(socket, 'connect'),
      (e) =>
        [
          'ENOTFOUND',
          'EAI_AGAIN',
          'ECONNREFUSED',
          'ETIMEDOUT',
          'ENETUNREACH',
          'EHOSTUNREACH',
        ].includes(e.code),
      `unexpected connection to ${host}:${port}`,
    );
  } finally {
    socket.destroy();
  }
}
function connectStatus() {
  return new Promise((ok, fail) => {
    const req = http.request({
      host: 'mcp-egress',
      port: 3128,
      method: 'CONNECT',
      path: 'fixture.example:443',
      signal: AbortSignal.timeout(2000),
    });
    req.once('error', fail);
    req.once('connect', (res, socket) => {
      socket.destroy();
      ok([res.statusCode, res.statusMessage]);
    });
    req.end();
  });
}

if (role === 'admin') {
  let reads = 0,
    unexpected = 0;
  http
    .createServer((req, res) => {
      if (req.url === '/healthz') return res.writeHead(200).end();
      if (req.url === '/fixture-counts' && req.socket.remoteAddress === '127.0.0.1')
        return res.end(JSON.stringify({ reads, unexpected }));
      if (
        req.method === 'GET' &&
        req.url === '/internal/mcp-servers' &&
        req.headers.authorization === 'Bearer ' + process.env.ADMIN_INTERNAL_TOKEN &&
        !req.headers['x-support-agent-secret-token']
      ) {
        reads++;
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end('{"enabled":false,"servers":[]}');
      }
      unexpected++;
      res.writeHead(403).end();
    })
    .listen(9883, '0.0.0.0');
} else if (role === 'client-off') {
  // A positive TCP connection plus the list-specific reason proves the listener fetched admin.
  let response;
  for (let attempt = 0; attempt < 20; attempt++) {
    response = await connectStatus().catch(() => undefined);
    if (response?.[1] === 'Endpoint host is not listed') break;
    await delay(250);
  }
  assert.deepEqual(response, [403, 'Endpoint host is not listed']);
} else if (role === 'admin-refused') {
  await Promise.all(['mcp-egress', ...addresses].map((host) => unreachable(host, 3128)));
} else if (role === 'answer-isolated') {
  assert.equal((await fetch('http://admin:9883/healthz')).status, 200);
  const [listener, managementListener, managementAdmin] = addresses;
  await Promise.all([
    ...['mcp-egress', listener, managementListener].map((host) => unreachable(host, 3128)),
    unreachable(managementAdmin, 9883),
  ]);
} else if (role === 'list-only') {
  const { reads, unexpected } = await (await fetch('http://127.0.0.1:9883/fixture-counts')).json();
  assert.ok(reads > 0);
  assert.equal(unexpected, 0);
} else if (role === 'native-answer' || role === 'native-cli-runtime') {
  setInterval(() => {}, 60_000);
} else throw new Error('Unknown fixture role');
