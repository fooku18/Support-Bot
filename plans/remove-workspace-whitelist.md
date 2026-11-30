# Remove the workspace whitelist

Status: In progress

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
  (`reportUnknown`). An installation row is created by pairing only.
- **No private notice.** Without `pending` and `disabled` a paired workspace
  is always usable, so the notice (`notifyUnusable`, `unusableNotice`,
  `GET /internal/installations/:id/notice-token`) has nothing to explain. An
  unpaired team has no token to post one with.
- **`last_seen_at` goes too.** Only `recordSeen` wrote it, so for a served
  workspace "Last event" never moved.
- **Schema.** A fresh database creates `installations` without `status` and
  `last_seen_at`. The PostgreSQL schema, which the bootstrap job applies as
  the owner on every release, drops both columns with
  `ALTER TABLE ... DROP COLUMN IF EXISTS`; otherwise the old `NOT NULL`
  status would refuse every new pairing. SQLite stores are local only and
  start fresh (greenfield rule, no migration code). If
  [#80](https://github.com/fooku18/Support-Bot/pull/80) (versioned
  migrations) lands first, the drop becomes a migration there.
- **Rollout skew.** All roles run one image. Between the bootstrap job and
  the old admin pod's replacement, the old admin would select a dropped
  column; that window is the same restart the release already has.
- **Pages and API.** The workspace list loses the status lamp and the
  Whitelist/Disable buttons, `POST /workspaces/:id/status` and the API's
  `status` field go (`PATCH /api/installations/:id` keeps
  `trustedBotSender`), and the readiness copy stops naming the whitelist.

## Work

- [ ] Admin store, schema, compile, app, channel commands, views
- [ ] Slack adapter: registry and receiver
- [ ] Tests and docs
- [ ] Simplify and YAGNI pass, Astra review

## Verification

- Deterministic: pending
- Live: pending
- Evidence: pending

## Rollout

Merge to `main` publishes `ghcr.io/fooku18/support-bot:main`; the deployment
picks it up through its digest-bump MR.

## Open items

- [ ] Verification and rollout record
