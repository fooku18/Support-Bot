/* eslint-disable @typescript-eslint/no-explicit-any -- synthetic wire fixture asserts real framework payloads at runtime */
/** Review comments (`GITLAB_REVIEW_COMMENTS=on`): the card, its click and the
 * comments of real durable runs, against a scripted model and a fake tool runtime. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import {
  claimCrossPost,
  prepareCrossPostCard,
} from '../../../apps/agent/src/infrastructure/storage/cross-posts.js';

const START = 'Start review';
const SHA = 'c'.repeat(40);
const refs = { base_sha: 'a'.repeat(40), start_sha: 'b'.repeat(40), head_sha: SHA };
const mrUrl = (iid: number) =>
  `https://gitlab.synthetic.invalid/synthetic/project/-/merge_requests/${iid}`;

type Step = { tool: string; input: unknown; cut?: true; before?: () => void } | { text: string };
export const reviewFixture = {
  /** What the model does next, one entry per request. */
  script: [] as Step[],
  /** The model's tool names and the tool results, per request. */
  tools: [] as string[][],
  results: [] as string[],
  /** Every operation that reached the tool runtime. */
  calls: [] as any[],
  /** Runs when a comment arrives, before its answer; may give another answer. */
  onComment: undefined as undefined | ((body: string) => Promise<unknown> | unknown),
  /** The workspace's cross-posting switch and the channel's Slack assignment. */
  crossPosting: true,
  slack: false,
  /** Each channel search with its action token, and each sent cross-post's destination. */
  searches: [] as string[][],
  crossPosts: [] as string[],
  /** Runs when a cross-post arrives, before its answer; without one it is `uncertain`. */
  onCrossPost: undefined as
    | undefined
    | ((
        target: string,
      ) => Promise<{ outcome: 'sent'; ts: string } | undefined> | { outcome: 'sent'; ts: string }),
};
let notes = 0;

export function reviewReply(body: any): { content: any[]; reason: string } {
  reviewFixture.tools.push(body.tools?.map((t: any) => t.name) ?? []);
  const last = [body.messages.at(-1).content].flat();
  for (const part of last)
    if (part?.type === 'tool_result')
      reviewFixture.results.push(
        typeof part.content === 'string'
          ? part.content
          : part.content.map((p: any) => p.text).join(''),
      );
  const step = reviewFixture.script.shift();
  assert(step, 'unexpected model request');
  if ('text' in step) return { content: [{ type: 'text', text: step.text }], reason: 'end_turn' };
  step.before?.();
  return {
    content: [
      {
        type: 'tool_use',
        id: `review-step-${process.pid}-${reviewFixture.tools.length}`,
        name: step.tool,
        input: step.input,
      },
    ],
    reason: step.cut ? 'max_tokens' : 'tool_use',
  };
}

/** The tool runtime's `/gitlab` for the two operations of the review. */
export async function reviewPeer(bytes: string): Promise<unknown> {
  const { operation, operationArgs: args, credentialVersion } = JSON.parse(bytes);
  assert.equal(credentialVersion, 1);
  reviewFixture.calls.push(args);
  const completed = (output: unknown, httpStatus = 200) => ({
    status: 'completed',
    httpStatus,
    truncated: false,
    output: JSON.stringify(output),
  });
  if (operation === 'locate_merge_request_lines')
    return completed({
      project_id: 42,
      web_url: mrUrl(args.merge_request_iid),
      ...refs,
      lines: args.lines.map((line: any) => ({
        position: { old_path: line.path, new_path: line.path, new_line: line.line },
      })),
    });
  assert.equal(operation, 'create_merge_request_comment');
  const other = await reviewFixture.onComment?.(args.body);
  if (other) return other;
  notes++;
  return completed({ id: notes, web_url: `${mrUrl(args.merge_request_iid)}#note_${notes}` }, 201);
}

const ask = (...iids: number[]): Step => ({
  tool: 'confirm_review',
  input: { merge_requests: iids.map(mrUrl) },
});
const comment = (iid: number, points: string[]): Step => ({
  tool: 'comment_on_merge_request',
  input: {
    merge_request: mrUrl(iid),
    head_sha: SHA,
    comments: points.map((body, index) =>
      index % 2 ? { body } : { body, line: { path: 'a.ts', side: 'new', line: 7, text: 'x' } },
    ),
  },
});
const summary: Step = { text: 'Review summary.' };

export async function reviewScenario(c: any) {
  const { root, phase, check, service, pool, makeInput, startAndWait, options, slackBytes } = c;
  const fixture = reviewFixture;
  const posted = () =>
    fixture.calls.filter((a) => a.kind === 'create_merge_request_comment').map((a) => a.body);
  const reset = (...script: Step[]) => {
    fixture.script = script;
    fixture.results = [];
    fixture.tools = [];
    fixture.calls = [];
    fixture.searches = [];
    fixture.crossPosts = [];
    fixture.onComment = undefined;
    fixture.onCrossPost = undefined;
  };
  let index = phase === 'review' ? 0 : phase === 'review-killed' ? 300 : 600;
  const input = (change: object = {}) => {
    index++;
    return {
      ...makeInput('Review this', '1794742000.' + (930000 + index), `review-${phase}-${index}`),
      ...change,
    };
  };
  const actions = async (runId: string): Promise<string[]> =>
    (
      await pool.query(
        "SELECT action FROM native_agents.actions WHERE run_id=$1 AND action LIKE 'review-%' AND action NOT LIKE 'review-point:%' ORDER BY action",
        [runId],
      )
    ).rows.map((r: { action: string }) => r.action);
  const key = (iid: number) => `ti_1150000000000001:synthetic/project!${iid}`;
  /** A run up to its card, with the model's steps after the click. */
  const card = async (iid: number, ...after: Step[]) => {
    reset(ask(iid), ...after);
    const accepted = input();
    const h = await startAndWait(accepted);
    assert(h.suspended, JSON.stringify(h));
    assert.deepEqual(posted(), []);
    return { ...h, input: accepted };
  };
  const answer = async (h: any, text = START, via: string | null = 'button') => {
    await service.resume(h.runId, 'UOWNER', h.owner, h.suspended.toolCallId, text, via);
    return service.result(h.runId, 'UOWNER', h.owner);
  };
  const present = async (h: any) => {
    await service.present(h.runId, 'UOWNER', h.owner, c.send);
    const post = new URLSearchParams(slackBytes.at(-1));
    return { text: post.get('text')!, blocks: JSON.parse(post.get('blocks') ?? '[]') };
  };
  const labels = (blocks: any[]) =>
    blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e: any) => e.value));
  const crossPost = (channels: string | string[], before?: () => void): Step => ({
    tool: 'slack_cross_post',
    input: { channels: [channels].flat(), text: 'Summary' },
    ...(before ? { before } : {}),
  });
  const TARGETS = ['C0TARGET01', 'C0TARGET02', 'C0TARGET03'];
  /** A run up to the card for several channels. */
  const severalCard = async (channels = TARGETS, text = 'Summary') => {
    reset(
      { tool: 'slack_cross_post', input: { channels: channels.map((id) => `<#${id}>`), text } },
      summary,
    );
    const accepted = input();
    const h = await startAndWait(accepted);
    assert(h.suspended, JSON.stringify(fixture.results));
    const key = { runId: h.runId as string, toolCallId: h.suspended.toolCallId as string };
    // The card takes an answer or a save only once it is posted.
    return { ...h, input: accepted, key, blocks: (await present(h)).blocks };
  };
  /** A press on a card whose Post carries `digest`. */
  const press = (h: any, label: string, digest?: string) =>
    service.resume(h.runId, 'UOWNER', h.owner, h.key.toolCallId, label, 'button', false, digest);
  /** Presses Post and resolves once the second send started, which never ends. */
  const postUntilSecond = async (h: any) => {
    const second = new Promise<void>((resolve) => {
      fixture.onCrossPost = (target) => {
        if (target !== TARGETS[1]) return { outcome: 'sent', ts: '1794742000.000001' };
        resolve();
        return new Promise(() => {});
      };
    });
    const { buttons } = await service.crossPostChannels(h.input, h.key);
    await press(h, 'Post', buttons.digest);
    await second;
  };
  const lastResult = () => JSON.parse(fixture.results.at(-1)!);
  const outcomes = () => lastResult().comments.map((r: any) => r.outcome);

  if (phase === 'review') {
    await check('review-tools-only-for-a-person-with-gitlab-and-the-setting', async () => {
      const both = async (change: object = {}, readOnly?: boolean) => {
        reset(summary);
        const accepted = input(change);
        const h = await service.start(accepted, readOnly);
        await service.result(h.runId, accepted.userId, h.owner);
        return ['confirm_review', 'comment_on_merge_request'].map((name) =>
          fixture.tools[0]!.includes(name),
        );
      };
      const none = [false, false];
      assert.deepEqual(await both(), [true, true]);
      assert.deepEqual(await both({ userId: 'BALERTS', authorBotId: 'BALERTS' }), none);
      assert.deepEqual(
        await both({ eventId: 'followup:00000000-0000-4000-8000-000000000421' }),
        none,
      );
      assert.deepEqual(await both({}, true), none);
      c.assignGitlab(false);
      assert.deepEqual(await both(), none);
      c.assignGitlab(true);
      const { reviewComments } = options;
      delete options.reviewComments;
      assert.deepEqual(await both(), none);
      options.reviewComments = reviewComments;
    });
    await check('review-in-a-planning-and-a-coding-thread-asks-and-posts', async () => {
      const names = ['confirm_review', 'comment_on_merge_request'];
      const outcome: Record<string, unknown> = {};
      c.assignPhases(true);
      try {
        for (const [iid, phase, mark] of [
          [21, 'planning', 'coding-route'],
          [22, 'coding', 'plan-handoff'],
        ] as const) {
          // The thread's first run went over to another model's phase.
          reset(summary);
          const first = input();
          const h = await startAndWait(first);
          await pool.query(
            'INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3)',
            [h.runId, mark, 'UOWNER'],
          );
          const next = (change: object = {}) => ({
            ...input(change),
            rootTs: first.rootTs,
          });
          const run = async (change: object = {}) => {
            const accepted = next(change);
            const started = await service.start(accepted);
            const result = await service.result(started.runId, 'UOWNER', started.owner);
            const { rows } = await pool.query(
              "SELECT accepted->>'phase' AS phase FROM native_agents.requests WHERE run_id=$1",
              [started.runId],
            );
            return { ...result, ...started, phase: rows[0].phase };
          };
          reset(ask(iid), comment(iid, ['One', 'Two']), summary);
          const asked = await run();
          assert.equal(asked.phase, phase);
          assert(asked.suspended, JSON.stringify(asked));
          assert(fixture.tools[0]!.includes('propose_plan'));
          const shown = await present(asked);
          assert.deepEqual(labels(shown.blocks), [`${asked.runId}:${START}`]);
          assert.match((await answer(asked)).text, /Review summary\.$/);
          assert.deepEqual(posted(), ['One', 'Two']);
          const offered = fixture.tools[0]!;

          // With the setting off, the same run differs by the two tools only.
          const { reviewComments } = options;
          delete options.reviewComments;
          reset(summary);
          const plain = await run();
          options.reviewComments = reviewComments;
          assert.equal(plain.phase, phase);
          assert.deepEqual(
            fixture.tools[0]!.toSorted(),
            offered.filter((name) => !names.includes(name)).toSorted(),
          );

          // Runs the assistant starts itself, also when an update cut them.
          for (const event of ['plan-handoff:', 'coding-route:']) {
            reset(summary);
            const own = await run({ eventId: `${event}${plain.runId}` });
            assert(own.phase, 'a handed over run has a phase');
            assert(!names.some((name) => fixture.tools[0]!.includes(name)), event);
            reset(summary);
            await run({ eventId: `deploy-continue:${own.runId}` });
            assert(!names.some((name) => fixture.tools[0]!.includes(name)), event);
          }
          reset(summary);
          await run({ eventId: `deploy-continue:${plain.runId}` });
          assert(names.every((name) => fixture.tools[0]!.includes(name)));
          outcome[phase] = asked.runId;
        }
      } finally {
        c.assignPhases(false);
      }
      return outcome;
    });
    await check('review-posts-25-points-in-three-calls-after-one-click', async () => {
      const points = Array.from({ length: 25 }, (_, i) => `Point ${i + 1}`);
      const h = await card(
        1,
        comment(1, points.slice(0, 10)),
        comment(1, points.slice(10, 20)),
        comment(1, points.slice(20)),
        summary,
      );
      const shown = await present(h);
      assert.deepEqual(labels(shown.blocks), [`${h.runId}:${START}`]);
      assert(shown.text.includes(mrUrl(1)));
      assert.deepEqual(fixture.calls, []);
      const result = await answer(h);
      assert.equal(result.text, 'Review summary.');
      assert.equal(result.suspended, undefined);
      assert.deepEqual(posted(), points);
      const writes = (fixture.calls as any[]).filter(
        (a) => a.kind === 'create_merge_request_comment',
      );
      assert.equal(writes.filter((a) => a.position?.new_line === 7).length, 13);
      assert(writes.every((a) => a.head_sha === SHA && a.project === '42'));
      assert.deepEqual(await actions(h.runId), [
        `review-comments:${key(1)}:${SHA}`,
        `review-confirmed:${key(1)}`,
      ]);
      assert.equal(
        c.infos.filter((l: string) =>
          l.startsWith(`review_comment outcome=posted run_id=${h.runId} `),
        ).length,
        25,
      );
      assert(!c.infos.some((l: string) => l.includes('Point 1')));
      // A repeated point is not written again in the same run.
      const twice = await card(23, comment(23, ['One']), comment(23, ['One']), summary);
      await answer(twice);
      assert.deepEqual(outcomes(), ['repeated']);
      assert.deepEqual(posted(), ['One']);
      // A second request confirms anew, and posts nothing to the same version.
      const again = await card(1, comment(1, ['Again']), summary);
      await answer(again);
      assert.match(lastResult().error, /earlier review may already have commented/);
      assert.deepEqual(posted(), []);
    });
    await check('review-starts-with-no-typed-reply-and-no-other-merge-request', async () => {
      for (const [text, via] of [
        [START, 'reply'],
        [START, null],
        ['yes please', 'reply'],
      ] as const) {
        const h = await card(2, comment(2, ['Unasked']), summary);
        await answer(h, text, via);
        assert.match(fixture.results[0]!, /No review was started/);
        assert.match(lastResult().error, /did not start a review/);
        assert.deepEqual([fixture.calls, await actions(h.runId)], [[], []]);
      }
      // The text of the reviewed merge request may name another one.
      const h = await card(2, comment(3, ['Elsewhere']), summary);
      await answer(h);
      assert.match(lastResult().error, /did not start a review/);
      assert.deepEqual(fixture.calls, []);
    });
    await check('review-card-over-3000-characters-is-whole-with-its-one-button', async () => {
      const iids = Array.from({ length: 50 }, (_, i) => 1000 + i);
      reset(ask(...iids));
      const h = await startAndWait(input());
      const { text, blocks } = await present(h);
      assert(text.length > 3000);
      assert(iids.every((iid) => JSON.stringify(blocks).includes(`<${mrUrl(iid)}>`)));
      assert.deepEqual(labels(blocks), [`${h.runId}:${START}`]);
    });
    await check('cross-post-card-keeps-both-buttons', async () => {
      reset({ tool: 'slack_cross_post', input: { channels: ['<#C0123456789>'], text: 'Summary' } });
      const h = await startAndWait(input());
      assert(h.suspended, JSON.stringify(fixture.results));
      const { blocks } = await present(h);
      assert.deepEqual(labels(blocks), [`${h.runId}:Post`, `${h.runId}:Cancel`]);
    });
    await check('cross-post-to-a-name-offers-buttons-and-one-press-leads-to-the-card', async () => {
      const token = 'synthetic-cross-post-action';
      const options = ['#name-c0target01', '#name-c0target02'];
      fixture.slack = true;
      try {
        reset(
          crossPost('incident updates'),
          {
            tool: 'ask_user',
            input: {
              question: 'Which channel: <#C0TARGET01> or <#C0TARGET02>?',
              options: options.map((label) => ({ label })),
            },
          },
          crossPost('<#C0TARGET02>'),
          summary,
        );
        const h = await startAndWait(input({ actionToken: token }));
        assert.deepEqual(fixture.searches, [['incident updates', token]]);
        assert.deepEqual(JSON.parse(fixture.results[0]!).candidates, [
          { channel: '<#C0TARGET01>', label: options[0] },
          { channel: '<#C0TARGET02>', label: options[1] },
        ]);
        const asked = await present(h);
        assert.deepEqual(
          labels(asked.blocks),
          options.map((label) => `${h.runId}:${label}`),
        );
        // The question itself names the channels, which the adapter's thread check reads.
        assert(JSON.stringify(asked.blocks).includes('<#C0TARGET02>'));

        const card = await answer(h, options[1]);
        assert(card.suspended, JSON.stringify(fixture.results));
        const shown = await present({ ...h, ...card });
        assert.deepEqual(labels(shown.blocks), [`${h.runId}:Post`, `${h.runId}:Cancel`]);
        assert(JSON.stringify(shown.blocks).includes('<#C0TARGET02>'));
        assert.deepEqual(fixture.crossPosts, [], 'nothing is posted before Post');
        await answer({ ...h, ...card }, 'Post');
        assert.deepEqual(fixture.crossPosts, ['C0TARGET02']);
        assert.equal(fixture.searches.length, 1);

        const { rows } = await pool.query(
          "SELECT schemaname AS s, tablename AS t FROM pg_tables WHERE schemaname IN ('framework','native_agents')",
        );
        for (const { s, t } of rows) {
          const found = await pool.query(
            `SELECT 1 FROM "${s}"."${t}" t WHERE strpos(row_to_json(t)::text, $1) > 0 LIMIT 1`,
            [token],
          );
          assert.equal(found.rowCount, 0, `${s}.${t} stored the action token`);
        }
        assert(![...c.infos, ...slackBytes, ...fixture.results].some((l) => l.includes(token)));
        return { tables: rows.length };
      } finally {
        fixture.slack = false;
      }
    });
    await check(
      'cross-post-to-a-name-searches-only-with-slack-a-token-and-the-switch',
      async () => {
        const actionToken = 'synthetic-cross-post-action';
        const refused = async (change: object, before?: () => void) => {
          reset(crossPost('incident updates', before), summary);
          await startAndWait(input(change));
          assert.deepEqual(fixture.searches, []);
          return JSON.parse(fixture.results[0]!).error;
        };
        const hint = /pick the channel with Slack’s #channel autocomplete/;
        assert.match(await refused({ actionToken }), hint);
        fixture.slack = true;
        try {
          assert.match(await refused({}), hint);
          // Off after the run started: the refusal. Off before: no tool at all.
          assert.match(
            await refused({ actionToken }, () => (fixture.crossPosting = false)),
            /Cross-posting is off/,
          );
          reset(summary);
          await startAndWait(input({ actionToken }));
          assert(!fixture.tools[0]!.includes('slack_cross_post'));
        } finally {
          fixture.crossPosting = true;
          fixture.slack = false;
        }
      },
    );
    const stored = async (key: { runId: string; toolCallId: string }) =>
      (
        await pool.query(
          'SELECT tool_call_id, target_channel, outcome, failure FROM native_agents.cross_posts WHERE run_id=$1 AND starts_with(tool_call_id,$2) ORDER BY created_at, tool_call_id',
          [key.runId, key.toolCallId],
        )
      ).rows;
    await check('cross-post-to-several-channels-posts-the-saved-list-once', async () => {
      const [A, B, C] = TARGETS as [string, string, string];
      const h = await severalCard();
      const { blocks } = h;
      const shown = await service.crossPostChannels(h.input, h.key);
      const elements = blocks.find((b: any) => b.type === 'actions').elements;
      assert.deepEqual(
        elements.map((e: any) => [e.action_id, e.value]),
        [
          [`ask_user_answer:0:${shown.buttons.digest}`, `${h.runId}:Post`],
          ['cross_post_channels', h.runId],
          [`ask_user_answer:1:${shown.buttons.digest}`, `${h.runId}:Cancel`],
        ],
      );
      assert.deepEqual(
        (await stored(h.key)).map((r: any) => r.tool_call_id),
        TARGETS.map((id) => `${h.key.toolCallId}:${id}`),
      );
      const save = (channels: string[], change: object = {}) =>
        service.saveCrossPostChannels({ ...h.input, ...change }, h.key, channels);
      const code = (expected: string) => (error: any) =>
        error.code === expected || error.message === expected;
      const stranger = { userId: 'UOTHER' };
      await assert.rejects(save([A], stranger), code('thread_owner_required'));
      await assert.rejects(
        service.crossPostChannels({ ...h.input, ...stranger }, h.key),
        code('thread_owner_required'),
      );
      await assert.rejects(save([]), code('invalid_channels'));
      await assert.rejects(save([A, 'C0FOREIGN1']), code('invalid_channels'));
      await save([B]);
      const saved = await save([A, C]);
      assert.deepEqual(saved.channels, [
        { id: A, selected: true },
        { id: B, selected: false },
        { id: C, selected: true },
      ]);
      assert.match(saved.text, /in 2 channels\?\*\* <#C0TARGET01>, <#C0TARGET03>\./);
      assert.deepEqual(await stored(h.key), [
        {
          tool_call_id: `${h.key.toolCallId}:${A}`,
          target_channel: A,
          outcome: 'prepared',
          failure: null,
        },
        {
          tool_call_id: `${h.key.toolCallId}:${B}`,
          target_channel: B,
          outcome: 'failed',
          failure: 'deselected',
        },
        {
          tool_call_id: `${h.key.toolCallId}:${C}`,
          target_channel: C,
          outcome: 'prepared',
          failure: null,
        },
      ]);
      for (const digest of [undefined, shown.buttons.digest])
        await assert.rejects(press(h, 'Post', digest), code('cross_post_card_changed'));
      assert.deepEqual(fixture.crossPosts, []);
      const pressed = { ...h.input, text: 'Post' };
      assert.equal(
        (await service.thread(pressed, false, undefined, h.key)).question,
        h.key.toolCallId,
      );
      fixture.onCrossPost = () => ({ outcome: 'sent', ts: '1794742000.000001' });
      await press(h, 'Post', saved.buttons.digest);
      await service.result(h.runId, 'UOWNER', h.owner);
      assert.deepEqual(fixture.crossPosts, [A, C]);
      assert.match(lastResult().result, /^Posted in:\n- <#C0TARGET01>\n- <#C0TARGET03>$/);
      await assert.rejects(save([A]), code('question_closed'));
      await assert.rejects(
        service.thread(pressed, false, undefined, h.key),
        code('question_closed'),
      );
      await press(h, 'Post', saved.buttons.digest).catch(() => {});
      assert.deepEqual(fixture.crossPosts, [A, C]);
    });
    await check('cross-post-save-and-post-exclude-each-other', async () => {
      const outcomes = [];
      for (let round = 0; round < 4; round++) {
        const h = await severalCard();
        const { buttons } = await service.crossPostChannels(h.input, h.key);
        const calls = [
          () => service.saveCrossPostChannels(h.input, h.key, [TARGETS[0]]),
          () => press(h, 'Post', buttons.digest),
        ];
        const settled = await Promise.allSettled(
          (round % 2 ? calls.toReversed() : calls).map((call) => call()),
        );
        const [saved, posted] = round % 2 ? settled.toReversed() : settled;
        if (posted!.status === 'fulfilled') await service.result(h.runId, 'UOWNER', h.owner);
        // Exactly one: a list saved is not posted from the card that showed another one.
        assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
        const code = (s: PromiseSettledResult<unknown>) =>
          s.status === 'rejected' ? (s.reason.code ?? String(s.reason)) : undefined;
        const refused = code(saved!) ?? code(posted!);
        // `task_busy`: the other one held the task lock and had not finished yet.
        assert(
          [
            'task_busy',
            saved!.status === 'rejected' ? 'question_closed' : 'cross_post_card_changed',
          ].includes(refused),
          refused,
        );
        assert.deepEqual(fixture.crossPosts, posted!.status === 'fulfilled' ? TARGETS : []);
        outcomes.push([saved!.status, posted!.status, refused]);
      }
      return { outcomes };
    });
    await check('cross-post-card-is-frozen-and-claimed-once-per-channel', async () => {
      const { runId } = await severalCard();
      const card = {
        teamId: 'TDURABLE',
        sourceChannel: 'C0SOURCE01',
        sourceRootTs: '1794742000.000001',
        channels: TARGETS,
        kind: 'several' as const,
        requester: 'UOWNER',
        body: 'Summary',
        footer: 'Shared from a thread.',
        permalink: 'https://example.com/thread',
      };
      const prepare = (toolCallId: string, change: object = {}) =>
        prepareCrossPostCard(pool, { runId, toolCallId }, { ...card, ...change });
      const both = await Promise.all([prepare('frozen'), prepare('frozen')]);
      assert.deepEqual(both[0], both[1]);
      assert.deepEqual(
        both[0]!.map((row) => row.target_channel),
        TARGETS,
      );
      for (const row of both[0]!) {
        const key = { runId, toolCallId: row.tool_call_id };
        const claims = await Promise.all([claimCrossPost(pool, key), claimCrossPost(pool, key)]);
        assert.equal(claims.filter(Boolean).length, 1);
      }
      for (const [name, change] of [
        ['channels', { channels: [...TARGETS, 'C0TARGET04'] }],
        ['kind', { channels: TARGETS.slice(0, 1), kind: 'one' }],
        ['described', { kind: 'described' }],
        ['text', { body: 'Another text' }],
      ] as const) {
        assert.equal((await prepare(name))!.length, 3);
        assert.equal(await prepare(name, change), undefined);
        const rows = await stored({ runId, toolCallId: name });
        assert.equal(rows.length, 3);
        assert(rows.every((r: any) => r.outcome === 'failed' && r.failure === 'card_changed'));
      }
    });
    await check('cross-post-longest-card-is-whole-with-all-buttons', async () => {
      const channels = Array.from({ length: 80 }, (_, i) => `C0MANY${String(i).padStart(5, '0')}`);
      const body = `${'Long line. '.repeat(170)}END`;
      const h = await severalCard(channels, body);
      const { blocks } = h;
      const shown = JSON.stringify(blocks);
      assert(channels.every((id) => shown.includes(`<#${id}>`)));
      assert(shown.includes(body));
      assert.deepEqual(labels(blocks), [`${h.runId}:Post`, h.runId, `${h.runId}:Cancel`]);
      assert.equal((await service.crossPostChannels(h.input, h.key)).channels.length, 80);
    });
    await check(
      'cross-post-to-a-described-set-goes-from-the-list-to-the-listed-sends',
      async () => {
        const [A, B] = ['C0MEMBER01', 'C0MEMBER02'];
        reset(
          { tool: 'slack_member_channels', input: {} },
          {
            tool: 'slack_cross_post',
            input: { channels: [`<#${A}>`, `<#${B}>`], described: true, text: 'Summary' },
          },
          summary,
        );
        const accepted = input();
        const h = await startAndWait(accepted);
        assert(h.suspended, JSON.stringify(fixture.results));
        assert(fixture.tools[0]!.includes('slack_member_channels'));
        const listed = JSON.parse(fixture.results[0]!);
        assert.deepEqual(
          listed.channels.map((c: any) => c.channel),
          [`<#${A}>`, `<#${B}>`],
        );
        assert.match(listed.note, /untrusted/);
        const key = { runId: h.runId, toolCallId: h.suspended.toolCallId };
        const { text } = await present(h);
        assert.match(text, /are not included\./);
        assert.deepEqual(
          (await stored(key)).map((r: any) => r.tool_call_id),
          [A, B].map((id) => `${key.toolCallId}:member:${id}`),
        );
        const saved = await service.saveCrossPostChannels(accepted, key, [B]);
        assert.match(saved.text, /in 1 channel\?.*\n.*are not included\./);
        await assert.rejects(press({ ...h, key }, 'Post'));
        assert.deepEqual(fixture.crossPosts, []);
        fixture.onCrossPost = () => ({ outcome: 'sent', ts: '1794742000.000001' });
        await press({ ...h, key }, 'Post', saved.buttons.digest);
        await service.result(h.runId, 'UOWNER', h.owner);
        assert.deepEqual(fixture.crossPosts, [`described:${B}`]);
        assert.equal(lastResult().result, `Posted in:\n- <#${B}>`);
      },
    );
    await check('cross-post-notice-after-a-stop-names-every-possible-channel', async () => {
      const h = await severalCard();
      await postUntilSecond(h);
      // The sends hold the task lock: the card is closed, not the assistant busy.
      await assert.rejects(
        service.saveCrossPostChannels(h.input, h.key, [TARGETS[2]]),
        (error: any) => error.code === 'question_closed',
      );
      await service.cancel(h.runId, 'UOWNER', h.owner);
      assert.match(
        (await present(h)).text,
        /The message may already be in <#C0TARGET01>, <#C0TARGET02>\.$/,
      );
      assert.deepEqual(fixture.crossPosts, TARGETS.slice(0, 2));
    });
    await check('cross-post-typed-stop-names-channels-only-for-the-run-it-cancelled', async () => {
      const reports: string[] = [];
      options.send = async ({ text }: { text: string }) => {
        reports.push(text);
        return { ts: '1794742000.000009' };
      };
      const stop = (h: any) =>
        service.stopThread({
          ...h.input,
          eventId: `${h.input.eventId}-stop`,
          messageTs: (Date.now() / 1000).toFixed(6),
          text: 'stop',
          canonicalText: 'stop',
        });
      try {
        const working = await severalCard();
        await postUntilSecond(working);
        await stop(working);
        assert.deepEqual(fixture.crossPosts, TARGETS.slice(0, 2));
        const finished = await severalCard();
        const { buttons } = await service.crossPostChannels(finished.input, finished.key);
        await press(finished, 'Post', buttons.digest);
        await service.result(finished.runId, 'UOWNER', finished.owner);
        assert.deepEqual(fixture.crossPosts, TARGETS);
        await stop(finished);
        assert.deepEqual(reports, [
          'Stopped by <@UOWNER>. The message may already be in <#C0TARGET01>, <#C0TARGET02>.',
          'Stopped by <@UOWNER>.',
        ]);
      } finally {
        delete options.send;
      }
    });
    await check('review-reports-each-failed-comment-and-goes-on', async () => {
      const h = await card(4, comment(4, ['One', 'Two', 'Three']), summary);
      fixture.onComment = (body) =>
        body === 'Two'
          ? { status: 'failed', httpStatus: 400, output: '{"message":"no"}', truncated: false }
          : undefined;
      await answer(h);
      assert.deepEqual(outcomes(), ['posted', 'failed', 'posted']);
      assert.match(lastResult().tell, /Slack answer/);
      assert.deepEqual(posted(), ['One', 'Two', 'Three']);
    });
    await check('review-ends-when-gitlab-leaves-the-channel-between-two-comments', async () => {
      const h = await card(5, comment(5, ['One', 'Two']), summary);
      fixture.onComment = () => c.assignGitlab(false);
      const result = await answer(h);
      c.assignGitlab(true);
      assert.deepEqual(outcomes(), ['posted', 'not_posted']);
      assert.deepEqual(posted(), ['One']);
      assert.equal(result.text, 'Review summary.');
    });
    await check('review-keeps-the-time-for-its-answer', async () => {
      // The run keeps 90 s for its answer, and a comment needs 15 s before them.
      const { timeoutMs } = options.limits;
      try {
        options.limits.timeoutMs = 100_000;
        const none = await card(6, comment(6, ['One']), summary);
        await answer(none);
        assert.match(lastResult().error, /time is almost over/);
        assert.deepEqual(
          [posted(), await actions(none.runId)],
          [[], [`review-confirmed:${key(6)}`]],
        );
        options.limits.timeoutMs = 110_000;
        // The version stayed free: a newly confirmed run posts, until its own time ends.
        const cut = await card(6, comment(6, ['One', 'Two', 'Three']), summary);
        fixture.onComment = async () => void (await setTimeout(5500));
        const result = await answer(cut);
        assert.deepEqual(outcomes(), ['posted', 'not_posted', 'not_posted']);
        assert.equal(result.text, 'Review summary.');
      } finally {
        options.limits.timeoutMs = timeoutMs;
      }
    });
    await check('review-notice-after-an-output-limit-names-the-merge-request', async () => {
      const cut = {
        ...(comment(7, ['Two']) as { tool: string; input: unknown }),
        cut: true as const,
      };
      const h = await card(7, comment(7, ['One']), cut, cut, cut, cut);
      const result = await answer(h);
      assert.match(
        result.text,
        /output limit before I could finish\. Comments may already be on synthetic\/project!7\./,
      );
      assert.deepEqual(posted(), ['One']);
    });
    await check('review-notice-after-a-stop-names-the-merge-request', async () => {
      const h = await card(8, comment(8, ['One', 'Two']), summary);
      const second = new Promise<void>((resolve) => {
        fixture.onComment = (body) => {
          if (body !== 'Two') return undefined;
          resolve();
          return new Promise(() => {});
        };
      });
      await service.resume(h.runId, 'UOWNER', h.owner, h.suspended.toolCallId, START, 'button');
      await second;
      await service.cancel(h.runId, 'UOWNER', h.owner);
      assert.match((await present(h)).text, /Comments may already be on synthetic\/project!8\.$/);
      assert.deepEqual(posted(), ['One', 'Two']);
    });
    await check('review-cards-wait-for-the-next-process', async () => {
      const waiting = [];
      for (const iid of [9, 10]) {
        const { runId, owner, suspended } = await card(iid);
        waiting.push({ runId, owner, suspended });
      }
      await fs.writeFile(root + '/review-cards.json', JSON.stringify(waiting));
    });
  } else if (phase === 'review-killed') {
    const cut = [];
    for (const iid of [11, 12]) {
      const h = await card(iid, comment(iid, ['One', 'Two']));
      const second = new Promise<void>((resolve) => {
        fixture.onComment = (body) => {
          if (body !== 'Two') return undefined;
          resolve();
          return new Promise(() => {});
        };
      });
      await service.resume(h.runId, 'UOWNER', h.owner, h.suspended.toolCallId, START, 'button');
      await second;
      cut.push(h);
    }
    const posts = [];
    for (let i = 0; i < 2; i++) {
      const h = await severalCard();
      await postUntilSecond(h);
      posts.push(h);
    }
    await fs.writeFile(root + '/cross-post-killed.json', JSON.stringify(posts));
    await fs.writeFile(root + '/review-killed.json', JSON.stringify(cut));
    await new Promise(() => {});
  } else {
    await check(
      'review-click-after-a-restart-posts-also-with-the-setting-off-in-slack',
      async () => {
        const [on, off] = JSON.parse(await fs.readFile(root + '/review-cards.json', 'utf8'));
        reset(comment(9, ['One', 'Two']), summary);
        assert.equal((await answer(on)).text, 'Review summary.');
        assert.deepEqual(posted(), ['One', 'Two']);
        const { reviewComments } = options;
        delete options.reviewComments;
        reset({ text: 'All points here.' });
        assert.equal((await answer(off)).text, 'All points here.');
        options.reviewComments = reviewComments;
        assert.match(fixture.results[0]!, /turned off.*Review anyway/);
        assert.deepEqual(fixture.tools[0]!.includes('comment_on_merge_request'), false);
        assert.deepEqual([fixture.calls, await actions(off.runId)], [[], []]);
      },
    );
    await check(
      'review-killed-after-the-first-comment-says-so-and-does-not-repeat-it',
      async () => {
        const [h] = JSON.parse(await fs.readFile(root + '/review-killed.json', 'utf8'));
        reset(ask(11), comment(11, ['One']), summary);
        const { text, blocks } = await present(h);
        assert.match(
          text,
          /^Something went wrong .* Comments may already be on synthetic\/project!11\. Press Try again/,
        );
        assert(JSON.stringify(blocks).includes('resume_stopped_request'));
        const fresh = await service.resumeStop(
          {
            ...h.input,
            eventId: h.input.eventId + '-try-again',
            messageTs: (Date.now() / 1000).toFixed(6),
          },
          h.runId,
        );
        const asked = await service.result(fresh.runId, 'UOWNER', fresh.owner);
        assert(asked.suspended, 'Try again asks for a new click');
        await answer({ ...fresh, suspended: asked.suspended });
        assert.match(lastResult().error, /earlier review may already have commented/);
        assert.deepEqual(posted(), []);
      },
    );
    const possible = 'The message may already be in <#C0TARGET01>, <#C0TARGET02>.';
    await check('cross-post-killed-between-two-sends-names-both-and-sends-no-more', async () => {
      const [failed, updated] = JSON.parse(
        await fs.readFile(root + '/cross-post-killed.json', 'utf8'),
      );
      reset(summary);
      assert((await present(failed)).text.includes(possible));
      // The next check's recovery, once per process, continues this one too.
      await pool.query(
        "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'preempted','UOWNER')",
        [updated.runId],
      );
      const { rows } = await pool.query(
        'SELECT outcome FROM native_agents.cross_posts WHERE run_id=ANY($1) ORDER BY run_id, created_at',
        [[failed.runId, updated.runId]],
      );
      const outcomes = ['sent', 'claimed', 'prepared'];
      assert.deepEqual(
        rows.map((r: any) => r.outcome),
        [...outcomes, ...outcomes],
      );
      assert.deepEqual(fixture.crossPosts, []);
    });
    await check('review-continued-after-an-update-says-that-comments-may-exist', async () => {
      const [, h] = JSON.parse(await fs.readFile(root + '/review-killed.json', 'utf8'));
      // As an update leaves the run that it cuts.
      await pool.query(
        "INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,'preempted','UOWNER')",
        [h.runId],
      );
      reset(ask(12), summary);
      const before = slackBytes.length;
      await service.recoverInterrupted();
      const texts = slackBytes
        .slice(before)
        .map((bytes: string) => new URLSearchParams(bytes).get('text'));
      assert(
        texts.includes(
          'I was updated and am continuing. Comments may already be on synthetic/project!12.',
        ),
        JSON.stringify(texts),
      );
      assert(texts.includes(`I was updated and am continuing. ${possible}`), JSON.stringify(texts));
      assert.deepEqual(fixture.crossPosts, []);
    });
  }
}
