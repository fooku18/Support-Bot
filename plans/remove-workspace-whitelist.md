# Remove the workspace whitelist

Status: Done

## Summary

A Slack workspace paired through **Workspaces → Add to Slack** starts
`pending` and stays unusable until an admin sets its installation status to
`whitelisted`; `disabled` takes it out again. The adapter also reports events
from teams it does not know, which the admin stores as tokenless `pending`
rows, and tells a person who mentions the bot in a paired but not whitelisted
workspace, privately, why it does not answer.

The second step adds nothing the first does not already decide. Pairing
needs a single-use install link that only a signed-in admin can create
(`authorizeUrl`, `consumeOauthState`), so an admin has already chosen the
workspace. A workspace that installed the app any other way has no stored bot
token, and the bot cannot act there whatever its status. Channels still have
to be enabled one by one. The operator decided to remove the whitelist
completely, including the `disabled` pause switch: a paired workspace is
served, and deleting the installation or disabling its channels stops it.

Scope: admin store and schema, compiled document, admin UI and API, internal
API for the adapter, channel commands, the adapter's installation registry and
receiver, tests and docs.

Production holds one installation (`T04T612MR`, whitelisted, with a token,
checked 2026-11-30), so serving every paired workspace changes nothing there.

## Decisions and approach

- **No status.** `InstallationRow` loses `status`; `compileDocument` compiles
  every installation. The compiled installation never carried the status, so
  the production document keeps its hash and no recompile happens.
- **Every installation has a token.** The only tokenless insert was the
  adapter's unknown-team report (`recordSeen`), which goes with its endpoint
  (`POST /internal/installations/seen`) and the adapter side
  (`reportSeen`). An installation row is created by pairing only.
- **No private notice.** Without `pending` and `disabled` a paired workspace
  is always usable, so the notice (`notifyUnusable`, `unusableNotice`,
  `GET /internal/installations/:id/notice-token`) has nothing to explain. An
  unpaired team has no token to post one with.
- **`last_seen_at` goes too.** Only `recordSeen` wrote it, so for a served
  workspace "Last event" never moved.
- **Schema: expand only.** A fresh database creates `installations` without
  `status` and `last_seen_at`. Existing PostgreSQL databases keep both
  columns: `provisionSettingsDatabase`, which the bootstrap job runs as the
  owner on every release, gives `status` the default `'whitelisted'` (only
  when the column exists). The new admin never reads either column, and
  rows it inserts are `whitelisted` to an older admin. Dropping the columns
  instead would break the window in which the bootstrap job and the old
  admin pod overlap (the Helm release runs the job next to the Deployments)
  and any image-only rollback, because the old admin selects `i.status` at
  startup (Astra review). The drop is a later contract step, best as a
  migration once [#80](https://github.com/fooku18/Support-Bot/pull/80)
  lands. SQLite stores are local only and start fresh (greenfield rule).
- **Unknown-team report and notice were dead code.** The adapter never
  passed `reportSeen` or `notifyUnusable` to the receiver
  (`native-application.ts`), so neither ran in production.
- **Pages and API.** The workspace list loses the status lamp and the
  Whitelist/Disable buttons, `POST /workspaces/:id/status` and the API's
  `status` field go (`PATCH /api/installations/:id` keeps
  `trustedBotSender` and refuses any other field with 400, so a script
  that still sends `status` learns it no longer works), and the readiness
  copy stops naming the whitelist.
- **No "not paired" state.** With every row written by pairing, the
  `hasToken`/`paired` flag, its lamps, the overview "is not paired" item and
  the switcher state were unreachable (YAGNI pass). `bot_token_enc` stays
  nullable in existing databases; making it `NOT NULL` belongs with the
  contract step.

## Work

- [x] Admin store, schema, compile, app, channel commands, views
- [x] Slack adapter: registry and receiver
- [x] Tests and docs
- [x] YAGNI pass: dropped the unreachable "not paired" state and two
      redundant lookups (token route, channel-command access)
- [x] Simplify pass: column change moved out of the declarative schema into
      provisioning, dead icons, CSS and tones of the removed attention items
- [x] Astra review (GPT-6.2 Astra): expand-only schema instead of dropping
      columns (rollout overlap and rollback), PATCH refuses retired fields,
      Postgres test checks the default and the old-admin view, two nits

## Verification

- Deterministic, on `082c1b2` (T1 to T3 in the Linux container,
  `scripts/test-linux.ps1` of the operator's notes):
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`) passes.
  - T1 passes except `coding-config.test.ts` "explore with a read-only
    store", which fails as root in the container and on `main` too.
  - T2: 129 passed.
  - T3 `application`: 84 records passed. T3 `backup` (image `native-answer`
    built from this branch): 18 records passed.
  - `apps/admin/test/postgres.test.ts` against Postgres 17, starting from the
    previous `installations` table, passes. It fails without the
    `'whitelisted'` default (red check).
- Live: T4 not run (the test instance was held by another session); T5
  BLOCKED as for every change without a gateway run.
- Evidence: kept in the test container's volume only (synthetic).

## Rollout

Merged as #83 (`7e42474`). It reached production with the deployment pin
of `f57fa76`, together with #80's settings migrations: `0005` set the
`'whitelisted'` default and `0007` dropped `status` and `last_seen_at`.
Checked 2026-12-01: the production `installations` table has neither column,
all seven settings migrations are applied, the one installation (`T04T612MR`)
has a bot token, and the Workspaces page lists it without status lamp or
Whitelist/Disable buttons.

## Open items

- [x] Verification and rollout record
- [x] Contract step: drop `status` and `last_seen_at` (settings migration
      `0007-drop-retired-access-columns`).
- [ ] Make `bot_token_enc` `NOT NULL`: a later migration, after checking that
      no stored installation lacks a token (`SET NOT NULL` fails the
      migration otherwise). Production has none (2026-12-01).
