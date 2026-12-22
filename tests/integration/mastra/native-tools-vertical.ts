import { replayOrgChart } from './n8n-contract.js';
import { testSelection } from '../../../apps/agent/test/model-fixture.js';
/* eslint-disable @typescript-eslint/no-explicit-any -- synthetic wire assertions against the real runtime */
/**
 * The `tools` suite (T3). Two roles, each in its own container started by
 * tests/integration/run-native.mjs:
 *
 * - `upstream`: the fake HTTPS services (native-tools-upstream.ts) on port
 *   443, reached by the egress proxy under the real host names.
 * - `client`: the agent side. It serves the synthetic settings service the
 *   real CLI runtime syncs its instances and credentials from, compiles the
 *   channel's tool assignment with the settings service's own compiler, and
 *   calls the agent's real read-service binding and Mastra tools against the
 *   real CLI runtime, which reaches the upstream only through the real egress
 *   proxy.
 *
 * Nothing here changes product behaviour: every test value enters through
 * configuration (instances, host lists, the trusted CA, network aliases).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { compileDocument } from '../../../apps/admin/src/compile.js';
import { deriveCoordinatorConfig } from '../../../apps/agent/src/application/configuration/config.js';
import type { SearchRun } from '../../../apps/agent/src/application/agent-options.js';
import { nativeReadServices } from '../../../apps/agent/src/application/bindings/read-services.js';
import { createReadServiceTools } from '../../../apps/agent/src/mastra/tools/read-services.js';
import { fetchCliRuntimeReadiness } from '../../../apps/agent/src/integrations/tools/tool-runtime-readiness.js';
import {
  gitlabViaRuntime,
  readViaRuntime,
} from '../../../apps/agent/src/integrations/tools/runtime-client.js';
import {
  createNativeMessageClient,
  type NativeMessageClient,
} from '../../../apps/agent/src/integrations/slack/message-client.js';
import { validateGitlabOperation } from '../../../apps/agent/src/integrations/gitlab/gitlab-operations.js';
import {
  normalizeGitlabOutput,
  type LocatedMergeRequest,
} from '../../../apps/agent/src/integrations/gitlab/gitlab-rest-adapter.js';
import {
  ATLASSIAN_CLOUD_ID,
  ATLASSIAN_EMAIL,
  ATLASSIAN_SITE,
  CHANNEL_ID,
  DATADOG_SITE,
  GITLAB_BINARY_BYTES,
  GITLAB_BINARY_PATH,
  GITLAB_BLOCKED_HOST,
  GITLAB_FILE_PATH,
  GITLAB_FILE_TEXT,
  GITLAB_HOST,
  GITLAB_MR_IID,
  GITLAB_REVIEWER,
  GITLAB_REVIEW_MR_IID,
  GITLAB_REVIEW_REFS,
  GITLAB_REVIEW_REFUSED,
  GITLAB_PROJECT,
  GITLAB_RELEASE_BRANCH,
  GITLAB_TASK_BRANCH,
  GITLAB_TASK_ID,
  GITLAB_UNAPPROVED_HOST,
  GITLAB_UPLOAD_SECRET,
  OPTIMIZELY_FLAG,
  OPSGENIE_HANDLE,
  OPSGENIE_READ_PATHS,
  OTHER_TEAM_ID,
  SLACK_BOT_USER,
  SLACK_FIXTURE_USER,
  SLACK_FOUND_CHANNEL,
  TEAM_ID,
  createUpstreamHandler,
  credentialsIn,
  misroutedCredentials,
  type ToolCredentials,
  type UpstreamRecord,
} from './native-tools-upstream.js';

const mode = process.argv[2];
const root = process.env.NATIVE_TEST_ROOT!;
const credentials = JSON.parse(
  fs.readFileSync(process.env.NATIVE_TEST_CREDENTIALS!, 'utf8'),
) as ToolCredentials;
const requestLog = path.join(root, 'upstream-requests.jsonl');

if (mode === 'upstream') {
  const handler = createUpstreamHandler(credentials, (entry) =>
    fs.appendFileSync(requestLog, `${JSON.stringify(entry)}\n`),
  );
  https
    .createServer(
      {
        key: fs.readFileSync(process.env.NATIVE_TEST_TLS_KEY!),
        cert: fs.readFileSync(process.env.NATIVE_TEST_TLS_CERT!),
      },
      (req, res) => void handler(req, res),
    )
    .listen(443, () => console.log('tools upstream listening on 443'));
} else if (mode === 'client') {
  await client();
} else {
  throw new Error('mode must be upstream or client');
}

// --- client -----------------------------------------------------------------

async function client(): Promise<void> {
  // The CLI runtime as deployed (CODING_PUBLISH unset, so off) and a second one with it on.
  const runtimeUrl = 'http://cli-runtime:9877';
  const publishUrl = 'http://cli-runtime-publish:9877';
  const runtimeToken = process.env.NATIVE_TEST_RUNTIME_TOKEN!;
  const adminToken = process.env.NATIVE_TEST_ADMIN_TOKEN!;
  const ids = {
    gitlab: 'ti_7001000000000001',
    atlassian: 'ti_7001000000000002',
    datadog: 'ti_7001000000000003',
    cloudflare: 'ti_7001000000000004',
    slack: 'ti_7001000000000005',
    gitlabUnapproved: 'ti_7001000000000006',
    gitlabBlocked: 'ti_7001000000000007',
    optimizely: 'ti_7001000000000008',
    opsgenie: 'ti_7001000000000009',
  } as const;
  type Row = {
    id: string;
    teamId: string;
    kind: string;
    label: string;
    host: string | null;
    settings: Record<string, unknown>;
    hasCredential: boolean;
    credentialVersion: number;
    status: 'enabled' | 'disabled';
  };
  const row = (
    id: string,
    kind: string,
    label: string,
    host: string,
    settings: Record<string, unknown> = {},
  ): Row => ({
    id,
    teamId: TEAM_ID,
    kind,
    label,
    host,
    settings,
    hasCredential: true,
    credentialVersion: 1,
    status: 'enabled',
  });
  const instances: Row[] = [
    row(ids.gitlab, 'gitlab', 'Tools GitLab', GITLAB_HOST),
    row(ids.atlassian, 'atlassian', 'Tools Atlassian', ATLASSIAN_SITE, {
      cloudId: ATLASSIAN_CLOUD_ID,
      email: ATLASSIAN_EMAIL,
      operations: null,
    }),
    row(ids.datadog, 'datadog', 'Tools Datadog', DATADOG_SITE, {
      toolsets: 'all',
      denyTools: [],
    }),
    row(ids.cloudflare, 'cloudflare', 'Tools Cloudflare', 'api.cloudflare.com', {
      accountId: null,
      zones: null,
    }),
    row(ids.slack, 'slack', 'Tools Slack', 'slack.com'),
    row(ids.optimizely, 'optimizely', 'Tools Optimizely', 'api.optimizely.com'),
    row(ids.opsgenie, 'opsgenie', 'Tools Opsgenie', 'api.opsgenie.com'),
    row(ids.gitlabUnapproved, 'gitlab', 'Unapproved GitLab', GITLAB_UNAPPROVED_HOST),
    row(ids.gitlabBlocked, 'gitlab', 'Blocked GitLab', GITLAB_BLOCKED_HOST),
  ];
  const secretOf: Record<string, string> = {
    [ids.gitlab]: credentials.gitlab,
    [ids.atlassian]: JSON.stringify({ jira: credentials.jira, confluence: credentials.confluence }),
    [ids.datadog]: credentials.datadog,
    [ids.cloudflare]: credentials.cloudflare,
    [ids.slack]: credentials.slack,
    [ids.optimizely]: credentials.optimizely,
    [ids.opsgenie]: credentials.opsgenie,
    [ids.gitlabUnapproved]: credentials.gitlabUnapproved,
    [ids.gitlabBlocked]: credentials.gitlabBlocked,
  };
  const statuses = new Map<string, any>();
  const secretReads: string[] = [];
  let configVersion = 1;

  let mcpWrites = 0;
  // Synthetic settings service for runtime sync and readiness.
  const settings = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part as Uint8Array));
    if (req.headers.authorization !== `Bearer ${adminToken}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://admin');
    if (req.method === 'GET' && url.pathname === '/internal/mcp-servers') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"enabled":false,"servers":[]}');
      return;
    }
    if (url.pathname.startsWith('/internal/mcp-servers/')) mcpWrites++;
    if (req.method === 'GET' && url.pathname === '/internal/tool-instances') {
      const body = JSON.stringify({
        configVersion,
        instances: instances
          .filter((r) => r.status === 'enabled')
          .map(({ status: _status, ...r }) => r),
      });
      const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag }).end(body);
      return;
    }
    const secret = /^\/internal\/tool-instances\/(ti_[a-f0-9]{16})\/secret$/.exec(url.pathname);
    if (req.method === 'GET' && secret) {
      const instance = instances.find((r) => r.id === secret[1] && r.status === 'enabled');
      if (!instance || req.headers['x-support-agent-caller'] !== 'cli-runtime') {
        res.writeHead(404).end();
        return;
      }
      secretReads.push(instance.id);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: instance.id,
          kind: instance.kind,
          teamId: instance.teamId,
          credential: secretOf[instance.id],
          credentialVersion: instance.credentialVersion,
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/tool-instances/status') {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      for (const s of body.statuses)
        statuses.set(s.instanceId, { ...s, reporter: body.reporter, reportedAt: Date.now() });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => settings.listen(9883, resolve));

  /** The channel's configuration as the settings service compiles it. */
  const configuration = (assigned: readonly string[]) => {
    const enabled = instances.filter((r) => r.status === 'enabled');
    const document = compileDocument(configVersion, {
      installations: [
        {
          teamId: TEAM_ID,
          teamName: 'Tools',
          botUserId: SLACK_BOT_USER,
          botId: 'BTOOLS',
          trustedBotSenders: [],
        },
      ],
      channels: [{ teamId: TEAM_ID, channelId: CHANNEL_ID, enabled: true }],
      toolInstances: instances,
      toolStatuses: [...statuses.values()],
      channelTools: enabled
        .filter((r) => assigned.includes(r.id))
        .map((r) => ({ teamId: TEAM_ID, channelId: CHANNEL_ID, kind: r.kind, instanceId: r.id })),
    } as never);
    return deriveCoordinatorConfig(document as never, {
      modelPolicy: { defaultKey: 'test', models: [testSelection('test', 'synthetic')] },
      admission: { global: 5, perThread: 1 },
      execution: { maxInferenceInvocations: 4 },
    });
  };
  /** The agent's binding for one run of the channel with the given assignment. */
  const bind = async (
    assigned: readonly string[],
    messages?: NativeMessageClient,
    run?: SearchRun,
  ) => {
    const binding = await nativeReadServices({
      configuration: async () => configuration(assigned),
      cli: { url: runtimeUrl, token: runtimeToken },
      messages,
    })({ teamId: TEAM_ID, channelId: CHANNEL_ID } as never, new AbortController().signal, run);
    const tools = createReadServiceTools({ ...binding, authorize: async () => {} }) as Record<
      string,
      any
    >;
    return { binding, tools };
  };
  const call = async (tools: Record<string, any>, name: string, args: unknown) => {
    assert(tools[name], `tool ${name} is not offered`);
    const answer = await tools[name].execute(args, {});
    assert(
      answer?.result,
      `tool ${name} returned no result: ${JSON.stringify(answer).slice(0, 300)}`,
    );
    // Exercise the same projection that supplies direct model text. The
    // structured result keeps the data that a Code Mode script receives.
    const rendered = tools[name].toModelOutput(answer);
    assert.equal(rendered.type, 'text');
    return { ...answer.result, modelText: rendered.value };
  };
  const upstream = (): UpstreamRecord[] =>
    fs.existsSync(requestLog)
      ? fs
          .readFileSync(requestLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const leaks = (value: unknown) => credentialsIn(JSON.stringify(value), credentials);
  const readiness = () => fetchCliRuntimeReadiness(runtimeUrl, runtimeToken);
  const stateOf = async (id: string) =>
    (await readiness()).instances.find((i) => i.instanceId === id);

  const tests: Array<{ name: string; status: 'pass' | 'fail'; ms: number; detail: unknown }> = [];
  const check = async (name: string, fn: () => Promise<unknown>) => {
    const started = Date.now();
    try {
      const detail = await fn();
      assert.deepEqual(leaks(detail), [], 'a credential reached the report');
      tests.push({ name, status: 'pass', ms: Date.now() - started, detail });
    } catch (err) {
      const message = String((err as Error)?.stack ?? err);
      // Never write a credential, even into a failure.
      tests.push({
        name,
        status: 'fail',
        ms: Date.now() - started,
        detail: leaks(message).length > 0 ? 'failure text withheld: it held a credential' : message,
      });
    }
  };
  const all = [
    ids.gitlab,
    ids.atlassian,
    ids.datadog,
    ids.cloudflare,
    ids.slack,
    ids.optimizely,
    ids.opsgenie,
  ];

  await check('n8n-recorded-contract', () => replayOrgChart());
  await check('runtime-syncs-instances-and-probes-through-the-egress-proxy', async () => {
    const end = Date.now() + 40_000;
    let report: Awaited<ReturnType<typeof readiness>> | undefined;
    for (;;) {
      report = await readiness();
      // The publishing runtime probes too: it settles before any check counts requests.
      const publishing = await fetchCliRuntimeReadiness(publishUrl, runtimeToken).catch(
        () => undefined,
      );
      const settledIn = (instances: readonly { instanceId: string; state: string }[]) => {
        const state = (id: string) => instances.find((i) => i.instanceId === id)?.state;
        return (
          all.every((id) => state(id) === 'ready') &&
          state(ids.gitlabUnapproved) === 'error' &&
          state(ids.gitlabBlocked) === 'blocked'
        );
      };
      const settled =
        settledIn(report.instances) &&
        settledIn(publishing?.instances ?? []) &&
        [...all, ids.gitlabUnapproved, ids.gitlabBlocked].every((id) => statuses.has(id));
      if (settled) break;
      if (Date.now() > end)
        throw new Error(
          `readiness did not settle: ${JSON.stringify(report.instances.map((i) => [i.instanceId, i.state, i.detail]))}`,
        );
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(report.syncError, null);
    const unapproved = report.instances.find((i) => i.instanceId === ids.gitlabUnapproved)!;
    const blocked = report.instances.find((i) => i.instanceId === ids.gitlabBlocked)!;
    assert.match(blocked.detail, /not in GITLAB_HOSTS/);
    // The blocked instance is never probed, so its credential is never read.
    assert(!secretReads.includes(ids.gitlabBlocked));
    assert.equal(statuses.get(ids.gitlab).state, 'ready');
    return {
      states: Object.fromEntries(report.instances.map((i) => [i.label, i.state])),
      unapproved: unapproved.detail,
      blocked: blocked.detail,
      secretReads: [...new Set(secretReads)].length,
    };
  });

  const full = await bind(all);
  await check('disabled-mcp-hides-catalog-and-dispatch', async () => {
    const headers = { authorization: `Bearer ${runtimeToken}`, 'content-type': 'application/json' };
    const catalog = await fetch(
      `${runtimeUrl}/mcp/catalog?teamId=T1&channelId=C1&serverId=absent`,
      { headers },
    );
    assert.equal(catalog.status, 404);
    const call = await fetch(`${runtimeUrl}/mcp`, { method: 'POST', headers, body: '{}' });
    assert.equal(call.status, 404);
    assert.equal(mcpWrites, 0);
    return { catalog: catalog.status, call: call.status, credentialOrStatusWrites: mcpWrites };
  });
  await check('channel-assignment-builds-the-tool-list', async () => {
    const names = Object.keys(full.tools).sort();
    for (const name of [
      'get_project',
      'list_projects',
      'list_branches',
      'list_merge_requests',
      'get_repository_file',
      'searchJiraIssues',
      'datadog_describe_tools',
      'datadog_call',
      'cloudflare_get',
      'slack_get_user',
      'optimizely_search',
      'optimizely_flag',
      'optimizely_results',
      'optimizely_changes',
      'opsgenie_routing',
      'opsgenie_alert_status',
    ])
      assert(names.includes(name), `${name} missing from ${names.join(',')}`);
    assert.deepEqual(
      full.binding.catalog.datadogTools?.map((t: any) => t.name),
      ['search_datadog_logs'],
      'the write tool must stay out of the pinned catalog',
    );
    const withoutSlack = await bind(all.filter((id) => id !== ids.slack));
    assert(!withoutSlack.binding.enabled.has('slack'));
    assert(!('slack_get_user' in withoutSlack.tools));
    await assert.rejects(withoutSlack.binding.services.slackGetUser({ user: SLACK_FIXTURE_USER }));
    const none = await bind([]);
    assert.equal(none.binding.enabled.size, 0);
    assert.equal(none.binding.catalog.gitlab, false);
    assert(!('get_project' in none.tools) && !('searchJiraIssues' in none.tools));
    return {
      assigned: names.length,
      withoutSlack: Object.keys(withoutSlack.tools).length,
      none: Object.keys(none.tools).length,
    };
  });

  /**
   * One GitLab tool call through the CLI runtime and the egress proxy: the
   * result, and the one API read it made, which carried only the GitLab
   * credential.
   */
  const gitlabRead = async (name: string, args: Record<string, unknown>) => {
    const before = upstream().length;
    const result = await call(full.tools, name, args);
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.deepEqual(leaks(result), []);
    const reads = upstream().slice(before);
    assert.equal(
      reads.length,
      1,
      JSON.stringify(reads.map((r) => `${r.method} ${r.host}${r.path}${r.query}`)),
    );
    const read = reads[0]!;
    assert.equal(read.host, GITLAB_HOST);
    assert.equal(read.status, 200, `${read.method} ${read.path}${read.query}`);
    assert.deepEqual(read.credentials, ['gitlab']);
    return { result, read: { method: read.method, path: read.path, raw: read.query } };
  };

  await check('gitlab-get-repository-file-through-egress', async () => {
    const { result, read } = await gitlabRead('get_repository_file', {
      project: GITLAB_PROJECT,
      file_path: GITLAB_FILE_PATH,
      ref: GITLAB_RELEASE_BRANCH,
    });
    // The nested path is one encoded path parameter; the ref is an encoded query value.
    assert.equal(read.method, 'GET');
    assert.equal(
      read.path,
      '/api/v4/projects/fixture%2Fproject/repository/files/docs%2Frunbooks%2Fon%20call.md',
    );
    assert.equal(read.raw, '?ref=release%2F2026.11');
    assert.deepEqual(
      [result.data.file_path, result.data.ref, result.data.encoding],
      [GITLAB_FILE_PATH, GITLAB_RELEASE_BRANCH, 'text'],
    );
    // The runtime decodes the file before it redacts: the credential the
    // file echoes inside its base64 content is redacted in the decoded text.
    assert.equal(result.data.content, `${GITLAB_FILE_TEXT}echo [redacted]\n`);
    assert.match(result.modelText, /^ok \(get_repository_file @ fixture\/project\):\n/);
    assert.match(result.modelText, /TOOLS_FACT_gitlab_file at release\/2026\.11/);
    return { request: `${read.method} ${read.path}${read.raw}`, bytes: result.data.size };
  });

  await check('gitlab-get-binary-repository-file-is-reported-without-content', async () => {
    const { result, read } = await gitlabRead('get_repository_file', {
      project: GITLAB_PROJECT,
      file_path: GITLAB_BINARY_PATH,
      ref: GITLAB_RELEASE_BRANCH,
    });
    assert.equal(
      read.path,
      '/api/v4/projects/fixture%2Fproject/repository/files/assets%2Flogo.png',
    );
    assert.deepEqual(
      [result.data.file_path, result.data.content, result.data.binary, result.data.content_note],
      [GITLAB_BINARY_PATH, null, true, 'binary file content is not returned as text'],
    );
    return { request: `${read.method} ${read.path}${read.raw}`, bytes: result.data.size };
  });

  /**
   * One trusted GitLab call (the agent's publication path, never a model
   * tool) to the CLI runtime at `url`, as `bindings/coding.ts` sends it.
   */
  const trusted = (url: string, operation: string, args: Record<string, unknown>) => {
    const validated = validateGitlabOperation(operation, args);
    return gitlabViaRuntime(
      {
        instanceId: ids.gitlab,
        teamId: TEAM_ID,
        credentialVersion: 1,
        operation: validated.kind,
        operationArgs: validated,
        timeoutMs: 30_000,
        maxOutputBytes: 200_000,
      },
      url,
      runtimeToken,
      40_000,
    );
  };
  const mrPath = '/api/v4/projects/fixture%2Fproject/merge_requests';
  const reviewPath = `/api/v4/projects/4242/merge_requests/${GITLAB_REVIEW_MR_IID}`;
  const uploadPath = '/api/v4/projects/fixture%2Fproject/uploads';
  /** Larger than the runtime's 1 MB body bound for everything but a publishing upload. */
  const largePng = Buffer.concat([GITLAB_BINARY_BYTES, Buffer.alloc(1_500_000)]);
  const writes: Array<[string, Record<string, unknown>]> = [
    [
      'create_merge_request',
      {
        project: GITLAB_PROJECT,
        source_branch: GITLAB_TASK_BRANCH,
        target_branch: 'main',
        title: 'support-agent: tools suite',
        description: 'TOOLS_FACT_gitlab_mr',
      },
    ],
    [
      'update_merge_request',
      {
        project: GITLAB_PROJECT,
        merge_request_iid: GITLAB_MR_IID,
        bot_section: `<!-- support-agent:start -->\nTOOLS_FACT_gitlab_mr updated\n[task:${GITLAB_TASK_ID}]\n<!-- support-agent:end -->`,
        expected_target_branch: 'main',
      },
    ],
    [
      'set_merge_request_state',
      {
        project: 4242,
        merge_request_iid: GITLAB_MR_IID,
        state_event: 'close',
        task: GITLAB_TASK_ID,
        expected_target_branch: 'main',
      },
    ],
    [
      'mark_merge_request_ready',
      {
        project: 4242,
        merge_request_iid: GITLAB_MR_IID,
        task: GITLAB_TASK_ID,
        expected_target_branch: 'main',
        expected_sha: '5f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6',
        reviewers: [GITLAB_REVIEWER.username],
      },
    ],
    [
      'mark_merge_request_draft',
      {
        project: 4242,
        merge_request_iid: GITLAB_MR_IID + 1,
        task: GITLAB_TASK_ID,
        expected_target_branch: 'main',
        expected_sha: '5f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6',
      },
    ],
    [
      'upload_project_file',
      {
        project: GITLAB_PROJECT,
        file_name: 'screenshot.png',
        content_base64: GITLAB_BINARY_BYTES.toString('base64'),
      },
    ],
    [
      'create_merge_request_comment',
      {
        project: 4242,
        merge_request_iid: GITLAB_REVIEW_MR_IID,
        ...GITLAB_REVIEW_REFS,
        body: 'A general note.',
      },
    ],
  ];
  const gitlabWrites = (from: number) =>
    upstream()
      .slice(from)
      .filter((r) => r.host === GITLAB_HOST && r.method !== 'GET');

  await check('gitlab-writes-are-refused-before-any-upstream-call-with-publish-off', async () => {
    const before = upstream().length;
    const refused: string[] = [];
    for (const [operation, args] of writes) {
      const response = await trusted(runtimeUrl, operation, args);
      assert.equal(response.status, 'not_run', `${operation}: ${response.status}`);
      assert.equal(response.refused, `GitLab write ${operation} refused: CODING_PUBLISH is not on`);
      refused.push(response.refused);
    }
    // A large upload does not even pass the request bound of a runtime that is
    // off: it answers 400 or drops the connection while the body still streams.
    await assert.rejects(
      trusted(runtimeUrl, 'upload_project_file', {
        project: GITLAB_PROJECT,
        file_name: 'large.png',
        content_base64: largePng.toString('base64'),
      }),
      /HTTP 400|connection to the isolated tool runtime failed/,
    );
    assert.deepEqual(gitlabWrites(before), [], 'a refused write reached GitLab');
    // Reads work through the same runtime.
    const read = await trusted(runtimeUrl, 'get_project', { project: GITLAB_PROJECT });
    assert.equal(read.status, 'completed');
    assert.equal(read.httpStatus, 200);
    return { refused, read: read.httpStatus };
  });

  await check('gitlab-writes-reach-gitlab-through-egress-with-publish-on', async () => {
    const before = upstream().length;
    const results: Record<string, unknown> = {};
    for (const [operation, args] of [
      ...writes,
      [
        'upload_project_file',
        {
          project: GITLAB_PROJECT,
          file_name: 'large.png',
          content_base64: largePng.toString('base64'),
        },
      ] as [string, Record<string, unknown>],
    ]) {
      const response = await trusted(publishUrl, operation, args);
      assert.equal(response.status, 'completed', JSON.stringify(response).slice(0, 300));
      const result = normalizeGitlabOutput({
        operation: operation as never,
        project: GITLAB_PROJECT,
        status: response.status,
        httpStatus: response.httpStatus,
        output: response.output,
        truncated: response.truncated,
        error: response.error,
      });
      assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
      assert.deepEqual(leaks(result), []);
      results[`${operation} ${String(args.file_name ?? '')}`.trim()] = result.data;
    }
    const mr = results.create_merge_request as Record<string, unknown>;
    assert.equal(mr.iid, GITLAB_MR_IID);
    // GitLab echoed the credential; the runtime redacted it.
    assert.equal(mr.description, 'TOOLS_FACT_gitlab_mr\necho [redacted]');
    for (const name of ['screenshot.png', 'large.png']) {
      const url = `/uploads/${GITLAB_UPLOAD_SECRET}/${name}`;
      assert.deepEqual(results[`upload_project_file ${name}`], {
        markdown: `![${name.replace('.png', '')}](${url})`,
        url,
        full_path: `/-/project/4242${url}`,
      });
    }
    const sent = gitlabWrites(before);
    assert.deepEqual(
      sent.map((r) => `${r.method} ${r.path} ${r.status}`),
      [
        `POST ${mrPath} 201`,
        `PUT ${mrPath}/${GITLAB_MR_IID} 200`,
        `PUT /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID} 200`,
        `PUT /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID} 200`,
        `PUT /api/v4/projects/4242/merge_requests/${GITLAB_MR_IID + 1} 200`,
        `POST ${uploadPath} 201`,
        `POST ${reviewPath}/notes 201`,
        `POST ${uploadPath} 201`,
      ],
    );
    assert.deepEqual(results.create_merge_request_comment, {
      id: 901,
      web_url: `https://${GITLAB_HOST}/${GITLAB_PROJECT}/-/merge_requests/${GITLAB_REVIEW_MR_IID}#note_901`,
    });
    assert.equal((results.mark_merge_request_draft as Record<string, unknown>).draft, true);
    assert.equal((results.set_merge_request_state as Record<string, unknown>).state, 'closed');
    assert.deepEqual(
      [
        (results.mark_merge_request_ready as Record<string, unknown>).draft,
        (results.mark_merge_request_ready as Record<string, unknown>).reviewers,
      ],
      [
        false,
        [{ id: GITLAB_REVIEWER.id, username: GITLAB_REVIEWER.username, name: 'Tools Reviewer' }],
      ],
    );
    assert(
      upstream()
        .slice(before)
        .some(
          (r) =>
            r.method === 'GET' &&
            r.path === `/api/v4/projects/4242/merge_requests/${GITLAB_MR_IID}` &&
            r.status === 200,
        ),
      'the close did not read the merge request first',
    );
    for (const r of sent) assert.deepEqual(r.credentials, ['gitlab']);
    // The update read the MR first; the upstream accepted it only with the
    // reviewer's text unchanged (the PUT's 200 above).
    assert(
      upstream()
        .slice(before)
        .some(
          (r) => r.method === 'GET' && r.path === `${mrPath}/${GITLAB_MR_IID}` && r.status === 200,
        ),
      'the update did not read the merge request first',
    );
    // Reads work there too.
    const read = await trusted(publishUrl, 'get_project', { project: GITLAB_PROJECT });
    assert.equal(read.status, 'completed');
    return { writes: sent.map((r) => `${r.method} ${r.path} ${r.status}`) };
  });

  await check(
    'gitlab-review-comment-lands-on-its-line-or-is-refused-before-the-write',
    async () => {
      const locate = (iid: number, url = publishUrl) =>
        trusted(url, 'locate_merge_request_lines', {
          project: GITLAB_PROJECT,
          merge_request_iid: iid,
          head_sha: GITLAB_REVIEW_REFS.head_sha,
          lines: [{ path: 'src/new.ts', side: 'new', line: 2, text: 'after' }],
        });
      const comment = (iid: number, change: Record<string, unknown> = {}) =>
        trusted(publishUrl, 'create_merge_request_comment', {
          project: 4242,
          merge_request_iid: iid,
          ...GITLAB_REVIEW_REFS,
          body: 'A point.',
          ...change,
        });
      const before = upstream().length;
      // The lookup is a read: a runtime with the writes off answers it too.
      const located = JSON.parse(
        (await locate(GITLAB_REVIEW_MR_IID, runtimeUrl)).output,
      ) as LocatedMergeRequest;
      const place = located.lines[0]!;
      assert('position' in place);
      assert.deepEqual(located, {
        project_id: 4242,
        web_url: `https://${GITLAB_HOST}/${GITLAB_PROJECT}/-/merge_requests/${GITLAB_REVIEW_MR_IID}`,
        ...GITLAB_REVIEW_REFS,
        lines: [{ position: { old_path: 'src/old.ts', new_path: 'src/new.ts', new_line: 2 } }],
      });
      const sent = await comment(GITLAB_REVIEW_MR_IID, { position: place.position });
      assert.deepEqual(JSON.parse(sent.output), {
        id: 902,
        web_url: `${located.web_url}#note_902`,
      });
      assert.deepEqual(leaks(sent), []);
      // A position GitLab refuses never becomes a general note.
      const misplaced = await comment(GITLAB_REVIEW_MR_IID, {
        position: { ...place.position, new_line: 9 },
      });
      assert.equal(misplaced.httpStatus, 400);
      const written = gitlabWrites(before).map((r) => `${r.method} ${r.path} ${r.status}`);
      assert.deepEqual(written, [
        `POST ${reviewPath}/discussions 201`,
        `POST ${reviewPath}/discussions 400`,
      ]);

      const refusals: Record<string, string> = {};
      const from = upstream().length;
      const held = await comment(GITLAB_REVIEW_MR_IID, { body: `Token ${credentials.gitlab}` });
      assert.equal(held.status, 'not_run');
      assert.match(held.refused ?? '', /holds a credential/);
      assert.deepEqual(leaks(held), []);
      assert.equal(upstream().length, from, 'a held credential is refused before any read');
      for (const iid of Object.keys(GITLAB_REVIEW_REFUSED).map(Number)) {
        const refused = await comment(iid);
        assert.equal(refused.status, 'not_run', `!${iid}`);
        refusals[iid] = refused.refused ?? '';
      }
      assert.match(refusals[31]!, /another project/);
      assert.match(refusals[32]!, /closed/);
      assert.match(refusals[33]!, /merged/);
      assert.match(refusals[34]!, /changed since the review/);
      assert.match(refusals[35]!, /changed since the review/);
      assert.match((await locate(34)).refused ?? '', /another head commit/);
      assert.deepEqual(gitlabWrites(from), [], 'a refused comment reached GitLab');
      return { written, refusals };
    },
  );

  await check('atlassian-read-through-egress', async () => {
    const result = await call(full.tools, 'searchJiraIssues', {
      query: 'lunar lighthouse handoff',
      maxResults: 5,
    });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /KAN-1/);
    assert.match(result.modelText, /TOOLS_FACT_jira/);
    return { ok: result.ok };
  });

  await check('datadog-read-through-egress', async () => {
    const matches = await call(full.tools, 'datadog_describe_tools', { search: 'logs' });
    assert.equal(matches.ok, true);
    const [match] = matches.data ?? JSON.parse(matches.output);
    assert.equal(match.name, 'search_datadog_logs');
    assert.equal(match.inputSchema, undefined);
    const schema = await call(full.tools, 'datadog_describe_tools', { names: [match.name] });
    assert.equal(schema.ok, true);
    assert.equal((schema.data ?? JSON.parse(schema.output))[0].inputSchema.type, 'object');
    const result = await call(full.tools, 'datadog_call', {
      tool: 'search_datadog_logs',
      arguments: { query: 'env:prod status:error' },
    });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /TOOLS_FACT_datadog/);
    assert(upstream().some((r) => r.rpc === 'tools/call search_datadog_logs'));
    return { ok: result.ok };
  });

  await check('cloudflare-read-through-egress', async () => {
    const result = await call(full.tools, 'cloudflare_get', { path: '/user/tokens/verify' });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /"active"/);
    return { ok: result.ok };
  });

  await check('optimizely-read-through-egress-with-get-only', async () => {
    const result = await call(full.tools, 'optimizely_flag', { flagKey: OPTIMIZELY_FLAG });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /TOOLS_FACT_optimizely/);
    const reads = upstream().filter((r) => r.host === 'api.optimizely.com');
    assert(reads.length >= 4, `only ${reads.length} Optimizely requests`);
    for (const r of reads) {
      assert.equal(r.method, 'GET', `${r.method} ${r.path}`);
      assert.match(r.path, /^\/(?:v2\/projects(?:\?|$)|flags\/v1\/projects\/1001\/)/);
    }
    return { ok: result.ok, requests: reads.length };
  });

  await check('opsgenie-read-through-egress-with-get-only', async () => {
    const result = await call(full.tools, 'opsgenie_routing', { target: OPSGENIE_HANDLE });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /TOOLS_FACT_opsgenie/);
    assert.match(result.modelText, /oncall@example.com/);
    const reads = upstream().filter((r) => r.host === 'api.opsgenie.com');
    assert(reads.length >= 7, `only ${reads.length} Opsgenie requests`);
    for (const r of reads) {
      assert.equal(r.method, 'GET', `${r.method} ${r.path}`);
      assert(OPSGENIE_READ_PATHS.includes(r.path), `${r.path} is not a read template`);
    }
    return { ok: result.ok, requests: reads.length };
  });

  await check('slack-read-through-egress', async () => {
    const result = await call(full.tools, 'slack_get_user', { user: SLACK_FIXTURE_USER });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
    assert.match(result.modelText, /TOOLS_FACT_slack Fixture Person/);
    assert.match(result.modelText, /\[redacted\]/, 'the echoed credential must be redacted');
    assert.deepEqual(leaks(result), []);
    return { ok: result.ok, redacted: true };
  });

  await check('slack-channel-search-returns-ids-and-no-token', async () => {
    const outcomes: string[] = [];
    const searched = (outcome: string) => void outcomes.push(outcome);
    const search = async (actionToken: string) => {
      const { binding } = await bind([ids.slack], undefined, { actionToken, searched });
      return binding.searchChannels!('tools found');
    };
    const found = await search(credentials.slackAction);
    assert.deepEqual(found, [SLACK_FOUND_CHANNEL]);
    assert.deepEqual(leaks(found), []);
    assert.deepEqual(await search('expired-action-token'), []);
    assert.deepEqual(outcomes, ['completed', 'action_token_invalid']);
    assert(!full.binding.searchChannels, 'a run without an action token has no channel search');
    const body = '{"channel_types":["public_channel"],"content_types":["channels"],"limit":10}';
    assert.deepEqual(
      upstream()
        .filter((r) => r.path === '/api/assistant.search.context')
        .map((r) => [r.method, r.rpc]),
      Array(2).fill(['POST', `tools found ${body}`]),
    );
    return { found, outcomes };
  });

  await check('slack-message-reads-return-the-names-of-people', async () => {
    const link = 'https://example.slack.com/archives/C0123456789/p1792930000100001';
    const names = { U0FIRST: 'Alex Example' };
    const message = {
      ts: '1792930000.100001',
      date: '2026-10-25T12:06:40.100Z',
      userId: 'U0FIRST',
      botName: null,
      text: 'Looking into it',
    };
    const bounds = { omitted: 0, truncated: false, names };
    const replies: Record<string, object> = {
      '/native-messages/linked': {
        channelId: 'C0123456789',
        threadTs: message.ts,
        messages: [{ ...message, linked: true }],
        ...bounds,
      },
      '/native-messages/channel': {
        threads: [{ root: { ...message, link }, replyCount: 0, replies: [] }],
        omitted: 0,
        next: null,
        names,
      },
    };
    const adapter = http.createServer((req, res) => res.end(JSON.stringify(replies[req.url!])));
    await new Promise<void>((resolve) => adapter.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = adapter.address() as net.AddressInfo;
      const messages = createNativeMessageClient({
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'synthetic-messages',
      });
      const { tools } = await bind([ids.slack], messages);
      for (const [name, args] of [
        ['slack_read_message', { permalink: link }],
        ['slack_channel_threads', {}],
      ] as const) {
        assert.match(tools[name].description, /`names`/);
        const result = await call(tools, name, args);
        assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
        assert.match(result.modelText, /Alex Example/);
        assert.deepEqual(result.data.names, names);
      }
      return { reads: 2 };
    } finally {
      adapter.closeAllConnections();
      await new Promise((resolve) => adapter.close(resolve));
    }
  });

  await check('each-credential-reaches-only-its-own-service', async () => {
    const records = upstream();
    assert.deepEqual(misroutedCredentials(records), []);
    const expected: Array<[string, RegExp, string[]]> = [
      [GITLAB_HOST, /^\/api\/v4\//, ['gitlab']],
      ['api.atlassian.com', /^\/ex\/jira\//, ['jira']],
      ['api.atlassian.com', /^\/ex\/confluence\//, ['confluence']],
      [`mcp.${DATADOG_SITE}`, /^\/v1\/mcp$/, ['datadog']],
      ['api.cloudflare.com', /^\/client\/v4\//, ['cloudflare']],
      ['slack.com', /^\/api\//, ['slack']],
      ['api.optimizely.com', /^\/(?:flags\/v1\/|v2\/projects)/, ['optimizely']],
      ['api.opsgenie.com', /^\/v2\//, ['opsgenie']],
    ];
    const counts: Record<string, number> = {};
    for (const [host, pathPattern, owners] of expected) {
      const matching = records.filter((r) => r.host === host && pathPattern.test(r.path));
      assert(matching.length > 0, `no request reached ${host} ${pathPattern}`);
      for (const r of matching)
        assert.deepEqual(r.credentials, owners, `${r.method} ${r.host}${r.path}`);
      counts[`${host}${pathPattern.source.slice(1, 12)}`] = matching.length;
    }
    assert.equal(records.filter((r) => r.status === 404).length, 0, 'every request had a fixture');
    return { requests: records.length, counts };
  });

  await check('egress-proxy-refuses-hosts-it-does-not-approve', async () => {
    const connect = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = net.connect(3128, 'egress-tools', () =>
          socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`),
        );
        socket.once('data', (chunk) => {
          resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(chunk.toString('latin1'))?.[1] ?? 0));
          socket.destroy();
        });
        socket.once('error', reject);
        socket.setTimeout(5000, () => reject(new Error(`CONNECT ${host} timed out`)));
      });
    const approved = await connect('api.cloudflare.com');
    const unapproved = await connect(GITLAB_UNAPPROVED_HOST);
    const unknown = await connect('example.org');
    assert.equal(approved, 200);
    assert.equal(unapproved, 403);
    assert.equal(unknown, 403);
    // The runtime admits the host, the proxy does not: the probe never reached it.
    const state = await stateOf(ids.gitlabUnapproved);
    assert.equal(state?.state, 'error');
    assert.equal(upstream().filter((r) => r.host === GITLAB_UNAPPROVED_HOST).length, 0);
    const refused = await gitlabViaRuntime(
      {
        instanceId: ids.gitlabUnapproved,
        teamId: TEAM_ID,
        operation: 'get_project',
        operationArgs: validateGitlabOperation('get_project', { project: 'fixture/project' }),
        timeoutMs: 10_000,
        maxOutputBytes: 10_000,
      },
      runtimeUrl,
      runtimeToken,
      20_000,
    );
    assert.equal(refused.status, 'not_run');
    assert.match(refused.refused ?? '', /not ready/);
    return { approved, unapproved, unknown, readiness: state?.detail };
  });

  await check('foreign-workspace-and-unknown-instances-are-refused', async () => {
    const before = upstream().length;
    const request = (instanceId: string, teamId: string) =>
      gitlabViaRuntime(
        {
          instanceId,
          teamId,
          operation: 'get_project',
          operationArgs: validateGitlabOperation('get_project', { project: 'fixture/project' }),
          timeoutMs: 10_000,
          maxOutputBytes: 10_000,
        },
        runtimeUrl,
        runtimeToken,
        20_000,
      );
    const foreign = await request(ids.gitlab, OTHER_TEAM_ID);
    assert.match(foreign.refused ?? '', /belongs to another workspace/);
    const unknown = await request('ti_70010000000000ff', TEAM_ID);
    assert.match(unknown.refused ?? '', /unknown gitlab tool instance/);
    const blocked = await request(ids.gitlabBlocked, TEAM_ID);
    assert.match(blocked.refused ?? '', /is blocked: host not admitted/);
    assert.equal(upstream().length, before);
    return { foreign: foreign.refused, unknown: unknown.refused, blocked: blocked.refused };
  });

  await check('runtime-refuses-write-attempts-of-read-only-tools', async () => {
    const before = upstream().length;
    // The current, valid bindings: the refusal is the read-only rule, not a mismatch.
    const d = ((await stateOf(ids.datadog)) as any).datadog;
    const a = ((await stateOf(ids.atlassian)) as any).atlassian;
    const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    const datadogBinding = pick(d, [
      'site',
      'endpoint',
      'adapter',
      'contractVersion',
      'toolCatalogHash',
      'credentialFingerprint',
    ]);
    const atlassianBinding = pick(a, [
      'site',
      'cloudId',
      'adapter',
      'contractVersion',
      'operations',
      'credentialFingerprints',
    ]);
    const dd = await readViaRuntime(
      'datadog',
      {
        instanceId: ids.datadog,
        teamId: TEAM_ID,
        tool: 'create_datadog_notebook',
        arguments: { name: 'write attempt' },
        binding: datadogBinding,
        timeoutMs: 10_000,
        maxOutputBytes: 10_000,
      } as never,
      runtimeUrl,
      runtimeToken,
    );
    assert.equal(dd.status, 'not_run');
    assert.match(dd.refused ?? '', /not in the pinned read catalog/);
    const at = await readViaRuntime(
      'atlassian',
      {
        instanceId: ids.atlassian,
        teamId: TEAM_ID,
        operation: 'createJiraIssue',
        operationArgs: { summary: 'write attempt' },
        binding: atlassianBinding,
        timeoutMs: 10_000,
        maxOutputBytes: 10_000,
      } as never,
      runtimeUrl,
      runtimeToken,
    );
    assert.equal(at.status, 'not_run');
    assert.match(at.refused ?? '', /invalid Atlassian operation/);
    const cf = (await (
      await fetch(`${runtimeUrl}/cloudflare`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runtimeToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          instanceId: ids.cloudflare,
          teamId: TEAM_ID,
          operation: 'post',
          request: { path: '/zones' },
          binding: {},
        }),
      })
    ).json()) as { refused?: string };
    assert.match(cf.refused ?? '', /unknown Cloudflare operation/);
    const after = upstream().slice(before);
    assert.deepEqual(after, [], 'a refused write reached a service');
    return { datadog: dd.refused, atlassian: at.refused, cloudflare: cf.refused };
  });

  await check('revoked-instance-is-refused-at-the-next-call', async () => {
    const before = upstream().filter((r) => r.host === 'api.cloudflare.com').length;
    // The operator disables the instance in the settings service.
    instances.find((r) => r.id === ids.cloudflare)!.status = 'disabled';
    configVersion += 1;
    const end = Date.now() + 15_000;
    while ((await stateOf(ids.cloudflare)) !== undefined) {
      if (Date.now() > end) throw new Error('the runtime kept the revoked instance');
      await new Promise((r) => setTimeout(r, 250));
    }
    // A binding made before the revocation (a run in progress) is refused.
    const stale = await call(full.tools, 'cloudflare_get', { path: '/user/tokens/verify' });
    assert.equal(stale.ok, false);
    assert.match(stale.output, /unknown cloudflare tool instance/);
    // The next run no longer offers the tool.
    const next = await bind(all);
    assert(!next.binding.enabled.has('cloudflare'));
    assert(!('cloudflare_get' in next.tools));
    assert.equal(upstream().filter((r) => r.host === 'api.cloudflare.com').length, before);
    return { stale: stale.output, nextRunOffersCloudflare: false };
  });

  fs.writeFileSync(
    path.join(root, 'tools-report.json'),
    JSON.stringify({ suite: 'tools', tests }, null, 2),
  );
  settings.close();
  const failed = tests.filter((t) => t.status !== 'pass');
  for (const t of tests) console.log(`${t.status} ${t.name} ${t.ms} ms`);
  process.exit(failed.length === 0 ? 0 : 1);
}
