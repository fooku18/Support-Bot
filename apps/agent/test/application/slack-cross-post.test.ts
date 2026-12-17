import { describe, expect, it, vi } from 'vitest';
import { replyParts } from '../../src/domain/delivery/slack-charts.js';
import { payloadDigest, type CrossPostRow } from '../../src/infrastructure/storage/cross-posts.js';
import { requesterConfirmation } from '../../src/mastra/tools/requester-confirmation.js';
import {
  channelReference,
  slackCrossPostTool,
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

/** The cross_posts table, answering the four statements the store sends. */
function fakeDb() {
  const rows = new Map<string, CrossPostRow>();
  const id = (params: unknown[]) => `${params[0]}/${params[1]}`;
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const key = id(params);
    const row = rows.get(key);
    if (sql.startsWith('INSERT')) {
      if (row) return { rows: [], rowCount: 0 };
      const [run_id, tool_call_id, operation_id, team_id, source_channel, source_root_ts] =
        params as string[];
      const created: CrossPostRow = {
        run_id: run_id!,
        tool_call_id: tool_call_id!,
        operation_id: operation_id!,
        team_id: team_id!,
        source_channel: source_channel!,
        source_root_ts: source_root_ts!,
        target_channel: params[6] as string,
        requester: params[7] as string,
        body: params[8] as string,
        footer: params[9] as string,
        payload_sha256: params[10] as string,
        permalink: params[11] as string,
        outcome: 'prepared',
        failure: null,
        slack_ts: null,
      };
      rows.set(key, created);
      return { rows: [{ ...created }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT')) return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    if (sql.includes("SET outcome='claimed'")) {
      if (row?.outcome !== 'prepared') return { rows: [], rowCount: 0 };
      row.outcome = 'claimed';
      return { rows: [{ ...row }], rowCount: 1 };
    }
    // settleCrossPost
    if (!row || row.outcome !== params[2]) return { rows: [], rowCount: 0 };
    row.outcome = params[3] as CrossPostRow['outcome'];
    row.failure = params[4] as string | null;
    row.slack_ts = params[5] as string | null;
    return { rows: [], rowCount: 1 };
  });
  return { rows, db: { query } as never };
}

function fixture(
  options: {
    clicked?: { toolCallId: string; answer: string } | null;
    enabled?: () => boolean;
    prepare?: CrossPostClient['prepare'];
    send?: CrossPostClient['send'];
  } = {},
) {
  const { rows, db } = fakeDb();
  const lines: string[] = [];
  const prepare = vi.fn(
    options.prepare ??
      (async ({ text }: { text: string }) => ({
        outcome: 'prepared' as const,
        body: text.trim(),
        footer,
        permalink: 'https://example.com/t',
      })),
  );
  const send = vi.fn(
    options.send ??
      (async () => ({
        outcome: 'sent' as const,
        ts: '1700000001.000100',
        link: 'https://example.com/p',
      })),
  );
  const authorize = vi.fn(async () => {});
  const clicked =
    options.clicked === undefined ? { toolCallId: 'call-1', answer: 'Post' } : options.clicked;
  const tool = slackCrossPostTool({
    runId: 'run-1',
    identity,
    db,
    client: { prepare, send },
    authorize,
    enabled: async () => options.enabled?.() ?? true,
    ...(clicked ? { clicked } : {}),
    log: (line) => lines.push(line),
  });
  const run = async (input: Record<string, unknown>, resumeData?: string) => {
    const suspend = vi.fn(async () => {});
    const result = await tool.execute!(
      input as never,
      { agent: { suspend, resumeData, toolCallId: 'call-1', messages: [] } } as never,
    );
    return { result, suspend };
  };
  const row = () => rows.get('run-1/call-1');
  return { run, row, rows, prepare, send, authorize, lines };
}

const input = { channel: '<#C0TARGET01|incidents>', text: 'Builds fail since 10:00 UTC.' };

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
    const { run, row, send, lines } = fixture();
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

    // The resumed arguments are not what is sent: the frozen row is.
    const posted = await run({ channel: '<#C0OTHER001>', text: 'Something else.' }, 'Post');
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

  it('keeps the first payload when the first execution repeats', async () => {
    const { run, row, prepare } = fixture();
    await run(input);
    await run({ ...input, text: 'A different summary.' });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(row()!.body).toBe('Builds fail since 10:00 UTC.');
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
    const named = await bare.run({ ...input, channel: '#incidents' });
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
    expect(row()!.outcome).toBe('prepared');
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
