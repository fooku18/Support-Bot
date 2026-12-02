# Optional login for the admin UI

Status: Human review

## Summary

Let a deployment admit visitors to the settings UI without a local password.
Keep local login as the default. The operator wants to opt staging in.

## Decisions and approach

- One startup setting on the admin service: `ADMIN_UI_LOGIN_REQUIRED`, default
  `true`. Reject unknown values. The staging overlay sets it to `false`.
- Agreed scope: visitors can use the operational settings pages, including
  writes. Record their actions under a shared, explicitly anonymous audit
  identity. Keep account and API-token management out of anonymous sessions:
  otherwise visitors could create credentials that survive turning login back on.
- A tool connection binds a destination to a stored credential. Require local
  login to change connections; guests can still assign configured tools to channels.
- Keep HTTPS, per-browser CSRF protection, the live socket origin check, OAuth
  state, and the existing API and service credential checks. A passwordless
  browser session must not grant access once password login is required again.
- Reuse the central HTTP and socket session checks. No new identity provider,
  database migration, role editor, or configuration screen.

## Work

- [x] Agree on anonymous permissions for the staging ingress.
- [x] Implement and document the setting, browser flow and deployment wiring.
- [x] Verify both modes, CSRF, audit identity, API boundaries, and rollback.
- [ ] Release upstream, then pin the verified image and opt in only staging.

## Verification

- On the working tree based on `231096a`: admin suite 157 passed, 2 optional
  PostgreSQL tests skipped. Guest/rollback behavior is covered by the HTTP
  integration test. T0 passed; T1 passed on Linux (19 tests skipped); T2
  passed 191 tests. Final T3 application run passed 83 records
  (`application/cb1b0f39`).
- T4 stub: 7/8 passed, including channel settings. `cancel.json` failed with
  `expected_answer_fact_missing` (same signature previously recorded on main).
  Retained summary: `artifacts/native-live/suite-b1cfb3e0-e9d1-42ca-9ffd-2515f609e650/summary.json`.
  The driver restored gateway mode, the instance baseline was restored and its
  lock released. No gateway scenario needed for browser authentication.

## Rollout

Review the full image pin range before the staging merge. Follow the staging
drain and release procedure; verify access in a fresh browser without changing
productive settings. To restore local login, remove the override and redeploy.

## Open items

- Release blocked on T4 cancel scenario. Staging has not been changed.
