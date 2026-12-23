import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { channelRunClient } from '../../src/application/channel-runs.js';

const servers: http.Server[] = [];

async function admin(status: number, body: unknown): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json', location: 'http://example.com/' });
    res.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

const client = (adminUrl: string) =>
  channelRunClient({
    adminUrl,
    adminToken: 'synthetic-admin-token',
    adapter: async () => ({}),
    messages: { channelTopic: async () => ({ status: 'none' }) },
  });

it('returns a refused change as an error for the model', async () => {
  await expect(client(await admin(409, { error: 'Name taken.' })).manage({})).resolves.toEqual({
    error: 'Name taken.',
  });
});

it('throws on a redirect instead of passing its body to the model', async () => {
  await expect(
    client(await admin(307, { error: 'Text from elsewhere.' })).manage({}),
  ).rejects.toMatchObject({ code: 'HTTP_307' });
});
