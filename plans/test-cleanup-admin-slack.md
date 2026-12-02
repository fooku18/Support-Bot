# Test cleanup: admin and Slack

Status: Done

## Summary

The test review of 2026-12-01 (B141, six read-only reviewers over `origin/main` `4e56247`) found slow, flaky,
retired-feature, duplicate and change-detector tests. This plan covers its findings in `apps/admin` and `apps/slack`.
The other areas have their own plans: [sandbox](test-cleanup-sandbox.md), [agent](test-cleanup-agent.md),
[root T2](test-cleanup-root-t2.md) and [T3](test-cleanup-t3.md).

Scope: tests and their fixtures, plus one test seam in `apps/slack/src/slackclient.ts`. No behaviour change.

## Decisions and approach

- The operator approved every finding of the review. Each one was checked against the code first. A test is deleted
  only when another test still asserts what it proves, or when it only proves that a retired path stays deleted.
- `createSlackClient` takes `readRetryDelay` for the bounded read retries. It defaults to the same
  `node:timers/promises` `setTimeout` as before, so production waits are unchanged.
- `native-channel-commands.test.ts` is also changed by #97 (`feat/k8s-sandbox-b2`). The edit stays inside the
  receipt worker test, which #97 does not touch, and adds no import (the test loads the handler class
  dynamically). It should rebase without conflicts.
- The costs route test that counts a run's inference requests stays: `/internal/costs/requests` has no other test.

## Work

Section 1, flaky or slow:

- [x] `admin live.test.ts` "delivers a change notice within milliseconds ... (latency target)": deleted. Delivery and
      coalescing are proven by the feed test.
- [x] `slack slackclient.test.ts` "honors a definite read Retry-After ...": the 3 s of real waits are gone. The test
      records the injected waits (`[1000]` for the retried members read, two more for the exhausted replies read) and
      keeps every retry and no-retry case.
- [x] `slack native-channel-commands.test.ts` "starts and drains the retained durable receipt worker": the 1.1 s sleep
      is gone. The test now checks only the wiring (the worker claims at start, and `close` calls the handler's `stop`).
      A new fake-timer unit test in `channel-commands.test.ts` ("polls for receipts every second until stopped") proves
      that the worker stops polling.

Section 3, tests of the fake:

- [x] `create-settings-fixture.ts` no longer creates `run_limits` and `blocked_members` after the migrations that drop
      them. `settings-preservation.test.ts` no longer pins that they survive. `migrations.test.ts` covers both drops. The
      fixture still writes the retired document sections, so the reopen still recompiles once.

Section 4, retired-feature guards:

- [x] `app.test.ts`: the members, users and blocked-members 404s, the `/run-limits` API and form 404s, "Run limits",
      `runLimits` and `maxToolCalls` on the pages, the installation "no status key" check. "Opens a channel on its tools
      page, without people, tabs or a readiness card" is now "links each channel to its tools page", the positive link
      check. Its unused `post` helper, `csrf` and the `/workspaces` fetch that only scraped it went with it.
- [x] `settings-preservation.test.ts`: the `/threads*`, `/api/threads*` and `/assets/trace.js` 404s, the
      `/internal/observability/events` 404, "Run limits" on `/config`, and the two "recompiles a stored document whose
      only retired ... is ..." tests. The recompile itself is generic (`compileCandidate().changed`) and the preservation
      test still covers it.

Section 4, duplicates and stale tests:

- [x] `slack taskkey.test.ts`: deleted. `protocol-contract.test.ts` "vendors the canonical task key into the Slack
      adapter" (on `ddcac87`) checks that the copy ends with the canonical source. The agent's `protocol.test.ts` holds a
      superset of the vectors. Its header comment, which said both packages assert the vectors, now names the contract
      check.
- [x] `admin models.test.ts` "fails closed on malformed lists and a default outside the list": rewritten with JSON
      catalogs. Each case asserts the exact problem of the rule it targets: not JSON, reserved key, invalid key,
      duplicate key, default outside the list, a default without a list.
- [x] `admin compile.test.ts` "grants every member of an enabled channel": deleted, since "grants the people of a
      channel only in paired workspaces and enabled channels" covers it.
- [x] `admin store.test.ts` "drops old people tables without binding their rows": deleted. Its `channel_users` table
      moved into `migrations.test.ts` "drops the retired access columns and tables ...", which also checks after a
      reopen that its rows never reach the compiled policy.
- [x] `slack channel-commands.test.ts` "does not acknowledge or admit a task during a command service outage":
      deleted. `native-channel-commands.test.ts` "retains command-service failure for Slack redelivery ..." proves it at
      the real call site.
- [x] `admin app.test.ts` "signs admins in ... locks after failures": the lock tail is gone (the parallel login lock
      test covers it), and the title drops "locks after failures".
- [x] `admin app.test.ts` costs block: the ledger post test drops the retry dedupe (`costs.test.ts` "stores a batch
      once"). The validation test keeps one 400 and the body limits (`costs.test.ts` "refuses anything outside the
      bounded shapes" holds the field rules).
- [x] `slack native-startup.test.ts` "refuses gated coding and missing native settings": deleted, since the
      incomplete-configuration test covers it. The `beforeAll` loop that checked that files absent from `src/` were not
      bundled could not fail. It is gone, with the metafile it read. The empty-environment start moved into the
      remaining refusal test.

Section 5, change detectors:

- [x] `admin tool-kinds.test.ts`: the `CREDENTIAL_KINDS`, `CLI_RUNTIME_KINDS`, `MCP_KINDS`, `WEB_RUNTIME_KINDS`,
      `TOOL_KIND_CODES` and `kindNeedsProbe` (membership of `CLI_RUNTIME_KINDS`) lines are gone, along with the Cloudflare
      test that held only them. The instance and credential validation stays, and the remaining titles name what they
      validate.

## Verification

- Deterministic: `scripts/test.ps1` (lumi), T0 to T2 on Windows, on the branch head with this plan: typecheck, lint,
  knip and format pass; T1 admin 155 passed and 2 skipped (the T3 `settings` cases), agent 982, egress 61,
  model-stub 19, slack 228; T2 root 159. No Linux-only test is affected, so no container ran.
- T3: no settings migration changed, and the only production change is a test seam whose default is unchanged. CI on
  the PR ran T3 `application` and `tools` green on `8515ceb`
  ([run 46827312689](https://github.com/fooku18/Support-Bot/actions/runs/46827312689)), which covers the
  `slackclient.ts` seam.
- Live: does not apply (tests only).

## Rollout

Lands with the merge. Production deletions ship with the next image pin. Nothing to deploy separately.
