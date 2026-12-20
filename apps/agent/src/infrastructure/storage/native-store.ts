import type { Pool } from 'pg';
import { PostgresStore } from '@mastra/pg';
import { migrateNative, pendingNativeMigrations } from './native-migrations.js';

export const NATIVE_STORAGE_VERSION = 'coding-application@2';
const NATIVE_SEAL = JSON.stringify({ version: NATIVE_STORAGE_VERSION });

export function nativeStore(pool: Pool, provision = false) {
  return new PostgresStore({
    id: 'native-answer',
    pool,
    schemaName: 'framework',
    disableInit: !provision,
  });
}

const FRAMEWORK_GRANTS = `
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA framework TO native_answer;
    GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA framework TO native_answer;`;

const APPLICATION_GRANTS = `
    GRANT USAGE ON SCHEMA native_agents TO native_answer;
    GRANT SELECT ON ALL TABLES IN SCHEMA native_agents TO native_answer;
    GRANT INSERT,UPDATE(owner) ON native_agents.tasks TO native_answer;
    GRANT INSERT,UPDATE(input_receipts) ON native_agents.requests TO native_answer;
    GRANT INSERT ON native_agents.actions TO native_answer;
    GRANT INSERT,UPDATE(outcome,slack_ts) ON native_agents.deliveries TO native_answer;
    GRANT INSERT,UPDATE(outcome,evidence) ON native_agents.publications TO native_answer;
    GRANT INSERT,UPDATE(state,instruction,due_at,occurrences) ON native_agents.followups TO native_answer;
    GRANT INSERT,UPDATE(status,draft,pipeline_status,user_notes_count,watch_text,status_ts,status_sha256,updated_at,ended_at,digest) ON native_agents.merge_requests TO native_answer;
    GRANT INSERT,UPDATE(outcome,run_id) ON native_agents.gitlab_mentions TO native_answer;
    GRANT INSERT,UPDATE(muted_by,muted_at,mute_ts,restarted_by,restarted_at,restart_event_id) ON native_agents.thread_state TO native_answer;
    GRANT INSERT,UPDATE(root_ts,task_key,run_id,source_reply_ts,failed,cleared_at) ON native_agents.forks TO native_answer;
    GRANT INSERT,UPDATE(private) ON native_agents.studio_web_access TO native_answer;
    GRANT INSERT,UPDATE(outcome,failure,slack_ts,updated_at) ON native_agents.cross_posts TO native_answer;
    GRANT INSERT,UPDATE(outcome,failure,updated_at) ON native_agents.mcp_approvals TO native_answer;
    GRANT EXECUTE ON FUNCTION native_agents.release_notice_claim(uuid,text) TO native_answer;
    GRANT EXECUTE ON FUNCTION native_agents.release_mention_reply(uuid,text,text) TO native_answer;`;

async function requireMaintenanceIdentity(pool: Pool) {
  const identity = (await pool.query('SELECT current_user, current_database() AS db')).rows[0];
  if (identity.current_user !== 'postgres' || identity.db !== 'native_answer')
    throw new Error('explicit native maintenance identity required');
}

/** Explicit maintenance identity, dedicated fresh database only. Never called by startup.
 * No adoption or reset of coordinator/native qualification stores. */
export async function provisionNativeApplication(pool: Pool) {
  await requireMaintenanceIdentity(pool);
  const existing = await pool.query(
    "SELECT 1 FROM pg_namespace WHERE nspname IN ('framework','native_agents','coordinator')",
  );
  if (existing.rowCount) throw new Error('native provisioning refuses existing schemas');
  await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  const storage = nativeStore(pool, true);
  await storage.init();
  await migrateNative(pool);
  const comment = (
    await pool.query("SELECT format('COMMENT ON SCHEMA native_agents IS %L', $1::text) AS sql", [
      NATIVE_SEAL,
    ])
  ).rows[0].sql;
  await pool.query(comment);
  await pool.query(`
    GRANT CONNECT ON DATABASE native_answer TO native_answer;
    GRANT USAGE ON SCHEMA framework TO native_answer;
    ${FRAMEWORK_GRANTS}
    ${APPLICATION_GRANTS}
  `);
}

export async function upgradeNativeApplication(pool: Pool) {
  await requireMaintenanceIdentity(pool);
  const seal = (
    await pool.query(
      "SELECT obj_description(oid,'pg_namespace') AS seal FROM pg_namespace WHERE nspname='native_agents'",
    )
  ).rows[0]?.seal;
  if (seal !== NATIVE_SEAL)
    throw new Error('native upgrade requires a sealed store of this version');
  await nativeStore(pool, true).init();
  await pool.query(FRAMEWORK_GRANTS);
  await migrateNative(pool);
  await pool.query(APPLICATION_GRANTS);
}

/** Runtime has DML on an already provisioned store, never framework DDL privileges. */
export async function checkNativeStorage(pool: Pool) {
  const r = (
    await pool.query(`SELECT current_user, current_database() AS db,
    rolsuper,rolcreatedb,rolcreaterole,rolreplication,
    has_database_privilege(current_user,current_database(),'CREATE') AS db_create,
    has_schema_privilege(current_user,'framework','CREATE') AS framework_create,
    has_schema_privilege(current_user,'native_agents','CREATE') AS app_create,
    has_schema_privilege(current_user,'public','CREATE') AS public_create,
    obj_description('native_agents'::regnamespace,'pg_namespace') AS seal
    FROM pg_roles WHERE rolname=current_user`)
  ).rows[0];
  if (
    r.current_user !== 'native_answer' ||
    r.db !== 'native_answer' ||
    r.rolsuper ||
    r.rolcreatedb ||
    r.rolcreaterole ||
    r.rolreplication ||
    r.db_create ||
    r.framework_create ||
    r.app_create ||
    r.public_create ||
    r.seal !== NATIVE_SEAL
  )
    throw new Error('native storage identity, grants or seal refused');
  const pending = await pendingNativeMigrations(pool);
  if (pending.length) throw new Error(`native store lacks migrations ${pending.join(', ')}`);
  const grants = (
    await pool.query(`SELECT
        has_table_privilege(current_user,'native_agents.publications','INSERT') AS insert,
        has_column_privilege(current_user,'native_agents.publications','outcome','UPDATE') AS outcome,
        has_column_privilege(current_user,'native_agents.publications','evidence','UPDATE') AS evidence,
        has_table_privilege(current_user,'native_agents.followups','INSERT') AS followup,
        has_column_privilege(current_user,'native_agents.followups','state','UPDATE') AS followup_state,
        has_column_privilege(current_user,'native_agents.followups','instruction','UPDATE') AS followup_text,
        has_column_privilege(current_user,'native_agents.followups','due_at','UPDATE') AS followup_due,
        has_column_privilege(current_user,'native_agents.followups','occurrences','UPDATE') AS followup_count,
        has_table_privilege(current_user,'native_agents.merge_requests','INSERT') AS mr_insert,
        (SELECT bool_and(has_column_privilege(current_user,'native_agents.merge_requests',c,'UPDATE'))
          FROM unnest(ARRAY['status','draft','pipeline_status','user_notes_count','watch_text',
            'status_ts','status_sha256','updated_at','ended_at','digest']) AS c) AS mr_update,
        has_function_privilege(current_user,'native_agents.release_notice_claim(uuid,text)','EXECUTE') AS notice_release,
        has_table_privilege(current_user,'native_agents.gitlab_mentions','INSERT') AS mention_insert,
        has_column_privilege(current_user,'native_agents.gitlab_mentions','outcome','UPDATE') AS mention_outcome,
        has_column_privilege(current_user,'native_agents.gitlab_mentions','run_id','UPDATE') AS mention_run,
        has_function_privilege(current_user,'native_agents.release_mention_reply(uuid,text,text)','EXECUTE') AS mention_release,
        has_table_privilege(current_user,'native_agents.thread_state','INSERT') AS state_insert,
        (SELECT bool_and(has_column_privilege(current_user,'native_agents.thread_state',c,'UPDATE'))
          FROM unnest(ARRAY['muted_by','muted_at','mute_ts','restarted_by','restarted_at','restart_event_id']) AS c) AS state_update,
        has_table_privilege(current_user,'native_agents.forks','INSERT') AS fork_insert,
        (SELECT bool_and(has_column_privilege(current_user,'native_agents.forks',c,'UPDATE'))
          FROM unnest(ARRAY['root_ts','task_key','run_id','source_reply_ts','failed','cleared_at']) AS c) AS fork_update,
        has_table_privilege(current_user,'native_agents.studio_web_access','INSERT') AS studio_insert,
        has_column_privilege(current_user,'native_agents.studio_web_access','private','UPDATE') AS studio_private`)
  ).rows[0];
  if (!grants.insert || !grants.outcome || !grants.evidence)
    throw new Error('native publication receipts unavailable');
  if (
    !grants.followup ||
    !grants.followup_state ||
    !grants.followup_text ||
    !grants.followup_due ||
    !grants.followup_count
  )
    throw new Error('native follow-ups unavailable');
  if (!grants.mr_insert || !grants.mr_update || !grants.notice_release)
    throw new Error('native merge request records unavailable');
  if (
    !grants.mention_insert ||
    !grants.mention_outcome ||
    !grants.mention_run ||
    !grants.mention_release
  )
    throw new Error('native GitLab mention records unavailable');
  if (!grants.state_insert || !grants.state_update)
    throw new Error('native thread state unavailable');
  if (!grants.fork_insert || !grants.fork_update) throw new Error('native forks unavailable');
  if (!grants.studio_insert || !grants.studio_private)
    throw new Error('native Studio web access unavailable');
  const storage = nativeStore(pool);
  const workflows = await storage.getStore('workflows');
  if (!workflows) throw new Error('native framework storage unavailable');
  await workflows.getWorkflowRunById({ runId: '00000000-0000-4000-8000-000000000000' });
}
