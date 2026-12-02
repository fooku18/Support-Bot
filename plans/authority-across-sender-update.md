# Adapter authority across a trusted-sender update

Status: In progress

## Summary

On 2026-12-02 at 14:23 UTC a run answering an Opsgenie alert in an answering
channel failed after 11 s with `native segment failed reason=Error:HTTP_503`,
and the requester got "No confirmed answer. Execution stopped or was
refused". At 14:23:52.98 the adapter had applied a settings change that only
touched the workspace's trusted bot senders (`installation updated ...
config_version=73`). 360 ms later the run's per-step authority check failed.

`InstallationRegistry.updateSender` replaces the installation object when the
trusted senders change, and keeps its Slack client. The adapter's authority
checks compared the installation they started with to the current one by
object identity, so every check in flight across such an update was refused
as "installation replaced", and the agent ended the run. The adapter also
turned the refusal into a bare 503 without logging why.

## Decisions and approach

- An installation counts as replaced when its Slack client changes. A new
  client comes only from a new setup (token or identity change, removal and
  re-add); a trusted-sender update keeps the client. `sameInstallation` in
  `installations.ts` holds that rule, and the three checks (`authority`, the
  message-read recheck, the input-file authority) use it.
- `authority` returns the current installation, so later calls see the
  current trusted senders.
- Revoking a trusted sender still ends its runs: the agent checks the
  accepted origin against its own settings snapshot on every authorization
  (`acceptedOriginAllowed`, `origin_revoked`) before it asks the adapter.
- The adapter logs a refused POST with its route and error summary before it
  answers 503. A JSON parse error logs only its name, since its message can
  quote the body. GET probes stay silent.

## Work

- [x] Test: a check across a trusted-sender update is admitted; one across a
      new Slack client is refused (`apps/slack/test/native-channel-commands.test.ts`).
- [x] `sameInstallation` in the three checks; `authority` returns the current installation.
- [x] Log adapter refusals.

## Verification

- Deterministic: the new test fails with the object comparison (503) and
  passes with `sameInstallation`. T0–T2 passed (`apps/slack` 268 tests, root
  164 tests); T3 `application` passed (82 records) on the first revision.
- Live: BLOCKED until the image is deployed; then a trusted-sender change in
  the admin UI during a running request must not end that request.

## Rollout

Merge, then the deployment repo's digest-bump MR.

## Open items

- [ ] Deploy and record the live check.
