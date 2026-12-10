import http from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createAdminConfigSync } from '../../src/application/configuration/admin-sync.js';
import { compileDocument } from '../../../admin/src/compile.js';

const document = () => compileDocument(7, { installations: [], channels: [] });
const sourceHash = document().hash;
const servers: http.Server[] = [];
async function peer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
function fakeTimeouts() {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
}
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }),
  );
const partialBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
    }),
  );
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('forwards the complete admin document, and caches only the acknowledged source identity', async () => {
  const headers: http.IncomingHttpHeaders[] = [];
  let release!: () => void;
  const commit = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adminUrl = await peer((req, res) => {
    headers.push(req.headers);
    expect(req.url).toBe('/internal/config');
    if (req.headers['if-none-match']) res.writeHead(304).end();
    else res.writeHead(200).end(JSON.stringify(document()));
  });
  let seen: unknown;
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    async applyDocument(value) {
      seen = structuredClone(value);
      await commit;
      value.hash = 'b'.repeat(64);
    },
  });
  const first = sync.refresh();
  const concurrent = sync.refresh();

  release();
  expect(await first).toEqual({ status: 'applied', version: 7, adminHash: sourceHash });
  expect(await concurrent).toEqual(await first);
  expect(seen).toEqual(document());
  expect(await sync.refresh()).toEqual({ status: 'unchanged', version: 7, adminHash: sourceHash });
  expect(headers).toHaveLength(2);
  expect(headers[0]).toMatchObject({
    authorization: 'Bearer synthetic',
  });
  expect(headers[0]?.['if-none-match']).toBeUndefined();
  expect(headers[1]?.['if-none-match']).toBe(`"${sourceHash}"`);
});

it('does not advance the ETag after unknown apply acknowledgement and sanitizes sink errors', async () => {
  const etags: unknown[] = [];
  const adminUrl = await peer((req, res) => {
    etags.push(req.headers['if-none-match']);
    res.end(JSON.stringify(document()));
  });
  let calls = 0;
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    async applyDocument() {
      if (++calls === 1) throw new Error('private-sentinel-credential');
    },
  });
  expect(await sync.refresh()).toEqual({ status: 'unavailable', reason: 'apply' });
  expect(calls).toBe(1); // No automatic retry.
  expect(await sync.refresh()).toMatchObject({ status: 'applied' });
  expect(etags).toEqual([undefined, undefined]);
});

it('refuses unbacked 304, malformed or oversized documents without applying them', async () => {
  const bodies = [
    null,
    '{',
    JSON.stringify({ ...document(), version: '7' }),
    JSON.stringify({ ...document(), runLimits: {} }),
    JSON.stringify({ ...document(), feedbackIssues: null }),
    ' '.repeat(1024 * 1024 + 1),
  ];
  let calls = 0;
  let requests = 0;
  const adminUrl = await peer((_req, res) => {
    requests++;
    const body = bodies.shift();
    if (body === null) res.writeHead(304).end();
    else res.end(body);
  });
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    async applyDocument() {
      calls++;
    },
  });
  expect(await sync.refresh()).toEqual({
    status: 'unavailable',
    reason: 'response',
    code: 'HTTP_304',
  });
  for (let i = 0; i < 5; i++)
    expect(await sync.refresh()).toEqual({ status: 'unavailable', reason: 'document' });
  expect(calls).toBe(0);
  expect(requests).toBe(6);
});

it('does not follow redirects or forward the admin credential to a second service', async () => {
  let foreignCalls = 0;
  const foreign = await peer((_req, res) => {
    foreignCalls++;
    res.end('{}');
  });
  let calls = 0;
  const adminUrl = await peer((_req, res) => {
    calls++;
    res.writeHead(302, { location: foreign }).end();
  });
  let applied = false;
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    async applyDocument() {
      applied = true;
    },
  });
  expect(await sync.refresh()).toMatchObject({
    status: 'unavailable',
    reason: 'response',
    code: 'HTTP_302',
  });
  expect(calls).toBe(1);
  expect(foreignCalls).toBe(0);
  expect(applied).toBe(false);
});

it('refuses missing authentication or embedded URL credentials and aborts before dispatch', async () => {
  let calls = 0;
  const adminUrl = await peer((_req, res) => {
    calls++;
    res.end('{}');
  });
  const options = { adminUrl, adminToken: 'synthetic', async applyDocument() {} };
  expect(() => createAdminConfigSync({ ...options, adminToken: '' })).toThrow();
  expect(() =>
    createAdminConfigSync({ ...options, adminUrl: 'http://user:password@localhost' }),
  ).toThrow();
  const sync = createAdminConfigSync({ ...options, signal: AbortSignal.abort() });
  expect(await sync.refresh()).toEqual({ status: 'unavailable', reason: 'fetch', code: 'ABORTED' });
  expect(calls).toBe(0);
});

it('names an HTTP error status of the admin service', async () => {
  const adminUrl = await peer((_req, res) => {
    res.writeHead(403).end();
  });
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    async applyDocument() {},
    timeoutMs: 100,
  });
  expect(await sync.refresh()).toEqual({
    status: 'unavailable',
    reason: 'response',
    code: 'HTTP_403',
  });
});

it('names a timeout of the admin service', async () => {
  fakeTimeouts();
  const sync = createAdminConfigSync({
    adminUrl: 'http://admin',
    adminToken: 'synthetic',
    fetch: hang,
    async applyDocument() {},
    timeoutMs: 100,
  });
  const result = sync.refresh();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toEqual({ status: 'unavailable', reason: 'timeout', code: 'TIMEOUT' });
});

it('shares a retry after a body timeout', async () => {
  fakeTimeouts();
  let calls = 0;
  const sync = createAdminConfigSync({
    adminUrl: 'http://admin',
    adminToken: 'synthetic',
    fetch: async () => (++calls > 1 ? Response.json(document()) : partialBody()),
    timeoutMs: 200,
    async applyDocument() {},
  });
  const results = Promise.all([sync.refresh(), sync.refresh()]);
  await vi.advanceTimersByTimeAsync(3000);
  for (const result of await results) expect(result.status).toBe('applied');
  expect(calls).toBe(2);
});

it.each(['fetch', 'dropped body', '503'])('shares a retry after %s', async (failure) => {
  let calls = 0;
  const adminUrl = await peer((req, res) => {
    if (++calls > 1) res.end(JSON.stringify(document()));
    else if (failure === 'dropped body') {
      res.write('partial');
      setTimeout(() => res.destroy(), 30);
    } else if (failure === 'fetch') req.socket.destroy();
    else res.writeHead(503).end();
  });
  const sync = createAdminConfigSync({
    adminUrl,
    adminToken: 'synthetic',
    timeoutMs: 200,
    async applyDocument() {},
  });
  for (const result of await Promise.all([sync.refresh(), sync.refresh()]))
    expect(result.status).toBe('applied');
  expect(calls).toBe(2);
});

it('bounds each caller while a late apply remains the only writer', async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const fetch = vi.fn(async () => Response.json(document()));
    const sync = createAdminConfigSync({
      adminUrl: 'http://admin',
      adminToken: 'synthetic',
      fetch,
      applyDocument: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const first = sync.refresh();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await first).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    const later = sync.refresh();
    await vi.advanceTimersByTimeAsync(100);
    release();
    expect((await later).status).toBe('applied');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('exhausts three attempts with 200 ms and 400 ms backoffs', async () => {
  vi.useFakeTimers();
  try {
    const times: number[] = [];
    const start = Date.now();
    const sync = createAdminConfigSync({
      adminUrl: 'http://admin',
      adminToken: 'synthetic',
      fetch: async () => {
        times.push(Date.now() - start);
        return new Response(null, { status: 503 });
      },
      async applyDocument() {},
    });
    const result = sync.refresh();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toEqual({ status: 'unavailable', reason: 'response', code: 'HTTP_503' });
    expect(times).toEqual([0, 200, 600]);
  } finally {
    vi.useRealTimers();
  }
});

it('classifies a body timeout separately from a malformed document', async () => {
  fakeTimeouts();
  const sync = createAdminConfigSync({
    adminUrl: 'http://admin',
    adminToken: 'synthetic',
    fetch: async () => partialBody(),
    timeoutMs: 200,
    async applyDocument() {},
  });
  const result = sync.refresh();
  await vi.advanceTimersByTimeAsync(3000);
  expect(await result).toEqual({ status: 'unavailable', reason: 'body_timeout' });
});
