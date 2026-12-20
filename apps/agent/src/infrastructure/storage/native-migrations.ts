import type { Pool, PoolClient } from 'pg';
import {
  appliedOrNone,
  awaitMigrations,
  migrationStatus,
} from '../../contracts/migration-status.js';

interface NativeMigration {
  name: string;
  up(client: PoolClient): Promise<unknown>;
}

// The pre-#51 table, unchanged. Stores provisioned before #51 still hold it,
// empty, and adopt it as it is.
const PUBLICATIONS = `CREATE TABLE native_agents.publications (
  task_key text NOT NULL, run_id uuid NOT NULL REFERENCES native_agents.requests,
  project text NOT NULL, outcome text NOT NULL, evidence jsonb,
  PRIMARY KEY(run_id,project))`;

// What the catalog shows for PUBLICATIONS: each column's name, type, NOT NULL
// and whether it has a default, then every constraint but NOT NULL.
const PUBLICATIONS_SHAPE = JSON.stringify({
  kind: 'r',
  columns: [
    ['task_key', 'text', true, false],
    ['run_id', 'uuid', true, false],
    ['project', 'text', true, false],
    ['outcome', 'text', true, false],
    ['evidence', 'jsonb', false, false],
  ],
  constraints: [
    'FOREIGN KEY (run_id) REFERENCES native_agents.requests(run_id)',
    'PRIMARY KEY (run_id, project)',
  ],
});

/** Creates `native_agents.publications` or adopts a table of the same shape.
 * Another shape is recreated only while it is empty: stored rows are live and
 * the operator decides about them. */
async function ensurePublications(client: PoolClient) {
  // Lasts until the migration commits. With only pg_catalog on the path,
  // constraint definitions name the referenced table with its schema.
  await client.query('SET LOCAL search_path TO pg_catalog');
  const { rows } = await client.query<{ shape: unknown }>(
    `SELECT json_build_object(
      'kind', c.relkind,
      'columns', (SELECT json_agg(json_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
          a.attnotnull, a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
      'constraints', (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY pg_get_constraintdef(k.oid) COLLATE "C")
        FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype <> 'n')) AS shape
    FROM pg_class c WHERE c.oid = to_regclass('native_agents.publications')`,
  );
  const found = rows[0];
  if (found && JSON.stringify(found.shape) === PUBLICATIONS_SHAPE) return;
  if (found) {
    await client.query('LOCK TABLE native_agents.publications IN ACCESS EXCLUSIVE MODE');
    const held = await client.query('SELECT 1 FROM native_agents.publications LIMIT 1');
    if (held.rowCount)
      throw Object.assign(
        new Error('native_agents.publications has another shape and holds rows; left unchanged'),
        { code: 'publications-shape-differs-with-rows' },
      );
    await client.query('DROP TABLE native_agents.publications');
  }
  await client.query(PUBLICATIONS);
}

export const NATIVE_MIGRATIONS: readonly NativeMigration[] = [
  {
    name: '0001-baseline',
    up: (client) =>
      client.query(
        `
        CREATE TABLE IF NOT EXISTS native_agents.tasks (task_key text PRIMARY KEY, owner uuid NOT NULL);
        CREATE TABLE IF NOT EXISTS native_agents.requests (
          run_id uuid PRIMARY KEY, task_key text NOT NULL, event_id text NOT NULL,
          owner uuid NOT NULL, accepted jsonb NOT NULL, execution_policy_hash text NOT NULL,
          input_receipts jsonb NOT NULL DEFAULT '[]',
          UNIQUE(task_key,event_id));
        CREATE TABLE IF NOT EXISTS native_agents.actions (
          run_id uuid NOT NULL REFERENCES native_agents.requests, action text NOT NULL,
          actor text NOT NULL, answer_hash text, created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY(run_id,action));
        CREATE TABLE IF NOT EXISTS native_agents.deliveries (
          run_id uuid PRIMARY KEY REFERENCES native_agents.requests,
          operation_id uuid NOT NULL UNIQUE, text text NOT NULL, sha256 text NOT NULL,
          bytes integer NOT NULL, outcome text NOT NULL, slack_ts text);`,
      ),
  },
  {
    name: '0002-drop-exports',
    up: (client) => client.query('DROP TABLE IF EXISTS native_agents.exports'),
  },
  { name: '0003-publications', up: ensurePublications },
  {
    name: '0004-mcp-run-pins',
    up: (client) =>
      client.query(
        "ALTER TABLE native_agents.requests ADD COLUMN mcp_pins jsonb NOT NULL DEFAULT '[]'",
      ),
  },
  {
    name: '0005-followups',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.followups (
          id uuid PRIMARY KEY,
          run_id uuid NOT NULL REFERENCES native_agents.requests,
          task_key text NOT NULL,
          due_at timestamptz NOT NULL,
          instruction text NOT NULL,
          state text NOT NULL DEFAULT 'pending'
            CHECK (state IN ('pending','fired','cancelled','skipped')),
          created_at timestamptz NOT NULL DEFAULT now())`),
  },
  {
    name: '0006-recurring-followups',
    up: (client) =>
      client.query(`
        ALTER TABLE native_agents.followups
          ADD COLUMN cron text,
          ADD COLUMN timezone text,
          ADD COLUMN expires_at timestamptz,
          ADD COLUMN occurrences integer NOT NULL DEFAULT 0,
          ADD CONSTRAINT followups_recurrence CHECK (
            (cron IS NULL) = (timezone IS NULL) AND (cron IS NULL) = (expires_at IS NULL))`),
  },
  {
    // CODING_MR_STATUS: the task merge requests the agent opened, and the
    // inputs and Slack message of each one's status message.
    name: '0007-merge-requests',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.merge_requests (
          host text NOT NULL,
          project_id bigint NOT NULL,
          mr_iid integer NOT NULL,
          task_key text NOT NULL,
          assignment_id text NOT NULL,
          canonical_path text NOT NULL,
          mr_url text NOT NULL,
          source_branch text NOT NULL,
          target_branch text NOT NULL,
          opened_run_id uuid NOT NULL REFERENCES native_agents.requests,
          status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','merged','closed')),
          draft boolean,
          pipeline_status text,
          user_notes_count integer,
          watch_text text,
          status_ts text,
          status_sha256 text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          ended_at timestamptz,
          PRIMARY KEY (host, project_id, mr_iid));
        CREATE INDEX merge_requests_task ON native_agents.merge_requests(task_key)`),
  },
  {
    // CODING_MR_STATUS: a merge or close notice whose send surely did not
    // reach the adapter frees its claim, so a later pass sends it. The
    // runtime deletes no action rows itself: only an unacknowledged task
    // merge request notice claim (`notice:mr-status:`) goes.
    name: '0008-release-notice-claim',
    up: (client) =>
      client.query(`
        CREATE FUNCTION native_agents.release_notice_claim(claim_run uuid, claim text)
          RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            WITH released AS (
              DELETE FROM native_agents.actions
               WHERE run_id = claim_run AND action = claim
                 AND starts_with(claim, 'notice:mr-status:')
                 AND NOT EXISTS (SELECT 1 FROM native_agents.actions acked
                                  WHERE acked.run_id = claim_run AND acked.action = 'ack:' || claim)
              RETURNING 1)
            SELECT EXISTS (SELECT 1 FROM released) $$;
        REVOKE ALL ON FUNCTION native_agents.release_notice_claim(uuid, text) FROM PUBLIC`),
  },
  {
    // CODING_MR_MENTIONS: what the mention pass did with each To-Do of the
    // channel token's user, so a To-Do is answered at most once; a `queued`
    // one waits for its thread, also once GitLab no longer lists it.
    name: '0009-gitlab-mentions',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.gitlab_mentions (
          host text NOT NULL,
          todo_id bigint NOT NULL,
          note_id bigint,
          project_id bigint NOT NULL,
          mr_iid integer NOT NULL,
          assignment_id text NOT NULL,
          outcome text NOT NULL CHECK (outcome IN ('queued','admitted','refused_scope',
            'refused_access','refused_authority','ignored_own','failed','done')),
          run_id uuid REFERENCES native_agents.requests,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (host, todo_id))`),
  },
  {
    // CODING_MR_MENTIONS: a mention run's reply that the tool runtime
    // refused before its POST reached nothing on GitLab. The runtime gives
    // its reply claim (`gitlab-reply:`) back through this function, which
    // records the numbered attempt (`gitlab-reply-unsent:<n>`) in the same
    // statement; it deletes no other action row. The attempt's number, or
    // null when the claim was not held.
    name: '0010-release-mention-reply',
    up: (client) =>
      client.query(`
        CREATE FUNCTION native_agents.release_mention_reply(claim_run uuid, claim text, attempt_actor text)
          RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            WITH released AS (
              DELETE FROM native_agents.actions
               WHERE run_id = claim_run AND action = claim
                 AND starts_with(claim, 'gitlab-reply:')
              RETURNING run_id),
            attempt AS (
              INSERT INTO native_agents.actions(run_id, action, actor)
              SELECT run_id, 'gitlab-reply-unsent:' || (
                       SELECT count(*) + 1 FROM native_agents.actions
                        WHERE run_id = claim_run AND starts_with(action, 'gitlab-reply-unsent:')),
                     attempt_actor
                FROM released
              RETURNING action)
            SELECT substr(action, 21)::integer FROM attempt $$;
        REVOKE ALL ON FUNCTION native_agents.release_mention_reply(uuid, text, text) FROM PUBLIC`),
  },
  {
    // CODING_MR_DIGESTS: the comment digest of a task merge request, null
    // while off. Nullable, so the previous image runs on the migrated store.
    name: '0011-merge-request-digests',
    up: (client) =>
      client.query('ALTER TABLE native_agents.merge_requests ADD COLUMN digest jsonb'),
  },
  {
    // `!mute`, `!unmute` and `!restart`: a thread's mute and its latest
    // restart. A new table, so the previous image runs on the migrated store.
    name: '0012-thread-state',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.thread_state (
          task_key text PRIMARY KEY REFERENCES native_agents.tasks,
          muted_by text,
          muted_at timestamptz,
          restarted_by text,
          restarted_at timestamptz,
          restart_event_id text,
          CHECK ((muted_by IS NULL) = (muted_at IS NULL)),
          CHECK ((restarted_by IS NULL) = (restarted_at IS NULL)))`),
  },
  {
    // The Slack message that last changed the mute: an older command (a
    // redelivery after the adapter lost its event cache) never applies again.
    name: '0013-thread-mute-position',
    up: (client) =>
      client.query(
        "ALTER TABLE native_agents.thread_state ADD COLUMN mute_ts text CHECK (mute_ts ~ '^[0-9]{1,16}[.][0-9]{1,16}$')",
      ),
  },
  {
    // `!fork <prompt>`: each fork's source message, its full prompt, the
    // new thread's root and run, its link-back and its outcome. A new
    // table, so the previous image runs on the migrated store. `task_key`
    // has no foreign key: it is frozen before admission creates the task.
    name: '0014-forks',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.forks (
          team_id text NOT NULL,
          source_event_id text NOT NULL,
          fork_id text NOT NULL UNIQUE,
          source_task_key text NOT NULL REFERENCES native_agents.tasks(task_key),
          requester text NOT NULL,
          author_bot_id text,
          source_root_ts text NOT NULL,
          source_message_ts text NOT NULL,
          prompt text NOT NULL,
          root_ts text,
          task_key text UNIQUE,
          run_id uuid REFERENCES native_agents.requests(run_id),
          source_reply_ts text,
          failed text,
          cleared_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (team_id, source_event_id),
          CHECK ((root_ts IS NULL) = (task_key IS NULL)),
          CHECK (run_id IS NULL OR (root_ts IS NOT NULL AND failed IS NULL)),
          CHECK (cleared_at IS NULL OR (failed IS NOT NULL AND failed <> 'destination_in_use')))`),
  },
  {
    // The web access latch of a Studio chat (`web-access.ts`), keyed by the
    // server-derived resource and the Mastra thread: Studio writes no
    // `native_agents.requests` rows. `private` only ever turns true. A new
    // table, so the previous image runs on the migrated store.
    name: '0015-studio-web-access',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.studio_web_access (
          resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 256),
          thread_id text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 256),
          private boolean NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (resource_id, thread_id))`),
  },
  {
    // A Studio chat's latch never turns back: the runtime role may update
    // `private`, but not from true to false. A new trigger, so the previous
    // image runs on the migrated store.
    name: '0016-studio-web-access-stays-private',
    up: (client) =>
      client.query(`
        CREATE FUNCTION native_agents.studio_web_access_stays_private() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.private AND NOT NEW.private THEN
            RAISE EXCEPTION 'a private Studio chat stays private' USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER studio_web_access_stays_private
          BEFORE UPDATE ON native_agents.studio_web_access
          FOR EACH ROW EXECUTE FUNCTION native_agents.studio_web_access_stays_private()`),
  },
  {
    // `slack_cross_post`: one row per card, keyed by its run and tool call.
    // It freezes the outgoing text the requester approves (and its hash),
    // and records the one send: `prepared`, then `claimed` before Slack is
    // called, then `sent`, `failed` or `uncertain`. Never sent twice. A new
    // table, so the previous image runs on the migrated store.
    name: '0017-cross-posts',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.cross_posts (
          run_id uuid NOT NULL REFERENCES native_agents.requests(run_id),
          tool_call_id text NOT NULL CHECK (length(tool_call_id) BETWEEN 1 AND 255),
          operation_id uuid NOT NULL UNIQUE,
          team_id text NOT NULL,
          source_channel text NOT NULL,
          source_root_ts text NOT NULL,
          target_channel text NOT NULL,
          requester text NOT NULL,
          body text NOT NULL,
          footer text NOT NULL,
          payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
          permalink text NOT NULL,
          outcome text NOT NULL DEFAULT 'prepared'
            CHECK (outcome IN ('prepared','claimed','sent','failed','uncertain')),
          failure text,
          slack_ts text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (run_id, tool_call_id),
          CHECK (length(body) + length(footer) + 2 <= 2000),
          CHECK ((outcome = 'sent') = (slack_ts IS NOT NULL)),
          CHECK ((outcome = 'failed') = (failure IS NOT NULL)))`),
  },
  {
    // An expensive MCP call that waits for its requester's approval: one row
    // per card, keyed by its run and tool call. Arguments are the exact JSON
    // text that is sent; jsonb would change it. A new table, so the previous
    // image runs on the migrated store.
    name: '0018-mcp-approvals',
    up: (client) =>
      client.query(`
        CREATE TABLE native_agents.mcp_approvals (
          run_id uuid NOT NULL REFERENCES native_agents.requests(run_id),
          tool_call_id text NOT NULL CHECK (length(tool_call_id) BETWEEN 1 AND 255),
          requester text NOT NULL,
          pin jsonb NOT NULL,
          tool text NOT NULL,
          arguments text NOT NULL,
          estimate text NOT NULL,
          outcome text NOT NULL DEFAULT 'prepared'
            CHECK (outcome IN ('prepared','claimed','completed','failed','uncertain')),
          failure text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (run_id, tool_call_id),
          CHECK ((outcome = 'failed') = (failure IS NOT NULL)))`),
  },
];

const KNOWN = NATIVE_MIGRATIONS.map((migration) => migration.name);

async function appliedMigrations(client: Pool | PoolClient): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    'SELECT id FROM native_agents.schema_migrations ORDER BY id',
  );
  return result.rows.map((row) => row.id);
}

export async function migrateNative(pool: Pool): Promise<string[]> {
  const { Umzug } = await import('umzug');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(115, 11516)');
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS native_agents;
        CREATE TABLE IF NOT EXISTS native_agents.schema_migrations (
          id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const { ahead } = migrationStatus('native', KNOWN, await appliedMigrations(client));
      if (ahead.length) console.log(`native store ahead of this image: ${ahead.join(', ')}`);
      const umzug = new Umzug({
        migrations: NATIVE_MIGRATIONS.map((migration) => ({
          name: migration.name,
          up: async () => {
            await client.query('BEGIN');
            try {
              await migration.up(client);
              await client.query('INSERT INTO native_agents.schema_migrations (id) VALUES ($1)', [
                migration.name,
              ]);
              await client.query('COMMIT');
            } catch (error) {
              await client.query('ROLLBACK');
              throw error;
            }
          },
        })),
        storage: {
          executed: () => appliedMigrations(client),
          logMigration: async () => undefined,
          unlogMigration: async () => {
            throw new Error('native migrations have no down step');
          },
        },
        logger: undefined,
      });
      const applied = (await umzug.up()).map((migration) => migration.name);
      console.log(`native migrations applied: ${applied.join(', ') || 'none'}`);
      return applied;
    } finally {
      await client.query('SELECT pg_advisory_unlock(115, 11516)');
    }
  } finally {
    client.release();
  }
}

export async function pendingNativeMigrations(pool: Pool): Promise<string[]> {
  const { pending } = migrationStatus(
    'native',
    KNOWN,
    await appliedOrNone(() => appliedMigrations(pool)),
  );
  if (pending.length) return pending;
  const { rows } = await pool.query<{ missing: number }>(
    `SELECT (SELECT count(*) FROM pg_class c
              WHERE c.relnamespace = 'native_agents'::regnamespace AND c.relkind = 'r'
                AND NOT has_table_privilege(c.oid, 'SELECT'))::int
          + (SELECT count(*) FROM pg_proc p
              WHERE p.pronamespace = 'native_agents'::regnamespace
                AND NOT has_function_privilege(p.oid, 'EXECUTE'))::int AS missing`,
  );
  return rows[0]?.missing ? ['runtime grants'] : [];
}

export function awaitNativeMigrations(
  pool: Pool,
  waitMs: number,
  log: (line: string) => void,
  pollMs?: number,
): Promise<void> {
  return awaitMigrations(
    'native',
    () => pendingNativeMigrations(pool),
    waitMs,
    log,
    (pending) => new Error(`native store lacks migrations ${pending.join(', ')}; run upgrade`),
    pollMs,
  );
}
