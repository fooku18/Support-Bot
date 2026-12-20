/**
 * The client-credentials part of the `tools` suite (T3), in its own container.
 * It serves the real admin application, and calls the agent's real MCP tools
 * against the real CLI runtime, which reaches the OAuth + MCP dummy
 * (tests/fixtures/oauth-mcp) only through the real MCP CONNECT proxy. The
 * dummy's tokens live for 32 seconds, so this takes a little over a minute.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { nativeMcpBinding } from '../../../apps/agent/src/application/bindings/mcp.js';
import { deriveCoordinatorConfig } from '../../../apps/agent/src/application/configuration/config.js';
import { fakeApprovalDb } from '../../../apps/agent/test/mcp-approval-db.js';
import { testSelection } from '../../../apps/agent/test/model-fixture.js';
import {
  MCP_PATH,
  TOKEN_PATH,
  type OauthMcpControls,
  type OauthMcpLogEntry,
} from '../../fixtures/oauth-mcp/server.js';
import { ACTOR, CHANNEL, TEAM, mcpAdmin } from '../mcp-admin.js';

const origin = `https://${process.env.OAUTH_MCP_HOST}`;
const credentials = () =>
  JSON.parse(fs.readFileSync(process.env.OAUTH_MCP_CREDENTIALS!, 'utf8')) as {
    clientId: string;
    clientSecret: string;
  };

/** Sets the dummy's switches and reads its request log. */
function dummy(
  body: { set?: Partial<OauthMcpControls>; rotateSecret?: true; revokeTokens?: true } = {},
): Promise<OauthMcpLogEntry[]> {
  return new Promise((resolve, reject) => {
    http
      .request({ socketPath: process.env.OAUTH_MCP_CONTROL, method: 'POST' }, async (res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk as Buffer);
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (err) {
          reject(err);
        }
      })
      .once('error', reject)
      .end(JSON.stringify(body));
  });
}
const toolCalls = async () => (await dummy()).filter((entry) => entry.rpc === 'tools/call');
const tokenRequests = async () => (await dummy()).filter((entry) => entry.path === TOKEN_PATH);

async function until(what: string, seconds: number, done: () => Promise<boolean>) {
  const end = Date.now() + seconds * 1000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(250);
  }
}

const { db, app, assign } = await mcpAdmin({
  internalToken: process.env.NATIVE_TEST_ADMIN_TOKEN!,
  secretToken: process.env.NATIVE_TEST_SECRET_TOKEN!,
});
http.createServer(app).listen(9883);

const tests: { name: string; status: 'pass' | 'fail'; ms: number; detail: unknown }[] = [];
async function check(name: string, run: () => Promise<unknown>) {
  const started = Date.now();
  let result: Pick<(typeof tests)[number], 'status' | 'detail'>;
  try {
    result = { status: 'pass', detail: await run() };
  } catch (err) {
    result = { status: 'fail', detail: String((err as Error)?.stack ?? err) };
  }
  tests.push({ name, ms: Date.now() - started, ...result });
}

const channel = { teamId: TEAM, channelId: CHANNEL };
const configuration = async () =>
  deriveCoordinatorConfig((await db.currentDocument())!, {
    modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
    admission: { global: 1, perThread: 1 },
    execution: { maxInferenceInvocations: 4 },
  });
const binding = nativeMcpBinding(
  { url: 'http://cli-runtime:9877', token: process.env.NATIVE_TEST_RUNTIME_TOKEN! },
  configuration,
);
/** Binds the assigned server as a new agent run does; null while it is not ready. */
async function bind(name = 'execute_query', codeMode = false) {
  const { signal } = new AbortController();
  const config = await configuration();
  const pins = await binding.accept(config, channel, signal);
  const tool = binding.tools(config, channel, pins, signal, async () => {}, codeMode).mcp_call;
  if (!tool) return null;
  return async (args: Record<string, unknown>) => {
    const answer = (await tool.execute!(
      { server: 'warehouse', tool: name, arguments: args },
      {} as never,
    )) as { result: { ok: boolean; output: string } };
    return answer.result;
  };
}
type Query = NonNullable<Awaited<ReturnType<typeof bind>>>;
let query: Query;
async function bound(): Promise<Query> {
  let found: Query | null = null;
  await until('the server is ready for a run', 10, async () => (found = await bind()) !== null);
  return found!;
}
/** Starts a call and notes when it ends. */
function start(args: Record<string, unknown>) {
  const call = { result: query(args), endedAt: null as number | null };
  const end = () => (call.endedAt = Date.now());
  call.result.then(end, end);
  return call;
}

let id: string;
const detail = () => db.mcp.detail(TEAM, id);
async function update(patch: object) {
  const { server } = await detail();
  await db.mcp.update(ACTOR, TEAM, id, {
    expectedConfigRevision: server.configRevision,
    expectedEndpointRevision: server.endpointRevision,
    ...patch,
  });
}
/** Discovery runs when the catalog is read: at once for a changed server, else after 60 seconds. */
async function discover() {
  const server = { teamId: TEAM, channelId: CHANNEL, serverId: id };
  const response = await fetch(
    'http://cli-runtime:9877/mcp/catalog?' + new URLSearchParams(server),
    { headers: { authorization: `Bearer ${process.env.NATIVE_TEST_RUNTIME_TOKEN}` } },
  );
  await response.body?.cancel();
  return (await detail()).status;
}
/** When the token that the last steps used was requested. */
let issuedAt = 0;
const at = (seconds: number) => sleep(Math.max(0, issuedAt + seconds * 1000 - Date.now()));

await check('a server with client credentials becomes ready through the MCP proxy', async () => {
  await dummy({ set: { expiresIn: 32 } });
  ({ id } = await db.mcp.create(ACTOR, TEAM, {
    slug: 'warehouse',
    label: 'Warehouse',
    endpoint: origin + MCP_PATH,
    authKind: 'client_credentials',
    tokenUrl: origin + TOKEN_PATH,
    ...credentials(),
  }));
  await assign(id);
  await db.mcp.switch(ACTOR, true);
  // The proxy polls the host list every three seconds. A saved change lets the runtime try again.
  await until('the first discovery', 30, async () => {
    await sleep(1000);
    await update({ label: 'Warehouse' });
    return (await discover())?.ready === true;
  });
  const { inventory } = (await detail()).status!;
  issuedAt = Date.now();
  await update({
    mode: 'custom',
    allowed: inventory.map(({ name, schemaHash }) => ({ name, schemaHash })),
  });
  await discover();
  query = await bound();
  return { tools: inventory.map((tool) => tool.name) };
});

await check('results and refusals come back, the secret and `confirmed` do not', async () => {
  const { clientSecret } = credentials();
  const echo = await query({ query: `SELECT '${clientSecret}'` });
  assert(echo.ok && echo.output.includes('[redacted]') && !echo.output.includes(clientSecret));
  for (const [text, answer] of [
    ['SELECT * FROM large_table', 'confirmation_required'],
    ['SELECT over_quota', 'daily_quota_exceeded'],
    ['SELECT too_often', 'rate_limited'],
  ]) {
    const result = await query({ query: text });
    assert(result.ok && result.output.includes(answer!), answer);
  }
  await assert.rejects(query({ query: 'SELECT 1', confirmed: true }), /reserved/);
  assert((await toolCalls()).every((entry) => entry.confirmed === false));
});

await check('parallel calls renew the token once and a call outlives its token', async () => {
  const issued = await tokenRequests();
  const calls = (await toolCalls()).length;
  await at(17);
  await dummy({ set: { callDelayMs: 17_000 } });
  const long = start({ query: 'SELECT slow' });
  await until('the long call', 5, async () => (await toolCalls()).length === calls + 1);
  await dummy({ set: { callDelayMs: 0 } });
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => query({ query: `SELECT ${i}` })),
  );
  assert(results.every((result) => result.ok));
  assert.equal((await tokenRequests()).length, issued.length + 1);
  const result = await long.result;
  assert(result.ok && result.output.includes('SELECT slow'));
  const { token, expiresAt } = issued.at(-1)!;
  assert.equal((await toolCalls())[calls]!.token, token, 'the call used the renewed token');
  assert(long.endedAt! > expiresAt!, 'the call ended before its token expired');
  return { seconds: Math.round((Date.now() - issuedAt) / 1000) };
});

await check('a revoked token is replaced and its call is not replayed', async () => {
  // Past half its life the token is renewed in the background; the next renewal waits 15
  // seconds. The revocation must not overtake this one, so wait until a call uses it.
  const { token } = (await tokenRequests()).at(-1)!;
  await until('a call with the renewed token', 10, async () => {
    assert.equal((await query({ query: 'SELECT 1' })).ok, true);
    return (await toolCalls()).at(-1)!.token === token! + 1;
  });
  const renewed = Date.now();
  const before = (await toolCalls()).length;
  await dummy({ revokeTokens: true });
  const refused = await query({ query: 'SELECT revoked' });
  assert.equal(refused.ok, false);
  const added = (await toolCalls()).slice(before);
  assert.deepEqual(
    added.map((entry) => entry.status),
    [401],
  );
  await sleep(Math.max(0, renewed + 16_000 - Date.now()));
  assert.equal((await query({ query: 'SELECT 2' })).ok, true);
  assert.equal((await detail()).status?.ready, true);
});

await check('a failed refresh takes the server offline but delivers the running call', async () => {
  const calls = (await toolCalls()).length;
  await at(51);
  await dummy({ set: { callDelayMs: 17_000 } });
  const long = start({ query: 'SELECT slower' });
  await until('the long call', 5, async () => (await toolCalls()).length === calls + 1);
  await dummy({
    set: { callDelayMs: 0, failToolsList: true, failTokens: { count: 100, status: 503 } },
  });
  await until('the refresh after 60 seconds', 15, async () => (await discover())?.ready === false);
  const { status } = await detail();
  assert.equal(await bind(), null);
  assert.equal(long.endedAt, null, 'the call ended before the server was seen offline');
  const result = await long.result;
  assert(result.ok && result.output.includes('SELECT slower'));
  return { detail: status?.detail };
});

await check('a rotated secret works again once an admin saves it', async () => {
  await dummy({
    rotateSecret: true,
    set: { failToolsList: false, failTokens: { count: 0, status: 503 } },
  });
  await update({ label: 'Renamed' });
  assert.equal((await discover())?.detail, 'invalid_auth');
  await update({ clientSecret: credentials().clientSecret });
  await discover();
  query = await bound();
  assert.equal((await query({ query: 'SELECT 3' })).ok, true);
});

await check('daily limits count every call and refuse the ones above them', async () => {
  const tool = 'execute_query';
  const limit = (channelId: string | null, calls: number | null) =>
    db.mcpLimits.set(ACTOR, TEAM, id, channelId, tool, calls);
  const counted = async (name = tool) =>
    (await db.mcpLimits.view(TEAM, id, CHANNEL)).tools.find((t) => t.tool === name)?.calls ?? 0;
  const { server } = await detail();
  // The counts below are today's, so they must not cross midnight (UTC).
  const left = 86_400_000 - (Date.now() % 86_400_000);
  if (left < 15_000) await sleep(left);
  // Every call of the checks above was sent once and counted, but for the one to be confirmed.
  // They may have started on the previous day, so this sums all days.
  const usage = await db.get('SELECT SUM(calls) AS calls FROM mcp_usage WHERE tool = ?', tool);
  assert.equal(Number(usage!.calls), (await toolCalls()).length - 1);
  const before = await counted();
  assert.match(
    (await query({ query: 'SELECT * FROM large_table' })).output,
    /confirmation_required/,
  );
  assert.equal(await counted(), before);
  await limit(CHANNEL, before + 1);
  const sent = (await toolCalls()).length;
  const results = await Promise.allSettled([1, 2, 3].map((i) => query({ query: `SELECT ${i}` })));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  for (const result of results)
    if (result.status === 'rejected')
      assert.match(String(result.reason), /limit for this channel .* resets at .*T00:00:00Z/);
  await limit(CHANNEL, null);
  await limit(null, 0);
  await assert.rejects(query({ query: 'SELECT 4' }), /blocked this tool for the workspace/);
  await limit(null, null);
  assert.equal((await query({ query: 'SELECT 5' })).ok, true);
  assert.equal((await toolCalls()).length, sent + 2);
  // A script's calls count like direct ones.
  for (const codeMode of [false, true]) {
    const table = (await bind('get_table', codeMode))!;
    assert.equal((await table({ table: 'a' })).ok, true);
  }
  assert.equal(await counted('get_table'), 2);
  // The limits left the server's revision alone, so `query` kept working.
  assert.equal((await detail()).server.configRevision, server.configRevision);
});

await check(
  'an approved expensive call runs once, counts, and may take over 20 seconds',
  async () => {
    const tool = 'execute_query';
    const { rows, db: approvals } = fakeApprovalDb();
    const { signal } = new AbortController();
    const config = await configuration();
    const pins = await binding.accept(config, channel, signal);
    /** One execution of the tool by the agent: the model's call, or the click that resumes it. */
    async function execute(toolCallId: string, answer?: string) {
      const questions: string[] = [];
      const { mcp_call } = binding.approvable(config, channel, pins, signal, async () => {}, {
        resuming: answer !== undefined,
        runId: 'run',
        requester: ACTOR,
        db: approvals,
        ...(answer ? { clicked: { toolCallId, answer } } : {}),
        log: () => {},
      });
      const result = (await mcp_call!.execute!(
        { server: 'warehouse', tool, arguments: { query: 'SELECT * FROM large_table' } },
        {
          agent: {
            toolCallId,
            resumeData: answer,
            suspend: async (payload: { question: string }) => void questions.push(payload.question),
          },
        } as never,
      )) as { result?: { ok: boolean; output: string }; error?: string } | undefined;
      return { result, questions };
    }
    const counted = async () =>
      (await db.mcpLimits.view(TEAM, id, CHANNEL)).tools.find((t) => t.tool === tool)?.calls ?? 0;
    const left = 86_400_000 - (Date.now() % 86_400_000);
    if (left < 45_000) await sleep(left);
    const before = await counted();
    const sent = (await toolCalls()).length;

    const asked = await execute('call-1');
    assert.equal(asked.questions.length, 1);
    assert.match(asked.questions[0]!, /SELECT \* FROM large_table[^]*\*Run\*/);
    assert.equal(await counted(), before, 'the question was given back');
    await dummy({ set: { callDelayMs: 25_000 } });
    const started = Date.now();
    const { result } = await execute('call-1', 'Run');
    await dummy({ set: { callDelayMs: 0 } });
    assert(result?.result?.ok, JSON.stringify(result));
    assert(Date.now() - started >= 25_000);
    assert.match((await execute('call-1', 'Run')).result!.error!, /already ran once/);
    assert.deepEqual(
      (await toolCalls()).slice(sent).map((entry) => entry.confirmed),
      [false, true],
    );
    assert.equal(await counted(), before + 1);

    // A limit that is reached between the card and the click.
    await execute('call-2');
    await db.mcpLimits.set(ACTOR, TEAM, id, CHANNEL, tool, before + 1);
    assert.match((await execute('call-2', 'Run')).result!.error!, /not run: The daily limit/);
    await db.mcpLimits.set(ACTOR, TEAM, id, CHANNEL, tool, null);
    assert.equal(rows.get('run/call-2')!.failure, 'limit_channel');
    assert.equal((await toolCalls()).length, sent + 3);
  },
);

await check('only the two configured URLs were requested', async () => {
  const paths = [...new Set((await dummy()).map((entry) => entry.path))].sort();
  assert.deepEqual(paths, [MCP_PATH, TOKEN_PATH].sort());
  const audit = JSON.stringify([await db.listAudit(500), await detail()]);
  assert(!audit.includes(credentials().clientSecret));
});

fs.writeFileSync(
  path.join(process.env.NATIVE_TEST_ROOT!, 'mcp-client-credentials-report.json'),
  JSON.stringify({ suite: 'tools', tests }, null, 2),
);
for (const test of tests) console.log(`${test.status} ${test.name} ${test.ms} ms`);
process.exit(tests.every((test) => test.status === 'pass') ? 0 : 1);
