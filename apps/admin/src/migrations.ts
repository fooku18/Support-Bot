import { setTimeout as sleep } from 'node:timers/promises';
import { Umzug } from 'umzug';
import { ConfigError } from './config.js';
import type { SettingsDatabase } from './database.js';
import { settingsSchema } from './settings-schema.js';

interface SettingsMigration {
  name: string;
  up(database: SettingsDatabase): Promise<void>;
}

export const SETTINGS_MIGRATIONS: readonly SettingsMigration[] = [
  { name: '0001-baseline', up: (database) => database.exec(settingsSchema(database.backend)) },
  {
    name: '0002-drop-run-limits',
    up: (database) => database.exec('DROP TABLE IF EXISTS run_limits'),
  },
  { name: '0003-remove-retired-tool-kinds', up: removeRetiredToolKinds },
  { name: '0004-clear-optimizely-projects', up: clearOptimizelyProjects },
];

const KINDS_AT_0003 = [
  'gitlab',
  'atlassian',
  'datadog',
  'cloudflare',
  'slack',
  'webSearch',
  'webFetch',
  'optimizely',
  'codeMode',
];

async function removeRetiredToolKinds(database: SettingsDatabase): Promise<void> {
  const known = `(${KINDS_AT_0003.map(() => '?').join(', ')})`;
  const instances = (
    await database.query(
      `SELECT id, kind FROM tool_instances WHERE kind NOT IN ${known} ORDER BY id`,
      ...KINDS_AT_0003,
    )
  ).rows;
  const assignments = (
    await database.query(
      `SELECT kind FROM channel_tools WHERE kind NOT IN ${known}`,
      ...KINDS_AT_0003,
    )
  ).rows;
  if (instances.length === 0 && assignments.length === 0) return;
  const retired = `SELECT id FROM tool_instances WHERE kind NOT IN ${known}`;
  await database.query(
    `DELETE FROM channel_tools WHERE kind NOT IN ${known} OR instance_id IN (${retired})`,
    ...KINDS_AT_0003,
    ...KINDS_AT_0003,
  );
  await database.query(
    `DELETE FROM tool_instance_status WHERE instance_id IN (${retired})`,
    ...KINDS_AT_0003,
  );
  await database.query(`DELETE FROM tool_instances WHERE kind NOT IN ${known}`, ...KINDS_AT_0003);
  const now = Date.now();
  await database.query(
    `INSERT INTO audit (at, actor, action, target, detail_json, config_version, updated_at)
     VALUES (?, 'migration', 'tool.kind.remove', 'tools', ?, NULL, ?)`,
    now,
    JSON.stringify({
      migration: '0003-remove-retired-tool-kinds',
      kinds: [...new Set([...instances, ...assignments].map((row) => String(row.kind)))].sort(),
      instances: instances.map((row) => String(row.id)),
      assignments: assignments.length,
    }),
    now,
  );
}

async function clearOptimizelyProjects(database: SettingsDatabase): Promise<void> {
  const instances = (
    await database.query(
      `SELECT id FROM tool_instances WHERE kind = 'optimizely' AND settings_json <> '{}' ORDER BY id`,
    )
  ).rows;
  if (instances.length === 0) return;
  await database.query(
    `UPDATE tool_instances SET settings_json = '{}' WHERE kind = 'optimizely' AND settings_json <> '{}'`,
  );
  const now = Date.now();
  await database.query(
    `INSERT INTO audit (at, actor, action, target, detail_json, config_version, updated_at)
     VALUES (?, 'migration', 'tool.settings.normalize', 'tools', ?, NULL, ?)`,
    now,
    JSON.stringify({
      migration: '0004-clear-optimizely-projects',
      instances: instances.map((row) => String(row.id)),
      dropped: ['projects'],
    }),
    now,
  );
}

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

const KNOWN = SETTINGS_MIGRATIONS.map((migration) => migration.name);

async function appliedMigrations(database: SettingsDatabase): Promise<string[]> {
  return (await database.query('SELECT id FROM schema_migrations ORDER BY id')).rows.map((row) =>
    String(row.id),
  );
}

function status(applied: string[]): { pending: string[]; ahead: string[] } {
  try {
    return migrationStatus(KNOWN, applied);
  } catch (error) {
    throw new ConfigError(`settings ${(error as Error).message}`);
  }
}

export async function migrateSettings(
  database: SettingsDatabase,
  log: (line: string) => void = (line) => console.log(line),
): Promise<string[]> {
  const integer = database.backend === 'postgres' ? 'BIGINT' : 'INTEGER';
  await database.transaction(() =>
    database.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at ${integer} NOT NULL)`,
    ),
  );
  const { ahead } = status(await appliedMigrations(database));
  if (ahead.length) log(`settings store ahead of this image: ${ahead.join(', ')}`);
  const umzug = new Umzug({
    migrations: SETTINGS_MIGRATIONS.map((migration) => ({
      name: migration.name,
      up: () =>
        database.transaction(async () => {
          if ((await appliedMigrations(database)).includes(migration.name)) return;
          await migration.up(database);
          await database.query(
            'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
            migration.name,
            Date.now(),
          );
        }),
    })),
    context: {},
    storage: {
      executed: () => appliedMigrations(database),
      logMigration: async () => undefined,
      unlogMigration: async () => {
        throw new Error('settings migrations have no down step');
      },
    },
    logger: undefined,
  });
  const applied = (await umzug.up()).map((migration) => migration.name);
  if (applied.length) log(`settings migrations applied: ${applied.join(', ')}`);
  return applied;
}

export async function awaitSettingsMigrations(
  database: SettingsDatabase,
  waitMs: number,
  log: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  const deadline = Date.now() + waitMs;
  let waiting = false;
  for (;;) {
    let applied: string[] = [];
    try {
      applied = await appliedMigrations(database);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== '42P01' && code !== '42501') throw error;
    }
    const { pending } = status(applied);
    if (pending.length === 0) return;
    if (Date.now() >= deadline)
      throw new ConfigError(
        `Settings schema lacks migrations ${pending.join(', ')}. Run provision-postgres and grant the settings runtime access to its tables.`,
      );
    if (!waiting) log(`waiting for settings migrations: ${pending.join(', ')}`);
    waiting = true;
    await sleep(Math.min(2_000, Math.max(0, deadline - Date.now())));
  }
}
