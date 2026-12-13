/**
 * The admission of a Create MR click: who may press the button, and what the
 * thread and channel must still allow at the press. The runs it starts are
 * covered by the T3 `sandbox` suite.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { digest } from '../../src/application/agent-support.js';
import type { CodingBinding } from '../../src/application/bindings/coding.js';
import { buildTaskKey } from '../../src/contracts/protocol.js';
import { CHANGE_OFFER } from '../../src/domain/sandbox/change.js';
import { recordPlanConfirmation } from '../../src/domain/sandbox/plan.js';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';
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
    admitted?: object;
    held?: boolean;
    /** The thread is a fork's new thread, and the answer its first request's. */
    fork?: boolean;
  } = {},
) {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-change-'));
  const reads: unknown[] = [];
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
            : sql.startsWith('SELECT 1 FROM native_agents.actions')
              ? none
              : null,
      clientQuery: (sql, values) =>
        sql.startsWith('SELECT r.* FROM native_agents.tasks t JOIN native_agents.requests r')
          ? { rows: [s.row], rowCount: 1 }
          : sql.startsWith('SELECT 1 FROM native_agents.publications') && state.published
            ? { rows: [{}], rowCount: 1 }
            : sql.includes("a.action IN ('outstanding:length'") && state.stopped
              ? { rows: [{ ...s.row, cause: 'length', open: true }], rowCount: 1 }
              : sql.startsWith('SELECT d.text FROM native_agents.deliveries') &&
                  (state.offered ?? true) &&
                  values[0] === RUN &&
                  values[2] === CHANGE_OFFER
                ? { rows: [{ text: 'In group/app, guard the empty cart.' }], rowCount: 1 }
                : null,
      storage: { getStore: async () => undefined },
      options: {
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
  return { ...s, storageDir, inserted, reads };
}

it('admits one run for the answer at the click, with the verified request as its source', async () => {
  const s = setup();
  await s.service.createChange(CLICK, RUN);
  expect(s.inserted()).toHaveLength(1);
  const values = s.inserted()[0]![1]!;
  expect(values).toContain(`create-change:${RUN}`);
  const accepted = values
    .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
    .find((v) => v !== null && typeof v === 'object' && 'changeOf' in v);
  expect(accepted).toMatchObject({
    changeOf: RUN,
    messageTs: request.messageTs,
    contextThrough: CLICK.messageTs,
    userId: 'U1',
  });
  expect(accepted).not.toHaveProperty('readOnly');
});

it("keeps a fork's first answer on its root and its requester, with the offered change", async () => {
  // The fork's first request has the root as its Slack source, as any
  // top-level request has its own message.
  const s = setup({ fork: true });
  await s.service.createChange(CLICK, RUN);
  const accepted = s
    .inserted()[0]![1]!
    .map((v) => (typeof v === 'string' && v.startsWith('{') ? JSON.parse(v) : v))
    .find((v) => v !== null && typeof v === 'object' && 'changeOf' in v);
  expect(accepted).toMatchObject({
    rootTs: request.rootTs,
    messageTs: request.rootTs,
    userId: 'U1',
  });
  // The change, not the fork's prompt: no `!fork` message is read.
  expect(s.reads).toEqual([]);
  await expect(
    setup({ fork: true }).service.createChange({ ...CLICK, userId: 'U2' }, RUN),
  ).rejects.toMatchObject({ code: 'change_requester_required' });
});

it.each([
  ['another person', { userId: 'U2' }],
  ['a bot', { userId: 'B2', authorBotId: 'B2' }],
])('refuses %s before it takes the thread', async (_who, actor) => {
  const s = setup();
  await expect(s.service.createChange({ ...CLICK, ...actor }, RUN)).rejects.toMatchObject({
    code: 'change_requester_required',
  });
  expect(s.connect).not.toHaveBeenCalled();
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
  });
  expect(s.inserted()).toEqual([]);
});
