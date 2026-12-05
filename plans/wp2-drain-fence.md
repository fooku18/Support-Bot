# WP2a bounded deploy drain

Status: Human review

## Summary

The wrapper needs to pause new admissions on the running pod while admitted work and delivery settle.

## Decisions and approach

Each acquisition generates a fresh epoch. The agent measures 900 seconds from acquisition or successful renewal using its monotonic clock. The lease lives only in the agent process. Admission, restart recovery and sandbox sweep scheduling consult the same gate. A sweep remains admitted through the watch and task completion callbacks.

The coordinator exempted handoffs from the fence gate so an already admitted planner can pass a confirmed plan to the coding model. Closing still blocks the handoff, and the drain waits for the coding run.

The [native answer API](../docs/native-answer.md#deploy-drain) documents the wrapper contract. Compose preflight and test-stack startup allow 90 seconds for a sweep with three 30-second reads to finish. Explicit long drains keep their existing deadline.

## Verification

- On base `504390a`, all three service regressions failed and the authenticated HTTP acquisition returned 404. Local evidence is retained at `artifacts/native/application/4383d1e3/boundary-shutdown.log`.
- On the WP2a patch, the service tests passed with a synthetic monotonic clock and a held watch promise. The PostgreSQL application suite passed 93 records, including the authenticated lease lifecycle and admission refusals. Local evidence is retained at `artifacts/native/application/63a6b5f4/summary.json`.
- T0 passed (`typecheck:all`, `lint`, `knip`, `format:check`). T1 passed 2,752 tests with two existing admin PostgreSQL tests skipped. T2 passed all 237 root tests.
- Review follow-up on `62800d2`: the accepted-handoff case and both single-read Compose drains failed before the fix. With the fix, the coding run stays active under the fence. A test-only mutation reverting the handoff decision and recovery row checks to closing-only failed both targeted regressions. T0 passed. T1 passed 2,755 tests with the same two admin database skips. T2 passed 239 tests. T3 application passed 93 records (`artifacts/native/application/69a3abfd/summary.json`).
- Round 2 on `24b84fd` reproduced the fenced planner refusal and missing timeout counts. Both fence orderings now reach the coding run and keep idle false. The Compose timeout test uses a synthetic clock. T0 passed, T1 passed 2,755 tests with two existing skips, T2 passed 239 tests, and T3 application passed 93 records (`artifacts/native/application/51cfa657/summary.json`).
- T4 is BLOCKED because the designated test instance is excluded from this work order.
- Live acceptance is BLOCKED because the designated test instance is excluded from this work order.

## Rollout

The first rollout requires the existing manual procedure. The wrapper can enable its drain job once the deployed agent serves the lease routes. Its final renewal leaves a bounded window before replacement. Operator review and rollout are pending.
