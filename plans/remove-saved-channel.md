# Remove a saved channel

Status: In progress

## Summary

An archived channel drops out of Slack discovery but remains in the admin's saved channel list. Let an admin remove that entry without unarchiving it.

## Decisions and approach

- One confirmed action on a saved row in **Workspace → Channels**, alongside Disable. Removing it also works while Slack is unavailable. A live channel that Slack still lists remains available to enable again.
- Use the existing audited configuration transaction. Remove this channel's settings, assignments, memory, configuration grants/sessions and outstanding receipts. Retain historical command outcomes, delivered receipts, audit, costs and feedback. Workspace defaults, trusted-sender policy and shared tools belong to the workspace.
- No Slack mutation, automatic archive detection, migration, bulk cleanup or new public API.

## Work

- [x] Add the scoped store operation, form and confirmation.
- [x] Exercise removal, isolation and rediscovery in the admin HTTP test.
- [ ] Qualify and release.

## Verification

- Admin HTTP tests: 47 passed. The removal case covers CSRF rejection, archived-row removal, scope, absence of Slack calls, stale links and rediscovery.
- T0 static checks and T2 root tests passed. Windows T1 hit filesystem and observability test failures; the complete T1 package suite passed on Linux. T3 application passed with 83 records (`artifacts/native/application/78ff03f5`).
- T4 stub: all 8 scenarios passed on the candidate tree based on `7fc58b05`. Evidence: `artifacts/native-live/suite-89978bbb-bebd-4bdb-abbe-78c994eaf751/summary.json` on the designated instance; gateway mode restored.
- No changes to the agent, adapter or inference path; no T5 scenario required.

## Rollout

Merge through the upstream PR and deploy the published image through the deployment repository. The release itself removes no channel.
