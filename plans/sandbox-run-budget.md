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

- `createNativeAgent` takes the run's `timeoutMs`. The service already passes
  its limits; Studio now passes its own. Callers without a budget keep 600000.
- Answer-only runs (300 s) and explore runs (600 s) now get a Mastra budget
  equal to the service deadline, as explore already had.

## Work

- [x] Test: the agent's default options carry the run's budget
      (`apps/agent/test/runtime/run-budget.test.ts`).
- [x] Pass `timeoutMs` through `createNativeAgent` and Studio.

## Verification

- Deterministic: the new test gets 600000 without the fix and 3600000 with
  it.
- Live: BLOCKED until the image is deployed; then a sandbox run longer than
  10 minutes must go on to its answer.

## Rollout

Merge, then the deployment repo's digest-bump MR.

## Open items

- [ ] Deploy and record the live check.
