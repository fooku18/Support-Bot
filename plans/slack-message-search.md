# Slack message search in native runs

Status: Done

## Summary

`slack_search_messages` existed in the tool catalog, the agent's runtime
client and the tool runtime (Real-time Search, `assistant.search.context`),
but no native run could use it. The adapter dropped the mention's
`action_token`, and the agent hard-coded `slackSearch: false`. So the agent
could not find earlier Slack reports of the same problem, which the support
playbook asks it to look for ([earlier reports](earlier-reports.md)).

This change passes the token from the mention to the run and offers the tool
when the run can use it. Search stays read-only, public channels only, with
the asking user's permissions.

## Decisions and approach

- The adapter forwards a mention's `event.action_token` in the `/agents/start`
  and `/agents/followup` body as `actionToken`. An unmentioned reply or new
  thread never forwards one, even if Slack attached it. `decideMention` and the
  `IntakeRequest` it builds for other routes (`/agents/thread`) stay without it.
- `start` keeps the token only when it matches `ACTION_TOKEN_SHAPE` (printable,
  at most 4,096 characters), the same constant the tool runtime checks, so a
  malformed token never switches the tool on.
- The agent never stores the token. `start` already copies only the public
  identity into `native_agents.requests.accepted`; the token now travels
  beside it in the in-memory launch input (`{ prompt, actionToken }`) and
  reaches `services(identity, signal, { actionToken })` for that segment.
  A resume (question button, `continue`) has no token, so its segment has no
  search. An agent restart loses it as well, which needs no handling: runs
  are never replayed.
- `nativeReadServices` offers `slack_search_messages` when the channel's
  Slack instance qualifies, its readiness reports `searchScope` (the bot
  token has `search:read.public`), and the run has a token. The call goes to
  the tool runtime's `/slack` route with `operation: 'searchMessages'`; the
  runtime already checks the token's shape, sends it in the request body only
  and redacts it from the output.
- Studio passes no token, so it keeps search off without its own override.
- No Slack app or settings change. `deploy/slack-app-settings.json` and the
  admin's `BOT_SCOPES` already request `assistant:write` and
  `search:read.public`. On the productive app the Agents feature is on and
  the bot token holds both scopes (`auth.test` and the app owner,
  2026-12-01), so it needs no reinstall. Slack documents the `action_token`
  on `app_mention` events of apps with the feature; the live check below
  confirms the productive app sends it.

## Work

- [x] Adapter: forward a mention's `action_token` as `actionToken`
- [x] Agent: carry the token in the launch input, pass it to the read binding,
      drop the `slackSearch: false` override
- [x] Read binding: offer and implement `slackSearchMessages`
- [x] Tests: adapter forwarding and unmentioned replies, binding with and without
      token and scope, T3 `application` asserts the token reaches the binding
      and stays out of the database and model input
- [x] Docs: [Slack tool](../docs/slack-tool.md#message-search)

## Verification

- Deterministic, branch `feat/slack-message-search` at `9e118cd` (on `main` `1ff0b85`), Windows 11 with
  T1 to T3 in a Linux container (`node:26.13.1-bookworm`):
  - T0: pass.
  - T1: pass except `coding-config` "explore with a read-only store", which
    also fails on `main` in a root container.
  - T2: pass.
  - T3 `application`: pass, 85 records.
  - T4 stub suite on the test instance: 7 of 8. `stub-cancel-control-stops-a-held-run`
    failed with `expected_answer_fact_missing`, as it has on `main` since 2026-11-27.
- Live, test instance in gateway mode, images from `9e118cd`:
  - T5 `answer-continuity`: pass.
  - Search on the test instance's Slack instance: readiness reports "message
    search: scope granted", but a mention from the harness sender offered no
    search. The sender posts with its app's bot token, and Slack attached no
    `action_token` to that mention. So the harness cannot exercise search, and no
    gateway scenario covers it.
  - **Blocked:** a search from a person's mention. Check it after deployment
    with one mention in the productive test channel.

## Rollout

Deploy adapter and agent from the same image. An adapter without this change
sends no token, so the agent offers no search; an agent without it ignores
the field.

## Open items

- [x] Confirm live that the productive app's mentions carry `action_token`:
      deployed `ecc7fac` on 2026-12-01 11:18 UTC; a person's mention in the
      productive test channel was answered after four searches that linked
      earlier Slack messages.

Follow-up runs reuse the requester's token since
[token reuse](slack-search-token-reuse.md), which replaces the rule that an
unmentioned reply never forwards a token.
