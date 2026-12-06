# Forward GOPRIVATE in the coding sandbox

Status: Human review

## Summary

The sandbox image has no Go toolchain. Go runs inside containers, where private module patterns keep matching paths out of public proxy and checksum requests. Dockerfile builds can use the patterns only in stages where `ARG GOPRIVATE` is in scope.

## Decisions and approach

Combine deployment and request patterns in command environments, keeping each pattern once. Pass `GOPRIVATE` by name to Docker containers and builds. The Compose startup pipeline fills missing service environment and build argument keys after Compose resolves the project.

The daemon writes an env file beside the Docker shim containing the bare name `GOPRIVATE`. Docker reads it ahead of caller-provided env files. When the command has a nonempty pattern, Compose resolves the project in the sandbox. A local jq filter adds defaults to missing service environment and build argument keys in that model. Startup consumes the model on stdin with the same project name and working directory. The resolved values stay in the local pipeline. The daemon stores one networking override, and teardown reads that file alone.

A deployment or request pattern takes precedence over a Docker image's baked-in `ENV GOPRIVATE`, for `docker run`, `docker create` and Compose services whose repository leaves the key unset. Callers can supply additional patterns through the command environment or override the default with a Docker env file or flag. A forwarded build argument likewise takes precedence over a Dockerfile's ARG default; a repository can supply its own build argument.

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
- CodeRabbit review at `85df9d8`: two real Compose cases and both Docker shim invocation tests failed before correcting env-file precedence. Afterward, Compose passed with the deployment value set and unset. Direct container runs confirmed that a repository value wins, an explicit empty stays empty, and a file without the key inherits the deployment pattern.
- Env-file fix (apps tree `82add7fc6aa74f88ae41e943cce120b5be8e3389`): lint, typecheck, Knip, formatting and 237 root tests passed. Workspace packages passed 2,758 tests with two admin tests skipped. The [T3 tools report](../artifacts/native/tools/512e0c2c/summary.json) recorded 21 passes, the [T3 sandbox report](../artifacts/native/sandbox/232336a6/summary.json) recorded 34 and the rebuilt sandbox passed all 26 runc contract checks.
- External inheritance and old-image compatibility (apps tree `e187c8138b09cfe9ee16c5492b3de8fe7213749d`): two real Compose cases failed on `85248d7`; all 41 focused Compose tests passed after the change. Static checks, 237 root tests and 2,759 package tests passed (two admin tests skipped). [T3 tools](../artifacts/native/tools/1b7d51cd/summary.json) passed 21 checks and [T3 sandbox](../artifacts/native/sandbox/41fd5b42/summary.json) passed 34.
- Per-file inheritance (apps tree `190995e077760fc631769f78d4d39c2e43d514eb`): two Compose cases failed on `ef42a79`; all 41 focused tests passed with the defaults file first. The rebuilt image’s Compose 5.8.1 preserved parent-only settings, child inheritance and the host fallback. Static checks, 237 root tests, 2,759 package tests (two admin skips), the [T3 tools suite](../artifacts/native/tools/7b05e56c/summary.json), the [T3 sandbox suite](../artifacts/native/sandbox/d7587f2d/summary.json) and all 26 runc contract checks passed.
- Tagged env-file replacement (apps tree `0f0de1ee97dffbaf1d442beb7abf88f18290e943`): the tagged fallback failed on `f5f944f`; all 41 focused Compose tests passed after resolving service environments before startup. The pinned Compose image confirmed tagged fallback, explicit and empty repository values, per-file inheritance and single-file teardown. Static checks, 237 root tests, 2,759 package tests (two admin skips), [T3 tools](../artifacts/native/tools/f0ecab34/summary.json), [T3 sandbox](../artifacts/native/sandbox/fac74df7/summary.json) and all 26 runc contract checks passed.
- Resolved build arguments (apps tree `627624af901b250bd1f93adee16f7498fc6de5a4`): both reset cases failed on `5405c3a8`. All 103 focused Compose and sandbox-tool tests passed after startup used the resolved model. The pinned Compose image preserved inherited and empty build args and interpolated keys; a real up/exec/down verified host forwarding, profile selection and a literal dollar. Static checks, 237 root tests, 2,759 package tests (two admin skips), [T3 tools](../artifacts/native/tools/32f0727b/summary.json), [T3 sandbox](../artifacts/native/sandbox/f843112f/summary.json) and the 26 runc contract checks passed.
- Fable round 2 (apps tree `9eedc86da2739118b9f15aa8760cc147593ff7f4`): both shim argv regressions failed before moving the env file. The image contract initially found that the minimal workload image lacked `printenv`. After adding the binary, `bash tests/integration/sandbox-image.sh --runtime runc support-agent/sandbox:wp2c-round2` passed 26/26, including the direct Docker and Compose service assertions for `contract.test`. The full package suite passed 2,757 tests with two admin tests skipped. All 101 focused agent tests, 205 sandbox tests, 237 root tests and T0 checks passed.
- T3 passed all six suites: [application](../artifacts/native/application/1b408255/summary.json) (92), [backup](../artifacts/native/backup/48988377/summary.json) (18), [telemetry](../artifacts/native/telemetry/f64a3e2a/summary.json) (8), [tools](../artifacts/native/tools/82dda011/summary.json) (21), [sandbox](../artifacts/native/sandbox/1ae0ff31/summary.json) (34) and [settings](../artifacts/native/settings/3422b0fc/summary.json) (2). The first concurrent run exhausted Docker's network pool in tools and hit an empty fixture request in application. Both passed on retry; the sandbox package reset test also passed on retry.
- Optional profile dependencies (apps tree `f8d319334acf3093316c1ceafc154142660818d9`): the new regression failed before the fix. All 39 focused Compose tests passed after it. Pinned Compose 5.8.1 preserved an active optional dependency, omitted an inactive one and forwarded `contract.test`. Lint, typecheck, Knip, formatting, 237 root tests, 2,757 package tests (two skipped) and 26 runc contract checks passed. T3 passed [application](../artifacts/native/application/ed8ec7d4/summary.json) (92), [settings](../artifacts/native/settings/06ea71eb/summary.json) (2), [backup](../artifacts/native/backup/e7274b36/summary.json) (18), [telemetry](../artifacts/native/telemetry/3cffb3af/summary.json) (8), [tools](../artifacts/native/tools/bf072607/summary.json) (21) and [sandbox](../artifacts/native/sandbox/fffbf469/summary.json) (34).
- Custom rerun guidance (apps tree `37f462ad26265aac021a205a767932fa6d6c6ab9`): both new assertions failed on `9adf7543`. The output and generated header now direct callers to pass the extra file through `compose_up`, keeping the displayed command concise. T0, 237 root tests, 2,757 package tests (two skipped) and all 26 runc contract checks passed. T3 passed [application](../artifacts/native/application/0f874e94/summary.json), [tools](../artifacts/native/tools/45783934/summary.json), [sandbox](../artifacts/native/sandbox/9b7a0a3a/summary.json), [settings](../artifacts/native/settings/876da70b/summary.json), [backup](../artifacts/native/backup/e26399ef/summary.json) and [telemetry](../artifacts/native/telemetry/d285592b/summary.json).
- Documentation review on `70748004`: checked both file orders with `docker compose config --format json`. The generated file last produced `NX_NATIVE_COMMAND_RUNNER=false`; the custom file last produced `true`. Neither direct command populated the service’s missing `GOPRIVATE` from the process environment. The command guide now covers both paths and links to the existing image verification procedure.
- Manual override review (apps tree `bda6c47e1d597f1ab5d43b3db38d188d726f07bd`): Compose rejected a repository network reapplied after the generated host override. A separate final file containing only the setting change preserved host networking and applied the requested value. The tool output regression failed on `796f5759` and passed with the direct-command notice. T0, 237 root tests, 2,757 package tests (two skipped) and 26 runc contract checks passed. The contract build first failed from a symlinked build context, then passed from the checkout. T3 passed [application](../artifacts/native/application/dfecfaee/summary.json), [settings](../artifacts/native/settings/1228f9f6/summary.json), [backup](../artifacts/native/backup/d7cc0118/summary.json), [telemetry](../artifacts/native/telemetry/32dc6562/summary.json), [tools](../artifacts/native/tools/de4cfa00/summary.json) and [sandbox](../artifacts/native/sandbox/019b652f/summary.json).
- Live acceptance is **BLOCKED** before release. It requires the designated test instance and Slack, both outside this work order.

### Reproduce the container checks

Commit `85248d7180d47b13b007e2fa956149e20774c4fb` contains the sandbox sources used to build the tested image, ID `sha256:405a84e5ab2b321c9366a3a11b69ff3990020b0e40bd93700889a7e98026e4ab`. From that revision, run the following in the checkout. The three output lines are `repo.test`, an empty line and `deployment.test`.

```sh
docker build -f deploy/Dockerfile --target sandbox -t support-agent/sandbox:wp2c-check .
for fixture in repo empty unrelated; do
  GOPRIVATE=deployment.test docker run --rm --entrypoint /usr/bin/printenv \
    --env-file deploy/sandbox/goprivate.env \
    --env-file "apps/agent/test/domain/sandbox/fixtures/compose/private-modules/$fixture.env" \
    support-agent/sandbox:wp2c-check GOPRIVATE
done
```

## Rollout

An operator deploys the rebuilt sandbox image first. For Kubernetes, update the pod template to its immutable image digest, drain active work, and let the provider suspend old hot workspaces while retaining their claims. Resume on the new template and verify each pod's image ID before using the updated agent. For the static provider, drain work and recreate the sandbox with the new image and its existing workspace volume. See [sandbox lifecycle](../docs/sandbox.md) and [deployment and recovery](../docs/production-recovery.md).

Compose startup uses Bash, jq and the Compose CLI already present in the sandbox. During rollout, an adopted old pod can load and tear down an existing stack. The rebuilt sandbox supplies command patterns and the updated Docker shim.
