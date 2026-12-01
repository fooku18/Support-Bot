# Database migrations

Status: Done

## Summary

The application keeps durable state in two databases that its own schema code
manages, plus framework tables that Mastra manages:

- **Settings** (`apps/admin`): SQLite through `ADMIN_DB` locally and on
  Compose, PostgreSQL database `support_agent_settings` on Kubernetes.
- **Native store** (`apps/agent`): PostgreSQL database `native_answer`, with
  the application schema `native_agents`, Mastra's `framework` schema and the
  optional `native_observability` schema.

Neither store has a schema version or a migration path. New tables reach
existing databases only because the schema is `CREATE TABLE IF NOT EXISTS`.
Changed columns, retired tables and changed stored values are handled ad hoc:
startup sweeps in the admin, tolerant readers, fail-closed readiness, or not
at all. Staging has held live data since 2026-11-26, so each change to a
stored shape now needs a deliberate decision.

This plan describes how the stores change today, what that has cost, and
proposes a versioned migration mechanism. Implementation waits for the
operator's choice of option and the open decisions below.

## Findings

### Where schemas and stored data change

| Store                           | Created by                                                                                                                                                                                                              | Existing database                                                                                                                                                                                           | Runtime check                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings, SQLite                | `SettingsDatabase` constructor runs `settingsSchema('sqlite')` on every open (`apps/admin/src/database.ts`). The runtime owns the file.                                                                                 | New tables and indexes appear. A changed column, constraint or dropped table is ignored: `IF NOT EXISTS` keeps the old shape.                                                                               | None beyond the queries failing.                                                                                                                                                |
| Settings, PostgreSQL            | `admin-cli provision-postgres` runs `settingsSchema('postgres')` as the owner role in one transaction under `pg_advisory_xact_lock(17280, 18040)` (`provisionSettingsDatabase`).                                        | Same as SQLite. The runtime role has DML only. Grants for new tables are reapplied by the caller.                                                                                                           | `AdminStore.open` probes seven `provider_requests` columns and turns `42P01`/`42703`/`42501` into "run provision-postgres". No other table is checked.                          |
| Settings data                   | `AdminStore.open`, in one transaction: `removeUnknownToolKinds()` deletes instances and assignments of retired tool kinds (audited `tool.kind.remove`), then the compiled document is recompiled if its inputs changed. | Runs on every start. Branch `feat/optimizely-discover-projects` (`01d6b51`, not merged) adds `dropOptimizelyProjects()`, which sets Optimizely `settings_json` to `{}` (audited `tool.settings.normalize`). | Readers tolerate old shapes: `storedSender` reads a single `channelId` as `channelIds` (#68); `isLegacyWebSearch` keeps old `webSearch` rows unready instead of migrating them. |
| `native_agents`                 | `provision` entrypoint (`bootstrap/provision.ts`), fresh database only: refuses an existing database, role or schema, creates the four tables and seals the schema comment `{"version":"coding-application@2"}`.        | `upgrade` entrypoint runs only when the seal equals the current version, and "application tables unchanged". There is no path from one seal to the next; the docs say a new seal needs a fresh store.       | `checkNativeStorage` (start and every readiness probe) checks role privileges, the seal and two column probes.                                                                  |
| `framework` (Mastra)            | `PostgresStore.init()` during `provision`.                                                                                                                                                                              | `upgrade` reruns `init()` (additive: `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) and reapplies the runtime grants. Added in #41 when `@mastra/pg` 1.38 read a new column.                     | `getWorkflowRunById` probe. The runtime store has `disableInit`.                                                                                                                |
| `native_observability` (Mastra) | `telemetry` maintenance entrypoint, idempotent, own seal `support-agent-private-observability@1`, partition upkeep every 6 h.                                                                                           | Same entrypoint, repeatable.                                                                                                                                                                                | `checkTelemetryStorage`. Not deployed on staging.                                                                                                                               |

Staging, read on 2026-11-30 (catalog and counts only): `support_agent_settings`
still has the retired `run_limits` table (0 rows); `native_agents` still has
the retired `publications` and `exports` tables (0 rows) and the seal
`coding-application@2`; the audit has one `tool.kind.remove` and two
`config.recompile` entries by `system`.

### Past changes and their workarounds

| Change                                                           | How it was done                                                                                                                            | What a migration would have avoided                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `provider_requests` added (direct-provider release, pre-history) | Operators rerun `provision-postgres` and the grants by hand (`docs/settings-deployment.md`); the admin probes the table at start.          | The hand-run step and the one-table probe that stands in for a version.                                   |
| `run_limits` removed (`6c96ae6`)                                 | Dropped from the schema only. The plan rejected a drop migration: "upstream keeps no migration code".                                      | The table stays in every existing database forever.                                                       |
| `answer_feedback` added (#44)                                    | Additive, through `IF NOT EXISTS` in the bootstrap Job. The plan notes: "The agent store has no migration path, so it was not used."       | Storage placement was decided by which store could change, not by where the data belongs.                 |
| `files` and `localExec` kinds removed (#51)                      | Generic startup sweep `removeUnknownToolKinds`.                                                                                            | A sweep that runs on every start, forever, for a one-time change.                                         |
| `publications` and `exports` removed (#51)                       | Removed from fresh provisioning only; "existing stores keep their empty tables … so no migration is needed".                               | Orphan tables, and the docs now tell operators to back up tables nothing uses.                            |
| Mastra 1.86 framework columns (#41)                              | New `upgrade` entrypoint, run before the agent.                                                                                            | Nothing: this path works and stays. It covers only Mastra's schema.                                       |
| Trusted sender `channelId` → `channelIds` (#68)                  | Reader shim `storedSender` in the admin.                                                                                                   | A permanent compatibility reader for one stored row.                                                      |
| `channel_new_threads` added (#68)                                | Additive. The admin started before the bootstrap Job created the table and restarted twice with `42P01` (lumi B112, 2026-11-30 12:56 UTC). | The restart loop: the app had no way to wait for "schema at version N".                                   |
| `webSearch` credential shape retired (D9)                        | `isLegacyWebSearch` keeps old rows unready, "no migration, fail closed".                                                                   | An operator must delete and recreate the instance by hand.                                                |
| Optimizely `projects` retired (`01d6b51`, open)                  | Second startup sweep `dropOptimizelyProjects`, and the validator keeps accepting and dropping `projects` for the rollout window.           | The sweep; the validator tolerance stays (see [stored shapes across roles](#stored-shapes-across-roles)). |
| `model:` → `model-conversation:` action keys                     | Readers query both key forms (`recordModel` in `agent-storage.ts`).                                                                        | Permanent dual-form queries.                                                                              |

Coming up: coding sandbox PR B3 re-adds a publication store through `upgrade`
and prints `publications: ensured` for the deployment's bootstrap Job
(deployment repo `docs/coding-sandbox.md`, stage 5). Staging already has an
empty `native_agents.publications` with the shape removed in #51. A
`CREATE TABLE IF NOT EXISTS` with a different shape would keep the old table
without an error.

### Rollout order

Every workload is a singleton with the `Recreate` strategy. On Kubernetes
(deployment repo `helm/platform-component/values-base.yaml`) one release starts,
at the same time:

- the `postgres-bootstrap-<hash>` Job, a plain Job named after image tag and
  secret (a Helm hook would deadlock, `values-staging.yaml`). Under
  `pg_advisory_lock(115, 11514)` it runs `provision` for a fresh native store
  or checks the seal, then `upgrade` (3 attempts), creates the settings roles
  and database, runs `admin-cli provision-postgres` (3 attempts) and reapplies
  the runtime grants;
- `admin` after its init container can connect to the database;
- `adapter` after admin answers `/healthz`;
- `agent` after admin and adapter answer;
- `cli-runtime` with no init container.

The 2026-11-30 18:20 UTC deploy shows the overlap: admin started at 18:20:42,
the Job ran 18:20:44–18:21:06, the agent started at 18:20:45. New code
therefore opens the old schema for about 20–60 s. The suspended
`provision-agent-db`/`provision-admin-db` CronJobs in the base values are
replaced by the staging overlay and do not exist in the cluster.

On Compose, `test:stack:up` runs `native-upgrade` before `up` (or
`native-provision` on an empty project); the admin migrates its SQLite file
on start; `native-answer` waits for healthy admin and CLI runtime.

The in-cluster PostgreSQL has no backups. `notes/rollout.md` in the lumi
workspace makes `pg_dump` an optional step since 2026-11-27.

### Stored shapes across roles

The database is one of three places a stored shape crosses a process
boundary. The compiled admin document is parsed key by key by the agent
(`parseCoordinatorAdminDocument`), and the cli-runtime validates the admin's
instance listing. Admin, agent and cli-runtime restart separately, so for a
short window old and new images talk to each other. A migration mechanism
does not remove this window; it only makes the database part ordered.

### What the dependencies offer

- `pg` 8.23 and `node:sqlite` are the only database clients. Neither has
  migrations.
- `@mastra/pg` 1.38 has `init()` with additive `alterTable` and a
  `disableInit` flag "for CI/CD pipelines where migrations are run
  separately". It covers Mastra's own tables only and has no version table.
- The lockfile has no migration library (no `node-pg-migrate`, `umzug`,
  `postgrator`, `kysely`, `drizzle` or `knex`). The repository pins few
  dependencies and Knip checks for unused ones.
- Both stores already have what a runner needs: transactional DDL on both
  backends, an advisory lock for settings writes, a maintenance identity with
  DDL rights for each PostgreSQL database, and maintenance entrypoints the
  deployment runs on every release.

## Decisions and approach

### Options

**A. Versioned migrations in code, applied by the existing maintenance
entrypoints (recommended).** Each store gets an append-only list of migrations
in TypeScript and a `schema_migrations` table. `provision-postgres` and
`upgrade` apply the pending ones as the owner; the SQLite admin applies them
on open, as today. Runtimes wait until their store reaches the version they
were built for.

- Fits the privilege model: runtimes keep DML only, DDL stays in maintenance.
- No new dependency; about 100 lines per store, plus tests.
- The bootstrap Job and `test:stack:up` already call both entrypoints, so the
  deployment needs no new step.
- Data changes move out of `AdminStore.open` into one ordered, audited place.

**B. Migrations at runtime startup, per store.** Admin and agent apply their
own migrations when they start.

- Simplest ordering: the code that needs the schema creates it.
- Needs DDL rights for `settings_runtime` and `native_answer`.
  `checkNativeStorage` refuses exactly that today, and
  `docs/settings-deployment.md` keeps schema creation with the owner. Giving
  it up widens what a compromised runtime can do.
- SQLite already works this way; option A keeps it for SQLite.

**C. A migration library.** For example `umzug` (storage-agnostic runner),
`node-pg-migrate` (PostgreSQL only) or Kysely's migrator.

- Brings a known file layout and CLI.
- None covers both `node:sqlite` and `pg` without an adapter or a query
  builder the code does not use; the admin needs dialect differences
  (`settingsSchema` already switches types).
- Adds a dependency for a list of a few dozen statements. Locking, privilege
  checks and grants would still be custom.

Not an option: keep the status quo. It cannot change a column, retire a table
or rewrite a stored value without a new one-off mechanism each time, and B3 is
about to need one.

### Decision

The operator chose option A with umzug as the runner (2026-11-30): umzug
orders the list and reports what ran; the store-specific parts (transaction
per migration, version table, locks, runtime gate) stay in our code. umzug
3.8.3 adds about 25 packages to the lockfile, most of them for its CLI, which
the runtime does not use.

### Design (option A)

**Migration list.** One module per store:
`apps/admin/src/migrations.ts` and
`apps/agent/src/infrastructure/storage/native-migrations.ts`. Each entry has an
ID (`0001-baseline`, `0002-…`), and either SQL (a function of the backend for
the admin) or a function that runs inside the migration's transaction. The
list is append-only: a released migration never changes. Migrations are in
TypeScript, not `.sql` files, because the admin needs two dialects, data
migrations need code, and the bundles stay self-contained.

**Version table.** `schema_migrations (id text PRIMARY KEY, applied_at
bigint NOT NULL)` in the settings database and in `native_agents`. The
runtime roles get `SELECT` only.

**Runner rules.**

- Each migration runs in its own transaction together with its
  `schema_migrations` row. A crash leaves the store at the last complete
  migration; a rerun continues. No non-transactional statements
  (`CREATE INDEX CONCURRENTLY`, `VACUUM`).
- The applied IDs must be a prefix of the known list (apply the rest) or the
  known list a prefix of the applied IDs (an older image after a rollback:
  apply nothing, log "store ahead"). Anything else refuses: a gap, a renamed
  or unknown ID in the middle.
- Locking: settings migrations take `pg_advisory_xact_lock(17280, 18040)`,
  the lock every settings write and the admin's startup transaction already
  take. The native runner takes a session lock `(115, 11516)` for the whole
  run. With one replica the lock protects against a retried Job and a
  manually run entrypoint.
- SQLite: the runner runs in `AdminStore.open`, before the startup
  recompile, with `BEGIN IMMEDIATE` per migration.

**Baseline and adoption.** `0001-baseline` is today's schema, kept as
`CREATE … IF NOT EXISTS`, so an existing store adopts it with no change: the
runner creates `schema_migrations`, runs `0001` (a no-op on staging) and
records it. For the native store, `0001` adopts a store sealed
`coding-application@2` (its four tables have kept their columns since the
first commit, and `upgrade` refuses any other seal); fresh `provision`
creates the baseline and then applies the rest. The seal stays as the store's
identity marker and is no longer bumped; the version lives in
`schema_migrations`.

**Mastra stays in `init()`.** `upgrade` keeps running the framework's additive
`init()` and grants first, then the application migrations. Mastra's schema is
Mastra's; our list never touches `framework` or `native_observability`.

**Runtime gate.** Each image knows the last migration ID of its list.

- The admin service on PostgreSQL replaces the `provider_requests` probe:
  it waits until `schema_migrations` holds every known ID and the runtime may
  use every table (poll every 2 s, up to 90 s, then exit with "run
  provision-postgres"). 90 s stays inside the liveness budget of the
  Deployment (about 100 s), so a slow bootstrap Job costs at most one restart
  instead of the restart loop of lumi B112. `admin-cli` commands check once
  and refuse a store that is behind.
- `checkNativeStorage` checks the same for the native store (migrations, and
  `SELECT` on every `native_agents` table) and drops the seal-independent
  column probes. At start the agent waits like the admin; in readiness a
  store that is behind fails `readiness-storage`. Grants are applied after the
  migrations commit, so the gate waits for both.
- A store ahead of the image (rollback) passes. Tool instances and
  assignments of a kind the image does not know (added by a later image) are
  ignored when listing and compiling, not deleted.

**Expand and contract.** Because a rollback runs older code on a newer
schema, a release only adds: new tables, new nullable or defaulted columns,
rewritten values that the previous release can still read. Dropping or
renaming happens in a later release, once nobody would roll back past it.
There are no down migrations. Rolling back a data migration means restoring a
dump or writing a forward fix.

**Startup fixes move into the list.**

- `dropOptimizelyProjects` (#77) becomes `0004-clear-optimizely-projects`:
  it clears Optimizely `settings_json` and audits `tool.settings.normalize`.
- `removeUnknownToolKinds` becomes `0003-remove-retired-tool-kinds`: it
  deletes instances, statuses and assignments of every kind outside a frozen
  list of the kinds at this release (on staging nothing; `files` and
  `localExec` went in #51). Later retirements get their own migration in the
  release that removes the kind. The generic sweep goes away.
- A data migration writes the audit row its change had before, with actor
  `migration`, the migration name in the detail and `config_version` null
  (`tool.kind.remove` for `0003`). The startup recompile stays in
  `AdminStore.open`: the compiled document is derived state, and recompiling
  after a data migration is recorded as `config.recompile` as today.
- #83's provision step for the retired workspace whitelist becomes
  `0005-retire-installation-status`. On PostgreSQL it sets the `status`
  default to `whitelisted`, so an older admin still reads rows the new one
  writes; the column is dropped later with `blocked_members`. SQLite cannot
  change a default, so there `0005` drops the column; an older image cannot
  open that local store again. Without `0005`, a SQLite store from before #83
  refuses every new installation (`status` is `NOT NULL`), on `main` as well.
- Read-time shims (`storedSender`, `isLegacyWebSearch`, the dual action keys)
  become candidates for a data migration plus removal of the shim, one at a
  time, in later work.

**Grants stay outside the list.** The native runtime grants are reapplied after
every migration run (`APPLICATION_GRANTS`), as the framework grants already
are; a migration that adds a table extends them. The deployment applies the
settings runtime grants after `provision-postgres`.

**Contract migrations already due.** Drop `run_limits` (settings,
`0002-drop-run-limits`) and `native_agents.exports` (`0002-drop-exports`).
`blocked_members` and `channel_users` (retired in #79 and earlier) and
`installations.status`/`last_seen_at` (retired in #83) go in
`0007-drop-retired-access-columns`. It may ship only once an image without
readers of them (`927aa3f`, MR !49) runs on staging, so the rollback target
never reads them. `native_agents.publications` waits for B3: if B3's
shape differs from the orphan table, B3's migration drops and recreates it; if
it matches, B3 adopts it.

**Backups.** The bootstrap Job logs pending migration IDs before it applies
them, through its allowlist of forwarded lines (`FORWARDED_UPGRADE_LINES`).
`notes/rollout.md` step 1 then shows whether a release migrates, and the
operator takes a dump for those releases. See the open decision on making the
dump automatic.

**Shapes across roles.** For the compiled document, tool settings and the
protocol, the rule stays what the Optimizely branch already does: a release
that changes a shape another role reads accepts both shapes for one release,
and the next release drops the old one. Upstream `AGENTS.md` says the
application is not live and compatibility code should go; it should say
instead that stored data on the deployment is live and changes through
migrations.

### Testing on the ladder

- **T0:** typecheck, lint, Knip and format cover the new modules.
- **T1, admin:** a migrations test that (1) builds a fresh SQLite store from
  the list; (2) upgrades the baseline fixture (`createSettingsFixture`) and
  compares `sqlite_schema` with the fresh store; (3) reruns as a no-op;
  (4) checks each data migration on fixture rows, including the audit row;
  (5) checks the list rules (unique increasing IDs, prefix and ahead cases,
  refusal on a gap). `settings-preservation.test.ts` stays.
- **T1, agent:** the list rules for the native list.
- **T3, native `application`:** extends the existing provision and upgrade
  checks in `tests/integration/run-native.mjs`: adopt a store sealed `@2`
  without `schema_migrations`, apply pending migrations, rerun as a no-op,
  runtime waits while behind and passes when ahead. `backup` restores a dump
  and upgrades it.
- **T3, settings on PostgreSQL (new suite):** `apps/admin/test/postgres.test.ts`
  needs a hand-made database today, so PostgreSQL migrations of the settings
  store are untested before staging. A `settings` suite runs it against the
  pinned PostgreSQL container that the native suites already start: provision
  fresh, upgrade a store made from the baseline schema, compare
  `information_schema` of both, check the runtime grants.
- **T4:** once for the runner change itself: `test:stack:up` runs
  `native-upgrade` and the SQLite admin migrates on start. Later migrations
  need T4 only when they change behaviour the stack exercises.
- **Deployment repo:** `tests/postgres-bootstrap.py` covers the Job; extend it
  for the forwarded migration lines.

## Work

- [x] Operator chooses an option: A with umzug.
- [x] Settings: migration list with `0001-baseline`, umzug runner for SQLite
      and PostgreSQL, `provision-postgres` applies it, the admin waits for its
      version instead of probing `provider_requests`.
- [x] Settings: `removeUnknownToolKinds` becomes `0003`,
      `dropOptimizelyProjects` becomes `0004`; `run_limits` dropped in `0002`;
      #83's whitelist default becomes `0005`, #84's `effort_assignments`
      table `0006`.
- [x] Native: migration list with `0001-baseline` adopting `@2`, applied by
      `provision` and `upgrade`, gate in `checkNativeStorage` and a startup
      wait; `exports` dropped in `0002`.
- [x] Tests: T1 migration tests for both stores, T3 `application` extension,
      new T3 `settings` suite.
- [x] Docs: [database-migrations.md](../docs/database-migrations.md),
      `settings-deployment.md`, `kubernetes-runtime.md`, `native-answer.md`,
      `production-recovery.md`, `testing.md`, and the rule in `AGENTS.md`.
- [x] Contract migration `0007-drop-retired-access-columns` (#87).
- Canceled: forwarding the migration lines from the deployment's bootstrap
  Job. The `schema_migrations` rows in both databases are the record a
  rollout checks.

## Verification

- Final head `acfd9d5` (on `main` `8ebedd8`, with `0005` and `0006`), same
  container: T0 passes; T1 admin 161 passed, agent 827 passed with the same
  root-only `coding-config` failure; T2 129 passed; T3 `settings` 2 and
  `application` 85 records passed. CI green, including the tools suite. The other T3
  suites last ran on `235b138`; nothing they cover changed since.
- Deterministic, on `235b138` (on `main` `1ac7eec`), Linux container
  (`node:26.13.1-bookworm`, running as root):
  - T0: `typecheck:all`, `lint`, `knip`, `format:check` pass.
  - T1: admin 160 passed (2 skipped: the PostgreSQL tests without fixture
    URLs); agent 821 passed, 1 failed: `coding-config.test.ts` "explore with
    a read-only store". It fails the same way on `main` `26031c9` in the same
    container: root can write to the read-only directory. Not caused by this
    change.
  - T2: 129 passed.
  - T3: `settings` 2 records (provision and rerun; an admin waiting while the
    owner migrates a store from before migrations and grants; equal
    `information_schema` and indexes), `application` 84 (fresh store
    migrated; a store from before migrations adopted with `exports` dropped;
    rerun applies nothing), `discovery` 13, `backup` 18 and `telemetry` 8 with image
    `support-agent/native-answer:dbmig` built from the commit. All passed.
  - T4 stub suite on the local test instance, images from `235b138`: 7 of 8
    passed (`suite-e5adeebf`). `stub-cancel-control-stops-a-held-run` failed
    with `expected_answer_fact_missing`, the known failure that every `main`
    revision has shown since 2026-11-27. The instance's long-lived stores
    migrated on start: settings applied `0001` to `0004`, the native store
    adopted `0001` and dropped `exports` (`publications` stays). Baseline
    restored afterwards with images from `main`.
- Reviews on 2026-11-30:
  - YAGNI pass: dropped the native baseline column check. The four
    `native_agents` tables have kept their columns since the first commit,
    and `upgrade` refuses any seal other than `coding-application@2`.
  - Astra (`gpt-6.2-astra`, high) reported ten findings. Fixed in `3b7ff07`:
    the settings grant check required any one of the four privileges
    (`has_table_privilege` with a list), an unknown applied ID sorting before
    the last known one passed as "ahead", and the settings runner rechecked
    only its own ID inside the transaction. Not changed, with reasons:
    column validation on adoption (the probed columns exist since the first
    commit); write-grant checks for the runtimes (each grant set is applied in
    one statement batch, and `main` never checked them); refusing to drop a
    nonempty retired table (no code reads `run_limits` or `exports`, and the
    rollout takes a dump first); resuming an interrupted fresh `provision`
    (a fresh store holds no data, as before this change); one lock around
    Mastra `init()` in `upgrade` (unchanged from `main`, and the bootstrap
    Job serializes its runs); a probe deadline (no migration locks
    `schema_migrations` exclusively); a read-only migration table for the
    settings runtime (the runtime already has DML on every settings table).
- Live: T5 does not apply; the change touches storage startup, not Slack
  intake, delivery or inference. Staging, 2026-12-01 07:52 UTC, image
  `164c58a` (#80 and #87, deployment MR !51): settings `0001` to `0007` and
  native `0001` to `0002` recorded in `schema_migrations`; `run_limits`,
  `exports`, `blocked_members`, `channel_users` and the two `installations`
  columns are gone; every workload started with 0 restarts, the admin
  included (the previous rollout restarted it three times while the
  bootstrap Job migrated). A mention in the test channel was answered.
- Evidence: T3 run folders under `artifacts/native/` and the T4 summary in
  the test instance (local, not retained in Git); staging catalog read on
  2026-11-30 (table lists, row counts of the orphan tables, seal, system audit
  actions, pod and Job start times; no data values).

## Rollout

The runner change deploys like any image; no deployment repository change is
needed: the bootstrap Job already runs `upgrade` and `provision-postgres` with
every image. On staging the baselines adopt the existing stores without DDL,
`0002` drops the empty `run_limits` and `exports`, `0003` finds nothing and
`0004` finds nothing if #77 already ran there, and `0005` sets the `status`
default unless #83's bootstrap already did; `0006` creates
`effort_assignments` unless #84's bootstrap already did. Take a dump
(`notes/rollout.md`, backup step) before that release. Rollback: pin the
previous image; it runs on the migrated stores (only empty retired tables
are gone).

## Open items

- [x] **Drop `blocked_members`, `channel_users`, `installations.status` and
      `last_seen_at`.** `0007-drop-retired-access-columns`, to deploy after
      `927aa3f` (!49) runs on staging.
- [x] **Option.** A with umzug as the runner (2026-11-30).
- [x] **Upstream rule.** Stored data on a deployment is live (`AGENTS.md`,
      "Stored data"); code and configuration stay greenfield.
- [x] **B3 publications.** B3 lands as a native migration on the runner;
      [k8s-coding-sandbox](k8s-coding-sandbox.md) re-plans B3-3 that way.
- [x] **Backups.** Dumps stay manual: the deployment's rollout runbook takes
      one before every release.
- [x] **Read-time shims.** Migrated and removed one at a time, when their
      code is next touched.
- [x] **Settings runtime grants.** Stay with the deployment, which applies
      them after `provision-postgres`; the admin waits until they exist.
- [x] **`installations.bot_token_enc NOT NULL`.** Not needed: the store
      already treats a missing token as no installation.
