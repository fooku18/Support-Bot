import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { Umzug } from 'umzug';

interface NativeMigration {
  name: string;
  up(client: PoolClient): Promise<unknown>;
}

export const NATIVE_MIGRATIONS: readonly NativeMigration[] = [
  {
    name: '0001-baseline',
    up: (client) =>
      client.query(`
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
          bytes integer NOT NULL, outcome text NOT NULL, slack_ts text);`),
  },
  {
    name: '0002-drop-exports',
    up: (client) => client.query('DROP TABLE IF EXISTS native_agents.exports'),
  },
];

const KNOWN = NATIVE_MIGRATIONS.map((migration) => migration.name);

export function migrationStatus(
  known: readonly string[],
  applied: readonly string[],
): { pending: string[]; ahead: string[] } {
  const done = new Set(applied);
  const next = known.findIndex((name) => !done.has(name));
  const pending = next === -1 ? [] : known.slice(next);
  const ahead = applied.filter((id) => !known.includes(id));
  if (pending.some((name) => done.has(name)) || (pending.length > 0 && ahead.length > 0))
    throw new Error(
      `migrations out of order: applied ${applied.join(', ') || 'none'}; this image knows ${known.join(', ')}`,
    );
  return { pending, ahead };
}

async function appliedMigrations(client: Pool | PoolClient): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    'SELECT id FROM native_agents.schema_migrations ORDER BY id',
  );
  return result.rows.map((row) => row.id);
}

function status(applied: string[]) {
  try {
    return migrationStatus(KNOWN, applied);
  } catch (error) {
    throw new Error(`native ${(error as Error).message}`, { cause: error });
  }
}

export async function migrateNative(
  pool: Pool,
  log: (line: string) => void = (line) => console.log(line),
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(115, 11516)');
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS native_agents;
        CREATE TABLE IF NOT EXISTS native_agents.schema_migrations (
          id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const { ahead } = status(await appliedMigrations(client));
      if (ahead.length) log(`native store ahead of this image: ${ahead.join(', ')}`);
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
        context: {},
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
      log(`native migrations applied: ${applied.join(', ') || 'none'}`);
      return applied;
    } finally {
      await client.query('SELECT pg_advisory_unlock(115, 11516)');
    }
  } finally {
    client.release();
  }
}

export async function pendingNativeMigrations(pool: Pool): Promise<string[]> {
  let applied: string[] = [];
  try {
    applied = await appliedMigrations(pool);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== '42P01' && code !== '42501') throw error;
  }
  return status(applied).pending;
}

export async function awaitNativeMigrations(
  pool: Pool,
  waitMs: number,
  log: (line: string) => void,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let waiting = false;
  for (;;) {
    const pending = await pendingNativeMigrations(pool);
    if (pending.length === 0) return;
    if (Date.now() >= deadline)
      throw new Error(`native store lacks migrations ${pending.join(', ')}; run upgrade`);
    if (!waiting) log(`waiting for native migrations: ${pending.join(', ')}`);
    waiting = true;
    await sleep(Math.min(2_000, Math.max(0, deadline - Date.now())));
  }
}
