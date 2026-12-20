import { expect, it, vi } from 'vitest';
import { MCP_PROFILE, McpSession, type McpFetch } from '../../src/integrations/mcp/mcp-client.js';
import { clientCredentialsTokens } from '../../../tool-runtime/src/mcp-client-credentials.js';
import { fakeDatadog } from './helpers/datadog-mcp.js';

const client = {
  tokenUrl: 'https://fixture.example/oauth/token',
  clientId: 'reader:1',
  clientSecret: 'synthetic/secret"value',
};
const token = (n: number) => `synthetic-access-token-${n}`;
const issued = (n: number, lifetime = 100) =>
  Response.json({ access_token: token(n), token_type: 'bearer', expires_in: lifetime });

/** A source on a clock the test moves; by default each request issues the next token for 100 s. */
function fixture(answer: (n: number) => Response | Promise<Response> = (n) => issued(n)) {
  const clock = { seconds: 0 };
  let requests = 0;
  const send = vi.fn<McpFetch>(async () => answer(++requests));
  const source = clientCredentialsTokens(client, send, { now: () => clock.seconds * 1000 });
  return { clock, send, source };
}

it('asks the token URL once for parallel requests, with the client in the Basic header', async () => {
  const { send, source } = fixture();
  expect(await Promise.all(Array.from({ length: 8 }, () => source.get()))).toEqual(
    Array(8).fill(token(1)),
  );
  expect(send).toHaveBeenCalledOnce();
  const [url, init] = send.mock.calls[0]!;
  expect(url.href).toBe(client.tokenUrl);
  expect(init).toMatchObject({ method: 'POST', body: 'grant_type=client_credentials' });
  const basic = new Headers(init.headers).get('authorization')!.replace('Basic ', '');
  // RFC 6749 section 2.3.1: both parts are form-encoded first.
  expect(Buffer.from(basic, 'base64').toString()).toBe('reader%3A1:synthetic%2Fsecret%22value');
});

it('renews once in the background after half the lifetime and waits only near the end', async () => {
  let release = () => {};
  const { clock, send, source } = fixture(async (n) => {
    if (n === 2) await new Promise<void>((ok) => (release = ok));
    return issued(n);
  });
  expect(await source.get()).toBe(token(1));
  clock.seconds = 49;
  await source.get();
  expect(send).toHaveBeenCalledTimes(1);
  clock.seconds = 50;
  expect(await Promise.all([source.get(), source.get(), source.get()])).toEqual(
    Array(3).fill(token(1)),
  );
  expect(send).toHaveBeenCalledTimes(2);
  // A tenth of the lifetime before it expires, the token is no longer handed out.
  clock.seconds = 90;
  const waiting = [source.get(), source.get()];
  release();
  expect(await Promise.all(waiting)).toEqual([token(2), token(2)]);
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps a valid token when a renewal fails, and spaces the attempts', async () => {
  const { clock, send, source } = fixture((n) =>
    n === 1
      ? issued(1)
      : new Response(null, { status: 503, headers: n === 3 ? { 'retry-after': '25' } : {} }),
  );
  const attempts = async (seconds: number) => {
    clock.seconds = seconds;
    expect(await source.get()).toBe(token(1));
    await vi.waitFor(async () => expect(await source.get()).toBe(token(1)));
    return send.mock.calls.length;
  };
  await source.get();
  expect(await attempts(50)).toBe(2);
  expect(await attempts(64)).toBe(2);
  expect(await attempts(65)).toBe(3);
  // The third answer asked for 25 seconds, which is longer than the usual 15.
  expect(await attempts(89)).toBe(3);
  clock.seconds = 89.5;
  await source.get();
  clock.seconds = 95;
  await expect(source.get()).rejects.toMatchObject({ category: 'token_unavailable' });
  expect(send).toHaveBeenCalledTimes(4);
});

it('drops a refused token only while it is the current one', async () => {
  const { clock, send, source } = fixture();
  await source.get();
  clock.seconds = 90;
  expect(await source.get()).toBe(token(2));
  source.refused(token(1));
  expect(await source.get()).toBe(token(2));
  source.refused(token(2));
  // It was issued less than 15 seconds ago: another one would hardly do better.
  await expect(source.get()).rejects.toMatchObject({ category: 'invalid_auth', httpStatus: null });
  expect(send).toHaveBeenCalledTimes(2);
  clock.seconds = 105;
  expect(await source.get()).toBe(token(3));
});

it.each([
  ['invalid_auth', () => Response.json({ error: 'invalid_client' }, { status: 401 })],
  ['invalid_auth', () => Response.json({ error: 'invalid_scope' }, { status: 400 })],
  ['token_unavailable', () => new Response(null, { status: 429 })],
  ['token_unavailable', () => new Response(null, { status: 503 })],
  [
    'token_unavailable',
    () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }),
  ],
  ['token_unavailable', () => Promise.reject(new Error('timed out'))],
  ['token_unavailable', () => new Response('<html>')],
  ['token_unavailable', () => Response.json(null)],
  ['token_unavailable', () => Response.json({ access_token: token(1), token_type: 'bearer' })],
  ['token_unavailable', () => issued(1, 0)],
  [
    'token_unavailable',
    () => Response.json({ access_token: token(1), token_type: 'mac', expires_in: 60 }),
  ],
  [
    'token_unavailable',
    () =>
      Response.json({
        access_token: 'line\r\nbreak-in-token',
        token_type: 'bearer',
        expires_in: 60,
      }),
  ],
  [
    'token_unavailable',
    () =>
      Response.json({
        access_token: token(1),
        token_type: 'bearer',
        expires_in: 60,
        padding: 'x'.repeat(16_384),
      }),
  ],
] as const)('reports %s for a failed token request (case %#)', async (category, answer) => {
  const { send, source } = fixture(answer);
  for (let i = 0; i < 2; i++)
    await expect(source.get()).rejects.toMatchObject({ category, httpStatus: null });
  expect(send).toHaveBeenCalledOnce();
});

it('redacts the secret in every form and each token until its last request has ended', async () => {
  const { clock, source } = fixture();
  await source.get();
  clock.seconds = 60;
  await source.get();
  await vi.waitFor(() => expect(source.secrets()).toContain(token(2)));
  const basic = Buffer.from('reader%3A1:synthetic%2Fsecret%22value').toString('base64');
  expect(source.secrets()).toEqual(
    expect.arrayContaining([
      client.clientSecret,
      'synthetic%2Fsecret%22value',
      'synthetic/secret\\"value',
      basic,
      token(1),
    ]),
  );
  clock.seconds = 159;
  expect(source.secrets()).toContain(token(1));
  clock.seconds = 160;
  expect(source.secrets()).not.toContain(token(1));
  expect(source.secrets()).toContain(token(2));
});

it('closes a client that failed only after the calls running on it', async () => {
  let release = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  const peer = fakeDatadog({
    tools: [{ name: 'read', inputSchema: { type: 'object' } }],
    call: async (_name, args) => {
      if (args.fail) return 500;
      await held;
      return { content: [{ type: 'text', text: `done ${token(1)}` }] };
    },
  });
  const url = new URL('https://fixture.example/mcp');
  const { source } = fixture();
  const session = new McpSession({
    requestUrl: url,
    endpoint: url.href,
    profile: MCP_PROFILE,
    token: source,
    fetchImpl: peer.fetchImpl,
  });
  const bounds = { timeoutMs: 5000, maxOutputBytes: 1000 };
  await session.listTools(1000, ['read']);
  const running = session.callTool('read', {}, bounds);
  expect(await session.callTool('read', { fail: true }, bounds)).toMatchObject({
    errorCategory: 'upstream_error',
  });
  // The next request starts on a new client while the first call still runs.
  await session.listTools(1000, ['read']);
  expect(peer.sessions()).toBe(2);
  release();
  expect(await running).toMatchObject({ status: 'completed', output: 'done [redacted]' });
  await session.close();
});
