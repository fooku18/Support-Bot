# Test cleanup: agent

Status: Done

## Summary

The test review of 2026-12-01 found slow and flaky tests, dead production code kept alive by a test, tests that test
their fake, tautologies, retired-feature guards, duplicates and change detectors. This plan covers its findings in
`apps/agent`. The other areas are in [test-cleanup-sandbox](test-cleanup-sandbox.md),
[test-cleanup-admin-slack](test-cleanup-admin-slack.md), [test-cleanup-root-t2](test-cleanup-root-t2.md) and
[test-cleanup-t3](test-cleanup-t3.md).

Scope: the agent's tests, the seams they need (each default unchanged) and the deletion of
`src/mastra/agents/release-summary.ts`. Findings in files that open PRs #97 (`feat/k8s-sandbox-b2`) or #105
(`feat/prompt-v2`) change are made only where the edit stays clear of that PR's hunks; the rest waits for the PR.

## Decisions and approach

- A slow test gets a seam with today's value as its default, or fake timers when the timer is the test's own subject:
  - `createNativeCodeMode(reads, authorize, limits = CODE_MODE_LIMITS)`;
  - `fetchCliRuntimeReadiness(url, token, timeoutMs, retryMs = 1000)`, passed through `nativeReadServices`'
    `cli.readinessRetryMs`;
  - `createAdminConfigSync({ timeoutMs = 1500 })`;
  - `awaitMigrations(…, pollMs = 2000)` and `awaitNativeMigrations(…, pollMs)`; the admin's generated mirror
    `apps/admin/src/generated/migration-status.ts` is regenerated with `npm run generate:protocol`.
- `release-summary.ts` is deleted. Its test becomes `test/runtime/read-tool-discovery.test.ts` on `createNativeRuntime`
  with an inline read tool. Kept: `search_tools` discovery with and without Code Mode, and revocation at read: the
  inline tool authorizes each call as production read tools do, so a revoked read does not run (the read count stays
  at 1; checked: fails without the per-call check), and the run stops at the next provider dispatch before anything
  read reaches the provider. Memory and thread isolation are already in `answer.test.ts`. Nothing read `artifacts/native-handover/`.
- A deleted duplicate keeps its unique rows in the surviving test: the token-only CLI configuration in
  `coding-config.test.ts`, two forbidden variables and the full admitted-host environment in
  `cli-runtime-config.test.ts`, the unknown top-level field (now with a valid hash) in
  `coordinator-admin-document.test.ts`.
- Prompt wording pins: dropped where the file is untouched by #97 and #105 (`atlassian-operations.test.ts`; the
  untrusted-data boundary stays); deferred elsewhere.

## Work

Section 1, slow or flaky:

- [x] `runtime/code-mode.test.ts` infinite loop: 300 ms limit instead of 15 s; `TimeoutError` and one loose
      event-loop check (at least 3 ticks of a 20 ms interval).
- [x] `application/read-services-readiness.test.ts` unavailable runtime: retry delay 0, asserts the three attempts.
- [x] `configuration/coordinator-admin-sync.test.ts` timeout: 100 ms timeout against a peer that never answers.
- [x] `infrastructure/native-migrations.test.ts` wait: 1 ms poll interval.
- [x] `integrations/datadog-mcp-adapter.test.ts`: the abort test awaits the fake's call; the no-cancellation test
      uses fake timers (checked: fails when `clearTimeout` is removed).
- [x] `integrations/providers/ledger.test.ts` flush on close: fake intervals; asserts the timer count before and after
      close (checked: fails when `clearInterval` is removed).
- [x] `application/coding-config.test.ts`: the read-only store cases are reported as skipped as root (`it.for` with
      the context's `skip`; checked as root in the Linux container: 50 passed, 1 skipped). The condition matches the
      store path, so #97's sandbox read-only case is covered too.

Section 2, dead production code:

- [x] Delete `src/mastra/agents/release-summary.ts`; `handover.test.ts` → `read-tool-discovery.test.ts`.

Section 3, tests of the fake:

- [x] `integrations/helpers/gitlab.ts` `runtimeTraceAnswer` sends the real `get_job_trace` request through
      `sendGitlabRequest` over a chunked body, then the runtime's `redactTraceOutput`.

Section 4, deletions:

- [x] Tautologies: code-mode "uses the agreed limits"; progress "never renders provider-supplied strings";
      `runtime/usage.test.ts` (its only test); cli-runtime "derives the pre-probe GitLab state"; gitlab-operations
      contract v6 catalog (the negative list stays). The `support-agent/x` re-clone line in checkouts became its own
      test: re-cloning an existing checkout returns it without validating the ref.
- [x] Retired-feature guards: coordinator-admin-document `runLimits`; authorization-policy's three "removed" tests
      and "old schemas" → one table.
- [x] Duplicates: provider-search (one granted case and a model without `webSearch`); runtime-config incomplete CLI
      configuration; long-answer-delivery `longAnswerNotice(false)`; cli-runtime env test; datadog "times out a slow
      call" (the abort test asserts the same timeout); gitlab-operations "are model reads"; tool-runtime-readiness
      "takes the site binding solely from the runtime"; sandbox self-check: noProxy, DNS control, runtime URL proxy
      403, stub proxy 403, closed port (all in `probes.test.ts`); lifecycle access review (in `kube-client.test.ts`).
- [ ] Deferred to after #97: kube-client "authenticates health and workspace with the bearer token" and its move to
      `daemon-client.test.ts`. #97 changes a line inside that test and rewrites much of `daemon-client.test.ts`.

Section 5, change detectors:

- [ ] Deferred to after #97: `application/inspection.test.ts` "adds the coding receipts … only when coding is on"
      (presence instead of exact key order). #97 changes the same test.
- [x] `integrations/atlassian-operations.test.ts` wording pins dropped (file untouched by #97 and #105).
- [ ] Deferred to after #105 (and #97): `application/instructions.test.ts` phrase tests,
      `application/coding-off-snapshot.test.ts` prompt hashes, `runtime/explore-tools.test.ts` "adds the explore
      sentences only in explore mode", gitlab-operations description phrases.
- [x] Kept: `test/infrastructure/sandbox/fake-provider.ts` and its tests (#97 uses them).

## Verification

- Deterministic, on `a684fc9` (base `ddcac87`), `scripts/test.ps1` (lumi): T0 `typecheck:all`, `lint`, `knip` and
  `format:check` pass; T1 admin 161, agent 965, egress 61, model-stub 19, slack 234 pass; the affected Linux-only
  files (`coding-config`, `self-check`, 67 tests) pass in the Linux container. T2: 158 of 159 passed in the full
  run; `agent-config.test.ts` "blocks undrained production commands …" timed out at 30 s while other agents loaded
  the machine, and passed (10 of 10) when rerun alone. This change does not touch the hooks it tests.
- Timings of the section 1 tests: infinite loop 15 s → 0.3 s, unavailable tool runtime 2 s → 0.06 s, admin sync
  timeout 1.5 s → 0.1 s, migration wait 4 s → 3 ms, ledger and Datadog cancellation sleeps removed.
- T3 in the Linux container on `a684fc9`: `application` passed (86 records, 82 s), `settings` passed (2 records, 9 s),
  `tools` with images `local-agent` built from this checkout passed (22 records, 15 s).
- After the review fixes, on `883834d`: `scripts/test.ps1` passes in full (T0; T1 agent 966; T2 159 of 159; the
  affected Linux-only files). T3 was not rerun: the fixes change tests only.
- Live: does not apply (tests and test seams; every default is unchanged).

## Rollout

Lands with the merge; production deletions ship with the next image pin; nothing to deploy separately.

## Open items

- [ ] The deferred items above, once #97 and #105 are merged.
- [ ] Found while rewriting the handover test: under `createDurableAgent`, the agent-level
      `hooks.beforeToolCall`/`afterToolCall` of `createNativeAgent` were not called for a tool loaded through
      `ToolSearchProcessor`; the read tool ran after `beforeDispatch` had started to refuse. Production read tools
      authorize each call themselves, and the next provider dispatch refuses, so no exposure is known. Decide whether
      to rely on per-tool authorization and drop the hooks, or make them effective.
