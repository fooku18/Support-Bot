import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, type Dispatcher } from 'undici';
import { createServiceDispatcher } from '../src/outbound.js';

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterAll(() => {
  vi.useRealTimers();
});

async function answerAfter(dispatcher: Dispatcher, ms: number) {
  let arrived!: () => void;
  const received = new Promise<void>((resolve) => (arrived = resolve));
  const held: http.ServerResponse[] = [];
  const server = http.createServer((_req, res) => {
    held.push(res);
    arrived();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const outcome = fetch(`http://127.0.0.1:${port}/agents/present`, {
      method: 'POST',
      body: '{}',
      dispatcher,
    } as RequestInit).then(
      (response) => response.text(),
      (error: Error & { cause?: { code?: string } }) => `failed ${error.cause?.code}`,
    );
    await received;
    await vi.advanceTimersByTimeAsync(ms);
    held[0]!.end('presented');
    return await outcome;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dispatcher.close();
  }
}

describe('createServiceDispatcher', () => {
  it('waits past undici’s 300 s header limit for a run that is still working', async () => {
    expect(await answerAfter(new Agent(), 301_000)).toBe('failed UND_ERR_HEADERS_TIMEOUT');
    expect(await answerAfter(createServiceDispatcher(), 610_000)).toBe('presented');
  });
});
