/**
 * `native_agents.cross_posts` (`slack_cross_post`): one row per card, keyed
 * by its run and tool call. The row freezes the outgoing text the requester
 * approves; the send uses only the row, never the resumed tool arguments.
 * `prepared` becomes `claimed` atomically before Slack is called, so a
 * duplicate click or a replay finds the claim and never posts again. After
 * the claim, a timeout, a 5xx or a crash leaves `claimed` or `uncertain`,
 * never retried. The runtime never deletes a row.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export type CrossPostOutcome = 'prepared' | 'claimed' | 'sent' | 'failed' | 'uncertain';

export interface CrossPostRow {
  run_id: string;
  tool_call_id: string;
  operation_id: string;
  team_id: string;
  source_channel: string;
  source_root_ts: string;
  target_channel: string;
  requester: string;
  body: string;
  footer: string;
  payload_sha256: string;
  permalink: string;
  outcome: CrossPostOutcome;
  failure: string | null;
  slack_ts: string | null;
}

export interface CrossPostKey {
  runId: string;
  toolCallId: string;
}

type Db = Pick<Pool, 'query'>;

export const payloadDigest = (body: string, footer: string) =>
  createHash('sha256')
    .update(JSON.stringify([body, footer]))
    .digest('hex');

/**
 * Freezes a card's payload. The same tool call prepared again (its first
 * execution repeated) keeps the first payload: nothing is returned, and the
 * caller reads the stored row.
 */
export async function prepareCrossPostRecord(
  db: Db,
  key: CrossPostKey,
  value: {
    teamId: string;
    sourceChannel: string;
    sourceRootTs: string;
    targetChannel: string;
    requester: string;
    body: string;
    footer: string;
    permalink: string;
  },
): Promise<CrossPostRow | undefined> {
  return (
    await db.query<CrossPostRow>(
      `INSERT INTO native_agents.cross_posts (run_id, tool_call_id, operation_id, team_id,
         source_channel, source_root_ts, target_channel, requester, body, footer, payload_sha256, permalink)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (run_id, tool_call_id) DO NOTHING
       RETURNING *`,
      [
        key.runId,
        key.toolCallId,
        randomUUID(),
        value.teamId,
        value.sourceChannel,
        value.sourceRootTs,
        value.targetChannel,
        value.requester,
        value.body,
        value.footer,
        payloadDigest(value.body, value.footer),
        value.permalink,
      ],
    )
  ).rows[0];
}

export async function readCrossPost(db: Db, key: CrossPostKey) {
  return (
    await db.query<CrossPostRow>(
      'SELECT * FROM native_agents.cross_posts WHERE run_id=$1 AND tool_call_id=$2',
      [key.runId, key.toolCallId],
    )
  ).rows[0];
}

/** The one claim before Slack is called: only a `prepared` row with an intact payload. */
export async function claimCrossPost(db: Db, key: CrossPostKey) {
  const claimed = (
    await db.query<CrossPostRow>(
      `UPDATE native_agents.cross_posts SET outcome='claimed', updated_at=now()
       WHERE run_id=$1 AND tool_call_id=$2 AND outcome='prepared'
       RETURNING *`,
      [key.runId, key.toolCallId],
    )
  ).rows[0];
  if (claimed && claimed.payload_sha256 !== payloadDigest(claimed.body, claimed.footer))
    throw new Error('cross-post payload digest mismatch');
  return claimed;
}

/**
 * Settles a card: `failed` (nothing was posted: declined before the claim,
 * or a definite refusal after it), `sent` or `uncertain` (only after the claim).
 */
export async function settleCrossPost(
  db: Db,
  key: CrossPostKey,
  from: 'prepared' | 'claimed',
  outcome:
    | { outcome: 'failed'; failure: string }
    | { outcome: 'sent'; ts: string }
    | { outcome: 'uncertain' },
): Promise<boolean> {
  return (
    ((
      await db.query(
        `UPDATE native_agents.cross_posts SET outcome=$4, failure=$5, slack_ts=$6, updated_at=now()
         WHERE run_id=$1 AND tool_call_id=$2 AND outcome=$3`,
        [
          key.runId,
          key.toolCallId,
          from,
          outcome.outcome,
          outcome.outcome === 'failed' ? outcome.failure : null,
          outcome.outcome === 'sent' ? outcome.ts : null,
        ],
      )
    ).rowCount ?? 0) > 0
  );
}
