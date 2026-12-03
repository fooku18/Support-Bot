# Linked messages in channels the bot is not in

Status: In progress

## Summary

`slack_read_message` reads with the bot token, so a link into a public
channel the bot has not joined is refused with `bot_not_member`. The refusal
told the model to ask for an invitation or the pasted text, and the tool
description said "do not retry … no search", so the model asked even when
`slack_search_messages` was offered in the same run. In production on
2026-12-03 a user then had to write "can you search for it?"; the next run
found the message through search and answered.

Goal: when only the bot's membership is missing and search is offered, the
model finds the message through search in the same run.

## Decisions and approach

- `bot_not_member` and `requester_not_member` are returned only after the
  private, direct and shared checks (`apps/slack/src/message-reads.ts`), so
  the channel is a public one of this workspace. Search covers public
  channels with the asking user's permissions, so pointing to it exposes
  nothing the user could not open. Both refusals get the hint, so a user
  missing their own membership is not treated worse than one where the bot
  is missing too.
- The agent builds the refusal from the parsed link: a query
  `in:<#C…> after:<day> before:<day>` over the message's time ±12 h (the
  adapter makes both bounds inclusive, so the window is two calendar days),
  the `p…` id to match in the result permalinks, and channel and time for a
  result without a permalink. Distinctive words narrow a busy day.
- Without search in the run (no action token, missing scope, Studio) the
  refusals stay as before.
- The `slack_read_message` description no longer forbids a follow-up search.
- Options weighed and not done:
  - an automatic search inside the read: needs the action token in the read
    path and a second result shape; revisit if replays show misses;
  - Slack's message unfurl on the request: asynchronous, an excerpt, and an
    API-posted message can forge one;
  - joining public channels (`channels:join`): visible join notices, a scope
    change and reinstall, and it removes the invitation as the channel's
    consent;
  - relaxing the bot-token read policy.

## Work

- [x] Refusal hint in `apps/agent/src/integrations/slack/message-client.ts`,
      with `search` passed from `bindings/read-services.ts`.
- [x] Tool description in `integrations/tools/service-catalog.ts`.
- [x] Tests: `slack-message-reads.test.ts`, `read-services-readiness.test.ts`.
- [x] Docs: `docs/slack-tool.md`.

## Verification

- Deterministic: on Windows, `scripts/test.ps1` (lumi workspace: T0, T1 and
  T2 natively, then the affected Linux-only tests in a container) and T3
  `npm run test:native:integration -- --suite application` (Linux container,
  83 records) passed on `b47d502e`; the final head's results are in the pull
  request.
- Query syntax: classic Slack search (`search.messages`, user token)
  answered `in:<#C…> after:… before:…` without words with the linked message
  and its thread replies, 2026-12-03. The shipped path,
  `assistant.search.context`, is not proven by that.
- Live: **Blocked** until deployment. Scenario: a mention in the test
  channel linking a message in a public channel the bot is not in; the
  answer must quote the linked message from search.

## Rollout

Ships with the next image pin of the deployment repository.

## Open items

- [ ] Live check after deployment; if Real-time Search ignores
      `in:<#C…>`, switch the hint to the channel name.
