import { describe, expect, it, vi } from 'vitest';
import { replyParts } from '../../src/domain/delivery/slack-charts.js';
import {
  cardChannels,
  channelsDigest,
  crossPostKind,
  crossPostPressCurrent,
  payloadDigest,
  readCrossPosts,
  selectCrossPostChannels,
  type CrossPostRow,
} from '../../src/infrastructure/storage/cross-posts.js';
import { requesterConfirmation } from '../../src/mastra/tools/requester-confirmation.js';
import {
  channelReference,
  slackCrossPostTool,
  withCardChannels,
  type CrossPostClient,
} from '../../src/mastra/tools/slack-cross-post.js';

const identity = {
  installationId: 'i1',
  teamId: 'T0123456789',
  channelId: 'C0SOURCE01',
  rootTs: '1700000000.000100',
  messageTs: '1700000000.000200',
  userId: 'U0REQUESTER',
  authorBotId: null,
};
const footer = 'Shared at the request of <@U0REQUESTER> from <https://example.com/t|a thread>';

/** The cross_posts table and the run's actions, answering the statements the store sends. */
function fakeDb() {
  const rows = new Map<string, CrossPostRow>();
  /** What was recorded and claimed, in order. */
  const events: string[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes('native_agents.actions')) {
      events.push(params.find((value) => String(value).startsWith('cross-post:')) as string);
      return { rows: [], rowCount: 1 };
    }
    const [runId, toolCallId] = params as string[];
    const key = `${runId}/${toolCallId}`;
    const row = rows.get(key);
    if (sql.startsWith('INSERT')) {
      if (row) throw new Error('duplicate key');
      rows.set(key, {
        run_id: runId!,
        tool_call_id: toolCallId!,
        operation_id: params[2] as string,
        team_id: params[3] as string,
        source_channel: params[4] as string,
        source_root_ts: params[5] as string,
        target_channel: params[6] as string,
        requester: params[7] as string,
        body: params[8] as string,
        footer: params[9] as string,
        payload_sha256: params[10] as string,
        permalink: params[11] as string,
        outcome: 'prepared',
        failure: null,
        slack_ts: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT')) {
      const found = [...rows].flatMap(([stored, value]) =>
        stored === key || stored.startsWith(`${key}:`) ? [{ ...value }] : [],
      );
      return { rows: found, rowCount: found.length };
    }
    if (!row) return { rows: [], rowCount: 0 };
    if (sql.includes("SET outcome='claimed'")) {
      if (row.outcome !== 'prepared') return { rows: [], rowCount: 0 };
      row.outcome = 'claimed';
      events.push(`claim:${row.target_channel}`);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (sql.includes('SET outcome=$3')) {
      row.outcome = params[2] as CrossPostRow['outcome'];
      row.failure = params[3] as string | null;
      return { rows: [], rowCount: 1 };
    }
    // settleCrossPost
    if (row.outcome !== params[2]) return { rows: [], rowCount: 0 };
    row.outcome = params[3] as CrossPostRow['outcome'];
    row.failure = params[4] as string | null;
    row.slack_ts = params[5] as string | null;
    return { rows: [], rowCount: 1 };
  });
  return {
    rows,
    events,
    db: { query, connect: async () => ({ query, release: () => {} }) } as never,
  };
}

function fixture(
  options: {
    clicked?: { toolCallId: string; answer: string } | null;
    enabled?: () => boolean;
    prepare?: CrossPostClient['prepare'];
    send?: CrossPostClient['send'];
    destinations?: CrossPostClient['destinations'];
    /** Channel IDs the search finds; without it the run has no search. */
    search?: (query: string) => Promise<string[]>;
    /** Milliseconds left for sends; read before every send. */
    left?: () => number;
    wait?: (ms: number) => Promise<unknown>;
    toolCallId?: string;
    signal?: AbortSignal;
  } = {},
) {
  const { rows, events, db } = fakeDb();
  const toolCallId = options.toolCallId ?? 'call-1';
  const lines: string[] = [];
  const prepare = vi.fn<CrossPostClient['prepare']>(
    options.prepare ??
      (async ({ text, targets }) => ({
        outcome: 'prepared',
        body: text.trim(),
        footer,
        permalink: 'https://example.com/t',
        channels: targets,
        refused: [],
      })),
  );
  const send = vi.fn<CrossPostClient['send']>(
    options.send ??
      (async () => ({
        outcome: 'sent',
        ts: '1700000001.000100',
        link: 'https://example.com/p',
      })),
  );
  const destinations = vi.fn(
    options.destinations ??
      (async ({ channels }: { channels: string[] }) => ({
        outcome: 'checked' as const,
        channels: channels.map((id) => ({ id, name: `name-of-${id.toLowerCase()}` })),
      })),
  );
  const search = options.search && vi.fn(options.search);
  const authorize = vi.fn(async () => {});
  const clicked = options.clicked === undefined ? { toolCallId, answer: 'Post' } : options.clicked;
  const wait = vi.fn(options.wait ?? (async () => {}));
  const tool = slackCrossPostTool({
    runId: 'run-1',
    identity,
    db,
    client: { destinations, prepare, send },
    authorize,
    enabled: async () => options.enabled?.() ?? true,
    ...(search ? { search } : {}),
    ...(clicked ? { clicked } : {}),
    deadlineAt: () => Date.now() + (options.left?.() ?? 1_000_000),
    signal: options.signal ?? new AbortController().signal,
    wait,
    log: (line) => lines.push(line),
  });
  const run = async (input: Record<string, unknown>, resumeData?: string) => {
    const suspend = vi.fn(async () => {});
    const result = await tool.execute!(
      input as never,
      { agent: { suspend, resumeData, toolCallId, messages: [] } } as never,
    );
    return { result, suspend };
  };
  const row = () => rows.get('run-1/call-1');
  const key = { runId: 'run-1', toolCallId };
  const stored = () => readCrossPosts(db, key);
  const save = (ticked: string[]) => selectCrossPostChannels(db, key, ticked);
  return {
    run,
    row,
    rows,
    events,
    db,
    key,
    stored,
    save,
    destinations,
    search,
    prepare,
    send,
    authorize,
    wait,
    lines,
  };
}

const input = { channels: ['<#C0TARGET01|incidents>'], text: 'Builds fail since 10:00 UTC.' };

describe('requester confirmation', () => {
  it('asks with both buttons, then confirms only the requester’s own click on this call', async () => {
    const suspend = vi.fn(async () => {});
    const labels = { confirm: 'Post', cancel: 'Cancel' };
    expect(
      await requesterConfirmation({ agent: { toolCallId: 'a', suspend } }, 'Q?', labels, undefined),
    ).toEqual({ state: 'asked' });
    expect(suspend).toHaveBeenCalledWith({
      question: 'Q?',
      options: [{ label: 'Post' }, { label: 'Cancel' }],
    });
    const resumed = (clicked?: { toolCallId: string; answer: string }) =>
      requesterConfirmation(
        { agent: { toolCallId: 'a', resumeData: 'Post' } },
        '',
        labels,
        clicked,
      );
    expect(await resumed({ toolCallId: 'a', answer: 'Post' })).toEqual({
      state: 'confirmed',
      toolCallId: 'a',
    });
    for (const clicked of [
      undefined,
      { toolCallId: 'b', answer: 'Post' },
      { toolCallId: 'a', answer: 'Cancel' },
    ])
      expect((await resumed(clicked)).state).toBe('declined');
  });
});

describe('slack_cross_post tool', () => {
  it('reads channel references only', () => {
    expect(channelReference('<#C0TARGET01|incidents>')).toBe('C0TARGET01');
    expect(channelReference('<#C0TARGET01>')).toBe('C0TARGET01');
    expect(channelReference('#C0TARGET01')).toBe('C0TARGET01');
    for (const value of ['#incidents', 'incidents', '<@U0123>', 'G0PRIVATE1', 'D0DIRECT01', ''])
      expect(channelReference(value)).toBeUndefined();
  });

  it('shows the frozen message on a card and posts exactly that text once after Post', async () => {
    const { run, row, send, lines, db, key } = fixture();
    const asked = await run(input);
    expect(asked.result).toBeUndefined();
    const [card] = asked.suspend.mock.calls[0] as unknown as [
      { question: string; options: unknown[] },
    ];
    expect(card.options).toEqual([{ label: 'Post' }, { label: 'Cancel' }]);
    expect(card.question).toContain('<#C0TARGET01>');
    expect(card.question).toContain('Builds fail since 10:00 UTC.');
    expect(card.question).toContain(footer);
    expect(card.question).toContain('Requested by <@U0REQUESTER>');
    expect(card.question).toContain('https://example.com/t');
    expect(row()).toMatchObject({
      outcome: 'prepared',
      target_channel: 'C0TARGET01',
      payload_sha256: payloadDigest('Builds fail since 10:00 UTC.', footer),
    });
    expect(send).not.toHaveBeenCalled();
    // Today's card for one named channel, also one an older image showed, needs no digest.
    expect(card).not.toHaveProperty('channels');
    expect(await crossPostPressCurrent(db, key, undefined)).toBe(true);

    // The resumed arguments are not what is sent: the frozen row is.
    const posted = await run({ channels: ['<#C0OTHER001>'], text: 'Something else.' }, 'Post');
    expect(posted.result).toMatchObject({ posted: true, channel: '<#C0TARGET01>' });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      target: 'C0TARGET01',
      body: 'Builds fail since 10:00 UTC.',
      footer,
      operationId: row()!.operation_id,
    });
    expect(row()).toMatchObject({ outcome: 'sent', slack_ts: '1700000001.000100' });

    // A duplicate click returns the stored outcome and never posts again.
    const again = await run(input, 'Post');
    expect(again.result).toContain('Already posted');
    expect(send).toHaveBeenCalledOnce();

    // The audit lines name IDs and outcomes, never the text.
    expect(lines).toEqual([
      expect.stringMatching(
        /^cross_post outcome=prepared run_id=run-1 tool_call_id=call-1 source=C0SOURCE01 destination=C0TARGET01 requester=U0REQUESTER$/,
      ),
      expect.stringMatching(/^cross_post outcome=sent .* ts=1700000001\.000100$/),
    ]);
    expect(lines.join('\n')).not.toContain('Builds fail');
  });

  it('shows a fenced code block in the summary on the card exactly as it is posted', async () => {
    const { run, send } = fixture();
    const text = [
      'Builds fail since 10:00 UTC:',
      '```',
      'error: `npm ci` exited 1 | see <#C0OTHER001>',
      '````',
      '```',
      '| not | a table |',
      '|-----|---------|',
      '*Fix* pending.',
    ].join('\n');
    const asked = await run({ ...input, text });
    const [card] = asked.suspend.mock.calls[0] as unknown as [{ question: string }];
    const verbatim = replyParts(card.question).filter((part) => part.kind === 'verbatim');
    expect(verbatim).toHaveLength(1);
    expect(verbatim[0]!.block.elements[0].elements[0].text).toBe(`${text}\n\n${footer}`);
    expect(card.question).not.toContain("'''");
    await run(input, 'Post');
    expect(send.mock.calls[0]![0]).toMatchObject({ body: text, footer });
  });

  it('shows the card again when the first execution repeats, and refuses another text', async () => {
    const { run, row, send, lines } = fixture();
    const first = await run(input);
    const same = await run(input);
    expect(same.suspend.mock.calls).toEqual(first.suspend.mock.calls);
    const other = await run({ ...input, text: 'A different summary.' });
    expect(other.suspend).not.toHaveBeenCalled();
    expect(other.result).toEqual({ error: expect.stringContaining('already prepared') });
    expect(row()).toMatchObject({
      body: 'Builds fail since 10:00 UTC.',
      outcome: 'failed',
      failure: 'card_changed',
    });
    expect(lines.at(-1)).toContain('reason=card_changed');
    await run(input, 'Post');
    expect(send).not.toHaveBeenCalled();
  });

  it('posts nothing on a typed reply, a click on another tool call, or Cancel', async () => {
    for (const clicked of [
      null,
      { toolCallId: 'call-0', answer: 'Post' },
      { toolCallId: 'call-1', answer: 'Cancel' },
    ]) {
      const { run, row, send, lines } = fixture({ clicked });
      await run(input);
      const { result } = await run(input, 'Post');
      expect(result).toContain('Nothing was posted');
      expect(send).not.toHaveBeenCalled();
      expect(row()).toMatchObject({ outcome: 'failed', failure: 'declined' });
      expect(lines.at(-1)).toMatch(/^cross_post outcome=declined /);
      // A later Post click on the declined card stays declined.
      expect((await run(input, 'Post')).result).toContain('did not press Post');
    }
  });

  it('refuses without a card when the workspace switch is off, the target is no reference or the adapter refuses', async () => {
    const off = fixture({ enabled: () => false });
    const disabled = await off.run(input);
    expect(disabled.result).toEqual({ error: expect.stringContaining('Cross-posting is off') });
    expect(disabled.suspend).not.toHaveBeenCalled();
    expect(off.prepare).not.toHaveBeenCalled();

    const bare = fixture();
    const named = await bare.run({ ...input, channels: ['#incidents'] });
    expect(named.result).toEqual({ error: expect.stringContaining('#channel autocomplete') });
    expect(bare.prepare).not.toHaveBeenCalled();

    for (const code of ['channel_shared', 'missing_scope', 'channel_not_in_thread']) {
      const refused = fixture({ prepare: async () => ({ outcome: 'refused', code }) });
      const { result, suspend } = await refused.run(input);
      expect(result).toHaveProperty('error');
      expect(suspend).not.toHaveBeenCalled();
      expect(refused.row()).toBeUndefined();
      expect(refused.lines).toEqual([expect.stringContaining(`reason=${code}`)]);
    }
    const scope = fixture({
      prepare: async () => ({ outcome: 'refused', code: 'missing_scope' }),
    });
    expect((await scope.run(input)).result).toEqual({
      error: expect.stringContaining('chat:write.public'),
    });
  });

  it('posts nothing when the workspace switch is turned off between the card and the click', async () => {
    let on = true;
    const { run, row, send } = fixture({ enabled: () => on });
    await run(input);
    on = false;
    expect((await run(input, 'Post')).result).toEqual({
      error: expect.stringContaining('Cross-posting is off'),
    });
    expect(send).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ outcome: 'failed', failure: 'cross_post_disabled' });
  });

  it('posts nothing when the requester lost authority before the click', async () => {
    const { run, row, send, authorize } = fixture();
    await run(input);
    authorize.mockRejectedValueOnce(new Error('requester membership revoked'));
    await expect(run(input, 'Post')).rejects.toThrow('requester membership revoked');
    expect(send).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ outcome: 'failed', failure: 'authority_lost' });
  });

  it('records an ambiguous send as uncertain and never retries it', async () => {
    const { run, row, send } = fixture({
      send: async () => {
        throw new Error('socket hang up');
      },
    });
    await run(input);
    expect((await run(input, 'Post')).result).toEqual({
      error: expect.stringContaining('did not confirm'),
    });
    expect(row()!.outcome).toBe('uncertain');
    expect((await run(input, 'Post')).result).toContain('did not confirm');
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps a claim a crash left behind and never posts it again', async () => {
    const { run, row, send } = fixture();
    await run(input);
    row()!.outcome = 'claimed';
    expect((await run(input, 'Post')).result).toContain('did not confirm');
    expect(send).not.toHaveBeenCalled();
    expect(row()!.outcome).toBe('claimed');
  });

  it('records a definite refusal and a request that never left as not posted', async () => {
    const refused = fixture({ send: async () => ({ outcome: 'refused', code: 'slack_refused' }) });
    await refused.run(input);
    expect((await refused.run(input, 'Post')).result).toEqual({
      error: expect.stringContaining('Nothing was posted'),
    });
    expect(refused.row()).toMatchObject({ outcome: 'failed', failure: 'slack_refused' });

    const unsent = fixture({
      send: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { notSent: true });
      },
    });
    await unsent.run(input);
    await unsent.run(input, 'Post');
    expect(unsent.row()).toMatchObject({ outcome: 'failed', failure: 'temporarily_unavailable' });
  });
});

describe('slack_cross_post with a channel name', () => {
  const HINT = { error: expect.stringContaining('#channel autocomplete') };
  const named = (channel: string) => ({ ...input, channels: [channel] });
  type Suggested = { candidates: Array<{ channel: string; label: string }>; tell: string };

  it('offers the allowed channels as labels and prepares the chosen one with a second call', async () => {
    const f = fixture({ search: async () => ['C0TARGET01', 'C0TARGET02'] });
    const { result, suspend } = await f.run(named(' #incident updates '));
    expect(f.search).toHaveBeenCalledExactlyOnceWith('incident updates');
    expect(f.destinations).toHaveBeenCalledExactlyOnceWith({
      identity,
      channels: ['C0TARGET01', 'C0TARGET02'],
    });
    const { candidates, tell } = result as Suggested;
    expect(candidates).toEqual([
      { channel: '<#C0TARGET01>', label: '#name-of-c0target01' },
      { channel: '<#C0TARGET02>', label: '#name-of-c0target02' },
    ]);
    expect(tell).toContain('ask_user');
    // Neither a card nor a post: only the question of the model follows.
    expect(suspend).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.rows.size).toBe(0);
    expect(f.lines).toEqual([
      'cross_post outcome=suggested run_id=run-1 tool_call_id=call-1 source=C0SOURCE01 destination=- requester=U0REQUESTER',
    ]);

    const chosen = await f.run(named(candidates[1]!.channel));
    expect(chosen.suspend).toHaveBeenCalledOnce();
    expect(f.row()).toMatchObject({ outcome: 'prepared', target_channel: 'C0TARGET02' });
    expect(f.search).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('asks also for a single match', async () => {
    const f = fixture({ search: async () => ['C0TARGET01'] });
    const { result, suspend } = await f.run(named('incidents'));
    expect((result as Suggested).candidates).toHaveLength(1);
    expect(suspend).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('cuts a long name to a button label and keeps the first of two equal labels', async () => {
    const long = 'a'.repeat(80);
    const f = fixture({
      search: async () => ['C0TARGET01'],
      destinations: async () => ({
        outcome: 'checked',
        channels: [
          { id: 'C0TARGET01', name: `${long}1` },
          { id: 'C0TARGET02', name: `${long}2` },
          { id: 'C0TARGET03', name: 'incidents' },
        ],
      }),
    });
    const { candidates } = (await f.run(named('incidents'))).result as Suggested;
    expect(candidates).toEqual([
      { channel: '<#C0TARGET01>', label: `#${'a'.repeat(74)}` },
      { channel: '<#C0TARGET03>', label: '#incidents' },
    ]);
    expect(candidates.every(({ label }) => label.length <= 75)).toBe(true);
  });

  it('asks for a # reference without a search, a usable name, a match or an allowed channel', async () => {
    const fail = async () => {
      throw new Error('service_binding_revoked');
    };
    const none = async () => ({ outcome: 'checked' as const, channels: [] });
    for (const [f, channel, checked] of [
      [fixture(), 'incidents', 0],
      [fixture({ search: async () => ['C0TARGET01'] }), ' # ', 0],
      [fixture({ search: fail }), 'incidents', 0],
      [fixture({ search: async () => [] }), 'incidents', 0],
      [fixture({ search: async () => ['C0TARGET01'], destinations: none }), 'incidents', 1],
    ] as const) {
      expect((await f.run(named(channel))).result).toEqual(HINT);
      expect(f.destinations).toHaveBeenCalledTimes(checked);
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.lines).toEqual([expect.stringContaining('reason=channel_not_in_thread')]);
    }
  });

  it('returns a shared check’s own refusal, also when the adapter cannot be reached', async () => {
    for (const [destinations, code, text] of [
      [undefined, 'cross_post_disabled', 'Cross-posting is off'],
      [undefined, 'source_not_public', 'only cross-post from a public channel'],
      [undefined, 'requester_not_allowed', 'Only full members'],
      [async () => Promise.reject(new Error('down')), 'temporarily_unavailable', 'right now'],
    ] as const) {
      const f = fixture({
        search: async () => ['C0TARGET01'],
        destinations: destinations ?? (async () => ({ outcome: 'refused', code })),
      });
      expect((await f.run(named('incidents'))).result).toEqual({
        error: expect.stringContaining(text),
      });
      expect(f.lines).toEqual([expect.stringContaining(`outcome=refused`)]);
      expect(f.lines[0]).toContain(`reason=${code}`);
    }
  });

  it('runs no search when cross-posting was turned off after the run started', async () => {
    const f = fixture({ enabled: () => false, search: async () => ['C0TARGET01'] });
    expect((await f.run(named('incidents'))).result).toEqual({
      error: expect.stringContaining('Cross-posting is off'),
    });
    expect(f.search).not.toHaveBeenCalled();
    expect(f.destinations).not.toHaveBeenCalled();
  });
});

describe('slack_cross_post for several channels', () => {
  const A = 'C0TARGET01';
  const B = 'C0TARGET02';
  const C = 'C0TARGET03';
  const three = { ...input, channels: [`<#${A}|one>`, `<#${B}>`, `<#${C}>`, `<#${A}>`] };
  type Card = {
    question: string;
    options: unknown[];
    channels?: { digest: string; change: boolean };
  };
  const card = (asked: { suspend: ReturnType<typeof vi.fn> }) =>
    (asked.suspend.mock.calls[0] as [Card])[0];
  const targets = (f: ReturnType<typeof fixture>) => f.send.mock.calls.map(([v]) => v.target);
  const result = async (f: ReturnType<typeof fixture>) =>
    ((await f.run(three, 'Post')).result as { result: string }).result;
  const partly =
    (refused: Array<{ channel: string; code: string }>): CrossPostClient['prepare'] =>
    async ({ text, targets: asked }) => ({
      outcome: 'prepared',
      body: text,
      footer,
      permalink: 'https://example.com/t',
      channels: asked.filter((id) => !refused.some(({ channel }) => channel === id)),
      refused,
    });

  it('shows one card with all channels, then records, claims and sends one after the other', async () => {
    const f = fixture();
    const asked = await f.run(three);
    expect(asked.suspend).toHaveBeenCalledOnce();
    const shown = card(asked);
    expect(shown.question.split('\n')[0]).toBe(
      `**Post this as a new message in 3 channels?** <#${A}>, <#${B}>, <#${C}>. Everyone who can see these public channels can read it.`,
    );
    expect(shown.question).toContain(`Builds fail since 10:00 UTC.\n\n${footer}`);
    expect(shown.question).not.toContain('Not possible in');
    expect(shown.question).toContain('To remove a channel, press *Change channels*');
    expect(shown.options).toEqual([{ label: 'Post' }, { label: 'Cancel' }]);
    expect(shown.channels).toEqual({ digest: channelsDigest([C, B, A]), change: true });
    expect([...f.rows.keys()]).toEqual([A, B, C].map((id) => `run-1/call-1:${id}`));

    const { result: posted } = await f.run(three, 'Post');
    expect(posted).toEqual({
      result: `Posted in:\n- <#${A}>: https://example.com/p\n- <#${B}>: https://example.com/p\n- <#${C}>: https://example.com/p`,
      tell: expect.stringContaining('completely'),
    });
    expect(f.events).toEqual([A, B, C].flatMap((id) => [`cross-post:${id}`, `claim:${id}`]));
    expect(targets(f)).toEqual([A, B, C]);
    expect(new Set(f.send.mock.calls.map(([v]) => v.operationId)).size).toBe(3);
    expect(f.lines.filter((line) => line.includes('outcome=sent'))).toHaveLength(3);
    // A replay reports the stored outcomes and sends nothing.
    expect(await result(f)).toContain(`<#${C}>`);
    expect(f.send).toHaveBeenCalledTimes(3);
  });

  it('names refused channels on the card by their reference only, and keeps the digest for one left', async () => {
    const f = fixture({
      prepare: partly([
        { channel: B, code: 'channel_unavailable' },
        { channel: C, code: 'channel_unavailable' },
      ]),
    });
    const shown = card(await f.run(three));
    expect(shown.question).toContain('in 1 channel?');
    expect(shown.question).toContain(
      `**Not possible in**\n- <#${B}>, <#${C}>: I cannot post in that channel.`,
    );
    expect(shown.question).not.toContain('Change channels');
    expect(shown.channels).toEqual({ digest: channelsDigest([A]), change: false });
    expect([...f.rows.keys()]).toEqual([`run-1/call-1:${A}`]);
    expect(await crossPostPressCurrent(f.db, f.key, undefined)).toBe(false);
    expect(await crossPostPressCurrent(f.db, f.key, channelsDigest([A]))).toBe(true);
    await f.run(three, 'Post');
    expect(targets(f)).toEqual([A]);
  });

  it('shows no card when no channel is allowed, or when one is not named in the thread', async () => {
    for (const code of ['channel_unavailable', 'channel_not_in_thread']) {
      const f = fixture({
        prepare: async () => ({
          outcome: 'refused',
          code,
          refused: [
            { channel: A, code },
            { channel: B, code: 'channel_shared' },
          ],
        }),
      });
      const asked = await f.run(three);
      expect(asked.suspend).not.toHaveBeenCalled();
      expect((asked.result as { error: string }).error).toMatch(
        new RegExp(`- <#${A}>: .*\\n- <#${B}>: That channel is shared`),
      );
      expect(f.rows.size).toBe(0);
    }
  });

  it('refuses more channels than the maximum with both numbers, and takes the maximum', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `<#C0MANY${String(i).padStart(4, '0')}>`);
    const f = fixture();
    const { result: refused } = await f.run({ ...input, channels: many });
    expect((refused as { error: string }).error).toMatch(/21 channels.*at most 20/);
    expect(f.prepare).not.toHaveBeenCalled();
    await f.run({ ...input, channels: [...many.slice(1), many[1]!] });
    expect(f.rows.size).toBe(20);
  });

  it('searches one name among references and hints for several, storing nothing', async () => {
    const f = fixture({ search: async () => [C] });
    const one = await f.run({ ...input, channels: [`<#${A}>`, '#incident updates'] });
    expect(f.search).toHaveBeenCalledExactlyOnceWith('incident updates');
    expect((one.result as { tell: string }).tell).toContain(`all channels: <#${A}>`);
    const several = await f.run({ ...input, channels: [`<#${A}>`, 'alerts', 'builds'] });
    expect(several.result).toEqual({ error: expect.stringContaining('#channel autocomplete') });
    expect(f.search).toHaveBeenCalledOnce();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.rows.size).toBe(0);
  });

  it('saves the ticked channels, takes them back, and posts only to the saved ones', async () => {
    const f = fixture();
    const shown = card(await f.run(three));
    expect(await f.save([A, C])).toMatchObject({ outcome: 'saved' });
    expect(f.rows.get(`run-1/call-1:${B}`)).toMatchObject({
      outcome: 'failed',
      failure: 'deselected',
    });
    // The card still shows three channels: its Post does not match any more.
    expect(await crossPostPressCurrent(f.db, f.key, shown.channels!.digest)).toBe(false);
    expect(await crossPostPressCurrent(f.db, f.key, channelsDigest([A, C]))).toBe(true);
    const text = withCardChannels(shown.question, cardChannels(await f.stored()));
    expect(text).toContain(`in 2 channels?** <#${A}>, <#${C}>.`);
    expect(text.split('\n').slice(1)).toEqual(shown.question.split('\n').slice(1));

    expect(await f.save([A, B, C])).toMatchObject({ outcome: 'saved' });
    expect(cardChannels(await f.stored())).toEqual([A, B, C]);
    await f.save([B]);
    await f.save([B]);
    // One channel left still needs the digest.
    expect(await crossPostPressCurrent(f.db, f.key, undefined)).toBe(false);
    expect(await result(f)).toBe(`Posted in:\n- <#${B}>: https://example.com/p`);
    expect(targets(f)).toEqual([B]);
  });

  it('saves nothing for an empty list or a foreign channel, and nothing after the answer', async () => {
    const f = fixture();
    await f.run(three);
    expect(await f.save([])).toEqual({ outcome: 'invalid' });
    expect(await f.save([A, 'C0FOREIGN1'])).toEqual({ outcome: 'invalid' });
    expect(cardChannels(await f.stored())).toEqual([A, B, C]);
    await f.run(three, 'Post');
    expect(await f.save([A])).toEqual({ outcome: 'closed' });

    const cancelled = fixture({ clicked: { toolCallId: 'call-1', answer: 'Cancel' } });
    await cancelled.run(three);
    const reply = await cancelled.run(three, 'also in the other channel');
    expect(reply.result).toContain('call slack_cross_post again');
    expect(await cancelled.save([A])).toEqual({ outcome: 'closed' });
    expect(cancelled.send).not.toHaveBeenCalled();
  });

  it('refuses a repeated call with other channels, another kind or text, and adds no row', async () => {
    for (const changed of [
      { ...three, channels: [...three.channels, '<#C0TARGET04>'] },
      { ...three, channels: [`<#${A}>`] },
      { ...three, text: 'Another text.' },
    ]) {
      const f = fixture();
      await f.run(three);
      const again = await f.run(changed);
      expect(again.suspend).not.toHaveBeenCalled();
      expect(f.rows.size).toBe(3);
      expect([...f.rows.values()].every((row) => row.failure === 'card_changed')).toBe(true);
      await f.run(changed, 'Post');
      expect(f.send).not.toHaveBeenCalled();
    }
    const same = fixture();
    const first = await same.run(three);
    await same.save([A, B]);
    const again = await same.run(three);
    expect(card(again).question).toContain('in 2 channels?');
    expect(card(first).question).toContain('in 3 channels?');
  });

  it('posts nothing of a card with an unknown key, and stores none that is too long', async () => {
    const f = fixture();
    await f.run(three);
    const known = f.rows.get(`run-1/call-1:${C}`)!;
    f.rows.delete(`run-1/call-1:${C}`);
    f.rows.set(`run-1/call-1:member:${C}`, { ...known, tool_call_id: `call-1:member:${C}` });
    expect(crossPostKind('call-1', await f.stored())).toBe('unknown');
    expect((await f.run(three, 'Post')).result).toEqual({
      error: expect.stringContaining('newer version'),
    });
    expect(f.send).not.toHaveBeenCalled();

    const long = fixture({ toolCallId: 'x'.repeat(250) });
    const refused = await long.run(three);
    expect(refused.result).toHaveProperty('error');
    expect(long.prepare).not.toHaveBeenCalled();
    expect(long.rows.size).toBe(0);
    // One channel uses the bare key, which still fits.
    expect((await long.run(input)).suspend).toHaveBeenCalledOnce();
  });

  it('goes on after a refused and an unconfirmed channel, and names both', async () => {
    const f = fixture({
      send: async ({ target }) =>
        target === A
          ? { outcome: 'refused', code: 'channel_unavailable' }
          : target === B
            ? { outcome: 'uncertain' }
            : { outcome: 'sent', ts: '1700000001.000100' },
    });
    await f.run(three);
    const text = await result(f);
    expect(text).toContain(`Posted in:\n- <#${C}>`);
    expect(text).toContain(`Not posted in:\n- <#${A}>: I cannot post in that channel.`);
    expect(text).toMatch(new RegExp(`Not confirmed by Slack.*\\n- <#${B}>`));
    expect(targets(f)).toEqual([A, B, C]);
  });

  it('stops the remaining sends when the switch goes off, authority is lost or time runs out', async () => {
    let on = true;
    const off = fixture({
      enabled: () => on,
      send: async () => {
        on = false;
        return { outcome: 'sent', ts: '1700000001.000100' };
      },
    });
    await off.run(three);
    expect(await result(off)).toContain(`- <#${B}>, <#${C}>: Cross-posting is off`);
    expect(targets(off)).toEqual([A]);

    const revoked = fixture();
    await revoked.run(three);
    revoked.authorize.mockResolvedValueOnce().mockRejectedValueOnce(new Error('revoked'));
    expect(await result(revoked)).toContain(`- <#${B}>, <#${C}>: I could no longer confirm`);
    expect(targets(revoked)).toEqual([A]);

    const times = [90_500, 90_500, 89_000];
    const late = fixture({ left: () => times.shift() ?? 0 });
    await late.run(three);
    expect(await result(late)).toContain(`- <#${B}>, <#${C}>: My time`);
    expect(targets(late)).toEqual([A]);
  });

  it('sends nothing when the time ends or the run is stopped while a channel is claimed', async () => {
    const times = [90_500, 89_000];
    const late = fixture({ left: () => times.shift() ?? 0 });
    await late.run(three);
    expect(await result(late)).toContain(`- <#${A}>, <#${B}>, <#${C}>: My time`);
    expect(late.events).toEqual([`cross-post:${A}`, `claim:${A}`]);
    expect((await late.stored()).map((row) => [row.outcome, row.failure])).toEqual(
      Array(3).fill(['failed', 'no_time']),
    );
    expect(targets(late)).toEqual([]);

    const stop = new AbortController();
    const stopped = fixture({
      signal: stop.signal,
      left: () => {
        // After the authority check, before the claim.
        stop.abort();
        return 1_000_000;
      },
    });
    await stopped.run(three);
    await result(stopped);
    expect((await stopped.stored()).map((row) => row.failure)).toEqual(
      Array(3).fill('authority_lost'),
    );
    expect(targets(stopped)).toEqual([]);
  });

  describe('a rate limit', () => {
    const limited = (retryAfterMs?: number) => {
      const calls: string[] = [];
      const send: CrossPostClient['send'] = async ({ target }) => {
        calls.push(target);
        return target === A && calls.length === 1
          ? {
              outcome: 'refused',
              code: 'rate_limited',
              ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            }
          : { outcome: 'sent', ts: '1700000001.000100' };
      };
      return send;
    };

    it('is waited out once, with a fresh check in the adapter', async () => {
      const f = fixture({ send: limited(20_000) });
      await f.run(three);
      expect(await result(f)).not.toContain('Not posted');
      expect(f.wait).toHaveBeenCalledExactlyOnceWith(20_000, expect.anything());
      expect(targets(f)).toEqual([A, A, B, C]);
      expect(f.send.mock.calls.map(([v]) => v.fresh)).toEqual([
        undefined,
        true,
        undefined,
        undefined,
      ]);
      expect(f.events.filter((event) => event === `claim:${A}`)).toHaveLength(1);
    });

    it.each<[string, number | undefined, () => number]>([
      ['longer than 20 s', 20_001, () => 1_000_000],
      ['without a time', undefined, () => 1_000_000],
      ['with too little time left', 10_000, () => 99_000],
    ])('%s is reported and not retried', async (_, ms, left) => {
      const f = fixture({ send: limited(ms), left });
      await f.run(three);
      expect(await result(f)).toContain(`- <#${A}>: Slack’s rate limit, try again later.`);
      expect(f.wait).not.toHaveBeenCalled();
      expect(targets(f)).toEqual([A, B, C]);
    });

    it('twice for one channel is reported, and the others still go out', async () => {
      const f = fixture({
        send: async ({ target }) =>
          target === A
            ? { outcome: 'refused', code: 'rate_limited', retryAfterMs: 1000 }
            : { outcome: 'sent', ts: '1700000001.000100' },
      });
      await f.run(three);
      expect(await result(f)).toContain(`Not posted in:\n- <#${A}>: Slack’s rate limit`);
      expect(targets(f)).toEqual([A, A, B, C]);
    });

    it('posts nothing when the switch or the authority goes while it is waited out', async () => {
      let on = true;
      const off = fixture({
        send: limited(1000),
        enabled: () => on,
        wait: async () => void (on = false),
      });
      await off.run(three);
      expect(await result(off)).toContain(`- <#${A}>, <#${B}>, <#${C}>: Cross-posting is off`);
      expect(targets(off)).toEqual([A]);

      let member = true;
      const revoked = fixture({ send: limited(1000), wait: async () => void (member = false) });
      revoked.authorize.mockImplementation(async () => {
        if (!member) throw new Error('revoked');
      });
      await revoked.run(three);
      expect(await result(revoked)).toContain('I could no longer confirm');
      expect(targets(revoked)).toEqual([A]);

      const stopped = fixture({
        send: limited(1000),
        wait: async () => Promise.reject(new Error('aborted')),
      });
      await stopped.run(three);
      await result(stopped);
      expect(targets(stopped)).toEqual([A]);
    });

    it.each(['authority', 'switch'])(
      'sends nothing again when the run is stopped during the %s check of the retry',
      async (during) => {
        const stop = new AbortController();
        let waited = false;
        const check = (name: string) => {
          if (waited && name === during) stop.abort();
        };
        const f = fixture({
          signal: stop.signal,
          send: limited(1000),
          wait: async () => void (waited = true),
          enabled: () => {
            check('switch');
            return true;
          },
        });
        await f.run(three);
        f.authorize.mockImplementation(async () => check('authority'));
        await result(f);
        expect(stop.signal.aborted).toBe(true);
        expect(targets(f)).toEqual([A]);
        expect((await f.stored()).map((row) => [row.outcome, row.failure])).toEqual(
          Array(3).fill(['failed', 'authority_lost']),
        );
      },
    );
  });

  it('sends nothing more after a crash in the middle, and says which channels are open', async () => {
    const f = fixture();
    await f.run(three);
    f.rows.get(`run-1/call-1:${A}`)!.outcome = 'claimed';
    const text = await result(f);
    expect(text).toContain(`Not posted in:\n- <#${B}>, <#${C}>: I was interrupted`);
    expect(text).toMatch(new RegExp(`Not confirmed by Slack.*\\n- <#${A}>`));
    expect(f.send).not.toHaveBeenCalled();
  });
});
