/* eslint-disable @typescript-eslint/no-explicit-any -- tool results and wire bodies are asserted field by field */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commentOnMergeRequestTool,
  confirmReviewTool,
  parseMergeRequestUrl,
  reviewCard,
  type ReviewCommentsOptions,
} from '../../src/mastra/tools/review-comments.js';
import { requesterConfirmation } from '../../src/mastra/tools/requester-confirmation.js';
import { noAnswerNotice, reviewCommentsNotice } from '../../src/domain/delivery/replies.js';
import { toolStatus } from '../../src/domain/delivery/run-status.js';
import { privateTool } from '../../src/application/web-access.js';

const gitlab = { instanceId: 'ti_1', host: 'gitlab.example.com', credentialVersion: 1 };
const url = 'https://gitlab.example.com/group/app/-/merge_requests/7';
const SHA = 'c'.repeat(40);
const refs = { base_sha: 'a'.repeat(40), start_sha: 'b'.repeat(40), head_sha: SHA };

/** The actions table, and a tool runtime that answers the two operations. */
function fixture(
  options: Partial<ReviewCommentsOptions> & {
    comment?(n: number): unknown;
    record?(action: string): Promise<void> | void;
  } = {},
) {
  const actions: Array<{ run_id: string; action: string }> = [];
  const db = {
    query: async (sql: string, params: string[]) => {
      if (sql.startsWith('INSERT')) {
        await options.record?.(params[1]!);
        if (actions.some((row) => row.run_id === params[0] && row.action === params[1]))
          return { rows: [], rowCount: 0 };
        actions.push({ run_id: params[0]!, action: params[1]! });
        return { rows: [], rowCount: 1 };
      }
      const rows = actions.filter((row) =>
        params.length === 2
          ? row.run_id === params[0] && row.action === params[1]
          : row.action === params[0],
      );
      return { rows, rowCount: rows.length };
    },
  };
  const calls: Array<Record<string, any>> = [];
  let sent = 0;
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    const { operationArgs: args } = JSON.parse(init.body as string);
    calls.push(args);
    if (args.kind === 'locate_merge_request_lines')
      return Response.json({
        status: 'completed',
        httpStatus: 200,
        truncated: false,
        output: JSON.stringify({
          project_id: 42,
          web_url: url,
          ...refs,
          lines: args.lines.map((line: { path: string; line: number }) =>
            line.path === 'missing'
              ? { reason: 'no such line' }
              : { position: { old_path: line.path, new_path: line.path, new_line: line.line } },
          ),
        }),
      });
    sent += 1;
    const answer = options.comment?.(sent);
    if (answer instanceof Error) throw answer;
    return Response.json(
      answer ?? {
        status: 'completed',
        httpStatus: 201,
        truncated: false,
        output: JSON.stringify({ id: sent, web_url: `${url}#note_${sent}` }),
      },
    );
  });
  const lines: string[] = [];
  const tools = (overrides: Partial<ReviewCommentsOptions> = {}) => {
    const all = {
      runId: 'run-1',
      requester: 'U0123456789',
      teamId: 'T0123456789',
      db: db as never,
      runtime: { url: 'http://runtime.invalid', token: 't' },
      gitlab,
      guard: async () => {},
      deadlineAt: () => Date.now() + 600_000,
      signal: new AbortController().signal,
      log: (line: string) => lines.push(line),
      ...options,
      ...overrides,
    };
    return {
      confirm: async (merge_requests: string[], resumeData?: string) => {
        const suspend = vi.fn(async (_: unknown) => {});
        const result = await confirmReviewTool(all).execute!(
          { merge_requests } as never,
          { agent: { suspend, resumeData, toolCallId: 'call-1', messages: [] } } as never,
        );
        return { result, card: suspend.mock.calls[0]?.[0] as any };
      },
      comment: async (comments: unknown[], merge_request = url) =>
        (await commentOnMergeRequestTool(all).execute!(
          { merge_request, head_sha: SHA, comments } as never,
          {} as never,
        )) as any,
    };
  };
  const clicked = { toolCallId: 'call-1', answer: 'Start review' };
  const confirmed = async (overrides: Partial<ReviewCommentsOptions> = {}) => {
    const t = tools({ clicked, ...overrides });
    await t.confirm([url], 'Start review');
    return t;
  };
  const writes = () => calls.filter((c) => c.kind === 'create_merge_request_comment');
  return { actions, calls, writes, lines, tools, confirmed, clicked };
}
const note = (body: string) => ({ body });

afterEach(() => vi.unstubAllGlobals());

describe('the merge request URL', () => {
  it('takes only the channel’s GitLab and lowercases the project path', () => {
    const mr = {
      project: 'group/sub/app',
      iid: 7,
      url: 'https://gitlab.example.com/group/sub/app/-/merge_requests/7',
      key: 'ti_1:group/sub/app!7',
    };
    for (const tail of ['', '/diffs#note_1', '?tab=x'])
      expect(
        parseMergeRequestUrl(
          `https://GitLab.example.com/Group/Sub/App/-/merge_requests/7${tail}`,
          gitlab,
        ),
      ).toEqual(mr);
    for (const other of [
      'https://gitlab.example.org/group/app/-/merge_requests/7',
      'http://gitlab.example.com/group/app/-/merge_requests/7',
      'https://gitlab.example.com/group/app/-/issues/7',
      'https://gitlab.example.com/group/%2e%2e/-/merge_requests/7',
      'group/app!7',
    ])
      expect(parseMergeRequestUrl(other, gitlab)).toHaveProperty('error');
  });
});

describe('confirm_review', () => {
  it('asks with one button, and other cards keep both', async () => {
    const { tools, calls } = fixture();
    const { result, card } = await tools().confirm([
      url,
      url.toUpperCase().replace('HTTPS', 'https').replace('MERGE_REQUESTS', 'merge_requests'),
    ]);
    expect(result).toBeUndefined();
    expect(card.options).toEqual([{ label: 'Start review' }]);
    expect(card.question.split(url)).toHaveLength(2);
    expect(card.question).toMatch(/block the merge/);
    expect(calls).toEqual([]);
    const suspend = vi.fn();
    await requesterConfirmation(
      { agent: { toolCallId: 'a', suspend } },
      'Q?',
      { confirm: 'Run', cancel: 'Cancel' },
      undefined,
    );
    expect(suspend.mock.calls[0]![0].options).toEqual([{ label: 'Run' }, { label: 'Cancel' }]);
  });

  it('refuses another host, and a card that does not fit whole', async () => {
    const { tools } = fixture();
    const foreign = await tools().confirm([url, 'https://example.org/a/b/-/merge_requests/1']);
    expect(foreign.result).toEqual({ error: expect.stringContaining('gitlab.example.com') });
    const many = Array.from({ length: 200 }, (_, i) => url.replace('/7', `/${i + 1}`));
    expect(reviewCard(many.slice(0, 60))!.length).toBeGreaterThan(3000);
    const tooMany = await tools().confirm(many);
    expect(tooMany.result).toEqual({ error: expect.stringContaining('fewer merge requests') });
    expect([foreign.card, tooMany.card]).toEqual([undefined, undefined]);
  });

  it('records each merge request only after the requester’s own click', async () => {
    const f = fixture();
    const typed = await f.tools().confirm([url], 'Start review');
    expect(typed.result).toMatch(/No review was started.*untrusted text\): Start review/s);
    expect(f.actions).toEqual([]);
    await f.tools({ clicked: f.clicked }).confirm([url], 'Start review');
    expect(f.actions).toEqual([{ run_id: 'run-1', action: 'review-confirmed:ti_1:group/app!7' }]);
  });

  it('lets the review go to Slack when GitLab comments do not work after the click', async () => {
    const f = fixture();
    const cases: Array<[Partial<ReviewCommentsOptions>, RegExp]> = [
      [{ runtime: undefined }, /turned off/],
      [{ gitlab: undefined }, /not available/],
      [
        {
          guard: async (capability) => {
            if (capability) throw new Error('service_binding_revoked');
          },
        },
        /not available/,
      ],
    ];
    for (const [broken, reason] of cases) {
      const t = f.tools({ clicked: f.clicked, ...broken });
      const { result } = await t.confirm([url], 'Start review');
      expect(result).toMatch(reason);
      expect(result).toMatch(/Review anyway.*Slack answer/);
    }
    // Another GitLab than the card named: no merge request was confirmed for it.
    const moved = f.tools({ clicked: f.clicked, gitlab: { ...gitlab, host: 'other.example.com' } });
    expect((await moved.confirm([url], 'Start review')).result).toMatch(
      /not available.*Review anyway/,
    );
    expect(f.actions).toEqual([]);
    const stopped = f.tools({
      clicked: f.clicked,
      guard: async () => {
        throw new Error('cancelled_no_replay');
      },
    });
    await expect(stopped.confirm([url], 'Start review')).rejects.toThrow('cancelled_no_replay');
  });
});

describe('comment_on_merge_request', () => {
  it('posts on lines and as notes, and logs no content', async () => {
    const f = fixture();
    const t = await f.confirmed();
    const answer = await t.comment([
      note('First @all'),
      { body: 'Second', line: { path: 'a.ts', side: 'new', line: 4, text: 'x' } },
    ]);
    expect(answer).toEqual({
      merge_request: url,
      comments: [
        { comment: 1, outcome: 'posted', link: `${url}#note_1` },
        { comment: 2, outcome: 'posted', link: `${url}#note_2` },
      ],
    });
    const where = { project: '42', merge_request_iid: 7, ...refs };
    expect(f.writes()).toEqual([
      { kind: 'create_merge_request_comment', ...where, body: 'First @\u2060all' },
      {
        kind: 'create_merge_request_comment',
        ...where,
        body: 'Second',
        position: { old_path: 'a.ts', new_path: 'a.ts', new_line: 4 },
      },
    ]);
    expect(f.lines).toEqual([
      'review_comment outcome=posted run_id=run-1 project_id=42 iid=7 kind=note',
      'review_comment outcome=posted run_id=run-1 project_id=42 iid=7 kind=line',
    ]);
  });

  it('refuses a merge request that was not on this run’s card, before any call', async () => {
    const f = fixture();
    await f.confirmed();
    const other = url.replace('/7', '/8');
    expect((await f.tools().comment([note('x')], other)).error).toMatch(/did not start a review/);
    expect((await f.tools({ runId: 'run-2' }).comment([note('x')])).error).toMatch(/did not start/);
    expect(f.calls).toEqual([]);
  });

  it('posts nothing when one body or line is refused, and names each', async () => {
    const f = fixture();
    const t = await f.confirmed();
    const answer = await t.comment([
      { body: 'x', line: { path: 'missing', side: 'new', line: 1, text: '' } },
      note('fine'),
      note('/merge'),
    ]);
    expect(answer.refused).toEqual([
      { comment: 1, reason: 'no such line' },
      { comment: 3, reason: expect.stringContaining('starts with a slash') },
    ]);
    expect(f.writes()).toEqual([]);
    expect(f.actions).toHaveLength(1);
  });

  it('lets one run post to a version of a merge request, in any number of calls', async () => {
    const f = fixture();
    const first = await f.confirmed();
    await first.comment([note('one')]);
    await first.comment([note('two')]);
    expect(f.writes()).toHaveLength(2);
    const again = await f.confirmed({ runId: 'run-2' });
    expect((await again.comment([note('three')])).error).toMatch(
      /may already have commented.*Only if you find.*Put every point that is not in the comments/,
    );
    // Two reviews that started together both go on.
    f.actions.push({ run_id: 'run-2', action: `review-comments:ti_1:group/app!7:${SHA}` });
    await first.comment([note('four')]);
    expect(f.writes()).toHaveLength(3);
  });

  it('starts no comment without time for it, and then leaves the version free', async () => {
    const f = fixture();
    let deadline = Date.now() + 10_000;
    const t = await f.confirmed({ deadlineAt: () => deadline });
    expect((await t.comment([note('one')])).error).toMatch(/time is almost over/);
    expect(f.actions).toHaveLength(1);
    deadline = Date.now() + 600_000;
    const slow = fixture({
      comment: () => {
        deadline = Date.now();
        return undefined;
      },
    });
    const cut = await slow.confirmed({ deadlineAt: () => deadline });
    const { comments, tell } = await cut.comment([note('one'), note('two'), note('three')]);
    expect(comments.map((c: { outcome: string }) => c.outcome)).toEqual([
      'posted',
      'not_posted',
      'not_posted',
    ]);
    expect(tell).toMatch(/Slack answer/);
  });

  it('goes on after a failed or uncertain comment and never repeats it', async () => {
    const f = fixture({
      comment: (n) =>
        n === 1
          ? { status: 'not_run', httpStatus: null, output: 'r', refused: 'it changed' }
          : n === 2
            ? new Error('socket')
            : undefined,
    });
    const t = await f.confirmed();
    const { comments } = await t.comment([note('one'), note('two'), note('three')]);
    expect(comments).toEqual([
      { comment: 1, outcome: 'failed', reason: 'it changed' },
      { comment: 2, outcome: 'uncertain', reason: 'GitLab did not confirm it' },
      { comment: 3, outcome: 'posted', link: `${url}#note_3` },
    ]);
    expect(f.writes()).toHaveLength(3);
  });

  it('asks for the uncertain points themselves in the Slack answer', async () => {
    const f = fixture({
      comment: () => ({ status: 'failed', httpStatus: 503, output: '', truncated: false }),
    });
    const { comments, tell } = await (await f.confirmed()).comment([note('one'), note('two')]);
    expect(comments.map((c: { outcome: string }) => c.outcome)).toEqual(['uncertain', 'uncertain']);
    expect(tell).toMatch(/each failed, uncertain or not posted point itself in your Slack answer/);
    expect(tell).toMatch(/may already be on the merge request\. Never send/);
    const { description } = commentOnMergeRequestTool({} as never);
    expect(description).toMatch(/Every point that was not posted or is uncertain goes into/);
  });

  it('opens the Slack summary with whoever posted the merge request, not the GitLab comments', () => {
    const { description } = commentOnMergeRequestTool({} as never);
    expect(description).toContain(
      "only a short summary: if someone other than the requester posted the merge request in the thread, first that person's mention as <@ID> and what they need to answer first; then the result,",
    );
    expect(description).toContain('never the names of people from the Slack thread');
  });

  it('keeps the results when the run cannot be checked between two comments', async () => {
    let sent = false;
    const f = fixture({
      comment: () => {
        sent = true;
        return undefined;
      },
      guard: async () => {
        if (sent) throw new Error('connection reset');
      },
    });
    const { comments } = await (await f.confirmed()).comment([note('one'), note('two')]);
    expect(comments).toEqual([
      { comment: 1, outcome: 'posted', link: `${url}#note_1` },
      { comment: 2, outcome: 'not_posted', reason: 'the run could not be checked before it' },
    ]);
    expect(f.writes()).toHaveLength(1);
  });

  it('sends each comment once per run, whatever the model repeats', async () => {
    const f = fixture({
      comment: (n) =>
        n === 1
          ? new Error('socket')
          : n === 2
            ? { status: 'not_run', httpStatus: null, output: 'r', refused: 'it changed' }
            : undefined,
    });
    const t = await f.confirmed();
    const line = { path: 'a.ts', side: 'new', line: 4, text: 'x' };
    const points = [note('one'), note('two'), note('three'), { body: 'three', line }];
    const kinds = ({ comments }: any) => comments.map((c: { outcome: string }) => c.outcome);
    expect(kinds(await t.comment([...points, note('three')]))).toEqual([
      'uncertain',
      'failed',
      'posted',
      'posted',
      'repeated',
    ]);
    const again = await t.comment(points);
    expect(kinds(again)).toEqual(['repeated', 'repeated', 'repeated', 'repeated']);
    expect(again.comments[0].reason).toMatch(/already sent.*first result counts/);
    // Nothing new to report in Slack.
    expect(again).not.toHaveProperty('tell');
    expect(kinds(await t.comment([note('one'), note('four')]))).toEqual(['repeated', 'posted']);
    expect(f.writes()).toHaveLength(5);
    expect(f.lines).toHaveLength(5);
    // The notices read only the version's own record.
    expect(reviewCommentsNotice(f.actions)).toBe('Comments may already be on group/app!7.');
    expect(f.actions.filter((a) => a.action.startsWith('review-comments:'))).toHaveLength(1);
  });

  it('leaves a comment without a claim when it had no time, so a later call posts it', async () => {
    let deadline = Date.now() + 600_000;
    const f = fixture({
      comment: () => {
        deadline = Date.now();
        return undefined;
      },
    });
    const t = await f.confirmed({ deadlineAt: () => deadline });
    await t.comment([note('one'), note('two')]);
    deadline = Date.now() + 600_000;
    const { comments } = await t.comment([note('one'), note('two')]);
    expect(comments).toMatchObject([{ outcome: 'repeated' }, { outcome: 'posted' }]);
    expect(f.writes()).toHaveLength(2);
  });

  it('keeps the results when a later comment cannot be claimed', async () => {
    let claims = 0;
    const f = fixture({
      record: (action) => {
        if (action.startsWith('review-point:') && ++claims === 2) throw new Error('reset');
      },
    });
    const t = await f.confirmed();
    expect((await t.comment([note('one'), note('two')])).comments).toMatchObject([
      { outcome: 'posted' },
      { outcome: 'not_posted', reason: 'the run could not be checked before it' },
    ]);
    expect(f.writes()).toHaveLength(1);
  });

  it('ends at a stop, and when GitLab is taken from the channel between two comments', async () => {
    for (const stop of [false, true]) {
      let gone = false;
      const run = new AbortController();
      const f = fixture({
        signal: run.signal,
        comment: () => {
          gone = true;
          if (stop) run.abort();
          return undefined;
        },
        guard: async (capability) => {
          if (gone && (stop || capability)) throw new Error('refused');
        },
      });
      const t = await f.confirmed();
      const answer = t.comment([note('one'), note('two')]);
      if (stop) await expect(answer).rejects.toThrow('refused');
      else expect((await answer).comments[1]).toMatchObject({ outcome: 'not_posted' });
      expect(f.writes()).toHaveLength(1);
    }
  });
});

describe('around the tools', () => {
  it('names the merge requests in a run’s notice', () => {
    const actions = [
      { action: 'review-confirmed:ti_1:group/app!9' },
      { action: `review-comments:ti_1:group/app!7:${SHA}` },
    ];
    // The same number in two projects is two merge requests.
    expect(
      reviewCommentsNotice([...actions, { action: `review-comments:ti_1:group/sub/api!7:${SHA}` }]),
    ).toBe('Comments may already be on group/app!7, group/sub/api!7.');
    expect(reviewCommentsNotice(actions)).toBe('Comments may already be on group/app!7.');
    expect(reviewCommentsNotice(actions.slice(0, 1))).toBe('');
    const many = (count: number) =>
      reviewCommentsNotice(
        Array.from({ length: count }, (_, i) => ({
          action: `review-comments:ti_1:a/b!${i + 1}:${SHA}`,
        })),
      );
    expect(many(5)).toBe('Comments may already be on a/b!1, a/b!2, a/b!3, a/b!4, a/b!5.');
    expect(many(60)).toBe(
      'Comments may already be on a/b!1, a/b!2, a/b!3, a/b!4, a/b!5 and 55 more.',
    );
    expect(
      noAnswerNotice({
        reason: 'length',
        maxSteps: 4,
        comments: reviewCommentsNotice(actions),
        publications: ['P'],
      }),
    ).toBe(
      'My answer hit the model’s output limit before I could finish. Comments may already be on group/app!7.\nConfirmed publications:\nP',
    );
  });

  it('shows a status line and counts both tools as private', () => {
    expect(toolStatus('confirm_review', {})).toBeUndefined();
    expect(toolStatus('comment_on_merge_request', {})).toBe('Posting review comments…');
    expect(['confirm_review', 'comment_on_merge_request'].every(privateTool)).toBe(true);
  });
});
