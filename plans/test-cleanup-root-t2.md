# Test cleanup: root T2 tests

Status: Done

## Summary

The test review of 2026-12-01 found dead production code, tests of fakes, retired-feature guards, duplicates and change
detectors across the suites. This plan covers the root T2 tests (`vitest.config.ts`: `tests/integration/*.test.ts` and
`tests/integration/mastra/{native-dependencies,native-tools-upstream}.test.ts`) and the dead code found through them.
The T3 suites (`run-native.mjs`, `mastra/*-vertical.ts`, `*-scenario.ts`, `sandbox-image/`) are
[test-cleanup-t3](test-cleanup-t3.md). The other areas: [test-cleanup-sandbox](test-cleanup-sandbox.md),
[test-cleanup-agent](test-cleanup-agent.md), [test-cleanup-admin-slack](test-cleanup-admin-slack.md).

The operator approved every finding, including the production deletions.

## Decisions and approach

- Each finding was checked against the code first. Where a deleted test was the only proof of a behaviour, the
  behaviour stays tested: the refusals of an unknown scenario `mode`, `model` and suite keep a neutral invalid value
  instead of the retired names (`claude-code`, `mock`), and one unknown key stays at scenario and at step level.
- The deploy guard knows only `native-answer`, `native-postgres` and `adapter`, so every guarded target needs a native
  drain receipt (`runtime: native-answer`). The 17 `runner` fixtures are rewritten against those services, each keeping
  its parsing path (value options, `--scale`, `cd`, container names, the test-instance bypass).
- `stubReply` sends the thread to the model stub's own `respond()` as Messages content blocks, as the agent does. With
  string content the stub's recall also searches the directive itself, so blocks are what the real path sends.
- Exact codes: every bare `.toThrow()` loop in `native-live.test.ts` is a `[mutation, code]` table matched with
  `^code$`. The gateway `discovery: false` case failed on the missing gate fields; it now carries them and a
  `discovery: true` control passes.
- In-flight PRs: #97 changes `knip.json`, `native-deployment.test.ts` and `native-live.test.ts` only in other hunks
  (one `knip.json` line elsewhere, appended tests), and #105 none of these files, so nothing is deferred.
- T3 `tools` is not needed for the tool-runtime build change: with the old and the new `build.mjs`,
  `cli-runtime-service.js` and `config-check.js` are byte-identical; only the four `dist/qualification/*` bundles are
  gone.

## Work

- [x] Delete `tests/integration/tools/{datadog,cloudflare}-qualification.mjs`, their `knip.json` entry and their
      `apps/tool-runtime/scripts/build.mjs` entries.
- [x] Drop the `:ctest` branch of `deploy/docker/docker-gc.sh` and its tests; the header no longer claims that
      `test:stack:up` runs the same prune (it does not).
- [x] Drop the `runner` branch of `.agents/hooks/deploy-guard.mjs`; rewrite the `runner` cases of
      `tests/fixtures/hook-commands.json` and the nested-directory marker test.
- [x] `native-live.test.ts`: `stubReply` uses the real `respond`.
- [x] `native-tools-upstream.test.ts`: delete the GitLab/Slack fixture, GitLab list/file and Datadog MCP list tests;
      credential recording and the leak scanner stay.
- [x] `native-dependencies.test.ts`: delete "removes retired package source roots…", the legacy graph patterns (the
      isolated-vm rule and the Studio block stay) and the Dockerfile COPY line pins.
- [x] `native-deployment.test.ts`: delete "rejects old flags" and the legacy-absence pins; "refuses legacy and
      synthetic settings" stays.
- [x] `native-live.test.ts`: drop the retired-value refusals (`claude-code`, `publications`, `exports`, `channelTools`,
      `beforeRunId`, `mock`), run the shipped message lifecycle scenario inside the inline lifecycle test, delete the
      lock-held block that the E-01 test covers.
- [x] `native-live.test.ts`: the mode-switch tests assert the `down`/`up` sequence, that each down stops the adapter
      first and that leaving stub mode stops the stub, not the full `compose stop` lists; `restoreByHand.unassign`
      derives from `TOOL_KINDS`.
- [x] `native-live.test.ts`: exact codes for the Slack client checks and all mutation loops.
- [x] `native-deployment.test.ts`: the base compose test and the page reader overlay test keep network, capability
      and secret-scope invariants without literal pins: the adapter targets native-answer, native-upgrade runs `upgrade`
      after a healthy native-postgres, the stub has its `/healthz` check, and the page reader's model and key file use
      the required `${...:?...}` form.
- [x] `publish-images.test.ts`: delete "only reports the Trivy scan" and the sandbox image path pin; the first
      promotion asserts record content and tag outcome instead of the buildx argv and git call sequence.
- [x] Review round: the lock-held block's two refusals with zero stack commands stay covered by the E-01 test
      (`inCodingMode` for `off`/`explore`, `inModelMode` for `gateway`/`stub`); `exactly()` escapes the code;
      `agent-config.test.ts` removes the drain receipts its native receipt test writes.
- [x] Systemd units: drop the timer schedule values from the docker-gc and admin-backup tests; the service wiring,
      `After=docker.service` and the ExecStop ordering stay.

## Verification

- Deterministic, branch `test/cleanup-root-t2` on `ddcac87`:
  - `scripts/test.ps1 -Source <worktree>` at `596658b` and again after the review fixes at `ad2cf2a`: T0
    clean; T1 admin 161 (2 skipped), agent 982, egress 61, model-stub 19, slack 234 passed; T2 root 151 passed on
    Windows; the Linux-only `admin-backup-script.test.ts` 11 passed in a Linux container. All passed.
  - `npm run build --workspace @support-agent/tool-runtime`: `dist/` holds `cli-runtime-service.js` and
    `config-check.js`, both byte-identical to the build with `main`'s script.
  - Root T2 before the change: 159 passed; after: 151 passed (8 tests deleted).
- Live: not applicable; no runtime behaviour changes.

## Rollout

Lands with the merge; production deletions ship with the next image pin; nothing to deploy separately.

## Open items

- `deploy/docker/docker-gc.sh` and `support-agent-docker-gc.service` point to a "Docker disk cleanup" section of
  `docs/production-recovery.md` that does not exist.
