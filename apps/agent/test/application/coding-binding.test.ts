/**
 * The explore binding pins the channel's GitLab instance for a run: no
 * context without a ready assignment, the credential only after the runtime
 * confirms the instance, and every GitLab call re-checked and redacted.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { testSelection } from '../model-fixture.js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { nativeCoding } from '../../src/application/bindings/coding.js';
import { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import { GITLAB_CONTRACT_VERSION } from '../../src/integrations/gitlab/gitlab-operations.js';

const TOKEN = 'glpat-fixture-credential-4567';
const INSTANCE = 'ti_1150000000000001';
const identity = { teamId: 'TTEAM', channelId: 'CCHAN', userId: 'UTEST' } as IntakeRequest;

let server: http.Server;
let base = '';
let ready = true;
let secretReads = 0;
let secretStatus = 200;
let codingTokens: Array<string | undefined> = [];
let runtimeCalls: Array<{ operation: string; instanceId: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/readyz') {
      res.end(
        JSON.stringify({
          service: 'cli-runtime',
          configVersion: 1,
          syncError: null,
          instances: [
            {
              instanceId: INSTANCE,
              teamId: 'TTEAM',
              kind: 'gitlab',
              label: 'GitLab',
              credentialVersion: 1,
              state: ready ? 'ready' : 'pending',
              detail: '',
              gitlab: {
                ready,
                status: ready ? 'ready' : 'pending',
                detail: '',
                host: 'gitlab.example.com',
                contractVersion: GITLAB_CONTRACT_VERSION,
              },
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === `/internal/tool-instances/${INSTANCE}/secret`) {
      secretReads += 1;
      if (secretStatus !== 200) {
        res.statusCode = secretStatus;
        res.end('{}');
        return;
      }
      codingTokens.push(req.headers['x-support-agent-coding-token'] as string | undefined);
      res.end(
        JSON.stringify({
          id: INSTANCE,
          credential: TOKEN,
          credentialVersion: 1,
          teamId: 'TTEAM',
          kind: 'gitlab',
        }),
      );
      return;
    }
    if (url.pathname === '/gitlab') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const request = JSON.parse(body) as { operation: string; instanceId: string };
        runtimeCalls.push({ operation: request.operation, instanceId: request.instanceId });
        res.end(
          JSON.stringify({
            status: 'completed',
            httpStatus: 200,
            output: JSON.stringify({
              id: 7,
              path_with_namespace: 'group/app',
              description: `echoed ${TOKEN}`,
            }),
            truncated: false,
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  ready = true;
  secretReads = 0;
  secretStatus = 200;
  codingTokens = [];
  runtimeCalls = [];
});

function config(assigned: boolean) {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSender: null,
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
      toolInstances: [
        {
          id: INSTANCE,
          teamId: 'TTEAM',
          kind: 'gitlab',
          label: 'GitLab',
          host: 'gitlab.example.com',
          settings: {},
          hasCredential: true,
          credentialVersion: 1,
          status: 'enabled',
        },
      ],
      toolStatuses: [
        {
          instanceId: INSTANCE,
          state: 'ready',
          detail: '',
          toolsCount: null,
          credentialVersion: 1,
          reporter: 'cli-runtime',
          reportedAt: Date.now(),
        },
      ],
      channelTools: assigned
        ? [{ teamId: 'TTEAM', channelId: 'CCHAN', kind: 'gitlab', instanceId: INSTANCE }]
        : [],
    } as never),
    {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 1, perThread: 1 },
      execution: { maxInferenceInvocations: 1 },
    },
  );
}

const CODING_TOKEN = 'fixture-coding-token-fixture-coding-token';

const binding = (assigned = true) =>
  nativeCoding({
    codingToken: CODING_TOKEN,
    configuration: async () => config(assigned),
    storageDir: '/var/lib/support-agent/coding',
    workspaceTtlDays: 7,
    adminUrl: base,
    adminToken: 'fixture-admin-token',
    url: base,
    token: 'fixture-cli-token',
  });

const prepare = (assigned = true, authorize = async () => {}) =>
  binding(assigned).prepare({ identity, signal: new AbortController().signal, authorize });

it('pins the ready GitLab instance and its credential for the run', async () => {
  const context = await prepare();
  expect(context).toMatchObject({
    storageDir: '/var/lib/support-agent/coding',
    gitlabHost: 'gitlab.example.com',
    gitlabToken: TOKEN,
  });
  expect(secretReads).toBe(1);
  // The admin service releases GitLab credentials to the agent on this token.
  expect(codingTokens).toEqual([CODING_TOKEN]);
  const result = await context!.gitlab({ kind: 'get_project', project: 'group/app' });
  expect(runtimeCalls).toEqual([{ operation: 'get_project', instanceId: INSTANCE }]);
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(context!.redact(`x ${TOKEN} ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`)).toBe(
    'x [redacted] [redacted]',
  );
});

it('offers no coding context without an assignment or a ready instance', async () => {
  expect(await prepare(false)).toBeUndefined();
  ready = false;
  expect(await prepare()).toBeUndefined();
  expect(secretReads).toBe(0);
});

it('says why a run with a GitLab assignment gets no coding tools, and stays quiet without one', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await prepare(false)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    secretStatus = 403;
    expect(await prepare()).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain(
      `coding tools unavailable instance=${INSTANCE} reason=admin service answered HTTP 403`,
    );
    expect(line).not.toContain(TOKEN);
  } finally {
    warn.mockRestore();
  }
});

it('sandbox mode without a ready assignment: no coding context, zero sandbox acquire and zero mutating calls', async () => {
  const calls: string[] = [];
  const provider = new Proxy(
    {},
    {
      get: (_target, name) => async () => {
        calls.push(String(name));
      },
    },
  );
  const sandbox = new SandboxRuntime({
    provider: () => provider as never,
    commandTimeoutMs: 600_000,
    log: { info() {}, warn() {}, error() {} },
  });
  const coding = nativeCoding({
    codingToken: CODING_TOKEN,
    configuration: async () => config(false),
    storageDir: '/var/lib/support-agent/coding',
    workspaceTtlDays: 7,
    adminUrl: base,
    adminToken: 'fixture-admin-token',
    url: base,
    token: 'fixture-cli-token',
    sandbox,
  });
  expect(coding).toMatchObject({ mode: 'sandbox', version: 'sandbox-1' });
  const context = await coding.prepare({
    identity,
    signal: new AbortController().signal,
    authorize: async () => {},
  });
  // The service builds the sandbox tools only from a context: none, so no step can run.
  expect(context).toBeUndefined();
  expect(calls).toEqual([]);
  expect(secretReads).toBe(0);
});

it('stops when the run loses its authorization', async () => {
  let allowed = true;
  const context = await prepare(true, async () => {
    if (!allowed) throw new Error('authorization revoked');
  });
  allowed = false;
  await expect(context!.gitlab({ kind: 'get_project', project: 'group/app' })).rejects.toThrow(
    'authorization revoked',
  );
  expect(runtimeCalls).toEqual([]);
});

it('requires an absolute store', () => {
  expect(() =>
    nativeCoding({
      configuration: async () => config(true),
      storageDir: 'relative',
      workspaceTtlDays: 7,
      adminUrl: base,
      adminToken: 'x',
      url: base,
      token: 'x',
    }),
  ).toThrow('absolute coding store required');
});
