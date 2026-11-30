# Remove blocked channel members

Status: Done

## Summary

A channel's **Access** page in the admin UI keeps a per-channel list of
blocked Slack user IDs. The admin compiles the list into the authorization
policy's `blocked` section, and `evaluateAuthorization` denies every action
(`task.*`, `tool.use`, `skill.use`, `mcp.use`) for a listed
workspace/channel/user triple before any grant applies.

The list only matches human user IDs. Other bots are already ignored at
Slack intake (`decideMention`: any `bot_id` or `bot_message` other than the
one trusted test sender), and an agent posting with a person's user token is
indistinguishable from that person. The operator decided the feature is not
worth keeping and asked to remove it completely: every member of an enabled
channel can use the bot there.

Scope: admin UI, admin API, admin store and schema, compiled document,
authorization policy (agent source and the generated admin copy), test
fixtures and scenarios, the live runner and the docs.

The deployment is productive. Its settings database holds a compiled
document whose policy has a `blocked` section and a `blocked_members` table.
Both must keep loading after the change. The live snapshot recorded no
blocklist entries in staging (`users: ['*']`, no blocklist entries).

## Decisions and approach

- **Policy shape.** `AuthorizationPolicy` loses `blocked`; the parser
  rejects the key like any other unknown key, the `blocked` evaluation
  reason goes, and `evaluateAuthorization` starts at the resource check.
  `AUTHORIZATION_POLICY_VERSION` stays 2: nothing persists a policy across
  versions except the admin's own documents, which recompile (next point).
  `npm run generate` refreshes `apps/admin/src/generated/authorization-policy.ts`.
- **Stored settings.** As with run limits (`plans/remove-run-limits.md`),
  `AdminStore.open` recompiles when the stored document's content hash
  differs. The hash covers the policy, so a stored policy with `blocked`
  becomes one new version without it on the first start (one
  `config.recompile` audit row). A settings-preservation test writes the
  previous shape (policy with `blocked`, a `blocked_members` row), reopens,
  and checks one recompile, a policy without `blocked`, the untouched table
  and no further version on the next start.
- **The `blocked_members` table stays in existing databases.** The schema
  stops creating it and no code reads it. Dropping it would need a migration
  and a `pg_dump` for no gain. A fresh database has no such table.
- **Rollout skew.** All roles run one image and the Helm release recreates
  every Deployment at once. A new agent that sees the old document (policy
  with `blocked`) refuses it as invalid, the same path as for run limits:
  startup readiness fails until the admin has recompiled. An old agent
  refuses the new document too (it requires the array). Both are transient:
  the agent holds the document in memory only, and `native_agents.requests`
  stores the execution policy hash, which leaves the authorization policy
  out. No compatibility path.
- **Revocation in tests.** The T3 verticals (`durable-answer-vertical.ts`,
  `native-image-vertical.ts`) and `native-live.test.ts` use a blocked sender
  as their general lever for revoking access during a run (read, send,
  tool, resume, delivery). Those checks stay and revoke by disabling the
  channel instead, which removes the binding. A disabled channel also loses
  its tool assignments, so exact-reason assertions are rechecked
  (`authorization_revoked` against `execution_policy_changed_start_fresh`).
- **Preservation test.** The existing fixture already forces a recompile
  through retired sections, so the new test stores the previous release's
  exact document (only extra content: the policy's `blocked`, with a valid
  previous-format hash) and the `blocked_members` table by raw SQL, then
  shows one recompile and none on the next start.
- **Channel pages.** Without the Access tab a channel has one page, the
  current **Tools and model** page (`/channels/:id/tools`). It gains the
  **Readiness** card (workspace whitelisted, bot in channel, channel
  enabled) without the "Member access" step, and the tab bar goes. Every link
  to `/channels/:id/blocked-members` (channel list, search, overview "bot
  left" item) points to `/tools`. The channel list loses the blocked count
  and its icon link. `/blocked-members` routes, UI and API, return 404.
- **Copy.** Text that says "unblocked members" or "at least one channel
  member is not blocked" says "channel members".
- **Live runner and stub scenario.** `tests/live/run.mjs` loses the
  `blocked` channel setting, `admin.block`/`unblock` and `blocked` in the
  settings snapshot and restore. `stub/channel-settings.json` drops the
  blocked step and becomes `stub-channel-settings-disable-model-prompt`.
- **Unused directory code.** The block form was the only user of the Slack
  people listing (`directory.users`, `cachedUser`, `slack.user`,
  `USER_ID_ERROR`); they go with it. `USER_ID` and the `users:read` scope
  stay (other routes and the agent's Slack tools use them).

### Plan review

An independent review (2026-11-30) found: tests that use the block list as
the revocation lever (now the revocation decision above), missed files
(`native-command-boundary.ts`, `create-settings-fixture.ts`,
`channel-commands.test.ts`, `native-tools-vertical.ts`, about 16 agent
tests passing `blockedMembers`, `docs/authorization.md`,
`docs/native-answer.md`, `docs/live-test-setup.md`), the preservation-test
trap, the rollback qualification and the image and tools suites in the
verification. All folded in.

### Code review

Simplify pass: the Slack directory caches only the channel listing, the
channel header loses its window title, the user icons and count badge CSS
go, tests share the legacy table DDL and revoke through the existing
channel flag. Skipped as out of scope: the tools page reads its channel
twice (pre-existing), `compile.ts` writes the policy version as a literal,
and `bindings[].users` now only ever holds `*` (a contract change for a
later item).

Code review findings and their outcome:

- The vertical check `input-changed-bytes-and-original-requester-revocation-…`
  revoked by disabling the channel, which also refuses the second member.
  It now drops only the original requester from the channel membership.
  A mutant that revokes nobody still passes: the second member's start is
  refused as a non-owner of the thread anyway, so this check never isolated
  the revocation, on `main` either. The YAGNI follow-up dropped that half
  (B119); the check now covers changed input bytes only.
- Channel commands evaluate the policy after the enabled check, so no test
  showed that the policy result still counts. New test: a stored policy
  that no longer parses refuses commands while the channel is enabled; it
  fails with `!allowed` removed.
- Workspace removal no longer deletes `blocked_members` rows. A rollback
  after removing and re-pairing a workspace would bring its old rows back.
  Not changed: staging has no blocklist entries, and no code keeps the
  retired table in sync.
- Rollout skew between agent and admin: accepted above; the rollout runbook
  drains first.

## YAGNI follow-up

A YAGNI review of the merged change cut three things in a follow-up PR:

- The original-requester revocation half of the changed-input-bytes vertical
  check and its `ownerMember` stub flag, which proved nothing (see above).
  Revocation stays covered by the disabled-channel checks.
- The **Readiness** card on the channel tools page. The channel list already
  shows whether the bot is in the channel and the channel is enabled, and the
  workspace list shows whitelisting. Its CSS and the `x` icon went with it.
- The single-case `revocations` loops in `durable-answer-vertical.ts`, now
  straight-line checks with the same records.

Verified: T0 passes; admin `app.test.ts` passes, and its new assertion fails
against the previous pages; T3 `application` passes with 84 records.

## Work

- [x] Agent policy: drop `blocked` (type, parse, evaluate, reason); regenerate the admin copy.
- [x] Admin store/schema/compile: drop table creation, `listBlockedMembers`, `blockMember`, `unblockMember`, the installation-removal delete, `BlockedMemberRow`, `blockedMembers` rows, `blocked` section.
- [x] Admin app and pages: drop UI and API routes, `blockedMembersPage`, counts, tab and `channelOptions`' `current`; move Readiness to the tools page; repoint links; copy; add `blocked-members` to the retired-routes 404 check.
- [x] Tests: drop block-only tests and fixture fields; revoke by disabling the channel where a block stood for revocation; add the preservation test.
- [x] T3 verticals (`durable-answer-vertical.ts`, `native-image-vertical.ts`, `native-tools-vertical.ts`).
- [x] Live runner, `native-live.test.ts`, stub scenario.
- [x] Docs: `application-settings.md`, `authorization.md`, `channel-commands.md`, `live-test-rules.md`, `live-test-setup.md`, `native-answer.md`, `testing.md`.

## Verification

- T0 (2026-11-30): `typecheck:all`, `lint`, `knip`, `format:check` pass.
- T1/T2 (Linux container, after the review fixes too): all pass except `coding-config.test.ts`
  "explore with a read-only store", which also fails on `origin/main`: the
  container runs as root, so the read-only directory stays writable.
- T3 `application`: passed, 84 records (also after the review fixes). T3 `backup` (native-image-vertical):
  passed, 18 records. T3 `tools`: 20 records passed with the first readiness
  check waiting for cli-runtime (the unmerged test fix `22f101c` on
  `feat/mcp-tool-kind`, applied locally and not committed here). Without it
  the suite fails at its first check on a slow cli-runtime start, on any
  branch.
- Stored settings on a real store: the local test instance's admin started
  with these images and wrote one `system` version (v1026) whose policy has
  no `blocked`; v1025 still had it. `blocked_members` stayed.
- Stub suite (T4) on the local `main` instance, images from this branch:
  6 of 8 passed, including `stub-channel-settings-disable-model-prompt`
  (`suite-37cf93c3-…`). Failed: `stub-cancel-control-stops-a-held-run`
  (`expected_answer_fact_missing`, fails on every revision since
  2026-11-27) and `stub-message-edit-and-delete` (`changed_message_answered`),
  which fails the same way on `main`'s images (`18c29a9`, run `b1865e99-…`).
  Neither touches the changed code. After the run the instance went back to
  `main`'s images; that admin recompiled once and put `blocked` back, which
  is the rollback path.
- Live (T5): BLOCKED as usual (no gateway run). The change removes a deny
  and touches no intake, delivery or inference path.

## Rollout

Merge to `main` (operator asked for "full send"). Deployment to staging is a
separate step through the Renovate digest MR and needs the operator's
approval. Expect one `config.recompile` audit row on the first admin start.
Rollback: the previous image digest; the kept `blocked_members` table makes
the previous admin work unchanged. A Postgres database first provisioned by
the new image has no `blocked_members` table, so there the previous image's
provisioning must run before its admin starts.

## Open items

- [x] Deployed to staging on 2026-11-30 with deployment MR !49 (upstream `927aa3f`). The first admin start wrote exactly one `config.recompile` row (v49, no `blocked`).
