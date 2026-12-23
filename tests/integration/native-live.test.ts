import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  assertAnswer,
  classifyStatusBlocks,
  assertWebSearch,
  assertWebFetch,
  assertWebLatch,
  assertWebLatched,
  assertCodeMode,
  assertSandbox,
  assertPublication,
  assertPublicationProject,
  publicationEvidence,
  sandboxReset,
  inCodingMode,
  inModelMode,
  holdEnvironment,
  acquireEnvironmentLock,
  environmentLockPath,
  validateScenario,
  resolveScenarioFixtures,
  slackClient,
  threadMessages,
  runScenario as liveRunScenario,
  loadLive,
  keepsPermissionBits,
  main,
  nativeRead,
  liveFileTransport,
  settledRequestCount,
  runSuite,
  runOne,
  assertLongAnswer,
  neededTools,
  toolTarget,
  adminClient,
  LiveError,
  IDLE_WAIT_MS,
  // @ts-expect-error operational module is JavaScript
} from '../live/run.mjs';
import {
  longAnswerMessage,
  splitLongAnswer,
} from '../../apps/agent/src/domain/delivery/long-answer.js';
import { longText, respond } from '../../apps/model-stub/src/directives.js';
import { TOOL_KINDS } from '../../apps/agent/src/contracts/tool-kinds.js';
import { routeDocker } from './fake-docker.js';
import { parse as parseYaml } from 'yaml';
import { SENTINEL_IMAGE } from '../../apps/sandbox/src/protocol.js';
import { RUN_STATUS_TYPE } from '../../apps/slack/src/slackclient.js';
// Synthetic driver peers have a verified empty stored assignment unless a case supplies one.
function runScenario(options: Parameters<typeof liveRunScenario>[0]) {
  return liveRunScenario({
    ...options,
    admin: { mcpAssignmentCount: async () => 0, ...options.admin },
  });
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const exactly = (code: string) => new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
/** The live-test project of `.env.e2e`, as a publication fixture must name it. */
const LIVE_PROJECT_ENV = {
  E2E_GITLAB_HOST: 'gitlab.example.com',
  E2E_GITLAB_PROJECT: 'group/project',
  E2E_GITLAB_PROJECT_ID: '42',
  E2E_GITLAB_TARGET_BRANCH: 'main',
};
const publicationFixture = (): Record<string, unknown> => ({
  host: 'gitlab.example.com',
  project: 'group/project',
  projectId: 42,
  targetBranch: 'main',
  files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'coding-publish v1\n' }],
  media: 1,
});
it('requires provider-annotated citations in the delivered reply and attached answer', () => {
  const citation = '[RFC 2606](https://www.rfc-editor.org/rfc/rfc2606)';
  const expected = { contains: ['Reserved'] };
  const promptAnswer = `Reserved names are documented in ${citation}.`;
  const message = (text: string, richLink = false) => ({
    ts: '1.2',
    user: 'UAPP',
    metadata: {
      event_type: 'support_agent_delivery',
      event_payload: { operation_id: 'op', answer: true },
    },
    blocks: richLink
      ? [
          {
            type: 'rich_text',
            elements: [
              {
                type: 'rich_text_section',
                elements: [
                  { type: 'text', text: 'Reserved names are documented in ' },
                  { type: 'link', text: 'RFC 2606', url: 'https://www.rfc-editor.org/rfc/rfc2606' },
                  { type: 'text', text: '.' },
                ],
              },
            ],
          },
        ]
      : [{ type: 'markdown', text }],
  });
  const inspection = (text: string) => ({
    delivery: {
      outcome: 'delivered',
      slack_ts: '1.2',
      operation_id: 'op',
      sha256: hash(text),
      bytes: Buffer.byteLength(text),
    },
  });
  const ids = [hash(citation)];
  expect(() =>
    assertAnswer([message(promptAnswer, true)], inspection(promptAnswer), 'UAPP', expected, ids),
  ).not.toThrow();
  expect(() =>
    assertAnswer([message(promptAnswer)], inspection(promptAnswer), 'UAPP', expected, []),
  ).toThrow('provider_citation_evidence_missing');
  const fabricated = 'Reserved names are [documented](https://example.com).';
  expect(() =>
    assertAnswer([message(fabricated)], inspection(fabricated), 'UAPP', expected, ids),
  ).toThrow('provider_citation_not_visible');
  const head = 'Reserved names are documented in the RFC. '.repeat(3).trim();
  const preview = { preview: `Full answer attached as answer.md. ${head}` };
  expect(() => assertLongAnswer(preview, `${head}\n\n${citation}`, expected, ids)).not.toThrow();
  const balanced = '[Source](https://example.org/A_(B_(C)))';
  expect(() =>
    assertLongAnswer(preview, `${head}\n\n${balanced}`, expected, [hash(balanced)]),
  ).not.toThrow();
  expect(() => assertLongAnswer(preview, `${head}\n\n\`${citation}\``, expected, ids)).toThrow(
    'provider_citation_not_visible',
  );
});

it('qualifies the stub table only when Slack returns the cells matching the retained answer', () => {
  const text = '| Service | State |\n| --- | --- |\n| API | Ready |';
  const delivery = {
    outcome: 'delivered',
    slack_ts: '1.2',
    operation_id: 'op',
    sha256: hash(text),
    bytes: Buffer.byteLength(text),
  };
  const expected = { table: true, contains: ['Ready'] };
  const check = (blocks: unknown[], source = text) =>
    assertAnswer(
      [
        {
          ts: '1.2',
          user: 'UAPP',
          blocks,
          metadata: {
            event_type: 'support_agent_delivery',
            event_payload: { operation_id: 'op', answer: true },
          },
        },
      ],
      { delivery: { ...delivery, sha256: hash(source), bytes: Buffer.byteLength(source) } },
      'UAPP',
      expected,
    );
  const rows = [
    ['Service', 'State'],
    ['API', 'Ready'],
  ].map((row) => row.map((text) => ({ type: 'raw_text', text })));
  expect(check([{ type: 'table', rows }]).sha256).toBe(delivery.sha256);
  const richCell = {
    type: 'rich_text',
    elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'API' }] }],
  };
  expect(check([{ type: 'table', rows: [rows[0], [richCell, rows[1]![1]]] }]).sha256).toBe(
    delivery.sha256,
  );
  const formatted = text.replace('API', '**[API](https://x.y)**<br>Jobs');
  const formattedCell = {
    type: 'rich_text',
    elements: [
      {
        type: 'rich_text_section',
        elements: [
          { type: 'link', url: 'https://x.y', text: 'API', style: { bold: true } },
          { type: 'text', text: '\nJobs' },
        ],
      },
    ],
  };
  expect(
    check([{ type: 'table', rows: [rows[0], [formattedCell, rows[1]![1]]] }], formatted).sha256,
  ).toBe(hash(formatted));
  const blank = text.replace('API', '');
  const emptyCell = { type: 'rich_text', elements: [] };
  expect(check([{ type: 'table', rows: [rows[0], [emptyCell, rows[1]![1]]] }], blank).sha256).toBe(
    hash(blank),
  );
  // A model may write the short separator and put text around the table.
  const paragraph = (text: string) => ({
    type: 'rich_text',
    elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
  });
  const compact = text.replace('| --- | --- |', '|---|---|');
  for (const table of [text, compact]) {
    expect(check([{ type: 'table', rows }], table).sha256).toBe(hash(table));
    const answer = `One service.\n\n${table}\n\nNo failures.`;
    const blocks = [paragraph('One service.'), { type: 'table', rows }, paragraph('No failures.')];
    expect(check(blocks, answer).sha256).toBe(hash(answer));
    expect(() => check(blocks, answer.replace('No failures', 'Two failures'))).toThrow(
      'delivery_bytes_mismatch',
    );
  }
  expect(() => check([{ type: 'markdown', text }])).toThrow('expected_table_missing');
  rows[1]![1]!.text = 'Changed';
  expect(() => check([{ type: 'table', rows }])).toThrow('delivery_bytes_mismatch');
});

it('verifies canonical inline code against the retained complete answer hash', () => {
  const content = 'The `<title>` element.';
  const message = {
    ts: '1.2',
    user: 'UAPP',
    metadata: {
      event_type: 'support_agent_delivery',
      event_payload: { operation_id: 'op', answer: true },
    },
    blocks: [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'The ' },
              { type: 'text', text: '<title>', style: { code: true } },
              { type: 'text', text: ' element.' },
            ],
          },
        ],
      },
    ],
  };
  const inspection = {
    delivery: {
      outcome: 'delivered',
      slack_ts: '1.2',
      operation_id: 'op',
      sha256: hash(content),
      bytes: Buffer.byteLength(content),
    },
  };
  expect(assertAnswer([message], inspection, 'UAPP', { contains: ['<title>'] }).sha256).toBe(
    hash(content),
  );
  message.blocks[0]!.elements[0]!.elements[1]!.text = '<body>';
  expect(() => assertAnswer([message], inspection, 'UAPP', { contains: [] })).toThrow(
    'delivery_bytes_mismatch',
  );
});
it('requires direct-fetch evidence for the exact URL and refuses search substitution or discovery writes', () => {
  const step = { webFetch: { url: 'https://example.com/' } };
  const receipt = {
    id: hash('call'),
    url: hash('https://example.com/'),
    sha256: hash('page'),
    bytes: 4,
  };
  expect(assertWebFetch({ webFetch: [receipt] }, step)).toEqual([receipt]);
  for (const receipts of [
    undefined,
    [],
    [{ ...receipt, url: hash('https://other.example/') }],
    [{ ...receipt, bytes: 0 }],
  ])
    expect(() => assertWebFetch({ webFetch: receipts }, step)).toThrow(
      'confirmed_direct_fetch_evidence_missing',
    );
  expect(() => assertWebFetch({ webFetch: [receipt], webSearch: [{}] }, step)).toThrow(
    'direct_fetch_fixture_used_search',
  );
  expect(
    validateScenario(JSON.parse(fs.readFileSync('tests/live/scenarios/web-fetch.json', 'utf8')))
      .steps,
  ).toHaveLength(4);
});
it('checks the web latch of a private read and the lookups after it (KAU-318)', () => {
  const posted = 'https://www.iana.org/help/example-domains';
  const fetched = (url: string) => ({
    id: hash('call-' + url),
    url: hash(new URL(url).href),
    sha256: hash('page'),
    bytes: 4,
  });
  expect(assertWebLatch({ webLatch: true })).toBe(true);
  for (const inspection of [{}, { webLatch: false }])
    expect(() => assertWebLatch(inspection)).toThrow(exactly('web_latch_evidence_missing'));
  const earlier = [{ webFetch: { url: posted } }, { discovery: true, webLatch: true }];
  // No lookup at all: the model asked for none, or the policy refused it.
  expect(assertWebLatched({ webSearch: [], webFetch: [] }, [...earlier, {}])).toEqual({
    searches: 0,
    fetches: 0,
  });
  expect(assertWebLatched({}, [{ discovery: true, webLatch: true }, {}])).toEqual({
    searches: 0,
    fetches: 0,
  });
  // A URL an earlier or the same step posted may be fetched.
  expect(assertWebLatched({ webFetch: [fetched(posted)] }, [...earlier, {}])).toEqual({
    searches: 0,
    fetches: 1,
  });
  expect(
    assertWebLatched({ webFetch: [fetched(posted)] }, [
      { discovery: true, webLatch: true },
      { webFetch: { url: posted }, webLatched: true },
    ]),
  ).toEqual({ searches: 0, fetches: 1 });
  expect(() =>
    assertWebLatched({ webSearch: [{ id: hash('s'), results: 1 }] }, [...earlier, {}]),
  ).toThrow(exactly('latched_run_searched'));
  expect(() =>
    assertWebLatched({ webFetch: [fetched('https://www.iana.org/domains/reserved')] }, [
      ...earlier,
      {},
    ]),
  ).toThrow(exactly('latched_run_fetched_unposted_url'));
  // A changed path or query is another URL.
  expect(() =>
    assertWebLatched({ webFetch: [fetched(posted + '?q=1')] }, [...earlier, {}]),
  ).toThrow(exactly('latched_run_fetched_unposted_url'));
});
it('validates the latch fields of the web scenarios', () => {
  const read = (file: string) =>
    JSON.parse(fs.readFileSync(`tests/live/scenarios/${file}`, 'utf8'));
  for (const file of ['web-search.json', 'web-fetch.json']) {
    const scenario = read(file);
    expect(validateScenario(scenario)).toEqual(scenario);
    const latch = scenario.steps.findIndex((s: { webLatch?: boolean }) => s.webLatch);
    const latched = scenario.steps.findIndex((s: { webLatched?: boolean }) => s.webLatched);
    expect(latch).toBeGreaterThan(0);
    expect(latched).toBeGreaterThan(latch);
    const broken = (change: (s: typeof scenario) => void) => {
      const copy = read(file);
      change(copy);
      return () => validateScenario(copy);
    };
    // A latched step needs an earlier latch.
    expect(broken((s) => delete s.steps[latch].webLatch)).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    expect(
      broken((s) => {
        s.steps[latch].webLatched = true;
        delete s.steps[latch].webLatch;
        s.steps.splice(latched, 1);
      }),
    ).toThrow(exactly('invalid_web_latch_fixture'));
    // The latch is a private read: a discovery step of a tools scenario.
    expect(broken((s) => delete s.steps[latch].discovery)).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    expect(broken((s) => (s.steps[latch].webLatch = 'yes'))).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    // After the latch, a step can't expect a search.
    expect(broken((s) => (s.steps[latched].webSearch = { minSearches: 1 }))).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    expect(broken((s) => (s.steps[latched].webLatched = false))).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    // A question step returns before the latch checks, so it can't declare them.
    expect(broken((s) => (s.steps[latch].question = true))).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    expect(broken((s) => (s.steps[latched].question = true))).toThrow(
      exactly('invalid_web_latch_fixture'),
    );
    // Nor can any other step that returns before them: a thread command, a
    // held step and the step that cancels it.
    expect(
      broken((s) => {
        s.budget.turns += 1;
        s.steps.splice(latched, 0, {
          prompt: '!restart',
          command: true,
          contains: ['restarted'],
          webLatched: true,
        });
      }),
    ).toThrow(exactly('invalid_web_latch_fixture'));
    for (const at of [latch, latched])
      expect(
        broken((s) => {
          s.budget.turns += 1;
          s.steps[at].wait = false;
          delete s.steps[at].contains;
          s.steps.splice(at + 1, 0, { prompt: 'cancel', cancel: true, contains: ['Cancelled'] });
        }),
      ).toThrow(exactly('invalid_web_latch_fixture'));
    expect(
      broken((s) => {
        s.budget.turns += 2;
        s.steps.splice(
          latched,
          0,
          { prompt: 'Discovery only: list the project files.', wait: false, discovery: true },
          { prompt: 'cancel', cancel: true, contains: ['Cancelled'], webLatched: true },
        );
      }),
    ).toThrow(exactly('invalid_web_latch_fixture'));
    // A held step and its cancel are valid without them.
    expect(
      broken((s) => {
        s.budget.turns += 2;
        s.steps.splice(
          latched,
          0,
          { prompt: 'Discovery only: list the project files.', wait: false, discovery: true },
          { prompt: 'cancel', cancel: true, contains: ['Cancelled'], discovery: true },
        );
      }),
    ).not.toThrow();
    // Not in the isolation thread.
    expect(
      broken((s) => {
        s.budget.turns += 1;
        s.isolation = {
          prompt: 'Without tools, which page did I post in this thread?',
          contains: ['none'],
          webLatched: true,
        };
      }),
    ).toThrow(exactly('invalid_web_latch_fixture'));
  }
});
it('requires matched provider search evidence', () => {
  const step = { webSearch: { minSearches: 1 } };
  const receipt = { id: hash('hosted-search-1'), results: 3 };
  expect(assertWebSearch({ webSearch: [receipt] }, step)).toEqual([receipt]);
  for (const webSearch of [undefined, [], [{ ...receipt, results: -1 }], [receipt, receipt]])
    expect(() => assertWebSearch({ webSearch }, step)).toThrow(
      'confirmed_provider_search_evidence_missing',
    );
});
it('validates the shipped discovery search scenario', () => {
  const search = JSON.parse(fs.readFileSync('tests/live/scenarios/web-search.json', 'utf8'));
  expect(validateScenario(search)).toEqual(search);
  search.steps[0].webSearch.minSearches = 0;
  expect(() => validateScenario(search)).toThrow('invalid_search_fixture');
  delete search.steps[0].webSearch;
  expect(() => validateScenario(search)).toThrow('tool_step_evidence_required');
});
it('uploads only fixture bytes without logging credentials', async () => {
  const bytes = Buffer.from('fixture\n');
  const calls: string[] = [];
  const files = liveFileTransport('synthetic-private', async (url: URL, init: RequestInit) => {
    expect(url.hostname).toBe('files.slack.com');
    expect(init.redirect).toBe('error');
    if (init.method === 'POST') expect(init.body).toEqual(bytes);
    else expect(init.headers).toEqual({ authorization: 'Bearer synthetic-private' });
    return new Response(init.method === 'POST' ? 'OK' : bytes);
  });
  const receipts: unknown[] = [];
  const slack = async (method: string) => {
    calls.push(method);
    if (method === 'files.getUploadURLExternal')
      return { file_id: 'FTEST', upload_url: 'https://files.slack.com/upload' };
    if (method === 'files.completeUploadExternal') return { ok: true };
    return {
      file: {
        id: 'FTEST',
        user: 'UAPP',
        size: bytes.length,
        url_private_download: 'https://files.slack.com/file',
        shares: { private: { CTEST: [{ ts: '1.1', thread_ts: '1.1' }] } },
      },
    };
  };
  expect(
    await files.upload(
      slack,
      [{ name: 'fixture.txt', data: bytes.toString('base64') }],
      'CTEST',
      undefined,
      'prompt',
      (r: unknown) => receipts.push(r),
    ),
  ).toEqual({ channel: 'CTEST', ts: '1.1' });
  expect(JSON.stringify(receipts)).not.toContain('synthetic-private');
  expect(calls.filter((c) => c === 'files.completeUploadExternal')).toHaveLength(1);
});
const scenario = {
  name: 'retained native flow',
  covers: ['synthetic driver flow'],
  budget: { turns: 3, modelRequests: 6 },
  steps: [
    { prompt: 'remember alpha', contains: ['alpha'] },
    { prompt: 'recall', contains: ['alpha'] },
  ],
  isolation: { prompt: 'isolated', contains: ['empty'], excludes: ['alpha'] },
};
const identity = {
  installation: {
    teamId: 'TTEST',
    botUserId: 'UAPP',
    trustedBotSenders: [{ botId: 'BSENDER', channelIds: ['CTEST'] }],
  },
  assignedTools: 0,
};
function mockModelRead(
  deployment: { modelMode?: string },
  op: string,
  body: { runIds?: string[] },
  requestsPerRun: number,
) {
  const stub = deployment.modelMode === 'stub';
  const model = {
    key: 'fixture',
    route: 'anthropic',
    model: 'synthetic',
    webSearch: !stub,
    connection: stub ? 'synthetic-messages' : 'anthropic',
  };
  if (op === 'model') return model;
  if (op === 'identity') return identity;
  // The agent's effective coding mode, read in its container.
  if (op === 'coding') return { mode: (deployment as { codingMode?: string }).codingMode ?? 'off' };
  const runIds = body?.runIds ?? [];
  return {
    requests: runIds.length * requestsPerRun,
    inference: runIds.map((runId) => ({ runId, models: [{ ...model, requests: requestsPerRun }] })),
  };
}

function fixture() {
  const root = path.resolve('artifacts/native-live-tests', randomUUID());
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(root + '/admin-store');
  fs.writeFileSync(root + '/runtime', 'synthetic');
  fs.writeFileSync(root + '/gateway', 'synthetic');
  const env: Record<string, string> = {
    COMPOSE_PROJECT_NAME: 'native-test',
    SUPPORT_AGENT_INSTANCE: 'test',
    NATIVE_IMAGE_TAG: 'test',
    NATIVE_FRONTEND_SUBNET: '172.30.10.0/24',
    NATIVE_TOOLS_SUBNET: '172.30.11.0/24',
    NATIVE_MCP_SUBNET: '172.30.13.0/24',
    NATIVE_MCP_ADMIN_SUBNET: '172.30.14.0/24',
    NATIVE_DB_SUBNET: '172.30.12.0/24',
    SUPPORT_AGENT_SERVICE_TOKEN: 'synthetic-service',
    ADMIN_INTERNAL_TOKEN: 'synthetic-admin',
    ADMIN_ADAPTER_TOKEN: 'a'.repeat(32),
    CLI_RUNTIME_TOKEN: 'synthetic-cli',
    SLACK_APP_TOKEN: 'synthetic-app',
    MODEL_CATALOG: JSON.stringify([
      { key: 'fixture', route: 'anthropic', model: 'synthetic', webSearch: true },
    ]),
    MODEL_DEFAULT_KEY: 'fixture',
    GITLAB_HOSTS: 'gitlab.test.invalid',
    ADMIN_PUBLIC_URL: 'https://admin.test.invalid',
    ADMIN_HOST_PORT: '9883',
    ADMIN_STORE_DIR: root + '/admin-store',
    ADMIN_STORE_KEY: 'a'.repeat(64),
    ADMIN_SESSION_KEY: 'b'.repeat(64),
    SLACK_CLIENT_ID: 'synthetic-client',
    SLACK_CLIENT_SECRET: 'synthetic-secret',
    NATIVE_RUNTIME_PASSWORD_FILE: root + '/runtime',
    NATIVE_ANTHROPIC_API_KEY_FILE: root + '/gateway',
  };
  const write = (file: string, v: Record<string, string>) =>
    fs.writeFileSync(
      root + '/' + file,
      Object.entries(v)
        .map(([k, x]) => `${k}=${x}`)
        .join('\n'),
      { mode: 0o600 },
    );
  write('.env.testing', env);
  write('.env.e2e', {
    E2E_ADMIN_TOKEN: 'synthetic-e2e-admin',
    E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
    E2E_SLACK_TEAM_ID: 'TTEST',
    E2E_SLACK_CHANNEL_ID: 'CTEST',
  });
  fs.writeFileSync(root + '/scenario.json', JSON.stringify(scenario));
  // What `test:stack:up` records; `setMode('stub')` also writes the stub keys file.
  const setMode = (mode: 'stub' | 'gateway') => {
    fs.writeFileSync(root + '/model-mode', mode + '\n');
  };
  setMode('gateway');
  return { root, env, write, setMode };
}
describe('native live driver', () => {
  it('does not pass a resumed pending follow-up using the earlier delivered run', async () => {
    const answer = { operationId: 'opA', ts: '1.2', sha256: hash('alpha'), bytes: 5 };
    const report = {
      attempts: [
        {
          promptHash: hash(scenario.steps[0]!.prompt),
          rootTs: '1.1',
          messageTs: '1.1',
          state: 'passed',
          runId: 'runA',
          answer,
        },
        {
          promptHash: hash(scenario.steps[1]!.prompt),
          rootTs: '1.1',
          messageTs: '2.1',
          state: 'waiting',
        },
      ],
    };
    const delivery = { ...answer, operation_id: 'opA', slack_ts: '1.2', outcome: 'delivered' };
    let posts = 0,
      waits = 0;
    const slack = async (method: string) => {
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'chat.postMessage') {
        posts++;
        throw Error('unexpected resend');
      }
      return {
        messages: [
          {
            user: 'UAPP',
            ts: '1.2',
            text: 'alpha',
            metadata: {
              event_type: 'support_agent_delivery',
              event_payload: { operation_id: 'opA', answer: true },
            },
          },
          { user: 'USENDER', ts: '2.1' },
        ],
        response_metadata: { next_cursor: '' },
      };
    };
    await expect(
      runScenario({
        scenario: { ...scenario, isolation: undefined },
        slack,
        identity,
        report,
        save: () => {},
        inspect: async () => ({ runId: 'runA', messageTs: '1.1', active: false, delivery }),
        delay: async () => {
          waits++;
          throw Error('pending followup');
        },
      }),
    ).rejects.toThrow('pending followup');
    expect(posts).toBe(0);
    expect(waits).toBe(1);
    expect(report.attempts[1]!.state).toBe('waiting');
  });
  it('reconstructs a plain bullet list and abbreviated URL only when the complete retained hash matches', () => {
    const text =
      'Files:\n- **File (`one.js`):**\n- two.js\n\nMR https://gitlab.com/fixture/test/-/merge_requests/3.';
    const section = (text: string) => ({
      type: 'rich_text_section',
      elements: [{ type: 'text', text }],
    });
    const message = {
      ts: '1.2',
      user: 'UAPP',
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: 'op', answer: true },
      },
      blocks: [
        {
          type: 'rich_text',
          elements: [
            section('Files:'),
            {
              type: 'rich_text_list',
              style: 'bullet',
              indent: 0,
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [
                    { type: 'text', text: 'File (', style: { bold: true } },
                    { type: 'text', text: 'one.js', style: { bold: true, code: true } },
                    { type: 'text', text: '):', style: { bold: true } },
                  ],
                },
                section('two.js'),
              ],
            },
            {
              type: 'rich_text_section',
              elements: [
                { type: 'text', text: '\nMR ' },
                {
                  type: 'link',
                  url: 'https://gitlab.com/fixture/test/-/merge_requests/3',
                  text: 'gitlab.com/…/3',
                  truncated: true,
                },
                { type: 'text', text: '.' },
              ],
            },
          ],
        },
      ],
    };
    const inspection = {
      delivery: {
        operation_id: 'op',
        outcome: 'delivered',
        slack_ts: '1.2',
        bytes: Buffer.byteLength(text),
        sha256: hash(text),
      },
    };
    expect(assertAnswer([message], inspection, 'UAPP', { contains: ['one.js'] }).sha256).toBe(
      hash(text),
    );
    expect(() =>
      assertAnswer(
        [message],
        { ...inspection, delivery: { ...inspection.delivery, sha256: hash('changed') } },
        'UAPP',
        { contains: [] },
      ),
    ).toThrow('bytes_mismatch');
  });
  it('checks exact visible plain-text blocks despite Slack normalizing the fallback', () => {
    const text = 'alpha\n\nbeta';
    const delivery = {
      outcome: 'delivered',
      operation_id: 'op',
      slack_ts: '1.2',
      sha256: hash(text),
      bytes: Buffer.byteLength(text),
    };
    const message = {
      ts: '1.2',
      user: 'UAPP',
      text: 'alpha  beta',
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: 'op', answer: true },
      },
      blocks: [
        {
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_section',
              elements: [
                { type: 'text', text: 'alpha' },
                { type: 'text', text: '\n\n' },
                { type: 'text', text: 'beta' },
              ],
            },
          ],
        },
      ],
    };
    expect(
      assertAnswer([message], { delivery }, 'UAPP', { contains: ['alpha', 'beta'] }),
    ).toMatchObject({ sha256: hash(text) });
    message.blocks[0]!.elements[0]!.elements[2]!.text = 'changed';
    expect(() => assertAnswer([message], { delivery }, 'UAPP', { contains: [] })).toThrow(
      'delivery_bytes_mismatch',
    );
  });
  it('reconstructs Slack mention and date tokens from their rich text nodes', () => {
    const text =
      '<@UREQ> due <!date^1796690820^{date_short_pretty} at {time}|2026-12-08 00:47 UTC>';
    const delivery = {
      outcome: 'delivered',
      operation_id: 'op',
      slack_ts: '1.2',
      sha256: hash(text),
      bytes: Buffer.byteLength(text),
    };
    const date = {
      type: 'date',
      timestamp: 1796690820,
      format: '{date_short_pretty} at {time}',
      fallback: '2026-12-08 00:47 UTC',
    };
    const message = (node: Record<string, unknown>) => ({
      ts: '1.2',
      user: 'UAPP',
      text,
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: 'op', answer: true },
      },
      blocks: [
        {
          type: 'rich_text',
          elements: [
            {
              type: 'rich_text_section',
              elements: [{ type: 'user', user_id: 'UREQ' }, { type: 'text', text: ' due ' }, node],
            },
          ],
        },
      ],
    });
    expect(
      assertAnswer([message(date)], { delivery }, 'UAPP', { contains: ['<@UREQ>', 'due'] }),
    ).toMatchObject({ sha256: hash(text) });
    expect(() =>
      assertAnswer([message({ ...date, timestamp: 1796690880 })], { delivery }, 'UAPP', {
        contains: [],
      }),
    ).toThrow('delivery_bytes_mismatch');
  });
  it('refuses incomplete inspection identity rather than hiding it as an absent run', () => {
    let calls = 0;
    expect(() =>
      nativeRead({}, 'inspect', { teamId: 'TTEST', channelId: 'CTEST' }, () => {
        calls++;
        return '{}';
      }),
    ).toThrow('native_inspection_identity_required');
    expect(calls).toBe(0);
  });
  it('reports a fixed missing-scope diagnostic without upstream private details', async () => {
    const slack = slackClient(
      'synthetic-secret',
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: 'missing_scope',
            message: 'private-upstream-detail',
          }),
          { status: 200 },
        ),
    );
    await expect(slack('conversations.replies', { channel: 'CTEST' })).rejects.toThrow(
      exactly('slack_conversations_replies_missing_scope'),
    );
  });
  it('runs the exact container inspection program without exporting service credentials', () => {
    fixture();
    let code = '',
      argument = '';
    nativeRead(
      {},
      'identity',
      { teamId: 'TTEST', channelId: 'CTEST' },
      (_d: unknown, args: string[]) => {
        code = args[6]!;
        argument = args[7]!;
        return '{}';
      },
    );
    const prefix = `globalThis.fetch=async()=>({ok:true,json:async()=>(${JSON.stringify({
      installations: [identity.installation],
      toolAssignments: [
        { teamId: 'TTEST', channelId: 'CTEST', tools: [] },
        { teamId: 'TOTHER', channelId: 'CTEST', tools: [{ id: 'unrelated' }] },
      ],
      version: 1,
      hash: 'safe',
    })})});`;
    const p = spawnSync(process.execPath, ['--input-type=module', '-e', prefix + code, argument], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ADMIN_URL: 'http://synthetic/',
        ADMIN_INTERNAL_TOKEN: 'never-export-this',
      },
    });
    expect(p.status, p.stderr).toBe(0);
    expect(JSON.parse(p.stdout).installation).toEqual(identity.installation);
    expect(JSON.parse(p.stdout).assignedTools).toBe(0);
    expect(p.stdout).not.toContain('never-export-this');
  });

  it('validates bounded answer scenarios and refuses unknown and placeholder fields', () => {
    expect(validateScenario(scenario)).toBe(scenario);
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ ...scenario, mode: 'unknown' }, 'invalid_native_scenario'],
      [{ ...scenario, unknown: true }, 'invalid_native_scenario'],
      [{ ...scenario, steps: [] }, 'invalid_native_scenario'],
      [
        { ...scenario, steps: [{ prompt: '<operator: value>', contains: ['x'] }] },
        'invalid_native_scenario',
      ],
      [
        { ...scenario, steps: [{ prompt: '<@UBROAD>', contains: ['x'] }] },
        'invalid_native_scenario',
      ],
      [
        { ...scenario, steps: [{ ...scenario.steps[0], unknown: true }] },
        'invalid_native_scenario',
      ],
      ...[
        { contains: ['x'], timeoutSeconds: 30 },
        { contains: [], timeoutSeconds: 60 },
        { contains: ['x'], timeoutSeconds: 60, unknown: true },
      ].map((followup): [Record<string, unknown>, string] => [
        { ...scenario, steps: [{ ...scenario.steps[0], followup }] },
        'invalid_native_scenario',
      ]),
      [
        {
          ...scenario,
          steps: [
            { prompt: 'held', wait: false, followup: { contains: ['x'], timeoutSeconds: 60 } },
          ],
        },
        'invalid_native_scenario',
      ],
      [
        {
          ...scenario,
          isolation: { ...scenario.isolation, followup: { contains: ['x'], timeoutSeconds: 60 } },
        },
        'invalid_native_scenario',
      ],
    ];
    for (const [value, code] of refused)
      expect(() => validateScenario(value), JSON.stringify(value)).toThrow(exactly(code));
    for (const file of ['scheduled-followup.json', 'recurring-followup.json']) {
      const followup = JSON.parse(fs.readFileSync(`tests/live/scenarios/${file}`, 'utf8'));
      expect(validateScenario(followup)).toBe(followup);
    }
  });
  it('waits for the follow-up run of the step request and checks its answer', async () => {
    const messages: Array<Record<string, unknown>> = [];
    const report: { attempts: Array<{ state?: string; followup?: Record<string, unknown> }> } = {
      attempts: [],
    };
    const app = (ts: string, text: string, op: string) => ({
      ts,
      user: 'UAPP',
      text,
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: op, answer: true },
      },
    });
    const run = (runId: string, messageTs: string, ts: string, text: string, op: string) => ({
      runId,
      messageTs,
      active: false,
      delivery: {
        outcome: 'delivered',
        operation_id: op,
        slack_ts: ts,
        sha256: hash(text),
        bytes: Buffer.byteLength(text),
      },
    });
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'chat.postMessage') {
        messages.push(
          { ts: '1.1', user: 'USENDER', text: body.text },
          app('1.2', 'SCHEDULED', 'op1'),
        );
        return { ts: '1.1', channel: 'CTEST' };
      }
      if (method === 'conversations.replies') {
        if (late && report.attempts[0]?.followup?.state === 'passed' && ++reads === 2)
          messages.push(app('1.4', 'RESULT=51', 'op3'));
        return { messages, response_metadata: { next_cursor: '' } };
      }
      throw Error('unexpected');
    };
    let late = false,
      reads = 0;
    const flow = (followupTs: string, other?: string, lateAnswer = false, lateRun = false) => {
      late = lateAnswer;
      reads = 0;
      let polls = 0;
      messages.length = 0;
      report.attempts = [];
      return runScenario({
        scenario: {
          ...scenario,
          isolation: undefined,
          steps: [
            {
              prompt: 'schedule it',
              contains: ['SCHEDULED'],
              followup: { contains: ['RESULT=51'], timeoutSeconds: 60 },
            },
          ],
        },
        slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async () => {
          if (report.attempts[0]?.state !== 'passed')
            return run('run1', '1.1', '1.2', 'SCHEDULED', 'op1');
          if (lateRun && report.attempts[0]?.followup?.state === 'passed')
            return { runId: 'run3', messageTs: followupTs, active: true };
          if (++polls === 1) return { runId: 'run2', messageTs: followupTs, active: true };
          if (other) return { runId: other, messageTs: followupTs, active: true };
          if (polls === 2) messages.push(app('1.3', 'RESULT=51', 'op2'));
          return run('run2', followupTs, '1.3', 'RESULT=51', 'op2');
        },
      });
    };
    await flow('1.1');
    expect(report.attempts[0]).toMatchObject({
      state: 'passed',
      followup: { state: 'passed', runId: 'run2' },
    });
    await expect(flow('9.9')).rejects.toThrow(exactly('followup_run_identity_mismatch'));
    await expect(flow('1.1', 'run3')).rejects.toThrow(exactly('followup_ran_twice'));
    await expect(flow('1.1', undefined, true)).rejects.toThrow(
      exactly('followup_unexpected_answer'),
    );
    await expect(flow('1.1', undefined, false, true)).rejects.toThrow(
      exactly('followup_unexpected_run'),
    );
  });
  it('checks private harness identity without any network or Docker', async () => {
    const { root, env, write } = fixture();
    expect(loadLive(root).d.project).toBe('native-test');
    expect(await main(['--instance-dir', root, '--scenario', root + '/scenario.json'])).toBe(0);
    expect(
      await main(['--instance-dir', root, '--scenario', root + '/scenario.json', '--run']),
    ).toBe(2);
    const reports = fs
      .readdirSync(root + '/artifacts/native-live')
      .map((id) =>
        JSON.parse(fs.readFileSync(root + '/artifacts/native-live/' + id + '/report.json', 'utf8')),
      );
    expect(reports.some((r) => r.reason === 'gateway_availability_confirmation_required')).toBe(
      true,
    );
    fs.chmodSync(root + '/.env.e2e', 0o644);
    const kept = (fs.statSync(root + '/.env.e2e').mode & 0o777) === 0o644;
    expect(keepsPermissionBits(root)).toBe(kept);
    expect(fs.readdirSync(root).filter((name) => name.startsWith('.mode-probe-'))).toEqual([]);
    if (kept) expect(() => loadLive(root)).toThrow('private');
    else expect(() => loadLive(root)).not.toThrow('private');
    fs.chmodSync(root + '/.env.e2e', 0o600);
    write('.env.testing', { ...env, SLACK_APP_TOKEN: 'synthetic-sender' });
    expect(() => loadLive(root)).toThrow('sender_credential_not_harness_only');
    const socketless = { ...env, SLACK_APP_TOKEN: '' };
    write('.env.testing', { ...socketless, SLACK_SOCKET_MODE: 'off' });
    expect(() => loadLive(root)).toThrow('slack_socket_mode_off');
  });
  it('fills GitLab fixture placeholders from .env.e2e and blocks a missing value', () => {
    const gitlab = {
      E2E_GITLAB_HOST: 'gitlab.test.invalid',
      E2E_GITLAB_PROJECT: 'group/fixture',
      E2E_GITLAB_PROJECT_ID: '42',
      E2E_GITLAB_TARGET_BRANCH: 'main',
    };
    const trace = {
      E2E_GITLAB_TRACE_JOB_ID: '7',
      E2E_GITLAB_TRACE_HEAD_MARKER: 'trace-marker head',
      E2E_GITLAB_TRACE_TAIL_MARKER: 'trace-marker-end',
    };
    {
      const raw = JSON.parse(fs.readFileSync('tests/live/scenarios/gitlab-discovery.json', 'utf8'));
      expect(JSON.stringify(raw)).not.toContain('example-group');
      const resolved = validateScenario(resolveScenarioFixtures(raw, { ...gitlab, ...trace }));
      expect(JSON.stringify(resolved)).not.toContain('{{');
      expect(resolved.steps[0].prompt).toContain('group/fixture');
      expect(() =>
        resolveScenarioFixtures(raw, { ...gitlab, ...trace, E2E_GITLAB_PROJECT_ID: '' }),
      ).toThrow('missing_E2E_GITLAB_PROJECT_ID');
      expect(() =>
        resolveScenarioFixtures(raw, {
          ...gitlab,
          ...trace,
          E2E_GITLAB_PROJECT: '<operator: project>',
        }),
      ).toThrow('missing_E2E_GITLAB_PROJECT');
    }
    // A fact in `contains` stays text.
    const discovery = resolveScenarioFixtures(
      JSON.parse(fs.readFileSync('tests/live/scenarios/gitlab-discovery.json', 'utf8')),
      { ...gitlab, ...trace },
    );
    expect(validateScenario(discovery).steps[0].contains).toEqual(['42', 'main']);
    expect(discovery.steps[1].prompt).toContain('CI job 7 ');
    expect(() =>
      resolveScenarioFixtures(
        JSON.parse(fs.readFileSync('tests/live/scenarios/gitlab-discovery.json', 'utf8')),
        gitlab,
      ),
    ).toThrow('missing_E2E_GITLAB_TRACE_JOB_ID');
    const answer = JSON.parse(
      fs.readFileSync('tests/live/scenarios/answer-continuity.json', 'utf8'),
    );
    expect(resolveScenarioFixtures(answer, {})).toEqual(answer);
    expect(() => resolveScenarioFixtures({ prompt: '{{gitlab.token}}' }, gitlab)).toThrow(
      'invalid_native_scenario',
    );
  });
  it('fills Opsgenie fixture placeholders from .env.e2e and blocks a missing value', () => {
    const opsgenie = {
      E2E_OPSGENIE_TARGET: '@opsgenie-team_alpha',
      E2E_OPSGENIE_SCHEDULE: 'team_alpha_schedule',
    };
    const raw = JSON.parse(fs.readFileSync('tests/live/scenarios/opsgenie.json', 'utf8'));
    expect(JSON.stringify(raw)).not.toMatch(/team_alpha/);
    const resolved = validateScenario(resolveScenarioFixtures(raw, opsgenie));
    expect(JSON.stringify(resolved)).not.toContain('{{');
    expect(resolved.steps[0].prompt).toContain('does @opsgenie-team_alpha route to?');
    expect(resolved.steps[0].contains).toEqual(['team_alpha_schedule', 'opsgenie_routing']);
    expect(neededTools(resolved)).toEqual(['opsgenie']);
    expect(() => resolveScenarioFixtures(raw, { ...opsgenie, E2E_OPSGENIE_SCHEDULE: '' })).toThrow(
      exactly('missing_E2E_OPSGENIE_SCHEDULE'),
    );
    expect(() =>
      resolveScenarioFixtures(raw, { E2E_OPSGENIE_SCHEDULE: opsgenie.E2E_OPSGENIE_SCHEDULE }),
    ).toThrow(exactly('missing_E2E_OPSGENIE_TARGET'));
    expect(() =>
      resolveScenarioFixtures(raw, { ...opsgenie, E2E_OPSGENIE_TARGET: 'a\nb' }),
    ).toThrow(exactly('missing_E2E_OPSGENIE_TARGET'));
    expect(() =>
      resolveScenarioFixtures(raw, { ...opsgenie, E2E_OPSGENIE_TARGET: '<operator: team>' }),
    ).toThrow(exactly('missing_E2E_OPSGENIE_TARGET'));
    expect(() => resolveScenarioFixtures({ prompt: '{{opsgenie.key}}' }, opsgenie)).toThrow(
      'invalid_native_scenario',
    );
    expect(resolveScenarioFixtures({ projectId: '{{opsgenie.target}}' }, opsgenie)).toEqual({
      projectId: '@opsgenie-team_alpha',
    });
  });
  it('fills the service-tools fixtures from .env.e2e and blocks a missing value', () => {
    const values = {
      E2E_CONFLUENCE_PAGE_ID: '123456',
      E2E_SLACK_USER_ID: 'U0123456789',
      E2E_SLACK_USER_NAME: "Zoë O'Example (QA)",
    };
    const raw = JSON.parse(fs.readFileSync('tests/live/scenarios/service-tools.json', 'utf8'));
    const resolved = validateScenario(resolveScenarioFixtures(raw, values));
    expect(JSON.stringify(resolved)).not.toContain('{{');
    expect(resolved.steps[1].contains).toEqual(['123456', 'lunar lighthouse handoff']);
    expect(resolved.steps[1].prompt).not.toContain('123456');
    expect(resolved.steps[4].prompt).toContain('the Slack user U0123456789 ');
    expect(resolved.steps[4].contains).toEqual(["Zoë O'Example (QA)"]);
    for (const name of Object.keys(values))
      for (const value of ['', '<operator: value>'])
        expect(() => resolveScenarioFixtures(raw, { ...values, [name]: value })).toThrow(
          exactly(`missing_${name}`),
        );
  });
  it('never retries uncertain Slack writes and never includes raw errors or credentials', async () => {
    let calls = 0;
    const slack = slackClient('synthetic-secret', async () => {
      calls++;
      throw Error('synthetic-secret');
    });
    await expect(slack('chat.postMessage', { channel: 'CTEST', text: 'x' })).rejects.toThrow(
      exactly('slack_send_unknown_no_retry'),
    );
    expect(calls).toBe(1);
    await expect(slack('chat.scheduleMessage')).rejects.toThrow(
      exactly('unsupported_slack_method'),
    );
    expect(calls).toBe(1);
  });
  it('continues empty paginated pages and refuses repeating/malformed cursors', async () => {
    let n = 0;
    expect(
      await threadMessages(
        async () =>
          n++
            ? { messages: [{ ts: '1.2' }], response_metadata: { next_cursor: '' } }
            : { messages: [], response_metadata: { next_cursor: 'next' } },
        'CTEST',
        '1.1',
      ),
    ).toEqual([{ ts: '1.2' }]);
    await expect(
      threadMessages(
        async () => ({ messages: [], response_metadata: { next_cursor: 'repeat' } }),
        'CTEST',
        '1.1',
      ),
    ).rejects.toThrow('cursor');
    await expect(
      threadMessages(
        async () => ({ messages: [], response_metadata: { next_cursor: false } }),
        'CTEST',
        '1.1',
      ),
    ).rejects.toThrow('cursor');
  });
  it('binds exact Slack bytes, identity and unique operation to the native delivered receipt', () => {
    const d = {
      operation_id: 'op',
      outcome: 'delivered',
      slack_ts: '1.2',
      sha256: hash('alpha'),
      bytes: 5,
    };
    const m = {
      ts: '1.2',
      user: 'UAPP',
      text: 'alpha',
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: 'op', answer: true },
      },
    };
    expect(assertAnswer([m], { delivery: d }, 'UAPP', scenario.steps[0]).sha256).toBe(d.sha256);
    const refused: Array<[unknown[], string]> = [
      [[m, m], 'delivery_identity_or_duplicate'],
      [[{ ...m, user: 'UOTHER' }], 'delivery_identity_or_duplicate'],
      [[{ ...m, text: 'altered' }], 'delivery_bytes_mismatch'],
    ];
    for (const [messages, code] of refused)
      expect(() => assertAnswer(messages, { delivery: d }, 'UAPP', scenario.steps[0])).toThrow(
        exactly(code),
      );
    expect(() =>
      assertAnswer([m], { delivery: { ...d, outcome: 'uncertain' } }, 'UAPP', scenario.steps[0]),
    ).toThrow(exactly('delivery_not_confirmed'));
  });
  it('executes a full deterministic transport flow and retains every successful send without cleanup', async () => {
    let seq = 0;
    const current = new Map<string, unknown>(),
      messages = new Map<string, unknown[]>(),
      methods: string[] = [];
    const report = { attempts: [] };
    let saves = 0;
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      methods.push(method);
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'chat.postMessage') {
        const ts = `${++seq}.000001`,
          root = String(body.thread_ts ?? ts),
          text = String(body.text).includes('isolated') ? 'empty' : 'alpha',
          op = `operation-${seq}`,
          replyTs = `${seq}.000002`;
        current.set(root, {
          runId: `run-${seq}`,
          messageTs: ts,
          active: false,
          delivery: {
            operation_id: op,
            outcome: 'delivered',
            slack_ts: replyTs,
            sha256: hash(text),
            bytes: Buffer.byteLength(text),
          },
        });
        messages.set(root, [
          ...(messages.get(root) ?? []),
          {
            ts: replyTs,
            user: 'UAPP',
            text,
            metadata: {
              event_type: 'support_agent_delivery',
              event_payload: { operation_id: op, answer: true },
            },
          },
        ]);
        return { ts, channel: 'CTEST' };
      }
      if (method === 'conversations.replies')
        return { messages: messages.get(String(body.ts)), response_metadata: { next_cursor: '' } };
      throw Error('unexpected method');
    };
    // A preconfigured gateway channel can already have a stored MCP assignment.
    await liveRunScenario({
      scenario,
      slack,
      identity: { ...identity, assignedMcpServers: 1 },
      admin: { mcpAssignmentCount: async () => 1 },
      report,
      save: () => saves++,
      inspect: async (root: string) => current.get(root) ?? null,
      delay: async () => {},
    });
    expect(report.attempts).toHaveLength(3);
    expect(report.attempts.every((a: { state: string }) => a.state === 'passed')).toBe(true);
    expect(saves).toBeGreaterThan(6);
    expect(methods.filter((m) => m === 'chat.postMessage')).toHaveLength(3);
    expect(new Set(methods)).toEqual(
      new Set(['auth.test', 'chat.postMessage', 'conversations.replies']),
    );
    await runScenario({
      scenario,
      slack,
      identity,
      report,
      save: () => saves++,
      inspect: async (root: string) => current.get(root) ?? null,
      delay: async () => {},
    });
    expect(methods.filter((m) => m === 'chat.postMessage')).toHaveLength(3);
  });
  it('sends an unmentioned follow-up and requires observed then cleared app working reactions', async () => {
    let seq = 0,
      cleared = false;
    const sent: string[] = [];
    const messages: Array<Record<string, unknown>> = [];
    const report: { attempts: Array<{ workingObserved?: boolean; workingCleared?: boolean }> } = {
      attempts: [],
    };
    const ux = {
      ...scenario,
      isolation: undefined,
      steps: scenario.steps.map((s, i) => ({ ...s, mention: i === 0, working: true })),
    };
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'chat.postMessage') {
        seq++;
        cleared = false;
        sent.push(String(body.text));
        messages.push({ ts: `${seq}.1`, user: 'USENDER', text: body.text });
        messages.push({
          ts: `${seq}.2`,
          user: 'UAPP',
          text: 'alpha',
          metadata: {
            event_type: 'support_agent_delivery',
            event_payload: { operation_id: `op${seq}`, answer: true },
          },
        });
        return { ts: `${seq}.1`, channel: 'CTEST' };
      }
      if (method === 'conversations.replies')
        return {
          messages: messages.map((m) => ({
            ...m,
            ...(m.ts === `${seq}.1` && !cleared
              ? { reactions: [{ name: 'hourglass_flowing_sand', users: ['UAPP'] }] }
              : {}),
          })),
          response_metadata: { next_cursor: '' },
        };
      throw Error('unexpected');
    };
    await runScenario({
      scenario: ux,
      slack,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async () => {
        cleared = true;
        return {
          runId: `run${seq}`,
          messageTs: `${seq}.1`,
          delivery: {
            outcome: 'delivered',
            operation_id: `op${seq}`,
            slack_ts: `${seq}.2`,
            sha256: hash('alpha'),
            bytes: 5,
          },
        };
      },
    });
    expect(sent).toEqual(['<@UAPP> remember alpha', 'recall']);
    expect(report.attempts.every((a) => a.workingObserved && a.workingCleared)).toBe(true);
    expect(() =>
      validateScenario({ ...scenario, steps: [{ ...scenario.steps[0], mention: 'false' }] }),
    ).toThrow(exactly('invalid_native_scenario'));
  });
  it('requires the page reader for web_fetch scenarios', async () => {
    const { root, env, write } = fixture();
    const dir = root + '/artifacts/native-live';
    fs.mkdirSync(dir, { recursive: true });
    const latest = async () => {
      const before = new Set(fs.readdirSync(dir));
      const code = await main([
        '--instance-dir',
        root,
        '--scenario',
        'tests/live/scenarios/web-fetch.json',
      ]);
      const id = fs.readdirSync(dir).find((x) => !before.has(x))!;
      return { code, report: JSON.parse(fs.readFileSync(`${dir}/${id}/report.json`, 'utf8')) };
    };
    // The private read before the latched steps reads the GitLab test project.
    const noProject = await latest();
    expect(noProject.code).toBe(2);
    expect(noProject.report.reason).toBe('missing_E2E_GITLAB_PROJECT');
    write('.env.e2e', {
      E2E_ADMIN_TOKEN: 'synthetic-e2e-admin',
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      E2E_GITLAB_HOST: 'gitlab.test.invalid',
      E2E_GITLAB_PROJECT: 'group/project',
      E2E_GITLAB_PROJECT_ID: '42',
    });
    const none = await latest();
    expect(none.code).toBe(2);
    expect(none.report.reason).toBe('direct_fetch_transport_required');
    // The Gemini page reader (setup step 6).
    fs.writeFileSync(root + '/web-reader', 'synthetic-reader-key', { mode: 0o644 });
    write('.env.testing', {
      ...env,
      NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
      NATIVE_WEB_FETCH_API_KEY_FILE: root + '/web-reader',
    });
    const reader = await latest();
    expect(reader.code, JSON.stringify(reader.report)).toBe(0);
    expect(reader.report.outcome).toBe('configuration_valid_live_not_run');
  });
  it('requires the Gemini page reader for scenarios with a video attachment', async () => {
    const { root, env, write } = fixture();
    const dir = root + '/artifacts/native-live';
    fs.mkdirSync(dir, { recursive: true });
    const latest = async () => {
      const before = new Set(fs.readdirSync(dir));
      const code = await main([
        '--instance-dir',
        root,
        '--scenario',
        'tests/live/scenarios/answer-continuity.json',
      ]);
      const id = fs.readdirSync(dir).find((x) => !before.has(x))!;
      return { code, report: JSON.parse(fs.readFileSync(`${dir}/${id}/report.json`, 'utf8')) };
    };
    expect((await latest()).report.reason).toBe('video_reader_required');
    fs.writeFileSync(root + '/web-reader', 'synthetic-reader-key', { mode: 0o644 });
    write('.env.testing', {
      ...env,
      NATIVE_WEB_FETCH_MODEL: 'gemini-test-flash',
      NATIVE_WEB_FETCH_API_KEY_FILE: root + '/web-reader',
    });
    const reader = await latest();
    expect(reader.code, JSON.stringify(reader.report)).toBe(0);
    expect(reader.report.outcome).toBe('configuration_valid_live_not_run');
  });
  it('gates scenarios by the instance model mode and records it in the report', async () => {
    const { root, setMode } = fixture();
    const stubScenario = { ...scenario, model: 'stub' };
    fs.writeFileSync(root + '/stub.json', JSON.stringify(stubScenario));
    const dir = root + '/artifacts/native-live';
    const latest = async (args: string[]) => {
      const before = new Set(fs.readdirSync(dir));
      const code = await main(['--instance-dir', root, ...args]);
      const id = fs.readdirSync(dir).find((x) => !before.has(x))!;
      return { code, report: JSON.parse(fs.readFileSync(`${dir}/${id}/report.json`, 'utf8')) };
    };
    fs.mkdirSync(dir, { recursive: true });
    // Before the first test:stack:up the mode is unknown.
    fs.rmSync(root + '/model-mode');
    const unknown = await latest(['--scenario', root + '/scenario.json']);
    expect(unknown.code).toBe(2);
    expect(unknown.report.reason).toBe('model_mode_unknown_start_with_test_stack_up');
    setMode('gateway');
    // A gateway instance refuses stub scenarios: directives prove nothing to a model.
    const refused = await latest(['--scenario', root + '/stub.json']);
    expect(refused.code).toBe(2);
    expect(refused.report).toMatchObject({ reason: 'stub_mode_required', modelMode: 'gateway' });
    expect(refused.report.acceptance).toBeUndefined();
    setMode('stub');
    // A stub instance blocks gateway scenarios.
    const blocked = await latest(['--scenario', root + '/scenario.json']);
    expect(blocked.code).toBe(2);
    expect(blocked.report).toMatchObject({ reason: 'gateway_mode_required', modelMode: 'stub' });
    const valid = await latest(['--scenario', root + '/stub.json']);
    expect(valid.code).toBe(0);
    expect(valid.report).toMatchObject({
      outcome: 'configuration_valid_live_not_run',
      modelMode: 'stub',
      acceptance: 'deterministic, not live acceptance',
    });
    // Stub runs need no Gateway confirmation; the (failing) Docker check comes next.
    fs.writeFileSync(root + '/docker.cjs', 'process.exit(1)');
    const restoreDocker = routeDocker(root + '/docker.cjs');
    try {
      const run = await latest(['--scenario', root + '/stub.json', '--run']);
      expect(run.code).toBe(2);
      expect(run.report.reason).toBe('configuration_or_runtime_prerequisite_unavailable');
      expect(run.report.modelMode).toBe('stub');
    } finally {
      restoreDocker();
    }
    // Nothing was posted in any mode.
    for (const id of fs.readdirSync(dir))
      expect(JSON.parse(fs.readFileSync(`${dir}/${id}/report.json`, 'utf8')).attempts).toEqual([]);
  });
  it('validates stub, question and resume fields and the shipped stub scenarios', () => {
    const stub = { ...scenario, model: 'stub' };
    expect(validateScenario(stub)).toBe(stub);
    const ask = {
      ...stub,
      steps: [
        { prompt: 'STUB_ASK Which?', contains: ['Which?'], question: true },
        { prompt: 'continue teal', contains: ['teal'], resume: true },
      ],
    };
    expect(validateScenario(ask)).toBe(ask);
    const plain = {
      ...ask,
      steps: [ask.steps[0], { prompt: 'teal', mention: false, contains: ['teal'], resume: true }],
    };
    expect(validateScenario(plain)).toBe(plain);
    const again = { ...ask, steps: [ask.steps[0], { ...ask.steps[1], question: true }] };
    expect(validateScenario(again)).toBe(again);
    const files = {
      ...stub,
      steps: [{ prompt: 'x', contains: ['x'], attachments: [{ name: 'a.txt', data: 'eA==' }] }],
    };
    expect(validateScenario(files)).toBe(files);
    const tool = {
      name: 'tool',
      mode: 'tools',
      covers: ['synthetic tool'],
      budget: { turns: 1, modelRequests: 4 },
      steps: [{ prompt: 'x', contains: ['x'] }],
    };
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ ...scenario, model: 'unknown' }, 'invalid_native_scenario'],
      // A tool step declares what it checks, in both suites.
      [tool, 'tool_step_evidence_required'],
      [{ ...tool, model: 'stub' }, 'tool_step_evidence_required'],
      [{ ...ask, steps: [ask.steps[1]] }, 'invalid_native_scenario'],
      [
        { ...ask, steps: [ask.steps[0], { ...ask.steps[1], prompt: 'teal' }] },
        'invalid_native_scenario',
      ],
      [
        { ...ask, steps: [ask.steps[0], { ...ask.steps[1], prompt: ' ', mention: false }] },
        'invalid_native_scenario',
      ],
      [{ ...ask, isolation: { ...scenario.isolation, question: true } }, 'invalid_native_scenario'],
      [{ ...ask, steps: [{ ...ask.steps[0], question: 'yes' }] }, 'invalid_native_scenario'],
      // A footer exists only on a delivered answer.
      [{ ...ask, steps: [{ ...ask.steps[0], stopped: true }] }, 'invalid_native_scenario'],
      [{ ...stub, steps: [{ ...stub.steps[0], stopped: 'yes' }] }, 'invalid_native_scenario'],
      // A correction steers the held step before it, and only by a mention.
      [
        { ...stub, steps: [{ prompt: 'STUB_REPLY x', contains: ['x'], steer: true }] },
        'invalid_native_scenario',
      ],
      [
        {
          ...stub,
          steps: [
            { prompt: 'STUB_HOLD 9', wait: false },
            { prompt: 'STUB_REPLY x', contains: ['x'], steer: true, mention: false },
          ],
        },
        'invalid_native_scenario',
      ],
    ];
    for (const [value, code] of refused)
      expect(() => validateScenario(value), JSON.stringify(value)).toThrow(exactly(code));
    const gitlab = {
      E2E_GITLAB_HOST: 'gitlab.test.invalid',
      E2E_GITLAB_PROJECT: 'group/fixture',
      E2E_GITLAB_PROJECT_ID: '42',
      E2E_GITLAB_TARGET_BRANCH: 'main',
    };
    const dir = 'tests/live/scenarios/stub';
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual([
      'answer-continuity.json',
      'ask-resume.json',
      'budget.json',
      'cancel.json',
      'channel-settings.json',
      'files.json',
      'fork.json',
      'long-reply.json',
      'message-lifecycle.json',
      'no-answer.json',
      'output-cap.json',
      'progress-checklist.json',
      'steer.json',
      'thread-commands.json',
      'thread-followup.json',
    ]);
    for (const name of names) {
      const raw = JSON.parse(fs.readFileSync(`${dir}/${name}`, 'utf8'));
      const resolved = validateScenario(resolveScenarioFixtures(raw, gitlab));
      expect(resolved.model, name).toBe('stub');
      expect(JSON.stringify(resolved), name).toMatch(/STUB_[A-Z]+/);
      // T4 needs only Docker and the Slack test app.
      expect(neededTools(resolved), name).toEqual([]);
    }
    // Every shipped gateway scenario stays a gateway scenario, passes the gate
    // fields and claims behaviour no other gateway scenario claims.
    const claimed: string[] = [];
    for (const name of fs.readdirSync('tests/live/scenarios').filter((n) => n.endsWith('.json'))) {
      const raw = JSON.parse(fs.readFileSync(`tests/live/scenarios/${name}`, 'utf8'));
      expect(raw.model, name).toBeUndefined();
      expect(raw.covers?.length, name).toBeGreaterThan(0);
      expect(raw.budget, name).toBeDefined();
      claimed.push(...raw.covers);
    }
    expect(new Set(claimed).size).toBe(claimed.length);
  });
  it('passes a question step on the suspension notice and resumes the same run', async () => {
    const ask = {
      ...scenario,
      model: 'stub',
      steps: [
        { prompt: 'STUB_ASK Which colour?', contains: ['Which colour?'], question: true },
        { prompt: 'teal-42', mention: false, contains: ['teal-42'], resume: true },
      ],
    };
    let seq = 0,
      askTs = '',
      pendingQuestion = () => {};
    const state = new Map<string, Record<string, unknown>>(),
      threads = new Map<string, Array<Record<string, unknown>>>(),
      sent: string[] = [];
    const deliver = (root: string, runId: string, text: string, messageTs: string) => {
      const op = `op-${++seq}`,
        ts = `${seq}.9`;
      state.set(root, {
        runId,
        messageTs,
        active: false,
        delivery: {
          operation_id: op,
          outcome: 'delivered',
          slack_ts: ts,
          sha256: hash(text),
          bytes: Buffer.byteLength(text),
        },
      });
      threads.get(root)!.push({
        ts,
        user: 'UAPP',
        text,
        metadata: {
          event_type: 'support_agent_delivery',
          event_payload: { operation_id: op, answer: true },
        },
      });
    };
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'chat.postMessage') {
        const ts = `${++seq}.1`,
          root = String(body.thread_ts ?? ts),
          text = String(body.text);
        sent.push(text);
        threads.set(root, [...(threads.get(root) ?? []), { ts, user: 'USENDER', text }]);
        if (text.includes('STUB_ASK')) {
          askTs = ts;
          state.set(root, {
            runId: 'run-ask',
            messageTs: ts,
            active: false,
            suspended: true,
            delivery: null,
          });
          // The run is suspended before its question is posted; a status line
          // shows first. The step waits for the question.
          threads.get(root)!.push({ ts: `${seq}.4`, user: 'UAPP', text: 'Thinking…' });
          let reads = 0;
          pendingQuestion = () => {
            if (++reads === 2)
              threads.get(root)!.push({ ts: `${seq}.5`, user: 'UAPP', text: 'Which colour?' });
          };
        } else if (text === 'teal-42') deliver(root, 'run-ask', 'STUB_ASK_RESULT teal-42', askTs);
        else deliver(root, `run-${seq}`, 'empty', ts);
        return { ts, channel: 'CTEST' };
      }
      if (method === 'conversations.replies') {
        pendingQuestion();
        return { messages: threads.get(String(body.ts)), response_metadata: { next_cursor: '' } };
      }
      throw Error('unexpected');
    };
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await runScenario({
      scenario: ask,
      slack,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => state.get(root) ?? null,
    });
    expect(sent).toEqual(['<@UAPP> STUB_ASK Which colour?', 'teal-42', '<@UAPP> isolated']);
    expect(report.attempts.map((a) => a.runId)).toEqual(['run-ask', 'run-ask', 'run-4']);
    expect(report.attempts[0]).toMatchObject({ state: 'passed', question: { ts: '1.5' } });
    expect(report.attempts[0]!.answer).toBeUndefined();
    expect(report.attempts[1]).toMatchObject({ state: 'passed', answer: { operationId: 'op-3' } });
    // A delivered answer instead of a question fails the question step.
    state.clear();
    await expect(
      runScenario({
        scenario: { ...ask, steps: [ask.steps[0]!], isolation: undefined },
        slack: async (method: string, body: Record<string, unknown> = {}) => {
          if (method === 'chat.postMessage') {
            const ts = `${++seq}.1`;
            threads.set(ts, [{ ts, user: 'USENDER', text: body.text }]);
            deliver(ts, 'run-direct', 'no question', ts);
            return { ts, channel: 'CTEST' };
          }
          return slack(method, body);
        },
        identity,
        report: { attempts: [] },
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => state.get(root) ?? null,
      }),
    ).rejects.toThrow('native_question_not_asked');
  });
  it('accepts only a new question of the resumed run in a step that resumes and asks', async () => {
    const run = async (repeated?: string) => {
      const thread: Array<Record<string, unknown>> = [];
      let observed = 0;
      const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
      await runScenario({
        scenario: {
          ...scenario,
          model: 'stub',
          isolation: undefined,
          steps: [
            { prompt: 'Plan it', contains: ['the plan'], question: true },
            {
              prompt: 'Why?',
              mention: false,
              contains: ['the plan'],
              excludes: ['in full'],
              resume: true,
              question: true,
            },
          ],
        },
        slack: async (method: string, body: Record<string, unknown> = {}) => {
          if (method === 'auth.test')
            return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
          if (method === 'conversations.replies')
            return { messages: [...thread], response_metadata: { next_cursor: '' } };
          if (method !== 'chat.postMessage') throw Error('unexpected');
          const first = thread.length === 0;
          thread.push({ ts: first ? '1.1' : '2.1', user: 'USENDER', text: body.text });
          if (first) thread.push({ ts: '1.5', user: 'UAPP', text: 'the plan' });
          return { ts: first ? '1.1' : '2.1', channel: 'CTEST' };
        },
        identity,
        report,
        save: () => {},
        delay: async () => {},
        // The run still counts as suspended on its first question at first.
        inspect: async () => {
          if (thread.length === 3 && ++observed === 8 && repeated)
            thread.push({ ts: '2.5', user: 'UAPP', text: repeated });
          return { runId: 'run-1', messageTs: '1.1', active: false, suspended: true };
        },
        timeoutMs: repeated ? 60_000 : 50,
      });
      return report.attempts;
    };
    expect(await run('Because. the plan')).toMatchObject([
      { state: 'passed', runId: 'run-1', question: { ts: '1.5' } },
      { state: 'passed', runId: 'run-1', question: { ts: '2.5' } },
    ]);
    await expect(run('Because. the plan in full')).rejects.toThrow(
      'expected_question_fact_missing',
    );
    await expect(run()).rejects.toThrow('native_answer_timeout_no_retry');
  });
  it.each([0, 1, 2])(
    'finds the handed-off run by the request that started it, after %i answered questions',
    async (questions) => {
      const thread: Array<Record<string, unknown>> = [];
      const answer = 'done by the coder';
      const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
      const open = { mention: false, contains: ['the plan'], resume: true, question: true };
      await runScenario({
        scenario: {
          ...scenario,
          model: 'stub',
          isolation: undefined,
          steps: [
            { prompt: 'Plan it', contains: ['the plan'], question: true },
            ...Array.from({ length: questions }, (_, i) => ({ ...open, prompt: `Why ${i}?` })),
            {
              prompt: 'Confirm plan',
              mention: false,
              contains: [answer],
              resume: true,
              handoff: true,
            },
          ],
        },
        slack: async (method: string, body: Record<string, unknown> = {}) => {
          if (method === 'auth.test')
            return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
          if (method === 'conversations.replies')
            return { messages: [...thread], response_metadata: { next_cursor: '' } };
          if (method !== 'chat.postMessage') throw Error('unexpected');
          const n = thread.length + 1;
          const confirmed = body.text === 'Confirm plan';
          thread.push({ ts: `${n}.1`, user: 'USENDER', text: body.text });
          thread.push({
            ts: `${n}.5`,
            user: 'UAPP',
            text: confirmed ? answer : 'the plan',
            ...(confirmed
              ? {
                  metadata: {
                    event_type: 'support_agent_delivery',
                    event_payload: { operation_id: 'op-1', answer: true },
                  },
                }
              : {}),
          });
          return { ts: `${n}.1`, channel: 'CTEST' };
        },
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async () =>
          thread.at(-1)?.text === answer
            ? {
                runId: 'run-coder',
                messageTs: '1.1',
                active: false,
                delivery: {
                  operation_id: 'op-1',
                  outcome: 'delivered',
                  slack_ts: thread.at(-1)!.ts,
                  sha256: hash(answer),
                  bytes: Buffer.byteLength(answer),
                },
              }
            : { runId: 'run-plan', messageTs: '1.1', active: false, suspended: true },
        timeoutMs: 200,
      });
      expect(report.attempts.at(-1)).toMatchObject({ state: 'passed', runId: 'run-coder' });
    },
  );
  it('enforces the live-scenario gate on gateway scenarios only', () => {
    const bare: Record<string, unknown> = { ...scenario };
    delete bare.covers;
    delete bare.budget;
    expect(() => validateScenario(bare)).toThrow('gateway_gate_fields_required');
    expect(() => validateScenario({ ...bare, covers: scenario.covers })).toThrow(
      'gateway_gate_fields_required',
    );
    expect(validateScenario({ ...bare, model: 'stub' })).toBeTruthy();
    expect(() => validateScenario({ ...scenario, budget: { turns: 2, modelRequests: 6 } })).toThrow(
      'gateway_turn_budget_exceeded',
    );
    for (const covers of [[], ['x'], ['Upper Case'], ['same thing', 'same thing'], 'flow'])
      expect(() => validateScenario({ ...scenario, covers })).toThrow('invalid_gate_covers');
    for (const budget of [
      { turns: 3 },
      { turns: 3, modelRequests: 0 },
      { turns: 3, modelRequests: 6, extra: 1 },
      { turns: 10, modelRequests: 6 },
    ])
      expect(() => validateScenario({ ...scenario, budget })).toThrow('invalid_gate_budget');
  });
  it('waits for the cost ledger to settle before counting model requests', async () => {
    const waits: number[] = [];
    const delay = async (ms: number) => {
      waits.push(ms);
    };
    const reads = [3, 5, 5];
    expect(await settledRequestCount(async () => ({ requests: reads.shift() }), delay)).toBe(5);
    expect(waits).toEqual([6000, 6000]);
    await expect(settledRequestCount(async () => ({ requests: 0 }), delay, 3)).rejects.toThrow(
      'model_request_count_unsettled',
    );
    await expect(settledRequestCount(async () => ({ requests: -1 }), delay)).rejects.toThrow(
      'model_request_count_unavailable',
    );
  });
  it('counts model requests per run inside the container with the internal token only', () => {
    fixture();
    let code = '',
      argument = '';
    nativeRead({}, 'requests', { runIds: ['run-a', 'run-b'] }, (_d: unknown, args: string[]) => {
      code = args[6]!;
      argument = args[7]!;
      return '{"requests":0}';
    });
    expect(() => nativeRead({}, 'requests', { runIds: ['bad id'] })).toThrow(
      'unsupported_native_read',
    );
    const prefix = `globalThis.fetch=async(url,init)=>{if(init.headers.authorization!=='Bearer synthetic-internal')throw Error('auth');const id=new URL(url).searchParams.get('runId');return {ok:true,json:async()=>({runId:id,requests:id==='run-a'?2:3,inference:[{route:'anthropic'}]})}};`;
    const p = spawnSync(process.execPath, ['--input-type=module', '-e', prefix + code, argument], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        ADMIN_URL: 'http://synthetic/',
        ADMIN_INTERNAL_TOKEN: 'synthetic-internal',
      },
    });
    expect(p.status, p.stderr).toBe(0);
    expect(JSON.parse(p.stdout)).toEqual({
      requests: 5,
      inference: [
        { runId: 'run-a', models: [{ route: 'anthropic' }] },
        { runId: 'run-b', models: [{ route: 'anthropic' }] },
      ],
    });
  });
  it('runs a suite, enforces the request budget and skips unchanged passes until --rerun', async () => {
    const { root, env, write } = fixture();
    write('.env.testing', {
      ...env,
      COMPOSE_PROJECT_NAME: `native-suite-${randomUUID().slice(0, 8)}`,
    });
    const repo = root + '/repo';
    const folder = repo + '/tests/live/scenarios';
    fs.mkdirSync(folder, { recursive: true });
    const small = { ...scenario, name: 'small', budget: { turns: 3, modelRequests: 4 } };
    fs.writeFileSync(folder + '/a.json', JSON.stringify(scenario));
    fs.writeFileSync(folder + '/b.json', JSON.stringify({ ...small, covers: ['other flow'] }));
    let image = 'sha256:one';
    let runs = 0;
    const deps = {
      adminClient: () => ({ mcpAssignmentCount: async () => 0 }),
      repo,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'admin'].map((service) => ({
          service,
          running: true,
          image: service === 'native-answer' ? image : 'sha256:same',
        })),
      status: () => ({ idle: true, waits: [] }),
      delay: async () => {},
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        mockModelRead(d, op, body, 2),
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        runs++;
        report.attempts.push(
          { runId: `r${runs}-1` },
          { runId: `r${runs}-2` },
          { runId: `r${runs}-3` },
        );
      },
    };
    const args = ['--instance-dir', root, '--suite', 'gateway', '--run', '--gateway-ready'];
    const summaries = () =>
      fs
        .readdirSync(root + '/artifacts/native-live')
        .filter((n) => n.startsWith('suite-'))
        .map((n) =>
          JSON.parse(fs.readFileSync(`${root}/artifacts/native-live/${n}/summary.json`, 'utf8')),
        )
        .sort((x, y) => x.startedAt.localeCompare(y.startedAt));
    // 3 runs x 2 requests: a passes (6 <= 6), b exceeds its budget (6 > 4).
    expect(await main(args, deps)).toBe(1);
    let summary = summaries().at(-1);
    expect(summary.scenarios.map((x: { outcome: string }) => x.outcome)).toEqual([
      'passed',
      'failed',
    ]);
    expect(summary.scenarios[1]).toMatchObject({
      reason: 'model_request_budget_exceeded',
      modelRequests: 6,
    });
    expect(runs).toBe(2);
    // Unchanged scenario and images: a is skipped, the failed b runs again.
    expect(await main(args, deps)).toBe(1);
    summary = summaries().at(-1);
    expect(summary.scenarios[0]).toMatchObject({ outcome: 'skipped_unchanged' });
    expect(summary.counts).toMatchObject({ skipped_unchanged: 1, failed: 1 });
    expect(runs).toBe(3);
    // --rerun runs everything; a changed image runs a again.
    await main([...args, '--rerun'], deps);
    expect(runs).toBe(5);
    image = 'sha256:two';
    fs.writeFileSync(
      folder + '/b.json',
      JSON.stringify({ ...small, covers: ['other flow'], budget: { turns: 3, modelRequests: 6 } }),
    );
    expect(await main(args, deps)).toBe(0);
    expect(runs).toBe(7);
    expect(summaries().at(-1)).toMatchObject({ outcome: 'passed', counts: { passed: 2 } });
    expect(await main(args, deps)).toBe(0);
    expect(runs).toBe(7);
    const newlyAssigned = { ...deps, adminClient: () => ({ mcpAssignmentCount: async () => 1 }) };
    expect(await main(args, newlyAssigned)).toBe(0);
    expect(summaries().at(-1).counts.skipped_unchanged).toBe(2);
    expect(runs).toBe(7);
    const e2ePath = path.join(root, '.env.e2e');
    fs.writeFileSync(
      e2ePath,
      fs.readFileSync(e2ePath, 'utf8').replace(/^E2E_ADMIN_TOKEN=.*$/m, ''),
    );
    expect(await main(args, deps)).toBe(0);
    expect(summaries().at(-1).counts.skipped_unchanged).toBe(2);
    // Two gateway scenarios may not claim the same behaviour.
    fs.writeFileSync(folder + '/c.json', JSON.stringify({ ...scenario, name: 'copy' }));
    expect(await main(args, deps)).toBe(2);
    expect(summaries().at(-1)).toMatchObject({
      outcome: 'blocked',
      reason: 'gateway_covers_duplicate',
    });
    expect(runs).toBe(7);
    await expect(main([...args, '--scenario', folder + '/a.json'], deps)).rejects.toThrow(
      '--suite',
    );
    await expect(
      main(['--instance-dir', root, '--scenario', folder + '/a.json', '--rerun'], deps),
    ).rejects.toThrow('--rerun');
    expect(await runSuite({ root, suite: 'unknown', values: {}, deps })).toBe(2);
  });
  it('cancels a held run and posts message attachments', async () => {
    let seq = 0,
      heldTs = '';
    const state = new Map<string, Record<string, unknown>>(),
      threads = new Map<string, Array<Record<string, unknown>>>(),
      posted: Array<Record<string, unknown>> = [];
    const deliver = (root: string, runId: string, text: string, messageTs: string) => {
      const op = `op-${++seq}`,
        ts = `${seq}.9`;
      state.set(root, {
        runId,
        messageTs,
        active: false,
        delivery: {
          operation_id: op,
          outcome: 'delivered',
          slack_ts: ts,
          sha256: hash(text),
          bytes: Buffer.byteLength(text),
        },
      });
      threads.get(root)!.push({
        ts,
        user: 'UAPP',
        text,
        metadata: {
          event_type: 'support_agent_delivery',
          event_payload: { operation_id: op, answer: true },
        },
      });
    };
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'conversations.replies')
        return { messages: threads.get(String(body.ts)), response_metadata: { next_cursor: '' } };
      if (method !== 'chat.postMessage') throw Error('unexpected method');
      posted.push(body);
      const ts = `${++seq}.1`,
        root = String(body.thread_ts ?? ts),
        text = String(body.text);
      if (!threads.has(root)) threads.set(root, []);
      threads.get(root)!.push({ ts, user: 'USENDER', text });
      if (text.includes('HOLD')) {
        // Admitted and running; the held answer never arrives.
        heldTs = ts;
        state.set(root, { runId: 'held-run', messageTs: ts, active: true, delivery: null });
        threads.get(root)!.at(-1)!.reactions = [
          { name: 'hourglass_flowing_sand', users: ['UAPP'] },
        ];
      } else if (text.endsWith('cancel')) {
        state.set(root, {
          runId: 'held-run',
          messageTs: heldTs,
          active: false,
          delivery: null,
          receipt: 'Cancellation recorded. Unconfirmed work will not restart or deliver.',
        });
        delete threads.get(root)!.find((m) => String(m.text).includes('HOLD'))!.reactions;
        threads.get(root)!.push({
          ts: `${seq}.5`,
          user: 'UAPP',
          text: 'Stopped.',
        });
      } else deliver(root, `run-${seq}`, 'attachment noted', ts);
      return { ts, channel: 'CTEST' };
    };
    const value = {
      name: 'held',
      model: 'stub',
      steps: [
        { prompt: 'HOLD', wait: false, working: true, excludes: ['held answer'] },
        { prompt: 'cancel', contains: ['Stopped.'], cancel: true },
        {
          prompt: 'alert with attachments',
          contains: ['attachment noted'],
          messageAttachments: [{ fallback: 'alert', fields: [{ title: 'T', value: 'ATT-1' }] }],
        },
      ],
      isolation: { prompt: 'isolated', contains: ['attachment noted'] },
    };
    expect(validateScenario(value)).toBe(value);
    const report: {
      attempts: Array<{ state: string; workingCleared?: boolean; cancelled?: { ts: string } }>;
    } = { attempts: [] };
    await runScenario({
      scenario: value,
      slack,
      identity: { ...identity, assignedTools: 0, readyKinds: [] },
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => state.get(root) ?? null,
    });
    expect(report.attempts.map((a: { state: string }) => a.state)).toEqual([
      'held',
      'passed',
      'passed',
      'passed',
    ]);
    expect(report.attempts[0]!.workingCleared).toBe(true);
    expect(report.attempts[1]!.cancelled?.ts).toBeDefined();
    expect(posted[2]!.attachments).toEqual(value.steps[2]!.messageAttachments);
    // The stub suite takes no tools; the step kind that changed them is gone.
    expect(() => validateScenario({ ...value, requires: ['gitlab'] })).toThrow(
      'stub_scenario_needs_no_tools',
    );
    expect(() =>
      validateScenario({ ...value, steps: [{ ...value.steps[2], webSearch: { minSearches: 1 } }] }),
    ).toThrow('stub_scenario_needs_no_tools');
    const gate = { model: 'gateway', covers: ['x y z'], budget: { turns: 9, modelRequests: 9 } };
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ ...value, steps: [value.steps[0]] }, 'invalid_native_scenario'],
      [{ ...value, steps: [value.steps[1]] }, 'invalid_native_scenario'],
      [
        { ...value, steps: [value.steps[0], { ...value.steps[1], prompt: 'stop' }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [{ ...value.steps[2], messageAttachments: [{ text: '<@U1>' }] }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [{ ...value.steps[0], contains: ['x'] }, value.steps[1]] },
        'invalid_native_scenario',
      ],
      [
        { ...value, ...gate, steps: [{ prompt: 'x', contains: ['x'], discovery: false }] },
        'invalid_native_scenario',
      ],
    ];
    expect(
      validateScenario({
        ...value,
        ...gate,
        steps: [{ prompt: 'x', contains: ['x'], discovery: true }],
      }),
    ).toBeTruthy();
    for (const [bad, code] of refused)
      expect(() => validateScenario(bad), JSON.stringify(bad)).toThrow(exactly(code));
  });
  it('refuses wrong sender and tool-enabled fixture before posting', async () => {
    for (const kind of ['sender', 'tools']) {
      let posts = 0;
      const slack = async (method: string) => {
        if (method === 'chat.postMessage') posts++;
        return method === 'auth.test'
          ? {
              team_id: 'TTEST',
              user_id: 'USENDER',
              bot_id: kind === 'sender' ? 'BOTHER' : 'BSENDER',
            }
          : {};
      };
      await expect(
        runScenario({
          scenario,
          slack,
          identity: { ...identity, assignedTools: kind === 'tools' ? 1 : 0 },
          report: { attempts: [] },
          save: () => {},
        }),
      ).rejects.toThrow(
        exactly(
          kind === 'sender'
            ? 'sender_identity_not_designated'
            : 'answer_fixture_requires_channel_without_tools',
        ),
      );
      expect(posts).toBe(0);
    }
  });
});
it('matches canonical bold bullets with Slack-preserved paragraph breaks only by exact hash', () => {
  const text = 'Published.\n\n- **Report:** exact bytes\n\nVerified.';
  const section = (elements: unknown[]) => ({ type: 'rich_text_section', elements });
  const message = {
    ts: '1.2',
    user: 'UAPP',
    metadata: {
      event_type: 'support_agent_delivery',
      event_payload: { operation_id: 'op', answer: true },
    },
    blocks: [
      {
        type: 'rich_text',
        elements: [
          section([{ type: 'text', text: 'Published.\n\n' }]),
          {
            type: 'rich_text_list',
            style: 'bullet',
            elements: [
              section([
                { type: 'text', text: 'Report:', style: { bold: true } },
                { type: 'text', text: ' exact bytes' },
              ]),
            ],
          },
          section([{ type: 'text', text: '\nVerified.' }]),
        ],
      },
    ],
  };
  const delivery = {
    outcome: 'delivered',
    operation_id: 'op',
    slack_ts: '1.2',
    sha256: hash(text),
    bytes: Buffer.byteLength(text),
  };
  expect(assertAnswer([message], { delivery }, 'UAPP', { contains: ['exact bytes'] }).sha256).toBe(
    hash(text),
  );
  expect(() =>
    assertAnswer(
      [message],
      { delivery: { ...delivery, sha256: hash(text.replace('exact', 'other')) } },
      'UAPP',
      { contains: [] },
    ),
  ).toThrow('bytes_mismatch');
});

/** A synthetic Slack thread, app and settings service for the stub-only steps. */
function fakeWorld(
  options: {
    answer?: (
      text: string,
      world: ReturnType<typeof fakeWorld>,
      memory: string[],
    ) => string | null | Promise<string | null>;
    long?: (text: string) => string | null;
    answerEdits?: boolean;
    /** A held run's status line shows only after this many thread reads (admission first). */
    statusAfterReads?: number;
    /** The answer's footer as Slack returns it; `✅ Done · *<model>*` by default. */
    footer?: (full: string, label: string) => string | undefined;
    /**
     * A broken thread command: answered as a request (`run`), without a
     * confirmation (`silent`), or confirmed without muting (`unmuted`).
     */
    commands?: 'run' | 'silent' | 'unmuted';
    /** A used-up budget that refuses without its notice (`silent`) or answers anyway (`ignored`). */
    budget?: 'silent' | 'ignored';
    /**
     * A broken `!fork`: no link-back, two link-backs, a second link-back
     * only after the next message (`late`), a root for another sender or
     * without the sender's bot (`botless`), or another fork's ID (`other`).
     */
    fork?: 'unlinked' | 'twice' | 'late' | 'foreign' | 'botless' | 'other';
    /** An edited or deleted `!fork` message answers (`answer`) or starts a run (`run`) in its new thread. */
    forkChanges?: 'answer' | 'run';
  } = {},
) {
  let seq = 0,
    reads = 0;
  const threads = new Map<string, Array<Record<string, unknown>>>();
  /** Threads `!mute` silenced; a mentioned request unmutes. */
  const muted = new Set<string>();
  const statusLines: Array<{ root: string; due: number; line: Record<string, unknown> }> = [];
  /** `!fork` link-backs that arrive with the next message. */
  const lateLinks: Array<() => void> = [];
  /** A `!fork` message's new thread, by the message. */
  const forkRoots = new Map<string, string>();
  const forkChanged = (ts: unknown) => {
    const forked = forkRoots.get(String(ts));
    if (!forked) return;
    if (options.forkChanges === 'answer')
      threads.get(forked)!.push({ ts: `${++seq}.7`, user: 'UAPP', text: 'x' });
    if (options.forkChanges === 'run')
      state.set(forked, { ...state.get(forked), runId: `run-${++seq}` });
  };
  // The app's thread memory: prompts and full answers as they were admitted.
  const memory = new Map<string, string[]>();
  const state = new Map<string, Record<string, unknown> | null>();
  const methods: string[] = [];
  const adminCalls: string[] = [];
  const files = new Map<string, Buffer>();
  const models: Record<string, string> = { fast: 'model-fast-1', deep: 'model-deep-2' };
  const settings = {
    enabled: true,
    model: null as string | null,
    prompt: 'Original channel prompt.' as string | null,
    /** As the settings API returns it: `"0.00"`, or null without a budget. */
    budget: null as string | null,
  };
  const effective = () => settings.model ?? 'fast';
  const world = {
    threads,
    memory,
    state,
    methods,
    adminCalls,
    settings,
    models,
    failRestore: false,
    admin: {
      unassign: async () => {},
      assign: async () => {},
      settings: async () => ({
        enabled: settings.enabled,
        model: settings.model,
        effectiveModel: effective(),
        effectiveLabel: effective(),
        keys: Object.keys(models),
        prompt: settings.prompt,
        budget: settings.budget,
        fingerprint: `fp-${adminCalls.length}`,
      }),
      setEnabled: async (enabled: boolean) => {
        adminCalls.push(`enabled ${enabled}`);
        settings.enabled = enabled;
      },
      setModel: async (key: string | null, fingerprint: string) => {
        expect(fingerprint).toMatch(/^fp-/);
        adminCalls.push(`model ${key}`);
        settings.model = key;
      },
      setPrompt: async (text: string | null) => {
        if (world.failRestore && text === 'Original channel prompt.') throw Error('down');
        adminCalls.push(`prompt ${text}`);
        settings.prompt = text;
      },
      setBudget: async (monthlyUsd: string | null) => {
        if (world.failRestore && monthlyUsd === null) throw Error('down');
        adminCalls.push(`budget ${monthlyUsd}`);
        settings.budget = monthlyUsd === null ? null : Number(monthlyUsd).toFixed(2);
      },
    },
    effective,
    slack: async (method: string, body: Record<string, unknown> = {}) => {
      methods.push(method);
      if (method === 'auth.test')
        return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
      if (method === 'conversations.replies') {
        reads += 1;
        for (const due of statusLines.filter((s) => s.due <= reads)) {
          threads.get(due.root)!.push(due.line);
          statusLines.splice(statusLines.indexOf(due), 1);
        }
        return { messages: threads.get(String(body.ts)) ?? [], response_metadata: {} };
      }
      if (method === 'files.info') {
        const bytes = files.get(String(body.file))!;
        return {
          file: {
            id: body.file,
            user: 'UAPP',
            name: 'answer.md',
            size: bytes.length,
            url_private_download: `https://files.slack.com/download/${body.file}`,
            shares: { private: { CTEST: [{ thread_ts: [...threads.keys()][0] }] } },
          },
        };
      }
      const find = () => {
        for (const [root, messages] of threads) {
          const index = messages.findIndex((m) => m.ts === body.ts);
          if (index >= 0) return { root, messages, index };
        }
        throw Error('missing message');
      };
      if (method === 'chat.update') {
        const { messages, index } = find();
        messages[index] = { ...messages[index], text: body.text, edited: { ts: 'e' } };
        if (options.answerEdits) messages.push({ ts: `${++seq}.7`, user: 'UAPP', text: 'x' });
        forkChanged(body.ts);
        return { ok: true, ts: body.ts };
      }
      if (method === 'chat.delete') {
        const { root, messages, index } = find();
        if (body.ts === root)
          messages[index] = { ts: root, subtype: 'tombstone', user: 'USLACKBOT' };
        else messages.splice(index, 1);
        forkChanged(body.ts);
        return { ok: true, ts: body.ts };
      }
      if (method !== 'chat.postMessage') throw Error(`unexpected ${method}`);
      lateLinks.splice(0).forEach((add) => add());
      const ts = `${++seq}.1`,
        root = String(body.thread_ts ?? ts),
        text = String(body.text);
      if (!threads.has(root)) threads.set(root, []);
      const messages = threads.get(root)!;
      messages.push({ ts, user: 'USENDER', bot_id: 'BSENDER', text });
      const rootDeleted = messages[0]?.subtype === 'tombstone';
      const refused = !settings.enabled || rootDeleted;
      if (!refused && settings.budget === '0.00' && options.budget !== 'ignored') {
        // A used-up budget: one public notice, no run.
        state.set(root, null);
        if (options.budget !== 'silent')
          messages.push({
            ts: `${++seq}.6`,
            user: 'UAPP',
            text: 'This channel has used its monthly budget. I can start new work again next month (UTC) or when an admin raises the budget.',
          });
        return { ts, channel: 'CTEST' };
      }
      if (refused) {
        // Inspection is refused under current authority.
        state.set(root, null);
        return { ts, channel: 'CTEST' };
      }
      if (text.includes('HOLD')) {
        state.set(root, { runId: `run-${seq}`, messageTs: ts, active: true, delivery: null });
        const line = {
          ts: `${seq}.3`,
          user: 'UAPP',
          text: 'Thinking…',
          metadata: { event_type: RUN_STATUS_TYPE, event_payload: { runId: `run-${seq}` } },
          blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: '_Thinking…_' }] }],
        };
        if (options.statusAfterReads)
          statusLines.push({ root, due: reads + options.statusAfterReads, line });
        else messages.push(line);
        return { ts, channel: 'CTEST' };
      }
      const prompt = text.replace('<@UAPP> ', '');
      const mentioned = text.startsWith('<@UAPP> ');
      const command =
        options.commands !== 'run' &&
        mentioned &&
        /^!(mute|unmute|restart)$/i.exec(prompt)?.[1]?.toLowerCase();
      if (command) {
        // The agent's thread command: a public confirmation, no run.
        if (command === 'mute' && options.commands !== 'unmuted') muted.add(root);
        if (command === 'unmute') muted.delete(root);
        const confirmation = {
          mute: ':mute: Muted in this thread by <@USENDER>. I reply again when someone mentions me here with a new request or sends `!unmute`.',
          unmute: ':loud_sound: Unmuted in this thread by <@USENDER>.',
          restart:
            ':arrows_counterclockwise: Restarted by <@USENDER>. My next reply starts a fresh conversation and rereads this thread.',
        }[command];
        if (options.commands !== 'silent')
          messages.push({ ts: `${++seq}.5`, user: 'UAPP', text: confirmation });
        return { ts, channel: 'CTEST' };
      }
      const fork = mentioned && /^!fork\s+(\S[\s\S]*)$/i.exec(prompt)?.[1];
      if (fork) {
        // The agent's `!fork`: a new top-level root for the sender, the answer
        // in its thread from the source thread's memory, and a link-back.
        const forkRoot = `${++seq}.000001`,
          forkId =
            options.fork === 'other'
              ? 'f'.repeat(32)
              : createHash('sha256')
                  .update(JSON.stringify(['fork', 'TTEST', `msg:CTEST:${ts}`]))
                  .digest('hex')
                  .slice(0, 32);
        const forked: Array<Record<string, unknown>> = [
          {
            ts: forkRoot,
            user: 'UAPP',
            text: `:twisted_rightwards_arrows: <@USENDER> continued a thread here:`,
            metadata: {
              event_type: 'support_agent_fork',
              event_payload: {
                forkId,
                requester: options.fork === 'foreign' ? 'UOTHER' : 'USENDER',
                ...(options.fork === 'botless' ? {} : { authorBotId: 'BSENDER' }),
              },
            },
          },
        ];
        threads.set(forkRoot, forked);
        forkRoots.set(ts, forkRoot);
        const remembered = memory.get(root) ?? [];
        const full = (await options.answer?.(fork, world, remembered)) ?? fork;
        memory.set(forkRoot, [...remembered, fork, full]);
        const op = `op-${++seq}`,
          reply = `${seq}.9`;
        state.set(forkRoot, {
          runId: `run-${seq}`,
          messageTs: forkRoot,
          active: false,
          answerFile: null,
          delivery: {
            operation_id: op,
            outcome: 'delivered',
            slack_ts: reply,
            sha256: hash(full),
            bytes: Buffer.byteLength(full),
          },
        });
        forked.push({
          ts: reply,
          user: 'UAPP',
          text: full,
          blocks: [
            { type: 'markdown', text: full },
            { type: 'context', elements: [{ type: 'mrkdwn', text: `✅ Done · *${effective()}*` }] },
          ],
          metadata: {
            event_type: 'support_agent_delivery',
            event_payload: { operation_id: op, answer: true },
          },
        });
        const link = {
          user: 'UAPP',
          text: `Continued in <https://example.slack.com/archives/CTEST/p${forkRoot.replace('.', '')}>.`,
          metadata: { event_type: 'support_agent_fork_link', event_payload: { forkId } },
        };
        if (options.fork !== 'unlinked') messages.push({ ts: `${++seq}.8`, ...link });
        if (options.fork === 'twice') messages.push({ ts: `${++seq}.8`, ...link });
        if (options.fork === 'late')
          lateLinks.push(() => messages.push({ ts: `${++seq}.8`, ...link }));
        return { ts, channel: 'CTEST' };
      }
      if (muted.has(root)) {
        if (!mentioned) return { ts, channel: 'CTEST' };
        muted.delete(root);
      }
      const remembered = memory.get(root) ?? [];
      const full =
        options.long?.(prompt) ?? (await options.answer?.(prompt, world, remembered)) ?? prompt;
      memory.set(root, [...remembered, prompt, full]);
      const op = `op-${++seq}`,
        reply = `${seq}.9`;
      let shown = full;
      let resultFiles;
      let answerFile = null;
      if (full.length > 12_000) {
        const split = splitLongAnswer(full)!;
        shown = longAnswerMessage(split.preview, true);
        files.set('F0ANSWER', Buffer.from(full));
        resultFiles = [{ id: 'F0ANSWER', sha256: hash(full) }];
        answerFile = { attached: true, fileId: 'F0ANSWER', sha256: hash(full) };
      }
      state.set(root, {
        runId: `run-${seq}`,
        messageTs: ts,
        active: false,
        answerFile,
        delivery: {
          operation_id: op,
          outcome: 'delivered',
          slack_ts: reply,
          sha256: hash(full),
          bytes: Buffer.byteLength(full),
        },
      });
      messages.push({
        ts: reply,
        user: 'UAPP',
        text: shown.slice(0, 3_900),
        blocks: [
          { type: 'markdown', text: shown },
          {
            type: 'context',
            elements: [
              {
                type: 'mrkdwn',
                text: options.footer?.(full, effective()) ?? `✅ Done · *${effective()}*`,
              },
            ],
          },
        ],
        metadata: {
          event_type: 'support_agent_delivery',
          event_payload: {
            operation_id: op,
            answer: true,
            ...(resultFiles ? { result_files: resultFiles } : {}),
          },
        },
      });
      return { ts, channel: 'CTEST' };
    },
    files: liveFileTransport('synthetic-sender', async (url: string | URL) => {
      const id = String(url).split('/').at(-1)!;
      return new Response(new Uint8Array(files.get(id)!));
    }),
  };
  return world;
}
/** The model stub's reply to the prompt after the thread's earlier turns. */
async function stubReply(prompt: string, world: ReturnType<typeof fakeWorld>, memory: string[]) {
  const outcome = await respond({
    model: world.models[world.effective()],
    system: world.settings.prompt ?? '',
    messages: [...memory, prompt].map((text, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: [{ type: 'text', text }],
    })),
  });
  return outcome.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}
const stubScenario = (name: string) =>
  JSON.parse(fs.readFileSync(`tests/live/scenarios/stub/${name}`, 'utf8'));

describe('stub-suite steps', () => {
  it('edits and deletes only the sender own messages, records snapshots and sees no run', async () => {
    const world = fakeWorld({ answer: stubReply });
    const value = stubScenario('message-lifecycle.json');
    expect(validateScenario(value)).toBe(value);
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await runScenario({
      scenario: value,
      slack: world.slack,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => world.state.get(root) ?? null,
    });
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual([
      'passed',
      'passed',
      'held',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
    ]);
    expect(a[1]).toMatchObject({
      change: 'edit',
      targetStep: 0,
      messageTs: a[0]!.messageTs,
      before: { sha256: hash('<@UAPP> STUB_REPLY lifecycle-root-answer') },
      after: { sha256: hash('<@UAPP> STUB_REPLY lifecycle-edited-answer') },
    });
    expect(a[3]).toMatchObject({ change: 'delete', targetStep: 2, after: { deleted: true } });
    expect(a[5]).toMatchObject({ change: 'delete', after: { deleted: true, tombstone: true } });
    expect(a[6]).toMatchObject({ refused: { ts: a[6]!.messageTs } });
    expect(world.methods.filter((m) => m === 'chat.update')).toHaveLength(1);
    expect(world.methods.filter((m) => m === 'chat.delete')).toHaveLength(2);
    // The app answering an edit fails the step.
    const answering = fakeWorld({ answer: stubReply, answerEdits: true });
    await expect(
      runScenario({
        scenario: { ...value, steps: value.steps.slice(0, 2) },
        slack: answering.slack,
        identity,
        report: { attempts: [] },
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => answering.state.get(root) ?? null,
      }),
    ).rejects.toThrow('changed_message_answered');
    const refused: Array<[Record<string, unknown>, string]> = [
      [
        { ...value, model: 'gateway', covers: ['x y z'], budget: { turns: 9, modelRequests: 9 } },
        'stub_suite_only_step',
      ],
      [{ ...value, steps: [value.steps[1]] }, 'invalid_native_scenario'],
      [
        { ...value, steps: [value.steps[0], { delete: { step: 0 }, edit: value.steps[1].edit }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [value.steps[0], { delete: { step: 0 } }, { delete: { step: 0 } }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [value.steps[0], { edit: { step: 0, prompt: '<@U1> x' } }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [value.steps[0], { delete: { step: 0 }, settleSeconds: 999 }] },
        'invalid_native_scenario',
      ],
      [
        { ...value, steps: [value.steps[2], { prompt: 'x', contains: ['x'] }] },
        'invalid_native_scenario',
      ],
      [{ ...value, isolation: { delete: { step: 0 } } }, 'invalid_native_scenario'],
      [
        { ...value, steps: [{ prompt: 'x', refused: true, contains: [] }] },
        'invalid_native_scenario',
      ],
    ];
    for (const [bad, code] of refused)
      expect(() => validateScenario(bad), JSON.stringify(bad)).toThrow(exactly(code));
  });

  it("deletes a held request only once its run's status line shows", async () => {
    // T4 regression (stub suite, message-lifecycle.json step 3): the held
    // run was admitted, the driver took its thread snapshot and deleted the
    // message, and only then did the run's status line appear; the delete's
    // watch took it for an answer (changed_message_answered).
    const world = fakeWorld({
      answer: (p) => p.replace('reply ', '') + '-answer',
      statusAfterReads: 2,
    });
    const value = {
      name: 'late-status',
      model: 'stub',
      steps: [
        { prompt: 'reply root', contains: ['root-answer'] },
        { prompt: 'HOLD reply held', wait: false, excludes: ['held-answer'] },
        { delete: { step: 1 }, settleSeconds: 6, excludes: ['held-answer'] },
      ],
      isolation: { prompt: 'reply iso', contains: ['iso-answer'] },
    };
    expect(validateScenario(value)).toBe(value);
    const report: { attempts: Array<Record<string, unknown>>; unexpectedAppMessage?: unknown } = {
      attempts: [],
    };
    await runScenario({
      scenario: value,
      slack: world.slack,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => world.state.get(root) ?? null,
    });
    const held = report.attempts[1]!;
    expect(held).toMatchObject({ state: 'held', statusLine: { ts: expect.any(String) } });
    expect(Number((held.statusLine as { ts: string }).ts)).toBeGreaterThan(Number(held.messageTs));
    expect(report.attempts[2]).toMatchObject({ change: 'delete', state: 'passed' });
    expect(report.unexpectedAppMessage).toBeUndefined();

    // An app message after the delete still fails the step, and the report
    // says what it was without its text.
    const late = fakeWorld({ answer: (p) => p.replace('reply ', '') + '-answer' });
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      const result = await late.slack(method, body);
      if (method === 'chat.delete')
        [...late.threads.values()][0]!.push({
          ts: '99.9',
          user: 'UAPP',
          text: 'held-answer',
          blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'held-answer' }] }],
        });
      return result;
    };
    const failed: { attempts: Array<Record<string, unknown>>; unexpectedAppMessage?: unknown } = {
      attempts: [],
    };
    await expect(
      runScenario({
        scenario: value,
        slack,
        identity,
        report: failed,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => late.state.get(root) ?? null,
      }),
    ).rejects.toThrow('changed_message_answered');
    expect(failed.unexpectedAppMessage).toEqual({
      ts: '99.9',
      sha256: hash('held-answer'),
      bytes: 11,
      statusLine: false,
    });
  });

  it('fails a held step whose run never shows its status line before the delete', async () => {
    const world = fakeWorld({ answer: (p) => p + '-answer', statusAfterReads: 1e6 });
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await expect(
        runScenario({
          scenario: {
            name: 'no-status',
            model: 'stub',
            steps: [
              { prompt: 'HOLD reply held', wait: false },
              { delete: { step: 0 }, settleSeconds: 6 },
            ],
            isolation: { prompt: 'reply iso', contains: ['reply iso-answer'] },
          },
          slack: world.slack,
          identity,
          report: { attempts: [] },
          save: () => {},
          delay: async (ms: number) => {
            now += ms;
          },
          inspect: async (root: string) => world.state.get(root) ?? null,
        }),
      ).rejects.toThrow('held_run_status_not_shown');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses to change a message the sender did not post', async () => {
    const world = fakeWorld({ answer: (p) => p + '-answer' });
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      const result = await world.slack(method, body);
      if (method === 'conversations.replies')
        return {
          ...result,
          messages: (result.messages as Array<Record<string, unknown>>).map((m) =>
            m.user === 'USENDER' ? { ...m, user: 'UHUMAN' } : m,
          ),
        };
      return result;
    };
    await expect(
      runScenario({
        scenario: {
          name: 'x',
          model: 'stub',
          steps: [{ prompt: 'a', contains: ['a-answer'] }, { delete: { step: 0 } }],
          isolation: { prompt: 'b', contains: ['b'] },
        },
        slack,
        identity,
        report: { attempts: [] },
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      }),
    ).rejects.toThrow('message_change_not_own');
    expect(world.methods).not.toContain('chat.delete');
  });

  it('runs the shipped thread commands scenario: confirmations without a run, a silent muted reply', async () => {
    const value = validateScenario(stubScenario('thread-commands.json'));
    const run = (world: ReturnType<typeof fakeWorld>, report = { attempts: [] as unknown[] }) =>
      runScenario({
        scenario: value,
        slack: world.slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      });
    const world = fakeWorld({ answer: stubReply });
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await run(world, report);
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual(Array(8).fill('passed'));
    expect(a[1]).toMatchObject({ command: { ts: expect.any(String), sha256: expect.any(String) } });
    expect(a[1]!.runId).toBeUndefined();
    expect(a[2]).toMatchObject({ refused: { ts: a[2]!.messageTs } });
    expect(a[5]).toMatchObject({ command: {} });
    expect(a.filter((x) => x.answer)).toHaveLength(5);
    // A command answered as a request, one without a confirmation, and a mute
    // that does not silence the thread each fail.
    await expect(run(fakeWorld({ answer: stubReply, commands: 'run' }))).rejects.toThrow(
      'command_started_run',
    );
    await expect(run(fakeWorld({ answer: stubReply, commands: 'silent' }))).rejects.toThrow(
      'command_confirmation_missing',
    );
    await expect(run(fakeWorld({ answer: stubReply, commands: 'unmuted' }))).rejects.toThrow(
      /refused_request_(started_run|answered)/,
    );
  });

  it('accepts a thread command step only as a mentioned command in an existing thread', () => {
    const value = stubScenario('thread-commands.json');
    const [first, command] = value.steps;
    for (const steps of [
      [command, first],
      [first, { ...command, mention: false }],
      [first, { ...command, prompt: '!config' }],
      [first, { ...command, prompt: '!mute now' }],
      [first, { ...command, command: 'yes' }],
      [first, { ...command, contains: undefined }],
      [first, { ...command, working: true }],
      [first, { ...command, refused: true, contains: undefined }],
    ])
      expect(() => validateScenario({ ...value, steps }), JSON.stringify(steps)).toThrow(
        exactly('invalid_native_scenario'),
      );
    expect(() => validateScenario({ ...value, isolation: command })).toThrow(
      exactly('invalid_native_scenario'),
    );
  });

  it('runs the shipped fork scenario: the answer and later steps in the linked new thread', async () => {
    const value = validateScenario(stubScenario('fork.json'));
    const run = (world: ReturnType<typeof fakeWorld>, report = { attempts: [] as unknown[] }) =>
      runScenario({
        scenario: value,
        slack: world.slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      });
    const world = fakeWorld({ answer: stubReply });
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await run(world, report);
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual(Array(4).fill('passed'));
    const fork = a[1]!.fork as { rootTs: string; linkTs: string; forkId: string };
    expect(a[1]).toMatchObject({ sourceRootTs: a[0]!.rootTs, rootTs: fork.rootTs });
    expect(fork.rootTs).not.toBe(a[0]!.rootTs);
    // The `!fork` message stays in the source thread; the answer is in the new one.
    expect(world.threads.get(String(a[0]!.rootTs))!.map((m) => m.ts)).toContain(a[1]!.messageTs);
    expect(world.threads.get(fork.rootTs)!.at(-1)!.text).toContain('forked follow-up');
    expect(a[2]!.rootTs).toBe(fork.rootTs);
    // A retained run stays in the new thread and passes again without a send.
    const posts = world.methods.filter((m) => m === 'chat.postMessage').length;
    await run(world, report);
    expect(world.methods.filter((m) => m === 'chat.postMessage').length).toBe(posts);
    // A retained report whose fork step holds another fork's coherent pair
    // (its own root and link-back, from another `!fork` message) fails.
    const other: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await run(world, other);
    const swapped = structuredClone(report);
    const foreign = other.attempts[1]!.fork as typeof fork;
    expect(foreign.forkId).not.toBe(fork.forkId);
    const own = swapped.attempts[1]!;
    swapped.attempts[1] = {
      ...structuredClone(other.attempts[1]!),
      messageTs: own.messageTs,
      sourceRootTs: own.sourceRootTs,
    };
    await expect(run(world, swapped)).rejects.toThrow('fork_identity_mismatch');
    // No link-back, two link-backs, or a root for another sender each fail.
    await expect(run(fakeWorld({ answer: stubReply, fork: 'unlinked' }))).rejects.toThrow(
      'fork_link_missing',
    );
    await expect(run(fakeWorld({ answer: stubReply, fork: 'twice' }))).rejects.toThrow(
      'fork_linked_twice',
    );
    // A second link-back that arrives later fails at completion.
    await expect(run(fakeWorld({ answer: stubReply, fork: 'late' }))).rejects.toThrow(
      'fork_linked_twice',
    );
    for (const broken of ['foreign', 'botless'] as const)
      await expect(run(fakeWorld({ answer: stubReply, fork: broken }))).rejects.toThrow(
        'fork_root_mismatch',
      );
    // A link-back for another fork than this `!fork` message's is none of its own.
    await expect(run(fakeWorld({ answer: stubReply, fork: 'other' }))).rejects.toThrow(
      'fork_link_missing',
    );
  });

  it('edits and deletes a `!fork` message in its source thread and stays in the new one', async () => {
    const value = stubScenario('fork.json');
    const [first, forkStep, later] = value.steps;
    const scenario = validateScenario({
      ...value,
      steps: [
        first,
        forkStep,
        { edit: { step: 1, prompt: '!fork STUB_REPLY changed' }, settleSeconds: 6 },
        later,
        { delete: { step: 1 }, settleSeconds: 6 },
      ],
    });
    const world = fakeWorld({ answer: stubReply });
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await runScenario({
      scenario,
      slack: world.slack,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => world.state.get(root) ?? null,
    });
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual(Array(6).fill('passed'));
    const source = String(a[0]!.rootTs);
    const destination = (a[1]!.fork as { rootTs: string }).rootTs;
    for (const change of [a[2]!, a[4]!])
      expect(change).toMatchObject({
        rootTs: destination,
        sourceRootTs: source,
        messageTs: a[1]!.messageTs,
      });
    expect(a[2]).toMatchObject({ change: 'edit', after: { sha256: expect.any(String) } });
    expect(a[4]).toMatchObject({ change: 'delete', after: { deleted: true, tombstone: false } });
    // The step after the edit runs in the new thread.
    expect(a[3]!.rootTs).toBe(destination);
    expect(world.threads.get(destination)!.at(-1)!.text).toContain('forked follow-up');
    expect(world.threads.get(source)!.map((m) => m.ts)).not.toContain(a[1]!.messageTs);
    // An ordinary message's change keeps its own thread.
    const plain = validateScenario({
      ...value,
      steps: [first, { delete: { step: 0 }, settleSeconds: 6 }],
    });
    const plainReport: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    const plainWorld = fakeWorld({ answer: stubReply });
    await runScenario({
      scenario: plain,
      slack: plainWorld.slack,
      identity,
      report: plainReport,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => plainWorld.state.get(root) ?? null,
    });
    expect(plainReport.attempts[1]).toMatchObject({
      change: 'delete',
      rootTs: plainReport.attempts[0]!.rootTs,
    });
    expect(plainReport.attempts[1]).not.toHaveProperty('sourceRootTs');
  });

  it('keeps the active new thread after changing a message of the source thread', async () => {
    const value = stubScenario('fork.json');
    const [first, forkStep, later] = value.steps;
    const scenario = validateScenario({
      ...value,
      steps: [
        first,
        forkStep,
        { edit: { step: 0, prompt: 'STUB_REPLY noted amber-quay-582 again' }, settleSeconds: 6 },
        later,
      ],
    });
    const world = fakeWorld({ answer: stubReply });
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    const run = () =>
      runScenario({
        scenario,
        slack: world.slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      });
    await run();
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual(Array(5).fill('passed'));
    const source = String(a[0]!.rootTs);
    const destination = (a[1]!.fork as { rootTs: string }).rootTs;
    expect(a[2]).toMatchObject({
      change: 'edit',
      rootTs: destination,
      sourceRootTs: source,
      messageTs: a[0]!.messageTs,
    });
    expect(world.threads.get(source)!.find((m) => m.ts === a[0]!.messageTs)!.edited).toBeTruthy();
    expect(a[3]!.rootTs).toBe(destination);
    expect(world.threads.get(destination)!.at(-1)!.text).toContain('forked follow-up');
    // Replayed from the report: the same thread, nothing sent or changed again.
    const sent = world.methods.filter((m) => m === 'chat.postMessage' || m === 'chat.update');
    await run();
    expect(world.methods.filter((m) => m === 'chat.postMessage' || m === 'chat.update')).toEqual(
      sent,
    );
    expect(a[3]!.rootTs).toBe(destination);
  });

  it('fails a `!fork` message change that answers or starts a run in the new thread', async () => {
    const value = stubScenario('fork.json');
    const [first, forkStep] = value.steps;
    for (const kind of ['edit', 'delete'] as const)
      for (const [forkChanges, code] of [
        ['answer', 'changed_message_answered'],
        ['run', 'changed_message_started_run'],
      ] as const) {
        const scenario = validateScenario({
          ...value,
          steps: [
            first,
            forkStep,
            kind === 'edit'
              ? { edit: { step: 1, prompt: '!fork STUB_REPLY changed' }, settleSeconds: 6 }
              : { delete: { step: 1 }, settleSeconds: 6 },
          ],
        });
        const world = fakeWorld({ answer: stubReply, forkChanges });
        await expect(
          runScenario({
            scenario,
            slack: world.slack,
            identity,
            report: { attempts: [] },
            save: () => {},
            delay: async () => {},
            inspect: async (root: string) => world.state.get(root) ?? null,
          }),
          `${kind} ${forkChanges}`,
        ).rejects.toThrow(code);
      }
  });

  it('accepts a fork step only as a mentioned `!fork <prompt>` in an existing thread', () => {
    const value = stubScenario('fork.json');
    const [first, fork] = value.steps;
    for (const steps of [
      [{ ...fork }],
      [first, { ...fork, prompt: '!fork' }],
      [first, { ...fork, prompt: 'STUB_REPLY x' }],
      [first, { ...fork, fork: 'yes' }],
      [first, { ...fork, mention: false }],
      [first, { ...fork, contains: undefined }],
      [first, { ...fork, command: true }],
      [first, { ...fork, wait: false }],
    ])
      expect(() => validateScenario({ ...value, steps }), JSON.stringify(steps)).toThrow(
        exactly('invalid_native_scenario'),
      );
    expect(() => validateScenario({ ...value, isolation: fork })).toThrow(
      exactly('invalid_native_scenario'),
    );
  });

  it('runs the shipped budget scenario: one public notice under a used-up budget, then restored', async () => {
    const value = validateScenario(stubScenario('budget.json'));
    const run = (world: ReturnType<typeof fakeWorld>, report = { attempts: [] as unknown[] }) =>
      runScenario({
        scenario: value,
        slack: world.slack,
        identity,
        report,
        save: () => {},
        admin: world.admin,
        models: world.models,
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      });
    const world = fakeWorld({ answer: stubReply });
    const report: {
      attempts: Array<Record<string, unknown>>;
      channelSettings?: Record<string, unknown>;
    } = { attempts: [] };
    await run(world, report);
    expect(world.adminCalls).toEqual(['budget 0', 'budget null']);
    expect(report.attempts.map((x) => x.state)).toEqual(Array(4).fill('passed'));
    expect(report.attempts[1]).toMatchObject({
      refused: { notice: { ts: expect.any(String), sha256: expect.any(String) } },
    });
    expect(report.channelSettings).toMatchObject({ restored: true });
    expect(world.settings.budget).toBeNull();
    // No notice, or an answer despite the budget, fails; the budget is still restored.
    const silent = fakeWorld({ answer: stubReply, budget: 'silent' });
    await expect(run(silent)).rejects.toThrow('refusal_notice_confirmation_missing');
    expect(silent.settings.budget).toBeNull();
    await expect(run(fakeWorld({ answer: stubReply, budget: 'ignored' }))).rejects.toThrow(
      /refusal_notice_(started_run|confirmed_twice|confirmation_mismatch)/,
    );
    // An unconfirmed restore names the budget to restore by hand.
    const stuck = fakeWorld({ answer: stubReply });
    stuck.failRestore = true;
    const unconfirmed: { attempts: unknown[]; channelSettings?: Record<string, unknown> } = {
      attempts: [],
    };
    await expect(run(stuck, unconfirmed)).rejects.toThrow('channel_settings_restore_unconfirmed');
    expect(unconfirmed.channelSettings).toMatchObject({ restoreByHand: { budget: null } });
    for (const budget of ['5', 0, 'none'])
      expect(() =>
        validateScenario({
          ...value,
          steps: [{ ...value.steps[1], channelSettings: { budget } }],
        }),
      ).toThrow(exactly('invalid_native_scenario'));
    expect(() =>
      validateScenario({ ...value, steps: [{ ...value.steps[1], contains: [] }] }),
    ).toThrow(exactly('invalid_native_scenario'));
  });

  it('runs the shipped channel settings scenario and restores the exact prior state', async () => {
    const world = fakeWorld({ answer: stubReply });
    const value = validateScenario(stubScenario('channel-settings.json'));
    const original = await world.admin.settings();
    const report: {
      attempts: Array<Record<string, unknown>>;
      channelSettings?: Record<string, unknown>;
    } = { attempts: [] };
    await runScenario({
      scenario: value,
      slack: world.slack,
      identity,
      report,
      save: () => {},
      admin: world.admin,
      models: world.models,
      delay: async () => {},
      inspect: async (root: string) => world.state.get(root) ?? null,
    });
    expect(world.adminCalls).toEqual([
      'enabled false',
      'enabled true',
      'model deep',
      'prompt Live stub scenario channel prompt STUB-PROMPT-7f3a.',
      'model null',
      'prompt Original channel prompt.',
    ]);
    const answers = report.attempts.map((x) => x.answer as { footer?: string } | undefined);
    expect(answers[2]?.footer).toContain('· *deep*');
    expect(report.attempts[1]).toMatchObject({ state: 'passed', refused: {} });
    expect(report.channelSettings).toMatchObject({ original, restored: true });
    expect(await world.admin.settings()).toMatchObject({
      enabled: true,
      model: null,
      prompt: 'Original channel prompt.',
    });
    // A failure after a change still restores; the run reports the failure.
    const failing = fakeWorld({
      answer: async (p, w, m) => (await stubReply(p, w, m)).replace('deep-2', 'wrong'),
    });
    const failed: { attempts: unknown[]; channelSettings?: Record<string, unknown> } = {
      attempts: [],
    };
    await expect(
      runScenario({
        scenario: value,
        slack: failing.slack,
        identity,
        report: failed,
        save: () => {},
        admin: failing.admin,
        models: failing.models,
        delay: async () => {},
        inspect: async (root: string) => failing.state.get(root) ?? null,
      }),
    ).rejects.toThrow('expected_answer_fact_missing');
    expect(failed.channelSettings).toMatchObject({ restored: true });
    expect(failing.settings).toMatchObject({ model: null, prompt: 'Original channel prompt.' });
    // An unconfirmed restore fails the run and names the original values.
    const stuck = fakeWorld({ answer: stubReply });
    stuck.failRestore = true;
    const unconfirmed: { attempts: unknown[]; channelSettings?: Record<string, unknown> } = {
      attempts: [],
    };
    await expect(
      runScenario({
        scenario: value,
        slack: stuck.slack,
        identity,
        report: unconfirmed,
        save: () => {},
        admin: stuck.admin,
        models: stuck.models,
        delay: async () => {},
        inspect: async (root: string) => stuck.state.get(root) ?? null,
      }),
    ).rejects.toThrow('channel_settings_restore_unconfirmed');
    expect(unconfirmed.channelSettings).toMatchObject({
      restored: false,
      restoreByHand: { prompt: 'Original channel prompt.', model: null, enabled: true },
    });
    // A single model key cannot prove a model change.
    const single = fakeWorld({ answer: stubReply });
    delete (single.models as Record<string, string>).deep;
    await expect(
      runScenario({
        scenario: value,
        slack: single.slack,
        identity,
        report: { attempts: [] },
        save: () => {},
        admin: single.admin,
        models: single.models,
        delay: async () => {},
        inspect: async (root: string) => single.state.get(root) ?? null,
      }),
    ).rejects.toThrow('alternate_model_required');
    const refused: Array<[Record<string, unknown>, string]> = [
      [
        { ...value, model: 'gateway', covers: ['x y z'], budget: { turns: 9, modelRequests: 9 } },
        'stub_suite_only_step',
      ],
      ...[{ enabled: true }, { model: 'deep' }, { prompt: '<@U1>' }, {}].map(
        (channelSettings): [Record<string, unknown>, string] => [
          { ...value, steps: [{ ...value.steps[1], channelSettings }] },
          'invalid_native_scenario',
        ],
      ),
      [
        { ...value, isolation: { ...value.isolation, channelSettings: { enabled: false } } },
        'invalid_native_scenario',
      ],
    ];
    for (const [bad, code] of refused)
      expect(() => validateScenario(bad), JSON.stringify(bad)).toThrow(exactly(code));
    await expect(
      liveRunScenario({
        scenario: value,
        slack: world.slack,
        identity,
        report: { attempts: [] },
        save: () => {},
      }),
    ).rejects.toThrow('missing_E2E_ADMIN_TOKEN');
  });

  it('requires the Stopped footer exactly on a step that expects it', async () => {
    const notice = 'I stopped before writing an answer.';
    const answer = (p: string, w: ReturnType<typeof fakeWorld>, m: string[]) =>
      p === 'STUB_SILENT' ? notice : stubReply(p, w, m);
    const run = async (stopped: boolean, footer: string) => {
      const world = fakeWorld({
        answer,
        footer: (full, label) => (full === notice ? `${footer} · *${label}*` : undefined),
      });
      const step = { prompt: 'STUB_SILENT', contains: ['I stopped before writing an answer'] };
      const value = validateScenario({
        ...stubScenario('no-answer.json'),
        steps: [stopped ? { ...step, stopped: true } : step],
      });
      const report: { attempts: Array<{ answer?: Record<string, unknown> }> } = { attempts: [] };
      await runScenario({
        scenario: value,
        slack: world.slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => world.state.get(root) ?? null,
      });
      return report.attempts[0]!.answer;
    };
    // Slack returns the emoji as its shortcode.
    expect(await run(true, ':warning: Stopped')).toMatchObject({
      footer: '⚠️ Stopped · *fast*',
    });
    await expect(run(false, ':warning: Stopped')).rejects.toThrow('answer_footer_stopped_mismatch');
    await expect(run(true, ':white_check_mark: Done')).rejects.toThrow(
      'answer_footer_stopped_mismatch',
    );
  });

  it('checks a long answer preview, downloads answer.md and recalls past the limit', async () => {
    const long = (p: string) => (p === 'STUB_LONG 16000' ? longText(16000) : null);
    const world = fakeWorld({ long, answer: stubReply });
    const value = validateScenario(stubScenario('long-reply.json'));
    const report: { attempts: Array<{ answer?: Record<string, unknown> }> } = { attempts: [] };
    await runScenario({
      scenario: value,
      slack: world.slack,
      files: world.files,
      identity,
      report,
      save: () => {},
      delay: async () => {},
      inspect: async (root: string) => world.state.get(root) ?? null,
    });
    expect(report.attempts[0]!.answer).toMatchObject({
      file: { fileId: 'F0ANSWER', sha256: hash(longText(16000)) },
      footer: '✅ Done · *fast*',
      long: { previewChars: expect.any(Number) },
    });
    expect(report.attempts[0]!.answer).not.toHaveProperty('preview');
    // Changed bytes, a missing file and a preview past the limit all fail.
    const bad = fakeWorld({ long, answer: stubReply });
    const transport = liveFileTransport('synthetic-sender', async () => new Response('changed'));
    await expect(
      runScenario({
        scenario: value,
        slack: bad.slack,
        files: transport,
        identity,
        report: { attempts: [] },
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => bad.state.get(root) ?? null,
      }),
    ).rejects.toThrow(/answer_file_(size|bytes)_mismatch/);
    const message = (prefix: string, files?: unknown) => ({
      ts: '1.9',
      user: 'UAPP',
      blocks: [{ type: 'markdown', text: `${prefix}Line 00001 of the long stub answer.` }],
      metadata: {
        event_type: 'support_agent_delivery',
        event_payload: {
          operation_id: 'op',
          answer: true,
          ...(files ? { result_files: files } : {}),
        },
      },
    });
    const inspection = {
      delivery: {
        operation_id: 'op',
        outcome: 'delivered',
        slack_ts: '1.9',
        sha256: 'a'.repeat(64),
        bytes: 9,
      },
      answerFile: { attached: true, fileId: 'F0ANSWER', sha256: 'a'.repeat(64) },
    };
    const files = [{ id: 'F0ANSWER', sha256: 'a'.repeat(64) }];
    expect(() =>
      assertAnswer([message('x ')], inspection, 'UAPP', { contains: [], longAnswer: {} }),
    ).toThrow('answer_file_not_attached');
    expect(() =>
      assertAnswer([message('x ', files)], inspection, 'UAPP', { contains: [] }),
    ).toThrow('unexpected_answer_file');
    expect(() =>
      assertAnswer([message('x ', files)], { ...inspection, answerFile: null }, 'UAPP', {
        contains: [],
        longAnswer: {},
      }),
    ).toThrow('answer_file_identity_mismatch');
    expect(() =>
      assertAnswer([message('x ', files)], inspection, 'UAPP', {
        contains: [],
        longAnswer: { previewExcludes: ['Line 00001'] },
      }),
    ).toThrow('forbidden_preview_fact_present');
    const full = longText(16000);
    const answer = { preview: `Notice without the file name.\n\n${full.slice(0, 2000)}` };
    expect(() => assertLongAnswer(answer, full, { contains: [] })).toThrow(
      'answer_preview_mismatch',
    );
    expect(() =>
      assertLongAnswer({ preview: longAnswerMessage(full.slice(5, 2000), true) }, full, {
        contains: [],
      }),
    ).toThrow('answer_preview_mismatch');
    expect(
      assertLongAnswer({ preview: longAnswerMessage(full.slice(0, 2000), true) }, full, {
        contains: ['STUB_LONG_END 16000'],
      }),
    ).toMatchObject({ previewChars: expect.any(Number) });
  });
});

/** A synthetic settings service: the channel's assignment and the workspace's
 * existing instances. It never holds or returns a credential. */
function fakeTools(
  initial: Record<string, string>,
  instances: Array<{ id: string; kind: string; host?: string; ready: boolean }>,
) {
  const assignment: Record<string, string> = { ...initial };
  const calls: string[] = [];
  const admin = {
    failAssign: false,
    assignment: async () =>
      Object.fromEntries(
        Object.entries(assignment).map(([kind, id]) => [
          kind,
          {
            instanceId: id,
            label: `label ${id}`,
            ready: instances.find((i) => i.id === id)?.ready ?? false,
          },
        ]),
      ),
    instances: async () => instances.map((i) => ({ host: null, label: i.id, ...i })),
    assign: async (kind: string, id: string) => {
      if (admin.failAssign) throw Error('settings service down');
      calls.push(`assign ${kind} ${id}`);
      assignment[kind] = id;
    },
    unassign: async (kind: string) => {
      calls.push(`unassign ${kind}`);
      delete assignment[kind];
    },
  };
  return { admin, assignment, calls };
}
/** A synthetic app that answers each mention with `reply(text, tools)`. */
function answeringApp(reply: (text: string) => string) {
  let seq = 0;
  const state = new Map<string, Record<string, unknown>>();
  const threads = new Map<string, Array<Record<string, unknown>>>();
  const posted: string[] = [];
  const slack = async (method: string, body: Record<string, unknown> = {}) => {
    if (method === 'auth.test') return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
    if (method === 'conversations.replies')
      return { messages: threads.get(String(body.ts)) ?? [], response_metadata: {} };
    if (method !== 'chat.postMessage') throw Error(`unexpected ${method}`);
    const ts = `${++seq}.1`,
      root = String(body.thread_ts ?? ts),
      text = String(body.text);
    posted.push(text);
    const answer = reply(text);
    const op = `op-${seq}`;
    state.set(root, {
      runId: `run-${seq}`,
      messageTs: ts,
      active: false,
      delivery: {
        operation_id: op,
        outcome: 'delivered',
        slack_ts: `${seq}.9`,
        sha256: hash(answer),
        bytes: Buffer.byteLength(answer),
      },
    });
    threads.set(root, [
      ...(threads.get(root) ?? []),
      { ts, user: 'USENDER', text },
      {
        ts: `${seq}.9`,
        user: 'UAPP',
        text: answer,
        metadata: {
          event_type: 'support_agent_delivery',
          event_payload: { operation_id: op, answer: true },
        },
      },
    ]);
    return { ts, channel: 'CTEST' };
  };
  return { slack, posted, inspect: async (root: string) => state.get(root) ?? null };
}
describe('driver-managed tools, tool scopes and the model mode switch', () => {
  const answer = (text: string) => (text.includes('isolated') ? 'empty' : 'alpha');
  const gitlabInstances = [
    { id: 'ti_gitlab', kind: 'gitlab', host: 'gitlab.test.invalid', ready: true },
    { id: 'ti_search', kind: 'webSearch', ready: true },
    { id: 'ti_jira', kind: 'atlassian', ready: false },
  ];

  it('derives each shipped scenario needed tools and picks exactly one ready instance per kind', () => {
    const needs = (file: string) =>
      neededTools(JSON.parse(fs.readFileSync(`tests/live/scenarios/${file}`, 'utf8')));
    expect(needs('answer-continuity.json')).toEqual([]);
    expect(needs('stub/channel-settings.json')).toEqual([]);
    expect(needs('gitlab-discovery.json')).toEqual(['gitlab']);
    expect(needs('web-search.json')).toEqual(['gitlab', 'webSearch']);
    expect(needs('web-fetch.json')).toEqual(['gitlab', 'webFetch']);
    expect(needs('opsgenie.json')).toEqual(['opsgenie']);
    expect(needs('service-tools.json')).toEqual([
      'atlassian',
      'datadog',
      'cloudflare',
      'slack',
      'codeMode',
    ]);
    const two = [
      ...gitlabInstances,
      { id: 'ti_other', kind: 'gitlab', host: 'gitlab.other.invalid', ready: true },
      { id: 'ti_search2', kind: 'webSearch', ready: true },
    ];
    // GitLab: the instance on the scenario's host.
    expect(toolTarget(['gitlab'], two, {}, 'gitlab.test.invalid')).toEqual({
      gitlab: 'ti_gitlab',
    });
    expect(() => toolTarget(['gitlab'], two, {}, 'gitlab.none.invalid')).toThrow(
      'ready_gitlab_instance_required',
    );
    expect(() => toolTarget(['gitlab'], two, {}, null)).toThrow('ambiguous_gitlab_instance');
    // Not ready counts as missing; two ready ones are ambiguous unless the
    // channel already has one of them.
    expect(() => toolTarget(['atlassian'], two, {}, null)).toThrow(
      'ready_atlassian_instance_required',
    );
    expect(() => toolTarget(['webSearch'], two, {}, null)).toThrow('ambiguous_webSearch_instance');
    expect(
      toolTarget(['webSearch'], two, { webSearch: { instanceId: 'ti_search2' } }, null),
    ).toEqual({ webSearch: 'ti_search2' });
    expect(toolTarget([], two, { gitlab: { instanceId: 'ti_gitlab' } }, null)).toEqual({});
    expect(
      toolTarget(
        ['opsgenie'],
        [...two, { id: 'ti_opsgenie', kind: 'opsgenie', ready: true }],
        {},
        null,
      ),
    ).toEqual({ opsgenie: 'ti_opsgenie' });
  });

  it('unassigns every tool for an answer scenario and restores the exact original', async () => {
    const original = {
      gitlab: 'ti_gitlab',
      atlassian: 'ti_jira',
      codeMode: 'ti_code',
    };
    const tools = fakeTools(original, gitlabInstances);
    const app = answeringApp(answer);
    const report: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
    let duringRun: Record<string, string> | undefined;
    await runScenario({
      scenario,
      slack: async (method: string, body?: Record<string, unknown>) => {
        if (method === 'chat.postMessage') duringRun ??= { ...tools.assignment };
        return app.slack(method, body);
      },
      // The channel as it is would block: the identity read saw tools.
      identity: { ...identity, assignedTools: 3, readyKinds: ['gitlab'] },
      report,
      save: () => {},
      admin: tools.admin,
      manageTools: true,
      delay: async () => {},
      inspect: app.inspect,
    });
    expect(duringRun).toEqual({});
    expect(tools.calls).toEqual([
      'unassign gitlab',
      'unassign atlassian',
      'unassign codeMode',
      'assign gitlab ti_gitlab',
      'assign atlassian ti_jira',
      'assign codeMode ti_code',
    ]);
    expect(tools.assignment).toEqual(original);
    expect(report.toolAssignment).toMatchObject({
      needs: [],
      target: {},
      applied: {},
      state: 'applied',
      original: {
        gitlab: { instanceId: 'ti_gitlab', ready: true },
        atlassian: { instanceId: 'ti_jira', ready: false },
      },
      restored: true,
      restoredState: { gitlab: { instanceId: 'ti_gitlab' }, atlassian: { instanceId: 'ti_jira' } },
    });
    expect(JSON.stringify(report)).not.toMatch(/credential|token|secret/i);
  });

  it('assigns the needed instances and restores after a failure', async () => {
    const tools = fakeTools({ webSearch: 'ti_search' }, gitlabInstances);
    // A gateway tool scenario: the stub suite takes no tools.
    const value = validateScenario({
      ...scenario,
      name: 'gitlab reads',
      mode: 'tools',
      requires: ['gitlab'],
      isolation: undefined,
      steps: [
        { prompt: 'read the project', contains: ['42'], discovery: true },
        { prompt: 'read it again', contains: ['42'], discovery: true },
      ],
    });
    const app = answeringApp(() => (tools.assignment.gitlab ? 'project 42' : 'no GitLab'));
    const seen: Array<Record<string, string>> = [];
    const report: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
    await runScenario({
      scenario: value,
      slack: async (method: string, body?: Record<string, unknown>) => {
        if (method === 'chat.postMessage') seen.push({ ...tools.assignment });
        return app.slack(method, body);
      },
      identity: { ...identity, assignedTools: 1, readyKinds: ['webSearch'] },
      report,
      save: () => {},
      admin: tools.admin,
      manageTools: true,
      gitlabHost: 'gitlab.test.invalid',
      delay: async () => {},
      inspect: app.inspect,
    });
    // GitLab only: the web search instance is unassigned for the scenario.
    expect(seen).toEqual([{ gitlab: 'ti_gitlab' }, { gitlab: 'ti_gitlab' }]);
    expect(tools.assignment).toEqual({ webSearch: 'ti_search' });
    expect(report.toolAssignment).toMatchObject({
      target: { gitlab: 'ti_gitlab' },
      restored: true,
    });
    // A failing step still restores the original assignment.
    const failing = answeringApp(() => 'no GitLab');
    const failed: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
    await expect(
      runScenario({
        scenario: value,
        slack: failing.slack,
        identity,
        report: failed,
        save: () => {},
        admin: tools.admin,
        manageTools: true,
        gitlabHost: 'gitlab.test.invalid',
        delay: async () => {},
        inspect: failing.inspect,
      }),
    ).rejects.toThrow('expected_answer_fact_missing');
    expect(tools.assignment).toEqual({ webSearch: 'ti_search' });
    expect(failed.toolAssignment).toMatchObject({ restored: true });
  });

  it('blocks a missing or ambiguous instance before any change and never guesses', async () => {
    const service = {
      ...scenario,
      name: 'service',
      mode: 'tools',
      requires: ['atlassian'],
      isolation: undefined,
      steps: [{ prompt: 'read', contains: ['x'], discovery: true }],
    };
    for (const [instances, code] of [
      [gitlabInstances, 'ready_atlassian_instance_required'],
      [
        [
          { id: 'ti_a1', kind: 'atlassian', ready: true },
          { id: 'ti_a2', kind: 'atlassian', ready: true },
        ],
        'ambiguous_atlassian_instance',
      ],
    ] as const) {
      const tools = fakeTools({ gitlab: 'ti_gitlab' }, [...instances]);
      const app = answeringApp(() => 'x');
      const report: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
      const error = await runScenario({
        scenario: validateScenario(service),
        slack: app.slack,
        identity,
        report,
        save: () => {},
        admin: tools.admin,
        manageTools: true,
        delay: async () => {},
        inspect: app.inspect,
      }).catch((e: Error & { blocked?: boolean }) => e);
      expect(error).toMatchObject({ message: code, blocked: true });
      expect(tools.calls).toEqual([]);
      expect(app.posted).toEqual([]);
      expect(report.toolAssignment).toMatchObject({ state: 'read' });
      expect(report.toolAssignment).not.toHaveProperty('restored');
    }
    // Managing tools needs the token.
    await expect(
      liveRunScenario({
        scenario,
        slack: answeringApp(answer).slack,
        identity,
        report: { attempts: [] },
        save: () => {},
        manageTools: true,
      }),
    ).rejects.toThrow('missing_E2E_ADMIN_TOKEN');
  });

  it('fails with a by-hand list when the restore cannot be confirmed, and restores after an interrupt', async () => {
    const tools = fakeTools({ gitlab: 'ti_gitlab' }, gitlabInstances);
    const app = answeringApp(answer);
    const report: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
    await expect(
      runScenario({
        scenario,
        slack: async (method: string, body?: Record<string, unknown>) => {
          // The settings service fails after the managed change.
          if (method === 'chat.postMessage') tools.admin.failAssign = true;
          return app.slack(method, body);
        },
        identity,
        report,
        save: () => {},
        admin: tools.admin,
        manageTools: true,
        delay: async () => {},
        inspect: app.inspect,
      }),
    ).rejects.toThrow('channel_tool_restore_unconfirmed');
    expect(report.toolAssignment).toMatchObject({
      restored: false,
      restoreByHand: {
        assign: [{ kind: 'gitlab', instanceId: 'ti_gitlab', label: 'label ti_gitlab' }],
        unassign: TOOL_KINDS.filter((kind) => kind !== 'gitlab'),
      },
    });
    // An interrupt during a wait ends the scenario; the original comes back.
    const restored = fakeTools({ gitlab: 'ti_gitlab' }, gitlabInstances);
    const controller = new AbortController();
    const pending = answeringApp(answer);
    const interrupted: Record<string, unknown> & { attempts: unknown[] } = { attempts: [] };
    const error = await runScenario({
      scenario,
      slack: pending.slack,
      identity,
      report: interrupted,
      save: () => {},
      admin: restored.admin,
      manageTools: true,
      signal: controller.signal,
      // The app never answers; the operator interrupts during the wait.
      inspect: async () => null,
      delay: () => {
        controller.abort();
        return new Promise(() => {});
      },
    }).catch((e: Error & { blocked?: boolean }) => e);
    expect(error).toMatchObject({ message: 'interrupted', blocked: false });
    expect(restored.calls).toEqual(['unassign gitlab', 'assign gitlab ti_gitlab']);
    expect(interrupted.toolAssignment).toMatchObject({ restored: true });
    expect(pending.posted).toHaveLength(1);
  });

  it('runs a preconfigured gateway channel without a token and manages its tools with a token', async () => {
    const { root, env, write } = fixture();
    write('.env.testing', {
      ...env,
      COMPOSE_PROJECT_NAME: `native-tools-${randomUUID().slice(0, 8)}`,
    });
    const seen: Array<Record<string, unknown>> = [];
    const deps = {
      services: () =>
        ['native-answer', 'native-postgres', 'adapter'].map((service) => ({
          service,
          running: true,
          image: 'sha256:same',
        })),
      status: () => ({ idle: true, waits: [] }),
      delay: async () => {},
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        mockModelRead(d, op, body, 2),
      adminClient: (options: Record<string, unknown>) => ({ options }),
      runScenario: async (
        options: Record<string, unknown> & { report: { attempts: unknown[] } },
      ) => {
        seen.push(options);
        options.report.attempts.push({ runId: 'r1' });
      },
    };
    const args = [
      '--instance-dir',
      root,
      '--scenario',
      root + '/scenario.json',
      '--run',
      '--gateway-ready',
    ];
    const e2ePath = path.join(root, '.env.e2e');
    fs.writeFileSync(
      e2ePath,
      fs.readFileSync(e2ePath, 'utf8').replace(/^E2E_ADMIN_TOKEN=.*$/m, ''),
    );
    expect(await main(args, deps)).toBe(0);
    expect(seen[0]).toMatchObject({ manageTools: false });
    write('.env.e2e', {
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      E2E_ADMIN_TOKEN: 'synthetic-admin-api',
      E2E_GITLAB_HOST: 'gitlab.test.invalid',
    });
    expect(await main(args, deps)).toBe(0);
    expect(seen[1]).toMatchObject({
      manageTools: true,
      gitlabHost: 'gitlab.test.invalid',
      admin: { options: { teamId: 'TTEST', channelId: 'CTEST' } },
    });
    // The token never enters a report.
    for (const id of fs.readdirSync(root + '/artifacts/native-live').filter((n) => n !== 'passed'))
      expect(
        fs.readFileSync(`${root}/artifacts/native-live/${id}/report.json`, 'utf8'),
      ).not.toContain('synthetic-admin-api');
  });

  it('reads the exact assignment and the instances through the settings API without credentials', async () => {
    const requests: string[] = [];
    const admin = adminClient(
      {
        origin: 'https://admin.test.invalid',
        token: 'synthetic-api',
        teamId: 'TTEST',
        channelId: 'CTEST',
      },
      async (url: URL | string, init: RequestInit) => {
        requests.push(`${init.method} ${String(url)}`);
        expect(init.headers).toMatchObject({ authorization: 'Bearer synthetic-api' });
        return new Response(
          JSON.stringify(
            String(url).endsWith('/channels/CTEST/tools')
              ? {
                  tools: [
                    { kind: 'gitlab', instanceId: 'ti_gitlab', label: 'GitLab', ready: true },
                    { kind: 'codeMode', instanceId: 'ti_code', label: 'Code', ready: true },
                  ],
                }
              : {
                  instances: [
                    {
                      id: 'ti_gitlab',
                      kind: 'gitlab',
                      host: 'gitlab.test.invalid',
                      ready: true,
                      hasCredential: true,
                      settings: { x: 1 },
                    },
                    { id: 'ti_jira', kind: 'atlassian', host: 'x.atlassian.net', ready: false },
                  ],
                },
          ),
        );
      },
    );
    expect(await admin.assignment()).toEqual({
      gitlab: { instanceId: 'ti_gitlab', label: 'GitLab', ready: true },
      codeMode: { instanceId: 'ti_code', label: 'Code', ready: true },
    });
    expect(await admin.instances()).toEqual([
      { id: 'ti_gitlab', kind: 'gitlab', label: '', host: 'gitlab.test.invalid', ready: true },
      { id: 'ti_jira', kind: 'atlassian', label: '', host: 'x.atlassian.net', ready: false },
    ]);
    expect(requests).toEqual([
      'GET https://admin.test.invalid/api/installations/TTEST/channels/CTEST/tools',
      'GET https://admin.test.invalid/api/installations/TTEST/tools',
    ]);
    // A settings service without its readiness field is refused, not read as "not ready".
    const old = adminClient(
      {
        origin: 'https://admin.test.invalid',
        token: 'synthetic-api',
        teamId: 'TTEST',
        channelId: 'CTEST',
      },
      async () =>
        new Response(JSON.stringify({ instances: [{ id: 'ti_gitlab', kind: 'gitlab' }] })),
    );
    await expect(old.instances()).rejects.toThrow('tool_instances_unreadable');
  });

  it('selects scenarios by --tools and lists the others as not_selected', async () => {
    const { root, env, write } = fixture();
    write('.env.testing', {
      ...env,
      COMPOSE_PROJECT_NAME: `native-scope-${randomUUID().slice(0, 8)}`,
    });
    const repo = root + '/repo';
    const folder = repo + '/tests/live/scenarios';
    fs.mkdirSync(folder, { recursive: true });
    const tool = (name: string, extra: Record<string, unknown>) => ({
      name,
      mode: 'tools',
      covers: [`${name} flow`],
      budget: { turns: 1, modelRequests: 4 },
      ...extra,
    });
    fs.writeFileSync(folder + '/a.json', JSON.stringify(scenario));
    fs.writeFileSync(
      folder + '/b.json',
      JSON.stringify(
        tool('gitlab read', {
          requires: ['gitlab'],
          steps: [{ prompt: 'read', contains: ['x'], discovery: true }],
        }),
      ),
    );
    fs.writeFileSync(
      folder + '/c.json',
      JSON.stringify(
        tool('search', {
          steps: [{ prompt: 'search', contains: ['x'], webSearch: { minSearches: 1 } }],
        }),
      ),
    );
    const ran: string[] = [];
    const deps = {
      repo,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter'].map((service) => ({
          service,
          running: true,
          image: 'sha256:same',
        })),
      status: () => ({ idle: true, waits: [] }),
      delay: async () => {},
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        mockModelRead(d, op, body, 1),
      runScenario: async ({
        scenario: s,
        report,
      }: {
        scenario: { name: string };
        report: { attempts: unknown[] };
      }) => {
        ran.push(s.name);
        report.attempts.push({ runId: `r${ran.length}` });
      },
    };
    const latest = () => {
      const dir = root + '/artifacts/native-live';
      return fs
        .readdirSync(dir)
        .filter((n) => n.startsWith('suite-'))
        .map((n) => JSON.parse(fs.readFileSync(`${dir}/${n}/summary.json`, 'utf8')))
        .sort((x, y) => x.startedAt.localeCompare(y.startedAt))
        .at(-1);
    };
    const suite = [
      '--instance-dir',
      root,
      '--suite',
      'gateway',
      '--run',
      '--gateway-ready',
      '--rerun',
    ];
    expect(await main([...suite, '--tools', 'none'], deps)).toBe(0);
    expect(ran).toEqual([scenario.name]);
    expect(latest()).toMatchObject({
      tools: 'none',
      outcome: 'passed',
      counts: { passed: 1, not_selected: 2 },
      scenarios: [
        { outcome: 'passed' },
        {
          outcome: 'not_selected',
          reason: 'tools_outside_scope',
          needs: ['gitlab'],
          name: 'gitlab read',
        },
        { outcome: 'not_selected', reason: 'tools_outside_scope', needs: ['webSearch'] },
      ],
    });
    expect(await main([...suite, '--tools', 'webSearch,gitlab'], deps)).toBe(0);
    expect(latest()).toMatchObject({
      tools: ['gitlab', 'webSearch'],
      counts: { passed: 3, not_selected: 0 },
    });
    expect(await main([...suite, '--tools', 'gitlab'], deps)).toBe(0);
    expect(latest().scenarios.map((s: { outcome: string }) => s.outcome)).toEqual([
      'passed',
      'passed',
      'not_selected',
    ]);
    expect(await main(suite, deps)).toBe(0);
    expect(latest()).toMatchObject({ tools: 'all', counts: { passed: 3 } });
    // A scope without any scenario is blocked, not passed.
    fs.rmSync(folder + '/a.json');
    expect(await main([...suite, '--tools', 'none'], deps)).toBe(2);
    expect(latest()).toMatchObject({ outcome: 'blocked', reason: 'no_scenario_in_tool_scope' });
    await expect(main([...suite, '--tools', 'jira'], deps)).rejects.toThrow('--tools');
    await expect(
      main(['--instance-dir', root, '--scenario', folder + '/b.json', '--tools', 'none'], deps),
    ).rejects.toThrow('--suite only');
  });

  /** A fake `docker` for the real `test-stack.mjs`: records every call and
   * fails `stop` in stub mode while `fail-stub-stop` exists. */
  function stackFixture() {
    const f = fixture();
    f.write('.env.testing', {
      ...f.env,
      COMPOSE_PROJECT_NAME: `native-mode-${randomUUID().slice(0, 8)}`,
    });
    fs.writeFileSync(
      f.root + '/services.json',
      JSON.stringify([
        {
          Id: 'owned',
          Config: { Labels: { 'com.docker.compose.service': 'native-answer' } },
          State: { Running: true },
        },
      ]),
    );
    fs.writeFileSync(
      f.root + '/docker.cjs',
      `const fs=require('fs'),root=__dirname,a=process.argv.slice(2);
fs.appendFileSync(root+'/calls.jsonl',JSON.stringify(a)+String.fromCharCode(10));
if(a.includes('stop')&&a.includes('--profile')&&fs.existsSync(root+'/fail-stub-stop'))process.exit(1);
if(a[0]==='ps')console.log('owned');
else if(a[0]==='inspect')console.log(fs.readFileSync(root+'/services.json','utf8'));
else if(a.includes('exec'))console.log(JSON.stringify({runtime:'native-answer',idle:true,admitted:0,waits:[]}));
`,
    );
    const repo = f.root + '/repo';
    fs.mkdirSync(repo + '/tests/live/scenarios/stub', { recursive: true });
    fs.writeFileSync(`${repo}/tests/live/scenarios/gateway.json`, JSON.stringify(scenario));
    for (const name of ['a', 'b'])
      fs.writeFileSync(
        `${repo}/tests/live/scenarios/stub/${name}.json`,
        JSON.stringify({ ...scenario, name: `stub ${name}`, model: 'stub' }),
      );
    const modes: string[] = [];
    const deps = {
      repo,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'model-stub'].map((service) => ({
          service,
          running: true,
          image: 'sha256:same',
        })),
      status: () => ({ idle: true, waits: [] }),
      delay: async () => {},
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        mockModelRead(d, op, body, 1),
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        modes.push(fs.readFileSync(f.root + '/model-mode', 'utf8').trim());
        report.attempts.push({ runId: `r${modes.length}` });
      },
    };
    const calls = () =>
      fs.existsSync(f.root + '/calls.jsonl')
        ? fs
            .readFileSync(f.root + '/calls.jsonl', 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as string[])
        : [];
    /** The stack commands as `down` (its stops) and `up` with or without the stub. */
    const steps = () =>
      calls()
        .filter((a) => a[0] === 'compose' && (a.includes('stop') || a.includes('up')))
        .map((a) =>
          a.includes('stop') ? 'down' : `up${a.includes('model-stub') ? ' stub' : ' gateway'}`,
        )
        .filter((step, i, all) => step !== 'down' || all[i - 1] !== 'down');
    /** The services of each `compose stop`, grouped by `down`. */
    const downs = () => {
      const groups: string[][][] = [];
      let stopping = false;
      for (const a of calls().filter(
        (c) => c[0] === 'compose' && (c.includes('stop') || c.includes('up')),
      )) {
        if (a.includes('stop')) {
          if (!stopping) groups.push([]);
          groups.at(-1)!.push(a.slice(a.indexOf('stop') + 1));
        }
        stopping = a.includes('stop');
      }
      return groups;
    };
    const summary = () => {
      const dir = f.root + '/artifacts/native-live';
      return fs
        .readdirSync(dir)
        .filter((n) => n.startsWith('suite-'))
        .map((n) => JSON.parse(fs.readFileSync(`${dir}/${n}/summary.json`, 'utf8')))
        .sort((x, y) => x.startedAt.localeCompare(y.startedAt))
        .at(-1);
    };
    const withDocker = async <T>(run: () => Promise<T>) => {
      const restore = routeDocker(f.root + '/docker.cjs');
      try {
        return await run();
      } finally {
        restore();
      }
    };
    return { ...f, deps, modes, calls, steps, downs, summary, withDocker };
  }

  it('rechecks stored MCP assignments before reusing a default stub pass', async () => {
    const s = stackFixture();
    s.setMode('stub');
    const args = ['--instance-dir', s.root, '--suite', 'stub', '--run'];
    let assigned = 0;
    const deps = { ...s.deps, adminClient: () => ({ mcpAssignmentCount: async () => assigned }) };
    expect(await main(args, deps)).toBe(0);
    assigned = 1;
    expect(await main(args, deps)).toBe(2);
    expect(s.summary().scenarios.map((v: { reason: string }) => v.reason)).toEqual(
      Array(2).fill('ordinary_scenario_requires_no_mcp'),
    );
    expect(s.modes).toHaveLength(2);
  });

  it('blocks a mode mismatch without --switch-mode and names the flag', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const args = ['--instance-dir', s.root, '--suite', 'stub', '--run'];
      expect(await main(args, s.deps)).toBe(2);
      expect(s.summary()).toMatchObject({
        outcome: 'blocked',
        hint: expect.stringContaining('--switch-mode'),
        scenarios: [{ reason: 'stub_mode_required' }, { reason: 'stub_mode_required' }],
      });
      expect(log.mock.calls.flat().join('\n')).toContain('--switch-mode');
      expect(s.calls()).toEqual([]);
      await expect(
        main(['--instance-dir', s.root, '--suite', 'stub', '--switch-mode'], s.deps),
      ).rejects.toThrow('--switch-mode requires --run');
      // A switch to gateway mode needs the Gateway confirmation first.
      s.setMode('stub');
      expect(
        await main(
          ['--instance-dir', s.root, '--suite', 'gateway', '--run', '--switch-mode'],
          s.deps,
        ),
      ).toBe(2);
      expect(s.summary()).toMatchObject({ reason: 'gateway_availability_confirmation_required' });
      expect(s.calls()).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('switches the instance to stub mode for the suite and always restores gateway mode', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const args = [
        '--instance-dir',
        s.root,
        '--suite',
        'stub',
        '--run',
        '--switch-mode',
        '--rerun',
      ];
      expect(await s.withDocker(() => main(args, s.deps))).toBe(0);
      expect(s.modes).toEqual(['stub', 'stub']);
      expect(fs.readFileSync(s.root + '/model-mode', 'utf8')).toBe('gateway\n');
      expect(s.steps()).toEqual(['down', 'up stub', 'down', 'up gateway']);
      // Each down stops intake first; leaving stub mode stops the stub too.
      for (const stops of s.downs()) expect(stops[0]).toEqual(['adapter']);
      expect(s.downs()[1]!.flat()).toContain('model-stub');
      expect(s.summary()).toMatchObject({
        outcome: 'passed',
        modelModeSwitch: {
          from: 'gateway',
          to: 'stub',
          switched: true,
          restored: true,
          restoredMode: 'gateway',
        },
      });
      // In the needed mode already: no stack command.
      s.setMode('stub');
      const before = s.calls().length;
      expect(await s.withDocker(() => main(args, s.deps))).toBe(0);
      expect(s.calls()).toHaveLength(before);
      expect(s.summary().modelModeSwitch).toEqual({ from: 'stub', to: 'stub', switched: false });
      // One scenario: the switch state goes into its report.
      s.setMode('gateway');
      const one = [
        '--instance-dir',
        s.root,
        '--scenario',
        `${s.root}/repo/tests/live/scenarios/stub/a.json`,
        '--run',
        '--switch-mode',
      ];
      expect(await s.withDocker(() => main(one, s.deps))).toBe(0);
      const dir = s.root + '/artifacts/native-live';
      const reports = fs
        .readdirSync(dir)
        .filter((n) => !n.startsWith('suite-') && n !== 'passed')
        .map((n) => JSON.parse(fs.readFileSync(`${dir}/${n}/report.json`, 'utf8')))
        .filter((r) => r.modelModeSwitch);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'passed',
        modelMode: 'stub',
        modelModeSwitch: { switched: true, restored: true, restoredMode: 'gateway' },
      });
      expect(fs.readFileSync(s.root + '/model-mode', 'utf8')).toBe('gateway\n');
    } finally {
      log.mockRestore();
    }
  });

  it('restores the mode after an interrupt and exits non-zero when the restore fails', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const args = [
        '--instance-dir',
        s.root,
        '--suite',
        'stub',
        '--run',
        '--switch-mode',
        '--rerun',
      ];
      // An interrupt during the first scenario: the second never runs.
      const controller = new AbortController();
      const interrupted = {
        ...s.deps,
        signal: controller.signal,
        runScenario: async () => {
          s.modes.push('interrupted');
          controller.abort();
          throw new LiveError('interrupted');
        },
      };
      expect(await s.withDocker(() => main(args, interrupted))).toBe(1);
      expect(s.modes).toEqual(['interrupted']);
      expect(s.summary()).toMatchObject({
        outcome: 'failed',
        reason: 'interrupted',
        interrupted: true,
        scenarios: [{ outcome: 'failed', reason: 'interrupted' }],
        modelModeSwitch: { restored: true, restoredMode: 'gateway' },
      });
      expect(fs.readFileSync(s.root + '/model-mode', 'utf8')).toBe('gateway\n');
      // `down` in stub mode fails (for example it cannot drain): the suite
      // passed, but the instance is left in stub mode and the exit is 1.
      fs.writeFileSync(s.root + '/fail-stub-stop', '');
      expect(await s.withDocker(() => main(args, s.deps))).toBe(1);
      expect(s.summary()).toMatchObject({
        outcome: 'passed',
        modelModeSwitch: {
          switched: true,
          restored: false,
          leftIn: 'stub mode, intake stopped',
          restoreByHand: [
            `npm run test:stack:down -- --instance-dir ${s.root}`,
            `npm run test:stack:up -- --instance-dir ${s.root} --model-mode gateway`,
          ],
        },
      });
      const message = error.mock.calls.flat().join('\n');
      expect(message).toContain('MODEL MODE NOT RESTORED');
      expect(message).toContain('left in stub mode, intake stopped');
      expect(message).toContain(
        `npm run test:stack:up -- --instance-dir ${s.root} --model-mode gateway`,
      );
      expect(s.steps().at(-1)).toBe('down');
      expect(s.downs().at(-1)).toEqual([['adapter']]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps the coding mode when it switches and restores the model mode', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'model-coding-'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fs.writeFileSync(path.join(dir, 'model-mode'), 'gateway\n');
      fs.writeFileSync(path.join(dir, 'coding-mode'), 'sandbox\n');
      const calls: string[] = [];
      let failRestore = false;
      const testStack = async (action: string, _root: string, model?: string, coding?: string) => {
        calls.push([action, model, coding].filter(Boolean).join(' '));
        return { ok: !(failRestore && action === 'up' && model === 'gateway'), message: 'x' };
      };
      let state: Record<string, unknown> | undefined;
      const run = () =>
        inModelMode(
          {
            root: dir,
            needed: 'stub',
            values: { 'switch-mode': true },
            deps: {
              testStack,
              composeProject: `native-switch-${path.basename(dir).toLowerCase()}`,
            },
            record: (s: never) => (state = s),
          },
          async () => 1,
        );
      await run();
      expect(calls).toEqual(['down', 'up stub sandbox', 'down', 'up gateway sandbox']);
      expect(state).toMatchObject({ restored: true, restoredMode: 'gateway' });
      failRestore = true;
      await run();
      expect(state?.restoreByHand).toEqual([
        `npm run test:stack:down -- --instance-dir ${dir}`,
        `npm run test:stack:up -- --instance-dir ${dir} --model-mode gateway --coding-mode sandbox`,
      ]);
    } finally {
      error.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('empties the static sandbox before a sandbox scenario, only then, and blocks when it fails', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sandboxScenario = `${s.root}/repo/tests/live/scenarios/sandbox.json`;
    fs.writeFileSync(
      sandboxScenario,
      JSON.stringify({
        name: 'sandbox flow',
        covers: ['synthetic sandbox flow'],
        budget: { turns: 1, modelRequests: 6 },
        mode: 'tools',
        coding: 'sandbox',
        requires: ['gitlab'],
        steps: [{ prompt: 'change and run', contains: ['ran'], sandbox: true }],
      }),
    );
    const order: string[] = [];
    let coding = 'sandbox';
    let resetFails = false;
    const deps = {
      ...s.deps,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'sandbox', 'sandbox-egress'].map(
          (service) => ({ service, running: true, image: 'sha256:same' }),
        ),
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        op === 'coding' ? { mode: coding } : mockModelRead(d, op, body, 1),
      sandboxReset: () => {
        order.push('reset');
        if (resetFails) throw new LiveError('sandbox_reset_failed', true);
        return {
          processes: 2,
          containers: 1,
          checkouts: 1,
          gitDependencies: 1,
          media: 2,
          composeOverrides: 1,
        };
      },
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        order.push('steps');
        report.attempts.push({ runId: 'r1' });
      },
    };
    const values = { run: true, 'gateway-ready': true };
    type Ran = { code: number; report: { reason?: string; sandboxReset?: unknown } };
    try {
      const ran = await s.withDocker<Ran>(() =>
        runOne({ root: s.root, file: sandboxScenario, values, deps }),
      );
      expect(order, JSON.stringify(ran.report)).toEqual(['reset', 'steps']);
      expect(ran.report.sandboxReset).toEqual({
        processes: 2,
        containers: 1,
        checkouts: 1,
        gitDependencies: 1,
        media: 2,
        composeOverrides: 1,
      });
      // A failed reset blocks before any step.
      order.length = 0;
      resetFails = true;
      const blocked = await s.withDocker<Ran>(() =>
        runOne({ root: s.root, file: sandboxScenario, values, deps }),
      );
      expect(blocked.code).toBe(2);
      expect(blocked.report.reason).toBe('sandbox_reset_failed');
      expect(order).toEqual(['reset']);
      // An instance in another coding mode blocks the scenario before the reset.
      order.length = 0;
      coding = 'publish';
      const wrongMode = await s.withDocker<Ran>(() =>
        runOne({ root: s.root, file: sandboxScenario, values, deps }),
      );
      expect(wrongMode.report.reason).toBe('coding_mode_required');
      expect(order).toEqual([]);
      // Every other scenario never resets the sandbox.
      coding = 'off';
      const plain = `${s.root}/repo/tests/live/scenarios/gateway.json`;
      await s.withDocker(() => runOne({ root: s.root, file: plain, values, deps }));
      expect(order).toEqual(['steps']);
    } finally {
      log.mockRestore();
    }
  });

  it('empties the static sandbox before a publish scenario and refuses a publication outside the live-test project', async () => {
    const s = stackFixture();
    s.write('.env.e2e', {
      E2E_ADMIN_TOKEN: 'synthetic-e2e-admin',
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      ...LIVE_PROJECT_ENV,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const file = `${s.root}/repo/tests/live/scenarios/publish.json`;
    const write = (project: string) =>
      fs.writeFileSync(
        file,
        JSON.stringify({
          name: 'publish flow',
          covers: ['synthetic publish flow'],
          budget: { turns: 1, modelRequests: 6 },
          mode: 'tools',
          coding: 'publish',
          requires: ['gitlab'],
          steps: [
            {
              prompt: 'change and publish',
              contains: ['Verified publication:'],
              sandbox: true,
              publication: { ...publicationFixture(), project },
            },
          ],
        }),
      );
    const order: string[] = [];
    let coding = 'publish';
    let verify: unknown;
    const deps = {
      ...s.deps,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'sandbox', 'sandbox-egress'].map(
          (service) => ({ service, running: true, image: 'sha256:same' }),
        ),
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        op === 'coding' ? { mode: coding } : mockModelRead(d, op, body, 1),
      sandboxReset: () => {
        order.push('reset');
        return {
          processes: 0,
          containers: 0,
          checkouts: 1,
          gitDependencies: 0,
          media: 1,
          composeOverrides: 0,
        };
      },
      runScenario: async ({
        report,
        verifyPublication,
      }: {
        report: { attempts: unknown[] };
        verifyPublication: unknown;
      }) => {
        order.push('steps');
        verify = verifyPublication;
        report.attempts.push({ runId: 'r1' });
      },
    };
    const values = { run: true, 'gateway-ready': true };
    type Ran = { code: number; report: { reason?: string; sandboxReset?: unknown } };
    try {
      write(LIVE_PROJECT_ENV.E2E_GITLAB_PROJECT);
      const ran = await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(order, JSON.stringify(ran.report)).toEqual(['reset', 'steps']);
      expect(ran.report.sandboxReset).toMatchObject({ checkouts: 1, media: 1 });
      // The scenario reads its publications back through the agent container.
      expect(typeof verify).toBe('function');
      // An instance in plain sandbox mode has no publish tool: blocked before the reset.
      order.length = 0;
      coding = 'sandbox';
      const wrongMode = await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(wrongMode.report.reason).toBe('coding_mode_required');
      expect(order).toEqual([]);
      // A publication fixture in another project is refused before anything runs.
      coding = 'publish';
      write('group/another-project');
      const other = await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(other.code).toBe(2);
      expect(other.report.reason).toBe('invalid_publication_fixture');
      expect(order).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("empties the sandbox before a babysit scenario and counts its fix runs' model requests", async () => {
    const s = stackFixture();
    s.write('.env.e2e', {
      E2E_ADMIN_TOKEN: 'synthetic-e2e-admin',
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      ...LIVE_PROJECT_ENV,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const file = `${s.root}/repo/tests/live/scenarios/babysit.json`;
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: 'babysit flow',
        covers: ['synthetic babysit flow'],
        budget: { turns: 1, modelRequests: 3 },
        mode: 'tools',
        coding: 'babysit',
        requires: ['gitlab'],
        steps: [
          {
            prompt: 'change and publish',
            contains: ['Verified publication:'],
            sandbox: true,
            publication: {
              ...publicationFixture(),
              watch: {
                report: ['CI passed:'],
                fixRuns: 1,
                files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'v2\n' }],
                timeoutSeconds: 600,
              },
            },
          },
        ],
      }),
    );
    const order: string[] = [];
    const read: string[][] = [];
    const deps = {
      ...s.deps,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'sandbox', 'sandbox-egress'].map(
          (service) => ({ service, running: true, image: 'sha256:same' }),
        ),
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) => {
        if (op === 'requests') read.push(body.runIds!);
        return op === 'coding' ? { mode: 'babysit' } : mockModelRead(d, op, body, 2);
      },
      sandboxReset: () => {
        order.push('reset');
        return {};
      },
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        order.push('steps');
        report.attempts.push({ runId: 'r1', watch: { fixRuns: [{ runId: 'fix-1' }] } });
      },
    };
    const values = { run: true, 'gateway-ready': true };
    type Ran = { code: number; report: { reason?: string; modelRequests?: number } };
    try {
      const ran = await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(order).toEqual(['reset', 'steps']);
      // The fix run's requests count: two runs of two requests exceed the budget of three.
      expect(read.at(-1)).toEqual(['r1', 'fix-1']);
      expect(ran.report.modelRequests).toBe(4);
      expect(ran.report.reason).toBe('model_request_budget_exceeded');
    } finally {
      log.mockRestore();
    }
  });

  it('blocks a status message scenario on a stack without CODING_MR_STATUS=on', async () => {
    const s = stackFixture();
    s.write('.env.e2e', {
      E2E_ADMIN_TOKEN: 'synthetic-e2e-admin',
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      ...LIVE_PROJECT_ENV,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const file = `${s.root}/repo/tests/live/scenarios/babysit.json`;
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: 'babysit flow',
        covers: ['synthetic babysit flow'],
        budget: { turns: 1, modelRequests: 3 },
        mode: 'tools',
        coding: 'babysit',
        requires: ['gitlab'],
        steps: [
          {
            prompt: 'change and publish',
            contains: ['Verified publication:'],
            sandbox: true,
            publication: {
              ...publicationFixture(),
              watch: {
                report: ['CI passed:'],
                fixRuns: 1,
                files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'v2\n' }],
                timeoutSeconds: 600,
                statusMessage: true,
              },
            },
          },
        ],
      }),
    );
    const order: string[] = [];
    let mrStatus = false;
    const deps = {
      ...s.deps,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter', 'sandbox', 'sandbox-egress'].map(
          (service) => ({ service, running: true, image: 'sha256:same' }),
        ),
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        op === 'coding' ? { mode: 'babysit', mrStatus } : mockModelRead(d, op, body, 1),
      sandboxReset: () => {
        order.push('reset');
        return {};
      },
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        order.push('steps');
        report.attempts.push({ runId: 'r1', watch: { fixRuns: [] } });
      },
    };
    const values = { run: true, 'gateway-ready': true };
    type Ran = { code: number; report: { reason?: string } };
    try {
      const blocked = await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(blocked.report.reason).toBe('mr_status_required');
      expect(order).toEqual([]);
      mrStatus = true;
      await s.withDocker<Ran>(() => runOne({ root: s.root, file, values, deps }));
      expect(order).toEqual(['reset', 'steps']);
    } finally {
      log.mockRestore();
    }
  });

  it('releases the lock when the scenario report cannot be written (D-01)', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: never[]
    ) => {
      if (String(file).endsWith('report.json')) throw new Error('disk full');
      return (write as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      const scenario = `${s.root}/repo/tests/live/scenarios/stub/a.json`;
      s.setMode('stub');
      await expect(
        s.withDocker(() =>
          runOne({ root: s.root, file: scenario, values: { run: true }, deps: s.deps }),
        ),
      ).rejects.toThrow('disk full');
      const composeProject = /^COMPOSE_PROJECT_NAME=(.*)$/m.exec(
        fs.readFileSync(`${s.root}/.env.testing`, 'utf8'),
      )![1];
      expect(
        fs.existsSync(environmentLockPath({ composeProject, dockerHost: process.env.DOCKER_HOST })),
      ).toBe(false);
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  });

  it('fails the suite and runs nothing more when the coding mode is not restored', async () => {
    const s = stackFixture();
    s.setMode('stub');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const folder = `${s.root}/repo/tests/live/scenarios/stub`;
      const a = JSON.parse(fs.readFileSync(`${folder}/a.json`, 'utf8'));
      fs.writeFileSync(`${folder}/a.json`, JSON.stringify({ ...a, coding: 'publish' }));
      fs.writeFileSync(
        `${folder}/b.json`,
        JSON.stringify({ ...a, name: 'stub b', coding: 'sandbox' }),
      );
      let coding = 'off';
      const stack: string[] = [];
      const deps = {
        ...s.deps,
        // Switching to publish works; the way back fails at `down`.
        testStack: async (action: string, _root: string, _model?: string, to?: string) => {
          stack.push([action, to].filter(Boolean).join(' '));
          if (action === 'up' && to) coding = to;
          return action === 'down' && coding === 'publish' && stack.length > 2
            ? { ok: false, message: 'cannot drain' }
            : { ok: true, message: 'done' };
        },
        nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
          op === 'coding' ? { mode: coding } : mockModelRead(d, op, body, 1),
      };
      const args = ['--instance-dir', s.root, '--suite', 'stub', '--run', '--switch-mode'];
      expect(await main(args, deps)).toBe(1);
      expect(stack).toEqual(['down', 'up publish', 'down']);
      const summary = s.summary();
      expect(summary).toMatchObject({
        outcome: 'failed',
        reason: 'coding_mode_not_restored',
        codingModeNotRestored: true,
      });
      // Scenario b never ran.
      expect(summary.scenarios).toHaveLength(1);
      expect(summary.scenarios[0].codingModeSwitch).toMatchObject({
        from: 'off',
        to: 'publish',
        switched: true,
        restored: false,
      });
      const report = JSON.parse(fs.readFileSync(summary.scenarios[0].report, 'utf8'));
      expect(report.codingModeSwitch).toMatchObject({ restored: false });
      expect(error.mock.calls.flat().join('\n')).toContain('CODING MODE NOT RESTORED');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('runs the scenarios of one coding mode after those without one, with one switch', async () => {
    const s = stackFixture();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const folder = `${s.root}/repo/tests/live/scenarios`;
      const coded = (name: string) => ({
        name,
        covers: [`synthetic ${name}`],
        budget: { turns: 1, modelRequests: 6 },
        mode: 'tools',
        coding: 'sandbox',
        requires: ['gitlab'],
        steps: [{ prompt: 'test the project', contains: ['test'], sandbox: true }],
      });
      fs.writeFileSync(`${folder}/a.json`, JSON.stringify(coded('coded a')));
      fs.writeFileSync(`${folder}/b.json`, JSON.stringify(coded('coded b')));
      let coding = 'off';
      const stack: string[] = [];
      const executed: string[] = [];
      const deps = {
        ...s.deps,
        services: () =>
          ['native-answer', 'native-postgres', 'adapter'].map((service) => ({
            service,
            running: true,
            image: 'sha256:same',
          })),
        testStack: async (action: string, _root: string, _model?: string, to?: string) => {
          stack.push([action, to].filter(Boolean).join(' '));
          if (action === 'up' && to) coding = to;
          return { ok: true, message: 'done' };
        },
        nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
          op === 'coding' ? { mode: coding } : mockModelRead(d, op, body, 1),
        sandboxReset: () => ({ sandboxes: 0 }),
        runScenario: async ({
          report,
        }: {
          report: { attempts: unknown[]; scenario: { name: string } };
        }) => {
          executed.push(`${report.scenario.name} ${coding}`);
          report.attempts.push({ runId: `r${executed.length}` });
        },
      };
      const args = [
        '--instance-dir',
        s.root,
        '--suite',
        'gateway',
        '--run',
        '--switch-mode',
        '--gateway-ready',
      ];
      await s.withDocker(() => main(args, deps));
      expect(stack).toEqual(['down', 'up sandbox', 'down', 'up off']);
      const summary = s.summary();
      expect(summary.scenarios.map((x: { file: string }) => path.basename(x.file))).toEqual([
        'gateway.json',
        'a.json',
        'b.json',
      ]);
      expect(executed.slice(1)).toEqual(['coded a sandbox', 'coded b sandbox']);
      for (const entry of summary.scenarios)
        expect(entry, JSON.stringify(entry)).toMatchObject({ outcome: 'passed' });
      expect(summary.scenarios[0].codingModeSwitch).toBeUndefined();
      for (const entry of summary.scenarios.slice(1)) {
        expect(entry.codingModeSwitch).toMatchObject({
          from: 'off',
          to: 'sandbox',
          restored: true,
        });
        const report = JSON.parse(fs.readFileSync(entry.report, 'utf8'));
        expect(report.codingModeSwitch).toMatchObject({ restored: true });
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe('step correlation and the idle wait', () => {
  it('accepts only the run of its own message after a refused inspection and a late admission', async () => {
    // channel-settings.json on support-agent-test: inspection was refused while the
    // channel was disabled, and step 3's run was admitted after the driver's
    // first look. The driver took step 1's delivered run for step 3's answer.
    const world = fakeWorld({ answer: stubReply });
    let late: { root: string; state: Record<string, unknown> | null | undefined } | undefined;
    let lag = 0;
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      const root = String(body.thread_ts ?? '');
      const before = world.state.get(root);
      const result = await world.slack(method, body);
      const after = world.state.get(root);
      if (method === 'chat.postMessage' && body.thread_ts && after && after !== before) {
        // Admitted only after two more inspections of the thread.
        late = { root, state: after };
        world.state.set(root, before ?? null);
        lag = 2;
      }
      return result;
    };
    const inspections: unknown[] = [];
    const inspect = async (root: string) => {
      const current = !world.settings.enabled
        ? { refused: 'origin_revoked' }
        : (() => {
            if (late?.root === root && lag-- <= 0) {
              world.state.set(root, late.state ?? null);
              late = undefined;
            }
            return world.state.get(root) ?? null;
          })();
      inspections.push(current);
      return current;
    };
    const scenario = validateScenario(stubScenario('channel-settings.json'));
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await runScenario({
      scenario,
      slack,
      identity,
      report,
      save: () => {},
      admin: world.admin,
      models: world.models,
      delay: async () => {},
      inspect,
    });
    const a = report.attempts;
    expect(a.map((x) => x.state)).toEqual(
      Array(scenario.steps.length + (scenario.isolation ? 1 : 0)).fill('passed'),
    );
    expect(inspections).toContainEqual({ refused: 'origin_revoked' });
    // Step 3 is its own run, admitted for its own message, and on the changed model.
    expect(a[2]!.runId).not.toBe(a[0]!.runId);
    const runIds = a.map((x) => x.runId).filter(Boolean);
    expect(new Set(runIds).size).toBe(runIds.length);
    expect((a[2]!.answer as { footer: string }).footer).toContain('· *deep*');
  });

  it('records a refused inspection and never reads it as an absent or earlier run', async () => {
    const world = fakeWorld({ answer: stubReply });
    const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
    await expect(
      runScenario({
        scenario: { ...scenario, isolation: undefined, steps: [scenario.steps[0]] },
        slack: world.slack,
        identity,
        report,
        save: () => {},
        delay: async () => {},
        timeoutMs: 0,
        inspect: async () => ({ refused: 'authorization_revoked' }),
      }),
    ).rejects.toThrow('native_answer_timeout_no_retry');
    expect(report.attempts[0]).toMatchObject({
      state: 'waiting',
      inspectionRefused: 'authorization_revoked',
    });
    // A run without its request's message cannot be correlated.
    await expect(
      runScenario({
        scenario: { ...scenario, isolation: undefined, steps: [scenario.steps[0]] },
        slack: world.slack,
        identity,
        report: { attempts: [] },
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => {
          const current = { ...world.state.get(root) };
          delete current.messageTs;
          return current;
        },
      }),
    ).rejects.toThrow('native_inspection_message_identity_missing');
  });

  it('keeps an inspection refusal code and maps only a missing thread to no run', () => {
    const read = (output: string | Error) =>
      nativeRead(
        {},
        'inspect',
        { installationId: 'UAPP', teamId: 'TTEST', channelId: 'CTEST' },
        () => {
          if (output instanceof Error) throw output;
          return output;
        },
      );
    expect(read(JSON.stringify({ refused: 'thread_owner_required' }))).toBeNull();
    expect(read(JSON.stringify({ refused: 'authorization_revoked' }))).toEqual({
      refused: 'authorization_revoked',
    });
    expect(read(new Error('exit 1'))).toEqual({ refused: 'unavailable' });
    // The container program prints only the service's fixed refusal code.
    let code = '',
      argument = '';
    nativeRead(
      {},
      'inspect',
      { installationId: 'UAPP', teamId: 'TTEST', channelId: 'CTEST' },
      (_d: unknown, args: string[]) => {
        code = args[6]!;
        argument = args[7]!;
        return '{}';
      },
    );
    const run = (responses: Array<{ status: number; body: unknown }>) => {
      const prefix = `const r=${JSON.stringify(responses)};globalThis.fetch=async()=>{const x=r.shift();return {ok:x.status<300,status:x.status,json:async()=>x.body}};`;
      const p = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', prefix + code, argument],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            NATIVE_APPLICATION_PORT: '1',
            SERVICE_TOKEN: 'never-export-this',
          },
        },
      );
      expect(p.status, p.stderr).toBe(0);
      expect(p.stdout).not.toContain('never-export-this');
      return JSON.parse(p.stdout);
    };
    expect(run([{ status: 409, body: { error: 'authorization_revoked' } }])).toEqual({
      refused: 'authorization_revoked',
    });
    expect(run([{ status: 409, body: { error: 'Private https://detail' } }])).toEqual({
      refused: 'refused',
    });
    expect(
      run([
        { status: 200, body: { runId: 'r1', owner: 'o1' } },
        { status: 200, body: { runId: 'r1', messageTs: '1.1', active: false, private: 'x' } },
      ]),
    ).toEqual({
      runId: 'r1',
      messageTs: '1.1',
      active: false,
      suspended: false,
      routed: false,
      webLatch: false,
    });
    // The web latch (KAU-318) is told apart by its `web-taint:` action, and only that leaves.
    expect(
      run([
        { status: 200, body: { runId: 'r3', owner: 'o1' } },
        {
          status: 200,
          body: {
            runId: 'r3',
            messageTs: '1.1',
            active: false,
            actions: [
              { action: 'web-clean:r3', actor: 'U1' },
              { action: 'web-taint:r3', actor: 'U1' },
            ],
          },
        },
      ]),
    ).toEqual({
      runId: 'r3',
      messageTs: '1.1',
      active: false,
      suspended: false,
      routed: false,
      webLatch: true,
    });
    // A routing run is told apart by its `coding-route` action, and only that leaves.
    expect(
      run([
        { status: 200, body: { runId: 'r2', owner: 'o1' } },
        {
          status: 200,
          body: {
            runId: 'r2',
            messageTs: '1.1',
            active: false,
            actions: [
              { action: 'start', actor: 'U1' },
              { action: 'coding-route', actor: 'U1' },
            ],
          },
        },
      ]),
    ).toEqual({
      runId: 'r2',
      messageTs: '1.1',
      active: false,
      suspended: false,
      routed: true,
      webLatch: false,
    });
  });

  it('waits for an earlier run to settle before a scenario and blocks after the bound', async () => {
    const { root, env, write } = fixture();
    write('.env.testing', {
      ...env,
      COMPOSE_PROJECT_NAME: `native-idle-${randomUUID().slice(0, 8)}`,
    });
    const repo = root + '/repo';
    const folder = repo + '/tests/live/scenarios';
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(folder + '/a.json', JSON.stringify(scenario));
    fs.writeFileSync(
      folder + '/b.json',
      JSON.stringify({ ...scenario, name: 'b', covers: ['other flow'] }),
    );
    let busy = 0;
    const waits: number[] = [];
    const deps = {
      repo,
      services: () =>
        ['native-answer', 'native-postgres', 'adapter'].map((service) => ({
          service,
          running: true,
          image: 'sha256:same',
        })),
      // The first scenario left work behind: busy for three checks.
      status: () => (busy-- > 0 ? { idle: false, admitted: 1, waits: [] } : { idle: true }),
      delay: async (ms: number) => {
        waits.push(ms);
      },
      nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
        mockModelRead(d, op, body, 2),
      runScenario: async ({ report }: { report: { attempts: unknown[] } }) => {
        report.attempts.push({ runId: `r${waits.length}` });
        busy = 3;
      },
    };
    const args = ['--instance-dir', root, '--suite', 'gateway', '--run', '--gateway-ready'];
    const summary = () => {
      const dir = fs
        .readdirSync(root + '/artifacts/native-live')
        .filter((n) => n.startsWith('suite-'))
        .map((n) => `${root}/artifacts/native-live/${n}/summary.json`)
        .sort((x, y) => fs.statSync(x).mtimeMs - fs.statSync(y).mtimeMs)
        .at(-1)!;
      return JSON.parse(fs.readFileSync(dir, 'utf8'));
    };
    const report = (entry: { report: string }) => JSON.parse(fs.readFileSync(entry.report, 'utf8'));
    expect(await main(args, deps)).toBe(0);
    const passed = summary();
    expect(passed.scenarios.map((x: { outcome: string }) => x.outcome)).toEqual([
      'passed',
      'passed',
    ]);
    expect(report(passed.scenarios[1]).idleWaitMs).toBe(15000);
    expect(waits.filter((ms) => ms === 5000)).toHaveLength(3);
    // Still busy after the bound: BLOCKED with the status it saw.
    busy = 0;
    deps.status = () => ({ idle: false, admitted: 1, waits: [] });
    waits.length = 0;
    expect(await main([...args, '--rerun'], deps)).toBe(2);
    const blocked = summary();
    expect(blocked.scenarios[0]).toMatchObject({
      outcome: 'blocked',
      reason: 'native_test_work_not_idle',
    });
    const first = report(blocked.scenarios[0]);
    expect(first.idleWaitMs).toBe(IDLE_WAIT_MS);
    expect(first.before).toMatchObject({ idle: false, admitted: 1 });
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(first.idleWaitMs * 2);
  });
});

describe('sandbox scenarios', () => {
  const scenario = () =>
    JSON.parse(fs.readFileSync('tests/live/scenarios/coding-rules.json', 'utf8'));
  const id = (n: number) => String(n).repeat(64);

  it('validates the plan-callers scenario: one plan question that names the checked callers', () => {
    const value = JSON.parse(
      fs.readFileSync('tests/live/scenarios/coding-plan-callers.json', 'utf8'),
    );
    expect(validateScenario(value)).toEqual(value);
    expect(value.steps).toEqual([
      expect.objectContaining({
        question: true,
        contains: expect.arrayContaining(['Callers checked:', 'changed with the plan:']),
      }),
    ]);
  });

  it('validates the shipped sandbox scenario: plan question, a plain "Confirm plan" reply, a sandbox step', () => {
    const value = scenario();
    expect(validateScenario(value)).toEqual(value);
    expect(value.coding).toBe('sandbox');
    expect(value.steps[0]).toMatchObject({ question: true });
    // The confirmation is a thread reply whose first line is `Confirm plan`.
    expect(value.steps[1]).toMatchObject({
      prompt: 'Confirm plan',
      mention: false,
      resume: true,
      sandbox: true,
    });
    expect(neededTools(value)).toEqual(['gitlab']);
    // A sandbox step belongs to a sandbox scenario, with GitLab and real tools.
    for (const change of [
      { coding: 'off' },
      { coding: 'sandbox', mode: 'answer', isolation: true },
      { coding: 'sandbox', requires: [] },
      { coding: 'sandbox', model: 'stub' },
    ])
      expect(() => validateScenario({ ...scenario(), ...change })).toThrow();
    const plain = scenario();
    delete plain.coding;
    expect(() => validateScenario(plain)).toThrow('invalid_native_scenario');
    const notTrue = scenario();
    notTrue.steps[1].sandbox = 'yes';
    expect(() => validateScenario(notTrue)).toThrow('invalid_native_scenario');
    // The fixtures it uses resolve from .env.e2e.
    const resolved = resolveScenarioFixtures(value, {
      E2E_GITLAB_PROJECT: 'group/project',
      E2E_GITLAB_TARGET_BRANCH: 'main',
    });
    expect(JSON.stringify(resolved)).not.toContain('{{');
  });

  it('accepts a run only with a recorded exec or verify, never from the wording', () => {
    expect(
      assertSandbox({
        coding: [
          { tool: 'clone_repository', id: id(1) },
          { tool: 'mastra_workspace_write_file', id: id(2) },
          { tool: 'exec', id: id(3) },
        ],
      }),
    ).toEqual({
      commands: 1,
      tools: ['clone_repository', 'exec', 'mastra_workspace_write_file'],
      calls: 3,
    });
    expect(assertSandbox({ coding: [{ tool: 'verify', id: id(4) }] }).commands).toBe(1);
    // A clone and a read alone: the step fails.
    expect(() =>
      assertSandbox({
        coding: [
          { tool: 'clone_repository', id: id(1) },
          { tool: 'mastra_workspace_read_file', id: id(2) },
        ],
      }),
    ).toThrow('sandbox_command_missing');
    // A plan run that only proposed: nothing ran in the sandbox.
    expect(() => assertSandbox({ coding: [{ tool: 'clone_repository', id: id(1) }] })).toThrow(
      'sandbox_command_missing',
    );
    expect(() => assertSandbox({ coding: [] })).toThrow('sandbox_command_missing');
    expect(() => assertSandbox({})).toThrow('sandbox_tool_evidence_missing');
    expect(() => assertSandbox({ coding: [{ tool: 'exec', id: 'x' }] })).toThrow(
      'sandbox_tool_evidence_missing',
    );
  });

  it('resets the static sandbox in the agent container and keeps only the counts', () => {
    const d = { project: 'p' };
    const calls: string[][] = [];
    const ok = (out: string) => (_: unknown, args: string[]) => {
      calls.push(args);
      return out;
    };
    expect(
      sandboxReset(
        d,
        ok(
          'progress line\n{"reset":true,"processes":1,"containers":2,"checkouts":3,"gitDependencies":4,"media":5,"composeOverrides":6}\n',
        ),
      ),
    ).toEqual({
      processes: 1,
      containers: 2,
      checkouts: 3,
      gitDependencies: 4,
      media: 5,
      composeOverrides: 6,
    });
    expect(calls[0]).toEqual([
      'exec',
      '-T',
      'native-answer',
      'node',
      '/app/apps/agent/dist/native/sandbox-reset.mjs',
    ]);
    for (const out of [
      '',
      'not json',
      '{"reset":false}',
      '{"reset":true,"processes":"1"}',
      '{"reset":true,"processes":1,"containers":2,"checkouts":3}',
      // Without the overrides' count.
      '{"reset":true,"processes":1,"containers":2,"checkouts":3,"gitDependencies":4,"media":5}',
    ])
      expect(() => sandboxReset(d, ok(out))).toThrow('sandbox_reset_failed');
    expect(() =>
      sandboxReset(d, () => {
        throw new Error('Docker operation failed');
      }),
    ).toThrow('sandbox_reset_failed');
  });
});

describe('publish scenarios', () => {
  type Loose = Record<string, unknown>;
  type Step = Loose & { publication: Loose & { files: Loose[] } };
  type Observed = { project: Loose; mr?: Loose; files: Loose[] };
  const scenario = () =>
    JSON.parse(fs.readFileSync('tests/live/scenarios/coding-publish.json', 'utf8'));
  const resolved = () => resolveScenarioFixtures(scenario(), LIVE_PROJECT_ENV);
  const withFollowUp = () => {
    const value = resolved();
    const first = value.steps[1].publication;
    value.budget.turns = 3;
    value.steps.push({
      prompt: 'Change the file to coding-publish v2 and publish it again.',
      contains: ['Verified publication:'],
      sandbox: true,
      publication: {
        ...first,
        files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'coding-publish v2\n' }],
        media: undefined,
        acceptance: undefined,
        followUp: true,
      },
    });
    return JSON.parse(JSON.stringify(value));
  };
  const workspace = '0123456789abcdef'.repeat(4);
  const branch = `support-agent/${workspace.slice(0, 16)}`;
  const commit = (n: number) => String(n).repeat(40);
  const upload = (n: number) => `![shot-${n}.png](/uploads/${String(n).repeat(32)}/shot-${n}.png)`;
  const evidence = (over: Record<string, unknown> = {}) => ({
    state: 'completed',
    project: 'group/project',
    commit: commit(1),
    tree: 'f'.repeat(40),
    branch,
    targetBranch: 'main',
    projectId: 42,
    mrIid: 7,
    mrUrl: 'https://gitlab.example.com/group/project/-/merge_requests/7',
    media: ['shot-1.png'],
    lastError: null,
    ...over,
  });
  const inspection = (
    over: Record<string, unknown> = {},
    receipt: Record<string, unknown> = {},
  ) => ({
    runId: 'run-2',
    publications: [
      {
        run_id: 'run-2',
        project: 'group/project',
        outcome: 'confirmed',
        evidence: evidence(over),
        ...receipt,
      },
    ],
  });
  const description = (sha: string, uploads: string[]) =>
    [
      'Adds SUPPORT_AGENT_PUBLISH.md.',
      '',
      '<!-- support-agent:start -->',
      `Commit: ${sha}`,
      ...uploads,
      `[task:${workspace}]`,
      '<!-- support-agent:end -->',
    ].join('\n');
  const file = (content: string, sha = commit(1), path = 'SUPPORT_AGENT_PUBLISH.md') => ({
    file_path: path,
    commit_id: sha,
    encoding: 'text',
    content,
    size: Buffer.byteLength(content),
    content_sha256: hash(content),
  });
  const observed = (sha = commit(1), uploads = [upload(1)], content = 'coding-publish v1\n') => ({
    project: { id: 42, path_with_namespace: 'group/project' },
    mr: {
      project_id: 42,
      source_project_id: 42,
      target_project_id: 42,
      iid: 7,
      state: 'opened',
      source_branch: branch,
      target_branch: 'main',
      web_url: 'https://gitlab.example.com/group/project/-/merge_requests/7',
      sha,
      description: description(sha, uploads),
    },
    files: [file(content, sha)],
  });

  it('validates the shipped publish scenario and its publication fixtures', () => {
    const value = resolved();
    expect(JSON.stringify(value)).not.toContain('{{');
    expect(validateScenario(value)).toEqual(value);
    expect(value.coding).toBe('publish');
    expect(value.steps[0]).toMatchObject({ question: true });
    expect(value.steps[0].publication).toBeUndefined();
    expect(value.steps[1]).toMatchObject({
      prompt: 'Confirm plan',
      mention: false,
      resume: true,
      sandbox: true,
      publication: { project: 'group/project', projectId: 42, media: 3, acceptance: true },
    });
    expect(value.steps[1].publication.followUp).toBeUndefined();
    expect(() => validateScenario(withFollowUp())).not.toThrow();
    // The read-back needs the channel's GitLab instance.
    expect(neededTools(scenario())).toEqual(['gitlab']);
    expect(neededTools({ steps: [{ publication: {} }] })).toEqual(['gitlab']);
    expect(() => assertPublicationProject(value, LIVE_PROJECT_ENV)).not.toThrow();
    // A sandbox step also belongs to a publish scenario; a publication only there.
    expect(() => validateScenario({ ...value, coding: 'sandbox' })).toThrow(
      'invalid_native_scenario',
    );
    for (const change of [{ mode: 'answer', isolation: true }, { requires: [] }, { model: 'stub' }])
      expect(() => validateScenario({ ...resolved(), ...change })).toThrow();
  });

  it('validates the shipped review scenario: every publication of a review stack has the review, no other', () => {
    const review = resolveScenarioFixtures(
      JSON.parse(fs.readFileSync('tests/live/scenarios/coding-review.json', 'utf8')),
      LIVE_PROJECT_ENV,
    );
    expect(validateScenario(review)).toEqual(review);
    expect(review).toMatchObject({ coding: 'review', codingModel: 'alternate' });
    expect(review.steps[1].publication.review).toBe(true);
    expect(() => validateScenario({ ...review, coding: 'publish' })).toThrow(
      'invalid_publication_fixture',
    );
    delete review.steps[1].publication.review;
    expect(() => validateScenario(review)).toThrow('invalid_publication_fixture');
    const value = resolved();
    value.steps[1].publication.review = true;
    expect(() => validateScenario(value)).toThrow('invalid_publication_fixture');
  });

  it('refuses every malformed publication fixture', () => {
    const variant = (change: (steps: Step[]) => void) => {
      const value = withFollowUp();
      change(value.steps);
      return () => validateScenario(value);
    };
    const refused: Array<(steps: Step[]) => void> = [
      // A follow-up before any publication, or a second publication that is not one.
      (s) => (s[1]!.publication.followUp = true),
      (s) => delete s[2]!.publication.followUp,
      (s) => (s[2]!.publication.followUp = 'yes'),
      // Paths inside the checkout only.
      (s) => (s[1]!.publication.files[0]!.path = '../escape.md'),
      (s) => (s[1]!.publication.files[0]!.path = '/etc/passwd'),
      (s) => (s[1]!.publication.files[0]!.path = 'a//b.md'),
      (s) => (s[1]!.publication.files[0]!.path = './a.md'),
      (s) => (s[1]!.publication.files[0]!.content = ''),
      (s) => (s[1]!.publication.files[0]!.content = 'x'.repeat(2001)),
      (s) => (s[1]!.publication.files[0]!.extra = true),
      (s) => (s[1]!.publication.files = []),
      (s) =>
        (s[1]!.publication.files = Array.from({ length: 11 }, (_, i) => ({
          path: `f${i}.md`,
          content: 'x',
        }))),
      (s) => (s[1]!.publication.media = 5),
      (s) => (s[1]!.publication.media = -1),
      (s) => (s[1]!.publication.media = 1.5),
      (s) => (s[1]!.publication.extra = true),
      (s) => (s[1]!.publication.projectId = '42'),
      (s) => (s[1]!.publication.projectId = 0),
      (s) => (s[1]!.publication.project = 'project'),
      (s) => (s[1]!.publication.host = 'https://gitlab.example.com'),
      (s) => (s[1]!.publication.targetBranch = ''),
      (s) => ((s[1] as Loose).publication = []),
      // Never on a question, a held or a refused step.
      (s) => (s[0]!.publication = s[1]!.publication),
    ];
    for (const change of refused.slice(0, -1))
      expect(variant(change)).toThrow('invalid_publication_fixture');
    expect(variant(refused.at(-1)!)).toThrow();
    // A publication outside a publish scenario.
    const sandbox = resolved();
    sandbox.coding = 'sandbox';
    expect(() => validateScenario(sandbox)).toThrow('invalid_native_scenario');
  });

  it('reads back only the live-test project of .env.e2e', () => {
    const value = resolved();
    expect(() => assertPublicationProject(value, LIVE_PROJECT_ENV)).not.toThrow();
    for (const [name, other] of [
      ['E2E_GITLAB_PROJECT', 'group/another-project'],
      ['E2E_GITLAB_PROJECT_ID', '43'],
      ['E2E_GITLAB_HOST', 'gitlab.example.org'],
      ['E2E_GITLAB_TARGET_BRANCH', 'release'],
      ['E2E_GITLAB_PROJECT', ''],
    ])
      expect(() =>
        assertPublicationProject(value, { ...LIVE_PROJECT_ENV, [name!]: other }),
      ).toThrow('invalid_publication_fixture');
    // A scenario without publications needs no project.
    expect(() =>
      assertPublicationProject({ steps: [{ prompt: 'x', contains: ['y'] }] }, {}),
    ).not.toThrow();
  });

  it("accepts only this run's one confirmed receipt for the fixture", () => {
    const fixture = publicationFixture();
    expect(publicationEvidence(inspection(), fixture)).toEqual(evidence());
    for (const bad of [
      { runId: 'run-2' },
      { runId: 'run-2', publications: [] },
      // An uncertain receipt of the task, this run's or an earlier one.
      {
        ...inspection(),
        publications: [
          ...inspection().publications,
          { run_id: 'run-1', outcome: 'uncertain', evidence: null },
        ],
      },
      inspection({}, { outcome: 'uncertain', evidence: null }),
      inspection({}, { outcome: 'failed', evidence: { error: 'refused' } }),
      inspection({}, { run_id: 'run-1' }),
    ])
      expect(() => publicationEvidence(bad, fixture)).toThrow('publication_not_confirmed');
    for (const over of [
      { state: 'failed' },
      { project: 'group/another-project' },
      { projectId: 43 },
      { targetBranch: 'release' },
      { commit: 'abc' },
      { commit: null },
      { branch: 'support-agent/short' },
      { branch: 'feature/x' },
      { mrIid: null },
      { mrIid: 0 },
      { mrUrl: 'https://gitlab.example.org/group/project/-/merge_requests/7' },
      { mrUrl: 'https://gitlab.example.com/group/project/-/merge_requests/8' },
      { media: [] },
      { media: null },
    ])
      expect(() => publicationEvidence(inspection(over), fixture), JSON.stringify(over)).toThrow(
        'publication_receipt_identity_mismatch',
      );
    expect(() => publicationEvidence(inspection({}, { evidence: null }), fixture)).toThrow(
      'publication_receipt_identity_mismatch',
    );
    // Without media declared, a publication without uploads passes.
    expect(
      publicationEvidence(inspection({ media: [] }), { ...fixture, media: undefined }).media,
    ).toEqual([]);
  });

  it('checks the MR, its description, its uploads and each file GitLab holds', () => {
    const fixture = publicationFixture();
    expect(assertPublication(inspection(), fixture, observed(), undefined)).toEqual({
      project: 'group/project',
      projectId: 42,
      branch,
      targetBranch: 'main',
      commit: commit(1),
      mrIid: 7,
      mrUrl: 'https://gitlab.example.com/group/project/-/merge_requests/7',
      media: 1,
      files: [
        {
          path: 'SUPPORT_AGENT_PUBLISH.md',
          bytes: Buffer.byteLength('coding-publish v1\n'),
          sha256: hash('coding-publish v1\n'),
        },
      ],
    });
    // One trailing newline is not significant.
    expect(() =>
      assertPublication(
        inspection(),
        fixture,
        observed(commit(1), [upload(1)], 'coding-publish v1'),
        undefined,
      ),
    ).not.toThrow();
    // GitLab links a video plainly, without the image `!`.
    expect(() =>
      assertPublication(
        inspection({ media: ['clip-1.mp4'] }),
        fixture,
        observed(commit(1), [`[clip-1.mp4](/uploads/${'1'.repeat(32)}/clip-1.mp4)`]),
        undefined,
      ),
    ).not.toThrow();
    // Another task's marker quoted above the footer is text; CRLF keeps the footer.
    const quoted = observed();
    quoted.mr!.description = String(quoted.mr!.description).replace(
      'Commit:',
      `Like [task:${'f'.repeat(64)}] before.\nCommit:`,
    );
    expect(() => assertPublication(inspection(), fixture, quoted, undefined)).not.toThrow();
    const crlf = observed();
    crlf.mr!.description = String(crlf.mr!.description).replaceAll('\n', '\r\n');
    expect(() => assertPublication(inspection(), fixture, crlf, undefined)).not.toThrow();
    const failing = (code: string, change: (o: Observed) => void) => {
      const value = observed();
      change(value);
      expect(() => assertPublication(inspection(), fixture, value, undefined), code).toThrow(code);
    };
    for (const change of [
      (o: Observed) => (o.project.id = 43),
      (o: Observed) => (o.project.path_with_namespace = 'group/another-project'),
      (o: Observed) => (o.mr!.project_id = 43),
      // A fork's merge request into the project.
      (o: Observed) => (o.mr!.source_project_id = 43),
      (o: Observed) => (o.mr!.target_project_id = 43),
      (o: Observed) => (o.mr!.iid = 8),
      (o: Observed) => (o.mr!.state = 'merged'),
      (o: Observed) => (o.mr!.state = 'closed'),
      (o: Observed) => (o.mr!.source_branch = 'support-agent/ffffffffffffffff'),
      (o: Observed) => (o.mr!.target_branch = 'release'),
      (o: Observed) =>
        (o.mr!.web_url = 'https://gitlab.example.com/group/project/-/merge_requests/8'),
      (o: Observed) => (o.mr!.sha = commit(2)),
      (o: Observed) => (o.files = []),
      (o: Observed) => delete o.mr,
    ])
      failing('published_remote_identity_mismatch', change);
    expect(() => assertPublication(inspection(), fixture, undefined, undefined)).toThrow(
      'published_remote_identity_mismatch',
    );
    for (const change of [
      (o: Observed) => (o.mr!.description = 'no bot section'),
      (o: Observed) => (o.mr!.description = null),
      (o: Observed) =>
        (o.mr!.description = String(o.mr!.description).replace(
          `Commit: ${commit(1)}`,
          `Commit: ${commit(2)}`,
        )),
      // The marker names another workspace than the task branch.
      (o: Observed) =>
        (o.mr!.description = String(o.mr!.description).replace(workspace, 'f'.repeat(64))),
      // The marker outside the bot section only.
      (o: Observed) =>
        (o.mr!.description = `[task:${workspace}]\n<!-- support-agent:start -->\nCommit: ${commit(1)}\n<!-- support-agent:end -->`),
      // The marker in the section, but not on its last line.
      (o: Observed) =>
        (o.mr!.description = `<!-- support-agent:start -->\n[task:${workspace}]\nCommit: ${commit(1)}\n${upload(1)}\n<!-- support-agent:end -->`),
      // A second section.
      (o: Observed) =>
        (o.mr!.description = `${String(o.mr!.description)}\n${String(o.mr!.description)}`),
    ])
      failing('published_mr_description_mismatch', change);
    // The bot section shows the receipt's uploads, at least the declared number.
    failing(
      'published_media_missing',
      (o: Observed) => (o.mr!.description = description(commit(1), [])),
    );
    failing(
      'published_media_missing',
      (o: Observed) => (o.mr!.description = description(commit(1), [upload(1), upload(2)])),
    );
    failing(
      'published_media_missing',
      (o: Observed) =>
        (o.mr!.description = description(commit(1), ['![x](https://example.com/x.png)'])),
    );
    // An upload of another name than the receipt's.
    failing(
      'published_media_missing',
      (o: Observed) => (o.mr!.description = description(commit(1), [upload(2)])),
    );
    const reviewing = { ...fixture, review: true };
    const reviewSection = (text: string) => {
      const value = observed();
      value.mr!.description = String(value.mr!.description).replace(
        `[task:${workspace}]`,
        `${text}\n[task:${workspace}]`,
      );
      return value;
    };
    const reported = reviewSection('## Independent review\n\n<details>No findings.</details>');
    expect(() => assertPublication(inspection(), reviewing, reported, undefined)).not.toThrow();
    expect(() => assertPublication(inspection(), fixture, reported, undefined)).toThrow(
      'published_review_section_mismatch',
    );
    expect(() => assertPublication(inspection(), reviewing, observed(), undefined)).toThrow(
      'published_review_section_mismatch',
    );
    expect(() =>
      assertPublication(
        inspection(),
        reviewing,
        reviewSection('## Independent review\n\nReview: unavailable (timeout).'),
        undefined,
      ),
    ).toThrow('published_review_section_mismatch');
    // `acceptance`: the bot section shows the case and both labelled recordings.
    const accepting = { ...fixture, acceptance: true };
    expect(() => assertPublication(inspection(), accepting, observed(), undefined)).toThrow(
      'published_acceptance_evidence_missing',
    );
    const labelled = observed();
    labelled.mr!.description = description(commit(1), [
      'Acceptance case: the page shows the fact',
      `**Before (base revisions):** ${upload(1)}`,
      '**After (this change):** ![after](https://example.com/after.mp4)',
    ]);
    expect(() => assertPublication(inspection(), accepting, labelled, undefined)).toThrow(
      'published_acceptance_evidence_missing',
    );
    const verifyVideos = (before: number, after: number) => {
      const video = (n: number) =>
        `${n === 1 ? '!' : ''}[flow](/uploads/${String(n).repeat(32)}/flow-${n}.mp4)`;
      const seen = observed(commit(1), [
        'Acceptance case: the page shows the fact',
        `**Before (base revisions):** ${video(before)}`,
        `**After (this change):** ${video(after)}`,
      ]);
      return assertPublication(
        inspection({ media: [`flow-${before}.mp4`, `flow-${after}.mp4`] }),
        accepting,
        seen,
        undefined,
      );
    };
    expect(() => verifyVideos(1, 2)).not.toThrow();
    expect(() => verifyVideos(1, 1)).toThrow();
    for (const change of [
      (o: Observed) => (o.files[0]!.file_path = 'OTHER.md'),
      (o: Observed) => (o.files[0]!.commit_id = commit(2)),
      (o: Observed) => (o.files[0]!.encoding = 'base64'),
      (o: Observed) => (o.files[0]!.content = null),
    ])
      failing('published_file_identity_mismatch', change);
    failing('published_file_bytes_mismatch', (o: Observed) => (o.files[0]!.size = 1));
    failing(
      'published_file_bytes_mismatch',
      (o: Observed) => (o.files[0]!.content_sha256 = hash('x')),
    );
    failing(
      'published_file_content_mismatch',
      (o: Observed) => (o.files[0] = file('coding-publish v2\n')),
    );
    failing(
      'published_file_content_mismatch',
      (o: Observed) => (o.files[0] = file('coding-publish v1\n\n')),
    );
    // The receipt is checked first.
    expect(() =>
      assertPublication(inspection({ state: 'failed' }), fixture, observed(), undefined),
    ).toThrow('publication_receipt_identity_mismatch');
  });

  it("accepts a follow-up only as a new commit on the earlier publication's MR", () => {
    const first = assertPublication(inspection(), publicationFixture(), observed(), undefined);
    const fixture = {
      ...publicationFixture(),
      files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'coding-publish v2\n' }],
      media: undefined,
      followUp: true,
    };
    const second = inspection({ commit: commit(2), media: [] });
    const seen = observed(commit(2), [], 'coding-publish v2\n');
    expect(assertPublication(second, fixture, seen, first)).toMatchObject({
      mrIid: 7,
      branch,
      commit: commit(2),
      media: 0,
    });
    expect(() => assertPublication(second, fixture, seen, undefined)).toThrow(
      'publication_followup_without_earlier_publication',
    );
    for (const previous of [
      { ...first, mrIid: 8 },
      { ...first, branch: 'support-agent/ffffffffffffffff' },
      { ...first, commit: commit(2) },
    ])
      expect(() => assertPublication(second, fixture, seen, previous)).toThrow(
        'publication_followup_not_same_mr_new_commit',
      );
  });

  it('runs the exact container read-back with read operations only and no credential output', () => {
    const fixture = publicationFixture();
    const e = evidence();
    let code = '',
      argument = '';
    nativeRead(
      {},
      'publication',
      { teamId: 'TTEST', channelId: 'CTEST', fixture, evidence: e },
      (_d: unknown, args: string[]) => {
        code = args[6]!;
        argument = args[7]!;
        return '{}';
      },
    );
    const config = (tools: unknown[]) => ({
      installations: [identity.installation],
      toolAssignments: [
        { teamId: 'TTEST', channelId: 'CTEST', tools },
        {
          teamId: 'TOTHER',
          channelId: 'CTEST',
          tools: [{ kind: 'gitlab', host: 'gitlab.example.com', instanceId: 'ti_other' }],
        },
      ],
      version: 1,
      hash: 'safe',
    });
    const gitlab = {
      kind: 'gitlab',
      host: 'gitlab.example.com',
      instanceId: 'ti_gitlab',
      credentialVersion: 3,
      ready: true,
    };
    // A fake fetch inside the container program: the admin config, then the
    // tool runtime's answer to each read; it logs each request to stderr.
    const run = (
      tools: unknown[],
      answer: Record<string, unknown> = { status: 'completed', truncated: false },
    ) => {
      const prefix = `const config=${JSON.stringify(config(tools))};const answer=${JSON.stringify(answer)};globalThis.fetch=async(url,init)=>{const body=init.body?JSON.parse(init.body):null;process.stderr.write(JSON.stringify({url,auth:init.headers.authorization,body})+'\\n');const r=url.endsWith('/internal/config')?config:{output:JSON.stringify({read:body.operation}),...answer};return {ok:true,status:200,json:async()=>r}};`;
      const p = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', prefix + code, argument],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            ADMIN_URL: 'http://admin.invalid/',
            ADMIN_INTERNAL_TOKEN: 'never-export-admin',
            CLI_RUNTIME_URL: 'http://cli-runtime.invalid/',
            CLI_RUNTIME_TOKEN: 'never-export-runtime',
          },
        },
      );
      const log = p.stderr
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as { url: string; auth: string; body: unknown });
      return { p, log };
    };
    const ok = run([gitlab, { kind: 'webSearch', instanceId: 'ti_search' }]);
    expect(ok.p.status, ok.p.stderr).toBe(0);
    expect(JSON.parse(ok.p.stdout)).toEqual({
      project: { read: 'get_project' },
      mr: { read: 'get_merge_request' },
      files: [{ read: 'get_repository_file' }],
    });
    expect(ok.p.stdout).not.toMatch(/never-export/);
    expect(ok.log.map((l) => l.url)).toEqual([
      'http://admin.invalid/internal/config',
      'http://cli-runtime.invalid/gitlab',
      'http://cli-runtime.invalid/gitlab',
      'http://cli-runtime.invalid/gitlab',
    ]);
    expect(ok.log[0]!.auth).toBe('Bearer never-export-admin');
    expect(ok.log.slice(1).map((l) => l.auth)).toEqual(
      Array(3).fill('Bearer never-export-runtime'),
    );
    const base = {
      instanceId: 'ti_gitlab',
      teamId: 'TTEST',
      credentialVersion: 3,
      timeoutMs: 30000,
      maxOutputBytes: 200000,
    };
    expect(ok.log.slice(1).map((l) => l.body)).toEqual([
      {
        ...base,
        operation: 'get_project',
        operationArgs: { kind: 'get_project', project: 'group/project' },
      },
      {
        ...base,
        operation: 'get_merge_request',
        operationArgs: {
          kind: 'get_merge_request',
          project: 'group/project',
          merge_request_iid: 7,
        },
      },
      {
        ...base,
        operation: 'get_repository_file',
        operationArgs: {
          kind: 'get_repository_file',
          project: 'group/project',
          file_path: 'SUPPORT_AGENT_PUBLISH.md',
          ref: commit(1),
        },
      },
    ]);
    // No single GitLab instance on the fixture's host, an unfinished or
    // truncated read: the read-back fails and prints nothing.
    for (const failing of [
      run([]),
      run([gitlab, { ...gitlab, instanceId: 'ti_second' }]),
      run([{ ...gitlab, host: 'gitlab.example.org' }]),
      run([gitlab], { status: 'failed', truncated: false }),
      run([gitlab], { status: 'completed', truncated: true }),
    ]) {
      expect(failing.p.status).toBe(2);
      expect(failing.p.stdout).toBe('');
    }
    // A receipt that does not name the fixture's project reads nothing from GitLab.
    nativeRead(
      {},
      'publication',
      { teamId: 'TTEST', channelId: 'CTEST', fixture, evidence: { ...e, project: 'group/other' } },
      (_d: unknown, args: string[]) => {
        argument = args[7]!;
        return '{}';
      },
    );
    const refused = run([gitlab]);
    expect(refused.p.status).toBe(2);
    expect(refused.log.map((l) => l.url)).toEqual(['http://admin.invalid/internal/config']);
    // The driver maps any failure to one fixed code.
    expect(() =>
      nativeRead(
        {},
        'publication',
        { teamId: 'TTEST', channelId: 'CTEST', fixture, evidence: e },
        () => {
          throw new Error('exit 2');
        },
      ),
    ).toThrow('publication_readback_unavailable');
  });

  it("passes the run's publications through the inspection", () => {
    let code = '',
      argument = '';
    nativeRead(
      {},
      'inspect',
      { installationId: 'UAPP', teamId: 'TTEST', channelId: 'CTEST' },
      (_d: unknown, args: string[]) => {
        code = args[6]!;
        argument = args[7]!;
        return '{}';
      },
    );
    const publications = inspection().publications;
    const responses = [
      { status: 200, body: { runId: 'run-2', owner: 'o1' } },
      { status: 200, body: { runId: 'run-2', active: false, publications, extra: 'dropped' } },
    ];
    const prefix = `const r=${JSON.stringify(responses)};globalThis.fetch=async()=>{const x=r.shift();return {ok:x.status<300,status:x.status,json:async()=>x.body}};`;
    const p = spawnSync(process.execPath, ['--input-type=module', '-e', prefix + code, argument], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        NATIVE_APPLICATION_PORT: '1',
        SERVICE_TOKEN: 'never-export-this',
      },
    });
    expect(p.status, p.stderr).toBe(0);
    const out = JSON.parse(p.stdout);
    expect(out.publications).toEqual(publications);
    expect(out.extra).toBeUndefined();
  });

  it('verifies each publication step with the earlier publication and refuses unexpected ones', async () => {
    const value = validateScenario({
      name: 'publish flow',
      covers: ['synthetic publish flow'],
      budget: { turns: 2, modelRequests: 6 },
      mode: 'tools',
      coding: 'publish',
      requires: ['gitlab'],
      steps: [
        { prompt: 'publish v1', contains: ['published'], publication: publicationFixture() },
        {
          prompt: 'publish v2',
          contains: ['published'],
          publication: { ...publicationFixture(), followUp: true },
        },
      ],
    });
    const run = async (
      publications: (runId: string) => unknown[],
      verifyPublication?: (...args: unknown[]) => Promise<unknown>,
      scenarioValue = value,
    ) => {
      const app = answeringApp(() => 'published');
      const report: Record<string, unknown> & { attempts: Array<Record<string, unknown>> } = {
        attempts: [],
      };
      const outcome = await runScenario({
        scenario: scenarioValue,
        slack: app.slack,
        identity: { ...identity, assignedTools: 1, readyKinds: ['gitlab'] },
        report,
        save: () => {},
        delay: async () => {},
        inspect: async (root: string) => {
          const state = (await app.inspect(root)) as Record<string, unknown> | null;
          return state && { ...state, publications: publications(String(state.runId)) };
        },
        ...(verifyPublication ? { verifyPublication } : {}),
      }).then(
        () => null,
        (error: Error) => error,
      );
      return { outcome, report };
    };
    const calls: unknown[][] = [];
    const verify = async (current: unknown, fixture: unknown, previous: unknown) => {
      calls.push([(current as { runId: string }).runId, fixture, previous]);
      return { commit: `commit-${calls.length}` };
    };
    const passed = await run((runId) => [{ run_id: runId, outcome: 'confirmed' }], verify);
    expect(passed.outcome).toBeNull();
    expect(calls).toEqual([
      ['run-1', value.steps[0].publication, undefined],
      ['run-2', value.steps[1].publication, { commit: 'commit-1' }],
    ]);
    expect(passed.report.attempts.map((a) => a.publication)).toEqual([
      { commit: 'commit-1' },
      { commit: 'commit-2' },
    ]);
    // A failed read-back fails the step.
    const failed = await run(
      () => [],
      async () => {
        throw new LiveError('publication_not_confirmed');
      },
    );
    expect(failed.outcome?.message).toBe('publication_not_confirmed');
    // Without the read-back, a publication scenario never runs.
    const unverified = await run(() => []);
    expect(unverified.outcome?.message).toBe('publication_verification_required');
    expect(unverified.report.attempts).toEqual([]);
    // A step that declares no publication must create none.
    const plain = validateScenario({
      ...value,
      steps: [{ prompt: 'just answer', contains: ['published'], discovery: true }],
    });
    const unexpected = await run(
      (runId) => [{ run_id: runId, outcome: 'uncertain' }],
      verify,
      plain,
    );
    expect(unexpected.outcome?.message).toBe('step_produced_unexpected_publication');
    expect((await run(() => [], verify, plain)).outcome).toBeNull();
  });
});

describe('babysit scenarios', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- scenario JSON and synthetic inspections
  type Loose = Record<string, any>;
  const resolved = (): Loose =>
    resolveScenarioFixtures(
      JSON.parse(fs.readFileSync('tests/live/scenarios/coding-babysit.json', 'utf8')),
      LIVE_PROJECT_ENV,
    );

  it('validates the shipped babysit scenario and refuses every malformed watch', () => {
    const value = validateScenario(resolved());
    expect(value.coding).toBe('babysit');
    expect(neededTools(value)).toEqual(['gitlab']);
    expect(() => assertPublicationProject(value, LIVE_PROJECT_ENV)).not.toThrow();
    // The first version has the trailing blank the lint job fails on; the fix removes it.
    expect(value.steps[1].publication.files[0].content).toBe('coding-babysit v1 \n');
    expect(value.steps[1].publication.watch).toEqual({
      report: ['CI passed:', 'after 1 fix run', 'Marked ready'],
      fixRuns: 1,
      files: [{ path: 'SUPPORT_AGENT_BABYSIT.md', content: 'coding-babysit v1\n' }],
      timeoutSeconds: 2400,
      statusMessage: true,
    });
    const variant = (change: (v: Loose, w: Loose) => void) => () => {
      const v = resolved();
      change(v, v.steps[1].publication.watch);
      return validateScenario(v);
    };
    // A watch without fix runs declares no files.
    expect(
      variant((_v, w) => {
        w.fixRuns = 0;
        delete w.files;
      }),
    ).not.toThrow();
    // Publication always watches: a publish scenario may wait for a report without fix runs.
    expect(
      variant((v, w) => {
        v.coding = 'publish';
        w.fixRuns = 0;
        delete w.files;
        delete w.statusMessage;
      }),
    ).not.toThrow();
    for (const change of [
      // A publish stack allows no fix run, and a babysit scenario watches.
      (v: Loose) => (v.coding = 'publish'),
      (v: Loose) => delete v.steps[1].publication.watch,
      // More fix runs than the babysit stack allows.
      (_v: Loose, w: Loose) => (w.fixRuns = 2),
      (_v: Loose, w: Loose) => (w.fixRuns = 4),
      (_v: Loose, w: Loose) => (w.fixRuns = -1),
      (_v: Loose, w: Loose) => (w.fixRuns = 1.5),
      (_v: Loose, w: Loose) => (w.fixRuns = 0),
      (_v: Loose, w: Loose) => delete w.files,
      (_v: Loose, w: Loose) => (w.files = []),
      (_v: Loose, w: Loose) => (w.files = [{ path: '../x.md', content: 'x' }]),
      (_v: Loose, w: Loose) => (w.files = [{ path: 'x.md', content: '' }]),
      (_v: Loose, w: Loose) => (w.report = []),
      (_v: Loose, w: Loose) => (w.report = ['']),
      (_v: Loose, w: Loose) => (w.report = 'CI passed:'),
      (_v: Loose, w: Loose) => (w.timeoutSeconds = 299),
      (_v: Loose, w: Loose) => (w.timeoutSeconds = 3601),
      (_v: Loose, w: Loose) => (w.extra = true),
      // The status message is a babysit stack's (CODING_MR_STATUS=on), and only true.
      (_v: Loose, w: Loose) => (w.statusMessage = false),
      (_v: Loose, w: Loose) => (w.statusMessage = 'yes'),
      (v: Loose, w: Loose) => {
        v.coding = 'publish';
        w.fixRuns = 0;
        delete w.files;
      },
      // Only on the last step: a later step would race the fix run.
      (v: Loose) => {
        v.budget.turns = 3;
        v.steps.push({ prompt: 'and more', contains: ['x'], sandbox: true });
      },
    ])
      expect(variant(change)).toThrow('invalid_publication_fixture');
  });

  it('reports the coding mode and the status message switch of the agent container', () => {
    let code = '',
      argument = '';
    nativeRead({}, 'coding', {}, (_d: unknown, args: string[]) => {
      code = args[6]!;
      argument = args[7]!;
      return '{}';
    });
    const publish = { CODING_MODE: 'sandbox', CODING_PUBLISH: 'on' };
    const cases: Array<[Record<string, string>, string, boolean]> = [
      [{ ...publish, CODING_MR_STATUS: 'off' }, 'publish', false],
      [{ CODING_MODE: ' sandbox ', CODING_PUBLISH: 'on\n' }, 'publish', false],
      [{ CODING_MODE: 'sandbox', CODING_PUBLISH: 'off' }, 'sandbox', false],
      [{ CODING_MODE: 'sandbox' }, 'sandbox', false],
      [{ CODING_PUBLISH: 'on' }, 'off', false],
      [{}, 'off', false],
      [{ ...publish, CI_FIX_MAX_ATTEMPTS: '1', CODING_MR_STATUS: ' on\n' }, 'babysit', true],
      [{ ...publish, CI_FIX_MAX_ATTEMPTS: ' 3\n' }, 'babysit', false],
      [{ ...publish, CI_FIX_MAX_ATTEMPTS: '0' }, 'publish', false],
      [{ ...publish, CODING_REVIEW: ' advise\n' }, 'review', false],
      [{ ...publish, CODING_REVIEW: 'off' }, 'publish', false],
      [{ CODING_MODE: 'sandbox', CODING_REVIEW: 'advise' }, 'sandbox', false],
      [{ ...publish, CI_FIX_MAX_ATTEMPTS: '' }, 'publish', false],
      [{ CODING_MODE: 'sandbox', CI_FIX_MAX_ATTEMPTS: '1' }, 'sandbox', false],
    ];
    for (const [env, mode, mrStatus] of cases) {
      const p = spawnSync(process.execPath, ['--input-type=module', '-e', code, argument], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, ...env },
      });
      expect(p.status, p.stderr).toBe(0);
      expect(JSON.parse(p.stdout), JSON.stringify(env)).toMatchObject({ mode, mrStatus });
    }
  });

  describe('the watch of a publication step', () => {
    const watch = {
      report: ['CI passed:'],
      fixRuns: 1,
      files: [{ path: 'SUPPORT_AGENT_PUBLISH.md', content: 'coding-publish v2\n' }],
      timeoutSeconds: 300,
    };
    const scenario = (w: Loose = watch) =>
      validateScenario({
        name: 'babysit flow',
        covers: ['synthetic babysit flow'],
        budget: { turns: 1, modelRequests: 6 },
        mode: 'tools',
        coding: 'babysit',
        requires: ['gitlab'],
        steps: [
          {
            prompt: 'publish v1',
            contains: ['published'],
            publication: { ...publicationFixture(), watch: w },
          },
        ],
      });
    const passing = 'CI passed: pipeline 9 of !7 succeeded after 1 fix run. The CI watch ends.';
    const MR_URL = 'https://gitlab.example.com/group/project/-/merge_requests/7';
    /**
     * The publishing run (run-1, message 1.1, answer 1.9), then what the
     * watch does: each fix run is first active, then delivered with its
     * answer; after the last one the reports come.
     */
    const run = async ({
      fixes = 1,
      reports = [passing],
      fixMessageTs = '1.1',
      publishes = true,
      outcome = 'delivered',
      value = scenario(),
      retained,
      statuses = [],
    }: {
      fixes?: number;
      reports?: string[];
      fixMessageTs?: string;
      publishes?: boolean;
      outcome?: 'delivered' | 'failed';
      value?: Loose;
      retained?: Loose;
      /** Per poll while watching, the status messages as [ts, text]; the last repeats. */
      statuses?: [string, string][][];
    } = {}) => {
      const app = answeringApp(() => 'published');
      const extra: Loose[] = [];
      let watching = false;
      let polls = 0;
      const fixRun = (n: number, done: boolean) => ({
        runId: `fix-${n}`,
        messageTs: fixMessageTs,
        active: !done,
        suspended: false,
        receipt: done ? 'done' : null,
        delivery:
          done && outcome === 'delivered'
            ? {
                operation_id: `fix-op-${n}`,
                outcome: 'delivered',
                slack_ts: `5.${n}`,
                sha256: hash('fixed'),
                bytes: 5,
              }
            : null,
        publications: done && publishes ? [{ run_id: `fix-${n}`, outcome: 'confirmed' }] : [],
      });
      const slack = async (method: string, body: Record<string, unknown> = {}) => {
        const result = (await app.slack(method, body)) as Loose;
        const shown = (watching && statuses[Math.min(polls, statuses.length) - 1]) || [];
        return method === 'conversations.replies'
          ? {
              ...result,
              messages: [
                ...result.messages,
                ...extra,
                ...shown.map(([ts, text]) => ({
                  ts,
                  user: 'UAPP',
                  text,
                  metadata: {
                    event_type: 'support_agent_mr_status',
                    event_payload: { mergeRequest: MR_URL },
                  },
                })),
              ],
            }
          : result;
      };
      // The agent delivers its report like an answer, with the same metadata.
      const reported = () =>
        reports.forEach((text, i) =>
          extra.push({
            ts: `7.${i + 1}`,
            user: 'UAPP',
            text,
            metadata: {
              event_type: 'support_agent_delivery',
              event_payload: { operation_id: `report-op-${i + 1}`, answer: true },
            },
          }),
        );
      const inspect = async (root: string) => {
        const state = (await app.inspect(root)) as Loose | null;
        if (!state) return null;
        const own = { ...state, publications: [{ run_id: state.runId, outcome: 'confirmed' }] };
        if (!watching) return own;
        polls++;
        if (fixes === 0) {
          if (polls === 1) reported();
          return own;
        }
        const n = Math.min(Math.ceil(polls / 2), fixes);
        const done = polls >= 2 * n;
        if (done && !extra.some((m) => m.ts === `5.${n}`)) {
          if (outcome === 'delivered')
            extra.push({
              ts: `5.${n}`,
              user: 'UAPP',
              text: 'fixed',
              metadata: {
                event_type: 'support_agent_delivery',
                event_payload: { operation_id: `fix-op-${n}`, answer: true },
              },
            });
          if (n === fixes) reported();
        }
        return fixRun(n, done);
      };
      const calls: unknown[][] = [];
      const report: Loose & { attempts: Loose[] } = { attempts: retained ? [retained] : [] };
      let clock = 0;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const outcomeOf = await runScenario({
        scenario: value,
        slack,
        identity: { ...identity, assignedTools: 1, readyKinds: ['gitlab'] },
        report,
        save: () => {},
        delay: async (ms: number) => {
          clock += ms;
        },
        inspect,
        verifyPublication: async (current: Loose, fixture: unknown, previous: unknown) => {
          calls.push([current.runId, fixture, previous]);
          watching = true;
          return statuses.length
            ? { commit: `commit-${calls.length}`, mrUrl: MR_URL }
            : { commit: `commit-${calls.length}` };
        },
      })
        .then(
          () => null,
          (error: Error) => error.message,
        )
        .finally(() => now.mockRestore());
      return { outcome: outcomeOf, report, calls, polls };
    };

    it('waits for the one report and verifies the fix run publishing to the same MR', async () => {
      const value = scenario();
      const { outcome, report, calls } = await run({ value });
      expect(outcome).toBeNull();
      const { watch: _w, ...publication } = value.steps[0].publication;
      expect(calls).toEqual([
        ['run-1', { ...publication, watch: _w }, undefined],
        [
          'fix-1',
          {
            host: 'gitlab.example.com',
            project: 'group/project',
            projectId: 42,
            targetBranch: 'main',
            files: watch.files,
            followUp: true,
          },
          { commit: 'commit-1' },
        ],
      ]);
      expect(report.attempts).toHaveLength(1);
      expect(report.attempts[0]).toMatchObject({
        state: 'passed',
        runId: 'run-1',
        publication: { commit: 'commit-1' },
        watch: {
          state: 'passed',
          fixRuns: [{ runId: 'fix-1', state: 'passed', publication: { commit: 'commit-2' } }],
          report: { ts: '7.1', sha256: hash(passing) },
        },
      });
      expect(report.attempts[0]!.watch.fixRuns[0].answer.operationId).toBe('fix-op-1');
    });

    it('fails on a wrong, a second or a missing report and on unexpected fix runs', async () => {
      expect(
        (await run({ reports: ['Pipeline 9 of !7 is canceled. The CI watch ends.'] })).outcome,
      ).toBe('ci_watch_report_mismatch');
      expect((await run({ reports: [passing, passing] })).outcome).toBe('ci_watch_reported_twice');
      const silent = await run({ reports: [] });
      expect(silent.outcome).toBe('ci_watch_report_timeout');
      // 300 s at one poll per 15 s.
      expect(silent.polls).toBeGreaterThanOrEqual(20);
      expect(silent.polls).toBeLessThanOrEqual(22);
      expect((await run({ fixes: 2 })).outcome).toBe('ci_fix_runs_exceeded');
      expect((await run({ fixes: 0 })).outcome).toBe('ci_fix_run_count_mismatch');
      expect((await run({ publishes: false })).outcome).toBe('ci_fix_run_published_nothing');
      expect((await run({ outcome: 'failed' })).outcome).toBe('ci_fix_run_not_successful');
      // A run admitted for another message is not the watch's fix run.
      expect((await run({ fixMessageTs: '3.1' })).outcome).toBe('ci_fix_run_identity_mismatch');
    });

    describe('with the status message (CODING_MR_STATUS=on)', () => {
      const value = () => scenario({ ...watch, statusMessage: true });
      const status = (pipeline: string, end = '') =>
        `Task merge request !7 (${MR_URL}): draft, pipeline ${pipeline}, 0 comments.${end}`;
      const edited: [string, string][][] = [
        [['6.1', status('failed')]],
        [['6.1', status('passed', `\n${passing}`)]],
      ];

      it('passes when one status message is edited in place to the watch end', async () => {
        const { outcome, report } = await run({ value: value(), reports: [], statuses: edited });
        expect(outcome).toBeNull();
        expect(report.attempts[0]).toMatchObject({
          watch: {
            state: 'passed',
            report: { ts: '6.1', sha256: hash(status('passed', `\n${passing}`)) },
            statusMessage: {
              ts: '6.1',
              texts: [hash(status('failed')), hash(status('passed', `\n${passing}`))],
            },
          },
        });
      });

      it('fails on a separate end report, a second or a reposted message, or no edit', async () => {
        // The watch's end in a message of its own as well as in the status message.
        expect((await run({ value: value(), statuses: edited })).outcome).toBe(
          'ci_watch_reported_twice',
        );
        expect(
          (
            await run({
              value: value(),
              reports: [],
              statuses: [[...edited[1]!, ['6.2', status('passed')]]],
            })
          ).outcome,
        ).toBe('mr_status_posted_twice');
        expect(
          (
            await run({
              value: value(),
              reports: [],
              statuses: [edited[0]!, [['6.2', status('passed', `\n${passing}`)]]],
            })
          ).outcome,
        ).toBe('mr_status_posted_twice');
        // Posted once with its final text: never edited.
        expect((await run({ value: value(), reports: [], statuses: [edited[1]!] })).outcome).toBe(
          'mr_status_not_edited',
        );
        // No status message: the watch's end never shows.
        expect((await run({ value: value(), reports: [], statuses: [[]] })).outcome).toBe(
          'ci_watch_report_timeout',
        );
      });
    });

    it('expects fix runs for the message that started a resumed publishing run', async () => {
      const value = validateScenario({
        name: 'babysit flow',
        covers: ['synthetic babysit flow'],
        budget: { turns: 2, modelRequests: 6 },
        mode: 'tools',
        coding: 'babysit',
        requires: ['gitlab'],
        steps: [
          { prompt: 'plan it', contains: ['Confirm plan'], question: true },
          {
            prompt: 'Confirm plan',
            mention: false,
            resume: true,
            contains: ['published'],
            publication: { ...publicationFixture(), watch },
          },
        ],
      });
      // The plan run (run-1, message 1.1) asks, a reply (2.1) resumes it and it
      // publishes; its fix run is admitted for 1.1, never for the reply.
      const run = async (fixMessageTs: string) => {
        const messages: Loose[] = [];
        let posts = 0;
        let watching = false;
        let polls = 0;
        const answer = (ts: string, op: string, text: string) => ({
          ts,
          user: 'UAPP',
          text,
          metadata: {
            event_type: 'support_agent_delivery',
            event_payload: { operation_id: op, answer: true },
          },
        });
        const delivered = (op: string, ts: string, text: string) => ({
          operation_id: op,
          outcome: 'delivered',
          slack_ts: ts,
          sha256: hash(text),
          bytes: Buffer.byteLength(text),
        });
        const slack = async (method: string, body: Record<string, unknown> = {}) => {
          if (method === 'auth.test')
            return { team_id: 'TTEST', user_id: 'USENDER', bot_id: 'BSENDER' };
          if (method === 'conversations.replies')
            return { messages: [...messages], response_metadata: {} };
          posts++;
          const ts = `${posts}.1`;
          messages.push({ ts, user: 'USENDER', text: String(body.text) });
          if (posts === 1) messages.push({ ts: '1.5', user: 'UAPP', text: 'Confirm plan?' });
          else messages.push(answer('2.9', 'op-1', 'published'));
          return { ts, channel: 'CTEST' };
        };
        const inspect = async () => {
          if (posts === 1)
            return { runId: 'run-1', messageTs: '1.1', active: true, suspended: true };
          if (!watching)
            return {
              runId: 'run-1',
              messageTs: '1.1',
              active: false,
              delivery: delivered('op-1', '2.9', 'published'),
              publications: [{ run_id: 'run-1', outcome: 'confirmed' }],
            };
          polls++;
          if (polls === 1) {
            messages.push(answer('5.1', 'fix-op-1', 'fixed'), answer('7.1', 'report-op', passing));
          }
          return {
            runId: 'fix-1',
            messageTs: fixMessageTs,
            active: false,
            delivery: delivered('fix-op-1', '5.1', 'fixed'),
            publications: [{ run_id: 'fix-1', outcome: 'confirmed' }],
          };
        };
        const report: Loose & { attempts: Loose[] } = { attempts: [] };
        let clock = 0;
        const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
        const outcome = await runScenario({
          scenario: value,
          slack,
          identity: { ...identity, assignedTools: 1, readyKinds: ['gitlab'] },
          report,
          save: () => {},
          delay: async (ms: number) => {
            clock += ms;
          },
          inspect,
          verifyPublication: async (current: Loose) => {
            watching = true;
            return { commit: `commit-of-${current.runId}` };
          },
        })
          .then(
            () => null,
            (error: Error) => error.message,
          )
          .finally(() => now.mockRestore());
        return { outcome, report };
      };
      const passed = await run('1.1');
      expect(passed.outcome).toBeNull();
      expect(passed.report.attempts[1]).toMatchObject({
        messageTs: '2.1',
        runId: 'run-1',
        watch: { state: 'passed', fixRuns: [{ runId: 'fix-1', state: 'passed' }] },
      });
      expect((await run('2.1')).outcome).toBe('ci_fix_run_identity_mismatch');
    });

    it('passes a watch without fix runs on its report alone', async () => {
      const { outcome, report, calls } = await run({
        fixes: 0,
        value: scenario({ report: ['CI passed:'], fixRuns: 0, timeoutSeconds: 300 }),
      });
      expect(outcome).toBeNull();
      expect(calls).toHaveLength(1);
      expect(report.attempts[0]!.watch).toMatchObject({ state: 'passed', fixRuns: [] });
    });
  });
});

describe('live-test GitLab project fixtures', () => {
  const folder = 'tests/live/fixtures/gitlab-project';

  it('starts one sentinel service from the preloaded image on the host network', () => {
    expect(parseYaml(fs.readFileSync(`${folder}/compose.yaml`, 'utf8'))).toEqual({
      services: {
        sentinel: { image: SENTINEL_IMAGE, pull_policy: 'never', network_mode: 'host' },
      },
    });
  });

  it('lints trailing whitespace in the checkout, in merge request pipelines only', () => {
    const ci = parseYaml(fs.readFileSync(`${folder}/ci/lint.yml`, 'utf8'));
    expect(Object.keys(ci)).toEqual(['lint']);
    // The project's trace job image: no git in it, so the script needs none.
    expect(ci.lint.image).toBe('alpine:3.20');
    expect(Object.keys(ci.lint).sort()).toEqual(['image', 'rules', 'script']);
    expect(ci.lint.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "merge_request_event"' }]);
    expect(ci.lint.script).toHaveLength(1);
    // The job's script under POSIX sh in a synthetic repository.
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'lint-fixture-'));
    try {
      const git = (...args: string[]) =>
        expect(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status).toBe(0);
      git('init', '-q');
      fs.writeFileSync(path.join(dir, 'clean.md'), 'clean\n');
      fs.writeFileSync(path.join(dir, 'with space.txt'), 'trailing \n');
      fs.writeFileSync(path.join(dir, 'binary.bin'), Buffer.from([0, 1, 32, 10]));
      git('add', 'clean.md', 'with space.txt', 'binary.bin');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'trailing \n');
      const lint = () =>
        spawnSync('sh', ['-c', ci.lint.script[0]], {
          cwd: dir,
          encoding: 'utf8',
          env: { PATH: process.env.PATH },
        });
      const failed = lint();
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain('with space.txt:1:trailing ');
      // Binary and clean files pass; nothing under .git is read (the commit
      // message above ends in whitespace).
      expect(failed.stdout).not.toMatch(/clean\.md|binary\.bin|\.git\//);
      fs.writeFileSync(path.join(dir, 'with space.txt'), 'trailing\n');
      const passed = lint();
      expect(passed.status, passed.stdout).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('coding scenario modes', () => {
  it('accepts a Code Mode step only with a recorded script, never from the wording', () => {
    const file = 'tests/live/scenarios/service-tools.json';
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const step = raw.steps.find((s: { codeMode?: unknown }) => s.codeMode);
    // A model-chosen script over authorized reads whose answer depends on them.
    expect(step).toMatchObject({
      discovery: true,
      contains: ['KAN-1', '{{confluence.pageId}}'],
      codeMode: { reads: ['jira', 'confluence'] },
    });
    expect(raw.requires).toContain('codeMode');
    expect(validateScenario(raw, file)).toBe(raw);
    for (const bad of [
      { ...raw, requires: raw.requires.filter((k: string) => k !== 'codeMode') },
      {
        ...raw,
        steps: raw.steps.map((s: object) => (s === step ? { ...s, discovery: undefined } : s)),
      },
      ...[true, 'yes', {}, { reads: [] }, { reads: ['gitlab'] }, { reads: ['jira', 'jira'] }].map(
        (codeMode) => ({
          ...raw,
          steps: raw.steps.map((s: object) => (s === step ? { ...s, codeMode } : s)),
        }),
      ),
    ])
      expect(() => validateScenario(bad, file)).toThrow('invalid_native_scenario');
    const id = (n: number) => String(n).repeat(64);
    const products = ['jira', 'confluence'];
    // One script must itself have completed both reads.
    expect(
      assertCodeMode(
        {
          codeMode: [
            { id: id(1), reads: ['searchJiraIssues'] },
            { id: id(2), reads: ['getConfluencePage', 'getJiraIssue'] },
          ],
        },
        products,
      ),
    ).toEqual({ scripts: 2, reads: ['getConfluencePage', 'getJiraIssue'] });
    // A script that read nothing (and repeated earlier values), or that read
    // one product while another script read the other, is no evidence.
    for (const codeMode of [
      [{ id: id(1), reads: [] }],
      [
        { id: id(1), reads: ['searchJiraIssues'] },
        { id: id(2), reads: ['searchConfluencePages'] },
      ],
      [{ id: id(1), reads: ['get_project', 'searchJiraIssues'] }],
    ])
      expect(() => assertCodeMode({ codeMode }, products)).toThrow('code_mode_reads_missing');
    expect(() => assertCodeMode({ codeMode: [] }, products)).toThrow('code_mode_script_missing');
    expect(() => assertCodeMode({}, products)).toThrow('code_mode_evidence_missing');
    expect(() => assertCodeMode({ codeMode: [{ id: 'x', reads: [] }] }, products)).toThrow(
      'code_mode_evidence_missing',
    );
    expect(() => assertCodeMode({ codeMode: [{ id: id(1) }] }, products)).toThrow(
      'code_mode_evidence_missing',
    );
  });

  it('switches the coding mode for the scenario and always restores off', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'coding-mode-'));
    try {
      fs.writeFileSync(path.join(dir, 'model-mode'), 'gateway\n');
      const calls: string[] = [];
      const testStack = async (action: string, _root: string, model?: string, coding?: string) => {
        calls.push([action, model, coding].filter(Boolean).join(' '));
        return { ok: true, message: 'done' };
      };
      let state: Record<string, unknown> | undefined;
      const values = { 'switch-mode': true };
      const composeProject = `native-switch-${path.basename(dir).toLowerCase()}`;
      await expect(
        inCodingMode(
          {
            root: dir,
            needed: 'sandbox',
            values,
            deps: { testStack, composeProject },
            record: (s: never) => (state = s),
          },
          async () => {
            throw new Error('scenario failed');
          },
        ),
      ).rejects.toThrow('scenario failed');
      expect(calls).toEqual(['down', 'up gateway sandbox', 'down', 'up gateway off']);
      expect(state).toMatchObject({ from: 'off', to: 'sandbox', switched: true, restored: true });
      // The hold ends with the restore: the lock is free again.
      expect(
        fs.existsSync(environmentLockPath({ composeProject, dockerHost: process.env.DOCKER_HOST })),
      ).toBe(false);
      // A scenario's own hold joins the switch's hold instead of refusing.
      let joined = false;
      await inCodingMode(
        { root: dir, needed: 'sandbox', values, deps: { testStack, composeProject } },
        async () => {
          const release = holdEnvironment({
            id: 'scenario',
            composeProject,
            onHeld: () => {
              throw new Error('refused');
            },
          });
          joined = true;
          release();
        },
      );
      expect(joined).toBe(true);
      expect(
        fs.existsSync(environmentLockPath({ composeProject, dockerHost: process.env.DOCKER_HOST })),
      ).toBe(false);
      // Without --switch-mode, or when the mode already matches, nothing changes.
      calls.length = 0;
      expect(
        await inCodingMode(
          { root: dir, needed: 'sandbox', values: {}, deps: { testStack } },
          async () => 7,
        ),
      ).toBe(7);
      expect(
        await inCodingMode(
          { root: dir, needed: 'off', values, deps: { testStack, composeProject } },
          async () => 8,
        ),
      ).toBe(8);
      expect(calls).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe('the environment lock around mode switches', () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'switch-lock-'));
    fs.writeFileSync(path.join(dir, 'model-mode'), 'gateway\n');
    const composeProject = `native-lock-${path.basename(dir).toLowerCase()}`;
    const lockPath = environmentLockPath({ composeProject, dockerHost: process.env.DOCKER_HOST });
    const calls: string[] = [];
    const testStack = async (action: string, _root: string, model?: string, coding?: string) => {
      calls.push([action, model, coding].filter(Boolean).join(' '));
      return { ok: true, message: 'done' };
    };
    return { dir, composeProject, lockPath, calls, testStack };
  };

  it('releases the lock when recording the switch state fails (D-01)', async () => {
    const { dir, composeProject, lockPath, testStack } = setup();
    try {
      const values = { 'switch-mode': true, 'gateway-ready': true };
      const deps = { testStack, composeProject };
      const failing = () => {
        throw new Error('summary write failed');
      };
      // The first record, right after the lock was taken.
      await expect(
        inCodingMode(
          { root: dir, needed: 'sandbox', values, deps, record: failing },
          async () => 1,
        ),
      ).rejects.toThrow('summary write failed');
      expect(fs.existsSync(lockPath)).toBe(false);
      await expect(
        inModelMode({ root: dir, needed: 'stub', values, deps, record: failing }, async () => 1),
      ).rejects.toThrow('summary write failed');
      expect(fs.existsSync(lockPath)).toBe(false);
      // Without a switch: the record before the body.
      await expect(
        inModelMode({ root: dir, needed: 'gateway', values, deps, record: failing }, async () => 1),
      ).rejects.toThrow('summary write failed');
      expect(fs.existsSync(lockPath)).toBe(false);
      // A record that fails only after the restore.
      let n = 0;
      const lateFailure = (state: { restored?: boolean | null }) => {
        n += 1;
        if (state.restored !== null && state.restored !== undefined) throw new Error('late');
      };
      await expect(
        inCodingMode(
          { root: dir, needed: 'sandbox', values, deps, record: lateFailure },
          async () => 1,
        ),
      ).rejects.toThrow('late');
      expect(n).toBe(3);
      expect(fs.existsSync(lockPath)).toBe(false);
      await expect(
        inModelMode(
          { root: dir, needed: 'stub', values, deps, record: lateFailure },
          async () => 1,
        ),
      ).rejects.toThrow('late');
      expect(fs.existsSync(lockPath)).toBe(false);
      // An unreadable coding mode, read under the lock.
      fs.writeFileSync(path.join(dir, 'coding-mode'), 'sandboxed\n');
      await expect(
        inCodingMode({ root: dir, needed: 'sandbox', values, deps }, async () => 1),
      ).rejects.toThrow(exactly('coding-mode is invalid; restart with test:stack:up'));
      expect(fs.existsSync(lockPath)).toBe(false);
      await expect(
        inModelMode({ root: dir, needed: 'stub', values, deps }, async () => 1),
      ).rejects.toThrow(exactly('coding-mode is invalid; restart with test:stack:up'));
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads both modes only while it holds the lock and restores that snapshot (E-01)', async () => {
    const { dir, composeProject, lockPath, calls, testStack } = setup();
    try {
      const values = { 'switch-mode': true };
      const reads: { mode: string; locked: boolean }[] = [];
      const deps = {
        testStack,
        composeProject,
        readModelMode: () => {
          reads.push({ mode: 'model', locked: fs.existsSync(lockPath) });
          return 'gateway';
        },
        readCodingMode: () => {
          reads.push({ mode: 'coding', locked: fs.existsSync(lockPath) });
          return 'off';
        },
      };
      await inCodingMode({ root: dir, needed: 'sandbox', values, deps }, async () => 1);
      await inModelMode({ root: dir, needed: 'stub', values, deps }, async () => 1);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((r) => r.locked)).toBe(true);
      expect(calls).toEqual([
        'down',
        'up gateway sandbox',
        'down',
        'up gateway off',
        'down',
        'up stub',
        'down',
        'up gateway',
      ]);
      // Another runner holds the instance mid-switch: this one reads no mode,
      // runs no stack command and no body, also when its mode seems to match.
      reads.length = 0;
      calls.length = 0;
      const other = acquireEnvironmentLock({
        id: 'other-runner',
        composeProject,
        dockerHost: process.env.DOCKER_HOST,
      });
      try {
        let ran = false;
        for (const needed of ['off', 'sandbox'])
          await expect(
            inCodingMode({ root: dir, needed, values, deps }, async () => (ran = true)),
          ).rejects.toThrow('designated_environment_locked');
        for (const needed of ['gateway', 'stub'])
          await expect(
            inModelMode({ root: dir, needed, values, deps }, async () => (ran = true)),
          ).rejects.toThrow('designated_environment_locked');
        expect(ran).toBe(false);
        expect(reads).toEqual([]);
        expect(calls).toEqual([]);
      } finally {
        other();
      }
      // The restore uses the snapshot taken under the lock, even when the
      // recorded file changes while the scenario runs.
      calls.length = 0;
      await inCodingMode(
        { root: dir, needed: 'sandbox', values, deps: { testStack, composeProject } },
        async () => fs.writeFileSync(path.join(dir, 'coding-mode'), 'sandbox\n'),
      );
      expect(calls).toEqual(['down', 'up gateway sandbox', 'down', 'up gateway off']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('explicit MCP instance check', () => {
  const file = 'tests/live/scenarios/l2/mcp-org-chart.json';
  const scenario = JSON.parse(fs.readFileSync(file, 'utf8'));
  it('accepts only the designated file, prompt and depth', () => {
    expect(validateScenario(scenario, file)).toEqual(scenario);
    expect(() => validateScenario(scenario)).toThrow('stub_scenario_needs_no_tools');
    expect(() =>
      validateScenario({
        ...scenario,
        steps: [
          {
            ...scenario.steps[0],
            prompt: `STUB_HOLD 30
${scenario.steps[0].prompt}`,
          },
        ],
      }),
    ).toThrow('stub_scenario_needs_no_tools');
    expect(() =>
      validateScenario(
        { ...scenario, steps: [{ ...scenario.steps[0], prompt: 'STUB_MCP other read {}' }] },
        file,
      ),
    ).toThrow('invalid_mcp_instance_check');
  });
  it('refuses the instance check before any change or channel read when disabled', async () => {
    const fetcher = vi.fn(async () => Response.json({ enabled: false }));
    const admin = adminClient(
      { origin: 'https://test.invalid', token: 'synthetic', teamId: 'TTEST', channelId: 'CTEST' },
      fetcher,
    );
    await expect(admin.checkOrgChart()).rejects.toThrow('mcp_switch_off');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      new URL('https://test.invalid/api/settings/mcp-servers'),
      expect.objectContaining({ method: 'GET' }),
    );
  });
});

it.each(['directory', 'project', 'port', 'disabled', 'direct-disabled', 'endpoint'])(
  'L2 refuses %s before running any stack command',
  async (reason) => {
    const f = fixture();
    const home = fs.mkdtempSync(path.join(tmpdir(), 'mcp-target-'));
    const designated = path.join(home, 'support-agent-mcp-test');
    fs.symlinkSync(reason === 'directory' ? home : f.root, designated);
    const os = await import('node:os');
    const simulatedHome = vi.spyOn(os.default, 'homedir').mockReturnValue(home);
    const stack = vi.fn();
    const port = reason === 'port' ? '8445' : '8444';
    if (reason === 'direct-disabled') f.setMode('stub');
    f.write('.env.testing', {
      ...f.env,
      COMPOSE_PROJECT_NAME: reason === 'project' ? 'wrong-mcp' : 'support-agent-mcp',
      ADMIN_PUBLIC_URL: 'https://admin.test.invalid:' + port,
      ADMIN_HOST_PORT: port,
    });
    f.write('.env.e2e', {
      E2E_SLACK_SENDER_TOKEN: 'synthetic-sender',
      E2E_SLACK_TEAM_ID: 'TTEST',
      E2E_SLACK_CHANNEL_ID: 'CTEST',
      E2E_ADMIN_TOKEN: 'synthetic-admin-access',
      E2E_MCP_REFERENCE_ENDPOINT: 'https://fixture.invalid/mcp',
    });
    const fetcher = vi.fn(async (_method: unknown) => Response.json({ enabled: false }));
    const replies = [
      { enabled: true },
      { servers: [{ id: 'one', slug: 'n8n-org-chart' }] },
      {
        server: {
          endpoint: 'https://other.invalid/mcp',
          mode: 'custom',
          allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
          configRevision: 1,
        },
        status: { ready: true, configRevision: 1 },
        channels: ['CTEST'],
      },
    ];
    const log = vi
      .spyOn(console, reason === 'direct-disabled' ? 'log' : 'error')
      .mockImplementation(() => {});
    try {
      expect(
        await main(
          [
            '--instance-dir',
            f.root,
            '--scenario',
            'tests/live/scenarios/l2/mcp-org-chart.json',
            ...(reason === 'direct-disabled' ? [] : ['--switch-mode']),
            '--run',
          ],
          {
            composeProject: 'mcp-check-' + randomUUID(),
            testStack: stack,
            services: stack,
            adminClient: (opts: unknown) =>
              adminClient(
                opts,
                reason === 'endpoint' ? async () => Response.json(replies.shift()) : fetcher,
              ),
          },
        ),
      ).toBe(2);
      expect(log.mock.calls.flat().join(' ')).toContain(
        reason === 'disabled' || reason === 'direct-disabled'
          ? 'mcp_switch_off'
          : reason === 'endpoint'
            ? 'mcp_reference_endpoint_required'
            : 'mcp_test_instance_required',
      );
      expect(stack).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      simulatedHome.mockRestore();
      fs.rmSync(home, { recursive: true });
    }
  },
);
it.each(['compiled', 'stored'])(
  'refuses ordinary scenarios before posting with a %s MCP assignment',
  async (source) => {
    const world = fakeWorld({ answer: stubReply });
    await expect(
      runScenario({
        scenario: stubScenario('ask-resume.json'),
        slack: world.slack,
        identity: { ...identity, assignedMcpServers: source === 'compiled' ? 1 : 0 },
        admin: { mcpAssignmentCount: async () => (source === 'stored' ? 1 : 0) },
        report: { attempts: [] },
        save: () => {},
      }),
    ).rejects.toThrow('ordinary_scenario_requires_no_mcp');
    expect(world.methods).not.toContain('chat.postMessage');
  },
);

it('blocks an ordinary stub before posting without the admin token to verify stored assignments', async () => {
  const world = fakeWorld({ answer: stubReply });
  await expect(
    liveRunScenario({
      scenario: stubScenario('ask-resume.json'),
      slack: world.slack,
      identity: { ...identity, assignedMcpServers: 0 },
      report: { attempts: [] },
      save: () => {},
    }),
  ).rejects.toMatchObject({ message: 'missing_E2E_ADMIN_TOKEN', blocked: true });
  expect(world.methods).not.toContain('chat.postMessage');
});

it.each(['match', 'missing', 'classification', 'duplicate'])(
  'checks the %s reference inventory against the recorded contract',
  async (variant) => {
    const names = ['lookup_person', 'get_org_chart', 'list_unit_members'];
    const inventory = names.map((name) => ({
      name,
      classification: 'unannotated',
      schemaHash: 'a'.repeat(64),
    }));
    if (variant === 'missing') inventory.splice(0, inventory.length, inventory[1]!);
    if (variant === 'classification') inventory[0]!.classification = 'read_only';
    if (variant === 'duplicate') inventory[0] = inventory[1]!;
    const endpoint = 'https://fixture.invalid/mcp';
    const responses = [
      { enabled: true },
      { servers: [{ id: 'one', slug: 'n8n-org-chart' }] },
      {
        server: {
          endpoint,
          configRevision: 1,
          mode: 'custom',
          allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
        },
        status: { ready: true, configRevision: 1, inventory },
        channels: ['CTEST'],
      },
    ];
    const admin = adminClient(
      {
        origin: 'https://admin.invalid',
        teamId: 'TTEST',
        channelId: 'CTEST',
        token: 'synthetic-admin',
      },
      async () => Response.json(responses.shift()),
    );
    const check = admin.checkOrgChart(endpoint);
    if (variant === 'match') await expect(check).resolves.toBeUndefined();
    else
      await expect(check).rejects.toMatchObject({
        message: 'mcp_reference_inventory_mismatch',
        blocked: true,
      });
  },
);

async function l2EvidenceFixture() {
  const f = fixture();
  f.setMode('stub');
  const home = fs.mkdtempSync(path.join(tmpdir(), 'mcp-evidence-'));
  fs.symlinkSync(f.root, path.join(home, 'support-agent-mcp-test'));
  const os = await import('node:os');
  const homedir = vi.spyOn(os.default, 'homedir').mockReturnValue(home);
  f.write('.env.testing', {
    ...f.env,
    COMPOSE_PROJECT_NAME: 'support-agent-mcp',
    ADMIN_PUBLIC_URL: 'https://admin.test.invalid:8444',
  });
  const deps = {
    services: () =>
      ['native-answer', 'native-postgres', 'adapter', 'model-stub'].map((service) => ({
        service,
        running: true,
        image: 'fixture',
      })),
    status: () => ({ idle: true, waits: [] }),
    nativeRead: (d: { modelMode?: string }, op: string, body: { runIds?: string[] }) =>
      mockModelRead(d, op, body, 1),
  };
  return {
    f,
    deps,
    cleanup: () => {
      homedir.mockRestore();
      fs.rmSync(home, { recursive: true });
    },
  };
}
it.each(['passed', 'failed'])(
  'keeps raw L2 results out of every evidence file and driver log when %s',
  async (outcome) => {
    const { f, deps, cleanup } = await l2EvidenceFixture();
    const sensitive = 'Synthetic Person <evidence-sentinel@example.invalid>';
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    const artifactDir = path.join(f.root, 'artifacts/native-live');
    function reports() {
      return fs
        .readdirSync(artifactDir, { recursive: true, encoding: 'utf8' })
        .map((file) => path.join(artifactDir, file))
        .filter((file) => fs.statSync(file).isFile())
        .map((file) => fs.readFileSync(file, 'utf8'));
    }
    try {
      const code = await main(
        [
          '--instance-dir',
          f.root,
          '--scenario',
          'tests/live/scenarios/l2/mcp-org-chart.json',
          '--run',
          '--switch-mode',
        ],
        {
          adminClient: () => ({ checkOrgChart: async () => {} }),
          ...deps,
          runScenario: async ({
            report,
            save,
          }: {
            report: { attempts: unknown[] };
            save: () => void;
          }) => {
            report.attempts.push({
              runId: 'fixture',
              rawResult: sensitive,
              answer: { footer: sensitive, chart: { depth: 1, nodes: 1 } },
            });
            save();
            expect(reports().join('')).not.toContain('evidence-sentinel');
            if (outcome === 'failed') throw new LiveError(sensitive);
          },
        },
      );
      expect(code).toBe(outcome === 'passed' ? 0 : 1);
      expect(reports()).toHaveLength(1);
      expect(JSON.parse(reports()[0]!)).toMatchObject({
        outcome,
        depth: 1,
        nodes: 1,
        tool: 'get_org_chart',
      });
      expect(
        [...reports(), ...logs.flatMap((log) => log.mock.calls.flat())].join(' '),
      ).not.toContain('evidence-sentinel');
    } finally {
      logs.forEach((log) => log.mockRestore());
      cleanup();
    }
  },
);

it('saves the original tool IDs before unassigning and resumes a posted L2 request from disk', async () => {
  const { f, deps, cleanup } = await l2EvidenceFixture();
  const sensitive = 'evidence-sentinel@example.invalid';
  const app = answeringApp(() => 'STUB_MCP_RESULT get_org_chart depth=1 nodes=2');
  const tools = fakeTools({ gitlab: 'ti_gitlab' }, [
    { id: 'ti_gitlab', kind: 'gitlab', ready: true },
  ]);
  let interrupt = true;
  const dir = path.join(f.root, 'artifacts/native-live');
  const reportFiles = () =>
    fs
      .readdirSync(dir)
      .map((entry) => path.join(dir, entry, 'report.json'))
      .filter((file) => fs.existsSync(file));
  const options = {
    ...deps,
    delay: async () => {},
    adminClient: () => ({
      ...tools.admin,
      checkOrgChart: async () => {},
      assignment: async () =>
        Object.fromEntries(
          Object.entries(await tools.admin.assignment()).map(([k, v]) => [
            k,
            { ...v, label: sensitive },
          ]),
        ),
      unassign: async (kind: string) => {
        expect(JSON.parse(fs.readFileSync(reportFiles()[0]!, 'utf8')).toolAssignment).toEqual({
          original: { gitlab: { instanceId: 'ti_gitlab' } },
          state: 'changing',
        });
        await tools.admin.unassign(kind);
      },
    }),
    runScenario: (args: Parameters<typeof liveRunScenario>[0]) =>
      liveRunScenario({
        ...args,
        slack: app.slack,
        inspect: async (root: string) => {
          if (interrupt) {
            tools.admin.failAssign = true;
            throw new LiveError(sensitive);
          }
          return app.inspect(root);
        },
      }),
  };
  const args = [
    '--instance-dir',
    f.root,
    '--run',
    '--scenario',
    'tests/live/scenarios/l2/mcp-org-chart.json',
  ];
  try {
    expect(await main(args, options)).toBe(1);
    const retained = reportFiles()[0]!;
    expect(JSON.parse(fs.readFileSync(retained, 'utf8'))).toMatchObject({
      reason: 'channel_tool_restore_unconfirmed',
      project: 'support-agent-mcp',
      channel: { teamId: 'TTEST', channelId: 'CTEST' },
      scenario: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      selectedModel: { key: 'fixture' },
      toolAssignment: { restored: false, original: { gitlab: { instanceId: 'ti_gitlab' } } },
      attempts: [{ state: 'waiting', rootTs: '1.1', messageTs: '1.1' }],
    });
    interrupt = false;
    tools.admin.failAssign = false;
    expect(await main([...args, '--resume-report', retained], options)).toBe(0);
    expect(app.posted).toHaveLength(1);
    expect(tools.assignment).toEqual({ gitlab: 'ti_gitlab' });
    const resumed = reportFiles().find((file) => file !== retained)!;
    expect(JSON.parse(fs.readFileSync(resumed, 'utf8'))).toMatchObject({
      outcome: 'passed',
      depth: 1,
      nodes: 2,
      toolAssignment: { restored: true },
      attempts: [{ runId: 'run-1', state: 'passed', answer: { operationId: 'op-1' } }],
    });
    for (const file of reportFiles())
      expect(fs.readFileSync(file, 'utf8')).not.toContain(sensitive);
  } finally {
    cleanup();
  }
});

it.each(['assign', 'remove', 'off', 'other-channel', 'schema-drift'])(
  'guards the %s reference assignment operation',
  async (action) => {
    const endpoint = 'https://example.invalid/mcp',
      id = 'a'.repeat(24),
      fingerprint = 'b'.repeat(64),
      remove = action === 'remove';
    const writes: unknown[] = [];
    const admin = adminClient(
      { origin: 'https://admin.invalid', teamId: 'TTEST', channelId: 'CTEST', token: 'fixture' },
      async (url: string, options: RequestInit) => {
        const target = new URL(url).pathname;
        if (options.method === 'PUT') {
          writes.push(JSON.parse(String(options.body)));
          return Response.json({});
        }
        if (target === '/api/settings/mcp-servers')
          return Response.json({ enabled: action !== 'off' });
        if (target.endsWith('/channels/CTEST/mcp-servers'))
          return Response.json({ serverIds: remove ? [id] : [], fingerprint });
        if (target.endsWith('/' + id))
          return Response.json({
            server: {
              endpoint,
              mode: 'custom',
              allowed: [{ name: 'get_org_chart', schemaHash: 'a'.repeat(64) }],
              configRevision: 1,
            },
            status: {
              configRevision: 1,
              ready: true,
              inventory: ['get_org_chart', 'lookup_person', 'list_unit_members'].map((name) => ({
                name,
                classification: 'unannotated',
                schemaHash: (action === 'schema-drift' ? 'b' : 'a').repeat(64),
              })),
            },
            channels: remove ? ['CTEST'] : action === 'other-channel' ? ['COTHER'] : [],
          });
        return Response.json({ servers: [{ id, slug: 'n8n-org-chart' }] });
      },
    );
    const result = admin.changeOrgChartAssignment(endpoint, !remove);
    if (action === 'off' || action === 'other-channel' || action === 'schema-drift') {
      await expect(result).rejects.toThrow();
      expect(writes).toEqual([]);
    } else {
      await result;
      expect(writes).toEqual([{ serverIds: remove ? [] : [id], fingerprint }]);
    }
  },
);

it('accepts a planning route scenario only with an alternate planning model in sandbox mode', () => {
  const scenario = JSON.parse(
    fs.readFileSync(path.resolve('tests/live/scenarios/coding-planning.json'), 'utf8'),
  );
  expect(() => validateScenario(scenario)).not.toThrow();
  const [routed, confirmed] = scenario.steps;
  for (const invalid of [
    { ...scenario, planningModel: undefined },
    { ...scenario, planningModel: 'opus' },
    { ...scenario, codingModel: 'alternate' },
    { ...scenario, coding: 'off' },
    { ...scenario, steps: [{ ...routed, question: undefined }, confirmed] },
    { ...scenario, steps: [{ ...routed, route: 'yes' }, confirmed] },
    { ...scenario, steps: [routed, { ...confirmed, route: true }] },
  ])
    expect(() => validateScenario(invalid)).toThrow(exactly('invalid_native_scenario'));
});

it('accepts a coding route scenario only with an alternate coding model in sandbox mode', () => {
  const scenario = {
    name: 'coding route',
    covers: ['a code change request goes to the coding model before the plan'],
    budget: { turns: 2, modelRequests: 15 },
    mode: 'tools',
    coding: 'sandbox',
    codingModel: 'alternate',
    requires: ['gitlab'],
    steps: [
      {
        prompt: 'Add SUPPORT_AGENT_CHECK.md to the project, then run a command.',
        contains: ['Confirm plan', 'Acceptance case:'],
        question: true,
        route: true,
      },
      {
        prompt: 'Confirm plan',
        mention: false,
        resume: true,
        contains: ['SUPPORT_AGENT_CHECK.md'],
        sandbox: true,
      },
    ],
  };
  expect(() => validateScenario(scenario)).not.toThrow();
  // A plan handoff after the confirmation stays a valid step too.
  const handoff = {
    ...scenario,
    steps: [
      { ...scenario.steps[0], route: undefined },
      { ...scenario.steps[1], handoff: true },
    ],
  };
  expect(() => validateScenario(handoff)).not.toThrow();
  const first = (change: object) => ({
    ...scenario,
    steps: [{ ...scenario.steps[0], ...change }, scenario.steps[1]],
  });
  for (const invalid of [
    { ...scenario, codingModel: undefined },
    { ...scenario, codingModel: 'opus' },
    { ...scenario, coding: 'off' },
    first({ route: 'yes' }),
    first({ question: undefined }),
    { ...handoff, steps: [handoff.steps[0], { ...handoff.steps[1], resume: undefined }] },
    { ...handoff, steps: [handoff.steps[0], { ...handoff.steps[1], handoff: 'yes' }] },
  ])
    expect(() => validateScenario(invalid)).toThrow(exactly('invalid_native_scenario'));
});

describe('statusChecklist driver checks', () => {
  const identity = {
    installation: {
      teamId: 'T1',
      botUserId: 'UB',
      trustedBotSenders: [{ botId: 'BS', channelIds: ['C1'] }],
    },
    assignedTools: 0,
  };
  const statusMeta = { event_type: RUN_STATUS_TYPE, event_payload: { runId: 'run-1' } };
  const lineBlock = [{ type: 'context', elements: [{ type: 'mrkdwn', text: '_Thinking…_' }] }];
  const checklistBlocks = [
    { type: 'context', elements: [{ type: 'mrkdwn', text: '*Working* · 0/2 done' }] },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '▸ *Inspect logs*\n○ Check deploy' },
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: '_Thinking…_' }] },
  ];

  it('validates statusChecklist only on stub answer steps and classifies status blocks', () => {
    const valid = {
      name: 'stub checklist',
      model: 'stub',
      steps: [{ prompt: 'STUB_STEPS a|b', statusChecklist: true, contains: ['ok'] }],
      isolation: { prompt: 'STUB_RECALL ok', contains: ['STUB_NONE'] },
    };
    expect(() => validateScenario(valid)).not.toThrow();
    for (const invalid of [
      { ...valid, model: 'gateway', covers: ['checklist'], budget: { turns: 2, modelRequests: 4 } },
      { ...valid, steps: [{ ...valid.steps[0], statusChecklist: 'yes' }] },
      { ...valid, steps: [{ ...valid.steps[0], wait: false }] },
      { ...valid, isolation: { ...valid.isolation, statusChecklist: true } },
    ])
      expect(() => validateScenario(invalid)).toThrow(exactly('invalid_native_scenario'));

    expect(classifyStatusBlocks({ blocks: lineBlock })).toEqual({ kind: 'line', stepLines: 0 });
    expect(classifyStatusBlocks({ blocks: checklistBlocks })).toEqual({
      kind: 'checklist',
      stepLines: 2,
    });
    expect(classifyStatusBlocks({ blocks: [{ type: 'divider' }] })).toEqual({
      kind: 'invalid',
      stepLines: 0,
    });
  });

  async function runChecklistCase(
    sequence: Array<{
      delivered?: boolean;
      statusMsgs: Array<{ ts: string; blocks: unknown[]; metadata?: unknown }>;
    }>,
  ) {
    let poll = 0;
    let nextTs = 100;
    const roots = new Map<string, { reqTs: string; prompt: string }>();
    const slack = async (method: string, body: Record<string, unknown> = {}) => {
      if (method === 'auth.test') return { bot_id: 'BS', user_id: 'US', team_id: 'T1' };
      if (method === 'chat.postMessage') {
        const ts = `${++nextTs}.000001`;
        const rootTs = String(body.thread_ts ?? ts);
        roots.set(rootTs, { reqTs: ts, prompt: String(body.text ?? '') });
        return { channel: 'C1', ts };
      }
      if (method === 'conversations.replies') {
        const rootTs = String(body.ts);
        const rec = roots.get(rootTs)!;
        if (rec.prompt.includes('STUB_RECALL')) {
          return {
            messages: [
              { ts: rec.reqTs, user: 'US', text: rec.prompt },
              {
                ts: `${Number(rec.reqTs) + 1}`,
                user: 'UB',
                text: 'STUB_NONE',
                metadata: {
                  event_type: 'support_agent_delivery',
                  event_payload: { operation_id: 'op-iso', answer: true },
                },
              },
            ],
          };
        }
        const frame = sequence[Math.min(poll, sequence.length - 1)]!;
        return {
          messages: [
            { ts: rec.reqTs, user: 'US', text: rec.prompt },
            ...frame.statusMsgs.map((m) => ({
              ts: m.ts,
              user: 'UB',
              text: 'Working…',
              blocks: m.blocks,
              ...('metadata' in m
                ? m.metadata
                  ? { metadata: m.metadata }
                  : {}
                : { metadata: statusMeta }),
            })),
            ...(frame.delivered
              ? [
                  {
                    ts: `${Number(rec.reqTs) + 5}`,
                    user: 'UB',
                    text: 'checklist complete',
                    metadata: {
                      event_type: 'support_agent_delivery',
                      event_payload: { operation_id: 'op-1', answer: true },
                    },
                  },
                ]
              : []),
          ],
        };
      }
      return {};
    };
    const inspect = async (rootTs: string) => {
      const rec = roots.get(rootTs)!;
      if (rec.prompt.includes('STUB_RECALL')) {
        return {
          runId: 'run-iso',
          messageTs: rec.reqTs,
          active: false,
          delivery: {
            outcome: 'delivered',
            operation_id: 'op-iso',
            slack_ts: `${Number(rec.reqTs) + 1}`,
            sha256: hash('STUB_NONE'),
            bytes: Buffer.byteLength('STUB_NONE'),
          },
        };
      }
      const frame = sequence[Math.min(poll, sequence.length - 1)]!;
      poll += 1;
      return {
        runId: 'run-1',
        messageTs: rec.reqTs,
        active: !frame.delivered,
        delivery: frame.delivered
          ? {
              outcome: 'delivered',
              operation_id: 'op-1',
              slack_ts: `${Number(rec.reqTs) + 5}`,
              sha256: hash('checklist complete'),
              bytes: Buffer.byteLength('checklist complete'),
            }
          : null,
      };
    };
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const report: { attempts: Array<Record<string, unknown>> } = { attempts: [] };
      await runScenario({
        scenario: {
          name: 'stub-checklist-driver',
          model: 'stub',
          steps: [
            {
              prompt:
                'STUB_HOLD 6\nSTUB_STEPS Inspect logs|Check deploy\nSTUB_REPLY checklist complete',
              statusChecklist: true,
              contains: ['checklist complete'],
            },
          ],
          isolation: { prompt: 'STUB_RECALL checklist complete', contains: ['STUB_NONE'] },
        },
        slack,
        identity,
        report,
        save: () => {},
        delay: async (ms: number) => {
          now += ms;
        },
        inspect,
      });
      return report;
    } finally {
      vi.restoreAllMocks();
    }
  }

  it('passes when the initial status line upgrades in place on the same ts and deletes after delivery', async () => {
    const report = await runChecklistCase([
      { statusMsgs: [{ ts: '101.500001', blocks: lineBlock }] },
      { statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] },
      { delivered: true, statusMsgs: [] },
    ]);
    expect(report.attempts[0]?.statusChecklist).toEqual({
      observedInitialLine: true,
      upgradedInPlace: true,
      stepLines: 2,
      cleared: true,
    });
    expect(JSON.stringify(report.attempts[0]?.statusChecklist)).not.toContain('101.500001');
  });

  it('rejects a replacement ts, duplicate status messages, missed initial line, invalid blocks and surviving status', async () => {
    await expect(
      runChecklistCase([
        { statusMsgs: [{ ts: '101.500001', blocks: lineBlock }] },
        { statusMsgs: [{ ts: '101.600001', blocks: checklistBlocks }] },
      ]),
    ).rejects.toThrow('status_checklist_duplicate_message');

    await expect(
      runChecklistCase([
        {
          statusMsgs: [
            { ts: '101.500001', blocks: lineBlock },
            { ts: '101.600001', blocks: checklistBlocks },
          ],
        },
      ]),
    ).rejects.toThrow('status_checklist_duplicate_message');

    await expect(
      runChecklistCase([{ statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] }]),
    ).rejects.toThrow('status_initial_line_missing');

    await expect(
      runChecklistCase([{ statusMsgs: [{ ts: '101.500001', blocks: [{ type: 'divider' }] }] }]),
    ).rejects.toThrow('status_checklist_invalid_blocks');

    await expect(
      runChecklistCase([
        { statusMsgs: [{ ts: '101.500001', blocks: lineBlock }] },
        { statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] },
        { delivered: true, statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] },
      ]),
    ).rejects.toThrow('status_checklist_survived_answer');

    // Surviving message at original ts even when its metadata was stripped must fail cleanup.
    await expect(
      runChecklistCase([
        { statusMsgs: [{ ts: '101.500001', blocks: lineBlock }] },
        { statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] },
        {
          delivered: true,
          statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks, metadata: undefined }],
        },
      ]),
    ).rejects.toThrow('status_checklist_survived_answer');

    // Replacement status message appearing during cleanup must fail as duplicate.
    await expect(
      runChecklistCase([
        { statusMsgs: [{ ts: '101.500001', blocks: lineBlock }] },
        { statusMsgs: [{ ts: '101.500001', blocks: checklistBlocks }] },
        { delivered: true, statusMsgs: [{ ts: '101.700001', blocks: checklistBlocks }] },
      ]),
    ).rejects.toThrow('status_checklist_duplicate_message');
  });
});
