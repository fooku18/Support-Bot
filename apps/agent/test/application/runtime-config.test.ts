import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { readSecret } from '../../src/infrastructure/secret.js';
import { maintenanceConnection } from '../../src/bootstrap/maintenance.js';
import { AuthorityDenied, CoordinatorError } from '../../src/application/errors.js';
import {
  adapterAuthority,
  adapterCrossPosts,
  adapterForkRoot,
  holdExecutionLease,
  nativeAdapterCall,
  watchIdleConnections,
} from '../../src/bootstrap/application.js';

it('resolves one secret source and reports only variable names on failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-config-'));
  const file = join(root, 'synthetic');
  try {
    for (const value of ['', '  ', '<operator: fixture>', 'change-me', 'placeholder-value']) {
      writeFileSync(file, value);
      for (const env of [{ KEY: value }, { KEY_FILE: file }])
        expect(() => readSecret(env, 'KEY')).toThrow('KEY or KEY_FILE requires a secret');
    }
    writeFileSync(file, 'fixture\n');
    expect(readSecret({ KEY_FILE: file }, 'KEY')).toBe('fixture');
    expect(readSecret({ KEY: 'fixture' }, 'KEY')).toBe('fixture');
    expect(readSecret({ KEY: '  ', KEY_FILE: file }, 'KEY')).toBe('fixture');
    expect(readSecret({ KEY: 'fixture', KEY_FILE: '  ' }, 'KEY')).toBe('fixture');
    expect(() => readSecret({ KEY: 'private', KEY_FILE: file }, 'KEY')).toThrow(
      /^configure only one of KEY and KEY_FILE$/,
    );
    expect(() => readSecret({ KEY_FILE: 'relative' }, 'KEY')).toThrow('absolute path');
    expect(() => readSecret({ KEY_FILE: file + 'missing' }, 'KEY')).toThrow(
      /^KEY_FILE unreadable$/,
    );
  } finally {
    rmSync(root, { recursive: true });
  }
});

it('keeps socket maintenance distinct from authenticated TCP', () => {
  const env = { NATIVE_PG_HOST: 'pg', NATIVE_PG_PORT: '5433', NATIVE_PG_ADMIN_PASSWORD: 'fixture' };
  expect(maintenanceConnection(env)).toEqual({
    host: 'pg',
    port: 5433,
    ssl: false,
    user: 'postgres',
    password: 'fixture',
  });
  expect(maintenanceConnection({ NATIVE_PG_SOCKET: '/run/pg', NATIVE_PG_HOST: '  ' })).toEqual({
    host: '/run/pg',
    port: 5432,
    ssl: false,
    user: 'postgres',
  });
  expect(() => maintenanceConnection({ ...env, NATIVE_PG_SOCKET: '/run/pg' })).toThrow(
    'or NATIVE_PG_HOST',
  );
  expect(() => maintenanceConnection({ ...env, NATIVE_PG_PORT: '0' })).toThrow('NATIVE_PG_PORT');
  expect(() => maintenanceConnection({ NATIVE_PG_HOST: 'pg' })).toThrow('NATIVE_PG_ADMIN_PASSWORD');
});

it('defaults blank TCP settings and validates the port and TLS policy', () => {
  const env = {
    NATIVE_PG_SOCKET: ' ',
    NATIVE_PG_HOST: 'pg',
    NATIVE_PG_ADMIN_PASSWORD: 'fixture',
    NATIVE_PG_PORT: ' ',
  };
  expect(maintenanceConnection(env)).toMatchObject({ port: 5432, ssl: false });
  for (const port of ['0', '65536', 'invalid', '1e3', '5432.1'])
    expect(() => maintenanceConnection({ ...env, NATIVE_PG_PORT: port })).toThrow(
      /^NATIVE_PG_PORT must be a TCP port$/,
    );
  for (const mode of ['require', 'verify-full'])
    expect(maintenanceConnection({ ...env, NATIVE_PG_SSLMODE: mode }).ssl).toEqual({
      rejectUnauthorized: true,
    });
  expect(maintenanceConnection({ ...env, PGSSLMODE: 'verify-ca' }).ssl).toMatchObject({
    rejectUnauthorized: true,
    checkServerIdentity: expect.any(Function),
  });
  expect(() => maintenanceConnection({ ...env, NATIVE_PG_SSLMODE: 'no-verify' })).toThrow(
    'unsupported',
  );
  expect(() => maintenanceConnection({ ...env, NATIVE_PG_SSLROOTCERT: 'private-path' })).toThrow(
    /^NATIVE_PG_SSLROOTCERT requires TLS$/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'runtime-ca-'));
  try {
    const file = join(dir, 'ca.pem');
    const tls = { ...env, NATIVE_PG_SSLMODE: 'verify-full', NATIVE_PG_SSLROOTCERT: file };
    expect(() => maintenanceConnection(tls)).toThrow(/^NATIVE_PG_SSLROOTCERT unreadable$/);
    writeFileSync(file, 'synthetic CA contents');
    expect(maintenanceConnection(tls).ssl).toEqual({
      rejectUnauthorized: true,
      ca: 'synthetic CA contents',
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it('logs idle connection failures and exits on purpose when the execution lease is lost', () => {
  const lines: string[] = [];
  const log = { info: () => undefined, warn: () => undefined, error: (m: string) => lines.push(m) };
  const pool = new EventEmitter();
  watchIdleConnections(pool as unknown as Pool, log);
  pool.emit(
    'error',
    Object.assign(new Error('terminating connection host=secret'), { code: '57P01' }),
  );
  expect(lines).toEqual(['idle database connection failed reason=Error:57P01']);

  lines.length = 0;
  const exits: number[] = [];
  let closing = false;
  const lease = new EventEmitter();
  holdExecutionLease(
    lease as unknown as PoolClient,
    log,
    () => closing,
    (code) => exits.push(code),
  );
  lease.emit('error', new Error('Connection terminated unexpectedly'));
  expect(lines).toEqual(['execution lease lost reason=Error']);
  expect(exits).toEqual([1]);

  lines.length = 0;
  closing = true;
  lease.emit('error', new Error('Connection terminated unexpectedly'));
  expect(lines).toEqual([]);
  expect(exits).toEqual([1]);
});

it("types the adapter's verified revocation (403) and keeps any other failure as it is", async () => {
  const failing = (code: string) =>
    adapterAuthority(async () => {
      throw Object.assign(new Error('native adapter authority unavailable'), { code });
    });
  await expect(failing('HTTP_403')({})).rejects.toBeInstanceOf(AuthorityDenied);
  for (const code of ['HTTP_503', 'HTTP_500'])
    await expect(failing(code)({})).rejects.not.toBeInstanceOf(AuthorityDenied);
  const calls: unknown[][] = [];
  const check = adapterAuthority(async (route, body) => {
    calls.push([route, body]);
    return { ok: true };
  });
  await check({ userId: 'U1' });
  await check({ userId: 'U1' }, true);
  expect(calls).toEqual([
    ['/native-authority/check', { userId: 'U1' }],
    ['/native-authority/check', { userId: 'U1', step: true }],
  ]);
});

it('refuses a fork root Slack shows as another message, and keeps any other failure', async () => {
  const failing = (code: string) =>
    adapterForkRoot(async () => {
      throw Object.assign(new Error('native adapter authority unavailable'), { code });
    });
  const identity = { userId: 'U1', channelId: 'C1' };
  const refused = failing('HTTP_403')(identity, '1792940001.000001', 'a'.repeat(32));
  await expect(refused).rejects.toBeInstanceOf(CoordinatorError);
  await expect(refused).rejects.toMatchObject({ code: 'fork_root_unconfirmed' });
  for (const code of ['HTTP_503', 'HTTP_500']) {
    const unavailable = failing(code)(identity, '1792940001.000001', 'a'.repeat(32));
    await expect(unavailable).rejects.not.toBeInstanceOf(CoordinatorError);
    await expect(unavailable).rejects.toMatchObject({ code });
  }
  const calls: unknown[][] = [];
  await adapterForkRoot(async (route, body) => {
    calls.push([route, body]);
    return { ok: true };
  })(identity, '1792940001.000001', 'a'.repeat(32));
  expect(calls).toEqual([
    [
      '/native-authority/fork-root',
      { identity, destinationRootTs: '1792940001.000001', forkId: 'a'.repeat(32) },
    ],
  ]);
});

it('passes the found channels of a cross-post to the adapter and returns its answer', async () => {
  const calls: unknown[][] = [];
  const answer = { outcome: 'checked', channels: [{ id: 'C0FOUND001', name: 'incidents' }] };
  const client = adapterCrossPosts(async (route, body) => {
    calls.push([route, body]);
    return answer;
  });
  const value = { identity: { userId: 'U1' } as never, channels: ['C0FOUND001', 'C0FOUND002'] };
  expect(await client.destinations(value)).toEqual(answer);
  expect(calls).toEqual([['/native-cross-post/destinations', value]]);
});

it('lists and sends through the adapter’s own routes for described sets', async () => {
  const calls: unknown[][] = [];
  const client = adapterCrossPosts(async (route, body) => {
    calls.push([route, body]);
    return { outcome: 'refused', code: 'list_unavailable' };
  });
  const list = { identity: { userId: 'U1' } as never };
  const send = { ...list, target: 'C0FOUND001', described: true } as never;
  await client.channels(list);
  await client.sendListed(send);
  expect(calls).toEqual([
    ['/native-cross-post/channels', list],
    ['/native-cross-post/send-listed', send],
  ]);
});

it('marks an adapter call that surely did not reach the adapter, and only that', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/refused') res.writeHead(401).end();
    else if (req.url === '/unknown') res.writeHead(404).end();
    else if (req.url === '/failed')
      res.writeHead(503).end('{"error":"native_adapter_unavailable"}');
    else res.writeHead(200, { 'content-type': 'application/json' }).end('{"ts":"1"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const call = nativeAdapterCall(`http://127.0.0.1:${port}`, 'synthetic');
  const outcome = (route: string) =>
    call(route, {}).then(
      (value) => value,
      (error: { notSent?: boolean; code?: string }) => ({
        notSent: !!error.notSent,
        code: error.code,
      }),
    );
  try {
    expect(await outcome('/ok')).toEqual({ ts: '1' });
    expect(await outcome('/refused')).toEqual({ notSent: true, code: 'HTTP_401' });
    expect(await outcome('/unknown')).toEqual({ notSent: true, code: 'HTTP_404' });
    // The adapter may have posted before it failed.
    expect(await outcome('/failed')).toEqual({ notSent: false, code: 'HTTP_503' });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  // An adapter that is not there: the connection is refused.
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const free = (gone.address() as AddressInfo).port;
  await new Promise((resolve) => gone.close(resolve));
  const closed = nativeAdapterCall(`http://127.0.0.1:${free}`, 'synthetic');
  await expect(closed('/native-delivery', {})).rejects.toMatchObject({ notSent: true });
  const localhost = nativeAdapterCall(`http://localhost:${free}`, 'synthetic');
  await expect(localhost('/native-delivery', {})).rejects.toMatchObject({ notSent: true });
  // The TCP connect timed out: nothing was sent. A request timeout may have been.
  const failing = (cause: unknown) =>
    vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause });
    });
  try {
    vi.stubGlobal('fetch', failing({ code: 'UND_ERR_CONNECT_TIMEOUT' }));
    await expect(closed('/native-delivery', {})).rejects.toMatchObject({ notSent: true });
    vi.stubGlobal('fetch', failing({ code: 'UND_ERR_HEADERS_TIMEOUT' }));
    await expect(closed('/native-delivery', {})).rejects.not.toHaveProperty('notSent');
  } finally {
    vi.unstubAllGlobals();
  }
});
