# Slack search in follow-ups: reuse the requester's action token

Status: In progress

## Summary

[Slack message search](slack-message-search.md) needs the `action_token` Slack
attaches to a mention, and the agent kept it for that one run. A plain reply
in the same thread, answered as an automatic reply, had no token and so no
search, even when the same person had mentioned the bot minutes before. In a
productive thread on 2026-12-01 the requester mentioned the bot and asked
three follow-ups without a mention over 7.5 minutes. The last answer said
that Slack search was not available.

This change lets a later request of the same person in the same thread reuse
their newest token, and measures how long Slack accepts one.

## Decisions and approach

- **Slack documents no lifetime.** The Real-time Search API,
  `assistant.search.context` and agent context management pages state no
  expiry, use count or reuse rule. The only signal is `invalid_action_token`
  ("not valid, has expired, or was not issued to the app"), which the agent
  maps to `action_token_invalid`. So the agent does not guess: it reuses a
  token until Slack rejects it, then forgets it, and logs each search's
  outcome with the token's age.
- **Same person only** (operator decision, 2026-12-01). The memory is keyed
  by thread (`task_key`), user and bot author. A follow-up of another
  participant never gets the requester's token, so a search always runs with
  the permissions of the person asking. Search stays limited to public
  channels (`channel_types: ['public_channel']`, `search:read.public`).
- **A reply's own token wins** (operator decision, 2026-12-01). The adapter no
  longer strips a token Slack attaches to an unmentioned reply. Slack lists
  `message.channels` as carrying one only "when the app is mentioned", so
  this is expected to be rare; the agent's log line shows whether it happens.
  The same applies to an unmentioned new message in a channel that answers
  new threads, since both go through `unmentionedRequest`.
- **In memory only.** `createActionTokenMemory` holds one entry per person and
  thread and drops entries older than 24 hours whenever it stores a new one,
  which bounds it by a day of mentions (YAGNI review: no size cap). A restart
  forgets all tokens, as before. Nothing reaches the database, the model or
  the logs.
- `execute` recalls the token for every segment, so a question-button resume
  of the requester also gets search now.
- The model-facing text for `action_token_invalid` now tells the model to ask
  the user to mention the bot again.
- Log lines (never the token), per segment with a token:
  `native search token run_id= source=request|thread age_s=`; per
  search: `native slack search run_id= token= age_s= outcome=` with
  `completed`, `not_run`, `timed_out`, `runtime_error` or the error category.

- Accepted after review: a typed answer to a question resumes the run without
  forwarding its own token, so it uses the remembered one. After a rejection,
  the rest of that run still offers search; each further search fails the same
  way, and the model is told to ask for a new mention.

## Work

- [x] Agent: `action-tokens.ts` memory; `start` remembers a request's token;
      `execute` recalls the requester's newest token and forgets it on
      `action_token_invalid`
- [x] Read binding: report each search's error category to the run
- [x] Adapter: keep a token Slack attaches to an unmentioned reply
- [x] Tests: memory unit tests, binding outcome callback, adapter follow-up
      forwarding, T3 `application` check
      `follow-up-reuses-only-the-requester-action-token`
- [x] Docs: [Slack tool](../docs/slack-tool.md#message-search)

## Verification

- Deterministic, branch `feat/slack-search-token-reuse` after the review fixes (on `main`
  `d6618d0`), Windows 11 with T1 to T3 in a Linux container
  (`node:26.13.1-bookworm`):
  - T0: pass.
  - T1: pass except `coding-config` "explore with a read-only store", which
    also fails on `main` in a root container.
  - T2: pass (170 tests).
  - T3 `application`: pass, 86 records, including
    `follow-up-reuses-only-the-requester-action-token` (the requester's
    reply reuses the token; another participant's reply and another thread
    get none).
  - T4 stub suite on the test instance: 7 of 8.
    `stub-cancel-control-stops-a-held-run` failed with
    `expected_answer_fact_missing`, as it has on `main` since 2026-11-27.
    `stub-channel-settings-disable-model-prompt` first failed with
    `answer_footer_model_mismatch` on every run: since #89 the harness
    expected the footer to start with `✅`, but Slack returns
    `:white_check_mark:`. Fixed in `302e76f`; the scenario then passed.
- Live, test instance in gateway mode, images from `144b679` (before the
  review cleanup, which changed no Slack or delivery path):
  - T5 `answer-continuity`: pass.
  - Reuse and the token lifetime: blocked locally. The harness sender's
    mentions carry no `action_token`; see the open items.

## Rollout

Deploy adapter and agent from the same image. An older adapter strips reply
tokens; the agent's reuse still works with mention tokens.

## Open items

- [ ] After deployment, in the productive test channel: one mention, then
      plain replies at about +5, +15, +30, +60 and +180 minutes. Read the
      `native slack search` lines for the age at which Slack starts
      rejecting the token, and record it here.
