/**
 * `native_agents.forks` (`!fork <prompt>`): one row per `!fork` message,
 * keyed by its workspace and its source event ID (`msg:<channel>:<ts>`,
 * derived by the agent, never the adapter's envelope ID). The row keeps the
 * fork's full prompt for Retry, Resume and re-answer, the new thread's root
 * (frozen once), the run admitted there, the link-back in the source thread
 * and the outcome of a failed fork. The runtime never deletes a row.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

export interface ForkRow {
  team_id: string;
  source_event_id: string;
  fork_id: string;
  source_task_key: string;
  requester: string;
  author_bot_id: string | null;
  source_root_ts: string;
  source_message_ts: string;
  prompt: string;
  root_ts: string | null;
  task_key: string | null;
  run_id: string | null;
  source_reply_ts: string | null;
  failed: string | null;
  cleared_at: Date | null;
}

/** The refusals of a fork's admission that are final: its root is deleted. */
export const DEFINITE_FORK_FAILURES: ReadonlySet<string> = new Set([
  'channel_budget_exhausted',
  'workspace_budget_exhausted',
  'authorization_revoked',
  'origin_revoked',
  'invalid_channel',
  'model_unavailable',
  'new_threads_disabled',
]);
/** Someone used the new thread before the fork's own admission: its root stays. */
export const DESTINATION_IN_USE = 'destination_in_use';

/** The source event ID of a `!fork` message. */
export const forkSourceEventId = (channelId: string, messageTs: string) =>
  `msg:${channelId}:${messageTs}`;
/** The deterministic fork ID the root's and the link-back's Slack metadata carry. */
export const forkId = (teamId: string, sourceEventId: string) =>
  createHash('sha256')
    .update(JSON.stringify(['fork', teamId, sourceEventId]))
    .digest('hex')
    .slice(0, 32);
/** The event ID of the fork's own request in its new thread. */
export const forkEventId = (sourceEventId: string) => `fork:${sourceEventId}`;

type Db = Pick<PoolClient, 'query'>;

export async function readFork(db: Db, teamId: string, sourceEventId: string, lock = false) {
  return (
    await db.query<ForkRow>(
      `SELECT * FROM native_agents.forks WHERE team_id=$1 AND source_event_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [teamId, sourceEventId],
    )
  ).rows[0];
}

/** The fork whose new thread is `taskKey`, unless it failed for good. */
export async function forkOfThread(db: Db, taskKey: string) {
  return (
    await db.query<ForkRow>(
      `SELECT * FROM native_agents.forks WHERE task_key=$1 AND (failed IS NULL OR failed=$2)`,
      [taskKey, DESTINATION_IN_USE],
    )
  ).rows[0];
}

/** Whether `taskKey` is the new thread of a fork that failed for good. */
export async function forkFailedThread(db: Db, taskKey: string) {
  const { rowCount } = await db.query(
    'SELECT 1 FROM native_agents.forks WHERE task_key=$1 AND failed IS NOT NULL AND failed<>$2',
    [taskKey, DESTINATION_IN_USE],
  );
  return Boolean(rowCount);
}

/**
 * The committed facts of a locked fork row, checked before any transition:
 * a stored failure, the fork's own committed request (its `run_id` is filled
 * in), or another committed request in the new thread (the fork becomes
 * `destination_in_use`). Undefined when none holds.
 */
export async function settledFork(
  tx: Db,
  row: ForkRow,
): Promise<
  { failed: string } | { admitted: { runId: string; owner: string } } | { inUse: true } | undefined
> {
  if (row.failed) return { failed: row.failed };
  if (!row.task_key) return undefined;
  const own = (
    await tx.query<{ run_id: string; owner: string }>(
      'SELECT run_id, owner FROM native_agents.requests WHERE task_key=$1 AND event_id=$2',
      [row.task_key, forkEventId(row.source_event_id)],
    )
  ).rows[0];
  if (own) {
    if (row.run_id === null) {
      await tx.query(
        'UPDATE native_agents.forks SET run_id=$3 WHERE team_id=$1 AND source_event_id=$2 AND run_id IS NULL',
        [row.team_id, row.source_event_id, own.run_id],
      );
      row.run_id = own.run_id;
    }
    return { admitted: { runId: own.run_id, owner: own.owner } };
  }
  const other = await tx.query('SELECT 1 FROM native_agents.requests WHERE task_key=$1 LIMIT 1', [
    row.task_key,
  ]);
  if (!other.rowCount) return undefined;
  const marked = await tx.query(
    `UPDATE native_agents.forks SET failed=$3 WHERE team_id=$1 AND source_event_id=$2
       AND run_id IS NULL AND failed IS NULL AND task_key=$4 RETURNING failed`,
    [row.team_id, row.source_event_id, DESTINATION_IN_USE, row.task_key],
  );
  if (!marked.rowCount) return undefined;
  row.failed = DESTINATION_IN_USE;
  return { inUse: true };
}

/** Freezes the new thread's root once; a frozen root never changes. */
export async function freezeForkRoot(tx: Db, row: ForkRow, rootTs: string, taskKey: string) {
  if (row.root_ts !== null) return;
  await tx.query(
    `UPDATE native_agents.forks SET root_ts=$3, task_key=$4
      WHERE team_id=$1 AND source_event_id=$2 AND root_ts IS NULL`,
    [row.team_id, row.source_event_id, rootTs, taskKey],
  );
  row.root_ts = rootTs;
  row.task_key = taskKey;
}

/** Whether a model conversation (`epoch`) of the thread already had the fork's source. */
export async function forkContextLoaded(db: Db, taskKey: string, epoch: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM native_agents.requests r JOIN native_agents.actions a ON a.run_id=r.run_id
      WHERE r.task_key=$1 AND a.action=$2 LIMIT 1`,
    [taskKey, `fork-context:${epoch}`],
  );
  return Boolean(rowCount);
}
