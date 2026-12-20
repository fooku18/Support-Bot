import http from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeMcpBinding } from '../../src/application/bindings/mcp.js';
import { replyParts } from '../../src/domain/delivery/slack-charts.js';
import { mcpCatalogHash } from '../../src/integrations/mcp/mcp-client.js';
import {
  estimateText,
  MCP_CARD_CHARS,
  mcpApprovalCard,
} from '../../src/mastra/tools/mcp-approval.js';
import { rehash } from '../config-fixture.js';
import { fakeApprovalDb } from '../mcp-approval-db.js';
import { testSelection } from '../model-fixture.js';

const channel = { teamId: 'TTEAM', channelId: 'CTEST' };
const assigned = {
  id: '1'.repeat(24),
  slug: 'warehouse',
  label: 'Warehouse',
  ready: true,
  detail: null as string | null,
  endpointDigest: 'a'.repeat(64),
  endpointRevision: 2,
  grantGeneration: 3,
};
type Server = typeof assigned;
const inputSchema = {
  type: 'object',
  properties: { sql: { type: 'string' }, limit: { type: 'integer' } },
  required: ['sql'],
};
const served = (extra: object = {}) => [{ name: 'query', description: '', inputSchema, ...extra }];
const CONFIRMATION = { error: 'confirmation_required', estimated_bytes: 41_000_000_000 };
const CONFIRM = {
  status: 'completed',
  output: JSON.stringify(CONFIRMATION),
  confirmation: CONFIRMATION,
};
/** Backticks, Markdown, a mention and a channel reference: everything Slack could render. */
const SQL =
  'SELECT `a`, "*b*", \'<@U0123456789>\'\nFROM `p.d.t` -- ```\n```\nWHERE x < 1 & y > 2 _z_ ~q~ [l](https://example.com)';

function config(servers: Server[], granted = true) {
  let document = compileDocument(1, {
    installations: [
      {
        teamId: 'TTEAM',
        teamName: 'Test',
        botId: 'BBOT',
        botUserId: 'UBOT',
        trustedBotSenders: [],
      },
    ],
    channels: [{ ...channel, enabled: true }],
    mcpAssignments: new Map([['TTEAM/CTEST', servers]]),
  });
  if (!granted) {
    const [binding] = document.authorizationPolicy.bindings as { roles: string[] }[];
    binding!.roles = binding!.roles.filter((role) => !role.startsWith('mcp-'));
    document = rehash(document);
  }
  return deriveCoordinatorConfig(document, {
    modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
    admission: { global: 1, perThread: 1 },
    execution: { maxInferenceInvocations: 4 },
  });
}

const close: (() => void)[] = [];
afterEach(() => {
  for (const stop of close.splice(0)) stop();
});

/** The agent's real binding against a scripted tool runtime. */
async function fixture() {
  const state = {
    servers: [assigned] as Server[],
    granted: true,
    /** Runs once while a catalog request is being answered. */
    duringCatalog: undefined as (() => void) | undefined,
    tools: served(),
    /** Answers one POST; `destroy` drops its connection after the call was received. */
    reply: ((body) => (body.confirmed ? { status: 'completed', output: '42' } : CONFIRM)) as (
      body: Record<string, unknown>,
    ) => unknown,
    guard: async () => {},
  };
  const bodies: Record<string, unknown>[] = [];
  const peer = http
    .createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        const { tools } = state;
        const toolCatalogHash = mcpCatalogHash({ tools, excludedTools: [] });
        const answer = JSON.stringify({ ...state.servers[0], tools, toolCatalogHash });
        state.duringCatalog?.();
        state.duringCatalog = undefined;
        res.end(answer);
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      bodies.push(body);
      const reply = await state.reply(body);
      if (reply === 'destroy') res.destroy();
      else res.end(JSON.stringify(reply));
    })
    .listen(0, '127.0.0.1');
  await once(peer, 'listening');
  close.push(() => {
    peer.closeAllConnections();
    peer.close();
  });
  const { port } = peer.address() as { port: number };
  const binding = nativeMcpBinding(
    { url: 'http://127.0.0.1:' + port, token: 'synthetic-runtime' },
    async () => config(state.servers, state.granted),
  );
  const { signal } = new AbortController();
  const pins = await binding.accept(config(state.servers), channel, signal);
  const { rows, db } = fakeApprovalDb();
  const lines: string[] = [];
  /** One execution of the tool in a fresh segment, as Mastra runs it. */
  async function run(
    options: {
      clicked?: { toolCallId: string; answer: string };
      resumeData?: string;
      runId?: string;
      args?: Record<string, unknown>;
    } = {},
  ) {
    const { mcp_call } = binding.approvable(
      config(state.servers),
      channel,
      pins,
      signal,
      () => state.guard(),
      {
        resuming: options.resumeData !== undefined,
        runId: options.runId ?? 'run-1',
        requester: 'U0REQUESTER',
        db,
        ...(options.clicked ? { clicked: options.clicked } : {}),
        log: (line) => lines.push(line),
      },
    );
    const suspend = vi.fn(async (_: { question: string; options: { label: string }[] }) => {});
    const result = (await mcp_call!.execute!(
      { server: 'warehouse', tool: 'query', arguments: options.args ?? { sql: SQL, limit: 5 } },
      {
        agent: { suspend, resumeData: options.resumeData, toolCallId: 'call-1', messages: [] },
      } as never,
    )) as { result?: { ok: boolean; output: string }; error?: string } | undefined;
    return { result, suspend };
  }
  const click = (answer = 'Run', runId?: string) =>
    run({ clicked: { toolCallId: 'call-1', answer }, resumeData: answer, ...(runId && { runId }) });
  const confirmed = () => bodies.filter((body) => body.confirmed !== undefined);
  const row = (runId = 'run-1') => rows.get(`${runId}/call-1`);
  return { state, bodies, confirmed, binding, pins, rows, row, lines, run, click };
}

describe('the approval card', () => {
  const row = (args: Record<string, unknown>, estimate = 'estimated_bytes: 1') => ({
    pin: { ...assigned, toolCatalogHash: 'c' },
    tool: 'query',
    arguments: JSON.stringify(args),
    estimate,
  });
  /** What Slack shows as preformatted text, block by block. */
  const shown = (card: string) =>
    replyParts(card).flatMap((part) =>
      part.kind === 'verbatim' ? [part.block.elements[0].elements[0].text] : [],
    );

  it('shows server, tool, estimate and every argument verbatim as preformatted text', () => {
    const card = mcpApprovalCard('Warehouse', row({ sql: SQL, limit: 5, dry: false }))!;
    expect(shown(card)).toEqual([
      'Server: Warehouse (warehouse)\nTool: query',
      'estimated_bytes: 1',
      SQL,
      JSON.stringify({ limit: 5, dry: false }, null, 2),
    ]);
    expect(card).toContain('estimate, not the final cost');
  });

  it('shows hidden characters of an argument as escapes instead of nothing', () => {
    const sql = 'SELECT 1 \u202e-- \u200bx\u00a0';
    const card = mcpApprovalCard('Warehouse', row({ sql }))!;
    expect(card).not.toMatch(/[\u202e\u200b\u00a0]/);
    expect(card).toContain('\\u202e-- \\u200bx\\u00a0');
    expect(JSON.parse(shown(card).at(-1)!)).toEqual({ sql });
  });

  it('refuses a card that does not fit instead of cutting it', () => {
    expect(mcpApprovalCard('Warehouse', row({ sql: 'x'.repeat(MCP_CARD_CHARS) }))).toBeNull();
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`a${i}`, 'v']));
    expect(mcpApprovalCard('Warehouse', row(many))).toBeNull();
    const fits = mcpApprovalCard('Warehouse', row({ sql: 'x'.repeat(MCP_CARD_CHARS - 1_000) }))!;
    expect(fits.length).toBeLessThanOrEqual(MCP_CARD_CHARS);
  });

  it("repeats the server's figures and bounds what it can add to the card", () => {
    expect(estimateText({ ...CONFIRMATION, note: 'full scan' })).toBe(
      'estimated_bytes: 41000000000 (41 GB)\nnote: full scan',
    );
    expect(estimateText({ error: 'confirmation_required' })).toBe('The server gave no figure.');
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, i]));
    expect(estimateText({ ...many, long: 'x'.repeat(5_000) })).toMatch(/\(9 more not shown\)$/);
    // A line break cannot fake another field.
    expect(estimateText({ a: '1\nb: 2' })).toBe('a: "1\\nb: 2"');
  });
});

describe('an expensive MCP call', () => {
  it('asks only when the tool itself wants a confirmation', async () => {
    const f = await fixture();
    f.state.reply = () => ({ status: 'completed', output: '42' });
    const { result, suspend } = await f.run();
    expect(result).toEqual({ result: { ok: true, output: '42' } });
    expect(suspend).not.toHaveBeenCalled();
    expect(f.rows.size).toBe(0);
    // The text alone asks nothing: only the runtime's classification does.
    f.state.reply = () => ({ status: 'completed', output: CONFIRM.output });
    expect((await f.run()).suspend).not.toHaveBeenCalled();
    expect(f.lines).toEqual([]);
  });

  it("stores the call, then sends exactly that once, confirmed, after the requester's click", async () => {
    const f = await fixture();
    const { result, suspend } = await f.run();
    expect(result).toBeUndefined();
    expect(suspend.mock.calls.map(([payload]) => payload)).toEqual([
      {
        question: expect.stringContaining('41000000000 (41 GB)'),
        options: [{ label: 'Run' }, { label: 'Cancel' }],
      },
    ]);
    expect(f.row()).toMatchObject({ outcome: 'prepared', requester: 'U0REQUESTER' });
    expect(f.confirmed()).toEqual([]);

    // The stored arguments count, not those of the resumed call.
    f.state.reply = (body) => {
      expect(f.row()!.outcome).toBe('claimed');
      return body.confirmed === true && { status: 'completed', output: '42' };
    };
    const resumed = await f.run({
      clicked: { toolCallId: 'call-1', answer: 'Run' },
      resumeData: 'Run',
      args: { sql: 'DROP TABLE t' },
    });
    expect(resumed.result).toEqual({ result: { ok: true, output: '42' } });
    const { confirmed, ...sent } = f.confirmed()[0]!;
    expect(confirmed).toBe(true);
    expect(sent).toEqual(f.bodies[0]);
    expect(sent.arguments).toEqual({ sql: SQL, limit: 5 });
    expect(f.row()!.outcome).toBe('completed');

    // A second click or a replay sends nothing again.
    expect((await f.click()).result!.error).toContain('already ran once');
    expect(f.confirmed()).toHaveLength(1);
    expect(f.lines.map((line) => line.split(' ')[1])).toEqual([
      'outcome=prepared',
      'outcome=completed',
    ]);
    expect(f.lines.join()).not.toContain('SELECT');
  });

  it.each([
    ['Cancel', { clicked: { toolCallId: 'call-1', answer: 'Cancel' }, resumeData: 'Cancel' }],
    ['a typed Run', { resumeData: 'Run' }],
    [
      'a click on another call',
      { clicked: { toolCallId: 'call-0', answer: 'Run' }, resumeData: 'Run' },
    ],
  ])('sends nothing after %s, also not on a later click', async (_name, answer) => {
    const f = await fixture();
    await f.run();
    expect((await f.run(answer)).result!.error).toContain('did not press Run');
    expect(f.row()).toMatchObject({ outcome: 'failed', failure: 'declined' });
    expect((await f.click()).result!.error).toContain('The call was not run');
    expect(f.confirmed()).toEqual([]);
  });

  it('claims the call once for two resumes at the same time', async () => {
    const f = await fixture();
    await f.run();
    const results = await Promise.all([f.click(), f.click()]);
    expect(f.confirmed()).toHaveLength(1);
    expect(results.filter(({ result }) => result!.result)).toHaveLength(1);
  });

  it('keeps the approvals of two runs with the same tool-call ID apart', async () => {
    const f = await fixture();
    await f.run({ args: { sql: 'SELECT 1' } });
    await f.run({ runId: 'run-2', args: { sql: 'SELECT 2' } });
    await f.click('Run', 'run-2');
    expect(f.confirmed().map((body) => body.arguments)).toEqual([{ sql: 'SELECT 2' }]);
    expect([f.row()!.outcome, f.row('run-2')!.outcome]).toEqual(['prepared', 'completed']);
  });

  it('refuses a call that does not fit on the card and names the way out', async () => {
    const f = await fixture();
    const { result, suspend } = await f.run({ args: { sql: 'x'.repeat(MCP_CARD_CHARS) } });
    expect(result!.error).toContain('shorter query');
    expect(suspend).not.toHaveBeenCalled();
    expect(f.rows.size).toBe(0);
  });

  it.each([
    ['server_unassigned', (s) => (s.servers = [])],
    ['server_unassigned', (s) => (s.servers = [{ ...assigned, id: '2'.repeat(24) }])],
    ['server_changed', (s) => (s.servers = [{ ...assigned, grantGeneration: 4 }])],
    ['server_changed', (s) => (s.servers = [{ ...assigned, endpointRevision: 3 }])],
    ['server_changed', (s) => (s.tools = served({ outputSchema: { type: 'object' } }))],
    ['server_unavailable', (s) => (s.servers = [{ ...assigned, ready: false, detail: 'x' }])],
  ] as [string, (state: Awaited<ReturnType<typeof fixture>>['state']) => void][])(
    'settles the record and sends nothing after a change: %s (%#)',
    async (failure, change) => {
      const f = await fixture();
      await f.run();
      change(f.state);
      expect((await f.click()).result!.error).toMatch(/^The call was not run/);
      expect(f.row()).toMatchObject({ outcome: 'failed', failure });
      expect(f.confirmed()).toEqual([]);
      expect(f.lines.at(-1)).toContain(`outcome=failed`);
      expect(f.lines.at(-1)).toContain(`reason=${failure}`);
    },
  );

  it.each([
    ['the server is unassigned', 'server_unassigned', (s) => (s.servers = [])],
    ['`mcp.use` is revoked', 'server_unassigned', (s) => (s.granted = false)],
    [
      'the grant changes',
      'server_changed',
      (s) => (s.servers = [{ ...assigned, grantGeneration: 4 }]),
    ],
    [
      'the server goes offline',
      'server_unavailable',
      (s) => (s.servers = [{ ...assigned, ready: false, detail: 'x' }]),
    ],
    [
      'the run loses its authority',
      'revoked',
      (s) =>
        (s.guard = async () => {
          throw new Error('authorization_revoked');
        }),
    ],
  ] as [string, string, (state: Awaited<ReturnType<typeof fixture>>['state']) => void][])(
    'sends nothing if %s while the catalog is checked after the click',
    async (_name, failure, change) => {
      const f = await fixture();
      await f.run();
      const changed = vi.fn(() => change(f.state));
      f.state.duringCatalog = changed;
      if (failure === 'revoked') await expect(f.click()).rejects.toThrow('authorization_revoked');
      else expect((await f.click()).result!.error).toMatch(/^The call was not run/);
      expect(changed).toHaveBeenCalledOnce();
      expect(f.confirmed()).toEqual([]);
      expect(f.row()).toMatchObject({ outcome: 'failed', failure });
    },
  );

  it('settles the record when the run lost its authority', async () => {
    const f = await fixture();
    await f.run();
    f.state.guard = async () => {
      throw new Error('authorization_revoked');
    };
    await expect(f.click()).rejects.toThrow('authorization_revoked');
    expect(f.row()).toMatchObject({ outcome: 'failed', failure: 'revoked' });
    expect(f.confirmed()).toEqual([]);
  });

  it.each([
    ['limit_channel', { status: 'not_run', refused: 'limit_channel', output: 'It resets at 0:00' }],
    ['limits', { status: 'not_run', refused: 'limits', output: 'x' }],
    ['server_changed', { status: 'not_run', refused: 'binding', output: 'x' }],
    ['server_changed', { status: 'not_run', refused: 'confirmation', output: 'x' }],
    ['confirmation_required', CONFIRM],
    ['rate_limit', { status: 'failed', errorCategory: 'rate_limit', output: 'Too many' }],
  ])('reports a call that did not run as %s and does not retry it', async (failure, reply) => {
    const f = await fixture();
    await f.run();
    f.state.reply = () => reply;
    const { result } = await f.click();
    expect(result!.error).toMatch(/^The call was not run/);
    if (failure === 'limit_channel') expect(result!.error).toContain('It resets at 0:00');
    expect(f.row()).toMatchObject({ outcome: 'failed', failure });
    await f.click();
    expect(f.confirmed()).toHaveLength(1);
  });

  it.each([
    ['a lost connection', 'destroy'],
    ['a timeout', { status: 'failed', errorCategory: 'timeout', output: 'x' }],
    ['an answer without a known category', { status: 'failed', output: 'x' }],
  ])('reports %s as unknown and never repeats the call', async (_name, reply) => {
    const f = await fixture();
    await f.run();
    f.state.reply = () => reply;
    expect((await f.click()).result!.error).toContain('outcome of the approved call is unknown');
    expect(f.row()!.outcome).toBe('uncertain');
    expect((await f.click()).result!.error).toContain('unknown');
    expect(f.confirmed()).toHaveLength(1);
  });

  it('never repeats a call that a crash interrupted after its claim', async () => {
    const f = await fixture();
    await f.run();
    f.row()!.outcome = 'claimed';
    expect((await f.click()).result!.error).toContain('unknown');
    expect(f.confirmed()).toEqual([]);
  });

  it("passes the tool's own error on as a call that ran", async () => {
    const f = await fixture();
    await f.run();
    f.state.reply = () => ({ status: 'failed', errorCategory: 'tool_error', output: 'bad SQL' });
    expect((await f.click()).result).toEqual({ result: { ok: false, output: 'bad SQL' } });
    expect(f.row()!.outcome).toBe('completed');
  });

  it('withholds the result if the server was removed while the call ran', async () => {
    const f = await fixture();
    await f.run();
    f.state.reply = () => {
      f.state.servers = [];
      return { status: 'completed', output: 'private rows' };
    };
    const { result } = await f.click();
    expect(result!.error).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain('private rows');
    expect(f.row()!.outcome).toBe('completed');
  });

  it('keeps the plain answer in runs without a requester who can approve', async () => {
    const f = await fixture();
    const signal = new AbortController().signal;
    for (const codeMode of [false, true]) {
      const { mcp_call } = f.binding.tools(
        config([assigned]),
        channel,
        f.pins,
        signal,
        async () => {},
        codeMode,
      );
      const suspend = vi.fn();
      expect(
        await mcp_call!.execute!({ server: 'warehouse', tool: 'query', arguments: { sql: SQL } }, {
          agent: { suspend, toolCallId: 'call-1', messages: [] },
        } as never),
      ).toEqual({ result: { ok: true, output: CONFIRM.output } });
      expect(suspend).not.toHaveBeenCalled();
    }
    expect(f.rows.size).toBe(0);
    expect(f.confirmed()).toEqual([]);
  });

  it('offers the tool without a server only to settle a suspended approval', async () => {
    const f = await fixture();
    const approval = { runId: 'run-1', requester: 'U1', db: {} as never, log: () => {} };
    const offered = (resuming: boolean) =>
      Object.keys(
        f.binding.approvable(config([]), channel, [], AbortSignal.abort(), async () => {}, {
          ...approval,
          resuming,
        }),
      );
    expect(offered(false)).toEqual([]);
    expect(offered(true)).toEqual(['mcp_call']);
  });
});
