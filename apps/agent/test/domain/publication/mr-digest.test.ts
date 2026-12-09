/**
 * The comment digest of a task merge request (`CODING_MR_DIGESTS=on`): what
 * a read of its discussions adds (the cursor, the skip rules, edits and
 * reopened discussions), when a digest goes or ends, and its text.
 */
import { describe, expect, it } from 'vitest';
import {
  commentsChanged,
  DIGEST_CHARS,
  DIGEST_MAX_WAIT_MS,
  DIGEST_QUIET_MS,
  DIGEST_TTL_MS,
  DIGESTS_PER_DAY,
  digestDue,
  digestEnd,
  digestEndedText,
  digestSent,
  digestState,
  digestText,
  observe,
  optedIn,
  type Discussion,
  type DiscussionNote,
  type MrDigestState,
  type PendingNote,
} from '../../../src/domain/publication/mr-digest.js';

const T0 = Date.parse('2026-12-09T10:00:00Z');
const MIN = 60 * 1000;
const at = (ms: number) => new Date(ms).toISOString();
const OWN = 99;
const MR = { mrIid: 7, mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/7' };

const note = (id: number, body: string, extra: Partial<DiscussionNote> = {}): DiscussionNote => ({
  id,
  body,
  system: false,
  author: { id: 5, username: 'alice' },
  created_at: at(T0 + id * 1000),
  updated_at: at(T0 + id * 1000),
  ...extra,
});
const discussion = (id: string, ...notes: DiscussionNote[]): Discussion => ({ id, notes });

const read = (
  state: MrDigestState,
  discussions: Discussion[],
  now = T0 + 10 * MIN,
  mention: (note: DiscussionNote) => boolean = () => false,
  partial = false,
) =>
  observe(state, discussions, {
    now,
    ownUserId: OWN,
    mention,
    partial,
    mr: { notes: discussions.length, updatedAt: at(now) },
  });
const ids = (state: MrDigestState) => state.pending.map((entry) => `${entry.noteId}:${entry.kind}`);

describe('what a read adds', () => {
  it('takes only comments after the opt-in on the first read, then every new one', () => {
    const before = note(1, 'old', { created_at: at(T0 - MIN), updated_at: at(T0 - MIN) });
    const first = read(optedIn(T0), [discussion('a', before, note(2, 'new'))]);
    expect(ids(first)).toEqual(['2:new']);
    expect(first.maxNoteId).toBe(2);
    expect(first.notes['1']).toBeDefined();
    const second = read(first, [discussion('a', before, note(2, 'new'), note(3, 'later'))]);
    expect(ids(second)).toEqual(['2:new', '3:new']);
    // Read again without a change: nothing more.
    expect(ids(read(second, [discussion('a', before, note(2, 'new'), note(3, 'later'))]))).toEqual([
      '2:new',
      '3:new',
    ]);
  });

  it('leaves out system notes, own notes, mentions and resolved discussions', () => {
    const state = read(
      optedIn(T0),
      [
        discussion('system', note(1, 'changed the target branch', { system: true })),
        discussion('own', note(2, 'bot text', { author: { id: OWN, username: 'bot' } })),
        discussion('mention', note(3, '@bot fix it')),
        discussion('resolved', note(4, 'done', { resolvable: true, resolved: true })),
        discussion('open', note(5, 'please look', { resolvable: true, resolved: false })),
      ],
      undefined,
      (entry) => entry.body.includes('@bot'),
    );
    expect(ids(state)).toEqual(['5:new']);
    expect(state.resolved).toEqual(['resolved']);
  });

  it.each(['internal', 'confidential'] as const)('never takes a note marked %s', (flag) => {
    const hidden = (body: string, resolved: boolean) =>
      note(3, body, { [flag]: true, resolvable: true, resolved });
    const open = (body: string, resolved = false) => [
      discussion('a', note(2, 'public', { resolvable: true, resolved }), hidden(body, resolved)),
      discussion('b', note(4, 'also hidden', { [flag]: true, resolvable: true, resolved })),
    ];
    const first = read(optedIn(T0), open('hidden'));
    expect(ids(first)).toEqual(['2:new']);
    // Nor its edit, nor as the last comment of a reopened discussion.
    const sent = digestSent(first, first.pending, T0 + 11 * MIN);
    const edited = read(sent, open('hidden, edited'));
    expect(ids(edited)).toEqual([]);
    const reopened = read(read(edited, open('hidden, edited', true)), open('hidden, edited'));
    expect(reopened.pending).toMatchObject([{ noteId: 2, kind: 'reopened', body: 'public' }]);
    expect(reopened.pending).toHaveLength(1);
  });

  it('drops a pending comment that was deleted or is one to skip now', () => {
    const first = read(optedIn(T0), [
      discussion('a', note(2, 'deleted'), note(3, 'stays')),
      discussion('b', note(4, 'deleted with its discussion')),
      discussion('c', note(5, 'made internal')),
      discussion('d', note(6, 'made a mention')),
    ]);
    expect(first.pending).toHaveLength(5);
    const now = [
      discussion('a', note(3, 'stays')),
      discussion('c', note(5, 'made internal', { internal: true })),
      discussion('d', note(6, '@bot fix it')),
    ];
    const mention = (entry: DiscussionNote) => entry.body.includes('@bot');
    expect(ids(read(first, now, undefined, mention))).toEqual(['3:new']);
    // A discussion left out of the read keeps its comments; one that was read does not.
    expect(ids(read(first, now, undefined, mention, true))).toEqual(['3:new', '4:new']);
  });

  it('shows the current text of a pending comment, also once its discussion is resolved', () => {
    const first = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    const resolved = read(first, [
      discussion('a', note(2, 'redacted', { resolvable: true, resolved: true })),
    ]);
    expect(resolved.pending).toEqual([{ ...first.pending[0]!, body: 'redacted' }]);
  });

  it('shows the current place of a pending diff comment', () => {
    const placed = (position?: DiscussionNote['position']) => [
      discussion('a', note(2, 'text', position ? { position } : {})),
    ];
    const first = read(optedIn(T0), placed({ new_path: 'src/a.ts', new_line: 12 }));
    const where = (state: MrDigestState) =>
      state.pending.map(({ path, line }) => [path, line] as const);
    expect(where(first)).toEqual([['src/a.ts', 12]]);
    // A push moved the line, then took it away, then the comment has no place.
    const moved = read(first, placed({ new_path: 'src/b.ts', new_line: 30 }));
    expect(where(moved)).toEqual([['src/b.ts', 30]]);
    expect(digestText(MR, moved.pending)).toContain('`src/b.ts:30`');
    const noLine = read(moved, placed({ new_path: 'src/b.ts' }));
    expect(where(noLine)).toEqual([['src/b.ts', undefined]]);
    expect(where(read(noLine, placed()))).toEqual([[undefined, undefined]]);
  });

  it('takes no comment from before the opt-in out of a discussion left out of the first read', () => {
    const first = read(optedIn(T0), [], undefined, undefined, true);
    const before = note(1, 'old', { created_at: at(T0 - MIN), updated_at: at(T0 - MIN) });
    expect(ids(read(first, [discussion('a', before, note(2, 'new'))]))).toEqual(['2:new']);
  });

  it('counts an edit only when the text changed', () => {
    const first = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    const sent = digestSent(first, first.pending, T0 + 11 * MIN);
    const touched = read(sent, [
      discussion('a', note(2, 'text', { updated_at: at(T0 + 12 * MIN) })),
    ]);
    expect(ids(touched)).toEqual([]);
    const edited = read(
      touched,
      [discussion('a', note(2, 'text, changed', { updated_at: at(T0 + 13 * MIN) }))],
      T0 + 14 * MIN,
    );
    expect(edited.pending).toMatchObject([
      { noteId: 2, kind: 'edited', body: 'text, changed', at: at(T0 + 13 * MIN) },
    ]);
  });

  it('takes a changed text even when GitLab shows the same time', () => {
    const first = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    const sent = digestSent(first, first.pending, T0 + 11 * MIN);
    expect(ids(read(sent, [discussion('a', note(2, 'changed'))]))).toEqual(['2:edited']);
  });

  it('keeps a comment edited before its digest new, with the latest text', () => {
    const first = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    const edited = read(first, [
      discussion('a', note(2, 'better text', { updated_at: at(T0 + 5 * MIN) })),
    ]);
    expect(edited.pending).toMatchObject([{ noteId: 2, kind: 'new', body: 'better text' }]);
  });

  it('keeps the time a waiting comment came, so edits never put off its digest', () => {
    let state = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    const came = Date.parse(state.pending[0]!.at);
    for (let edit = 1; edit <= 7; edit++) {
      const now = came + edit * 2 * MIN;
      state = read(state, [discussion('a', note(2, `text ${edit}`, { updated_at: at(now) }))], now);
    }
    expect(state.pending).toMatchObject([{ body: 'text 7', at: at(came) }]);
    expect(digestDue(state, came + DIGEST_MAX_WAIT_MS)).toBe(true);
  });

  it('counts a reopened discussion as new, with its last comment', () => {
    const open = (resolved: boolean) => [
      discussion(
        'a',
        note(2, 'please change', { resolvable: true, resolved }),
        note(3, 'changed', { resolvable: true, resolved, author: { id: OWN, username: 'bot' } }),
      ),
    ];
    const first = read(optedIn(T0), open(true));
    expect(ids(first)).toEqual([]);
    const now = T0 + 20 * MIN;
    const reopened = read(first, open(false), now);
    expect(reopened.pending).toEqual([
      {
        noteId: 2,
        discussionId: 'a',
        kind: 'reopened',
        author: 'alice',
        body: 'please change',
        at: at(now),
      },
    ]);
    expect(reopened.resolved).toEqual([]);
    expect(ids(read(reopened, open(false), now + MIN))).toEqual(['2:reopened']);
  });

  it('keeps 50 comments pending and counts the rest', () => {
    const many = Array.from({ length: 53 }, (_, index) =>
      discussion(`d${index}`, note(index + 1, 'x')),
    );
    const state = read(optedIn(T0), many);
    expect(state.pending).toHaveLength(50);
    expect(state.more).toBe(3);
    expect(digestSent(state, state.pending, T0).more).toBe(0);
  });

  it('keeps the place of a diff comment and never a time later than the read', () => {
    const state = read(
      optedIn(T0),
      [
        discussion(
          'a',
          note(2, 'here', {
            created_at: at(T0 + 60 * MIN),
            position: { new_path: 'src/a.ts', new_line: 4 },
          }),
        ),
      ],
      T0 + MIN,
    );
    expect(state.pending).toMatchObject([{ path: 'src/a.ts', line: 4, at: at(T0 + MIN) }]);
  });

  it.each([
    ['an added line', { new_line: 4 }, { path: 'src/new.ts', line: 4 }],
    ['a removed line', { old_line: 9 }, { path: 'src/old.ts', line: 9 }],
    ['an unchanged line', { new_line: 4, old_line: 9 }, { path: 'src/new.ts', line: 4 }],
    ['the whole file', {}, { path: 'src/new.ts' }],
  ])('takes path and line of a renamed file from one side: %s', (_case, lines, place) => {
    const position = { old_path: 'src/old.ts', new_path: 'src/new.ts', ...lines };
    const state = read(
      optedIn(T0),
      [discussion('a', note(2, 'here', { created_at: at(T0 + MIN), position }))],
      T0 + MIN,
    );
    const { path, line } = state.pending[0]!;
    expect({ path, line }).toEqual({ line: undefined, ...place });
  });

  it('reads the discussions again only when the count or the time changed', () => {
    const state = optedIn(T0);
    const mr = { notes: 3, updatedAt: at(T0) };
    expect(commentsChanged(state, mr)).toBe(true);
    const seen = { ...state, seen: mr };
    expect(commentsChanged(seen, mr)).toBe(false);
    expect(commentsChanged(seen, { ...mr, notes: 4 })).toBe(true);
    expect(commentsChanged(seen, { ...mr, updatedAt: at(T0 + 1) })).toBe(true);
  });

  it('reads back a stored state, and takes another shape as none', () => {
    const state = read(optedIn(T0), [discussion('a', note(2, 'text'))]);
    expect(digestState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    for (const other of [null, undefined, 'on', {}, { ...state, v: 2 }])
      expect(digestState(other)).toBeNull();
  });
});

describe('when a digest goes or ends', () => {
  const pending = (...times: number[]): PendingNote[] =>
    times.map((time, index) => ({
      noteId: index + 1,
      discussionId: 'a',
      kind: 'new',
      author: 'alice',
      body: 'text',
      at: at(time),
    }));
  const state = (...times: number[]) => ({ ...optedIn(T0), pending: pending(...times) });

  it('waits for 3 quiet minutes, but at most 15 from the first comment', () => {
    expect(digestDue(optedIn(T0), T0 + DIGEST_MAX_WAIT_MS)).toBe(false);
    expect(digestDue(state(T0), T0 + DIGEST_QUIET_MS - 1)).toBe(false);
    expect(digestDue(state(T0), T0 + DIGEST_QUIET_MS)).toBe(true);
    const busy = state(T0, T0 + 4 * MIN, T0 + 8 * MIN, T0 + 12 * MIN, T0 + 14 * MIN);
    expect(digestDue(busy, T0 + DIGEST_MAX_WAIT_MS - 1)).toBe(false);
    expect(digestDue(busy, T0 + DIGEST_MAX_WAIT_MS)).toBe(true);
  });

  it('sends at most 10 a day, and goes on the next day', () => {
    let current = state(T0);
    for (let n = 0; n < DIGESTS_PER_DAY; n++) {
      expect(digestDue(current, T0 + 10 * MIN)).toBe(true);
      current = { ...digestSent(current, current.pending, T0 + 10 * MIN), pending: pending(T0) };
    }
    expect(current).toMatchObject({ sentToday: DIGESTS_PER_DAY, sequence: DIGESTS_PER_DAY });
    expect(digestDue(current, T0 + 11 * MIN)).toBe(false);
    const tomorrow = Date.parse('2026-12-10T00:00:00Z');
    expect(digestDue(current, tomorrow)).toBe(true);
    expect(digestSent(current, current.pending, tomorrow)).toMatchObject({
      day: '2026-12-10',
      sentToday: 1,
      pending: [],
    });
  });

  it('keeps comments that came while a digest went', () => {
    const current = state(T0, T0 + MIN);
    expect(digestSent(current, current.pending.slice(0, 1), T0).pending).toMatchObject([
      { noteId: 2 },
    ]);
  });

  it('ends 7 days after the last digest or the opt-in, on a merge and on a close', () => {
    const open = { status: 'open' };
    expect(digestEnd(optedIn(T0), open, T0 + DIGEST_TTL_MS - 1)).toBeNull();
    expect(digestEnd(optedIn(T0), open, T0 + DIGEST_TTL_MS)).toBe('expired');
    const sent = digestSent(optedIn(T0), [], T0 + DIGEST_TTL_MS - 1);
    expect(digestEnd(sent, open, T0 + DIGEST_TTL_MS)).toBeNull();
    expect(digestEnd(optedIn(T0), { status: 'merged' }, T0)).toBe('merged');
    expect(digestEnd(optedIn(T0), { status: 'closed' }, T0)).toBe('closed');
  });
});

describe('the digest text', () => {
  const entry = (noteId: number, discussionId: string, extra: Partial<PendingNote> = {}) => ({
    noteId,
    discussionId,
    kind: 'new' as const,
    author: 'alice',
    body: `text ${noteId}`,
    at: at(T0),
    ...extra,
  });

  it('groups by discussion with its place and a link, and marks edits and reopened ones', () => {
    expect(
      digestText(MR, [
        entry(11, 'a', { path: 'src/a.ts', line: 4 }),
        entry(12, 'b'),
        entry(13, 'a', { path: 'src/a.ts', line: 4, author: 'bob', kind: 'edited' }),
        entry(14, 'c', { path: 'src/b.ts', kind: 'reopened' }),
      ]),
    ).toBe(
      [
        `New comments on task merge request !7 (${MR.mrUrl}):`,
        '',
        `\`src/a.ts:4\`: ${MR.mrUrl}#note_11`,
        '- @alice: text 11',
        '- @bob (edited): text 13',
        '',
        `Comment: ${MR.mrUrl}#note_12`,
        '- @alice: text 12',
        '',
        `\`src/b.ts\`: ${MR.mrUrl}#note_14`,
        '- @alice (reopened): text 14',
      ].join('\n'),
    );
  });

  it('escapes GitLab text, puts it on one line and bounds it', () => {
    const text = digestText(MR, [
      entry(1, 'a', {
        path: 'a<b>`c`.ts',
        author: 'a&b',
        body: '<!channel> &amp;\n\n# heading\n<https://example.com|x>',
      }),
      entry(2, 'b', { body: 'x'.repeat(1000) }),
    ]);
    expect(text).toContain('`a&lt;b&gt;c.ts`:');
    expect(text).toContain(
      '- @a&amp;b: &lt;!channel&gt; &amp;amp; # heading &lt;https://example.com|x&gt;',
    );
    expect(text).not.toMatch(/<[!@#h]/);
    expect(text).toContain(`${'x'.repeat(279)}…`);
    expect(text).not.toContain('x'.repeat(280));
  });

  it('shows 20 comments, counts the rest and stays within its bound', () => {
    const many = Array.from({ length: 23 }, (_, index) => entry(index + 1, `d${index}`));
    const text = digestText(MR, many, 2);
    expect(text.match(/^- /gm)).toHaveLength(20);
    expect(text).toContain('…and 5 more comments on GitLab.');
    // Whole comments only: what does not fit is counted, never cut away.
    const long = digestText(
      MR,
      many.map((held) => ({ ...held, body: '&'.repeat(280) })),
    );
    expect(long.length).toBeLessThanOrEqual(DIGEST_CHARS);
    const listed = long.match(/^- @alice: (?:&amp;){280}$/gm)!.length;
    expect(listed).toBeGreaterThan(1);
    expect(long).toContain(`…and ${23 - listed} more comments on GitLab.`);
  });

  it('shows Markdown in a comment as text, so no link hides its address', () => {
    expect(
      digestText(MR, [
        entry(1, 'a', { body: '[login](https://example.com) `a` *b* _c_ ~d~ \\[', author: 'a_b' }),
      ]),
    ).toContain(
      '- @a\\_b: \\[login\\](https://example.com) \\`a\\` \\*b\\* \\_c\\_ \\~d\\~ \\\\\\[',
    );
  });

  it('names why digests ended', () => {
    expect(digestEndedText(MR, 'unassigned')).toBe(
      `Comment digests of task merge request !7 (${MR.mrUrl}) stopped: this channel no longer has its GitLab assignment.`,
    );
  });
});
