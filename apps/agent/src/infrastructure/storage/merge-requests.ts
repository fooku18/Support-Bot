/**
 * `native_agents.merge_requests` (`CODING_MR_STATUS=on`): one row per task
 * merge request the agent opened, keyed by host, project and IID. A confirmed
 * publication records it; the pipeline watch and the status pass record what
 * they read and the thread's status message.
 */
import type { Pool } from 'pg';
import type { MergeRequestInputs, MergeRequestState } from '../../domain/publication/mr-status.js';

export interface MergeRequestKey {
  host: string;
  projectId: number;
  mrIid: number;
}

export interface MergeRequestRecord extends MergeRequestKey {
  taskKey: string;
  /** The GitLab instance of the channel's assignment the publication used. */
  assignmentId: string;
  canonicalPath: string;
  mrUrl: string;
  sourceBranch: string;
  targetBranch: string;
  openedRunId: string;
}

export interface MergeRequestRow extends MergeRequestRecord, MergeRequestInputs {
  statusTs: string | null;
  statusSha256: string | null;
  /** The last read (or attempt) of the merge request. */
  updatedAt: Date;
  /** `CODING_MR_DIGESTS=on`: the comment digest's state; null (or absent) while off. */
  digest?: unknown;
}

type Db = Pick<Pool, 'query'>;

const COLUMNS = `host, project_id, mr_iid, task_key, assignment_id, canonical_path, mr_url,
  source_branch, target_branch, opened_run_id, status, draft, pipeline_status, user_notes_count,
  watch_text, status_ts, status_sha256, updated_at, digest`;

interface Raw {
  host: string;
  project_id: string | number;
  mr_iid: number;
  task_key: string;
  assignment_id: string;
  canonical_path: string;
  mr_url: string;
  source_branch: string;
  target_branch: string;
  opened_run_id: string;
  status: MergeRequestState;
  draft: boolean | null;
  pipeline_status: string | null;
  user_notes_count: number | null;
  watch_text: string | null;
  status_ts: string | null;
  status_sha256: string | null;
  updated_at: Date;
  digest: unknown;
}

function row(raw: Raw): MergeRequestRow {
  return {
    host: raw.host,
    projectId: Number(raw.project_id),
    mrIid: raw.mr_iid,
    taskKey: raw.task_key,
    assignmentId: raw.assignment_id,
    canonicalPath: raw.canonical_path,
    mrUrl: raw.mr_url,
    sourceBranch: raw.source_branch,
    targetBranch: raw.target_branch,
    openedRunId: raw.opened_run_id,
    status: raw.status,
    draft: raw.draft,
    pipelineStatus: raw.pipeline_status,
    userNotesCount: raw.user_notes_count,
    watchText: raw.watch_text,
    statusTs: raw.status_ts,
    statusSha256: raw.status_sha256,
    updatedAt: raw.updated_at,
    digest: raw.digest ?? null,
  };
}

const key = (mr: MergeRequestKey) => [mr.host, mr.projectId, mr.mrIid];

/**
 * Records a task merge request once (idempotent). A row of a merge request
 * that was merged or closed opens again: a publication reached it, so it is
 * open again (reopened). Its first run and status message stay.
 */
export async function recordMergeRequest(db: Db, mr: MergeRequestRecord): Promise<void> {
  await db.query(
    `INSERT INTO native_agents.merge_requests(host, project_id, mr_iid, task_key, assignment_id,
       canonical_path, mr_url, source_branch, target_branch, opened_run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (host, project_id, mr_iid) DO UPDATE SET status='open', ended_at=NULL, updated_at=now()
       WHERE merge_requests.status <> 'open'`,
    [
      ...key(mr),
      mr.taskKey,
      mr.assignmentId,
      mr.canonicalPath,
      mr.mrUrl,
      mr.sourceBranch,
      mr.targetBranch,
      mr.openedRunId,
    ],
  );
}

export async function readMergeRequest(
  db: Db,
  mr: MergeRequestKey,
): Promise<MergeRequestRow | null> {
  const found = await db.query<Raw>(
    `SELECT ${COLUMNS} FROM native_agents.merge_requests
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3`,
    key(mr),
  );
  return found.rows[0] ? row(found.rows[0]) : null;
}

/**
 * Open rows last read before `before`, the longest unread first: `limit`
 * of them after the first `offset` (rows the caller passed over).
 */
export async function dueMergeRequests(
  db: Db,
  before: Date,
  limit: number,
  offset = 0,
): Promise<MergeRequestRow[]> {
  const found = await db.query<Raw>(
    `SELECT ${COLUMNS} FROM native_agents.merge_requests
     WHERE status='open' AND updated_at < $1
     ORDER BY updated_at, host, project_id, mr_iid LIMIT $2 OFFSET $3`,
    [before, limit, offset],
  );
  return found.rows.map(row);
}

/**
 * Saves what a read showed (a field left undefined keeps its value) and
 * marks the row read now. A merged or closed state ends the row. Returns
 * the row as saved, or null when there is none.
 */
export async function saveInputs(
  db: Db,
  mr: MergeRequestKey,
  inputs: Partial<MergeRequestInputs>,
): Promise<MergeRequestRow | null> {
  const set = (name: string, value: unknown) => (value === undefined ? [] : [[name, value]]);
  const fields: Array<[string, unknown]> = [
    ...set('status', inputs.status),
    ...set('draft', inputs.draft),
    ...set('pipeline_status', inputs.pipelineStatus),
    ...set('user_notes_count', inputs.userNotesCount),
    ...set('watch_text', inputs.watchText),
  ] as Array<[string, unknown]>;
  const assignments = fields.map(([name], index) => `${name}=$${index + 4}`);
  const ended =
    inputs.status === undefined
      ? []
      : [
          `ended_at=CASE WHEN $${fields.length + 4}::text = 'open' THEN NULL ELSE coalesce(ended_at, now()) END`,
        ];
  const found = await db.query<Raw>(
    `UPDATE native_agents.merge_requests SET ${[...assignments, ...ended, 'updated_at=now()'].join(', ')}
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3 RETURNING ${COLUMNS}`,
    [
      ...key(mr),
      ...fields.map(([, value]) => value),
      ...(inputs.status === undefined ? [] : [inputs.status]),
    ],
  );
  return found.rows[0] ? row(found.rows[0]) : null;
}

/** Marks a row read now without a result (a read that failed waits its turn). */
export async function touchMergeRequest(db: Db, mr: MergeRequestKey): Promise<void> {
  await db.query(
    `UPDATE native_agents.merge_requests SET updated_at=now()
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3`,
    key(mr),
  );
}

/**
 * Before a changed edit of the status message: forgets the hash of its
 * text, keeps its timestamp. A restart between the edit and `saveShown`
 * then edits again instead of trusting a hash the message no longer shows.
 */
export async function clearShownHash(db: Db, mr: MergeRequestKey): Promise<void> {
  await db.query(
    `UPDATE native_agents.merge_requests SET status_sha256=NULL
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3`,
    key(mr),
  );
}

/**
 * A later publication updated a tracked merge request: a row that was
 * merged or closed opens again (reopened). It never adds a row: only the
 * publication that created the merge request does.
 */
export async function reopenMergeRequest(db: Db, mr: MergeRequestKey): Promise<void> {
  await db.query(
    `UPDATE native_agents.merge_requests SET status='open', ended_at=NULL, updated_at=now()
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3 AND status <> 'open'`,
    key(mr),
  );
}

/** The status message shown: its Slack timestamp and the hash of its text. */
export async function saveShown(
  db: Db,
  mr: MergeRequestKey,
  ts: string,
  sha256: string,
): Promise<void> {
  await db.query(
    `UPDATE native_agents.merge_requests SET status_ts=$4, status_sha256=$5
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3`,
    [...key(mr), ts, sha256],
  );
}

/**
 * `CODING_MR_DIGESTS=on`: replaces the digest state (null: off) while it is
 * still `expected` (null: off). False when another write changed it first.
 */
export async function saveDigest(
  db: Db,
  mr: MergeRequestKey,
  expected: unknown,
  next: unknown,
): Promise<boolean> {
  const found = await db.query(
    `UPDATE native_agents.merge_requests SET digest=$5::jsonb
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3 AND digest IS NOT DISTINCT FROM $4::jsonb`,
    [
      ...key(mr),
      expected === null ? null : JSON.stringify(expected),
      next === null ? null : JSON.stringify(next),
    ],
  );
  return found.rowCount === 1;
}

/** `CODING_MR_DIGESTS=on`: up to `limit` rows with digests on, in key order after `after`. */
export async function digestMergeRequests(
  db: Db,
  limit: number,
  after: MergeRequestKey | null,
): Promise<MergeRequestRow[]> {
  const found = await db.query<Raw>(
    `SELECT ${COLUMNS} FROM native_agents.merge_requests
     WHERE digest IS NOT NULL${after ? ' AND (host, project_id, mr_iid) > ($2, $3, $4)' : ''}
     ORDER BY host, project_id, mr_iid LIMIT $1`,
    [limit, ...(after ? key(after) : [])],
  );
  return found.rows.map(row);
}

/** The task merge requests of a thread. */
export async function threadMergeRequests(db: Db, taskKey: string): Promise<MergeRequestRow[]> {
  const found = await db.query<Raw>(
    `SELECT ${COLUMNS} FROM native_agents.merge_requests
     WHERE task_key=$1 ORDER BY host, project_id, mr_iid`,
    [taskKey],
  );
  return found.rows.map(row);
}
