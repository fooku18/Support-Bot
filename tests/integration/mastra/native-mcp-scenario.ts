/* eslint-disable @typescript-eslint/no-explicit-any -- Mastra's recorded messages and durable test handles */
import contract from '../../fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { respond } from '../../../apps/model-stub/src/directives.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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
  mode: '',
  step: 0,
  requests: [] as string[],
  calls: [] as string[],
};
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
    return { ...server, tools, toolCatalogHash: mcpCatalogHash({ tools, excludedTools: [] }) };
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
  if (b.arguments.limit === 42) return { status: 'not_run', output: 'MCP binding unavailable' };
  mcpFixture.calls.push(server.slug);
  return { status: 'completed', output: 'FACT_' + server.slug };
}
export async function mcpReply(body: any) {
  if (mcpFixture.mode === 'l2') return (await respond(body)).content;
  const names = body.tools.map((t: any) => t.name);
  const step = mcpFixture.step++;
  const tool = (name: string, input: unknown) => {
    assert(names.includes(name), 'provider called unloaded ' + name);
    return [{ type: 'tool_use', id: 'mcp-fixture-' + step, name, input }];
  };
  if (mcpFixture.mode === 'finish') return [{ type: 'text', text: 'Finished without replay.' }];
  if (mcpFixture.mode === 'suspend' || (mcpFixture.mode === 'lost' && step >= 2))
    return tool('ask_user', { question: 'Resume this read?' });
  const code = mcpFixture.mode === 'code';
  const name = code ? 'execute_typescript' : 'mcp_call';
  if (step === 0 && !names.includes(name)) return tool('search_tools', { query: name });
  if (step <= 1 && names.includes(name)) {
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
  };
  let index = 0;
  const run = (m: string) => {
    mode(m);
    index++;
    return startAndWait(makeInput('MCP test ' + m, '1794741000.' + (920000 + index), 'mcp-' + m));
  };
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
      const count = async () =>
        (await fs.readFile(root + '/mcp-peer-posts.jsonl', 'utf8')).trimEnd().split('\n').length;
      const before = await count();
      const lost = await run('lost');
      assert(lost.suspended);
      assert.equal(await count(), before + 1);
      await fs.writeFile(
        root + '/mcp-ambiguous.json',
        JSON.stringify({
          before,
          runId: lost.runId,
          owner: lost.owner,
          question: lost.suspended.toolCallId,
        }),
      );
      await fs.writeFile(root + '/mcp-suspended.json', JSON.stringify(saved));
    });
  } else {
    await check('mcp-resume-does-not-replay-a-post-after-response-loss', async () => {
      const h = JSON.parse(await fs.readFile(root + '/mcp-ambiguous.json', 'utf8'));
      mode('finish');
      await service.resume(h.runId, 'UOWNER', h.owner, h.question, 'Continue.');
      assert.equal(
        (await service.result(h.runId, 'UOWNER', h.owner)).text,
        'Finished without replay.',
      );
      assert.equal(
        (await fs.readFile(root + '/mcp-peer-posts.jsonl', 'utf8')).trimEnd().split('\n').length,
        h.before + 1,
      );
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
