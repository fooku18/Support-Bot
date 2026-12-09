import { testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import {
  OPSGENIE_ADAPTER,
  OPSGENIE_CONTRACT_VERSION,
} from '../../src/integrations/opsgenie/opsgenie-operations.js';

const TEAM = 'T0TEAM1';
const ID = 'ti_115000000000000a';
const FINGERPRINT = 'a'.repeat(16);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function cliRuntime() {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/readyz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          service: 'cli-runtime',
          configVersion: 1,
          syncError: null,
          instances: [
            {
              instanceId: ID,
              teamId: TEAM,
              kind: 'opsgenie',
              label: 'Opsgenie',
              credentialVersion: 1,
              state: 'ready',
              detail: 'read-only Opsgenie API access',
              opsgenie: {
                tool: 'opsgenie',
                enabled: true,
                ready: true,
                status: 'ready',
                detail: 'read-only Opsgenie API access',
                adapter: OPSGENIE_ADAPTER,
                contractVersion: OPSGENIE_CONTRACT_VERSION,
                credentialFingerprint: FINGERPRINT,
                checkedAt: null,
              },
            },
          ],
        }),
      );
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      bodies.push({ path: req.url, ...(JSON.parse(raw) as Record<string, unknown>) });
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: 'completed', output: '{"status":"open"}' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

function config(assigned: boolean, note?: string) {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: TEAM,
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: TEAM, channelId: 'CCHAN', enabled: true }],
      toolInstances: [
        {
          id: ID,
          teamId: TEAM,
          kind: 'opsgenie',
          label: 'Opsgenie',
          host: 'api.opsgenie.com',
          settings: {},
          hasCredential: true,
          credentialVersion: 1,
          status: 'enabled',
          note,
        },
      ],
      toolStatuses: [
        {
          instanceId: ID,
          state: 'ready',
          detail: '',
          toolsCount: null,
          credentialVersion: 1,
          reporter: 'cli-runtime',
          reportedAt: Date.now(),
        },
      ],
      channelTools: assigned
        ? [{ teamId: TEAM, channelId: 'CCHAN', kind: 'opsgenie', instanceId: ID }]
        : [],
    } as never) as never,
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 5 },
    },
  );
}

async function bind(assigned: boolean, url: string, note?: string) {
  const cfg = config(assigned, note);
  return nativeReadServices({
    configuration: async () => cfg,
    cli: { url, token: 'synthetic-cli' },
  })({ teamId: TEAM, channelId: 'CCHAN' } as never, new AbortController().signal);
}

it('offers the two Opsgenie tools on an assigned, ready instance and sends validated reads with the binding', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(true, runtime.url);
  expect([...binding.enabled]).toEqual(['opsgenie']);
  const checks: string[] = [];
  const tools = createReadServiceTools({
    ...binding,
    authorize: async (capability) => {
      checks.push(capability);
    },
  });
  expect(Object.keys(tools).sort()).toEqual(['opsgenie_alert_status', 'opsgenie_routing']);
  expect(tools.opsgenie_routing!.description).toContain('@opsgenie-');
  expect(tools.opsgenie_alert_status!.description).toContain('slack_lookup_user_by_email');
  const reply = (await tools.opsgenie_alert_status!.execute!(
    { alert: '4242' },
    {} as Parameters<NonNullable<NonNullable<typeof tools.opsgenie_alert_status>['execute']>>[1],
  )) as { result: { ok: boolean; data: unknown } };
  expect(reply.result).toMatchObject({ ok: true, data: { status: 'open' } });
  expect(runtime.bodies).toEqual([
    {
      path: '/opsgenie',
      instanceId: ID,
      teamId: TEAM,
      timeoutMs: 30000,
      maxOutputBytes: 48000,
      operation: 'alertStatus',
      operationArgs: { kind: 'alertStatus', alert: '4242' },
      binding: {
        adapter: OPSGENIE_ADAPTER,
        contractVersion: OPSGENIE_CONTRACT_VERSION,
        credentialFingerprint: FINGERPRINT,
      },
    },
  ]);
  expect(checks).toEqual(['opsgenie', 'opsgenie']);
  await expect(binding.services.opsgenie!('alertStatus', { alert: '../v2/users' })).rejects.toThrow(
    'alert must be',
  );
  await expect(
    binding.services.opsgenie!('routing', { target: 'x', at: '2000-01-01T00:00:00Z' }),
  ).rejects.toThrow('past on-call');
  expect(runtime.bodies).toHaveLength(1);
});

it('offers no Opsgenie tool when the instance is not assigned to the channel', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(false, runtime.url);
  expect(binding.enabled.has('opsgenie')).toBe(false);
  const tools = createReadServiceTools({ ...binding, authorize: async () => {} });
  expect(Object.keys(tools).filter((name) => name.startsWith('opsgenie'))).toEqual([]);
});

it("appends the instance's usage note to its tools' descriptions only", async () => {
  const runtime = await cliRuntime();
  const note = 'Team names work as the routing target directly.';
  const binding = await bind(true, runtime.url, note);
  const { web_fetch: other, ...tools } = createReadServiceTools({
    ...binding,
    enabled: new Set([...binding.enabled, 'webFetch']),
    authorize: async () => {},
  });
  expect(other!.description).not.toContain('Workspace admin note');
  expect(Object.keys(tools).sort()).toEqual(['opsgenie_alert_status', 'opsgenie_routing']);
  for (const tool of Object.values(tools))
    expect(tool.description).toMatch(
      /\S\n\nWorkspace admin note: Team names work as the routing target directly\.$/,
    );
  const plain = createReadServiceTools({
    ...(await bind(true, runtime.url)),
    authorize: async () => {},
  });
  expect(plain.opsgenie_routing!.description).not.toContain('Workspace admin note');
});
