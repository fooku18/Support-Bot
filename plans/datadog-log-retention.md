# Datadog log retention guard

Status: Done

## Summary

Datadog answers a log query whose window has expired with an empty result,
not an error. The agent cannot tell "nothing happened" from "the logs are
gone", so on questions about older incidents it queries empty windows several
times and then reports "no logs found". An offline evaluation case about a
4.5-month-old incident spent four Datadog calls this way.

Goal: the Datadog tool knows how far back each log index reaches, answers an
expired window without querying, and says when part of a window has expired.
Out of scope: the system prompt (already too detailed; nothing is added
there), APM spans, metrics and Cloudflare (Cloudflare already returns an
error text for windows older than its limit).

## Decisions and approach

- **Tool layer only.** The guard lives in the tool runtime's Datadog provider
  (`apps/agent/src/integrations/datadog/datadog-retention.ts`, called from
  `DatadogMcpProvider.call`). Its explanation travels in the tool result, not
  in the instructions.
- **Retention comes from the organisation's own configuration.** Datadog's
  MCP catalog has `list_datadog_log_indexes`, which returns each index's
  `num_retention_days`. The provider calls it with the instance's token before
  the first log query and caches the answer for an hour (ten minutes after a
  failure). No retention numbers are hard-coded.
- **Guarded tools:** `search_datadog_logs` and `analyze_datadog_logs`, the two
  catalog tools that query log events over `from`/`to`.
- **Which indexes count:** all indexes, unless the query names indexes
  exactly (no wildcard, all known), then only those. Matching a query to the
  index filters would be fragile, so the guard compares with the longest
  retention among the relevant indexes and never refuses data that still
  exists.
- **Fully expired window** (its end is older than every relevant index's
  retention): no upstream call. The result is `not_run`, refused
  `outside_retention`, with the retention per index and a pointer to sources
  with longer history (metrics, deployments, merge requests, tickets, chat).
- **Partly expired window** (its start is older than some index's retention):
  the query runs and its output starts with a `[log retention: …]` note naming
  the indexes that no longer cover the start.
- **Fail open:** a `storage_tier` other than `indexes` (Flex Logs, online
  archives), an unreadable `from`/`to`, a catalog without the index tool, or
  an index list that cannot be read or parsed leaves the query unchanged.
  Reading the index list needs the token scope `logs_read_config`.

## Work

- [x] `datadog-retention.ts`: time parsing (ISO 8601, Unix s/ms, `now-<n><unit>`), index list parsing, retention check
- [x] `DatadogMcpProvider.call`: index cache, refusal and note
- [x] Tests: `apps/agent/test/integrations/datadog-retention.test.ts`
- [x] `docs/datadog.md`: behaviour and the `logs_read_config` scope

## Verification

- Deterministic (branch rebased on `d6618d0`, after the review fixes, Linux
  container): T0 typecheck, lint, knip and format pass. T1: all workspaces
  pass except `coding-config.test.ts` "explore with a read-only store", which
  fails the same way on `main` `ecc7fac` (the container runs as root, which
  can write to a read-only store). T2: 9 of 9 files pass. T3 `tools` with
  images built from the branch: passed, 22 records. T4 and T5 do not apply
  (no stack, settings, intake or delivery change).
- Review: one cleanup pass and one code review. Fixed: refusal as `not_run`
  instead of a new adapter error category, the note's bytes reserved in the
  output bound, the index lookup on its own timeout (not the first caller's
  signal), the lookup time deducted from the query timeout, fail open above
  200 indexes, times without an offset read as UTC. Not changed: the note
  in front of the result would break JSON parsing of a JSON result, but
  Datadog's log tools answer in XML-like text (checked 2026-12-01).
- Real data: the parser and the check run on a real
  `list_datadog_log_indexes` answer (8 indexes, 3 to 30 days) and on the four
  log calls of the evaluation case: all four would have been answered
  `outside_retention` without a query; a `now-5d` query gets the note.
- Live (staging, 2026-12-01 13:54 UTC, upstream `1e21c01`): in the test
  channel, "Were there checkout errors in the production Datadog logs
  (service:checkout, status:error) on 15 July 2026 between 07:00 and 08:15
  UTC? … how many" got an answer in 24 s: both log calls (count and raw
  search) came back `outside_retention` without a query, and the answer said
  the logs for that window have expired (window ended 139 days ago, indexes
  keep 3 to 30 days), that an empty result would not mean zero, and named
  archives, metrics, tickets and chat as places to look. The staging token
  can read the index list.

## Rollout

Merged as `1e21c01` (#98). Deployed to staging 2026-12-01 13:46 UTC with
the deployment pin of `1e21c01`; no settings or schema change. Rollback: pin
`ecc7fac` again.

## Open items

- [x] Live check after deployment: an old-incident question in the test channel gets `outside_retention` instead of empty log results.
