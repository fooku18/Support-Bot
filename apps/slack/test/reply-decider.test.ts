import { afterEach, describe, expect, it, vi } from 'vitest';
import { flattenMessageContent } from '../../agent/src/contracts/slack-message-content.js';
import { createNewThreadDecider, createReplyDecider } from '../src/reply-decider.js';

const env = {
  THREAD_REPLY_DECIDER_URL: 'https://decider.example/v1/classify',
  THREAD_REPLY_DECIDER_MODEL: 'decider-model',
  THREAD_REPLY_DECIDER_CLIENT_ID: 'support-agent',
};
const answer = (choice: string, reply = 0.8) =>
  Response.json({
    model: 'decider-model',
    answers: { reply: { type: 'choice', choice, probabilities: { reply, silent: 1 - reply } } },
  });
afterEach(() => vi.restoreAllMocks());

it('is off without a URL and refuses a URL without a model', () => {
  expect(createReplyDecider({})).toBeNull();
  expect(() =>
    createReplyDecider({ THREAD_REPLY_DECIDER_URL: env.THREAD_REPLY_DECIDER_URL }),
  ).toThrow('THREAD_REPLY_DECIDER_MODEL required');
  expect(() =>
    createReplyDecider({ ...env, THREAD_REPLY_DECIDER_URL: 'http://decider/v1/classify' }),
  ).toThrow('https');
});

it('asks one choice question with the bounded message and the client id', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply', 0.84));
  const decide = createReplyDecider(env)!;
  await expect(decide(`  and for Poland? ${'x'.repeat(3000)}`, false, true)).resolves.toEqual({
    reply: true,
    reason: 'decider',
    probability: 0.84,
  });
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(env.THREAD_REPLY_DECIDER_URL);
  expect(init?.headers).toMatchObject({ 'x-client-id': 'support-agent' });
  const body = JSON.parse(String(init?.body));
  expect(body.model).toBe('decider-model');
  expect(Object.keys(body.questions.reply.criteria)).toEqual(['reply', 'silent']);
  expect(body.state).toContain('The person who asked the assistant wrote');
  expect(body.state).toContain('and for Poland?');
  expect(body.state.length).toBeLessThan(2300);
});

it('ignores the "Sent using" attribution of a Slack app posting for the person', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('silent', 0.1));
  await expect(
    createReplyDecider(env)!('thanks! *Sent using* <@U0FAKEBOT01>', false, true),
  ).resolves.toMatchObject({ reply: false, reason: 'decider' });
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state).not.toContain('Sent using');
});

it('stays silent when the model says so', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('silent', 0.1));
  await expect(createReplyDecider(env)!('thanks!', false, true)).resolves.toEqual({
    reply: false,
    reason: 'decider',
    probability: 0.1,
  });
});

it.each([
  ['<@U0FAKEUSR01> can you check?', '@someone can you check?'],
  ['<@U0FAKEUSR01|jakob> can you check?', '@jakob can you check?'],
  ['fyi <!subteam^S01|@payments>', 'fyi @payments'],
  ['fyi <!subteam^S01>', 'fyi @group'],
  ['<!here> resolved', '@here resolved'],
  ['<!channel|channel> resolved', '@channel resolved'],
])('shows the model mentions as readable text: %j', async (text, shown) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('silent'));
  await createReplyDecider(env)!(text, false, true);
  const state = JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state as string;
  expect(state.endsWith(`:\n${shown}`)).toBe(true);
});

it('gives the model the last three thread messages with readable mentions', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply'));
  await createReplyDecider(env)!('can you check the logs too?', false, false, [
    { author: 'requester', text: 'fourth from last' },
    { author: 'requester', text: '@assistant why did order 12345 fail?' },
    { author: 'assistant', text: 'The payment provider timed out.' },
    { author: 'other', text: '<@U0FAKEUSR01|jakob> and <@U01> fyi *Sent using* <@U0FAKEBOT01>' },
  ]);
  const state = JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state as string;
  expect(state).not.toContain('fourth from last');
  expect(state).toContain(
    'the person who asked the assistant: @assistant why did order 12345 fail?\nthe assistant: The payment provider timed out.\nanother person: @jakob and @someone fyi\n\nSomeone in the thread now wrote this new message',
  );
  expect(state).toContain('can you check the logs too?');
});

it('shows links as their labels and says the assistant does work on request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply'));
  await createReplyDecider(env)!(
    'close <https://gitlab.example/code/app/-/merge_requests/12|!12> and <https://gitlab.example/x>',
    false,
    true,
    [
      {
        author: 'assistant',
        text: 'I opened <https://gitlab.example/code/app/-/merge_requests/12|!12>.',
      },
    ],
  );
  const state = JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state as string;
  expect(state.startsWith('A Slack thread with an AI assistant that does work on request.')).toBe(
    true,
  );
  expect(state).toContain('the assistant: I opened !12.');
  expect(state.endsWith(':\nclose !12 and https://gitlab.example/x')).toBe(true);
});

it('describes a message from another participant as such', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply'));
  await createReplyDecider(env)!('does the bot know the error rate?', false, false);
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state).toContain(
    'Someone in the thread wrote',
  );
});

it('replies to files without text and ignores an empty message without a model call', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  await expect(createReplyDecider(env)!(' ', true, true)).resolves.toEqual({
    reply: true,
    reason: 'files_only',
  });
  await expect(createReplyDecider(env)!(' ', false, true)).resolves.toEqual({
    reply: false,
    reason: 'empty',
  });
  await expect(createReplyDecider(env)!(' ', true, false)).resolves.toEqual({
    reply: false,
    reason: 'empty',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('sends no client id header when none is configured', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply'));
  await createReplyDecider({ ...env, THREAD_REPLY_DECIDER_CLIENT_ID: '' })!('why?', false, true);
  expect(Object.keys(fetch.mock.calls[0]![1]!.headers as object)).toEqual(['content-type']);
});

it.each([
  ['http_503', () => Promise.resolve(new Response('busy', { status: 503 }))],
  ['network', () => Promise.reject(new TypeError('fetch failed'))],
  ['timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
  ['malformed', () => Promise.resolve(Response.json({ answers: {} }))],
  ['malformed', () => Promise.resolve(Response.json(null))],
  ['malformed', () => Promise.resolve(new Response('not json'))],
])(
  'answers the requester and stays silent for others when the model is unavailable: %s (row %$)',
  async (failure, result) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(result);
    await expect(createReplyDecider(env)!('and for yesterday?', false, true)).resolves.toEqual({
      reply: true,
      reason: 'decider_unavailable',
      failure,
    });
    await expect(createReplyDecider(env)!('and for yesterday?', false, false)).resolves.toEqual({
      reply: false,
      reason: 'decider_unavailable',
      failure,
    });
  },
);

it('bounds the message and recent history without splitting a surrogate pair', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply', 0.9));
  const message = `${'x'.repeat(1999)}🙂 and what about Poland?`;
  const earlier = `${'y'.repeat(499)}🙂 earlier answer`;
  await createReplyDecider(env)!(message, false, true, [{ author: 'assistant', text: earlier }]);
  const state = JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state as string;
  expect(state).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
  );
  expect(state).toContain('x'.repeat(1999));
  expect(state).toContain('y'.repeat(499));
});

describe('new thread decider', () => {
  it('is off without a URL', () => {
    expect(createNewThreadDecider({})).toBeNull();
  });

  it('asks about the start of the message and who posted it', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => answer('silent', 0.02));
    const decide = createNewThreadDecider(env)!;
    await expect(
      decide(`Robin acknowledged alert <https://opsg.in/a|#100540>\n\n${'x'.repeat(500)}`, true),
    ).resolves.toEqual({ reply: false, reason: 'decider', probability: 0.02 });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(Object.keys(body.questions.reply.criteria)).toEqual(['reply', 'silent']);
    const opening = 'Robin acknowledged alert <https://opsg.in/a|#100540>';
    expect(body.state).toBe(
      `An app posted a new message in a Slack channel. It starts with: ${opening} ${'x'.repeat(119 - opening.length)}`,
    );
    await decide('Hi team,\n<@U0FAKEUSR01> is checkout down?', false);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).state).toContain(
      'A person posted a new message in a Slack channel. It starts with: Hi team, @someone is checkout down?',
    );
  });

  it('leaves unlabelled links out of the start so the alert body fits', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('reply'));
    const alert = flattenMessageContent({
      text: '',
      attachments: [
        {
          title: '#100314: [P2] [Triggered] [Synthetics] Example check is OK',
          title_link:
            'https://opsg.in/a/i/exampleorg/00000000-0000-0000-0000-000000000000-1796281082165',
          text: 'The test failed.\nApp: <https://gitlab.example/app> [Board]( <https://datadog.example/d> ), https://x.example/y <https://opsg.in/b|#2>',
        },
      ],
    });
    await createNewThreadDecider(env)!(alert, true);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state).toBe(
      'An app posted a new message in a Slack channel. It starts with: #100314: [P2] [Triggered] [Synthetics] Example check is OK The test failed. App: [Board], <https://opsg.in/b|#2>',
    );
  });

  it('starts a message without text without a model call', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await expect(createNewThreadDecider(env)!(' ', false)).resolves.toEqual({
      reply: true,
      reason: 'empty',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['http_503', () => Promise.resolve(new Response('busy', { status: 503 }))],
    ['timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ['malformed', () => Promise.resolve(Response.json({ answers: {} }))],
  ])(
    'retries with a longer deadline when the model is unavailable: %s',
    async (failure, result) => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(result)
        .mockImplementationOnce(async () => answer('silent', 0.06));
      const decision = await createNewThreadDecider(env)!('System closed alert #100759', true);
      expect(decision).toMatchObject({ reason: 'retrying', failure });
      await expect(decision.reason === 'retrying' && decision.retry).resolves.toEqual({
        reply: false,
        reason: 'decider',
        probability: 0.06,
      });
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([2000, 15000]);
      expect(fetch.mock.calls[1]![1]?.body).toBe(fetch.mock.calls[0]![1]?.body);
    },
  );

  it('starts the thread when the retry fails too', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const decision = await createNewThreadDecider(env)!('checkout is down', false);
    await expect(decision.reason === 'retrying' && decision.retry).resolves.toEqual({
      reply: true,
      reason: 'decider_unavailable',
      failure: 'timeout',
    });
  });
});

describe('choice criteria sent to the decider', () => {
  it.each([
    [
      'The assistant was making slides earlier.',
      'silent',
      'a remark',
      'third-person remark about the assistant',
    ],
    [
      'The assistant’s answer was helpful.',
      'silent',
      'also praise of the assistant',
      'including praise',
    ],
    [
      'The assistant’s answer omitted Poland; please add it.',
      'reply',
      'reports a problem or correction about its reply or work',
      'a report of a problem with its work',
    ],
  ] as const)(
    'sends the rule for "%s" to both prompts',
    async (message, choice, threadRule, newThreadRule) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(choice));
      await createReplyDecider(env)!(message, false, true);
      await createNewThreadDecider(env)!(message, false);
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [i, rule] of [threadRule, newThreadRule].entries()) {
        const { state, questions } = JSON.parse(String(fetch.mock.calls[i]![1]?.body));
        expect(state).toContain(message);
        expect(questions.reply.criteria[choice]).toContain(rule);
        expect(questions.reply.criteria.silent).toContain('asks for nothing');
      }
    },
  );

  it('keeps the existing-thread rule for an ordinary remark addressed to nobody', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('silent'));
    const message = 'The staging deployment completed successfully.';
    await createReplyDecider(env)!(message, false, false);
    const { state, questions } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(state).toContain(message);
    expect(questions.reply.criteria.silent).toContain('small talk or a remark');
    expect(questions.reply.criteria.silent).toContain('addressed to another person');
  });

  it('names short work instructions in a thread as requests', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('reply'));
    await createReplyDecider(env)!('create MR', false, true);
    const { questions } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(questions.reply.criteria.reply).toContain(
      'create or close a merge request, implement, fix, go ahead',
    );
  });

  it('gives an alert status update precedence over the repeated problem in a new thread', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('silent'));
    const message = 'System added note: checkout is down';
    await createNewThreadDecider(env)!(message, true);
    const { state, questions } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(state).toContain(message);
    expect(questions.reply.criteria.silent).toContain('System added note');
    expect(questions.reply.criteria.reply).toContain(
      'An alert status update stays silent even when it repeats a problem.',
    );
  });
});
