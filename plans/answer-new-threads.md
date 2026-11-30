# Answer new threads

Status: In progress

## Summary

The bot starts only on a mention. Incident channels such as
#shop-yellow-flag and #shop-red-flag want it to pick up every new thread on
its own. Every thread there is opened by an incident bot's card, not by a
person.

Add a per-channel setting **Answer every new thread** (off by default). With
it on, each new top-level message starts a run as if the bot was mentioned.
Later messages in that thread follow the existing
[automatic thread replies](../docs/thread-replies.md) rules. Threads the bot
never started stay quiet.

## Decisions and approach

- **Scope (operator, 2026-11-30):** new top-level messages only, not every
  message in every thread. Build the option and leave it off everywhere;
  the operator decides per channel.
- **Setting:** `newThreads` next to `autoReplies` in the channel settings
  (Slack `!config` editor, channel API `PUT …/replies`), stored as a row in
  `channel_new_threads`, compiled into `toolAssignments[].newThreads`,
  audited as `channel.newThreads`. No admin page toggle, as for
  `autoReplies`.
- **Adapter:** the `message` handler treats an unmentioned top-level
  message (no `thread_ts` or `thread_ts == ts`; plain, `file_share` or
  `bot_message`) that passes the mention identity checks as a new request
  with `newThread: true`. Messages that mention the bot take the
  `app_mention` path; both share the event ID, so the agent deduplicates.
  Unmentioned `!` commands start nothing; `cancel`/`status`/`continue` at
  top level are questions, not controls.
- **Agent:** `/agents/start` with `newThread` refuses `new_threads_disabled`
  unless the channel has the setting on and the message is the root. It
  checks the cached configuration before any Slack read, then again on the
  admission configuration. The adapter calls the agent for every top-level
  message in channels the bot is in; with the setting off that costs one
  configuration read. No adapter-side channel list (YAGNI).
- **Refusals stay silent:** the poster never asked, so a refused or failed
  new thread posts no ephemeral notice. The adapter logs
  `new thread not started reason=…` except for `new_threads_disabled`.
- **Bot-opened threads:** the trusted bot sender now lists several channels
  (`channelIds`), so one incident bot can open threads in both incident
  channels. It stays one bot per workspace. Stored senders with the old
  `channelId` shape must be saved again (greenfield, no migration); staging
  has none.
- **Not done (YAGNI):** a decider gate for new threads, per-channel bot
  lists, an admin page toggle.

## Work

- [x] Agent: `newThreads` channel setting, admission check, sender channel list
- [x] Admin: storage, compile, audit, channel API, `!config` editor, sender form
- [x] Adapter: top-level message intake, silent refusals, sender channel list
- [x] Live harness: sender channel list
- [x] Docs: channel commands, thread replies, live-test setup
- [ ] Live check in a dedicated test channel

## Verification

- Deterministic: T0 to T2 and T3 on the PR revision (see the PR).
- Live: pending.

## Rollout

Ships off. Turning it on for a channel is an operator decision per channel.

## Open items

- [ ] Live check: a person's top-level message and a trusted bot's card
      each start one answer; a channel with the setting off stays quiet.
