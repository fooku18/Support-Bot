/**
 * The CLI runtime's gate on the three GitLab writes: its own
 * `CODING_PUBLISH` must be `on`, checked before any upstream call. Reads work
 * either way. An update of the agent's section reads the merge request whole
 * and unredacted first and sends a person's text back unchanged.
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
const SECTION = `${BOT_START}\nNew section.\n${BOT_END}`;

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: RequestInit['body'];
}

/**
 * A ready GitLab instance behind a fake GitLab that records every request.
 * `mr` answers the read of merge request !3.
 */
function runtime(
  codingPublish?: boolean,
  mr: () => Response = () => Response.json({ iid: 3, description: null }),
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
  }),
  call('upload_project_file', {
    project: 'group/app',
    file_name: 'screenshot.png',
    content_base64: PNG.toString('base64'),
  }),
];
const read = call('get_project', { project: 'group/app' });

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
    expect(JSON.parse(seen[2]!.body as string)).toEqual({ description: SECTION });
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

  it("sends a person's text back whole and unredacted, with only the section replaced", async () => {
    // Text the runtime's redaction would rewrite, and more than a normalized read keeps.
    const before = `Basic setup and Bearer tokens, by a reviewer.\n${'r'.repeat(20_000)}\n\n`;
    const after = `\n\nglpat-reviewer-pasted-0123456789 stays as the reviewer wrote it.`;
    const seen = runtime(true, () =>
      Response.json({ iid: 3, description: `${before}${BOT_START}\nold\n${BOT_END}${after}` }),
    );
    expect(await handleGitlab(update)).toMatchObject({ status: 'completed', httpStatus: 201 });
    expect(seen.map((s) => s.method)).toEqual(['GET', 'PUT']);
    expect(JSON.parse(seen[1]!.body as string)).toEqual({
      description: `${before}${SECTION}${after}`,
    });
  });

  it.each<[string, () => Response]>([
    ['a failed read', () => Response.json({ message: '500' }, { status: 500 })],
    ['a missing merge request', () => Response.json({ message: '404' }, { status: 404 })],
    ['an answer that is not JSON', () => new Response('<html>', { status: 200 })],
    ['another merge request', () => Response.json({ iid: 4, description: 'x' })],
    ['no description field', () => Response.json({ iid: 3 })],
    [
      'an answer over the bound',
      () => Response.json({ iid: 3, description: 'x'.repeat(9_000_000) }),
    ],
  ])('is not sent after %s', async (_label, mr) => {
    const seen = runtime(true, mr);
    expect(await handleGitlab(update)).toMatchObject({
      status: 'not_run',
      refused: 'merge request update not sent: its description could not be read whole',
    });
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('sends a title alone without a read', async () => {
    const seen = runtime(true);
    const title = call('update_merge_request', {
      project: 'group/app',
      merge_request_iid: 3,
      title: 'T2',
    });
    expect(await handleGitlab(title)).toMatchObject({ status: 'completed' });
    expect(seen.map((s) => s.method)).toEqual(['PUT']);
    expect(JSON.parse(seen[0]!.body as string)).toEqual({ title: 'T2' });
  });
});
