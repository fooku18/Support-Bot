/**
 * The CLI runtime's request body bound on a kept-alive connection: a body
 * over the bound (an upload sent to a runtime with CODING_PUBLISH off) is
 * refused, and the next requests on the same client still work.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, fetch } from 'undici';
import { afterEach, expect, it } from 'vitest';
import { answerRequestError, readBody } from '../../../tool-runtime/src/main.js';

let server: Server | undefined;
let agent: Agent | undefined;
afterEach(async () => {
  await agent?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = agent = undefined;
});

it('a body over the bound is refused and the connection closes; later requests still work', async () => {
  const BOUND = 1_000_000;
  server = createServer(async (req, res) => {
    try {
      const raw = await readBody(req, BOUND);
      const payload = JSON.stringify({ bytes: raw.length });
      res.writeHead(200, { 'content-type': 'application/json' }).end(payload);
    } catch (err) {
      answerRequestError(req, res, err);
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gitlab`;
  // One kept-alive connection: every request after the refused one needs it,
  // or a fresh one if the server closed it.
  agent = new Agent({ connections: 1, keepAliveTimeout: 60_000 });
  const post = (body: string) =>
    fetch(url, {
      method: 'POST',
      body,
      dispatcher: agent,
      headers: { 'content-type': 'text/plain' },
    });

  expect(await (await post('{"a":1}')).json()).toEqual({ bytes: 7 });
  const refused = await post('x'.repeat(3 * BOUND)).then(
    async (response) => ({ status: response.status, body: await response.text() }),
    (error: unknown) => ({ status: 0, body: String(error) }),
  );
  // The answer arrives while the body still streams, or the closed connection
  // ends the upload first; either way it isn't accepted.
  expect([0, 400]).toContain(refused.status);
  if (refused.status === 400) expect(refused.body).toContain('exceeds the bounded size');
  for (let i = 0; i < 5; i += 1) {
    const response = await post(`{"i":${i}}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ bytes: `{"i":${i}}`.length });
  }
});
