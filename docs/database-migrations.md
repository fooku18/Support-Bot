# Database migrations

Two stores keep application state, and each has an ordered list of
migrations run by [umzug](https://github.com/sequelize/umzug):

| Store                  | List                                                         | Applied by                                                                               | Runtime                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings, SQLite       | `apps/admin/src/migrations.ts`                               | The admin when it opens the file                                                         | Same process                                                                                                                                                                        |
| Settings, PostgreSQL   | `apps/admin/src/migrations.ts`                               | `admin-cli provision-postgres`, as the schema owner                                      | The admin service waits up to 90 seconds for every migration it knows and the runtime grants on every table, then exits; `admin-cli` commands refuse a store that is behind at once |
| Native `native_agents` | `apps/agent/src/infrastructure/storage/native-migrations.ts` | `provision` on a fresh store, `upgrade` (`native-upgrade` in Compose) on an existing one | The agent waits up to 90 seconds at start; `checkNativeStorage` (start and readiness) refuses a store that lacks a migration or a runtime grant                                     |

Mastra's own schemas (`framework`, `native_observability`) are not in these
lists. `upgrade` keeps running the framework's additive `init()` for them.

Each store records applied migrations in `schema_migrations`. A runtime role
only reads it.

## Rules

- **Append only.** Never change, rename or reorder a released migration. A
  change to the schema or to stored values is a new entry with the next
  number: `0004-short-name`.
- **One transaction.** Each migration commits together with its
  `schema_migrations` row. Use only statements that run in a transaction (no
  `CREATE INDEX CONCURRENTLY`, no `VACUUM`).
- **Expand, then contract.** A release may add tables, add nullable or
  defaulted columns and rewrite values the previous release can still read. It
  drops or renames only what the previous release no longer uses, because a
  rollback runs the previous image on the migrated store.
- **Leftover tables.** A migration that adds a table an older store may
  already hold reads its shape from the catalog. It adopts the same shape,
  recreates another shape only while the table is empty and otherwise fails
  for the operator to decide. `0003-publications` does this for the empty
  `publications` table of stores provisioned before #51.
- **No down migrations.** Roll back a bad migration with a dump or a forward
  fix. Take a dump before a release that adds migrations.
- **Settings run on two backends.** A settings migration's SQL must run on
  SQLite and PostgreSQL, or switch on `database.backend`. The baseline schema
  (`baselineSchema`) is part of `0001` and never changes.
- **Data changes audit themselves.** A settings migration that changes stored
  settings writes an audit row with actor `migration` and the migration name.
  The admin recompiles the configuration on its next start.
- **Grants live outside the list.** Native runtime grants are reapplied after
  every migration run (`APPLICATION_GRANTS` in `native-store.ts`); add the
  grants a new table needs there. The settings runtime grants are applied by
  the deployment after `provision-postgres` ([settings deployment](settings-deployment.md#postgresql)).

## Order and rollback

The applied IDs must be a prefix of the image's list; the runner applies the
rest. A store that has every migration the image knows plus later ones (an
older image after a rollback) is accepted and logged as ahead. A gap, or an
unknown ID before a pending one, is refused.

The settings runner takes the settings write lock
(`pg_advisory_xact_lock(17280, 18040)`) in each migration and skips one that
another run applied meanwhile. The native runner holds
`pg_advisory_lock(115, 11516)` for the whole run.

## Tests

- T1: `apps/admin/test/migrations.test.ts` upgrades a SQLite store from
  before migrations, compares its schema with a new store and checks each data
  migration. `apps/agent/test/infrastructure/native-migrations.test.ts`
  checks the order rules and the runtime wait.
- T3 `settings`: provisions the settings store on PostgreSQL, upgrades a store
  from before migrations while an admin waits, and compares both schemas.
- T3 `application`: provisions and upgrades the native store, including a
  store from before migrations, one migrated to `0002` and the leftover
  `publications` cases of `0003-publications`.

Add a case to these tests for every new migration that changes data.
