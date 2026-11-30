import { afterEach, describe, expect, it } from 'vitest';
import {
  ToolKindError,
  normalizeMcpEndpoint,
  normalizeMcpTools,
  validateToolInstance,
} from '../../src/contracts/tool-kinds.js';
import { guardedMcpFetch } from '../../src/integrations/mcp/mcp-client.js';
import { McpServerProvider } from '../../src/integrations/mcp/mcp-server-provider.js';
import {
  fetchMcpCatalog,
  verifyMcpInstance,
  type RuntimeInstanceReadiness,
} from '../../src/integrations/tools/tool-runtime-readiness.js';
import {
  CliInstanceRegistry,
  handleMcp,
  mcpCatalogReport,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import { mcpEndpointsFromEnv } from '../../../tool-runtime/src/startup-config.js';
import type {
  SyncedToolInstance,
  ToolInstanceStatusReport,
} from '../../src/integrations/tools/tool-instances.js';
import { fakeDatadog, type FakeTool } from './helpers/datadog-mcp.js';

const ENDPOINT = 'http://lumi-tools:9875/mcp';
const TOKEN = 'mcp-held-token-0123456789';
const TEAM = 'T0TEAM1';
const ID = 'ti_aaaaaaaaaaaaaaa1';
const SERVER_TOOLS: FakeTool[] = [
  {
    name: 'org_chart_lookup',
    description: 'Look up a person or team.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_everything',
    description: 'Not on the allowlist.',
    inputSchema: { type: 'object', properties: {} },
  },
];
const INSTANCE: SyncedToolInstance<'mcp'> = {
  id: ID,
  teamId: TEAM,
  kind: 'mcp',
  label: 'lumi tools',
  host: null,
  settings: { endpoint: ENDPOINT, tools: ['org_chart_lookup'] },
  credentialVersion: 3,
  hasCredential: true,
};

afterEach(() => {
  setInstanceRegistry(null);
});

describe('mcp kind settings', () => {
  it('accepts https URLs and http only for a service name without dots', () => {
    expect(normalizeMcpEndpoint('https://tools.example.test/mcp')).toBe(
      'https://tools.example.test/mcp',
    );
    expect(normalizeMcpEndpoint(' http://lumi-tools:9875/mcp ')).toBe(ENDPOINT);
    for (const bad of [
      'http://tools.example.test/mcp',
      'https://user:pw@tools.example.test/mcp',
      'https://tools.example.test/mcp?x=1',
      'https://tools.example.test/mcp#a',
      'https://tools.example.test:8443/mcp',
      'http://[fd00::12]:9875/mcp',
      'http://10.0.0.1:9875/mcp',
      'ftp://tools.example.test/mcp',
      'tools.example.test/mcp',
      '',
    ])
      expect(() => normalizeMcpEndpoint(bad), bad).toThrow(ToolKindError);
  });

  it('needs one to ten exact tool names and sorts them', () => {
    expect(normalizeMcpTools(['b_tool', 'a_tool'])).toEqual(['a_tool', 'b_tool']);
    expect(() => normalizeMcpTools([])).toThrow(/at least one/);
    expect(() => normalizeMcpTools(['a', 'a'])).toThrow(/duplicate/);
    expect(() => normalizeMcpTools(['bad name'])).toThrow(/exact tool names/);
    expect(() => normalizeMcpTools(Array.from({ length: 11 }, (_, i) => `t${i}`))).toThrow(
      /at most 10/,
    );
  });

  it('validates an instance without a host', () => {
    expect(
      validateToolInstance({
        kind: 'mcp',
        label: 'lumi tools',
        settings: { endpoint: ENDPOINT, tools: ['org_chart_lookup'] },
      }),
    ).toEqual({
      kind: 'mcp',
      label: 'lumi tools',
      host: null,
      settings: { endpoint: ENDPOINT, tools: ['org_chart_lookup'] },
    });
    expect(() =>
      validateToolInstance({
        kind: 'mcp',
        label: 'x',
        host: 'lumi-tools',
        settings: { endpoint: ENDPOINT, tools: ['a'] },
      }),
    ).toThrow(/takes no host/);
    expect(() =>
      validateToolInstance({
        kind: 'mcp',
        label: 'x',
        settings: { endpoint: ENDPOINT, tools: ['a'], extra: 1 },
      }),
    ).toThrow(/unknown field/);
  });

  it('parses MCP_ENDPOINTS and refuses an invalid entry at startup', () => {
    expect([
      ...mcpEndpointsFromEnv({ MCP_ENDPOINTS: `${ENDPOINT}, https://t.example.test/mcp` }),
    ]).toEqual([ENDPOINT, 'https://t.example.test/mcp']);
    expect(mcpEndpointsFromEnv({}).size).toBe(0);
    expect(() => mcpEndpointsFromEnv({ MCP_ENDPOINTS: 'http://t.example.test/mcp' })).toThrow(
      /^MCP_ENDPOINTS: each entry may use http only/,
    );
  });
});

describe('guarded MCP fetch', () => {
  it('sends http only when allowed and only to the pinned endpoint', async () => {
    const seen: string[] = [];
    const fetchImpl = async (input: URL) => {
      seen.push(String(input));
      return new Response('{}', { status: 200 });
    };
    const plain = guardedMcpFetch(ENDPOINT, TOKEN, { label: 'MCP server', fetchImpl });
    await expect(plain(ENDPOINT, { method: 'POST' })).rejects.toThrow(/pinned MCP endpoint/);
    const allowed = guardedMcpFetch(ENDPOINT, TOKEN, {
      label: 'MCP server',
      fetchImpl,
      allowHttp: true,
    });
    await allowed(ENDPOINT, { method: 'POST' });
    await expect(allowed('http://lumi-tools:9875/other', { method: 'POST' })).rejects.toThrow(
      /pinned MCP endpoint/,
    );
    await expect(allowed('https://lumi-tools:9875/mcp', { method: 'POST' })).rejects.toThrow(
      /pinned MCP endpoint/,
    );
    expect(seen).toEqual([ENDPOINT]);
  });
});

describe('MCP server provider', () => {
  it('pins only the allowlisted tools and refuses every other name', async () => {
    const calls: string[] = [];
    const fake = fakeDatadog({
      tools: SERVER_TOOLS,
      call: (name, args) => {
        calls.push(name);
        return { content: [{ type: 'text', text: `found ${String(args.query)} ${TOKEN}` }] };
      },
    });
    const provider = new McpServerProvider(
      { endpoint: ENDPOINT, tools: ['missing_tool', 'org_chart_lookup'], token: TOKEN },
      fake.fetchImpl,
    );
    await provider.refresh();
    expect(provider.state).toMatchObject({
      ready: true,
      status: 'ready',
      endpoint: ENDPOINT,
      tools: ['org_chart_lookup'],
      excludedTools: ['delete_everything'],
      detail: 'MCP tools available: org_chart_lookup; not served: missing_tool',
    });
    expect(fake.seen[0]).toMatchObject({ url: ENDPOINT, authorization: `Bearer ${TOKEN}` });
    expect(provider.snapshotCatalog().tools.map((t) => t.name)).toEqual(['org_chart_lookup']);
    const refused = await provider.call('delete_everything', {}, bounds());
    expect(refused).toMatchObject({ status: 'not_run', refused: 'catalog' });
    const invalid = await provider.call('org_chart_lookup', { query: 1 }, bounds());
    expect(invalid.status).toBe('not_run');
    const ok = await provider.call('org_chart_lookup', { query: 'Ada' }, bounds());
    expect(ok).toMatchObject({ status: 'completed' });
    expect(calls).toEqual(['org_chart_lookup']);
  });

  it('leaves out an allowed tool whose argument schema is too large for the call description', async () => {
    const big = {
      name: 'big_tool',
      description: 'Too large.',
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 200 }, (_, i) => [`field_${i}`, { type: 'string' }]),
        ),
      },
    };
    const provider = new McpServerProvider(
      { endpoint: ENDPOINT, tools: ['big_tool', 'org_chart_lookup'], token: TOKEN },
      fakeDatadog({ tools: [...SERVER_TOOLS, big] }).fetchImpl,
    );
    await provider.refresh();
    expect(provider.state.tools).toEqual(['org_chart_lookup']);
    expect(provider.state.excludedTools).toContain('big_tool');
  });

  it('is not ready when the server serves none of the allowlisted tools', async () => {
    const provider = new McpServerProvider(
      { endpoint: ENDPOINT, tools: ['other_tool'], token: TOKEN },
      fakeDatadog({ tools: SERVER_TOOLS }).fetchImpl,
      undefined,
      { attempts: 1 },
    );
    await provider.refresh();
    expect(provider.state).toMatchObject({ ready: false, status: 'empty_catalog' });
  });

  it('names a missing token without its value', () => {
    const provider = new McpServerProvider({ endpoint: ENDPOINT, tools: ['a'], token: 'x y' });
    expect(provider.state.detail).toBe(
      'the MCP server instance is incomplete: bearer token (malformed)',
    );
    expect(provider.configured).toBe(false);
  });
});

function bounds() {
  return { timeoutMs: 5_000, maxOutputBytes: 10_000 };
}

function registry(endpoints: string[], fetchImpl = fakeDatadog({ tools: SERVER_TOOLS }).fetchImpl) {
  const reports: ToolInstanceStatusReport[] = [];
  const secretCalls: string[] = [];
  const reg = new CliInstanceRegistry({
    admitted: {
      gitlab: new Set(),
      atlassian: new Set(),
      datadog: new Set(),
      cloudflare: new Set(),
    },
    mcpEndpoints: new Set(endpoints),
    mcpFetch: fetchImpl,
    secret: async (instanceId) => {
      secretCalls.push(instanceId);
      return { credential: TOKEN, credentialVersion: 3 };
    },
    report: async (statuses) => {
      reports.push(...statuses);
    },
  });
  setInstanceRegistry(reg);
  return { reg, reports, secretCalls };
}

describe('MCP instances in the tool runtime', () => {
  it('blocks an endpoint that MCP_ENDPOINTS does not list and never reads its token', async () => {
    const { reg, reports, secretCalls } = registry([]);
    await reg.apply(new Map([[ID, INSTANCE]]));
    expect(secretCalls).toEqual([]);
    expect(reports).toEqual([
      {
        instanceId: ID,
        state: 'blocked',
        detail: `endpoint not admitted: ${ENDPOINT} is not in MCP_ENDPOINTS`,
        credentialVersion: 3,
        toolsCount: null,
      },
    ]);
  });

  async function ready() {
    const calls: Array<Record<string, unknown>> = [];
    const fake = fakeDatadog({
      tools: SERVER_TOOLS,
      call: (_name, args) => {
        calls.push(args);
        return { content: [{ type: 'text', text: `Ada Lovelace, CTO ${TOKEN}` }] };
      },
    });
    const h = registry([ENDPOINT], fake.fetchImpl);
    await h.reg.apply(new Map([[ID, INSTANCE]]));
    await expect.poll(() => h.reports.at(-1)?.state).toBe('ready');
    const state = h.reg.statuses()[0]!.mcp!;
    const binding = {
      endpoint: state.endpoint,
      adapter: state.adapter,
      contractVersion: state.contractVersion,
      toolCatalogHash: state.toolCatalogHash,
      credentialFingerprint: state.credentialFingerprint,
    };
    return { ...h, calls, binding };
  }

  it('serves the allowlisted catalog and runs a bound read with the token redacted', async () => {
    const { reg, reports, calls, binding } = await ready();
    expect(reports.at(-1)).toMatchObject({ state: 'ready', toolsCount: 1, credentialVersion: 3 });
    const catalog = mcpCatalogReport('mcp', { instanceId: ID, teamId: TEAM });
    expect(catalog.tools).toHaveLength(1);
    expect(catalog.excludedTools).toEqual(['delete_everything']);
    const result = await handleMcp({
      instanceId: ID,
      teamId: TEAM,
      tool: 'org_chart_lookup',
      arguments: { query: 'Ada' },
      binding,
    });
    expect(result).toMatchObject({ status: 'completed', output: 'Ada Lovelace, CTO [redacted]' });
    expect(calls).toEqual([{ query: 'Ada' }]);
    expect(JSON.stringify(reg.statuses())).not.toContain(TOKEN);
  });

  it('refuses a tool off the allowlist, a stale binding and a foreign workspace', async () => {
    const { calls, binding } = await ready();
    const base = { instanceId: ID, teamId: TEAM, arguments: {}, binding };
    expect((await handleMcp({ ...base, tool: 'delete_everything' })).refused).toBe(
      'tool not in the pinned read catalog',
    );
    expect(
      (
        await handleMcp({
          ...base,
          tool: 'org_chart_lookup',
          binding: { ...binding, toolCatalogHash: '0'.repeat(32) },
        })
      ).refused,
    ).toBe('MCP endpoint/catalog/credential binding mismatch');
    expect(
      (await handleMcp({ ...base, teamId: 'T0OTHER', tool: 'org_chart_lookup' })).refused,
    ).toBe(`tool instance ${ID} belongs to another workspace`);
    expect(calls).toEqual([]);
  });

  it('qualifies the instance on the agent side against the readiness hash', async () => {
    const { reg } = await ready();
    const status = reg.statuses()[0] as unknown as RuntimeInstanceReadiness;
    const tool = {
      name: 'mcp' as const,
      instanceId: ID,
      label: 'lumi tools',
      credentialVersion: 3,
      adapter: 'mcp-http-v1',
    };
    const runtime = { url: 'http://cli-runtime:9877', token: 'cli' };
    const fromRuntime: typeof fetchMcpCatalog = async (_runtime, instance) =>
      mcpCatalogReport('mcp', instance);
    const qualified = await verifyMcpInstance(status, tool, TEAM, runtime, fromRuntime);
    expect(qualified.binding.endpoint).toBe(ENDPOINT);
    expect(qualified.tools.map((t) => t.name)).toEqual(['org_chart_lookup']);
    await expect(
      verifyMcpInstance(status, tool, TEAM, runtime, async (r, i) => ({
        ...(await fromRuntime(r, i)),
        excludedTools: [],
      })),
    ).rejects.toThrow(/catalog changed/);
    await expect(
      verifyMcpInstance(status, { ...tool, credentialVersion: 4 }, TEAM, runtime, fromRuntime),
    ).rejects.toThrow(/another credential version/);
  });
});
