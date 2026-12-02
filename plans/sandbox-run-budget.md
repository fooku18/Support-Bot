# Sandbox runs stopped at 10 minutes

Status: In progress

## Summary

On 2026-12-02 a sandbox coding run in an alert thread resumed at 16:07:22 UTC
to draft a change in `code/shop`. At 16:17:21 it failed with
`native segment failed run_id=ea865281-... reason=MastraTimeoutError` after
602 s, and the requester got the failure notice. Sandbox runs have a budget of
80 steps and 3600 s (`bootstrap/application.ts`), and the service's own
deadline and the run instructions use it.

`createNativeAgent` ignored the run's `timeoutMs` and passed a fixed 600000 to
`nativeAgentConfiguration`. That became Mastra's run-level budget
(`modelSettings.timeout.totalMs`), which ends every execution segment after
10 minutes, whatever the mode allows.

## Decisions and approach

- `timeoutMs` is a required field of `NativeAgentConfiguration`, validated
  with the other limits, so no caller can fall back to a fixed budget. The
  service already passed its limits; Studio spreads its own.
- Mastra's run budget is the run's budget, but never less than the 600 s
  one model call may take (`MODEL_CALL_TIMEOUT_MS`). Answer-only runs and
  Studio replays keep 600 s, explore keeps 600 s, sandbox runs get 3600 s.
- Each model call keeps its own 600 s deadline, so a stalled call in a
  sandbox run still fails after 10 minutes.

## Work

- [x] Test: the agent's default options carry the run's budget, at least
      600 s (`apps/agent/test/runtime/run-budget.test.ts`).
- [x] Pass `timeoutMs` through `NativeAgentConfiguration` and Studio.

## Verification

- Deterministic: the new test gets 600000 without the fix and 3600000 with
  it. T0–T2 passed (`apps/agent` 1106 tests); T3 `application` passed (82
  records).
- Live: BLOCKED until the image is deployed; then a sandbox run longer than
  10 minutes must go on to its answer.

## Rollout

Merge, then the deployment repo's digest-bump MR.

## Open items

- [ ] Deploy and record the live check.
