/**
 * `native_agents.gitlab_mentions` (`CODING_MR_MENTIONS=on`): what the mention
 * pass did with each To-Do of the channel token's user, keyed by host and
 * To-Do ID. An outcome is recorded before its reply is sent and before the
 * To-Do is marked done, so a To-Do is answered at most once.
 */
import type { Pool } from 'pg';

export const MENTION_OUTCOMES = [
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
  outcome: MentionOutcome;
  runId: string | null;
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

/**
 * Records what the pass did with a To-Do. False when it was already
 * recorded (another pass got there first): the caller then sends nothing.
 */
export async function recordMention(db: Db, mention: MentionRecord): Promise<boolean> {
  const inserted = await db.query(
    `INSERT INTO native_agents.gitlab_mentions(host, todo_id, note_id, project_id, mr_iid,
       outcome, run_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (host, todo_id) DO NOTHING`,
    [
      mention.host,
      mention.todoId,
      mention.noteId,
      mention.projectId,
      mention.mrIid,
      mention.outcome,
      mention.runId,
    ],
  );
  return inserted.rowCount === 1;
}

/** An admitted mention's run sent its reply. */
export async function settleMention(db: Db, runId: string): Promise<void> {
  await db.query(
    `UPDATE native_agents.gitlab_mentions SET outcome='done'
     WHERE run_id=$1 AND outcome='admitted'`,
    [runId],
  );
}
