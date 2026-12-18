/**
 * The CLI runtime's gate on the GitLab writes: its own
 * `CODING_PUBLISH` must be `on`, checked before any upstream call. Reads work
 * either way. An update of the agent's section reads the merge request whole
 * and unredacted first and sends a person's text back unchanged. A state
 * change reads it first too and goes only to the task's own merge request,
 * and so does marking a draft ready, and a run's reply in a discussion.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliInstanceRegistry,
  handleGitlab,
  initialGitlabState,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import {
  MENTION_REFUSALS,
  validateGitlabOperation,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import type { GitlabFetch } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import {
  BOT_END,
  BOT_START,
  PIPELINE_RUNNING_LINE,
} from '../../src/integrations/gitlab/mr-bot-section.js';
import { fakePem } from './helpers/secret-fixtures.js';

const TEAM = 'T0TEAM1';
const INSTANCE = 'ti_0000000000000001';
const HOST = 'gitlab.example.invalid';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const UPLOAD_URL = '/uploads/66dbcd21ec5d24ed6ea225176098d52b/screenshot.png';
const TASK = '0123456789abcdef'.repeat(2);
const SECTION = `${BOT_START}\nNew section.\n[task:${TASK}]\n${BOT_END}`;
/** The open task MR !3 as GitLab answers it; `description` around the stored section. */
const taskMr = (fields: Record<string, unknown> = {}, before = '', after = '') => ({
  iid: 3,
  project_id: 4242,
  source_project_id: 4242,
  target_project_id: 4242,
  lock_version: 5,
  title: 'support-agent: T',
  state: 'opened',
  source_branch: `support-agent/${TASK.slice(0, 16)}`,
  target_branch: 'main',
  description: `${before}${BOT_START}\nold\n[task:${TASK}]\n${BOT_END}${after}`,
  ...fields,
});

const SHA = 'c'.repeat(40);
const USERS = [
  { id: 21, username: 'CodeReviewer', state: 'active' },
  { id: 22, username: 'gone', state: 'blocked' },
];

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: RequestInit['body'];
}

/**
 * A ready GitLab instance behind a fake GitLab that records every request.
 * `mr` answers the read of merge request !3, `put` its update.
 */
function runtime(
  codingPublish?: boolean,
  mr: () => Response | Promise<Response> = () => Response.json(taskMr()),
  put?: (init: RequestInit) => Response,
  onUsers: () => void = () => {},
  users?: () => Response,
) {
  const seen: Seen[] = [];
  const fetchImpl: GitlabFetch = async (url, init) => {
    seen.push({
      method: init.method ?? 'GET',
      path: url.pathname,
      headers: init.headers as Record<string, string>,
      body: init.body,
    });
    if (url.pathname === '/api/v4/users') {
      onUsers();
      if (users) return users();
      const wanted = (url.searchParams.get('username') ?? '').toLowerCase();
      return Response.json(USERS.filter((user) => user.username.toLowerCase() === wanted));
    }
    if (url.pathname.endsWith('/uploads'))
      return Response.json(
        {
          url: UPLOAD_URL,
          full_path: `/-/project/4242${UPLOAD_URL}`,
          markdown: `![screenshot](${UPLOAD_URL})`,
        },
        { status: 201 },
      );
    if (init.method === 'PUT' && put) return put(init);
    if (init.method === 'POST' || init.method === 'PUT')
      return Response.json({ iid: 3, title: 'T', state: 'opened' }, { status: 201 });
    if (url.pathname.endsWith('/merge_requests/3')) return mr();
    return Response.json({ id: 4242, path_with_namespace: 'group/app' });
  };
  const registry = new CliInstanceRegistry({
    admitted: {
      gitlab: new Set([HOST]),
      atlassian: new Set(),
      datadog: new Set(),
      cloudflare: new Set(),
    },
    ...(codingPublish === undefined ? {} : { codingPublish }),
  });
  registry.install({
    instance: {
      id: INSTANCE,
      teamId: TEAM,
      kind: 'gitlab',
      label: 'GitLab (test)',
      host: HOST,
      settings: {},
      credentialVersion: 1,
      hasCredential: true,
    },
    unusable: null,
    gitlab: {
      credential: 'runtime-held-secret',
      state: { ...initialGitlabState(HOST), ready: true, status: 'ready', detail: 'test' },
      fetchImpl,
    },
  });
  setInstanceRegistry(registry);
  return seen;
}

const call = (operation: string, args: Record<string, unknown>) => ({
  instanceId: INSTANCE,
  teamId: TEAM,
  operation,
  operationArgs: validateGitlabOperation(operation, args),
  timeoutMs: 10_000,
  maxOutputBytes: 100_000,
});

const writes = [
  call('create_merge_request', {
    project: 'group/app',
    source_branch: 'support-agent/t1',
    target_branch: 'main',
    title: 'T',
    description: 'D',
  }),
  call('update_merge_request', {
    project: 'group/app',
    merge_request_iid: 3,
    bot_section: SECTION,
    expected_target_branch: 'main',
  }),
  call('upload_project_file', {
    project: 'group/app',
    file_name: 'screenshot.png',
    content_base64: PNG.toString('base64'),
  }),
];
const read = call('get_project', { project: 'group/app' });
const stateChange = (state_event: 'close' | 'reopen', fields: Record<string, unknown> = {}) =>
  call('set_merge_request_state', {
    project: 4242,
    merge_request_iid: 3,
    state_event,
    task: TASK,
    expected_target_branch: 'main',
    ...fields,
  });

const markReady = (fields: Record<string, unknown> = {}) =>
  call('mark_merge_request_ready', {
    project: 4242,
    merge_request_iid: 3,
    task: TASK,
    expected_target_branch: 'main',
    expected_sha: SHA,
    reviewers: ['codereviewer'],
    ...fields,
  });

afterEach(() => setInstanceRegistry(null));

describe('CODING_PUBLISH in the CLI runtime', () => {
  it.each([
    ['unset', undefined],
    ['off', false],
  ])(
    'refuses every write before any upstream call when %s, while reads work',
    async (_label, on) => {
      const seen = runtime(on);
      for (const body of writes) {
        const result = await handleGitlab(body);
        expect(result).toMatchObject({
          status: 'not_run',
          httpStatus: null,
          refused: `GitLab write ${body.operation} refused: CODING_PUBLISH is not on`,
        });
      }
      expect(seen).toEqual([]);
      expect(await handleGitlab(read)).toMatchObject({ status: 'completed', httpStatus: 200 });
      expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
        'GET /api/v4/projects/group%2Fapp',
      ]);
    },
  );

  it('refuses a write while off even when its arguments or instance are bad', async () => {
    const seen = runtime(false);
    const refusals = [
      { ...writes[0]!, teamId: 'T0OTHER' },
      { ...writes[1]!, operationArgs: { project: 'group/app', merge_request_iid: 3 } },
      { ...writes[2]!, instanceId: 'ti_ffffffffffffffff' },
      stateChange('close'),
      markReady(),
    ];
    for (const body of refusals)
      expect((await handleGitlab(body)).refused).toMatch(/CODING_PUBLISH is not on/);
    expect(seen).toEqual([]);
  });

  it('serves all three writes and the reads when on', async () => {
    const seen = runtime(true);
    const results = [];
    for (const body of writes) results.push(await handleGitlab(body));
    expect(results.map((r) => [r.status, r.httpStatus])).toEqual([
      ['completed', 201],
      ['completed', 201],
      ['completed', 201],
    ]);
    expect(JSON.parse(results[2]!.output)).toMatchObject({ url: UPLOAD_URL });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'POST /api/v4/projects/group%2Fapp/merge_requests',
      'GET /api/v4/projects/group%2Fapp/merge_requests/3',
      'PUT /api/v4/projects/group%2Fapp/merge_requests/3',
      'POST /api/v4/projects/group%2Fapp/uploads',
    ]);
    for (const s of seen) expect(s.headers['private-token']).toBe('runtime-held-secret');
    expect(JSON.parse(seen[2]!.body as string)).toEqual({ description: SECTION, lock_version: 5 });
    const file = (seen[3]!.body as FormData).get('file') as File;
    expect([file.name, file.type, file.size]).toEqual(['screenshot.png', 'image/png', PNG.length]);
    expect(await handleGitlab(read)).toMatchObject({ status: 'completed' });
  });

  it('still re-validates every write when on, before any upstream call', async () => {
    const seen = runtime(true);
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [
        { ...writes[1]!, operationArgs: { ...writes[1]!.operationArgs, state_event: 'close' } },
        /unknown argument "state_event"/,
      ],
      [
        {
          ...writes[0]!,
          operationArgs: { ...writes[0]!.operationArgs, target_branch: 'support-agent/x' },
        },
        /never merge targets/,
      ],
      [
        {
          ...writes[2]!,
          operationArgs: { ...writes[2]!.operationArgs, file_name: 'screenshot.mp4' },
        },
        /is a PNG, but its name ends in \.mp4/,
      ],
      [{ ...writes[2]!, operation: 'create_merge_request' }, /mismatch/],
      [{ ...writes[0]!, host: 'evil.example' }, /unknown transport field/],
    ];
    for (const [body, pattern] of refusals) {
      const result = await handleGitlab(body);
      expect(result.status).toBe('not_run');
      expect(result.refused).toMatch(pattern);
    }
    expect(seen).toEqual([]);
  });
});

describe('merge request description writes', () => {
  it('refuses a slash line on creation without making an upstream call', async () => {
    const seen = runtime(true);
    const create = writes[0]!;
    const answer = await handleGitlab({
      ...create,
      operationArgs: { ...create.operationArgs, description: 'Notes\r\n/example' },
    });
    expect(answer).toMatchObject({
      status: 'not_run',
      refused: expect.stringContaining('lines starting with a slash'),
    });
    expect(seen).toEqual([]);
  });

  it.each([
    ['replacement section', SECTION.replace('New section.', '/example'), ''],
    ['preserved text', SECTION, 'Notes\r\n \r/exAmple\r\n\r\n'],
  ])('refuses a slash line in the %s of an update', async (_source, botSection, before) => {
    const seen = runtime(true, () => Response.json(taskMr({}, before)));
    const update = writes[1]!;
    expect(
      await handleGitlab({
        ...update,
        operationArgs: { ...update.operationArgs, bot_section: botSection },
      }),
    ).toMatchObject({
      status: 'not_run',
      refused: 'GitLab request not sent: description contains a line starting with a slash',
    });
    expect(seen.map((request) => request.method)).toEqual(['GET']);
  });
});

describe("an update of the agent's section", () => {
  const update = writes[1]!;
  const unreadable = 'merge request update not sent: its description could not be read whole';

  it("sends a person's text back whole and unredacted, with only the section replaced", async () => {
    // Text the runtime's redaction would rewrite, and more than a normalized read keeps.
    const before = `Basic setup and Bearer tokens, by a reviewer.\n${'r'.repeat(20_000)}\n\n`;
    const after = `\n\nglpat-reviewer-pasted-0123456789 stays as the reviewer wrote it.`;
    const seen = runtime(true, () => Response.json(taskMr({}, before, after)));
    expect(await handleGitlab(update)).toMatchObject({ status: 'completed', httpStatus: 201 });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'PUT']);
    expect(JSON.parse(seen[1]!.body as string)).toEqual({
      description: `${before}${SECTION}${after}`,
      // The version read: GitLab refuses the write if a person saved since.
      lock_version: 5,
    });
  });

  it("keeps a person's secret-shaped text that the read redaction withholds", async () => {
    const before = `Notes.\n${fakePem()}\nexport DEPLOY_TOKEN="fake-person-value"\n\n`;
    const after = `\n\n${['AKIA', 'FAKE000000000000'].join('')} pasted by a reviewer.`;
    const seen = runtime(true, () => Response.json(taskMr({}, before, after)));
    const result = await handleGitlab(update);
    expect(result).toMatchObject({ status: 'completed', httpStatus: 201 });
    expect(JSON.parse(seen[1]!.body as string)).toMatchObject({
      description: `${before}${SECTION}${after}`,
    });
    // The same text in a read leaves the runtime redacted.
    const read = await handleGitlab({
      ...update,
      operation: 'get_merge_request',
      operationArgs: validateGitlabOperation('get_merge_request', {
        project: 'group/app',
        merge_request_iid: 3,
      }),
    });
    const description = (JSON.parse(read.output) as { description: string }).description;
    expect(description).toBe(
      `Notes.\n[private key withheld]\nexport DEPLOY_TOKEN="[redacted]"\n\n${BOT_START}\nold\n[task:${TASK}]\n${BOT_END}\n\n[redacted] pasted by a reviewer.`,
    );
  });

  it('takes a section a person saved with CRLF line endings; their text keeps its bytes', async () => {
    const before = 'Reviewer notes.\r\nSecond line: `/example`.\r\n\r\n';
    const crlf = taskMr({}, before);
    const seen = runtime(true, () =>
      Response.json({ ...crlf, description: crlf.description.replace(/(?<!\r)\n/g, '\r\n') }),
    );
    expect(await handleGitlab(update)).toMatchObject({ status: 'completed' });
    expect(JSON.parse(seen[1]!.body as string)).toMatchObject({
      description: `${before}${SECTION}`,
    });
  });

  it('updates without lock_version on a GitLab before 19.7, whose read has none', async () => {
    const seen = runtime(true, () => Response.json(taskMr({ lock_version: undefined })));
    expect(await handleGitlab(update)).toMatchObject({ status: 'completed' });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'PUT']);
    expect(JSON.parse(seen[1]!.body as string)).toEqual({ description: SECTION });
  });

  it('a stale version GitLab refuses (409) is a failure the runtime does not repeat', async () => {
    const seen = runtime(
      true,
      () => Response.json(taskMr()),
      () => Response.json({ message: 'changed' }, { status: 409 }),
    );
    expect(await handleGitlab(update)).toMatchObject({ status: 'failed', httpStatus: 409 });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'PUT']);
  });

  it.each<[string, () => Response, string]>([
    ['a failed read', () => Response.json({ message: '500' }, { status: 500 }), unreadable],
    [
      'a missing merge request',
      () => Response.json({ message: '404' }, { status: 404 }),
      unreadable,
    ],
    ['an answer that is not JSON', () => new Response('<html>', { status: 200 }), unreadable],
    ['no description field', () => Response.json(taskMr({ description: undefined })), unreadable],
    [
      'an answer over the bound',
      () => Response.json(taskMr({}, 'x'.repeat(9_000_000))),
      unreadable,
    ],
    [
      'a redirect',
      () =>
        new Response(null, {
          status: 301,
          headers: { location: `https://${HOST}/api/v4/projects/4243/merge_requests/3` },
        }),
      unreadable,
    ],
    [
      'another merge request',
      () => Response.json(taskMr({ iid: 4 })),
      'merge request update not sent: GitLab answered another merge request',
    ],
    [
      'a merged merge request',
      () => Response.json(taskMr({ state: 'merged' })),
      'merge request update not sent: the merge request is merged',
    ],
    [
      'a state GitLab does not document (not echoed)',
      () => Response.json(taskMr({ state: 'upstream-state-text' })),
      'merge request update not sent: the merge request is in an unknown state',
    ],
    [
      'a state that is no string',
      () => Response.json(taskMr({ state: { name: 'x' } })),
      'merge request update not sent: the merge request is in an unknown state',
    ],
    [
      'a retarget',
      () => Response.json(taskMr({ target_branch: 'release/1' })),
      'merge request update not sent: the merge request was retargeted',
    ],
    [
      'another source branch',
      () => Response.json(taskMr({ source_branch: 'feature/x' })),
      'merge request update not sent: the merge request is not the task merge request',
    ],
    [
      'a merge request from a fork',
      () => Response.json(taskMr({ source_project_id: 977 })),
      'merge request update not sent: the merge request comes from another project',
    ],
    [
      'a lock_version that is no number',
      () => Response.json(taskMr({ lock_version: '5' })),
      unreadable,
    ],
    // Only an absent field means a GitLab before 19.7; null is a broken answer.
    ['a lock_version of null', () => Response.json(taskMr({ lock_version: null })), unreadable],
    [
      'a description without the task marker',
      () => Response.json(taskMr({ description: `Notes.\n${BOT_START}\nold\n${BOT_END}` })),
      "merge request update not sent: its description no longer carries the task's section",
    ],
    [
      'a description that quotes the marker without the task section',
      () => Response.json(taskMr({ description: `A person's MR, like [task:${TASK}].` })),
      "merge request update not sent: its description no longer carries the task's section",
    ],
    [
      'a quoted start marker above the section',
      () => Response.json(taskMr({}, `Quoting ${BOT_START}\n\nKeep this.\n\n`)),
      "merge request update not sent: its description holds the agent's section markers more than once or out of order",
    ],
  ])('is not sent after %s', async (_label, mr, refused) => {
    const seen = runtime(true, mr);
    expect(await handleGitlab(update)).toMatchObject({ status: 'not_run', refused });
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('binds a numeric project: the same IID in another project is another merge request', async () => {
    const seen = runtime(true, () => Response.json(taskMr({ project_id: 4243 })));
    const numeric = call('update_merge_request', {
      project: 4242,
      merge_request_iid: 3,
      bot_section: SECTION,
      expected_target_branch: 'main',
    });
    expect(await handleGitlab(numeric)).toMatchObject({
      status: 'not_run',
      refused: 'merge request update not sent: GitLab answered another merge request',
    });
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('sets the title only while it is still the expected one', async () => {
    const withTitle = (expected: string) =>
      call('update_merge_request', {
        project: 'group/app',
        merge_request_iid: 3,
        title: 'support-agent: T2',
        expected_title: expected,
        bot_section: SECTION,
        expected_target_branch: 'main',
      });
    let seen = runtime(true);
    await handleGitlab(withTitle('support-agent: T'));
    expect(JSON.parse(seen[1]!.body as string)).toMatchObject({ title: 'support-agent: T2' });
    seen = runtime(true);
    await handleGitlab(withTitle('support-agent: before a person renamed it'));
    expect(JSON.parse(seen[1]!.body as string)).not.toHaveProperty('title');
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a title alone', { title: 'T2' }, /title and expected_title go together/],
    [
      'a title alone over an expected one',
      { title: 'T2', expected_title: 'support-agent: T' },
      /bot_section is required/,
    ],
    [
      'a title without the expected one',
      { title: 'T2', bot_section: SECTION, expected_target_branch: 'main' },
      /title and expected_title go together/,
    ],
  ])('refuses %s before any request: no write is blind', async (_label, fields, refused) => {
    const seen = runtime(true);
    // Sent as the transport would carry it, past the agent's own validation.
    const raw = {
      ...call('get_project', { project: 'group/app' }),
      operation: 'update_merge_request',
      operationArgs: { project: 'group/app', merge_request_iid: 3, ...fields },
    };
    const answer = await handleGitlab(raw);
    expect(answer).toMatchObject({ status: 'not_run' });
    expect((answer as { refused: string }).refused).toMatch(refused);
    expect(seen).toEqual([]);
  });
});

describe("a state change of the task's merge request", () => {
  const closedByBot = { state: 'closed', closed_by: { id: 4242, username: 'support-bot' } };
  const notSent = (event: string, reason: string) => `merge request ${event} not sent: ${reason}`;

  it('closes the open task merge request with only the state event', async () => {
    const seen = runtime(true);
    expect(await handleGitlab(stateChange('close'))).toMatchObject({ status: 'completed' });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /api/v4/projects/4242/merge_requests/3',
      'PUT /api/v4/projects/4242/merge_requests/3',
    ]);
    expect(JSON.parse(seen[1]!.body as string)).toEqual({ state_event: 'close', lock_version: 5 });
    for (const s of seen) expect(s.headers['private-token']).toBe('runtime-held-secret');
  });

  it("reopens a task merge request the token's own user closed", async () => {
    const seen = runtime(true, () => Response.json(taskMr(closedByBot)));
    expect(await handleGitlab(stateChange('reopen'))).toMatchObject({ status: 'completed' });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /api/v4/projects/4242/merge_requests/3',
      'GET /api/v4/user',
      'PUT /api/v4/projects/4242/merge_requests/3',
    ]);
    expect(JSON.parse(seen[2]!.body as string)).toEqual({ state_event: 'reopen', lock_version: 5 });
  });

  it.each<[string, 'close' | 'reopen', () => Response, string]>([
    [
      'a closed merge request',
      'close',
      () => Response.json(taskMr({ state: 'closed' })),
      notSent('close', 'the merge request is closed'),
    ],
    [
      'a merged merge request',
      'close',
      () => Response.json(taskMr({ state: 'merged' })),
      notSent('close', 'the merge request is merged'),
    ],
    [
      'an open merge request',
      'reopen',
      () => Response.json(taskMr()),
      notSent('reopen', 'the merge request is opened'),
    ],
    [
      'a merged merge request',
      'reopen',
      () => Response.json(taskMr({ state: 'merged' })),
      notSent('reopen', 'the merge request is merged'),
    ],
    [
      'another source branch',
      'close',
      () => Response.json(taskMr({ source_branch: 'feature/x' })),
      notSent('close', 'the merge request is not the task merge request'),
    ],
    [
      "another task's branch",
      'close',
      () => Response.json(taskMr({ source_branch: 'support-agent/fedcba9876543210' })),
      notSent('close', 'the merge request is not the task merge request'),
    ],
    [
      'a retarget',
      'close',
      () => Response.json(taskMr({ target_branch: 'release/1' })),
      notSent('close', 'the merge request was retargeted'),
    ],
    [
      'a merge request from a fork',
      'close',
      () => Response.json(taskMr({ source_project_id: 977 })),
      notSent('close', 'the merge request comes from another project'),
    ],
    [
      'the same IID in another project',
      'close',
      () => Response.json(taskMr({ project_id: 4243 })),
      notSent('close', 'GitLab answered another merge request'),
    ],
    [
      'a description without the task section',
      'close',
      () => Response.json(taskMr({ description: `A person's MR, like [task:${TASK}].` })),
      notSent('close', "its description no longer carries the task's section"),
    ],
    [
      "another task's marker",
      'close',
      () =>
        Response.json(
          taskMr({ description: `${BOT_START}\nold\n[task:${'f'.repeat(32)}]\n${BOT_END}` }),
        ),
      notSent('close', "its description no longer carries the task's section"),
    ],
    [
      'a failed read',
      'close',
      () => Response.json({ message: '500' }, { status: 500 }),
      notSent('close', 'its description could not be read whole'),
    ],
  ])('is not sent for %s (%s)', async (_label, event, mr, refused) => {
    const seen = runtime(true, mr);
    expect(await handleGitlab(stateChange(event))).toMatchObject({ status: 'not_run', refused });
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('never reopens a merge request a person closed, or one whose closer is unknown', async () => {
    for (const closedBy of [{ id: 977, username: 'reviewer' }, null, undefined]) {
      const seen = runtime(true, () =>
        Response.json(taskMr({ state: 'closed', closed_by: closedBy })),
      );
      expect(await handleGitlab(stateChange('reopen'))).toMatchObject({
        status: 'not_run',
        refused: notSent(
          'reopen',
          'a person closed the merge request, so only a person reopens it',
        ),
      });
      expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
    }
  });

  it('refuses a project path, another event and a missing task before any request', async () => {
    const seen = runtime(true);
    const raw = (fields: Record<string, unknown>) => ({
      ...read,
      operation: 'set_merge_request_state',
      operationArgs: {
        project: '4242',
        merge_request_iid: 3,
        state_event: 'close',
        task: TASK,
        expected_target_branch: 'main',
        ...fields,
      },
    });
    for (const [fields, pattern] of [
      [{ project: 'group/app' }, /must be the numeric project ID/],
      [{ state_event: 'merge' }, /state_event must be one of close, reopen/],
      [{ task: undefined }, /task must be a workspace ID/],
      [{ task: 'abc' }, /task must be a workspace ID/],
      [{ expected_target_branch: undefined }, /expected_target_branch is required/],
      [{ title: 'T' }, /unknown argument "title"/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const answer = await handleGitlab(raw(fields));
      expect(answer.status).toBe('not_run');
      expect(answer.refused).toMatch(pattern);
    }
    expect(seen).toEqual([]);
  });
});

describe("marking the task's draft merge request ready", () => {
  const draftMr = (fields: Record<string, unknown> = {}) =>
    Response.json(
      taskMr({
        title: 'Draft: Fix the filter',
        draft: true,
        sha: SHA,
        reviewers: [{ id: 11, username: 'someone' }],
        ...fields,
      }),
    );
  const notSent = (reason: string) => `merge request ready not sent: ${reason}`;

  it.each([
    { title: 'x'.repeat(249), draft: false, reason: 'too long' },
    {
      title: 'Draft: held for review',
      draft: true,
      reason: 'publish again to continue on the draft',
    },
  ])(
    'refuses a draft transition with reason $reason before writing',
    async ({ title, draft, reason }) => {
      const seen = runtime(true, () => draftMr({ title, draft }));
      const answer = await handleGitlab(
        call('mark_merge_request_draft', {
          project: 4242,
          merge_request_iid: 3,
          task: TASK,
          expected_target_branch: 'main',
          expected_sha: SHA,
        }),
      );
      expect(answer).toMatchObject({
        status: 'not_run',
        refused: expect.stringContaining(reason),
      });
      expect(seen.map((request) => request.method)).toEqual(['GET']);
    },
  );

  it('drops the draft prefix and adds the reviewers to the current ones in one PUT', async () => {
    const seen = runtime(true, () => draftMr());
    expect(await handleGitlab(markReady())).toMatchObject({ status: 'completed' });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /api/v4/users',
      'GET /api/v4/projects/4242/merge_requests/3',
      'PUT /api/v4/projects/4242/merge_requests/3',
    ]);
    expect(JSON.parse(seen[2]!.body as string)).toEqual({
      title: 'Fix the filter',
      reviewer_ids: [11, 21],
      lock_version: 5,
    });
    for (const s of seen) expect(s.headers['private-token']).toBe('runtime-held-secret');
  });

  it('sends only what is missing, and nothing when the MR is ready with every reviewer', async () => {
    let seen = runtime(true, () => draftMr({ title: 'Fix', draft: false }));
    await handleGitlab(markReady());
    expect(JSON.parse(seen[2]!.body as string)).toEqual({
      reviewer_ids: [11, 21],
      lock_version: 5,
    });
    seen = runtime(true, () => draftMr({ reviewers: [{ id: 21, username: 'CodeReviewer' }] }));
    await handleGitlab(markReady());
    expect(JSON.parse(seen[2]!.body as string)).toEqual({
      title: 'Fix the filter',
      lock_version: 5,
    });
    seen = runtime(true, () =>
      draftMr({ title: 'Fix', draft: false, reviewers: [{ id: 21, username: 'CodeReviewer' }] }),
    );
    const answer = await handleGitlab(markReady());
    expect(answer).toMatchObject({ status: 'completed', httpStatus: 200 });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
    expect(JSON.parse(answer.output)).toMatchObject({
      iid: 3,
      title: 'Fix',
      draft: false,
      reviewers: [{ id: 21, username: 'CodeReviewer' }],
    });
    expect(JSON.parse(answer.output)).not.toHaveProperty('description');
    seen = runtime(true, () => draftMr({ title: 'Fix', draft: false }));
    await handleGitlab(markReady({ reviewers: [] }));
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('reads the head after the reviewer lookups, so a push during them refuses the write', async () => {
    let pushed = false;
    const seen = runtime(
      true,
      () => draftMr(pushed ? { sha: 'd'.repeat(40) } : {}),
      undefined,
      () => {
        pushed = true;
      },
    );
    expect(await handleGitlab(markReady())).toMatchObject({
      status: 'not_run',
      refused: notSent(
        'the merge request has another head commit than the one whose pipeline passed',
      ),
    });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
  });

  it.each([
    ['published as draft', PIPELINE_RUNNING_LINE + '\n'],
    ['drafted manually after publication', ''],
  ])('describes an accepted failed pipeline for an MR %s', async (_label, pipelineLine) => {
    const section = `${BOT_START}\n${pipelineLine}[task:${TASK}]\n${BOT_END}`;
    const seen = runtime(true, () => draftMr({ description: `Intro.\n${section}\nOutro.` }));
    expect(await handleGitlab(markReady({ accepted_failed_pipeline_id: 42 }))).toMatchObject({
      status: 'completed',
    });
    expect(JSON.parse(seen[2]!.body as string).description).toBe(
      `Intro.\n${BOT_START}\nPipeline: 42 failed on ${SHA.slice(0, 12)}. An authorized person accepted the failures proven on the target branch. Marked ready.\n[task:${TASK}]\n${BOT_END}\nOutro.`,
    );
  });

  it('refuses a readiness write that would resend a slash line', async () => {
    const section = `${BOT_START}\n## How I verified\n\n${PIPELINE_RUNNING_LINE}\n[task:${TASK}]\n${BOT_END}`;
    const seen = runtime(true, () => draftMr({ description: `/example\n\n${section}` }));
    expect(await handleGitlab(markReady({ reviewers: [] }))).toMatchObject({
      status: 'not_run',
      refused: 'GitLab request not sent: description contains a line starting with a slash',
    });
    expect(seen.map((request) => request.method)).toEqual(['GET']);
  });

  it("replaces the section's running pipeline line, and keeps a person's text", async () => {
    const section = `${BOT_START}\n## How I verified\n\n${PIPELINE_RUNNING_LINE}\n[task:${TASK}]\n${BOT_END}`;
    let seen = runtime(true, () =>
      draftMr({ description: `Intro by a person.\n\n${section}\n\nOutro.` }),
    );
    await handleGitlab(markReady());
    expect(JSON.parse(seen[2]!.body as string)).toEqual({
      title: 'Fix the filter',
      reviewer_ids: [11, 21],
      description: `Intro by a person.\n\n${BOT_START}\n## How I verified\n\nPipeline: passed on ${SHA.slice(0, 12)}; marked ready.\n[task:${TASK}]\n${BOT_END}\n\nOutro.`,
      lock_version: 5,
    });
    seen = runtime(true, () =>
      draftMr({
        title: 'Fix',
        draft: false,
        reviewers: [{ id: 21, username: 'CodeReviewer' }],
        description: section,
      }),
    );
    await handleGitlab(markReady());
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET', 'PUT']);
    expect(Object.keys(JSON.parse(seen[2]!.body as string)).sort()).toEqual([
      'description',
      'lock_version',
    ]);
  });

  it.each<[string, () => Response, Record<string, unknown>, string, boolean]>([
    [
      'a moved head',
      () => draftMr({ sha: 'd'.repeat(40) }),
      {},
      notSent('the merge request has another head commit than the one whose pipeline passed'),
      true,
    ],
    [
      'a missing head',
      () => draftMr({ sha: undefined }),
      {},
      notSent('the merge request has another head commit than the one whose pipeline passed'),
      false,
    ],
    ...['', 'abc123', 'D'.repeat(40), 'd'.repeat(39)].map(
      (sha): [string, () => Response, Record<string, unknown>, string, boolean] => [
        `an invalid head "${sha}"`,
        () => draftMr({ sha }),
        {},
        notSent('the merge request has another head commit than the one whose pipeline passed'),
        false,
      ],
    ),
    [
      'a missing IID',
      () => draftMr({ iid: undefined }),
      {},
      notSent('GitLab answered another merge request'),
      false,
    ],
    [
      'a missing project ID',
      () => draftMr({ project_id: undefined }),
      {},
      notSent('GitLab answered another merge request'),
      false,
    ],
    ...[
      ['an IID of 0', { iid: 0 }, 'GitLab answered another merge request'],
      ['a negative project ID', { project_id: -4242 }, 'GitLab answered another merge request'],
      [
        'a source project ID of 0',
        { source_project_id: 0 },
        'the merge request comes from another project',
      ],
      ['an empty target branch', { target_branch: '' }, 'the merge request was retargeted'],
      [
        'an empty source branch',
        { source_branch: '' },
        'the merge request is not the task merge request',
      ],
    ].map(
      ([label, fields, reason]): [
        string,
        () => Response,
        Record<string, unknown>,
        string,
        boolean,
      ] => [
        label as string,
        () => draftMr(fields as Record<string, unknown>),
        {},
        notSent(reason as string),
        false,
      ],
    ),
    [
      'a missing source project ID',
      () => draftMr({ source_project_id: undefined }),
      {},
      notSent('the merge request comes from another project'),
      false,
    ],
    [
      'a closed MR',
      () => draftMr({ state: 'closed' }),
      {},
      notSent('the merge request is closed'),
      true,
    ],
    [
      'a merged MR',
      () => draftMr({ state: 'merged' }),
      {},
      notSent('the merge request is merged'),
      true,
    ],
    [
      'a locked MR',
      () => draftMr({ state: 'locked' }),
      {},
      notSent('the merge request is locked'),
      false,
    ],
    [
      'a retarget',
      () => draftMr({ target_branch: 'release/1' }),
      {},
      notSent('the merge request was retargeted'),
      true,
    ],
    [
      'a missing target branch',
      () => draftMr({ target_branch: undefined }),
      {},
      notSent('the merge request was retargeted'),
      false,
    ],
    [
      "another task's MR",
      () => draftMr({ source_branch: 'feature/x' }),
      {},
      notSent('the merge request is not the task merge request'),
      true,
    ],
    [
      'a fork',
      () => draftMr({ source_project_id: 99 }),
      {},
      notSent('the merge request comes from another project'),
      true,
    ],
    [
      'an unknown reviewer',
      () => draftMr(),
      { reviewers: ['nobody'] },
      notSent('the reviewer @nobody is not a GitLab user'),
      true,
    ],
    [
      'a blocked reviewer',
      () => draftMr(),
      { reviewers: ['gone'] },
      notSent('the reviewer @gone is not an active user'),
      true,
    ],
    [
      'unreadable reviewers',
      () => draftMr({ reviewers: [{ username: 'x' }] }),
      {},
      notSent('its reviewers could not be read'),
      false,
    ],
    [
      'a draft title with no other text',
      () => draftMr({ title: 'Draft: [Draft]' }),
      {},
      notSent('its title has no text besides the draft mark'),
      true,
    ],
    ...[0, -11, 1.5, '11'].map(
      (id): [string, () => Response, Record<string, unknown>, string, boolean] => [
        `a current reviewer with the ID ${JSON.stringify(id)}`,
        () => draftMr({ reviewers: [{ id, username: 'someone' }] }),
        {},
        notSent('its reviewers could not be read'),
        false,
      ],
    ),
    [
      'a forbidden read',
      () => Response.json({ message: '403 Forbidden' }, { status: 403 }),
      {},
      notSent('GitLab refused the read (HTTP 403)'),
      true,
    ],
    [
      'a failed read',
      () => Response.json({ message: 'boom' }, { status: 502 }),
      {},
      notSent('its description could not be read whole'),
      false,
    ],
  ])('is not sent for %s', async (_label, mr, fields, refused, final) => {
    const seen = runtime(true, mr);
    const answer = await handleGitlab(markReady(fields));
    expect(answer).toMatchObject({ status: 'not_run', refused });
    expect(answer.final === true).toBe(final);
    expect(seen.map((s) => s.method).filter((method) => method !== 'GET')).toEqual([]);
  });

  it('never quotes a merge request state GitLab does not document in a refusal', async () => {
    runtime(true, () => draftMr({ state: 'runtime-held-secret' }));
    const answer = await handleGitlab(markReady());
    expect(answer).toMatchObject({
      status: 'not_run',
      refused: notSent('the merge request is in an unknown state'),
      output: notSent('the merge request is in an unknown state'),
    });
    expect(JSON.stringify(answer)).not.toContain('runtime-held-secret');
  });

  it.each<[string, unknown, string, boolean]>([
    ['no user', [], 'the reviewer @codereviewer is not a GitLab user', true],
    [
      'only other users',
      [{ id: 30, username: 'someone', state: 'active' }],
      'the reviewer @codereviewer is not a GitLab user',
      true,
    ],
    [
      'a record without its ID',
      [{ username: 'CodeReviewer', state: 'active' }],
      'the reviewer @codereviewer could not be looked up',
      false,
    ],
    [
      'a record without its state',
      [{ id: 21, username: 'CodeReviewer' }],
      'the reviewer @codereviewer could not be looked up',
      false,
    ],
    [
      'a partial list',
      [{ id: 30, username: 'someone', state: 'active' }, null],
      'the reviewer @codereviewer could not be looked up',
      false,
    ],
    ['no list', { message: 'odd' }, 'the reviewer @codereviewer could not be looked up', false],
    ...[
      { id: 0, username: 'someone', state: 'active' },
      { id: -3, username: 'someone', state: 'active' },
      { id: 1.5, username: 'someone', state: 'active' },
      { id: 30, username: '', state: 'active' },
      { id: 30, username: 'someone', state: '' },
    ].map((record): [string, unknown, string, boolean] => [
      `a record ${JSON.stringify(record)}`,
      [record],
      'the reviewer @codereviewer could not be looked up',
      false,
    ]),
  ])('looks a reviewer up: %s', async (_label, answer, reason, final) => {
    const seen = runtime(
      true,
      () => draftMr(),
      undefined,
      () => {},
      () => Response.json(answer),
    );
    const result = await handleGitlab(markReady());
    expect(result).toMatchObject({ status: 'not_run', refused: notSent(reason) });
    expect(result.final === true).toBe(final);
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it("sends nothing when the reads used up the call's time", async () => {
    const seen = runtime(true, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return draftMr();
    });
    expect(await handleGitlab({ ...markReady(), timeoutMs: 5 })).toMatchObject({
      status: 'not_run',
      refused: 'GitLab request not sent: the call ran out of time',
    });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'GET']);
  });
});

describe('a reply in a merge request discussion', () => {
  const DISCUSSION = 'd'.repeat(40);
  const reply = (fields: Record<string, unknown>) =>
    call('reply_to_merge_request_discussion', {
      project: 4242,
      merge_request_iid: 3,
      discussion_id: DISCUSSION,
      ...fields,
    });
  const notesPath = `/api/v4/projects/4242/merge_requests/3/discussions/${DISCUSSION}/notes`;

  it('is a write: refused while CODING_PUBLISH is off, before any request', async () => {
    const seen = runtime(false);
    for (const body of [reply({ body: 'Done.' }), reply({ refusal: 'scope' })])
      expect((await handleGitlab(body)).refused).toMatch(/CODING_PUBLISH is not on/);
    expect(seen).toEqual([]);
  });

  it("posts a run's reply only after reading an open task merge request", async () => {
    const seen = runtime(true);
    expect(await handleGitlab(reply({ body: 'Done in abc.' }))).toMatchObject({
      status: 'completed',
    });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /api/v4/projects/4242/merge_requests/3',
      `POST ${notesPath}`,
    ]);
    expect(JSON.parse(seen[1]!.body as string)).toEqual({ body: 'Done in abc.' });
  });

  it.each<[string, Record<string, unknown>, RegExp, boolean]>([
    ['a closed merge request', { state: 'closed' }, /is closed/, true],
    ['a merged merge request', { state: 'merged' }, /is merged/, true],
    ['a person’s branch', { source_branch: 'feature/x' }, /not a task merge request/, true],
    ['a fork', { source_project_id: 99 }, /another project/, true],
  ])("refuses a run's reply on %s", async (_label, fields, reason, final) => {
    const seen = runtime(true, () => Response.json(taskMr(fields)));
    const result = await handleGitlab(reply({ body: 'Done.' }));
    expect(result.refused).toMatch(/^merge request reply not sent: /);
    expect(result.refused).toMatch(reason);
    if (final) expect(result).toMatchObject({ final: true });
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it.each(['access', 'workspace_access'] as const)(
    'sends a fixed refusal (%s) to any merge request, with only its own text',
    async (refusal) => {
      const seen = runtime(true, () => Response.json(taskMr({ source_branch: 'feature/x' })));
      expect(await handleGitlab(reply({ refusal }))).toMatchObject({
        status: 'completed',
      });
      expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`POST ${notesPath}`]);
      expect(JSON.parse(seen[0]!.body as string)).toEqual({ body: MENTION_REFUSALS[refusal] });
    },
  );
});
