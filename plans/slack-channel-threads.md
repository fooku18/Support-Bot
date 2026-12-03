# Slack channel threads

Status: Done

## Summary

A run started by an alert begins with nothing but the alert. When the same
failure repeats, the channel already holds the earlier investigation, but the
agent cannot see it: message search needs the mentioning person's
`action_token`, which an alert-started run lacks, and no Slack tool reads a
channel's history. On 2026-12-02/03 one database saturation fired five times
in about 38 hours in the same alert channel; the first thread traced it to one
query, and the later runs neither knew nor checked that.

Add `slack_channel_threads`: it lists the recent threads of the request's own
channel, so an alert run can find a repeat or a sibling alert and test the
earlier conclusion. Add one generic Investigate line that asks for it.

Out of scope: other channels, cross-channel memory, injecting sibling threads
automatically, merging or suppressing runs, alert-specific code paths.

## Decisions and approach

- **Own channel only.** The tool takes no channel argument. It reads under
  the authority the thread context already uses (`docs/slack-tool.md`,
  "Thread context"): the adapter checks the request's identity with the same
  `authority()` call, which refuses shared channels and an asker who is no
  longer a member. Everyone who sees the answer can read the channel, so it
  grants no new access.
- **Adapter read, bot token.** New endpoint `/native-messages/channel`, next
  to `/linked` and `/thread`: `conversations.history` for the roots, then one
  `conversations.replies` page per root that has replies. Both scopes
  (`channels:history`, `groups:history`) are already granted. One
  `chat.getPermalink` call gives the workspace host for the links.
- **Input.** `hours` (default 48, at most 168), optional `query`: words that
  must all appear in one message, case-insensitive, matched on the flattened
  text before it is cut; a thread matches when its root or one of its replies
  does. Optional `before`: the `next` value of an earlier listing.
- **Output.** Newest root first, each with link, date, author (person or app
  name), the start of its text (300 bytes) and its reply count; then up to a
  few replies in thread order, each with link and 300 bytes: the bot's latest
  answer (a reply whose delivery metadata says `answer`, so status lines and
  progress posts are skipped) and the two latest human replies; with `query`,
  the three latest matching replies instead of the human replies, cut around
  the match when the start leaves it out. Reply links carry `thread_ts`, so
  `slack_read_message` reads them as replies. Answers open with their bottom
  line, so the start is the conclusion.
- **Bounds.** The request's own thread is left out (the run already has it).
  One history page of up to 200 messages, and the replies of at most 15
  threads, newest first. A long thread shows its first 100 replies only.
  Threads with replies take the size budget (23 kB, under the 24 kB of
  `slack_read_message`) first; roots without replies, mostly alert lifecycle
  posts, fill the rest up to 50 threads (the agent's schema bound), and
  `omitted` counts the newer ones left out. A thread deleted during the
  listing is dropped instead of failing it. When the
  scan stops early, `next` names the newest root not covered, and `before`
  continues from it (`conversations.history` `latest`, inclusive).
- **Rate limit.** `conversations.replies` is Tier 3 and also serves
  `authority()`. The listings of a workspace read at most 30 threads a minute
  (in process memory); past that a listing stops and returns `next`, or
  fails when it could read no thread at all, so an empty list never stands
  for "nothing found". The
  client's request concurrency (3) spaces the reads.
- **Channel memory stays the manual layer.** People save curated facts with
  `!memory remember` ([channel commands](../docs/channel-commands.md)), and
  every run of the channel gets them with its settings. The listing is the
  automatic, recent layer: it reads what was posted, neither reads nor writes
  memory, and memory does not replace it, because nobody saves a fresh
  incident's conclusion while it repeats. A conclusion that should outlive
  the look-back belongs in memory.
- **Offered** wherever `slack_read_message` is: a ready Slack instance on the
  channel and an adapter message client. No admin change, no new flag. Studio
  has no channel and does not offer it.
- **Time.** The read goes up to now, so a sibling alert that fires during the
  run counts. Replays bound it to the case time in their own harness.
- **YAGNI pass** (2026-12-03): dropped an upstream upper time bound (only the
  local replay harness needs one) and multi-page history.
- **Sol review** (GPT-6.2 Sol, high, 2026-12-03). Taken: 48 h default (the
  repeats spanned 38 h), `before`/`next` so older threads stay reachable,
  threads with replies first in the budget, the per-workspace read budget,
  answers chosen by delivery metadata, match excerpts, links round-tripped
  through `parseSlackMessageLink`, a test with an app-started request.
  Declined: an adapter scan deadline (at most 15 bounded reads; the agent
  fails closed with a fixed sentence after 30 s), a second refusal check
  before and after the scan (the channel is the request's own: `authority()`
  already refuses shared channels and departed members, and the agent
  re-authorizes the capability after every tool call), paging long threads
  (rare; `replyCount` shows the gap).
- **Prompt.** One sentence in the built-in Investigate section: for an alert
  or a reported problem, read the channel's recent threads for a repeat or a
  sibling alert, and test an earlier conclusion instead of repeating it. It
  extends the existing "earlier messages and tickets for repeats" clause. The
  prompt size bound in `instructions.test.ts` goes from 5,200 to 5,300
  characters for it (+111).

## Work

- [x] Contract: listing types and `formatSlackMessageLink` in
      `contracts/slack-messages.ts`
- [x] Adapter: `readChannelThreads` in `message-reads.ts`, history page in
      `slackclient.ts`, endpoint in `native-application.ts`
- [x] Agent: client method and input schema, tool definition, binding,
      read-service tool list
- [x] Prompt sentence in `instructions.ts`
- [x] Tests: adapter listing (selection, query, bounds, cursor, budget, own
      thread, links, an app-started request, authority), agent client and
      catalog, prompt
- [x] Docs: `docs/slack-tool.md`

## Verification

- Review: YAGNI pass and Sol review of the plan (above); `/simplify` and
  `/code-review` on the diff. Taken from the code review: the listing is
  capped at the agent's 50 threads, a thread deleted mid-listing is dropped,
  the `next` of a full history page points just below its last message, the
  match excerpt is located case-insensitively without index shifts. Not
  taken: returning the read budget of a failed listing (at most a minute).
- Deterministic, Windows 11 with Node 26.13.1, `scripts/test.ps1` of the
  lumi workspace (T0 to T2 natively, the affected Linux-only tests in
  `node:26.13.1-bookworm`):
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`): pass.
  - T1: admin 157, agent 1,274, egress 57, model-stub 19, slack 292 passed
    on `f7ad7e2`; affected Linux-only tests 121 passed.
  - T2: 180 passed.
  - T3 `application`: pass on `f7ad7e2` (Linux container).
- Tool check against the production alert channel of the motivating case
  (bot token, read-only, as of the alert's time, replies bounded to it): the
  default listing held 30 threads in 23.5 kB with all 15 answered threads and
  57 lifecycle roots counted in `omitted`; a query for the database's name
  returned the three earlier threads that had traced it, including the first
  investigation's conclusion; a query for the slow query's signature returned
  only that first thread, with excerpts around the match. Message content
  stays out of this record.
- T4 stub suite on the local test instance built from this branch: 7 of
  8 passed. The failure is the known cancel-control flake, unrelated to this
  change.
- T5 gateway suite (`--tools none`) on the same instance: passed.
- Live, staging, 2026-12-03 12:33 UTC: a mention in the test channel asking
  for the three most recent threads before it was answered in 39 s
  (7 model requests, all 200) with the three latest roots, their dates,
  authors and links, matching the channel.
- Replay (Opus, high effort, the 2026-12-03 05:55 buy-box alert as of its
  time, 4 runs, about $6 in total): every run listed the channel with a query
  for the alert's subject. All 4 runs found and read the 2026-12-02 18:30
  repeat of this alert, and 3 of 4 answers cited it with the earlier
  2026-12-01 occurrence and called this the third time. In no run did the
  answer link the unrelated search-indexer alert (the control). No run
  reached the sibling database alert of 2026-12-02 14:23 and its slow-query
  conclusion: that thread does not name the buy-box, and no run searched the
  channel again for the database once the evidence pointed at it. A sentence
  in the tool description telling the model to search for the shared
  component's name changed nothing in 2 more runs, so the change was
  reverted. Linking siblings stays with the model's own search.

## Rollout

Adapter and agent ship in the same image. An agent whose adapter lacks the
endpoint reports the read as unavailable. The prompt sentence changes the
instructions and with them the execution policy hash
(`coding-off-snapshot.test.ts` pins updated): a run admitted before the
deployment and not yet started is refused with the usual
`execution_policy_changed_start_fresh` notice and is retried by the user.

## Open items

- [x] T5 gateway suite
- [x] Live check of the tool in the test channel after the rollout
- [x] Replay of the 2026-12-03 05:55 buy-box alert
