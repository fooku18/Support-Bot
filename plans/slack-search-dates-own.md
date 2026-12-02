# Slack search: inclusive date bounds and the assistant's own posts

Status: Human review

## Summary

Two defects of `slack_search_messages` found in the operator's offline replay of past threads:

- Slack's `after:` and `before:` leave out the named day. `after:` the day of an incident finds nothing from that day,
  which is when people search during an incident. Checked live on 2026-12-02: `after:2026-12-02` returned no message of
  that day, `after:2026-12-01` and `on:2026-12-02` returned both.
- Search returns the assistant's own earlier answers. In one replayed incident the agent found its own wrong earlier
  analysis and repeated it as independent evidence.

## Decisions and approach

- The adapter moves each `after:YYYY-MM-DD` one day back and each `before:YYYY-MM-DD` one day forward before the query
  reaches Slack, so both bounds include the named day, as the model reads them. `on:`, `during:`, relative dates and
  dates that do not exist stay as written. The tool description states the semantics.
- A hit whose author is the bot user from `auth.test` carries `fromThisAssistant: true`; the description says such a
  message is an earlier answer, to check like any other claim. The hits stay in the result.

## Work

- [x] `inclusiveSlackDates` in `slack-api-adapter.ts`, applied in the pinned search body.
- [x] `fromThisAssistant` on hits by the bot user; the provider passes its `botUserId`.
- [x] Tool description.
- [x] Tests: date rewrite (valid, invalid, other modifiers, the wire body) and the marking.

## Verification

- T0–T2 pass (Windows host, affected Linux-only tests none).
- T3 `tools` passes (16 records, `cli-runtime` and `egress` images built from this branch).
- Live: not run. The date semantics were checked against Slack search directly, not through the agent.

## Open items

- [ ] Deploy with the next pin.
