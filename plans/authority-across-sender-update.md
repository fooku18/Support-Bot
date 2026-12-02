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
  re-add); a trusted-sender update keeps the client. The three checks
  (`authority`, the message-read recheck, the input-file authority) compare
  `.slack` instead of the object.
- The adapter's request handler logs the route and the error message of a
  refusal before it answers 503.

## Work

- [x] Test: a check across a trusted-sender update is admitted; one across a
      new Slack client is refused (`apps/slack/test/native-channel-commands.test.ts`).
- [x] Compare the Slack client in the three checks.
- [x] Log adapter refusals.

## Verification

- Deterministic: T0–T2 (`scripts/test.ps1`), see the PR.
- Live: BLOCKED until the image is deployed; then a trusted-sender change in
  the admin UI during a running request must not end that request.

## Rollout

Merge, then the deployment repo's digest-bump MR.

## Open items

- [ ] Deploy and record the live check.
