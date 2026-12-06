# Admin settings reads and CI fix retries

Status: Human review

## Summary

WP1 of the coding fixes plan (revision 9) addresses a settings outage during a CI fix, including an outage immediately after redeployment.

## Decisions and approach

Each settings read has a three-second deadline. Concurrent reads share the same request, body, retry sequence and apply. A caller can time out while the apply continues. Subsequent callers join that operation until the writer acknowledges it. Only transport failures, timeouts and HTTP 5xx responses qualify for retry.

A transient refusal before admission returns busy. Other settings errors propagate and the watch keeps its record for the next pass. During an admitted fix, a transient refusal marks the run even when a tool handles the error. The service persists that marker in the existing action store when execution ends. A marker write failure is logged and preserves the run outcome. The watch retries only an uncancelled, unpublished fix and rechecks the checkout for pending publication under the admission lock. A retry retains the repair attempt and adds `:r1` or `:r2` to the event ID. Existing watch files with an unsuffixed ID start at retry zero.

The current pipeline result takes precedence over settings retry exhaustion. A still-failed pipeline ends with `config-unavailable` after the final refusal. A different failed pipeline ends the watch. Any publication receipt from the fix blocks automatic retry because even a failed receipt can follow a successful push. The publisher records admission immediately before the first push, upload or merge-request write. A settings refusal before a remote change preserves the previous completed journal when the known branch head still matches it. This keeps a fix with no receipt eligible for retry. A definite stale MR refusal followed by a settings failure leaves an explicit publish possible. A settings failure after a successful push or upload leaves the receipt uncertain. An uncertain publication anywhere in the thread also blocks retry. When admitting a saved retry, the service derives its predecessor event ID and checks eligibility again under the same ownership lock used by cancellation. Under that lock, the checkout’s latest publication journal must still confirm the watched commit, branch and merge request. This catches a push by another run even if its MR update failed and GitLab still reports the older head.

## Work

- [x] Bound settings reads and classify failures.
- [x] Persist transient fix refusals and cap retries across restarts.
- [x] Exercise transport, admission and watch recovery with synthetic peers.

## Verification

The first seven regression cases failed on base `504390a` before implementation. Replaying all three final test files against that base produced 11 failures and 106 passes. Existing tests already covered invalid documents, unbacked 304 responses and failed applies.

The verified code and tests have Git tree `a1d7c768cc5e57344f175a9f3d6aef09808a1285` (before adding this plan).

- T0 passed with `npm run typecheck:all`, `npm run lint`, `npm run knip` and `npm run format:check`.
- T1 passed with `npm run test:packages` (2,760 passed, two skipped by the admin suite). An earlier run saw a synthetic Compose service return `502 no-pod`. That case passed in isolation and on the complete rerun.
- T2 passed with `npm test` (237 tests).
- T3 passed with `npm run test:native:integration -- --suite application` (92 records). Local evidence is retained on the verification host in this PR’s `wp1-admin-config-retry-07f2690c7f7d9524` worktree at `artifacts/native/application/a0a9af7e/summary.json`.

Review regression coverage includes a socket dropped during the response body, exact request counts for invalid documents, cancellation, marker write failure, restart before retry admission and an unpublished retry without a marker. The three focused files passed all 121 tests. On review tree `5dcbfac2a800f6477cc5e042da1584afcc5cf4dd` (before the plan update), all four T0 checks passed. T1 passed 2,764 tests with two admin tests skipped, T2 passed all 237 tests, and T3 application passed all 92 records. Local evidence is in `artifacts/native/application/d63fbe39/summary.json`.

On CodeRabbit review tree `be3769b92707235d5363befaa2274a1375569a28` (before the plan update), all 124 focused tests passed. A two-session PostgreSQL check using the runtime grants exercised both lock orders: a committed cancellation blocked predecessor eligibility, and an ownership transfer blocked a stale cancellation. All four T0 checks, 2,767 T1 tests (two admin tests skipped), 237 T2 tests and 92 T3 application records passed. T3 evidence is retained in the same verification worktree at `artifacts/native/application/a947fe5b/summary.json`.

The local T3 reports above are retained on the verification host under the same worktree. The corresponding hosted CI checks are also available for [the Fable review head](https://github.com/fooku18/Support-Bot/actions/runs/47577973458/job/145855619046) and [the first CodeRabbit review head](https://github.com/fooku18/Support-Bot/actions/runs/47580786269/job/145864507384).

On review tree `f088f202ce9f7daeeaefcfaee693e2665c9f6892` (before the plan update), three regressions failed before the fixes and all 118 tests in the affected files passed afterward. A PostgreSQL check using runtime grants passed both cancellation lock orders and four cases for the publication owner, task and receipt outcome. All four T0 checks passed. T1 passed 2,769 tests with two admin tests skipped, T2 passed all 237 tests, and T3 application passed all 92 records. Local T3 evidence is retained in the same worktree at `artifacts/native/application/858d53a8/summary.json`.

On review tree `2407af5cf86880675566fd3d79f4017c9920cc16` (before the plan update), the regression for another run's push followed by a failed MR update failed on the previous head. All 79 CI watch tests passed after the fix. All four T0 checks passed. T1 passed 2,770 tests with two admin tests skipped, T2 passed all 237 tests, and T3 application passed all 92 records. Local T3 evidence is retained in the same worktree at `artifacts/native/application/61d2850f/summary.json`.

On review tree `53421da37ce92e54ef2e75acfd3827bd02cf368f` (before the plan update), regressions for reusing a branch head and reconciling a lost push acknowledgement failed before the fix. All 50 focused tests and all four T0 checks passed. T1 passed 2,771 tests with two admin tests skipped, and T2 passed all 237 tests. T3 application passed 92 records and T3 tools passed 21 with images built from the checkout. The reports are retained in the same worktree at `artifacts/native/application/82bd9ddb/summary.json` and `artifacts/native/tools/83159184/summary.json`.

On review tree `2ad0d032d2668f70fc8d9ca188e078b0556345ef` (before the plan update), three regression assertions failed on the previous head. All 36 focused publication and storage tests passed after the fixes. All four T0 checks passed. T1 passed 2,773 tests with two admin tests skipped, and T2 passed all 237 tests. T3 application passed 92 records and T3 tools passed 21 with images built from the checkout. The reports are retained in the same worktree at `artifacts/native/application/8a8500b0/summary.json` and `artifacts/native/tools/ae5cca46/summary.json`.

Live acceptance is **BLOCKED**. T4 requires the designated test stack and T5 requires the designated gateway and Slack. This work order excludes stack access and Slack traffic.

## Rollout

The release owner runs [answer continuity](../tests/live/scenarios/answer-continuity.json) and, when its four test services are ready, [service tools](../tests/live/scenarios/service-tools.json). The first release includes [WP2a deploy drain](https://github.com/fooku18/Support-Bot/pull/161) and [WP10 Slack tables and onboarding](https://github.com/fooku18/Support-Bot/pull/162). WP3 follows with [coding model selection](https://github.com/fooku18/Support-Bot/pull/155) and [sandbox verification](https://github.com/fooku18/Support-Bot/pull/158). For rollback, check both disk reservations and resumable retry questions using the [recovery procedure](../docs/production-recovery.md#rolling-back-ci-fix-retries). Merge and deployment are pending.
