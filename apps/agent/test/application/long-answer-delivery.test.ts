import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { workspacePaths } from '../../src/infrastructure/storage/workspace-paths.js';
import { savePublicationItems } from '../../src/domain/publication/requirements.js';
import {
  AnswerNotSent,
  confirmedStopPublications,
  createNativeAgentDelivery,
} from '../../src/application/agent-delivery.js';
import type { NativeAgentOptions, NativeAgentSender } from '../../src/application/agent-options.js';
import { CHANGE_OFFER } from '../../src/domain/sandbox/change.js';
import { STOPPED_NO_ANSWER } from '../../src/domain/delivery/replies.js';
import { SLACK_MARKDOWN_CHARS } from '../../src/domain/delivery/long-answer.js';

const runId = '00000000-0000-4000-8000-000000000201';
const owner = '00000000-0000-4000-8000-000000000202';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const long = Array.from(
  { length: 450 },
  (_, i) => `Line ${String(i + 1).padStart(5, '0')} of the long answer.`,
).join('\n');

/** A retained delivery and the SQL the delivery boundary issues, nothing else. */
function fixture(text: string, markers: string[] = [], changeOfferable?: () => Promise<boolean>) {
  const delivery = {
    run_id: runId,
    operation_id: '00000000-0000-4000-8000-000000000203',
    text,
    sha256: sha(text),
    bytes: Buffer.byteLength(text),
    outcome: 'retained',
  };
  const actions: unknown[][] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("SET outcome='uncertain'")) {
      if (delivery.outcome !== 'retained') return { rows: [], rowCount: 0 };
      delivery.outcome = 'uncertain';
      return { rows: [delivery], rowCount: 1 };
    }
    if (sql.includes("SET outcome='retained' WHERE run_id=$1 AND outcome='uncertain'")) {
      if (delivery.outcome !== 'uncertain') return { rows: [], rowCount: 0 };
      delivery.outcome = 'retained';
      return { rows: [{ run_id: runId }], rowCount: 1 };
    }
    if (sql.includes("SET outcome='delivered'")) {
      delivery.outcome = 'delivered';
      return { rows: [{ run_id: runId }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id,name,sha256,content FROM native_agents.exports'))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith('INSERT INTO native_agents.actions')) {
      actions.push(params);
      return { rows: [], rowCount: 1 };
    }
    // The run's markers; none is a plain answer from the model.
    if (sql.startsWith('SELECT action FROM native_agents.actions WHERE run_id=$1 AND action IN'))
      return { rows: markers.map((action) => ({ action })), rowCount: markers.length };
    throw new Error(`unexpected query: ${sql}`);
  });
  const row = {
    run_id: runId,
    task_key: 'task-201',
    owner,
    accepted: { channelId: 'CCHAN', rootTs: '1794866400.000201', userId: 'UOWNER' },
  };
  const service = createNativeAgentDelivery(
    { pool: { query }, log: { info() {}, warn() {}, error() {} } } as unknown as NativeAgentOptions,
    {
      row: async () => row,
      admit: async () => {},
      runModel: async () => ({ key: 'fixture' }),
    } as never,
    {
      authorize: async () => ({}),
      recipient: async () => ({ modelPolicy: { models: [] } }),
      policyCurrent: async () => true,
    } as never,
    {
      track: (work) => work,
      result: async () => undefined,
      inspect: async () => ({ delivery: null, suspended: undefined, actions: [], active: false }),
      changeOfferable,
    },
  );
  return { service, delivery, actions };
}

it('adds current open items only to their confirmed publication in stop notices', ({
  onTestFinished,
}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-publications-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = workspacePaths(dir, sha('task'));
  const checkout = {
    project: 'group/repo',
    projectId: 7,
    slug: 'chosen-slug',
    host: 'gitlab.example',
    verifications: [],
  };
  fs.mkdirSync(paths.root, { recursive: true });
  const index = path.join(paths.root, 'checkouts.json');
  fs.writeFileSync(index, JSON.stringify({ version: 3, checkouts: [checkout] }));
  const receipt = {
    outcome: 'confirmed',
    project: checkout.project,
    run_id: runId,
    evidence: {
      project: checkout.project,
      branch: 'task',
      commit: 'abc',
      mrUrl: 'https://gitlab.example/group/repo/-/merge_requests/3',
      publicationId: runId,
    },
  };
  const publication = {
    version: 1,
    publicationId: runId,
    projectId: 7,
    mrIid: 3,
    commit: 'abc',
    items: [
      {
        id: 'item-1',
        job: 'lint',
        kind: 'not run',
        reason: 'job skipped',
        state: { kind: 'open' },
      },
    ],
  } as const;
  const [verified] = confirmedStopPublications(undefined, 'task', [receipt]);
  expect(verified).toContain(receipt.evidence.mrUrl);
  savePublicationItems(paths, checkout.slug, { ...publication, items: [...publication.items] });
  const lines = confirmedStopPublications(dir, 'task', [
    receipt,
    { ...receipt, outcome: 'uncertain' },
  ]);
  expect(lines).toEqual([`${verified} Open items: !3 ${runId} item-1 (lint: job skipped).`]);
  expect(
    confirmedStopPublications(dir, 'task', [
      { ...receipt, evidence: { ...receipt.evidence, publicationId: owner } },
    ]),
  ).toEqual([verified]);
  savePublicationItems(paths, checkout.slug, {
    ...publication,
    items: [{ ...publication.items[0], state: { kind: 'pipeline', pipelineId: 2, jobId: 5 } }],
  });
  expect(confirmedStopPublications(dir, 'task', [receipt])).toEqual([verified]);
  fs.writeFileSync(index, 'unreadable');
  expect(confirmedStopPublications(dir, 'task', [receipt])).toEqual([verified]);
});

describe('long answer delivery', () => {
  it('sends an answer within the limit whole, without a file or export authority', async () => {
    const f = fixture('Short answer.');
    const send = vi.fn<NativeAgentSender>(async () => ({ ts: '1794866400.000300' }));
    const result = await f.service.deliver(runId, 'UOWNER', owner, send);
    expect(result.outcome).toBe('delivered');
    expect(send).toHaveBeenCalledOnce();
    const value = send.mock.calls[0]![0];
    expect(value.text).toBe('Short answer.');
    expect(value).not.toHaveProperty('answerFile');
    expect(value).not.toHaveProperty('authority');
    expect(f.actions).toEqual([]);
  });

  it('sends a preview and the full answer file in one delivery and records the file', async () => {
    const f = fixture(long);
    expect(long.length).toBeGreaterThan(SLACK_MARKDOWN_CHARS);
    const send = vi.fn<NativeAgentSender>(async (value) => ({
      ts: '1794866400.000300',
      answerFile: {
        attached: true,
        fileId: 'F0ANSWER',
        permalink: 'https://slack.com/files/F0ANSWER',
        sha256: value.answerFile!.sha256,
        bytes: value.answerFile!.bytes,
      },
    }));
    const result = await f.service.deliver(runId, 'UOWNER', owner, send);
    expect(result.outcome).toBe('delivered');
    const value = send.mock.calls[0]![0];
    expect(long.startsWith(value.text)).toBe(true);
    expect(value.text.length).toBeLessThanOrEqual(3_000);
    expect(value.answerFile).toMatchObject({ name: 'answer.md', sha256: f.delivery.sha256 });
    expect(Buffer.from(value.answerFile!.data, 'base64').toString('utf8')).toBe(long);
    expect(value.authority).toEqual({ runId, actor: 'UOWNER', owner });
    expect(f.actions).toEqual([[runId, 'answer-file:F0ANSWER', 'UOWNER', f.delivery.sha256]]);
  });

  it('still confirms the preview when the file was not attached and records that', async () => {
    const f = fixture(long);
    const send = vi.fn<NativeAgentSender>(async () => ({
      ts: '1794866400.000300',
      answerFile: { attached: false },
    }));
    expect((await f.service.deliver(runId, 'UOWNER', owner, send)).outcome).toBe('delivered');
    expect(f.actions).toEqual([[runId, 'answer-file:unattached', 'UOWNER', f.delivery.sha256]]);
    // A mismatched file receipt counts as not attached.
    const g = fixture(long);
    const wrong = vi.fn<NativeAgentSender>(async () => ({
      ts: '1794866400.000300',
      answerFile: {
        attached: true,
        fileId: 'F0ANSWER',
        permalink: 'https://slack.com/files/F0ANSWER',
        sha256: '0'.repeat(64),
        bytes: 1,
      },
    }));
    await g.service.deliver(runId, 'UOWNER', owner, wrong);
    expect(g.actions).toEqual([[runId, 'answer-file:unattached', 'UOWNER', g.delivery.sha256]]);
  });

  it('keeps an unknown transport outcome uncertain and never sends again', async () => {
    const f = fixture(long);
    const send = vi.fn<NativeAgentSender>(async () => {
      throw new Error('adapter outcome unknown');
    });
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'uncertain',
    });
    expect(f.delivery.outcome).toBe('uncertain');
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      duplicate: true,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(f.actions).toEqual([]);
  });

  it('retains an answer the sender definitely did not send, for a later guarded send', async () => {
    const f = fixture('A short answer.');
    let refusals = 1;
    const send = vi.fn<NativeAgentSender>(async () => {
      if (refusals-- > 0) throw new AnswerNotSent('merge request reply not sent', false);
      return { ts: 'gitlab-note:1234' };
    });
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'unsent',
      final: false,
    });
    expect(f.delivery.outcome).toBe('retained');
    expect(await f.service.deliver(runId, 'UOWNER', owner, send)).toMatchObject({
      outcome: 'delivered',
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('the Create MR button of a delivered answer', () => {
  const sent = async (f: ReturnType<typeof fixture>) => {
    const send = vi.fn<NativeAgentSender>(async (value) => ({
      ts: '1794866400.000300',
      ...(value.answerFile ? { answerFile: { attached: false as const } } : {}),
    }));
    expect((await f.service.deliver(runId, 'UOWNER', owner, send)).outcome).toBe('delivered');
    return send.mock.calls[0]![0];
  };

  it('goes with an answer that offered a change, also when Slack gets only its preview', async () => {
    for (const text of ['In group/app, guard the empty cart.', long]) {
      const value = await sent(fixture(text, [CHANGE_OFFER], async () => true));
      expect(value).toMatchObject({ createChangeRunId: runId, feedbackRunId: runId, runId });
      expect(!!value.answerFile).toBe(text === long);
    }
  });

  it.each([
    ['without an offer', [], async () => true],
    ['for a stopped run', [CHANGE_OFFER, STOPPED_NO_ANSWER], async () => true],
    ['for a routed run', [CHANGE_OFFER, 'coding-route'], async () => true],
    ['when the thread can no longer start one', [CHANGE_OFFER], async () => false],
    [
      'when that check fails',
      [CHANGE_OFFER],
      async () => {
        throw new Error('database unavailable');
      },
    ],
  ])('is left out %s, and the answer is still delivered', async (_case, markers, offerable) => {
    const value = await sent(fixture('The answer.', markers as string[], offerable));
    expect(value.text).toContain('The answer.');
    expect(value).not.toHaveProperty('createChangeRunId');
  });
});
