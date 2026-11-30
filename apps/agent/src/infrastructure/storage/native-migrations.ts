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

export const NATIVE_MIGRATIONS: readonly NativeMigration[] = [
  {
    name: '0001-baseline',
    up: (client) =>
      client
        .query(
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
        )
        .then(() => requireColumns(client)),
  },
  {
    name: '0002-drop-exports',
    up: (client) => client.query('DROP TABLE IF EXISTS native_agents.exports'),
  },
];

const BASELINE_COLUMNS: Record<string, string[]> = {
  tasks: ['task_key', 'owner'],
  requests: [
    'run_id',
    'task_key',
    'event_id',
    'owner',
    'accepted',
    'execution_policy_hash',
    'input_receipts',
  ],
  actions: ['run_id', 'action', 'actor', 'answer_hash', 'created_at'],
  deliveries: ['run_id', 'operation_id', 'text', 'sha256', 'bytes', 'outcome', 'slack_ts'],
};

async function requireColumns(client: PoolClient): Promise<void> {
  const { rows } = await client.query<{ table_name: string; column_name: string }>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'native_agents'",
  );
  for (const [table, columns] of Object.entries(BASELINE_COLUMNS)) {
    const missing = columns.filter(
      (column) => !rows.some((row) => row.table_name === table && row.column_name === column),
    );
    if (missing.length)
      throw new Error(`native_agents.${table} lacks ${missing.join(', ')}; restore or repair it`);
  }
}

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
    `SELECT count(*)::int AS missing FROM pg_class c
     WHERE c.relnamespace = 'native_agents'::regnamespace AND c.relkind = 'r'
       AND NOT has_table_privilege(c.oid, 'SELECT')`,
  );
  return rows[0]?.missing ? ['runtime grants'] : [];
}

export function awaitNativeMigrations(
  pool: Pool,
  waitMs: number,
  log: (line: string) => void,
): Promise<void> {
  return awaitMigrations(
    'native',
    () => pendingNativeMigrations(pool),
    waitMs,
    log,
    (pending) => new Error(`native store lacks migrations ${pending.join(', ')}; run upgrade`),
  );
}
