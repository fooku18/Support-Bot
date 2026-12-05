# Admin settings reads and CI fix retries

Status: Human review

## Summary

WP1 of the coding fixes plan (revision 9) addresses a settings outage during a CI fix, including an outage immediately after redeployment.

## Decisions and approach

Each settings read has a three-second deadline. Concurrent reads share the same request, body, retry sequence and apply. A caller can time out while the apply continues. Subsequent callers join that operation until the writer acknowledges it. Only transport failures, timeouts and HTTP 5xx responses qualify for retry.

A transient refusal before admission returns busy. Other settings errors propagate and the watch keeps its record for the next pass. During an admitted fix, a transient refusal marks the run even when a tool handles the error. The service persists that marker in the existing action store when execution ends. A marker write failure is logged and preserves the run outcome. The watch retries only an uncancelled, unpublished fix and rechecks the checkout for pending publication under the admission lock. A retry retains the repair attempt and adds `:r1` or `:r2` to the event ID. Existing watch files with an unsuffixed ID start at retry zero.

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
- T3 passed with `npm run test:native:integration -- --suite application` (92 records). Local evidence is in `artifacts/native/application/a0a9af7e/summary.json`.

Review regression coverage includes a socket dropped during the response body, exact request counts for invalid documents, cancellation, marker write failure, restart before retry admission and an unpublished retry without a marker. The three focused files passed all 121 tests. On review tree `5dcbfac2a800f6477cc5e042da1584afcc5cf4dd` (before the plan update), all four T0 checks passed. T1 passed 2,764 tests with two admin tests skipped, T2 passed all 237 tests, and T3 application passed all 92 records. Local evidence is in `artifacts/native/application/d63fbe39/summary.json`.

Live acceptance is **BLOCKED**. T4 requires the designated test stack and T5 requires the designated gateway and Slack. This work order excludes stack access and Slack traffic.

## Rollout

The release owner runs the gateway scenarios that require no GitLab before releasing the agent image with WP2a and WP10, ahead of WP3. Merge and deployment are pending.
