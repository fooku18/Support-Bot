# Answers of runs longer than 5 minutes

Status: In progress

## Summary

On 2026-12-02 a sandbox coding run in an alert thread resumed at 16:07:22 UTC
after the requester answered its plan question. At 16:12:22, exactly 300 s
later, the adapter logged `native presentation unavailable ... reason=TypeError;
retained state requires explicit status`. The run went on working, but its
answer was never posted. The requester had to mention the bot with `status`.

The adapter waits for a run's answer on `/agents/present`, which the agent
holds open until the run's segment ends. The call had a 900 s abort signal,
but undici's default `headersTimeout` of 300 s cut it first. Explore runs have
600 s and sandbox coding runs 3600 s, so every run longer than 5 minutes lost
its automatic answer.

## Decisions and approach

- The adapter's calls to the agent service use their own undici `Agent`
  without header and body timeouts (`createServiceDispatcher` in
  `outbound.ts`). Each call's abort signal is the only bound.
- The present call's bound is 65 minutes: the sandbox budget of 60 minutes
  plus 5 minutes for admission and delivery. The other calls keep 180 s.
- Shutdown is unchanged: `close()` still waits for presentations in flight,
  and the container's grace period ends a longer wait as before. A deployment
  drains first, so none is in flight then.

## Work

- [x] Test: with undici's timers driven past 300 s, a request through a
      default `Agent` fails with `UND_ERR_HEADERS_TIMEOUT` and one through the
      service dispatcher gets its late answer
      (`apps/slack/test/service-dispatcher.test.ts`).
- [x] The adapter's `transport` uses the service dispatcher.
- [x] The present bound covers the sandbox budget.

## Verification

- Deterministic: the new test fails with a default `Agent` as the service
  dispatcher and passes with the fix. T0–T2 passed.
- Live: BLOCKED until the image is deployed; then a run longer than 5 minutes
  must post its answer without a `status` mention.

## Rollout

Merge, then the deployment repo's digest-bump MR.

## Open items

- [ ] Deploy and record the live check.
