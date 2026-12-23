import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode, type WebClient } from '@slack/web-api';
import {
  createSlackClient,
  postMessage,
  addReaction,
  previewText,
  replyBlocks,
  MAX_FOOTER_CHARS,
  QUESTION_ACTION,
  CREATE_CHANGE_ACTION,
  FEEDBACK_ACTION,
  RESUME_STOP_ACTION,
  SLACK_TEXT_CHARS,
  SlackPostError,
  fetchHistoryPage,
  fetchRepliesPage,
  type SlackDeps,
} from '../src/slackclient.js';
import { SLACK_MARKDOWN_CHARS } from '../../agent/src/domain/delivery/long-answer.js';
import { flattenOwnAnswer } from '../../agent/src/contracts/slack-message-content.js';

describe('Slack reply payload', () => {
  it('sends standard Markdown through a native block, the fallback, and invisible delivery metadata', async () => {
    const text = [
      'Booking reference: **CF-731**. Timeout: *45 minutes*.',
      '- [Documentation](https://example.com)',
      '`literal **asterisks**`',
      '```js\nconst value = "**unchanged**";\n```',
    ].join('\n');
    let payload: Record<string, string> | undefined;
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      payload = Object.fromEntries(new URLSearchParams(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: { ts: '1.000001', text } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('missing server port');
      const webClient = createSlackClient('local-test-token', {
        slackApiUrl: `http://127.0.0.1:${address.port}/`,
      });
      const result = await postMessage(
        { webClient, botUserId: 'UBOT' },
        {
          channel: 'CTEST',
          thread_ts: '1.000000',
          text,
          delivery: { operationId: 'out-1-format', revision: 3, answer: true },
        },
      );
      expect(result.ts).toBe('1.000001');
      expect(payload).toMatchObject({ channel: 'CTEST', thread_ts: '1.000000', text });
      expect(JSON.parse(payload?.blocks ?? 'null')).toEqual([{ type: 'markdown', text }]);
      expect(payload?.markdown_text).toBeUndefined();
      expect(JSON.parse(payload?.metadata ?? 'null')).toEqual({
        event_type: 'support_agent_delivery',
        event_payload: { operation_id: 'out-1-format', revision: 3, answer: true },
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

describe('long answers', () => {
  const items = Array.from(
    { length: 110 },
    (_, index) =>
      `${index + 1}. Item ${index + 1}: ${'a sentence about a tree species. '.repeat(3).trim()}`,
  );
  const answer = items.join('\n');

  it('keeps a text within the bound unchanged', () => {
    expect(previewText('short answer')).toBe('short answer');
    const exact = 'x'.repeat(SLACK_TEXT_CHARS);
    expect(previewText(exact)).toBe(exact);
  });

  it('previews a longer text up to the last line break before the bound', () => {
    expect(answer.length).toBeGreaterThan(10_000);
    const preview = previewText(answer);
    expect(preview.length).toBeLessThanOrEqual(SLACK_TEXT_CHARS);
    expect(preview.endsWith(' …')).toBe(true);
    const head = preview.slice(0, -2);
    expect(answer.startsWith(head)).toBe(true);
    expect(answer[head.length]).toBe('\n');
  });

  it('cuts hard without a late line break and never splits a surrogate pair', () => {
    const flat = previewText('y'.repeat(SLACK_TEXT_CHARS + 50));
    expect(flat).toBe(`${'y'.repeat(SLACK_TEXT_CHARS - 2)} …`);
    const emoji = previewText(`${'z'.repeat(SLACK_TEXT_CHARS - 3)}${'😀'.repeat(20)}`);
    expect(emoji.length).toBeLessThanOrEqual(SLACK_TEXT_CHARS);
    expect(emoji).toBe(`${'z'.repeat(SLACK_TEXT_CHARS - 3)} …`);
  });

  it('posts the whole answer in the markdown block and a bounded preview text', async () => {
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000002' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000002',
        text: answer,
        delivery: { operationId: 'out-1-long', revision: 2, answer: true },
      },
    );
    const args = (post.mock.calls[0] as unknown as [{ text: string; blocks: unknown[] }])[0];
    expect(args.text).toBe(previewText(answer));
    expect(args.text.length).toBeLessThanOrEqual(SLACK_TEXT_CHARS);
    expect(args.blocks[0]).toEqual({ type: 'markdown', text: answer });
    // Read back on a fresh session, the preview is dropped as contained.
    expect(flattenOwnAnswer({ text: args.text, blocks: args.blocks })).toBe(answer);
  });
});

describe('answer footer', () => {
  it('renders the footer as a context line below the answer, outside text and context', async () => {
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000003' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000003',
        text: 'The answer.',
        footer: '✅ Done · *opus*',
        delivery: { operationId: 'out-1-footer', revision: 1, answer: true },
      },
    );
    const args = (post.mock.calls[0] as unknown as [{ text: string; blocks: unknown[] }])[0];
    expect(args.text).toBe('The answer.');
    expect(args.blocks).toEqual([
      { type: 'markdown', text: 'The answer.' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '✅ Done · *opus*' }] },
    ]);
    expect(flattenOwnAnswer({ text: args.text, blocks: args.blocks })).toBe('The answer.');
  });

  it('posts question choices as buttons below the question, outside text and context', async () => {
    const RUN = '0a1b2c3d-0000-4000-8000-000000000001';
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000004' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000004',
        text: 'Which market?',
        choices: { runId: RUN, toolCallId: 'call-1', options: ['DE', 'All markets'] },
        delivery: { operationId: 'out-1-question', revision: 1, answer: true },
      },
    );
    const args = (post.mock.calls[0] as unknown as [{ text: string; blocks: unknown[] }])[0];
    expect(args.text).toBe('Which market?');
    expect(args.blocks).toEqual([
      { type: 'markdown', text: 'Which market?' },
      {
        type: 'actions',
        block_id: 'call-1',
        elements: [
          {
            type: 'button',
            action_id: `${QUESTION_ACTION}:0`,
            text: { type: 'plain_text', text: 'DE' },
            value: `${RUN}:DE`,
          },
          {
            type: 'button',
            action_id: `${QUESTION_ACTION}:1`,
            text: { type: 'plain_text', text: 'All markets' },
            value: `${RUN}:All markets`,
          },
        ],
      },
    ]);
    expect(flattenOwnAnswer({ text: args.text, blocks: args.blocks })).toBe('Which market?');
  });

  it('posts a question as long as Slack takes in one block, uncut and with its buttons', async () => {
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000004' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    const line = '*Checks in CI only:* `a | b` & <x> in `group__app`; more.\n';
    const text = line.repeat(Math.floor(SLACK_MARKDOWN_CHARS / line.length)).trimEnd();
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000004',
        text,
        choices: {
          runId: '0a1b2c3d-0000-4000-8000-000000000001',
          toolCallId: 'call-1',
          options: ['Confirm plan', 'Change it'],
        },
        delivery: { operationId: 'out-1-question', revision: 1, answer: true },
      },
    );
    const args = (post.mock.calls[0] as unknown as [{ blocks: unknown[] }])[0];
    expect(args.blocks).toEqual([
      { type: 'markdown', text },
      expect.objectContaining({ type: 'actions', block_id: 'call-1' }),
    ]);
  });

  it('puts the feedback buttons under a final answer, outside text and context', async () => {
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000005' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000005',
        text: 'The answer.',
        footer: 'Done',
        feedbackRunId: 'run-1',
        delivery: { operationId: 'out-1-feedback', revision: 1, answer: true },
      },
    );
    const args = (post.mock.calls[0] as unknown as [{ text: string; blocks: unknown[] }])[0];
    expect(args.blocks.slice(1)).toEqual([
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Done' }] },
      {
        type: 'actions',
        block_id: FEEDBACK_ACTION,
        elements: [
          {
            type: 'button',
            action_id: `${FEEDBACK_ACTION}:up`,
            text: { type: 'plain_text', text: 'Helpful' },
            value: 'run-1',
          },
          {
            type: 'button',
            action_id: `${FEEDBACK_ACTION}:down`,
            text: { type: 'plain_text', text: 'Not helpful' },
            value: 'run-1',
          },
        ],
      },
    ]);
    expect(flattenOwnAnswer({ text: args.text, blocks: args.blocks })).toBe('The answer.');
  });

  it('puts Create MR before the votes of an answer that offers a change', async () => {
    const post = vi.fn(async () => ({ ok: true, message: { ts: '1.000005' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000005',
        text: 'The answer.',
        feedbackRunId: 'run-1',
        createChangeRunId: 'run-1',
        delivery: { operationId: 'out-1-change', revision: 1, answer: true },
      },
    );
    const args = (
      post.mock.calls[0] as unknown as [{ text: string; blocks: Array<{ elements?: unknown[] }> }]
    )[0];
    expect(args.blocks.at(-1)?.elements).toMatchObject([
      {
        type: 'button',
        action_id: CREATE_CHANGE_ACTION,
        text: { type: 'plain_text', text: 'Create MR' },
        value: 'run-1',
      },
      { action_id: `${FEEDBACK_ACTION}:up` },
      { action_id: `${FEEDBACK_ACTION}:down` },
    ]);
    expect(flattenOwnAnswer({ text: args.text, blocks: args.blocks })).toBe('The answer.');
  });

  it('renders Resume with the stopped run as its value, outside the answer text', async () => {
    const post = vi.fn(async (_args: unknown) => ({ ok: true, message: { ts: '1.000005' } }));
    const webClient = { chat: { postMessage: post } } as unknown as WebClient;
    await postMessage(
      { webClient, botUserId: 'UBOT' },
      {
        channel: 'CTEST',
        thread_ts: '1.000001',
        text: 'Stopped.',
        resumeStopRunId: 'stopped-run',
        delivery: { operationId: 'out-stop', revision: 1, answer: true },
      },
    );
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Stopped.',
        blocks: expect.arrayContaining([
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Try again' },
                action_id: RESUME_STOP_ACTION,
                value: 'stopped-run',
              },
            ],
          },
        ]),
      }),
    );
  });

  it('omits an empty footer and bounds a long one', () => {
    expect(replyBlocks('a', '  ')).toEqual([{ type: 'markdown', text: 'a' }]);
    expect(replyBlocks('a')).toEqual([{ type: 'markdown', text: 'a' }]);
    const [, context] = replyBlocks('a', 'f'.repeat(MAX_FOOTER_CHARS + 10)) as [
      unknown,
      { elements: [{ text: string }] },
    ];
    expect(context.elements[0].text).toHaveLength(MAX_FOOTER_CHARS);
  });
});

describe('addReaction (intake acknowledgment hint)', () => {
  it('treats already_reacted as success for duplicate redeliveries', async () => {
    const webClient = {
      reactions: {
        add: vi.fn(async () => {
          throw Object.assign(new Error('reactions.add failed'), {
            data: { error: 'already_reacted' },
          });
        }),
      },
    } as unknown as WebClient;
    await expect(
      addReaction(
        { webClient, botUserId: 'UBOT' },
        { channel: 'C1', timestamp: '1.0', name: 'eyes' },
      ),
    ).resolves.toBeUndefined();
    expect(webClient.reactions.add).toHaveBeenCalledOnce();
  });

  it('classifies other failures like posts (rate limited, definite, ambiguous)', async () => {
    const rateLimited = {
      reactions: {
        add: vi.fn(async () => {
          throw Object.assign(new Error('rate limited'), {
            code: 'slack_webapi_rate_limited_error',
            retryAfter: 7,
          });
        }),
      },
    } as unknown as WebClient;
    const rateErr = await addReaction(
      { webClient: rateLimited, botUserId: undefined },
      { channel: 'C1', timestamp: '1.0', name: 'eyes' },
    ).catch((err) => err);
    expect(rateErr).toBeInstanceOf(SlackPostError);
    expect((rateErr as SlackPostError).failure.kind).toBe('rate_limited');

    const definite = {
      reactions: {
        add: vi.fn(async () => {
          throw Object.assign(new Error('not in channel'), { data: { error: 'not_in_channel' } });
        }),
      },
    } as unknown as WebClient;
    const definiteErr = await addReaction(
      { webClient: definite, botUserId: undefined },
      { channel: 'C1', timestamp: '1.0', name: 'eyes' },
    ).catch((err) => err);
    expect(definiteErr).toBeInstanceOf(SlackPostError);
    expect((definiteErr as SlackPostError).failure.kind).toBe('definite');

    for (const failure of [
      Object.assign(new Error('A request error occurred: socket hang up'), {
        code: ErrorCode.RequestError,
      }),
      Object.assign(new Error('An HTTP protocol error occurred: statusCode = 503'), {
        code: ErrorCode.HTTPError,
        statusCode: 503,
      }),
    ]) {
      const transport = {
        reactions: {
          add: vi.fn(async () => {
            throw failure;
          }),
        },
      } as unknown as WebClient;
      const transportErr = await addReaction(
        { webClient: transport, botUserId: undefined },
        { channel: 'C1', timestamp: '1.0', name: 'eyes' },
      ).catch((err) => err);
      expect(transportErr).toBeInstanceOf(SlackPostError);
      expect((transportErr as SlackPostError).failure.kind).toBe('ambiguous');
    }
  });
});

describe('native read-only rate limits', () => {
  it('honors a definite read Retry-After, but never retries writes, long waits or unknown failures', async () => {
    const calls = new Map<string, number>();
    const server = createServer((req, res) => {
      const method = req.url!;
      calls.set(method, (calls.get(method) ?? 0) + 1);
      if (method === '/files.info') {
        res.writeHead(500).end();
      } else if (method === '/conversations.members' && calls.get(method) === 2) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, members: [] }));
      } else if (method === '/users.conversations' && calls.get(method) === 2) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, channels: [] }));
      } else {
        res.writeHead(429, { 'retry-after': method === '/conversations.info' ? '25' : '1' }).end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('port unavailable');
      const waits: number[] = [];
      const client = createSlackClient('synthetic', {
        slackApiUrl: `http://127.0.0.1:${address.port}/`,
        boundedReadRetries: true,
        readRetryDelay: async (ms) => {
          waits.push(ms);
        },
      });
      expect((await client.conversations.members({ channel: 'CTEST' })).members).toEqual([]);
      expect(waits).toEqual([1000]);
      await expect(
        client.chat.postMessage({ channel: 'CTEST', text: 'never replay' }),
      ).rejects.toBeDefined();
      await expect(client.conversations.info({ channel: 'CTEST' })).rejects.toBeDefined();
      await expect(client.files.info({ file: 'FTEST' })).rejects.toBeDefined();
      // Repeated429s on the current-source authority read exhaust the bounded
      // retries; callers receive a refusal rather than stale authorization.
      await expect(
        client.conversations.replies({ channel: 'CTEST', ts: '1.000001' }),
      ).rejects.toBeDefined();
      expect(waits).toEqual([1000, 1000, 1000]);
      expect((await client.users.conversations({})).channels).toEqual([]);
      expect(waits).toHaveLength(4);
      expect(Object.fromEntries(calls)).toEqual({
        '/conversations.members': 2,
        '/chat.postMessage': 1,
        '/conversations.info': 1,
        '/files.info': 1,
        '/conversations.replies': 3,
        '/users.conversations': 2,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('page reads', () => {
  const deps = (result: unknown) =>
    ({
      webClient: {
        conversations: { history: async () => result, replies: async () => result },
      },
    }) as unknown as SlackDeps;
  const history = (result: unknown) =>
    fetchHistoryPage(deps(result), { channel: 'C1', oldest: '1.000001', limit: 100 });
  const replies = (result: unknown) =>
    fetchRepliesPage(deps(result), { channel: 'C1', rootTs: '1.000001', limit: 100 });

  it('refuses a response without a messages array instead of reading it as empty', async () => {
    for (const result of [{ ok: true }, { ok: true, messages: null }, { ok: true, messages: {} }]) {
      await expect(history(result)).rejects.toThrow('Slack returned no messages');
      await expect(replies(result)).rejects.toThrow('Slack returned no messages');
    }
  });

  it('returns the cursor, whether more pages follow and whether the read was limited', async () => {
    expect(
      await history({
        ok: true,
        messages: [],
        has_more: true,
        is_limited: true,
        response_metadata: { next_cursor: 'next' },
      }),
    ).toEqual({ messages: [], nextCursor: 'next', hasMore: true, isLimited: true });
    expect(
      await replies({ ok: true, messages: [], response_metadata: { next_cursor: '' } }),
    ).toEqual({ messages: [], nextCursor: undefined, hasMore: false, isLimited: false });
  });

  it('reads a fork root and a link-back only from metadata of their form', async () => {
    const forkId = 'a'.repeat(32);
    const message = (event_type: string, event_payload: Record<string, unknown>) => ({
      ts: '1.000002',
      bot_id: 'B1',
      metadata: { event_type, event_payload },
    });
    const [root, bot, link, short, badRequester, badBot] = (
      await history({
        ok: true,
        messages: [
          message('support_agent_fork', { forkId, requester: 'U1' }),
          message('support_agent_fork', { forkId, requester: 'B2', authorBotId: 'B2' }),
          message('support_agent_fork_link', { forkId }),
          message('support_agent_fork', { forkId: 'abc', requester: 'U1' }),
          message('support_agent_fork', { forkId, requester: 'nobody' }),
          message('support_agent_fork', { forkId, requester: 'U1', authorBotId: 'x' }),
        ],
      })
    ).messages;
    expect(root!.fork).toEqual({ forkId, requester: 'U1', authorBotId: null });
    expect(bot!.fork).toEqual({ forkId, requester: 'B2', authorBotId: 'B2' });
    expect(link!.fork).toBeUndefined();
    expect(link!.forkLinkId).toBe(forkId);
    expect(root!.forkLinkId).toBeUndefined();
    for (const m of [short, badRequester, badBot]) expect(m!.fork).toBeUndefined();
  });
});
