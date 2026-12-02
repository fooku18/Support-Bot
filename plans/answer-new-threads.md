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
  audited as `channel.newThreads`. The admin channel page has a form with
  both checkboxes (added on request after the first merge; `autoReplies` had
  no page toggle before).
- **Adapter:** the `message` handler treats an unmentioned top-level
  message (no `thread_ts` or `thread_ts == ts`; plain, `file_share` or
  `bot_message`) that passes the mention identity checks as a new request
  with `newThread: true`. Messages that mention the bot take the
  `app_mention` path; both share the event ID, so the agent deduplicates.
  Unmentioned `!` commands start nothing; `cancel`/`status`/`continue` at
  top level are questions, not controls.
- **Channel filter:** the adapter reads the channels with the setting on
  from the configuration document it already pulls, so top-level messages
  in other channels never reach the agent (the review found that a call
  per message also refreshed the agent's configuration from the admin).
- **Agent:** `/agents/start` with `newThread` refuses `new_threads_disabled`
  unless the message is the root and the admission configuration has the
  setting on. This is the authoritative check.
- **Refusals stay silent:** the poster never asked, so a refused new thread
  posts no ephemeral notice; the adapter logs
  `new thread not started reason=…`. Other failures (agent down) leave the
  Slack event unacknowledged, so Slack redelivers it.
- **Bot follow-ups:** in a channel that answers new threads, a bot's thread
  reply starts nothing, so an incident bot's status updates in its own
  thread are no follow-ups.
- **Bot-opened threads:** the trusted bot sender now lists several channels
  (`channelIds`), so one incident bot can open threads in both incident
  channels. It stays one bot per workspace. The admin store reads a stored
  sender of the old `channelId` shape as a one-channel list: without that,
  one stored test sender refuses the whole configuration document in the
  agent and the adapter and breaks the Workspaces page. Staging has none.
- **Not done (YAGNI):** a decider gate for new threads (built later in
  [new-thread-decider.md](new-thread-decider.md)), per-channel bot
  lists.

## Work

- [x] Agent: `newThreads` channel setting, admission check, sender channel list
- [x] Admin: storage, compile, audit, channel API, `!config` editor, sender form
- [x] Admin channel page: "Answers without a mention" form for both settings
- [x] Adapter: top-level message intake, silent refusals, sender channel list
- [x] Live harness: sender channel list
- [x] Docs: channel commands, thread replies, live-test setup
- [x] Live check on the test instance
- [ ] Live check in production after deployment (operator turns it on per channel)

## Verification

- Deterministic: T0 green and T1 to T3 (`application`, 82 records) pass on
  the rebased head. T1 once failed the Code Mode timeout test (`expected 6154
to be less than 1000`) while an image build loaded the machine; it passed
  on rerun.
- T4 stub suite (`1af8b83`, before the rebase onto #67): 8 of 9. The
  failure is `stub-cancel-control-stops-a-held-run`
  (`expected_answer_fact_missing`), which fails on every revision of the
  test instance since 2026-11-27.
- T5 gateway suite (`1af8b83`): `answer-continuity` and `gitlab-discovery`
  passed; the Cloudflare, web-fetch and web-search scenarios are blocked by
  missing tool instances on the test instance.
- Live on the test instance (`1af8b83`, gateway model, test sender bot as
  trusted sender, no mention): with the setting on, a top-level question got
  the answer in its thread after 29 s; with it off, another got no reply
  within 60 s. Earlier stub runs on `2babf05` behaved the same.

- Admin page form (follow-up PR): T0 green, admin tests (152) and T1/T2
  pass in the Linux container. T3 to T5 not run: the change is an admin page
  form over the existing channel settings write, covered by `app.test.ts`.

## Rollout

Ships off. Turning it on for a channel is an operator decision per channel.

## Open items

- [ ] Live check: a person's top-level message and a trusted bot's card
      each start one answer; a channel with the setting off stays quiet.
