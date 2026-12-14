import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { adminRequest } from '../../src/infrastructure/admin-request.js';

const servers: http.Server[] = [];

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

it('sends the bearer token to the admin path and never after a redirect', async () => {
  const seen: string[] = [];
  const elsewhere = await listen((req, res) => {
    seen.push(String(req.headers.authorization));
    res.end('{}');
  });
  const requests: Array<{ url?: string; method?: string; authorization?: string }> = [];
  const admin = await listen((req, res) => {
    requests.push({ url: req.url, method: req.method, authorization: req.headers.authorization });
    res.writeHead(307, { location: `${elsewhere}/stolen` }).end();
  });

  const response = await adminRequest(
    { adminUrl: `${admin}//`, adminToken: 'synthetic-admin-token' },
    '/internal/costs',
    { method: 'POST', headers: { authorization: 'Bearer other' }, body: '{}' },
  );

  expect(response.status).toBe(307);
  expect(response.ok).toBe(false);
  expect(requests).toEqual([
    { url: '/internal/costs', method: 'POST', authorization: 'Bearer synthetic-admin-token' },
  ]);
  expect(seen).toEqual([]);
});
