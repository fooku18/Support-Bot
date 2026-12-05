# Forward GOPRIVATE in the coding sandbox

Status: Human review

## Summary

The sandbox image has no Go toolchain. Go runs inside containers, where private module patterns keep matching paths out of public proxy and checksum requests. Dockerfile builds can use the patterns only in stages where `ARG GOPRIVATE` is in scope.

## Decisions and approach

Combine deployment and request patterns in command environments, keeping each pattern once. Pass `GOPRIVATE` by name to Docker containers and builds. Compose overrides forward it in service environments and build arguments independently, preserving repository-defined values in each.

## Work

- [x] Cover settings, command execution and Docker argument forwarding with regression tests.
- [x] Forward command patterns to containers, Docker builds and Compose services and builds. Document the Dockerfile prerequisite and repository precedence.

## Verification

- Regression baseline at `504390a83ba4552a761cdce083d3b2e2b77bb274`: all four new assertions failed with the implementation unchanged.
- Tested sandbox tree `ba3dd0840db6326fc9a34c3a44b64c358543a9e6`. The focused settings, command and shim tests passed (41/41). Lint, typecheck, Knip, formatting, the sandbox build and all 237 root tests passed.
- Workspace package tests passed (2,751 passed, including all 201 sandbox tests, and two admin tests skipped).
- The [T3 tools report](../artifacts/native/tools/22f29c74/summary.json) recorded 21 passing checks and the [T3 sandbox report](../artifacts/native/sandbox/ac9714ac/summary.json) recorded 34. The rebuilt sandbox image passed all 26 contract checks under runc. Docker on this host has no runsc runtime.
- Review regression baseline at `63f81b9`: five Compose tests and three sandbox tests failed before the forwarding changes.
- Updated `apps` tree `af49b265e7cdb2240ff344fb661123a507e5887b`: 205 sandbox tests, 38 focused Compose tests, 237 root tests, lint, typecheck, Knip and formatting passed. The runc image contract passed 26/26. The [T3 tools report](../artifacts/native/tools/3b1e4b72/summary.json) recorded 21 passes and the [T3 sandbox report](../artifacts/native/sandbox/e087083e/summary.json) recorded 34.
- After review, the full workspace package run passed with 2,756 tests passing and two admin tests skipped.
- Live acceptance is **BLOCKED** before release. It requires the designated test instance and Slack, both outside this work order.

## Rollout

An operator can merge after review and deploy the rebuilt agent and sandbox images.
