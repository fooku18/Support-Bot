import { parseArgs, isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  McpSession,
  MCP_PROFILE,
  classifyMcpError,
} from '../apps/agent/src/integrations/mcp/mcp-client.ts';

const { values } = parseArgs({
  options: { 'instance-dir': { type: 'string' }, server: { type: 'string' } },
});
if (!values['instance-dir'] || values.server !== 'n8n-org-chart')
  throw new Error('Expected --instance-dir D --server n8n-org-chart');
const endpoint = 'https://webhook.n8n.kaufland.systems/mcp/kec-org-chart-bot';
const fixture = JSON.parse(
  await readFile('tests/fixtures/mcp/n8n-org-chart/contract.json', 'utf8'),
);
const expected = fixture['tools/list'].result.tools;
const token = (
  await readFile(join(values['instance-dir'], 'secrets/n8n-org-chart-token'), 'utf8')
).trim();
const checks = {
  initialize: 'pending',
  auth: 'pending',
  'tools/list': 'pending',
  'tools/call': 'pending',
  cleanup: 'pending',
};
const session = new McpSession({
  requestUrl: new URL(endpoint),
  endpoint,
  token,
  profile: MCP_PROFILE,
  discoveryPages: 1,
  retryDiscovery: false,
  fetchImpl: async (url, init) => {
    const reply = await fetch(url, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000),
      headers: new Headers([
        ...new Headers(init.headers),
        ['user-agent', 'support-agent-cli-runtime/1.0'],
      ]),
    });
    if (init.method === 'POST') {
      const method = JSON.parse(init.body).method;
      if (method === 'initialize')
        checks.auth = reply.ok
          ? 'passed'
          : reply.status === 401 || reply.status === 403
            ? 'rejected'
            : 'unknown';
    }
    return reply;
  },
});
try {
  const live = await session.listTools(10000);
  checks.initialize = 'passed';
  checks['tools/list'] = 'passed';
  const byName = new Map(live.map((tool) => [tool.name, tool]));
  // Only print known fixture names. Newly returned names and descriptions are untrusted.
  const removed = expected.filter((tool) => !byName.has(tool.name)).map((tool) => tool.name);
  const changed = expected
    .filter((tool) => byName.has(tool.name) && !isDeepStrictEqual(byName.get(tool.name), tool))
    .map((tool) => tool.name);
  const added = live.filter((tool) => !expected.some((known) => known.name === tool.name)).length;
  if (added || changed.length || removed.length) {
    console.log('fixture stale', JSON.stringify({ added, changed, removed }));
    process.exitCode = 1;
  } else {
    console.log('tools/list matches fixture');
    const result = await session.callTool(
      'get_org_chart',
      { max_depth: 1 },
      { timeoutMs: 10000, maxOutputBytes: 48000 },
    );
    checks['tools/call'] =
      result.status === 'completed' && result.output.length > 0
        ? 'passed'
        : (result.errorCategory ?? 'failed');
    if (checks['tools/call'] !== 'passed') process.exitCode = 1;
  }
} catch (err) {
  checks.initialize = session.info.protocolVersion ? 'passed' : classifyMcpError(err);
  if (session.info.protocolVersion) checks['tools/list'] = classifyMcpError(err);
  process.exitCode = 1;
} finally {
  try {
    await session.close();
    checks.cleanup = 'passed';
  } catch (err) {
    checks.cleanup = classifyMcpError(err);
    process.exitCode = 1;
  }
  console.log(JSON.stringify(checks));
}
