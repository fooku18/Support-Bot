/**
 * The admission of a Create MR click: who may press the button, and what the
 * thread and channel must still allow at the press. The runs it starts are
 * covered by the T3 `sandbox` suite.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { digest } from '../../src/application/agent-support.js';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import { CHANGE_OFFER } from '../../src/domain/sandbox/change.js';
import { recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import { workspacePaths } from '../../src/domain/sandbox/workspace-paths.js';
import type { NativeAgentInput } from '../../src/application/agent-options.js';
import { testConfig } from '../config-fixture.js';
import { request, RUN, setupSandboxService } from './sandbox-service-fixture.js';

const none = { rows: [], rowCount: 0 };
const CLICK = { ...request, messageTs: '1794740099.000001', eventId: 'ignored', text: 'Create MR' };

function setup(
  state: {
    coding?: Partial<CodingBinding>;
    gitlab?: boolean;
    offered?: boolean;
    published?: boolean;
    stopped?: boolean;
    admitted?: { run_id: string; owner: string; accepted: NativeAgentInput };
    held?: boolean;
    /** The thread is a fork's new thread, and the answer its first request's. */
    fork?: boolean;
    /** The answered or stopped request, when not U1's own. */
    source?: Partial<NativeAgentInput>;
    /** The configuration that revoked the channel. */
    configuration?: Parameters<typeof testConfig>[0];
  } = {},
) {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-change-'));
  const reads: unknown[] = [];
  const source = () => ({ ...s.row, accepted: { ...request, ...state.source } });
  const latestStop = () =>
    state.stopped
      ? {
          rows: [{ ...source(), cause: 'length', open: true, stopped_ts: request.messageTs }],
          rowCount: 1,
        }
      : none;
  const s = setupSandboxService(
    { publish: true, storageDir, ...state.coding },
    {
      gitlab: () => state.gitlab ?? true,
      held: state.held,
      query: (sql) =>
        state.fork && sql.startsWith('SELECT * FROM native_agents.forks WHERE task_key=$1')
          ? {
              rows: [
                {
                  prompt: 'FORK_PROMPT',
                  root_ts: request.rootTs,
                  source_root_ts: '1794740000.000001',
                  source_message_ts: '1794740000.000009',
                  requester: 'U1',
                  author_bot_id: null,
                  failed: null,
                },
              ],
              rowCount: 1,
            }
          : sql.startsWith('SELECT * FROM native_agents.requests WHERE task_key=$1 AND event_id=$2')
            ? state.admitted
              ? { rows: [state.admitted], rowCount: 1 }
              : none
            : sql.startsWith('SELECT * FROM native_agents.requests WHERE run_id=$1')
              ? { rows: [source()], rowCount: 1 }
              : sql.startsWith("SELECT accepted->>'userId' AS actor")
                ? {
                    rows: [{ actor: (state.admitted?.accepted ?? accepted()).userId }],
                    rowCount: 1,
                  }
                : sql.startsWith('SELECT 1 FROM native_agents.actions')
                  ? none
                  : sql.includes("a.action IN ('outstanding:length'")
                    ? latestStop()
                    : null,
      clientQuery: (sql, values) =>
        sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
          ? { rows: [s.row], rowCount: 1 }
          : sql.startsWith('SELECT 1 FROM native_agents.publications') && state.published
            ? { rows: [{}], rowCount: 1 }
            : sql.includes("a.action IN ('outstanding:length'") && state.stopped
              ? latestStop()
              : sql.startsWith('SELECT d.text FROM native_agents.deliveries') &&
                  (state.offered ?? true) &&
                  values[0] === RUN &&
                  values[2] === CHANGE_OFFER
                ? { rows: [{ text: 'In group/app, guard the empty cart.' }], rowCount: 1 }
                : null,
      storage: { getStore: async () => undefined },
      options: {
        ...(state.configuration
          ? { configuration: async () => testConfig(state.configuration) }
          : {}),
        requestText: async (identity) => {
          reads.push(identity);
          return 'stands';
        },
      },
    },
  );
  onTestFinished(async () => {
    await s.service.close();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });
  const inserted = () =>
    (s.client.query.mock.calls as unknown as [string, unknown[]?][]).filter(([sql]) =>
      sql.includes('INSERT INTO native_agents.requests'),
    );
  /** The admitted run's stored request. */
  function accepted() {
    // As JSON keeps it: a key without a value is absent.
    return JSON.parse(
      JSON.stringify(
        inserted()[0]![1]!.find((v) => v !== null && typeof v === 'object' && 'userId' in v),
      ),
    ) as NativeAgentInput;
  }
  return { ...s, storageDir, inserted, accepted, reads };
}

it('admits one run for the answer at the click, with the verified request as its source', async () => {
  const s = setup();
  await s.service.createChange(CLICK, RUN);
  expect(s.inserted()).toHaveLength(1);
  expect(s.inserted()[0]![1]!).toContain(`create-change:${RUN}`);
  const accepted = s.accepted();
  expect(accepted).toMatchObject({
    changeOf: RUN,
    messageTs: request.messageTs,
    contextThrough: CLICK.messageTs,
    userId: 'U1',
  });
  expect(accepted).not.toHaveProperty('readOnly');
  expect(accepted).not.toHaveProperty('messageAuthor');
});

it("keeps a fork's first answer on its root and its requester, with the offered change", async () => {
  // The fork's first request has the root as its Slack source, as any
  // top-level request has its own message.
  const s = setup({ fork: true });
  await s.service.createChange(CLICK, RUN);
  expect(s.accepted()).toMatchObject({
    rootTs: request.rootTs,
    messageTs: request.rootTs,
    userId: 'U1',
  });
  // The change, not the fork's prompt: no `!fork` message is read.
  expect(s.reads).toEqual([]);
  const teammate = setup({ fork: true });
  await teammate.service.createChange({ ...CLICK, userId: 'U2' }, RUN);
  expect(teammate.accepted()).toMatchObject({
    messageTs: request.rootTs,
    userId: 'U2',
    messageAuthor: { messageTs: request.rootTs, userId: 'U1', pressedBy: 'U2' },
  });
});

/** U2's press on the answer to U1's message, as every later run keeps it. */
const pressed = { messageTs: request.messageTs, userId: 'U1', pressedBy: 'U2' };

it('makes a teammate who presses the requester, and keeps who wrote the message', async () => {
  const s = setup();
  const handle = await s.service.createChange({ ...CLICK, userId: 'U2' }, RUN);
  expect(handle).toMatchObject({ actor: 'U2' });
  expect(handle).not.toHaveProperty('duplicate');
  expect(s.accepted()).toMatchObject({
    changeOf: RUN,
    messageTs: request.messageTs,
    contextThrough: CLICK.messageTs,
    userId: 'U2',
    messageAuthor: pressed,
  });
  expect(s.accepted()).not.toHaveProperty('readOnly');
  // The Slack check at admission has the field already.
  expect(s.authority.mock.calls[0]![0]).toMatchObject({ userId: 'U2', messageAuthor: pressed });
});

it("names the author of a retried request's original message", async () => {
  // A typed `retry` answered: the run's source is the message it retried.
  const s = setup({
    source: { messageTs: '1794740050.000001', retryMessageTs: request.messageTs },
  });
  await s.service.createChange({ ...CLICK, userId: 'U2' }, RUN);
  expect(s.accepted()).toMatchObject({ messageTs: request.messageTs, messageAuthor: pressed });
});

it('never takes the author of a message from the caller', async () => {
  const forged = { messageTs: CLICK.messageTs, userId: 'U1', pressedBy: 'U2' };
  const s = setup();
  await s.service.start({ ...CLICK, userId: 'U2', messageAuthor: forged });
  expect(s.accepted()).not.toHaveProperty('messageAuthor');
  for (const [identity] of s.authority.mock.calls)
    expect(identity).not.toHaveProperty('messageAuthor');
  const own = setup();
  await own.service.createChange({ ...CLICK, messageAuthor: forged }, RUN);
  expect(own.accepted()).not.toHaveProperty('messageAuthor');
});

it.each([
  ['from a bot', { userId: 'B2', authorBotId: 'B2' }, {}],
  ["on an answer to a bot's message", {}, { userId: 'B2', authorBotId: 'B2' }],
])('refuses a press %s before it takes the thread', async (_who, actor, source) => {
  const s = setup({ source });
  await expect(s.service.createChange({ ...CLICK, ...actor }, RUN)).rejects.toMatchObject({
    code: 'change_offer_unavailable',
  });
  expect(s.connect).not.toHaveBeenCalled();
});

it.each([
  ['authorization_revoked', { teamId: 'T1', channelId: 'C1', enabled: false }],
  ['origin_revoked', { teamId: 'T2', channelId: 'C1' }],
])('starts nothing for a teammate when the channel is off: %s', async (code, configuration) => {
  const s = setup({ configuration });
  await expect(s.service.createChange({ ...CLICK, userId: 'U2' }, RUN)).rejects.toMatchObject({
    code,
  });
  expect(s.connect).not.toHaveBeenCalled();
});

it('starts nothing when Slack refuses the presser', async () => {
  // The original message was deleted, or the presser left the channel.
  const s = setup();
  s.authority.mockRejectedValue(new Error('native adapter authority unavailable'));
  await expect(s.service.createChange({ ...CLICK, userId: 'U2' }, RUN)).rejects.toThrow(
    'native adapter authority unavailable',
  );
  expect(s.connect).not.toHaveBeenCalled();
});

describe("a teammate's stopped change", () => {
  const source = {
    userId: 'U2',
    changeOf: RUN,
    contextThrough: '1794740060.000001',
    messageAuthor: pressed,
  };
  const again = { ...CLICK, userId: 'U2', eventId: 'EvAgain' };

  it('keeps its source and author on Try again', async () => {
    const s = setup({ stopped: true, source });
    await s.service.resumeStop(again, RUN);
    expect(s.accepted()).toMatchObject({
      userId: 'U2',
      messageTs: request.messageTs,
      changeOf: RUN,
      contextThrough: CLICK.messageTs,
      messageAuthor: pressed,
    });
    expect(s.accepted()).not.toHaveProperty('retryMessageTs');
    // The change is read, not the message it settled.
    expect(s.reads).toEqual([]);
  });

  it('runs a typed retry or continue on its own message, also after Try again', async () => {
    for (const typed of ['retry', 'continue']) {
      const s = setup({ stopped: true, source });
      const text = `<@UBOT> ${typed}`;
      const message = { ...again, text, canonicalText: text };
      await (typed === 'retry' ? s.service.start(message) : s.service.resumeStop(message));
      expect(s.accepted()).toMatchObject({
        userId: 'U2',
        messageTs: CLICK.messageTs,
        changeOf: RUN,
      });
      for (const key of ['messageAuthor', 'retryMessageTs', 'readOnly'])
        expect(s.accepted()).not.toHaveProperty(key);
      // Try again on that run: its source is the presser's own message.
      const next = setup({ stopped: true, source: s.accepted() });
      await next.service.resumeStop({ ...again, messageTs: '1794740199.000001' }, RUN);
      expect(next.accepted()).toMatchObject({ messageTs: CLICK.messageTs, changeOf: RUN });
      expect(next.accepted()).not.toHaveProperty('messageAuthor');
    }
  });

  it('is not tried again by the person who asked', async () => {
    const s = setup({ stopped: true, source });
    await expect(s.service.resumeStop({ ...again, userId: 'U1' }, RUN)).rejects.toMatchObject({
      code: 'stop_requester_required',
    });
    expect(s.inserted()).toEqual([]);
  });
});

describe("a bot's stopped request", () => {
  const source = { userId: 'UALERTS', authorBotId: 'BALERTS' };
  const configuration = {
    teamId: 'T1',
    channelId: 'C1',
    installation: { trustedBotSenders: [{ botId: 'BALERTS', channelIds: ['C1'] }] },
  };
  const reply = { ...CLICK, userId: 'U2', text: 'continue', canonicalText: 'continue' };

  it('runs again as the bot when a person replies continue, after Slack confirms that person', async () => {
    const s = setup({ stopped: true, source, configuration });
    await s.service.resumeStop(reply);
    expect(s.accepted()).toMatchObject({
      ...source,
      reanswerBy: 'U2',
      messageTs: request.messageTs,
      contextThrough: CLICK.messageTs,
    });
    expect(s.authority.mock.calls[0]![0]).toMatchObject({
      userId: 'U2',
      authorBotId: null,
      messageTs: CLICK.messageTs,
    });
  });

  it('starts nothing for a sender Slack refuses', async () => {
    const s = setup({ stopped: true, source, configuration });
    s.authority.mockImplementation(async (identity: { userId: string }) => {
      if (identity.userId === 'U2') throw new Error('requester membership revoked');
    });
    await expect(s.service.resumeStop(reply)).rejects.toThrow('requester membership revoked');
    expect(s.connect).not.toHaveBeenCalled();
  });
});

it.each([
  ['the channel lost its GitLab assignment', { gitlab: false }, 'change_unavailable'],
  ['publication is off', { coding: { publish: false } }, 'change_unavailable'],
  ['the thread already published', { published: true }, 'change_already_started'],
  ['a stopped request is open', { stopped: true }, 'change_stop_outstanding'],
  ['the answer offered nothing', { offered: false }, 'change_offer_unavailable'],
  ['a run is active in the thread', { held: false }, 'task_busy'],
])('refuses when %s', async (_why, state, code) => {
  const s = setup(state);
  await expect(s.service.createChange(CLICK, RUN)).rejects.toMatchObject({ code });
  expect(s.inserted()).toEqual([]);
});

it('refuses once the thread has a confirmed plan', async () => {
  const s = setup();
  recordPlanConfirmation(workspacePaths(s.storageDir, digest(buildTaskKey(request))), {
    confirmedBy: 'U1',
    confirmedAtMs: 1,
    runId: RUN,
    planSha256: '0'.repeat(64),
    via: 'button',
  });
  await expect(s.service.createChange(CLICK, RUN)).rejects.toMatchObject({
    code: 'change_already_started',
  });
  expect(s.inserted()).toEqual([]);
});

it('answers a repeated click with the run the first one started', async () => {
  const admitted = { run_id: 'first-run', owner: 'first-owner', accepted: request };
  const s = setup({ admitted });
  expect(await s.service.createChange(CLICK, RUN)).toEqual({
    runId: 'first-run',
    owner: 'first-owner',
    duplicate: true,
    actor: 'U1',
  });
  expect(s.inserted()).toEqual([]);
});

it("gives a second person the first one's run, or `task_busy` while it is admitted", async () => {
  const admitted = { run_id: 'first-run', owner: 'first-owner', accepted: request };
  const s = setup({ admitted });
  expect(await s.service.createChange({ ...CLICK, userId: 'U2' }, RUN)).toEqual({
    runId: 'first-run',
    owner: 'first-owner',
    duplicate: true,
    actor: 'U1',
  });
  expect(s.inserted()).toEqual([]);
  const busy = setup({ held: false });
  await expect(busy.service.createChange({ ...CLICK, userId: 'U2' }, RUN)).rejects.toMatchObject({
    code: 'task_busy',
  });
  expect(busy.inserted()).toEqual([]);
  // Any other repeated event stays its sender's.
  const other = setup({ admitted });
  await expect(
    other.service.start({ ...CLICK, userId: 'U2', eventId: 'EvRequest' }),
  ).rejects.toMatchObject({ code: 'wrong_actor' });
});
