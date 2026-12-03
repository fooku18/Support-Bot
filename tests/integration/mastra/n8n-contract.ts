import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import contract from '../../fixtures/mcp/n8n-org-chart/contract.json' with { type: 'json' };
import { McpSession, MCP_PROFILE } from '../../../apps/agent/src/integrations/mcp/mcp-client.js';
import { validateMcpArguments } from '../../../apps/agent/src/integrations/mcp/mcp-schema.js';

/** Exercise the recorded wire format against a loopback-only fake upstream. */
export async function replayOrgChart(failCall?: number) {
  let calls = 0;
  let deletes = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      deletes++;
      res.writeHead(404).end();
      return;
    }
    const bytes = [];
    for await (const part of req) bytes.push(part);
    const msg = JSON.parse(Buffer.concat(bytes).toString());
    const frame = contract[msg.method as keyof typeof contract];
    if (
      !frame ||
      (msg.method !== 'initialize' && req.headers['mcp-session-id'] !== 'fixture-session')
    ) {
      res.writeHead(400).end();
      return;
    }
    if (msg.method === 'tools/call') {
      calls++;
      if (msg.params.name !== 'get_org_chart' || msg.params.arguments?.max_depth !== 1) {
        res.writeHead(400).end();
        return;
      }
      if (failCall) {
        res.writeHead(failCall).end();
        return;
      }
    }
    res.writeHead(frame.status, frame.headers);
    res.end(
      'result' in frame
        ? 'event: message\ndata: ' +
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: frame.result }) +
            '\n\n'
        : undefined,
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'https://org-chart.example.invalid/mcp';
  const session = new McpSession({
    requestUrl: new URL(endpoint),
    endpoint,
    token: 'synthetic-fixture',
    profile: MCP_PROFILE,
    fetchImpl: (_, init) =>
      fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port, init),
  });
  try {
    const tools = await session.listTools(5000, ['get_org_chart']);
    assert.deepEqual(tools, contract['tools/list'].result.tools);
    const schema = contract['tools/list'].result.tools.find(
      (t) => t.name === 'get_org_chart',
    )!.inputSchema;
    const result = await session.callTool(
      'get_org_chart',
      validateMcpArguments(schema, { max_depth: 1 }),
      { timeoutMs: 5000, maxOutputBytes: 48000 },
    );
    assert.equal(calls, 1);
    if (!failCall) assert.equal(result.output, contract['tools/call'].result.content[0]!.text);
    await session.close();
    if (!failCall) assert.equal(deletes, 1);
    return { calls, status: result.status, category: result.errorCategory ?? null };
  } finally {
    await session.reset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
