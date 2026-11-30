import { testSelection } from '../model-fixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeReadServices } from '../../src/application/bindings/read-services.js';
import { createReadServiceTools } from '../../src/mastra/tools/read-services.js';
import {
  OPTIMIZELY_ADAPTER,
  OPTIMIZELY_CONTRACT_VERSION,
} from '../../src/integrations/optimizely/optimizely-operations.js';

const TEAM = 'T0TEAM1';
const ID = 'ti_1150000000000009';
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
              kind: 'optimizely',
              label: 'Optimizely',
              credentialVersion: 1,
              state: 'ready',
              detail: 'read-only API access to Shop',
              optimizely: {
                tool: 'optimizely',
                enabled: true,
                ready: true,
                status: 'ready',
                detail: 'read-only API access to Shop',
                adapter: OPTIMIZELY_ADAPTER,
                contractVersion: OPTIMIZELY_CONTRACT_VERSION,
                projects: [
                  {
                    name: 'Shop',
                    projectId: '1001',
                    description: 'The web shop',
                    environments: ['production'],
                  },
                ],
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
        .end(JSON.stringify({ status: 'completed', output: '{"flag":{"key":"shop_banner"}}' }));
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
          kind: 'optimizely',
          label: 'Optimizely',
          host: 'api.optimizely.com',
          settings: {},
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
          toolsCount: null,
          credentialVersion: 1,
          reporter: 'cli-runtime',
          reportedAt: Date.now(),
        },
      ],
      channelTools: assigned
        ? [{ teamId: TEAM, channelId: 'CCHAN', kind: 'optimizely', instanceId: ID }]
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

it('offers the four Optimizely tools on an assigned, ready instance and sends validated reads with the binding', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(true, runtime.url);
  expect([...binding.enabled]).toEqual(['optimizely']);
  const checks: string[] = [];
  const tools = createReadServiceTools({
    ...binding,
    authorize: async (capability) => {
      checks.push(capability);
    },
  });
  expect(Object.keys(tools).sort()).toEqual([
    'optimizely_changes',
    'optimizely_flag',
    'optimizely_results',
    'optimizely_search',
  ]);
  expect(tools.optimizely_flag!.description).toContain(
    'Shop (1001; The web shop; environments production)',
  );
  const reply = (await tools.optimizely_flag!.execute!(
    { flagKey: 'shop_banner' },
    {} as Parameters<NonNullable<NonNullable<typeof tools.optimizely_flag>['execute']>>[1],
  )) as { result: { ok: boolean; data: unknown } };
  expect(reply.result).toMatchObject({ ok: true, data: { flag: { key: 'shop_banner' } } });
  expect(runtime.bodies).toEqual([
    {
      path: '/optimizely',
      instanceId: ID,
      teamId: TEAM,
      timeoutMs: 30000,
      maxOutputBytes: 48000,
      operation: 'flag',
      operationArgs: {
        kind: 'flag',
        flagKey: 'shop_banner',
        environment: 'production',
        project: '1001',
      },
      binding: {
        adapter: OPTIMIZELY_ADAPTER,
        contractVersion: OPTIMIZELY_CONTRACT_VERSION,
        credentialFingerprint: FINGERPRINT,
      },
    },
  ]);
  expect(checks).toEqual(['optimizely', 'optimizely']);
  await expect(
    binding.services.optimizely!('flag', { flagKey: 'shop_banner', project: '9999' }),
  ).rejects.toThrow('not available');
  await expect(
    binding.services.optimizely!('flag', { flagKey: 'shop_banner/archive' }),
  ).rejects.toThrow('Optimizely key');
  expect(runtime.bodies).toHaveLength(1);
});

it('offers no Optimizely tool when the instance is not assigned to the channel', async () => {
  const runtime = await cliRuntime();
  const binding = await bind(false, runtime.url);
  expect(binding.enabled.has('optimizely')).toBe(false);
  const tools = createReadServiceTools({ ...binding, authorize: async () => {} });
  expect(Object.keys(tools).filter((name) => name.startsWith('optimizely'))).toEqual([]);
});
