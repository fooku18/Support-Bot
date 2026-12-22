/* eslint-disable @typescript-eslint/no-explicit-any -- Mastra's recorded messages and durable test handles */
import contract from '../../fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { respond } from '../../../apps/model-stub/src/directives.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { mcpCatalogHash } from '../../../apps/agent/src/integrations/mcp/mcp-client.js';

const servers = ['alpha', 'bravo', 'charlie'].map((slug, i) => ({
  id: String(i + 1).repeat(24),
  slug,
  label: slug,
  ready: true,
  detail: null,
  endpointDigest: String(i + 1).repeat(64),
  endpointRevision: 1,
  grantGeneration: 1,
}));
const [alpha, bravo] = servers;
const schema = {
  type: 'object',
  properties: { limit: { type: 'integer' } },
  additionalProperties: false,
};
export const mcpFixture = {
  assigned: servers.slice(0, 2),
  drift: false,
  down: false,
  whenToUse: 'First text.',
  mcpToolsPrompt: undefined as string | undefined,
  mode: '',
  step: 0,
  /** The model made its call; `mcp_call` is in its tool list from the start or after a search. */
  called: false,
  requests: [] as string[],
  calls: [] as string[],
  /** Mode `approve`: the calls that the model makes in its one step, by their `limit`. */
  asks: [] as number[],
  /** The `limit` of each confirmed call that arrived. */
  confirmed: [] as number[],
  /** Drops the connection of a confirmed call once it arrived. */
  lose: false,
  /** A confirmed call is answered once this settles. */
  held: undefined as Promise<void> | undefined,
};
const CONFIRMATION = { error: 'confirmation_required', estimated_bytes: 41_000_000_000 };
export function mcpPeer(url: string, bytes: string) {
  const request = new URL(url, 'http://fixture');
  const id = request.searchParams.get('serverId');
  if (request.pathname === '/mcp/catalog') {
    mcpFixture.requests.push(id!);
    const server = servers.find((s) => s.id === id);
    if (!server || (server === bravo && mcpFixture.down)) return { ready: false };
    const tools = [
      {
        name: 'get_fact',
        description: 'Untrusted catalog annotation',
        inputSchema: {
          ...schema,
          ...(server === alpha && mcpFixture.drift ? { required: ['limit'] } : {}),
        },
      },
    ];
    if (mcpFixture.mode === 'l2') {
      const org = contract['tools/list'].result.tools.find((t) => t.name === 'get_org_chart')!;
      return {
        ...server,
        tools: [org],
        toolCatalogHash: mcpCatalogHash({ tools: [org], excludedTools: [] }),
      };
    }
    return {
      ...server,
      tools: tools.map((tool) =>
        server === alpha ? { ...tool, whenToUse: mcpFixture.whenToUse } : tool,
      ),
      toolCatalogHash: mcpCatalogHash({ tools, excludedTools: [] }),
    };
  }
  const b = JSON.parse(bytes);
  const server = servers.find((s) => s.id === b.serverId);
  assert(server && mcpFixture.assigned.includes(server));
  assert.equal(b.codeMode, mcpFixture.mode === 'code' ? true : undefined);
  if (mcpFixture.mode === 'l2') {
    assert.equal(b.name, 'get_org_chart');
    assert.deepEqual(b.arguments, { max_depth: 1 });
    mcpFixture.calls.push(server.slug);
    return { status: 'completed', output: contract['tools/call'].result.content[0]!.text };
  }
  assert.equal(b.name, 'get_fact');
  if (mcpFixture.mode === 'approve') {
    if (b.confirmed === undefined)
      return {
        status: 'completed',
        output: JSON.stringify(CONFIRMATION),
        confirmation: CONFIRMATION,
      };
    assert.equal(b.confirmed, true);
    mcpFixture.confirmed.push(b.arguments.limit);
    return { status: 'completed', output: 'FACT_' + b.arguments.limit };
  }
  assert.equal(b.confirmed, undefined);
  if (b.arguments.limit === 42) return { status: 'not_run', output: 'MCP binding unavailable' };
  mcpFixture.calls.push(server.slug);
  return { status: 'completed', output: 'FACT_' + server.slug };
}
export async function mcpReply(body: any) {
  const system = [body.system].flat().map((part: any) => part?.text ?? part);
  mcpFixture.mcpToolsPrompt = /<mcp_tools>[^]*<\/mcp_tools>/.exec(system.join('\n'))?.[0];
  if (mcpFixture.mode === 'l2') return (await respond(body)).content;
  const names = body.tools.map((t: any) => t.name);
  const step = mcpFixture.step++;
  const tool = (name: string, input: unknown) => {
    assert(names.includes(name), 'provider called unloaded ' + name);
    // A run that is resumed in another mode must not use an ID twice.
    const id = `mcp-fixture-${mcpFixture.mode}-${step}`;
    return [{ type: 'tool_use', id, name, input }];
  };
  if (mcpFixture.mode === 'finish') return [{ type: 'text', text: 'Finished without replay.' }];
  // The result of each call comes back as the answer.
  if (mcpFixture.mode === 'approve') {
    // A run that cannot ask finds the tool only through the search.
    if (!names.includes('mcp_call')) return tool('search_tools', { query: 'mcp_call' });
    const parts = [body.messages.at(-1).content].flat();
    const results = parts.filter((part: any) => part?.type === 'tool_result');
    if (results.length && mcpFixture.called)
      return [{ type: 'text', text: 'Results: ' + JSON.stringify(results.map((r) => r.content)) }];
    mcpFixture.called = true;
    return mcpFixture.asks.map((limit, i) => ({
      type: 'tool_use',
      id: 'mcp-approve-' + i,
      name: 'mcp_call',
      input: { server: 'alpha', tool: 'get_fact', arguments: { limit } },
    }));
  }
  if (mcpFixture.mode === 'suspend' || (mcpFixture.mode === 'lost' && mcpFixture.called))
    return tool('ask_user', { question: 'Resume this read?' });
  const code = mcpFixture.mode === 'code';
  const name = code ? 'execute_typescript' : 'mcp_call';
  if (step === 0 && !names.includes(name)) return tool('search_tools', { query: name });
  if (!mcpFixture.called && names.includes(name)) {
    mcpFixture.called = true;
    if (mcpFixture.mode === 'revoke') mcpFixture.assigned = [bravo!];
    return code
      ? tool(name, {
          code: `
      const names = (await external_mcp_describe_tools({})).data;
      const a = await external_mcp_call({server:"alpha",tool:"get_fact",arguments:{}});
      const b = await external_mcp_call({server:"bravo",tool:"get_fact",arguments:{}});
      let denied = false;
      try { await external_mcp_describe_tools({server:"charlie"}); } catch { denied = true; }
      const [refusal] = await Promise.allSettled([external_mcp_call({server:"alpha",tool:"get_fact",arguments:{limit:42}})]);
      return { names, a, b, denied, refusal: refusal.status };
    `,
        })
      : tool(name, { server: 'alpha', tool: 'get_fact', arguments: {} });
  }
  const last = body.messages.at(-1);
  if (code) {
    const reply = JSON.parse(last.content.find((part: any) => part.type === 'tool_result').content);
    assert.deepEqual(reply.result, {
      names: {
        servers: [
          { server: 'alpha', tools: ['get_fact'] },
          { server: 'bravo', tools: ['get_fact'] },
        ],
      },
      a: { ok: true, output: 'FACT_alpha' },
      b: { ok: true, output: 'FACT_bravo' },
      denied: true,
      refusal: 'rejected',
    });
  }
  const ok = code || JSON.stringify(last).includes('FACT_alpha');
  return [{ type: 'text', text: ok ? 'MCP facts confirmed.' : 'Answered without a server.' }];
}

export async function mcpScenario(c: any) {
  const { root, phase, check, service, pool, makeInput, startAndWait } = c;
  const mode = (m: string) => {
    mcpFixture.mode = m;
    mcpFixture.step = 0;
    mcpFixture.called = false;
  };
  let index = 0;
  const run = (m: string) => {
    mode(m);
    index++;
    return startAndWait(makeInput('MCP test ' + m, '1794741000.' + (920000 + index), 'mcp-' + m));
  };
  /** A run whose model makes `asks` as expensive calls, up to its first question. */
  const approval = async (asks: number[], rootTs?: string) => {
    mode('approve');
    mcpFixture.asks = asks;
    index++;
    const input = makeInput('MCP approval', '1794741000.' + (920000 + index), 'mcp-ask-' + index);
    if (rootTs) input.rootTs = rootTs;
    const h = await startAndWait(input);
    assert(h.suspended, 'the run asks for an approval');
    return { ...h, input };
  };
  const click = async (h: any, answer = 'Run', via: string | null = 'button') => {
    await service.resume(h.runId, 'UOWNER', h.owner, h.suspended.toolCallId, answer, via);
    return service.result(h.runId, 'UOWNER', h.owner);
  };
  const posts = async () =>
    (await fs.readFile(root + '/mcp-peer-posts.jsonl', 'utf8')).trimEnd().split('\n').length;
  const records = async (runId: string) =>
    (
      await pool.query(
        'SELECT outcome,failure,arguments FROM native_agents.mcp_approvals WHERE run_id=$1 ORDER BY tool_call_id',
        [runId],
      )
    ).rows.map((r: any) => [r.outcome, r.failure, r.arguments]);
  if (phase === 'mcp') {
    await check('mcp-code-mode-two-scoped-servers-share-a-name', async () => {
      const result = await run('code');
      assert.equal(result.text, 'MCP facts confirmed.');
      // The run records the successful script, hashed, with the tool IDs of
      // the reads it completed (the refused describe and call are not).
      const receipts = (
        await pool.query(
          "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'code-mode:%'",
          [result.runId],
        )
      ).rows.map((row: { action: string }) => row.action);
      assert.equal(receipts.length, 1);
      assert.match(receipts[0], /^code-mode:[a-f0-9]{64}:mcp_call,mcp_describe_tools$/);
      assert.deepEqual(mcpFixture.calls, ['alpha', 'bravo']);
      assert(!mcpFixture.requests.includes(servers[2]!.id));
    });
    await check('mcp-org-chart-stub-discovers-calls-and-delivers-structural-result', async () => {
      mode('l2');
      const before = mcpFixture.calls.length;
      const input = makeInput(
        'STUB_MCP alpha get_org_chart {"max_depth":1}',
        '1794741000.929999',
        'mcp-l2',
      );
      const handle = await service.start(input, true);
      const result = await service.result(handle.runId, input.userId, handle.owner);
      assert.equal(
        (
          await pool.query('SELECT accepted FROM native_agents.requests WHERE run_id=$1', [
            handle.runId,
          ])
        ).rows[0].accepted.readOnly,
        true,
      );
      assert.equal(result.text, 'STUB_MCP_RESULT get_org_chart depth=1 nodes=2');
      await c.adapter.deliver({ runId: result.runId, owner: result.owner, actor: 'UOWNER' });
      const posted = new URLSearchParams(c.slackBytes.at(-1)).get('text');
      assert(posted && posted.includes(result.text));
      assert(!posted.includes('@example'));
      assert.equal(mcpFixture.calls.length, before + 1);
    });
    await check('mcp-failing-sibling-and-mid-run-revocation', async () => {
      mcpFixture.down = true;
      assert.equal((await run('read')).text, 'MCP facts confirmed.');
      assert.deepEqual(mcpFixture.mcpToolsPrompt?.split('\n').slice(2, -1), [
        '- alpha (alpha)',
        '  - get_fact: First text.',
      ]);
      const calls = mcpFixture.calls.length;
      assert.equal((await run('revoke')).text, 'Answered without a server.');
      assert.equal(mcpFixture.calls.length, calls);
      mcpFixture.assigned = servers.slice(0, 2);
      mcpFixture.down = false;
    });
    await check('mcp-disabled-no-catalog-no-dispatch', async () => {
      mcpFixture.assigned = [];
      const requests = mcpFixture.requests.length;
      assert.equal((await run('off')).text, 'Answered without a server.');
      assert.equal(mcpFixture.mcpToolsPrompt, undefined);
      assert.equal(mcpFixture.requests.length, requests);
      mcpFixture.assigned = servers.slice(0, 2);
    });
    await check('mcp-acceptance-persists-only-binding-and-hash', async () => {
      const saved = [];
      for (let i = 0; i < 2; i++) {
        const h = await run('suspend');
        assert(h.suspended);
        const row = (
          await pool.query('SELECT mcp_pins FROM native_agents.requests WHERE run_id=$1', [h.runId])
        ).rows[0];
        assert.deepEqual(
          row.mcp_pins.map((p: any) => p.slug),
          ['alpha', 'bravo'],
        );
        assert.deepEqual(Object.keys(row.mcp_pins[0]).sort(), [
          'endpointDigest',
          'endpointRevision',
          'grantGeneration',
          'id',
          'slug',
          'toolCatalogHash',
        ]);
        saved.push({ runId: h.runId, owner: h.owner, question: h.suspended.toolCallId });
      }
      const before = await posts();
      const lost = await run('lost');
      assert(lost.suspended);
      assert.equal(await posts(), before + 1);
      await fs.writeFile(
        root + '/mcp-ambiguous.json',
        JSON.stringify({
          runId: lost.runId,
          owner: lost.owner,
          question: lost.suspended.toolCallId,
        }),
      );
      await fs.writeFile(root + '/mcp-suspended.json', JSON.stringify(saved));
    });
    await check('mcp-approval-sends-the-stored-call-once-after-the-click', async () => {
      const h = await approval([7]);
      const { suspended } = await service.inspect(h.runId, 'UOWNER', h.owner);
      assert.equal(suspended.tool, 'mcp_call');
      assert.deepEqual(suspended.options, ['Run', 'Cancel']);
      const presented = await service.present(h.runId, 'UOWNER', h.owner, c.send);
      assert.equal(presented.outcome, 'delivered');
      const posted = new URLSearchParams(c.slackBytes.at(-1));
      const blocks = JSON.parse(posted.get('blocks')!);
      assert.deepEqual(
        blocks.at(-1).elements.map((button: any) => button.value),
        [h.runId + ':Run', h.runId + ':Cancel'],
      );
      const card = JSON.stringify(blocks);
      for (const text of ['Tool: get_fact', '41000000000 (41 GB)', '\\"limit\\": 7'])
        assert(card.includes(text), text);
      assert.deepEqual(await records(h.runId), [['prepared', null, '{"limit":7}']]);
      assert.deepEqual(mcpFixture.confirmed, []);
      mcpFixture.whenToUse = 'Second text.';
      // The click is answered once the run goes on, not when the call is done: the adapter
      // removes the buttons then.
      let release!: () => void;
      mcpFixture.held = new Promise((resolve) => (release = resolve));
      const late = setTimeout(10_000, 'late', { ref: false });
      const resumed = service
        .resume(h.runId, 'UOWNER', h.owner, h.suspended.toolCallId, 'Run', 'button')
        .then(() => 'resumed');
      const first = await Promise.race([resumed, late]);
      release();
      mcpFixture.held = undefined;
      assert.equal(first, 'resumed');
      const result = await service.result(h.runId, 'UOWNER', h.owner);
      assert.match(result.text, /^Results: .*FACT_7/);
      assert(mcpFixture.mcpToolsPrompt?.includes('- get_fact: Second text.\n- bravo (bravo)'));
      assert.deepEqual(mcpFixture.confirmed, [7]);
      assert.deepEqual(await records(h.runId), [['completed', null, '{"limit":7}']]);
      await assert.rejects(click(h));
      assert.deepEqual(mcpFixture.confirmed, [7]);
    });
    await check('mcp-approval-takes-no-typed-reply-and-no-cancel', async () => {
      mcpFixture.confirmed = [];
      for (const [answer, via] of [
        ['Run', 'reply'],
        ['Run', null],
        ['Cancel', 'button'],
      ] as const) {
        const h = await approval([8]);
        const result = await click(h, answer, via);
        assert.match(result.text, /did not press Run/);
        assert.deepEqual(await records(h.runId), [['failed', 'declined', '{"limit":8}']]);
      }
      assert.deepEqual(mcpFixture.confirmed, []);
    });
    await check('mcp-approval-is-never-asked-of-a-bot-or-a-scheduled-follow-up', async () => {
      mcpFixture.confirmed = [];
      for (const change of [
        { userId: 'BALERTS', authorBotId: 'BALERTS' },
        { eventId: 'followup:00000000-0000-4000-8000-000000000409' },
      ]) {
        mode('approve');
        mcpFixture.asks = [9];
        index++;
        const input = {
          ...makeInput('MCP approval', '1794741000.' + (920000 + index), 'mcp-ask-' + index),
          ...change,
        };
        const h = await service.start(input);
        const result = await service.result(h.runId, input.userId, h.owner);
        assert.match(result.text, /confirmation_required/);
        assert.deepEqual(await records(h.runId), []);
      }
      assert.deepEqual(mcpFixture.confirmed, []);
    });
    await check('mcp-approval-of-two-runs-in-a-thread-with-one-tool-call-id', async () => {
      const old = await approval([10]);
      const next = await approval([11], old.input.rootTs);
      assert.equal(next.suspended.toolCallId, old.suspended.toolCallId);
      assert.notEqual(next.runId, old.runId);
      // The adapter compares the run on the button with the thread's current one.
      const thread = await service.thread(next.input);
      assert.equal(thread.runId, next.runId);
      await assert.rejects(click(old));
      assert.deepEqual(mcpFixture.confirmed, []);
      assert.match((await click(next)).text, /FACT_11/);
      assert.deepEqual(mcpFixture.confirmed, [11]);
      assert.deepEqual(await records(old.runId), [['prepared', null, '{"limit":10}']]);
    });
    await check('mcp-approval-of-two-calls-in-one-step-asks-for-each', async () => {
      mcpFixture.confirmed = [];
      const h = await approval([12, 13]);
      const first = await click(h);
      assert(first.suspended, 'the second call is asked for as well');
      assert.notEqual(first.suspended.toolCallId, h.suspended.toolCallId);
      assert.equal(mcpFixture.confirmed.length, 1);
      const result = await click({ ...h, suspended: first.suspended }, 'Cancel');
      assert.match(result.text, /FACT_1[23].*did not press Run/);
      assert.equal(mcpFixture.confirmed.length, 1);
      assert.deepEqual((await records(h.runId)).map((r: unknown[]) => r[0]).sort(), [
        'completed',
        'failed',
      ]);
    });
    await check('mcp-approval-settles-after-the-server-was-unassigned-or-changed', async () => {
      mcpFixture.confirmed = [];
      for (const [assigned, failure] of [
        [[], 'server_unassigned'],
        [[{ ...alpha!, grantGeneration: 2 }], 'server_changed'],
      ] as const) {
        const h = await approval([14]);
        mcpFixture.assigned = [...assigned];
        assert.match((await click(h)).text, /The call was not run/);
        mcpFixture.assigned = servers.slice(0, 2);
        assert.deepEqual(await records(h.runId), [['failed', failure, '{"limit":14}']]);
      }
      assert.deepEqual(mcpFixture.confirmed, []);
    });
    await check('mcp-approval-reports-a-lost-answer-as-unknown-and-never-repeats-it', async () => {
      mcpFixture.lose = true;
      const h = await approval([15]);
      assert.match((await click(h)).text, /outcome of the approved call is unknown/);
      mcpFixture.lose = false;
      assert.deepEqual(await records(h.runId), [['uncertain', null, '{"limit":15}']]);
      assert.deepEqual(mcpFixture.confirmed, [15]);
    });
    await check('mcp-approval-waits-for-the-next-process', async () => {
      const waiting = [];
      for (const limit of [16, 17]) {
        const { runId, owner, suspended } = await approval([limit]);
        waiting.push({ runId, owner, suspended });
      }
      await fs.writeFile(root + '/mcp-approvals.json', JSON.stringify(waiting));
    });
  } else {
    await check('mcp-approval-survives-a-restart-and-an-interrupted-call-is-unknown', async () => {
      const [waiting, cut] = JSON.parse(await fs.readFile(root + '/mcp-approvals.json', 'utf8'));
      mode('approve');
      mcpFixture.called = true;
      assert.match((await click(waiting)).text, /FACT_16/);
      // As a process leaves it that ends between the claim and the answer.
      await pool.query("UPDATE native_agents.mcp_approvals SET outcome='claimed' WHERE run_id=$1", [
        cut.runId,
      ]);
      assert.match((await click(cut)).text, /outcome of the approved call is unknown/);
      assert.deepEqual(mcpFixture.confirmed, [16]);
    });
    await check('mcp-resume-does-not-replay-a-post-after-response-loss', async () => {
      const h = JSON.parse(await fs.readFile(root + '/mcp-ambiguous.json', 'utf8'));
      const before = await posts();
      mode('finish');
      await service.resume(h.runId, 'UOWNER', h.owner, h.question, 'Continue.');
      assert.equal(
        (await service.result(h.runId, 'UOWNER', h.owner)).text,
        'Finished without replay.',
      );
      assert.equal(await posts(), before);
    });
    await check('mcp-cold-resume-honors-original-catalog', async () => {
      const saved = JSON.parse(await fs.readFile(root + '/mcp-suspended.json', 'utf8'));
      for (const [index, h] of saved.entries()) {
        mode('read');
        mcpFixture.drift = index === 1;
        await service.resume(h.runId, 'UOWNER', h.owner, h.question, 'Continue.');
        const result = await service.result(h.runId, 'UOWNER', h.owner);
        assert.equal(
          result.text,
          index === 0 ? 'MCP facts confirmed.' : 'Answered without a server.',
        );
      }
      assert.deepEqual(mcpFixture.calls, ['alpha']);
    });
  }
}
