/**
 * The two operations behind review comments, through the CLI runtime's
 * handler against a fake GitLab: the line lookup and the one write.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliInstanceRegistry,
  handleGitlab,
  initialGitlabState,
  setInstanceRegistry,
} from '../../../tool-runtime/src/main.js';
import {
  isGitlabOperationName,
  validateGitlabOperation,
} from '../../src/integrations/gitlab/gitlab-operations.js';
import {
  locateDiffLine,
  normalizeGitlabOutput,
  type GitlabFetch,
} from '../../src/integrations/gitlab/gitlab-rest-adapter.js';

const HOST = 'gitlab.example.invalid';
const SECRET = 'runtime-held@secret';
const refs = { base_sha: 'a'.repeat(40), start_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40) };
const URL_MR = `https://${HOST}/group/app/-/merge_requests/3`;
const openMr = (fields: Record<string, unknown> = {}) => ({
  iid: 3,
  project_id: 4242,
  source_project_id: 4242,
  target_project_id: 4242,
  title: 'T',
  description: null,
  state: 'opened',
  sha: refs.head_sha,
  diff_refs: refs,
  web_url: URL_MR,
  ...fields,
});
const DIFF = [
  '@@ -10,4 +10,5 @@ function a() {',
  ' keep one',
  '-removed()',
  '+added()  ',
  '+same',
  ' same',
  ' keep two',
  '@@ -60,2 +61,2 @@',
  ' far',
  '-old',
  '+new',
  '\\ No newline at end of file',
  '',
].join('\n');
const file = (fields: Record<string, unknown> = {}) => ({
  old_path: 'src/a.ts',
  new_path: 'src/a.ts',
  diff: DIFF,
  ...fields,
});

afterEach(() => setInstanceRegistry(null));

function runtime(
  options: {
    publish?: boolean;
    mr?: Record<string, unknown>;
    pages?: unknown[][];
    answer?: () => Response;
  } = {},
) {
  const seen: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetchImpl: GitlabFetch = async (url, init) => {
    seen.push({
      method: init.method ?? 'GET',
      path: url.pathname.replace('/api/v4/projects/', ''),
      ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
    });
    if (init.method === 'POST')
      return (
        options.answer?.() ??
        Response.json(
          url.pathname.endsWith('/discussions')
            ? { id: 'd'.repeat(40), notes: [{ id: 77 }] }
            : { id: 78, body: 'x' },
          { status: 201 },
        )
      );
    if (url.pathname.endsWith('/diffs'))
      return Response.json(options.pages?.[Number(url.searchParams.get('page')) - 1] ?? []);
    return Response.json(openMr(options.mr));
  };
  const registry = new CliInstanceRegistry({
    admitted: {
      gitlab: new Set([HOST]),
      atlassian: new Set(),
      datadog: new Set(),
      cloudflare: new Set(),
    },
    codingPublish: options.publish ?? true,
  });
  registry.install({
    instance: {
      id: 'ti_0000000000000001',
      teamId: 'T0TEAM1',
      kind: 'gitlab',
      label: 'GitLab (test)',
      host: HOST,
      settings: {},
      credentialVersion: 1,
      hasCredential: true,
    },
    unusable: null,
    gitlab: {
      credential: SECRET,
      state: { ...initialGitlabState(HOST), ready: true, status: 'ready', detail: 'test' },
      fetchImpl,
    },
  });
  setInstanceRegistry(registry);
  return seen;
}

const send = (operation: string, args: Record<string, unknown>, fields = {}) =>
  handleGitlab({
    instanceId: 'ti_0000000000000001',
    teamId: 'T0TEAM1',
    credentialVersion: 1,
    operation,
    operationArgs: validateGitlabOperation(operation, args),
    timeoutMs: 10_000,
    maxOutputBytes: 200_000,
    ...fields,
  });
const line = (fields: Record<string, unknown> = {}) => ({
  path: 'src/a.ts',
  side: 'new',
  line: 11,
  text: 'added()',
  ...fields,
});
const locate = (lines: unknown[], fields = {}) =>
  send('locate_merge_request_lines', {
    project: 'group/app',
    merge_request_iid: 3,
    head_sha: refs.head_sha,
    lines,
    ...fields,
  });
const comment = (args: Record<string, unknown> = {}, fields = {}) =>
  send(
    'create_merge_request_comment',
    { project: 4242, merge_request_iid: 3, ...refs, body: 'A point.', ...args },
    fields,
  );

describe('the place of a line in a diff', () => {
  const at = (fields: Record<string, unknown>, of = file()) =>
    locateDiffLine(of, line(fields) as never);
  const paths = { old_path: 'src/a.ts', new_path: 'src/a.ts' };

  it('names only the new line if added, the old if removed, and both if unchanged', () => {
    expect(at({})).toEqual({ ...paths, new_line: 11 });
    expect(at({ side: 'old', text: 'removed()' })).toEqual({ ...paths, old_line: 11 });
    const unchanged = { ...paths, old_line: 13, new_line: 14 };
    expect(at({ line: 14, text: 'keep two' })).toEqual(unchanged);
    expect(at({ side: 'old', line: 13, text: 'keep two  ' })).toEqual(unchanged);
    // The second hunk starts from its own numbers.
    expect(at({ line: 62, text: 'new' })).toEqual({ ...paths, new_line: 62 });
  });

  it('keeps both paths of a renamed file', () => {
    expect(at({}, file({ old_path: 'src/old.ts' }))).toEqual({
      old_path: 'src/old.ts',
      new_path: 'src/a.ts',
      new_line: 11,
    });
  });

  it('takes the nearest equal line within 20 lines, and none of two equally near', () => {
    expect(at({ line: 12, text: 'same' })).toEqual({ ...paths, new_line: 12 });
    expect(at({ line: 20, text: 'same' })).toEqual({ ...paths, old_line: 12, new_line: 13 });
    const twice = file({ diff: '@@ -0,0 +1,3 @@\n+x\n+y\n+x' });
    expect(at({ line: 2, text: 'x' }, twice)).toEqual({
      reason: 'two lines with this text are equally near',
    });
    const none = { reason: 'no line with this text within 20 lines in the diff' };
    expect(at({ line: 32 })).toEqual(none);
    expect(at({ side: 'old' })).toEqual(none);
    expect(at({ text: 'absent' })).toEqual(none);
  });

  it('takes a text without a letter or a digit only at the named line', () => {
    const braces = file({ diff: '@@ -0,0 +1,4 @@\n+a() {\n+}\n+\n+end' });
    expect(at({ line: 2, text: '}' }, braces)).toEqual({ ...paths, new_line: 2 });
    expect(at({ line: 3, text: '' }, braces)).toEqual({ ...paths, new_line: 3 });
    for (const text of ['}', ''])
      expect(at({ line: 4, text }, braces)).toEqual({
        reason: expect.stringMatching(/named line does not have this text/),
      });
    expect(at({ line: 1, text: 'end' }, braces)).toEqual({ ...paths, new_line: 4 });
  });

  it.each([
    ['a sensitive file', { new_path: 'config/.env' }, /sensitive/],
    ['a collapsed diff', { collapsed: true }, /does not show/],
    ['a diff that is too large', { too_large: true, diff: '' }, /does not show/],
    ['an empty diff', { diff: '' }, /does not show/],
    ['a cut-off diff', { diff: DIFF.slice(0, DIFF.indexOf('+same')) }, /cut off/],
  ])('gives a reason for %s', (_label, fields, reason) => {
    expect(at({}, file(fields))).toEqual({ reason: expect.stringMatching(reason) });
  });
});

describe('locate_merge_request_lines', () => {
  it('reads page by page until every path is found, and answers refs, project and URL', async () => {
    const others = Array.from({ length: 30 }, (_, i) =>
      file({ old_path: `${i}`, new_path: `${i}` }),
    );
    const secretPath = 'docs/token=abc/readme.md';
    const seen = runtime({
      pages: [others, [...others.slice(1), file({ old_path: 'x', new_path: secretPath })], others],
    });
    const result = await locate([line({ path: '3' }), line({ path: secretPath })]);
    expect(JSON.parse(result.output)).toEqual({
      project_id: 4242,
      web_url: URL_MR,
      ...refs,
      lines: [
        { position: { old_path: '3', new_path: '3', new_line: 11 } },
        // The redaction leaves the paths alone: the write needs them exactly.
        { position: { old_path: 'x', new_path: secretPath, new_line: 11 } },
      ],
    });
    expect(seen.map((s) => s.path)).toEqual([
      'group%2Fapp/merge_requests/3',
      '4242/merge_requests/3/diffs',
      '4242/merge_requests/3/diffs',
    ]);
  });

  it('reads no diff without lines, and names a file that is not in it', async () => {
    const seen = runtime({ pages: [[file({ old_path: 'src/old.ts' })]] });
    expect(JSON.parse((await locate([])).output)).toMatchObject({ project_id: 4242, lines: [] });
    expect(seen).toHaveLength(1);
    // `path` is the old one on the old side only.
    const { lines } = JSON.parse(
      (
        await locate([
          line({ side: 'old' }),
          line({ side: 'old', path: 'src/old.ts', text: 'old', line: 61 }),
        ])
      ).output,
    );
    expect(lines).toEqual([
      { reason: 'the file is not in the diff on this side' },
      { position: { old_path: 'src/old.ts', new_path: 'src/a.ts', old_line: 61 } },
    ]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a fork', { source_project_id: 9 }, /another project/],
    ['a closed merge request', { state: 'closed' }, /is closed/],
    ['a merged merge request', { state: 'merged' }, /is merged/],
    ['another head commit', { sha: 'd'.repeat(40) }, /another head commit/],
    [
      'diff refs of another head commit',
      { diff_refs: { ...refs, head_sha: 'd'.repeat(40) } },
      /another head commit/,
    ],
    ['a missing diff ref', { diff_refs: { ...refs, start_sha: null } }, /no complete diff/],
  ])('refuses %s', async (_label, mr, reason) => {
    const seen = runtime({ mr });
    expect((await locate([line()])).refused).toMatch(reason);
    expect(seen).toHaveLength(1);
  });

  it('is no model tool and works while the writes are off', async () => {
    runtime({ publish: false });
    expect(isGitlabOperationName('locate_merge_request_lines')).toBe(false);
    expect(isGitlabOperationName('create_merge_request_comment')).toBe(false);
    expect((await locate([])).status).toBe('completed');
  });
});

describe('create_merge_request_comment', () => {
  const position = { old_path: 'src/old.ts', new_path: 'src/a.ts', old_line: 13, new_line: 14 };

  it('posts a thread on a line and a general note, each with its link', async () => {
    const seen = runtime();
    const onLine = await comment({ position, body: 'Ask @someone.' });
    const general = await comment();
    expect(JSON.parse(onLine.output)).toEqual({ id: 77, web_url: `${URL_MR}#note_77` });
    expect(JSON.parse(general.output)).toEqual({ id: 78, web_url: `${URL_MR}#note_78` });
    expect(seen.filter((s) => s.method === 'POST')).toEqual([
      {
        method: 'POST',
        path: '4242/merge_requests/3/discussions',
        body: {
          body: 'Ask @\u2060someone.',
          position: { position_type: 'text', ...refs, ...position },
        },
      },
      { method: 'POST', path: '4242/merge_requests/3/notes', body: { body: 'A point.' } },
    ]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a fork', { source_project_id: 9 }, /another project/],
    ['a closed merge request', { state: 'closed' }, /is closed/],
    ['a merged merge request', { state: 'merged' }, /is merged/],
    ['a push with unchanged diff refs', { sha: 'd'.repeat(40) }, /changed since the review/],
    ['a new base', { diff_refs: { ...refs, base_sha: 'd'.repeat(40) } }, /changed since/],
    ['a new start', { diff_refs: { ...refs, start_sha: 'd'.repeat(40) } }, /changed since/],
    ['a new head', { diff_refs: { ...refs, head_sha: 'd'.repeat(40) } }, /changed since/],
  ])('refuses %s before the write', async (_label, mr, reason) => {
    const seen = runtime({ mr });
    const result = await comment({ position });
    expect(result).toMatchObject({ status: 'not_run' });
    expect(result.refused).toMatch(reason);
    expect(seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('refuses a held credential, the switch off and another credential version unread', async () => {
    let seen = runtime();
    expect((await comment({ body: `See ${SECRET}.` })).refused).toMatch(/holds a credential/);
    expect((await comment({}, { credentialVersion: 2 })).refused).toMatch(/binding changed/);
    expect(seen).toEqual([]);
    seen = runtime({ publish: false });
    expect((await comment()).refused).toMatch(/CODING_PUBLISH is not on/);
    expect(seen).toEqual([]);
  });

  it('never turns a refused position into a general note, nor sends anything again', async () => {
    const outcome = async (answer: () => Response) => {
      const seen = runtime({ answer });
      const result = await comment({ position });
      expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
      return normalizeGitlabOutput({
        operation: 'create_merge_request_comment',
        project: '4242',
        ...result,
        status: result.status as 'completed',
      });
    };
    const refused = await outcome(() =>
      Response.json(
        { message: '400 Bad request - Note {:line_code=>["is invalid"]}' },
        { status: 400 },
      ),
    );
    expect(refused).toMatchObject({ ok: false, errorCategory: 'invalid_input' });
    expect(refused.uncertain).toBeUndefined();
    for (const lost of [
      () => new Response('', { status: 502 }),
      () => Response.json({ unexpected: true }, { status: 201 }),
    ])
      expect(await outcome(lost)).toMatchObject({ ok: false, uncertain: true });
  });

  it('takes only a text that names no one, runs nothing and is at most 2,000 characters', () => {
    const args = (fields: Record<string, unknown>) => ({
      project: 4242,
      merge_request_iid: 3,
      ...refs,
      body: 'A point.',
      ...fields,
    });
    const validate = (fields: Record<string, unknown>) =>
      validateGitlabOperation('create_merge_request_comment', args(fields));
    expect(validate({ body: 'x'.repeat(2000) })).toMatchObject({ project: '4242' });
    for (const [fields, reason] of [
      [{ body: `${'x'.repeat(1999)}@` }, /at most 2000/],
      [{ body: ' ' }, /non-empty/],
      [{ body: 'a\u0007' }, /control characters/],
      [{ body: 'ok\n /merge' }, /starts with a slash/],
      [{ project: 'group/app' }, /numeric project ID/],
      [{ base_sha: 'abc' }, /full commit SHA/],
      [{ position: { old_path: 'a', new_path: 'a' } }, /names no line/],
    ] as const)
      expect(() => validate(fields)).toThrow(reason);
  });
});
