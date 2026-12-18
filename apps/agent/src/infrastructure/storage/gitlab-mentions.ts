/**
 * `native_agents.gitlab_mentions` (`CODING_MR_MENTIONS=on`): what the mention
 * pass did with each To-Do of the channel token's user, keyed by host and
 * To-Do ID. An outcome is recorded before its reply is sent and before the
 * To-Do is marked done, so a To-Do is answered at most once. A mention is
 * `queued` before its run is admitted: a busy thread keeps it, and later
 * passes admit it from this table, also when GitLab no longer lists its
 * To-Do (a push of the token's user resolves its pending To-Dos on that
 * merge request).
 */
import type { Pool } from 'pg';

export const MENTION_OUTCOMES = [
  'queued',
  'admitted',
  'refused_scope',
  'refused_access',
  'refused_authority',
  'ignored_own',
  'failed',
  'done',
] as const;
export type MentionOutcome = (typeof MENTION_OUTCOMES)[number];

export interface MentionRecord {
  host: string;
  todoId: number;
  /** The comment the To-Do points at; null when it names none. */
  noteId: number | null;
  projectId: number;
  mrIid: number;
  /** The GitLab instance whose token user the To-Do belongs to. */
  assignmentId: string;
  outcome: MentionOutcome;
  runId: string | null;
}

/** A queued mention, admitted on a later pass. */
export interface QueuedMention {
  todoId: number;
  noteId: number | null;
  projectId: number;
  mrIid: number;
}

type Db = Pick<Pool, 'query'>;

/** The recorded To-Dos among `todoIds` of one host, with their outcomes. */
export async function recordedMentions(
  db: Db,
  host: string,
  todoIds: readonly number[],
): Promise<Map<number, MentionOutcome>> {
  if (!todoIds.length) return new Map();
  const found = await db.query<{ todo_id: string | number; outcome: MentionOutcome }>(
    `SELECT todo_id, outcome FROM native_agents.gitlab_mentions
     WHERE host=$1 AND todo_id = ANY($2::bigint[])`,
    [host, todoIds],
  );
  return new Map(found.rows.map((r) => [Number(r.todo_id), r.outcome]));
}

/** The queued mentions of one instance's token user, oldest first. */
export async function queuedMentions(
  db: Db,
  host: string,
  assignmentId: string,
): Promise<QueuedMention[]> {
  const found = await db.query<{
    todo_id: string | number;
    note_id: string | number | null;
    project_id: string | number;
    mr_iid: number;
  }>(
    `SELECT todo_id, note_id, project_id, mr_iid FROM native_agents.gitlab_mentions
     WHERE host=$1 AND assignment_id=$2 AND outcome='queued' ORDER BY created_at, todo_id`,
    [host, assignmentId],
  );
  return found.rows.map((r) => ({
    todoId: Number(r.todo_id),
    noteId: r.note_id === null ? null : Number(r.note_id),
    projectId: Number(r.project_id),
    mrIid: Number(r.mr_iid),
  }));
}

/**
 * Records what the pass did with a To-Do: a new one, or the outcome of a
 * queued one. False when another outcome was recorded already (another pass
 * got there first): the caller then sends nothing. Queuing an already queued
 * To-Do is true.
 */
export async function recordMention(db: Db, mention: MentionRecord): Promise<boolean> {
  const inserted = await db.query(
    `INSERT INTO native_agents.gitlab_mentions(host, todo_id, note_id, project_id, mr_iid,
       assignment_id, outcome, run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (host, todo_id) DO UPDATE
       SET outcome=EXCLUDED.outcome, run_id=EXCLUDED.run_id
       WHERE native_agents.gitlab_mentions.outcome='queued'`,
    [
      mention.host,
      mention.todoId,
      mention.noteId,
      mention.projectId,
      mention.mrIid,
      mention.assignmentId,
      mention.outcome,
      mention.runId,
    ],
  );
  return inserted.rowCount === 1;
}

/**
 * Takes a mention run's one GitLab reply (`gitlab-reply:<note>`), before
 * the send, so an uncertain send is never repeated: true when this call took
 * it. `refusal`: the fixed refusal takes it in place of the run's answer, so
 * the same statement withholds a retained answer (one a transient Slack error
 * left), which no later presentation of the thread then waits on.
 */
export async function claimMentionReply(
  db: Db,
  runId: string,
  noteId: number,
  actor: string,
  refusal = false,
): Promise<boolean> {
  const claim = `INSERT INTO native_agents.actions(run_id,action,actor) VALUES($1,$2,$3)
     ON CONFLICT DO NOTHING RETURNING run_id`;
  const claimed = await db.query(
    refusal
      ? `WITH claim AS (${claim}),
         withheld AS (UPDATE native_agents.deliveries d SET outcome='withheld' FROM claim
                      WHERE d.run_id=claim.run_id AND d.outcome='retained' RETURNING d.run_id)
         SELECT run_id FROM claim`
      : claim,
    [runId, `gitlab-reply:${noteId}`, actor],
  );
  return !!claimed.rowCount;
}

/**
 * How often a mention run's reply is sent when none reaches GitLab (a failed
 * read before it, or the runtime's refusal before its POST, for example a
 * GitLab outage during its check). The last such attempt of an answer or
 * notice ends in the fixed refusal.
 */
export const MENTION_REPLY_ATTEMPTS = 10;

/**
 * A mention run's reply failed before its dispatch, or the runtime refused
 * it before its POST, so nothing reached GitLab: gives the reply claim back and records the attempt
 * (`gitlab-reply-unsent:<n>`) in one statement, through
 * `native_agents.release_mention_reply` (the runtime deletes no action row
 * itself), so a later send may take the claim. The attempt's number.
 */
export async function releaseMentionReply(
  db: Db,
  runId: string,
  noteId: number,
  actor: string,
): Promise<number> {
  const released = await db.query<{ attempt: number | null }>(
    'SELECT native_agents.release_mention_reply($1,$2,$3) AS attempt',
    [runId, `gitlab-reply:${noteId}`, actor],
  );
  const attempt = released.rows[0]?.attempt;
  if (typeof attempt !== 'number' || attempt < 1) throw new Error('the reply claim was not held');
  return attempt;
}

/** The notices that are a mention run's GitLab reply: its cancellation and its interruption. */
export const MENTION_NOTICES = ['notice:mention-cancel', 'notice:failure'] as const;

/**
 * Whether a mention run's recorded notice `action` (one of
 * `MENTION_NOTICES`) waits to be sent again: nothing took the reply claim
 * (`gitlab-reply:<note>`), which is taken immediately before the dispatch,
 * and the notice is not acknowledged, so it never reached GitLab (its claim
 * was given back with an unsent attempt, `gitlab-reply-unsent:<n>`, or never
 * taken, for example when the claim's insert failed). Two presentations at
 * once still send it once: only one takes the claim.
 */
export async function unsentMentionNotice(db: Db, runId: string, action: string): Promise<boolean> {
  const found = await db.query(
    `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM native_agents.actions
                                WHERE run_id=$1 AND (action LIKE 'gitlab-reply:%' OR action=$2))`,
    [runId, `ack:${action}`],
  );
  return !!found.rowCount;
}

/**
 * The mention runs whose GitLab reply (answer, notice or fixed refusal)
 * never reached GitLab, and which nothing took since (no reply claim, no
 * acknowledged notice): those with an unsent attempt
 * (`gitlab-reply-unsent:<n>`), and the terminal runs of an admitted mention
 * (not settled yet) with a retained answer or a recorded notice, whose claim
 * was never taken (its insert failed, so no attempt was counted).
 * Whichever run owns the Slack thread now: the presentation's authority
 * check turns a stale or unauthorized one into the fixed refusal.
 */
export async function unsentMentionRuns(
  db: Db,
): Promise<Array<{ run_id: string; owner: string; actor: string }>> {
  const found = await db.query<{ run_id: string; owner: string; actor: string }>(
    `SELECT r.run_id, r.owner, r.accepted->>'userId' AS actor
       FROM native_agents.requests r
      WHERE r.run_id IN (SELECT a.run_id FROM native_agents.actions a
                          WHERE a.action LIKE 'gitlab-reply-unsent:%'
                         UNION
                         SELECT m.run_id FROM native_agents.gitlab_mentions m
                          WHERE m.outcome='admitted' AND m.run_id IS NOT NULL
                            AND (EXISTS (SELECT 1 FROM native_agents.deliveries d
                                          WHERE d.run_id=m.run_id AND d.outcome='retained')
                                 OR EXISTS (SELECT 1 FROM native_agents.actions a
                                             WHERE a.run_id=m.run_id
                                               AND a.action = ANY($2::text[]))))
        AND r.accepted ? 'mention'
        AND NOT EXISTS (SELECT 1 FROM native_agents.actions a WHERE a.run_id=r.run_id
                        AND (a.action LIKE 'gitlab-reply:%' OR a.action = ANY($1::text[])))`,
    [MENTION_NOTICES.map((notice) => `ack:${notice}`), [...MENTION_NOTICES]],
  );
  return found.rows;
}

/**
 * An admitted mention's run sent its reply: `done`, `refused_access` when
 * the reply was a fixed access refusal (the author's role, checked again
 * when the run started), or `failed` when it was another fixed refusal.
 */
export async function settleMention(
  db: Db,
  runId: string,
  outcome: 'done' | 'failed' | 'refused_access' = 'done',
): Promise<void> {
  await db.query(
    `UPDATE native_agents.gitlab_mentions SET outcome=$2
     WHERE run_id=$1 AND outcome='admitted'`,
    [runId, outcome],
  );
}

/**
 * A queued mention whose comment no longer names the token's user (its
 * author edited the name out): `done`, so later passes don't read it again.
 * A To-Do without a row records nothing.
 */
export async function closeQueuedMention(db: Db, host: string, todoId: number): Promise<void> {
  await db.query(
    `UPDATE native_agents.gitlab_mentions SET outcome='done'
     WHERE host=$1 AND todo_id=$2 AND outcome='queued'`,
    [host, todoId],
  );
}

/**
 * `CODING_MR_DIGESTS=on`: the comments of a merge request the mention pass
 * recorded (whatever it did with them); a digest leaves them out.
 */
export async function mentionNoteIds(
  db: Db,
  mr: { host: string; projectId: number; mrIid: number },
): Promise<Set<number>> {
  const found = await db.query<{ note_id: string | number }>(
    `SELECT note_id FROM native_agents.gitlab_mentions
     WHERE host=$1 AND project_id=$2 AND mr_iid=$3 AND note_id IS NOT NULL`,
    [mr.host, mr.projectId, mr.mrIid],
  );
  return new Set(found.rows.map((entry) => Number(entry.note_id)));
}
