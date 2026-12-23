/**
 * `native_agents.cross_posts` (`slack_cross_post`): one row per destination of
 * a card. The key of a card for one named channel is its tool call, that of a
 * card for several `<tool call>:<channel>` and that of a card for a described
 * set `<tool call>:member:<channel>`, also for one channel. The rows freeze the outgoing text
 * the requester approves and are the card's channel list: a `prepared` row is
 * on the card, a `failed` one with `deselected` was removed by the requester
 * and only such a row can become `prepared` again. The send uses only the
 * rows, never the resumed tool arguments. `prepared` becomes `claimed`
 * atomically before Slack is called, so a duplicate click or a replay finds
 * the claim and never posts again. After the claim, a timeout, a 5xx or a
 * crash leaves `claimed` or `uncertain`, never retried. The runtime never
 * deletes a row.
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

/** The failure of a row whose channel the requester removed from the card. */
export const DESELECTED = 'deselected';
/** The longest key the table takes. */
const KEY_CHARS = 255;

/**
 * What a card is for: `one` named channel, `several` named ones, or a
 * `described` set of the bot's own channels. The row keys carry it, so the
 * send knows which checks the rows need.
 */
export type CrossPostKind = 'one' | 'several' | 'described';

/** The row key of one destination: the bare tool call only for a card of one named channel. */
export function crossPostKey(toolCallId: string, channel: string, kind: CrossPostKind): string {
  if (kind === 'one') return toolCallId;
  return kind === 'several' ? `${toolCallId}:${channel}` : `${toolCallId}:member:${channel}`;
}

export const crossPostKeyFits = (key: string) => key.length <= KEY_CHARS;

/**
 * Which card the rows of one call are, or `unknown` when a key has any other
 * form or two forms are mixed. Nothing of an unknown card is ever
 * posted: a newer version may mean something else by it.
 */
export function crossPostKind(
  toolCallId: string,
  rows: readonly Pick<CrossPostRow, 'tool_call_id' | 'target_channel'>[],
): CrossPostKind | 'unknown' {
  if (rows.length === 1 && rows[0]!.tool_call_id === toolCallId) return 'one';
  const all = (kind: CrossPostKind) =>
    rows.length > 0 &&
    rows.every((row) => row.tool_call_id === crossPostKey(toolCallId, row.target_channel, kind));
  return all('several') ? 'several' : all('described') ? 'described' : 'unknown';
}

/** Whether the requester can change a card's channels in its window. */
export const selectableKind = (kind: CrossPostKind | 'unknown') =>
  kind === 'several' || kind === 'described';

/** The channels on the card: those of its `prepared` rows, in card order. */
export const cardChannels = (rows: readonly CrossPostRow[]) =>
  rows.filter((row) => row.outcome === 'prepared').map((row) => row.target_channel);

/** A short digest of the channels a card shows, whatever their order. */
export const channelsDigest = (channels: readonly string[]) =>
  createHash('sha256')
    .update(JSON.stringify([...channels].sort()))
    .digest('hex')
    .slice(0, 16);

/** Every row of one tool call, also one whose key has an unknown form, in card order. */
export async function readCrossPosts(db: Db, key: CrossPostKey): Promise<CrossPostRow[]> {
  return (
    await db.query<CrossPostRow>(
      `SELECT * FROM native_agents.cross_posts
        WHERE run_id=$1 AND (tool_call_id=$2 OR starts_with(tool_call_id, $2 || ':'))
        ORDER BY created_at, tool_call_id`,
      [key.runId, key.toolCallId],
    )
  ).rows;
}

/** Runs `work` in one transaction that holds the lock of the run's tool call. */
async function cardTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  key: CrossPostKey,
  work: (tx: Db) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1154))', [
      JSON.stringify([key.runId, key.toolCallId]),
    ]);
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    tx.release();
  }
}

export interface CrossPostCard {
  teamId: string;
  sourceChannel: string;
  sourceRootTs: string;
  /** The destinations in card order. */
  channels: string[];
  /** By what was requested: `several` also when only one of them is allowed. */
  kind: CrossPostKind;
  requester: string;
  body: string;
  footer: string;
  permalink: string;
}

/**
 * Freezes a card: all its rows at once, and only while the call has none. The
 * same tool call prepared again (its first execution repeated) gets the stored
 * rows when its channels, kind and text equal them. Otherwise undefined: no
 * row was added, and those still waiting are settled, so nothing of the card
 * is posted any more.
 */
export async function prepareCrossPostCard(
  pool: Pick<Pool, 'connect'>,
  key: CrossPostKey,
  card: CrossPostCard,
): Promise<CrossPostRow[] | undefined> {
  return cardTransaction(pool, key, async (tx) => {
    const stored = await readCrossPosts(tx, key);
    if (stored.length) {
      const same =
        crossPostKind(key.toolCallId, stored) === card.kind &&
        channelsDigest(stored.map((row) => row.target_channel)) === channelsDigest(card.channels) &&
        stored.every(
          (row) =>
            row.body === card.body &&
            row.footer === card.footer &&
            row.permalink === card.permalink,
        );
      if (same) return stored;
      for (const row of stored)
        await settleCrossPost(tx, rowKey(row), 'prepared', {
          outcome: 'failed',
          failure: 'card_changed',
        });
      return undefined;
    }
    for (const [index, channel] of card.channels.entries())
      await tx.query(
        `INSERT INTO native_agents.cross_posts (run_id, tool_call_id, operation_id, team_id,
           source_channel, source_root_ts, target_channel, requester, body, footer, payload_sha256,
           permalink, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now() + $13 * interval '1 microsecond')`,
        [
          key.runId,
          crossPostKey(key.toolCallId, channel, card.kind),
          randomUUID(),
          card.teamId,
          card.sourceChannel,
          card.sourceRootTs,
          channel,
          card.requester,
          card.body,
          card.footer,
          payloadDigest(card.body, card.footer),
          card.permalink,
          // The rows of one transaction share now(): the offset keeps the card's order.
          index,
        ],
      );
    return readCrossPosts(tx, key);
  });
}

export const rowKey = (row: Pick<CrossPostRow, 'run_id' | 'tool_call_id'>): CrossPostKey => ({
  runId: row.run_id,
  toolCallId: row.tool_call_id,
});

/**
 * Saves the channels the requester left ticked. All rows change in one
 * transaction or none does: `closed` when a row is past the card (claimed or
 * settled), `invalid` for an empty list or a channel the card does not have.
 */
export async function selectCrossPostChannels(
  pool: Pick<Pool, 'connect'>,
  key: CrossPostKey,
  ticked: readonly string[],
): Promise<{ outcome: 'saved'; rows: CrossPostRow[] } | { outcome: 'closed' | 'invalid' }> {
  return cardTransaction(pool, key, async (tx) => {
    const rows = await readCrossPosts(tx, key);
    if (
      !selectableKind(crossPostKind(key.toolCallId, rows)) ||
      !rows.every(
        (row) =>
          row.outcome === 'prepared' || (row.outcome === 'failed' && row.failure === DESELECTED),
      )
    )
      return { outcome: 'closed' as const };
    const selected = new Set(ticked);
    const known = new Set(rows.map((row) => row.target_channel));
    if (!selected.size || [...selected].some((channel) => !known.has(channel)))
      return { outcome: 'invalid' as const };
    for (const row of rows) {
      const on = selected.has(row.target_channel);
      if (on === (row.outcome === 'prepared')) continue;
      const changed = await tx.query(
        `UPDATE native_agents.cross_posts SET outcome=$3, failure=$4, updated_at=now()
          WHERE run_id=$1 AND tool_call_id=$2
            AND (outcome='prepared' OR (outcome='failed' AND failure='${DESELECTED}'))`,
        [row.run_id, row.tool_call_id, on ? 'prepared' : 'failed', on ? null : DESELECTED],
      );
      if (!changed.rowCount) throw new Error('cross-post card changed while it was saved');
    }
    return { outcome: 'saved' as const, rows: await readCrossPosts(tx, key) };
  });
}

/**
 * Whether a press of **Post** may go on: the card it was pressed on shows the
 * channels that are stored now. Only the card of one named channel, whose key
 * is the bare tool call, needs no digest; so does a call without rows, which
 * is no cross-post.
 */
export async function crossPostPressCurrent(
  db: Db,
  key: CrossPostKey,
  digest: string | undefined,
): Promise<boolean> {
  const rows = await readCrossPosts(db, key);
  if (!rows.length || crossPostKind(key.toolCallId, rows) === 'one') return true;
  return digest === channelsDigest(cardChannels(rows));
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
