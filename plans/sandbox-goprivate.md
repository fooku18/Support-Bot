# Forward GOPRIVATE in the coding sandbox

Status: Human review

## Summary

Go commands need the deployment's private module patterns to keep matching paths out of public module proxy and checksum requests.

## Decisions and approach

Read `GOPRIVATE` with the sandbox settings and copy a nonempty value into command environments. The Docker shim passes it by name on `run` and `create`. The patterns are deployment-specific.

## Work

- [x] Cover settings, command execution and Docker argument forwarding with regression tests.
- [x] Forward the setting at both boundaries and document it in the sandbox settings table.

## Verification

- Regression baseline at `504390a83ba4552a761cdce083d3b2e2b77bb274`: all four new assertions failed with the implementation unchanged.
- Tested sandbox tree `ba3dd0840db6326fc9a34c3a44b64c358543a9e6`. The focused settings, command and shim tests passed (41/41). Lint, typecheck, Knip, formatting, the sandbox build and all 237 root tests passed.
- Workspace package tests passed (2,751 passed, including all 201 sandbox tests, and two admin tests skipped).
- The [T3 tools report](../artifacts/native/tools/22f29c74/summary.json) recorded 21 passing checks and the [T3 sandbox report](../artifacts/native/sandbox/ac9714ac/summary.json) recorded 34. The rebuilt sandbox image passed all 26 contract checks under runc. Docker on this host has no runsc runtime.
- Live acceptance is **BLOCKED** before release. It requires the designated test instance and Slack, both outside this work order.

## Rollout

An operator can merge after review and deploy the rebuilt sandbox image.
