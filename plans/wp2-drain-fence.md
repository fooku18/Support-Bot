# WP2a bounded deploy drain

Status: Human review

## Summary

The wrapper needs to pause new admissions on the running pod while admitted work and delivery settle.

## Decisions and approach

Each acquisition generates a fresh epoch. The agent measures 900 seconds from acquisition or successful renewal using its monotonic clock. The lease lives only in the agent process. Admission, restart recovery and sandbox sweep scheduling consult the same gate. A sweep remains admitted through the watch and task completion callbacks.

The coordinator exempted handoffs from the fence gate so an already admitted planner can pass a confirmed plan to the coding model. Closing still blocks the handoff, and the drain waits for the coding run. Requester cancellation and `status` remain available while fenced. Either can start a one-shot notice after the idle sample, and replacement can interrupt its acknowledgment. The best-effort drain accepts that risk. If replacement interrupts delivery after the agent records the notice action but before it sends the notice, the requester can permanently miss it because a later presentation skips the recorded action. A cancellation receipt can also precede sandbox suspension. Graceful shutdown waits for that work, but an interrupted suspension can leave the sandbox running until lifecycle cleanup.

The [native answer API](../docs/native-answer.md#deploy-drain) documents the wrapper contract. Compose preflight and test-stack startup use a 90-second polling window for a sweep with three 30-second reads. An in-flight Docker status call uses its existing command timeout.

## Verification

- On base `504390a`, all three service regressions failed and the authenticated HTTP acquisition returned 404. Local evidence is retained at `artifacts/native/application/4383d1e3/boundary-shutdown.log`.
- On the implementation committed as `62800d24cfc1d3553cdcf9406459a0fa414cf11d`, the service tests passed with a synthetic monotonic clock and a held watch promise. The PostgreSQL application suite passed 93 records, including the authenticated lease lifecycle and admission refusals. Local evidence is retained at `artifacts/native/application/63a6b5f4/summary.json`.
- For `62800d2`, T0 passed (`typecheck:all`, `lint`, `knip`, `format:check`). T1 passed 2,752 tests with two existing admin PostgreSQL tests skipped. T2 passed all 237 root tests.
- Review follow-up on `62800d2`: the accepted-handoff case and both single-read Compose drains failed before the fix. With the fix committed as `24b84fdf815396c403232f5509c28a299a829414`, the coding run stays active under the fence. A test-only mutation reverting the handoff decision and recovery row checks to closing-only failed both targeted regressions. T0 passed. T1 passed 2,755 tests with the same two admin database skips. T2 passed 239 tests. T3 application passed 93 records (`artifacts/native/application/69a3abfd/summary.json`).
- Round 2 on `24b84fd` reproduced the fenced planner refusal and missing timeout counts. The tested implementation was committed as `a85518095a0d15dea629537253cf0728e84e9ab3`. Both fence orderings reach the coding run and keep idle false. The Compose timeout test uses a synthetic clock. T0 passed, T1 passed 2,755 tests with two existing skips, T2 passed 239 tests, and T3 application passed 93 records (`artifacts/native/application/51cfa657/summary.json`).
- GitHub CI also passed T0–T2 and T3 application and tools on the pushed head `a855180`. [CI run](https://github.com/fooku18/Support-Bot/actions/runs/47577852565)
- CodeRabbit follow-up on `e9dc328` reproduced a false idle sample when work settled after the notice query. The updated status projection keeps that poll busy so the next poll reads fresh receipts. T0 passed. T1 passed 2,756 tests with two existing skips. All 239 T2 tests passed. T3 application passed 93 records on agent tree `f8c33932dfe9cf3aa945393069b2295eb08cb7e1` (`artifacts/native/application/0aad1f33/summary.json`).
- Round 3 tested agent tree `42e7138d0a696f9437ce3d60a2d098418854ee96`. Removing the closing check after handoff acceptance caused a coding-phase service call and failed the new shutdown test. With the check in place, T0 passed, T1 passed 2,757 tests with two existing skips, T2 passed 239 tests, and T3 application passed 93 records (`artifacts/native/application/0bf9431e/summary.json`).
- Merged main `fe4ff113` (#163) into `8012eea8`. The held-sweep test verifies that initial fix admission and both retry generations return `busy/native_agent_fenced`. An unfenced retry still checks its predecessor under the ownership lock. All 121 focused fence, sandbox-service and CI-watch tests passed on agent tree `1897d4ea21e883fbc73135a24d1bd861b51ccf0f`. T0 passed, T1 passed 2,806 tests with two existing skips, T2 passed 240 tests, and T3 passed 94 application and 21 tools records. Local evidence is retained at `artifacts/native/application/88e31e0d/summary.json` and `artifacts/native/tools/1898b2c0/summary.json`.
- On `8c330516`, a fence acquired during the startup query blocked recovery even after release or expiry. Both cases failed before the fix. On agent tree `23cc5cc0f6747ebb284fe20fee63a387194e2ede`, the tests confirm that the five-minute retry and lease renewal keep recovery deferred and that reopening admission triggers one new scan. T0 passed, T1 passed 2,808 tests with two existing skips, T2 passed all 240 tests, and T3 application passed 94 records (`artifacts/native/application/7ee51064/summary.json`).
- T4 is BLOCKED because the designated test instance is excluded from this work order.
- Live acceptance is BLOCKED because the designated test instance is excluded from this work order.

## Rollout

First rollout is pending operator action. An authenticated acquisition returning 404 blocks the automated deploy. Use the [manual first rollout for an agent without a fence](../docs/production-recovery.md#manual-first-rollout-for-an-agent-without-a-fence). No rollout procedure has been executed for this PR. The wrapper can enable its drain job once the deployed agent serves the lease routes. Its final renewal leaves a bounded window before replacement. Operator review and rollout are pending.
