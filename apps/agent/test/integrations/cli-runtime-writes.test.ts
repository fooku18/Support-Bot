/**
 * The CLI runtime's gate on the GitLab writes: its own
 * `CODING_PUBLISH` must be `on`, checked before any upstream call. Reads work
 * either way. An update of the agent's section reads the merge request whole
 * and unredacted first and sends a person's text back unchanged. A state
 * change reads it first too and goes only to the task's own merge request.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliInstanceRegistry,
  handleGitlab,
  initialGitlabState,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import { validateGitlabOperation } from '../../src/integrations/gitlab/gitlab-operations.js';
import type { GitlabFetch } from '../../src/integrations/gitlab/gitlab-rest-adapter.js';
import { BOT_END, BOT_START } from '../../src/integrations/gitlab/mr-bot-section.js';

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
  mr: () => Response = () => Response.json(taskMr()),
  put?: () => Response,
) {
  const seen: Seen[] = [];
  const fetchImpl: GitlabFetch = async (url, init) => {
    seen.push({
      method: init.method ?? 'GET',
      path: url.pathname,
      headers: init.headers as Record<string, string>,
      body: init.body,
    });
    if (url.pathname.endsWith('/uploads'))
      return Response.json(
        {
          url: UPLOAD_URL,
          full_path: `/-/project/4242${UPLOAD_URL}`,
          markdown: `![screenshot](${UPLOAD_URL})`,
        },
        { status: 201 },
      );
    if (init.method === 'PUT' && put) return put();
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

  it('takes a section a person saved with CRLF line endings; their text keeps its bytes', async () => {
    const before = 'Reviewer notes.\r\nSecond line.\r\n\r\n';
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
