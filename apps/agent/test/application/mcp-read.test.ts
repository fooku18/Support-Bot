import { testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import {
  MCP_ADAPTER,
  MCP_CONTRACT_VERSION,
  mcpCatalogHash,
} from '../../src/integrations/mcp/mcp-client.js';

const TEAM = 'T0TEAM1';
const ID = 'ti_1150000000000011';
const ENDPOINT = 'http://lumi-tools:9875/mcp';
const FINGERPRINT = 'b'.repeat(16);
const CATALOG = {
  tools: [
    {
      name: 'org_chart_lookup',
      description: 'Look up a person or team in the org chart.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  ],
  excludedTools: [],
};
const HASH = mcpCatalogHash(CATALOG);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function cliRuntime() {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const send = (body: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/readyz') {
      send({
        service: 'cli-runtime',
        configVersion: 1,
        syncError: null,
        instances: [
          {
            instanceId: ID,
            teamId: TEAM,
            kind: 'mcp',
            label: 'lumi tools',
            credentialVersion: 1,
            state: 'ready',
            detail: 'MCP tools available: org_chart_lookup',
            mcp: {
              tool: 'mcp',
              enabled: true,
              ready: true,
              status: 'ready',
              detail: 'MCP tools available: org_chart_lookup',
              endpoint: ENDPOINT,
              adapter: MCP_ADAPTER,
              contractVersion: MCP_CONTRACT_VERSION,
              protocolVersion: null,
              serverName: 'lumi-tools',
              serverVersion: '1',
              toolCatalogHash: HASH,
              tools: ['org_chart_lookup'],
              excludedTools: [],
              credentialFingerprint: FINGERPRINT,
              checkedAt: null,
            },
          },
        ],
      });
      return;
    }
    if (req.url?.startsWith('/mcp/catalog')) {
      send({ ...CATALOG, toolCatalogHash: HASH });
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      bodies.push({ path: req.url, ...(JSON.parse(raw) as Record<string, unknown>) });
      send({ status: 'completed', output: 'Ada Lovelace, CTO' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

function config(assigned: boolean) {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: TEAM,
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          status: 'whitelisted',
          trustedBotSender: null,
        },
      ],
      channels: [{ teamId: TEAM, channelId: 'CCHAN', enabled: true }],
      blockedMembers: [],
      toolInstances: [
        {
          id: ID,
          teamId: TEAM,
          kind: 'mcp',
          label: 'lumi tools',
          host: null,
          settings: { endpoint: ENDPOINT, tools: ['org_chart_lookup'] },
          hasCredential: true,
          credentialVersion: 1,
          status: 'enabled',
        },
      ],
      toolStatuses: [
        {
          instanceId: ID,
          state: 'ready',
          detail: '',
          toolsCount: 1,
          credentialVersion: 1,
          reporter: 'cli-runtime',
          reportedAt: Date.now(),
        },
      ],
      channelTools: assigned
        ? [{ teamId: TEAM, channelId: 'CCHAN', kind: 'mcp', instanceId: ID }]
        : [],
    } as never) as never,
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 5 },
    },
  );
}

async function bind(assigned: boolean, url: string) {
  const cfg = config(assigned);
  return nativeReadServices({
    configuration: async () => cfg,
    cli: { url, token: 'synthetic-cli' },
  })({ teamId: TEAM, channelId: 'CCHAN' } as never, new AbortController().signal);
}

it('offers mcp_call with the allowed tools and their schemas, and sends validated calls with the binding', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(true, runtime.url);
  expect([...binding.enabled]).toEqual(['mcp']);
  const checks: string[] = [];
  const tools = createReadServiceTools({
    ...binding,
    authorize: async (capability) => {
      checks.push(capability);
    },
  });
  expect(Object.keys(tools)).toEqual(['mcp_call']);
  const description = tools.mcp_call!.description;
  expect(description).toContain('"lumi tools"');
  expect(description).toContain('- org_chart_lookup: Look up a person or team in the org chart.');
  expect(description).toContain('"required":["query"]');
  const reply = (await tools.mcp_call!.execute!(
    { tool: 'org_chart_lookup', arguments: { query: 'Ada' } },
    {} as Parameters<NonNullable<NonNullable<typeof tools.mcp_call>['execute']>>[1],
  )) as { result: { ok: boolean; output: string } };
  expect(reply.result).toMatchObject({ ok: true, output: 'Ada Lovelace, CTO' });
  expect(runtime.bodies).toEqual([
    {
      path: '/mcp',
      instanceId: ID,
      teamId: TEAM,
      timeoutMs: 30000,
      maxOutputBytes: 48000,
      tool: 'org_chart_lookup',
      arguments: { query: 'Ada' },
      binding: {
        endpoint: ENDPOINT,
        adapter: MCP_ADAPTER,
        contractVersion: MCP_CONTRACT_VERSION,
        toolCatalogHash: HASH,
        credentialFingerprint: FINGERPRINT,
      },
    },
  ]);
  expect(checks).toEqual(['mcp', 'mcp']);
  await expect(binding.services.mcp!('org_chart_lookup', { query: '' })).rejects.toThrow(
    /do not match the tool schema/,
  );
  await expect(binding.services.mcp!('delete_everything', {})).rejects.toThrow(/Unavailable/);
  expect(runtime.bodies).toHaveLength(1);
});

it('offers no mcp_call when the instance is not assigned to the channel', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(false, runtime.url);
  expect(binding.enabled.has('mcp')).toBe(false);
  const tools = createReadServiceTools({ ...binding, authorize: async () => {} });
  expect(Object.keys(tools)).not.toContain('mcp_call');
});
