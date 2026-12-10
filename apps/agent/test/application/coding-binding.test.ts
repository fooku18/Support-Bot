/**
 * The explore binding pins the channel's GitLab instance for a run: no
 * context without a ready assignment, the credential only after the runtime
 * confirms the instance, and every GitLab call re-checked and redacted.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { testSelection } from '../model-fixture.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileDocument } from '../../../admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../src/application/configuration/config.js';
import { assignedGitlab, nativeCoding } from '../../src/application/bindings/coding.js';
import type { AssignedGitlab } from '../../src/application/bindings/task-completion.js';
import { SandboxRuntime } from '../../src/application/bindings/sandbox-runtime.js';
import type { IntakeRequest } from '../../src/contracts/dto.js';
import {
  GITLAB_CONTRACT_VERSION,
  validateGitlabOperation,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import { writeIntent } from '../../src/domain/publication/publisher.js';
import { readWatch } from '../../src/domain/publication/ci-watch.js';
import { markWorkspaceUsed } from '../../src/infrastructure/storage/workspace-retention.js';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';
import { FakeSandboxProvider } from '../infrastructure/sandbox/fake-provider.js';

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
/** The `/gitlab` answer's output; default a project that echoes the credential. */
let gitlabOutput: unknown = null;
/** Whole runtime answers by operation, over `gitlabOutput`. */
let gitlabAnswers = new Map<string, Record<string, unknown>>();
let unreadyAfter: string | null = null;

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
        if (request.operation === unreadyAfter) ready = false;
        const answer = gitlabAnswers.get(request.operation);
        if (answer) {
          res.end(JSON.stringify(answer));
          return;
        }
        res.end(
          JSON.stringify({
            status: 'completed',
            httpStatus: 200,
            output: JSON.stringify(
              gitlabOutput ?? {
                id: 7,
                path_with_namespace: 'group/app',
                description: `echoed ${TOKEN}`,
              },
            ),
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
  gitlabOutput = null;
  gitlabAnswers = new Map();
  unreadyAfter = null;
});

function config(assigned: boolean, ready = true, host = 'gitlab.example.com') {
  return deriveCoordinatorConfig(
    compileDocument(1, {
      installations: [
        {
          teamId: 'TTEAM',
          teamName: 'Synthetic',
          botUserId: 'UBOT',
          botId: 'BBOT',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: 'TTEAM', channelId: 'CCHAN', enabled: true }],
      toolInstances: [
        {
          id: INSTANCE,
          teamId: 'TTEAM',
          kind: 'gitlab',
          label: 'GitLab',
          host,
          settings: {},
          hasCredential: true,
          credentialVersion: 1,
          status: 'enabled',
        },
      ],
      toolStatuses: [
        {
          instanceId: INSTANCE,
          state: ready ? 'ready' : 'error',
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
  expect(coding).toMatchObject({ mode: 'sandbox', version: 'sandbox-4' });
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

it('binds comment digests only with publication, status messages and their own switch', () => {
  const watch = (switches: { publish?: boolean; mrStatus?: boolean; mrDigests?: boolean }) =>
    nativeCoding({
      configuration: async () => config(true),
      storageDir: os.tmpdir(),
      workspaceTtlDays: 7,
      adminUrl: base,
      adminToken: 'x',
      url: base,
      token: 'x',
      sandbox: {} as never,
      ...switches,
    }).watch;
  const on = watch({ publish: true, mrStatus: true, mrDigests: true });
  expect(on?.digests).toBeDefined();
  expect(on?.assignment).toBeDefined();
  expect(on?.mentions).toBeUndefined();
  const off = watch({ publish: true, mrStatus: true });
  expect(off?.status).toBeDefined();
  expect(off).not.toHaveProperty('digests');
  expect(off).not.toHaveProperty('assignment');
  expect(watch({ publish: true, mrDigests: true })).not.toHaveProperty('digests');
  expect(watch({ mrStatus: true, mrDigests: true })).toBeUndefined();
});

it.each([
  ['ready', config(true)],
  ['unready', config(true, false)],
  ['lost', config(false)],
  ['lost', config(true, true, 'other.example.com')],
] as const)("tells a digest its channel's GitLab assignment: %s", async (state, current) => {
  const { watch } = nativeCoding({
    configuration: async () => current,
    storageDir: os.tmpdir(),
    workspaceTtlDays: 7,
    adminUrl: base,
    adminToken: 'x',
    url: base,
    token: 'x',
    sandbox: {} as never,
    publish: true,
    mrStatus: true,
    mrDigests: true,
  });
  expect(await watch!.assignment!('TTEAM', 'CCHAN', INSTANCE, 'gitlab.example.com')).toBe(state);
});

describe('the task-completion sweep of the binding', () => {
  const WORKSPACE = 'c'.repeat(64);
  let storageDir: string;
  // Whether the channel still has its GitLab assignment in the settings.
  let channelAssigned = true;
  beforeEach(() => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-binding-'));
    channelAssigned = true;
  });
  afterEach(() => fs.rmSync(storageDir, { recursive: true, force: true }));

  const fixture = (options: {
    publish: boolean;
    instanceId?: string;
    ciFix?: number;
    draft?: boolean;
  }) => {
    const provider = new FakeSandboxProvider({
      endpoint: 'http://127.0.0.1:1/',
      token: 't',
      health: { protocol: 5, version: '0', revision: 'r' },
      workspace: 'live',
    });
    provider.states.set(WORKSPACE, 'suspended');
    writeIntent(storageDir, WORKSPACE, 'group__app', {
      version: 1,
      assignment: {
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        instanceId: options.instanceId ?? INSTANCE,
      },
      projectId: 7,
      canonicalPath: 'group/app',
      host: 'gitlab.example.com',
      taskBranch: `support-agent/${WORKSPACE.slice(0, 16)}`,
      targetBranch: 'main',
      transportUrl: 'https://gitlab.example.com/group/app.git',
      expectedRemoteHead: null,
      testedTreeHash: 'f'.repeat(32),
      commit: 'a'.repeat(40),
      tree: null,
      operationId: 'op',
      runId: '00000000-0000-4000-8000-000000000001',
      runSeq: 1,
      state: 'completed',
      mrIid: 3,
      mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/3',
      mrTitle: null,
      lastError: null,
      updatedAtMs: 1,
    });
    const sandbox = new SandboxRuntime({
      provider: () => provider,
      commandTimeoutMs: 600_000,
      log: { info() {}, warn() {}, error() {} },
    });
    const coding = nativeCoding({
      codingToken: CODING_TOKEN,
      configuration: async () => config(channelAssigned),
      storageDir,
      workspaceTtlDays: 7,
      adminUrl: base,
      adminToken: 'fixture-admin-token',
      url: base,
      token: 'fixture-cli-token',
      sandbox,
      publish: options.publish,
      ...(options.ciFix ? { ciFixMaxAttempts: options.ciFix } : {}),
      ...(options.draft ? { mrDraft: true, mrReviewers: [] } : {}),
    });
    return { provider, coding };
  };

  it('watches every publication; CI_FIX_MAX_ATTEMPTS is only the repair budget', () => {
    for (const ciFix of [0, 1, 10]) {
      const { coding } = fixture({ publish: true, ciFix });
      expect(coding.version).toBe('sandbox-publish-8');
      expect(coding.watch?.maxAttempts).toBe(ciFix);
    }
    const drafts = fixture({ publish: true, ciFix: 0, draft: true }).coding;
    expect(drafts.version).toBe('sandbox-publish-draft-4');
    expect(drafts.watch?.maxAttempts).toBe(0);
    const off = fixture({ publish: false }).coding;
    expect(off.version).toBe('sandbox-4');
    expect(off.watch).toBeUndefined();
  });

  it("keeps a watched workspace past the watch's expiry only while the poller runs", async () => {
    for (const [publish, ciFix] of [
      [true, 1],
      [true, 0],
      [false, 0],
    ] as const) {
      const { coding } = fixture({ publish, ciFix });
      // Idle past the 7-day TTL; its watch was last written 3 days ago (a
      // long stop: past the poller's 48-hour report bound).
      markWorkspaceUsed(workspacePaths(storageDir, WORKSPACE), Date.now() - 8 * 24 * 3600_000);
      const record = path.join(storageDir, 'workspaces', WORKSPACE, 'watch', 'group__app.json');
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, '{}');
      const written = new Date(Date.now() - 72 * 3600_000);
      fs.utimesSync(record, written, written);
      // Only the poller removes the record, after reporting the watch's end;
      // without the poller (a rollback to CODING_PUBLISH=off) it has expired.
      expect(await coding.sweep!(() => false)).toEqual(publish ? [] : [WORKSPACE]);
    }
  });

  it('is absent without CODING_PUBLISH=on', () => {
    expect(fixture({ publish: false }).coding.completeTasks).toBeUndefined();
  });

  it('reads the task MR through the CLI runtime for the recorded assignment, without a secret, and closes when it is merged', async () => {
    const { provider, coding } = fixture({ publish: true });
    gitlabOutput = { iid: 3, project_id: 7, state: 'merged' };
    await coding.completeTasks!(provider, () => false);
    expect(runtimeCalls).toEqual([{ operation: 'get_merge_request', instanceId: INSTANCE }]);
    expect(secretReads).toBe(0);
    expect(provider.states.get(WORKSPACE)).toBe('closed');
  });

  it("keeps the sandbox without a GitLab call when the channel's assignment changed", async () => {
    const { provider, coding } = fixture({ publish: true, instanceId: 'ti_1150000000000002' });
    gitlabOutput = { iid: 3, project_id: 7, state: 'merged' };
    await coding.completeTasks!(provider, () => false);
    expect(runtimeCalls).toEqual([]);
    expect(provider.states.get(WORKSPACE)).toBe('suspended');
  });

  it('keeps the sandbox while the instance is not ready in the CLI runtime', async () => {
    const { provider, coding } = fixture({ publish: true });
    ready = false;
    gitlabOutput = { iid: 3, project_id: 7, state: 'merged' };
    await coding.completeTasks!(provider, () => false);
    expect(runtimeCalls).toEqual([]);
    expect(provider.states.get(WORKSPACE)).toBe('suspended');
  });

  it("holds a fix run to the watch's GitLab assignment in the channel's current settings", async () => {
    const { coding } = fixture({ publish: true, ciFix: 1 });
    const watch = coding.watch!;
    // No watch for the checkout: no fix run.
    expect(await watch.assigned(WORKSPACE, 'group__app')).toBe(false);
    watch.poller.begin(WORKSPACE, {
      version: 1,
      slug: 'group__app',
      runId: '00000000-0000-4000-8000-000000000001',
      project: 'group/app',
      thread: {
        installationId: 'TTEAM',
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        rootTs: '1.1',
        messageTs: '1.1',
        userId: 'U1',
        authorBotId: null,
      },
      fixRun: false,
      pushedAtMs: Date.now(),
    });
    expect(
      watch.poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001'),
    ).toContain('watches');
    expect(await watch.assigned(WORKSPACE, 'group__app')).toBe(true);
    expect(await watch.assigned(WORKSPACE, 'other__app')).toBe(false);
    // Judged in the configuration an authority check read, not in a read of
    // its own.
    expect(await watch.assigned(WORKSPACE, 'group__app', config(false))).toBe(false);
    expect(await watch.assigned(WORKSPACE, 'group__app', config(true))).toBe(true);
    // A watch whose end is saved (its report pending) serves no fix run.
    const file = path.join(storageDir, 'workspaces', WORKSPACE, 'watch', 'group__app.json');
    const saved = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(saved), ended: { key: 'k', text: 'CI watch expired.' } }),
    );
    // A valid record with a saved end, not a damaged one.
    expect(readWatch(storageDir, WORKSPACE, 'group__app')?.ended?.key).toBe('k');
    expect(await watch.assigned(WORKSPACE, 'group__app')).toBe(false);
    fs.writeFileSync(file, saved);
    expect(await watch.assigned(WORKSPACE, 'group__app')).toBe(true);
    // The channel lost its GitLab assignment: the watch's authority is gone.
    channelAssigned = false;
    expect(await watch.assigned(WORKSPACE, 'group__app')).toBe(false);
    expect(runtimeCalls).toEqual([]);
  });

  it('sends the ready write only through the pipeline watch', async () => {
    const source = {
      configuration: async () => config(true),
      adminUrl: base,
      adminToken: 'fixture-admin-token',
      url: base,
      token: 'fixture-cli-token',
    };
    const assignment = { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: INSTANCE };
    const ready = validateGitlabOperation('mark_merge_request_ready', {
      project: '7',
      merge_request_iid: 3,
      task: WORKSPACE,
      expected_target_branch: 'main',
      expected_sha: 'a'.repeat(40),
      reviewers: [],
    });
    await expect(assignedGitlab(source)(assignment, 'gitlab.example.com', ready)).rejects.toThrow(
      'the sweeps only read',
    );
    const close = validateGitlabOperation('set_merge_request_state', {
      project: '7',
      merge_request_iid: 3,
      state_event: 'close',
      task: WORKSPACE,
      expected_target_branch: 'main',
    });
    await expect(
      assignedGitlab(source, ['mark_merge_request_ready'])(assignment, 'gitlab.example.com', close),
    ).rejects.toThrow('this caller only sends mark_merge_request_ready');
    expect(runtimeCalls).toEqual([]);
    await assignedGitlab(source, ['mark_merge_request_ready'])(
      assignment,
      'gitlab.example.com',
      ready,
    );
    expect(runtimeCalls.map((c) => c.operation)).toEqual(['mark_merge_request_ready']);
  });

  it("a trusted merge request read names its head pipeline (the model's read does not)", async () => {
    const source = {
      configuration: async () => config(true),
      adminUrl: base,
      adminToken: 'fixture-admin-token',
      url: base,
      token: 'fixture-cli-token',
    };
    const assignment = { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: INSTANCE };
    gitlabAnswers.set('get_merge_request', {
      status: 'completed',
      httpStatus: 200,
      output: JSON.stringify({
        iid: 3,
        project_id: 7,
        state: 'opened',
        head_pipeline: { id: 9, sha: 'a'.repeat(40), status: 'running', web_url: 'x', user: {} },
      }),
      truncated: false,
    });
    const read = await assignedGitlab(source)(
      assignment,
      'gitlab.example.com',
      validateGitlabOperation('get_merge_request', { project: '7', merge_request_iid: 3 }),
    );
    expect((read.data as Record<string, unknown>).head_pipeline).toEqual({
      id: 9,
      sha: 'a'.repeat(40),
      status: 'running',
      web_url: 'x',
    });
  });

  it('allows the watch to clear evidence drafts with the ordinary draft setting off', async () => {
    const watchGitlab = (coding: ReturnType<typeof fixture>['coding']) =>
      (coding.watch!.poller as unknown as { options: { gitlab: AssignedGitlab } }).options.gitlab;
    const ready = validateGitlabOperation('mark_merge_request_ready', {
      project: '7',
      merge_request_iid: 3,
      task: WORKSPACE,
      expected_target_branch: 'main',
      expected_sha: 'a'.repeat(40),
      reviewers: [],
    });
    const assignment = { teamId: 'TTEAM', channelId: 'CCHAN', instanceId: INSTANCE };
    await watchGitlab(fixture({ publish: true, ciFix: 1 }).coding)(
      assignment,
      'gitlab.example.com',
      ready,
    );
    expect(runtimeCalls.map((call) => call.operation)).toEqual(['mark_merge_request_ready']);
  });

  it('reports a ready write as unconfirmed when the runtime check after it fails', async () => {
    const { coding } = fixture({ publish: true, ciFix: 1, draft: true });
    const poller = coding.watch!.poller;
    poller.begin(WORKSPACE, {
      version: 1,
      slug: 'group__app',
      runId: '00000000-0000-4000-8000-000000000001',
      project: 'group/app',
      thread: {
        installationId: 'TTEAM',
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        rootTs: '1.1',
        messageTs: '1.1',
        userId: 'U1',
        authorBotId: null,
      },
      fixRun: false,
      pushedAtMs: Date.now(),
    });
    poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001');
    const answer = (output: unknown) => ({
      status: 'completed',
      httpStatus: 200,
      output: JSON.stringify(output),
      truncated: false,
    });
    const mr = { iid: 3, project_id: 7, state: 'opened', sha: 'a'.repeat(40) };
    gitlabAnswers.set('get_merge_request', answer({ ...mr, draft: true, title: 'Draft: Fix' }));
    gitlabAnswers.set(
      'get_merge_request_pipelines',
      answer([
        { id: 100, sha: 'a'.repeat(40), ref: 'refs/merge-requests/3/head', status: 'success' },
      ]),
    );
    gitlabAnswers.set(
      'mark_merge_request_ready',
      answer({ ...mr, draft: false, title: 'Fix', reviewers: [] }),
    );
    unreadyAfter = 'mark_merge_request_ready';
    const reports: Array<{ key: string; text: string }> = [];
    await poller.pass({
      uncertain: async () => false,
      busy: () => false,
      fixRun: async () => ({ state: 'none' }),
      receipt: async () => null,
      admitFix: async () => ({ outcome: 'started' }),
      report: async (_workspaceId, _watch, key, text) => {
        reports.push({ key, text });
      },
      ended: () => {},
      exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
    });
    expect(runtimeCalls.map((c) => c.operation)).toContain('mark_merge_request_ready');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.key).toMatch(/:ready-unconfirmed$/);
    expect(reports[0]!.text).toContain(
      'whether it was marked ready is unconfirmed (GitLab mark_merge_request_ready was sent, but the GitLab check after it failed',
    );
    expect(reports[0]!.text).not.toContain('stays a draft');
  });

  it.each([409, 429])(
    'keeps the watch for a ready write GitLab refused with %i, even when the runtime check after it fails',
    async (httpStatus) => {
      const { coding } = fixture({ publish: true, ciFix: 1, draft: true });
      const poller = coding.watch!.poller;
      poller.begin(WORKSPACE, {
        version: 1,
        slug: 'group__app',
        runId: '00000000-0000-4000-8000-000000000001',
        project: 'group/app',
        thread: {
          installationId: 'TTEAM',
          teamId: 'TTEAM',
          channelId: 'CCHAN',
          rootTs: '1.1',
          messageTs: '1.1',
          userId: 'U1',
          authorBotId: null,
        },
        fixRun: false,
        pushedAtMs: Date.now(),
      });
      poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001');
      const answer = (output: unknown) => ({
        status: 'completed',
        httpStatus: 200,
        output: JSON.stringify(output),
        truncated: false,
      });
      const mr = { iid: 3, project_id: 7, state: 'opened', sha: 'a'.repeat(40) };
      gitlabAnswers.set('get_merge_request', answer({ ...mr, draft: true, title: 'Draft: Fix' }));
      gitlabAnswers.set(
        'get_merge_request_pipelines',
        answer([
          { id: 100, sha: 'a'.repeat(40), ref: 'refs/merge-requests/3/head', status: 'success' },
        ]),
      );
      gitlabAnswers.set('mark_merge_request_ready', {
        status: 'failed',
        httpStatus,
        output: JSON.stringify({ message: 'try again' }),
        truncated: false,
      });
      unreadyAfter = 'mark_merge_request_ready';
      const reports: Array<{ key: string; text: string }> = [];
      await poller.pass({
        uncertain: async () => false,
        busy: () => false,
        fixRun: async () => ({ state: 'none' }),
        receipt: async () => null,
        admitFix: async () => ({ outcome: 'started' }),
        report: async (_workspaceId, _watch, key, text) => {
          reports.push({ key, text });
        },
        ended: () => {},
        exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
      });
      expect(runtimeCalls.map((c) => c.operation)).toContain('mark_merge_request_ready');
      expect(reports).toEqual([]);
      expect(readWatch(storageDir, WORKSPACE, 'group__app')).toMatchObject({ ended: null });
    },
  );

  it('reports a ready write as unconfirmed when its answer is incomplete', async () => {
    const { coding } = fixture({ publish: true, ciFix: 1, draft: true });
    const poller = coding.watch!.poller;
    poller.begin(WORKSPACE, {
      version: 1,
      slug: 'group__app',
      runId: '00000000-0000-4000-8000-000000000001',
      project: 'group/app',
      thread: {
        installationId: 'TTEAM',
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        rootTs: '1.1',
        messageTs: '1.1',
        userId: 'U1',
        authorBotId: null,
      },
      fixRun: false,
      pushedAtMs: Date.now(),
    });
    poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001');
    const answer = (output: unknown, truncated = false) => ({
      status: 'completed',
      httpStatus: 200,
      output: JSON.stringify(output),
      truncated,
    });
    const mr = { iid: 3, project_id: 7, state: 'opened', sha: 'a'.repeat(40) };
    gitlabAnswers.set('get_merge_request', answer({ ...mr, draft: true, title: 'Draft: Fix' }));
    gitlabAnswers.set(
      'get_merge_request_pipelines',
      answer([
        { id: 100, sha: 'a'.repeat(40), ref: 'refs/merge-requests/3/head', status: 'success' },
      ]),
    );
    gitlabAnswers.set(
      'mark_merge_request_ready',
      answer({ ...mr, draft: false, title: 'Fix', reviewers: [] }, true),
    );
    const reports: Array<{ key: string; text: string }> = [];
    await poller.pass({
      uncertain: async () => false,
      busy: () => false,
      fixRun: async () => ({ state: 'none' }),
      receipt: async () => null,
      admitFix: async () => ({ outcome: 'started' }),
      report: async (_workspaceId, _watch, key, text) => {
        reports.push({ key, text });
      },
      ended: () => {},
      exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.key).toMatch(/:ready-unconfirmed$/);
    expect(reports[0]!.text).toContain(
      'whether it was marked ready is unconfirmed (GitLab mark_merge_request_ready was sent, but its answer is incomplete',
    );
  });

  it.each([409, 429])(
    'keeps the watch on a %s refusal of the ready write whose body is cut',
    async (httpStatus) => {
      const { coding } = fixture({ publish: true, ciFix: 1, draft: true });
      const poller = coding.watch!.poller;
      poller.begin(WORKSPACE, {
        version: 1,
        slug: 'group__app',
        runId: '00000000-0000-4000-8000-000000000001',
        project: 'group/app',
        thread: {
          installationId: 'TTEAM',
          teamId: 'TTEAM',
          channelId: 'CCHAN',
          rootTs: '1.1',
          messageTs: '1.1',
          userId: 'U1',
          authorBotId: null,
        },
        fixRun: false,
        pushedAtMs: Date.now(),
      });
      poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001');
      const answer = (output: unknown) => ({
        status: 'completed',
        httpStatus: 200,
        output: JSON.stringify(output),
        truncated: false,
      });
      const mr = { iid: 3, project_id: 7, state: 'opened', sha: 'a'.repeat(40) };
      gitlabAnswers.set('get_merge_request', answer({ ...mr, draft: true, title: 'Draft: Fix' }));
      gitlabAnswers.set(
        'get_merge_request_pipelines',
        answer([
          { id: 100, sha: 'a'.repeat(40), ref: 'refs/merge-requests/3/head', status: 'success' },
        ]),
      );
      gitlabAnswers.set('mark_merge_request_ready', {
        status: 'failed',
        httpStatus,
        output: `{"message":"${'x'.repeat(100)}`,
        truncated: true,
      });
      const reports: Array<{ key: string; text: string }> = [];
      await poller.pass({
        uncertain: async () => false,
        busy: () => false,
        fixRun: async () => ({ state: 'none' }),
        receipt: async () => null,
        admitFix: async () => ({ outcome: 'started' }),
        report: async (_workspaceId, _watch, key, text) => {
          reports.push({ key, text });
        },
        ended: () => {},
        exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
      });
      expect(runtimeCalls.map((c) => c.operation)).toContain('mark_merge_request_ready');
      expect(reports).toEqual([]);
    },
  );

  it("gives a fix run the end of a job log longer than the runtime's retained part", async () => {
    const { coding } = fixture({ publish: true, ciFix: 1 });
    const poller = coding.watch!.poller;
    poller.begin(WORKSPACE, {
      version: 1,
      slug: 'group__app',
      runId: '00000000-0000-4000-8000-000000000001',
      project: 'group/app',
      thread: {
        installationId: 'TTEAM',
        teamId: 'TTEAM',
        channelId: 'CCHAN',
        rootTs: '1.1',
        messageTs: '1.1',
        userId: 'U1',
        authorBotId: null,
      },
      fixRun: false,
      pushedAtMs: Date.now(),
    });
    expect(
      poller.published(WORKSPACE, 'group__app', '00000000-0000-4000-8000-000000000001'),
    ).toContain('watches');
    const answer = (output: unknown) => ({
      status: 'completed',
      httpStatus: 200,
      output: JSON.stringify(output),
      truncated: false,
    });
    gitlabAnswers.set(
      'get_merge_request',
      answer({ iid: 3, project_id: 7, state: 'opened', sha: 'a'.repeat(40) }),
    );
    gitlabAnswers.set(
      'get_merge_request_pipelines',
      answer([
        { id: 100, sha: 'a'.repeat(40), ref: 'refs/merge-requests/3/head', status: 'failed' },
      ]),
    );
    gitlabAnswers.set(
      'get_pipeline_jobs',
      answer([{ id: 1000, name: 'lint', stage: 'test', status: 'failed' }]),
    );
    gitlabAnswers.set(
      'get_job',
      answer({ id: 1000, name: 'lint', status: 'failed', failure_reason: 'script_failure' }),
    );
    // A 60 000-byte log: the runtime keeps the last 48 000 bytes and says so.
    const tail = `${'x'.repeat(47_980)}\nLINT FAILED: x.md\n`;
    gitlabAnswers.set('get_job_trace', {
      status: 'completed',
      httpStatus: 200,
      output: tail,
      truncated: true,
      textMeta: { totalBytes: 60_000, returnedBytes: tail.length, part: 'tail', cut: false },
    });
    const prompts: string[] = [];
    await poller.pass({
      uncertain: async () => false,
      busy: () => false,
      fixRun: async () => ({ state: 'none' }),
      receipt: async () => null,
      admitFix: async (_workspaceId, _watch, prompt) => {
        prompts.push(prompt);
        return { outcome: 'started' };
      },
      report: async () => {},
      ended: () => {},
      exclusive: async (_workspaceId, _watch, action) => ({ held: true, value: await action() }),
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('LINT FAILED: x.md');
    expect(runtimeCalls.map((c) => c.operation)).toContain('get_job_trace');
  });
});
