# Agent readiness cause

Status: Done

## Summary

The deployed agent fails `/readyz` now and then, and the log says only
`native ingress failed route=/readyz reason=Error`. `reason()` prints the error class, so the failing stage (storage,
admin configuration, channel memory, adapter authority) and its cause stay unknown. On 2026-11-30 the same window also
failed `/agents/start` with 503, so a mention got a late answer.

This change makes the next occurrence name its stage and cause. It does not change readiness behaviour.

## Decisions and approach

- Readiness wraps a failing check in a `ReadinessError` that carries the current `stage` and the original error as
  `cause`. `reason()` prints `stage=<stage> <Name>[:<code>] cause=<Name>[:<code>]`. Codes must match
  `^[A-Z0-9_]{2,32}$` and stages `^[a-z-]{1,40}$`, so no message text or user data reaches the log.
- The admin config pull reports why it was unavailable: `HTTP_<status>`, `TIMEOUT` (new reason `timeout`), `ABORTED`,
  or the fetch error code. `nativeConfiguration()` turns that into `CONFIG_<code>` on its error.
- Channel memory snapshot failures carry `HTTP_<status>` or `MEMORY_<code>`; the adapter authority call carries
  `HTTP_<status>`.
- Admin logs a 500 as `request failed path=<path> reason=<Name>[:<code>] cause=...` instead of only the error class.
  The path has no query string.

## Work

- [x] Stage and cause in the agent readiness failure line (`apps/agent/src/bootstrap/application.ts`,
      `application/agent-support.ts`).
- [x] Failure codes from the admin config pull, channel memory and adapter authority.
- [x] Admin 500 log line with path and cause code.
- [x] Tests: `server.test.ts` readiness log line, `coordinator-admin-sync.test.ts` codes, admin `app.test.ts` 500 log
      line without the message.
- [x] T0 (Windows, node 26.13.1): format, typecheck, lint, knip.
- [x] T1/T2 in the Linux container: all suites pass.
- [x] T3 `application` suite: 82 test records pass.
- [x] Deployed to staging 2026-11-30 14:17 UTC. The first failure logged
      `stage=readiness-configuration ReadinessError cause=Error:CONFIG_TIMEOUT`.

## Outcome

The admin config pull takes about 10 ms; the time went into DNS. In the staging pods about 1 in 400 cluster DNS
lookups over UDP stalled for exactly 5 s, glibc's resolver timeout, which is longer than the 1.5 s pull. The deployment
now sets `RES_OPTIONS=use-vc timeout:1 attempts:3` so glibc resolves over TCP: 0 stalls in 5,529 test lookups, and no
readiness failure in the first 30 minutes after the rollout. A Kubernetes deployment that sees
`CONFIG_TIMEOUT` readiness failures should check its DNS first.
