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

- `bot_not_member` is returned only after the private, direct and shared
  checks (`apps/slack/src/message-reads.ts`), so the channel is a public one
  of this workspace. Search covers public channels with the asking user's
  permissions, so pointing to it exposes nothing the user could not open.
- The agent builds the refusal from the parsed link: a query
  `in:<#C…> after:<day> before:<day>` around the message's time (±14 h, so
  any time zone's calendar day is covered; the adapter makes both bounds
  inclusive) and the `p…` id to match in the result permalinks. Words from
  the conversation narrow a busy day.
- Without search in the run (no action token, missing scope, Studio) the
  refusal stays as before.
- The `slack_read_message` description no longer forbids a follow-up search.
- Not done: an automatic search inside the read (needs the action token in
  the read path and a second result shape; revisit if replays show misses),
  using Slack's message unfurl (asynchronous, an excerpt, forgeable), joining
  channels (`channels:join`, visible, reinstall), relaxing the read policy.
  Options weighed with three models; see the operator's notes.

## Work

- [x] Refusal hint in `apps/agent/src/integrations/slack/message-client.ts`,
      passed `search` from `bindings/read-services.ts`.
- [x] Tool description in `integrations/tools/service-catalog.ts`.
- [x] Tests: `slack-message-reads.test.ts`, `read-services-readiness.test.ts`.
- [x] Docs: `docs/slack-tool.md`.

## Verification

- Deterministic: T0–T2 on the branch.
- Classic Slack search (`search.messages`, user token) answered
  `in:<#C…> after:… before:…` without words with the linked message and its
  thread replies, 2026-12-03.
- Live: a mention in the test channel linking a message in a public channel
  the bot is not in, after deployment.

## Rollout

Ships with the next image pin of the deployment repository.

## Open items

- [ ] Live check after deployment.
