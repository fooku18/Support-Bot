# Trusted bot senders

Status: Human review (merge, then staging rollout and the alert bot entry)

## Summary

An installation had exactly one trusted bot sender: one bot/user pair the
agent treats as a person in its listed channels. The live-test harness used
it, and [answer new threads](answer-new-threads.md) uses it so a bot can open
threads. One slot is not enough: an alerts channel needs its monitoring bot
(Datadog), the incident channels need the incident bot, and the harness needs
its own sender. Without a slot, a channel with **Answer every new thread** on
ignores every alert, because other bots are dropped at intake.

Replace the single sender with a list. Each entry keeps its own bot ID, user
ID and channels.

## Decisions and approach

- **Operator (2026-12-01):** several trusted bots, not a per-channel "answer
  bot posts" switch.
- **Shape:** `trustedBotSenders: { botId, userId, channelIds }[]` on the
  stored and compiled installation, `[]` when none. A message matches when
  any entry has its bot ID, user ID and channel. Bot IDs are unique within an
  installation; the app's own bot or bot user is refused (admin, agent
  document parser and adapter, as before).
- **Storage:** settings migration `0008-trusted-bot-senders` adds
  `installations.trusted_bot_senders_json TEXT NOT NULL DEFAULT '[]'` and
  copies each stored `trusted_bot_sender_json` into it as a one-entry list
  (the old single-channel `channelId` form becomes `channelIds`), with an
  audit row per installation (actor `migration`). A stored sender without
  channels is dropped (audited as `dropped`), since the agent refuses an
  empty channel list. The old column stays (expand) and is no longer
  written: a rolled-back image trusts the sender stored before the upgrade,
  so review the senders after a rollback. A later release may drop it.
- **API:** `PATCH /api/installations/<team>` takes `trustedBotSenders` (the
  whole list); `trustedBotSender` is refused. Audit action
  `installation.trustedBotSenders`.
- **Admin UI:** **Workspaces → Trusted bot senders** lists each bot with a
  Remove button and has one form to add a bot; adding a listed bot ID
  answers 409 (change one by removing and adding it). The list is edited
  inside the store transaction and capped at 100, the agent parser's limit.
- **Studio** uses the first sender listing `STUDIO_CHANNEL_ID`; the live
  harness uses the sender matching its token's `auth.test` identity and
  channel.

## Work

- [x] Domain match over a list (`trusted-bot-sender.ts`, generated mirror)
- [x] Admin store, migration `0008`, API, Workspaces card
- [x] Compiled document, agent document parser, admission check, Studio
- [x] Adapter installation registry and intake
- [x] Live harness (`tests/live/run.mjs`)
- [x] Tests (SQLite and PostgreSQL migration, API, form, compile, parser,
      intake with two senders)
- [x] Docs: [thread replies](../docs/thread-replies.md),
      [live-test setup](../docs/live-test-setup.md)

## Verification

- Deterministic (`cee6e85` plus the admission test): T0 passes. T1 and T2
  pass except `coding-config.test.ts` "explore with a read-only store",
  which fails in the root test container because root can write a read-only
  directory (unrelated to this change). T3 `settings` (including a
  PostgreSQL store from before migrations with a stored sender) and
  `application` pass.
- Local stack (replay instance, images from `cee6e85`, gateway mode,
  2026-12-01): migration `0008` moved the stored harness sender into
  `trustedBotSenders`; `PATCH` with a second sender saved config v634 and the
  adapter logged `trusted_bot_senders=<harness>,<second>`; the old
  `trustedBotSender` field answers 400; removing the second sender saved
  v635.
- Live (test instance with the Slack round trip, images from `676cef8`,
  gateway model, 2026-12-01): migration `0008` moved the stored harness
  sender; with **Answer every new thread** on in the test channel, an
  unmentioned top-level message of the harness bot got its answer in 5 s,
  first with the harness alone (root `1796134814.924159`), then with a second
  sender in the list (config v1390, root `1796134854.435359`). The setting and
  the second sender were removed afterwards.
- Evidence: local instance logs `stack-refresh-20261201-144525.log`; no
  retained live report.

## Rollout

Pending.

## Open items

- Studio takes the first sender listing `STUDIO_CHANNEL_ID`; with several
  bots in the test channel, list the harness first.
- The admin accepts `W…` user IDs, which the agent parser refuses
  (pre-existing).

- [ ] Deploy, then add the alert bot for its channel
