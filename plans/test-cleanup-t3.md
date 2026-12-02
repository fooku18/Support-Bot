# Test cleanup: T3 native integration suites

Status: Done

## Summary

The test review of 2026-12-01 (B141, lumi `notes/test-review-2026-12-01.md`) found T3 checks that test a fake role, a
suite that is a strict subset of another, duplicate steps, a sandbox-mode proxy the tools suite does not need, GitLab
reads pinned at lower tiers, exact log lines, wall-clock asserts and a port handed from one process to another. This
plan covers the T3 suites: `tests/integration/run-native.mjs`, the `mastra/*-vertical.ts` and `*-scenario.ts` files,
`tests/integration/sandbox-image/` and `native-image-vertical.ts`. Scope is tests and their docs; no product code
changes.

The cleanup is split by area: [sandbox](test-cleanup-sandbox.md), [agent](test-cleanup-agent.md),
[admin and Slack](test-cleanup-admin-slack.md), [root T2](test-cleanup-root-t2.md) and this plan.

## Decisions and approach

- The user approved every finding of the review in this area ("Make the fixes. Full send.").
- **Production role.** The `application` phases ran as `fixture_answer`, a role the vertical created with table-wide
  `UPDATE` on `native_agents`. Production (`native-store.ts`) grants `UPDATE` on single columns only, so a write to a
  forbidden column passed T3. `run-native.mjs` already provisions a real store with the `provision` and `upgrade`
  entrypoints; the phases now connect to it as `native_answer` with the runtime secret and the production
  `nativeStore`. The fixture role, its provisioning phase and its role checks are gone. No phase needed a setup write
  the runtime role may not make, so no owner connection was added to the phases.
- **`discovery` suite.** Its phases are the first three of `application`; the suite is removed and `application` is
  the default. Without it, every in-process run provisions through the real entrypoints.
- **Log lines and the footer.** The exact lines and the footer format are pinned in T1 (`presentation.test.ts`,
  `settings-change-delivery.test.ts`, `answer-footer.test.ts`). T3 now checks each expected event separately: a line
  that names the run, the event and its reason code. The footer check is anchored to the model label the run used
  (`*Synthetic Alt 2*` cannot match `*Synthetic Alt 2 Mid*`).
- **Negative checks after a close.** Instead of sleeping 100 or 150 ms before checking that `close()` has not returned,
  the vertical waits until `operations()` reports `accepting: false`, the point where the service drains its runs. The
  presentation race in `input-followup-redelivered-event-presents-the-answer` has no such hook (the presentation waits
  inside `result()`, which exposes nothing), so its 1.5 s window stays.
- **Adapter delivery.** With `revoked-delivery-and-late-ack-never-confirms` gone, a short
  `adapter-delivery-of-a-revoked-answer-is-withheld` keeps the wire mapping of a withheld delivery through
  `adapter.deliver`; an uncertain one already goes through it in
  `input-source-revoked-during-send-stays-uncertain-and-never-reposts`.
- **`docker stop` timing.** The contract test checked that stopping the sentinel took under 3 s. It now checks the
  sentinel's exit code after `docker stop`: 0 means it ended on `SIGTERM`, 137 that Docker had to kill it.
- **Image vertical ports.** Each phase runs in its own `--network none` container, so the vertical binds the
  application and adapter to the fixed ports 9879 and 9881 (outside the ephemeral range, like the existing 9877)
  instead of freeing a random port and handing it to the child. The configuration refuses port 0, and neither child
  reports its port, so binding 0 would need a product change.
- **In-flight PRs.** #97 changes `run-native.mjs`, `durable-answer-vertical.ts`, `contract.ts` and `docs/testing.md`.
  The edits here avoid its hunks, except two one-line overlaps: the `suites` array and the `--suite` default in
  `run-native.mjs` (#97 adds `sandbox` to the same line), and the `tools` row and the paragraph after the T3 suite
  table in `docs/testing.md` (#97 adds a `sandbox` row next to them). Both resolve by keeping both changes.

## Work

- [x] Section 3: run the `application` phases as the production `native_answer` role on the store `run-native.mjs`
      provisions; delete the `fixture_answer` role, `explicit-fresh-provision`, `restricted-role-without-ddl` and the
      `rolsuper` check; delete `legacy-retained-answer-rechecks-revoked-input-before-delivery` (it needed an `UPDATE`
      of `native_agents.actions` production forbids; `inputs-cold` already refuses delivery and inspection of a
      revoked input).
- [x] Section 4: drop the `discovery` suite (`run-native.mjs`, `docs/testing.md`, `docs/development.md`,
      `docs/native-answer.md`; CI never ran it).
- [x] Section 4: delete `revoked-delivery-and-late-ack-never-confirms` (withheld after revocation:
      `authorization-change-after-the-answer-withholds-it-visibly`; a revocation during the send stays uncertain and
      is not resent: `delivery-rechecks-authority-not-settings-before-send-and-after-ack`). Its adapter-level withheld
      assertion stays as `adapter-delivery-of-a-revoked-answer-is-withheld` (review of #110).
- [x] Section 4: merge `absent-assignment-hides-all-service-metadata` into
      `channel-assignment-applies-at-the-next-run-unassigned-then-restored`.
- [x] Remove the sandbox-mode egress container and its two checks from the `tools` suite (covered by
      `runtime-image.sh` and `apps/egress/test/proxy.test.ts`; #97's `sandbox` suite runs it with a real sandbox).
- [x] Drop the `get_project`, `list_projects`, `list_branches` and `list_merge_requests` reads from
      `native-tools-vertical.ts`; `get_repository_file` (text and binary) stays as the GitLab read. The upstream
      fixtures stay: `native-tools-upstream.test.ts` (root T2 area) still reads them.
- [x] T3 log lines and the answer footer: assert the run id and reason code, and the model label.
- [x] Replace the sleeps before the two negative close checks with the drain hook. The presentation race keeps its
      1.5 s window (review of #110).
- [x] `sandbox-image/contract.ts`: the sentinel's exit code instead of the `docker stop` duration.
- [x] `native-image-vertical.ts`: fixed ports instead of a freed port; delete the `!ok` check on the removed `/tasks`
      route (a retired-feature guard).

## Verification

- Deterministic, on the tree of `012728f` (tested before committing):
  - T0 to T2 with lumi `scripts/test.ps1`: `typecheck:all`, `lint` and `knip` pass; `format:check` failed on two
    files, passed after `prettier --write`; T1 admin 161 (2 skipped), agent 982, egress 61, model-stub 19, slack 234;
    T2 root 159. No Linux-only test is affected.
  - T3 in the lumi Linux container, images built from this tree with tag `local-t3`: `application` passed, 81 records,
    127 s; `tools` passed, 16 records, 16 s; `backup` passed, 18 records, 38 s.
  - `sandbox-image.sh --runtime runc --prebuilt support-agent/sandbox:local-t3`: 19 of 20 checks pass, among them
    "dockerd and the sentinel" with the new exit code check. "termination message: a failed reset ends the start"
    fails here because the driver runs in a container and binds a file from its own `/tmp`, which the Docker Desktop
    daemon cannot see; it does not touch the changed code. CI runs the script on a Linux host.
- Review round on #110 (anchored footer checks, one assertion per log event, the 1.5 s presentation window, the
  `inputAnswer` footer, `adapter-delivery-of-a-revoked-answer-is-withheld`): `scripts/test.ps1` all passed (same
  counts); T3 `application` passed, 82 records, 120 s.
- Live: does not apply (tests only).

## Rollout

Lands with the merge; production deletions ship with the next image pin; nothing to deploy separately.

## Open items

- [x] After the root T2 cleanup removed the fixture tests of `native-tools-upstream.test.ts`, the GitLab
      `list_projects`, `list_branches` and `list_merge_requests` routes in `native-tools-upstream.ts` had no reader;
      deleted in a follow-up PR. The `get_project` route stays: the `tools` vertical's credential and misroute checks
      call it.
- [x] After #97: `docs/sandbox.md` (contract step 6) and `apps/sandbox/README.md` (sentinel) still say the sentinel
      stops "within a second"; the lines sit in #97's hunks. Reword to "ends on `SIGTERM`" once it lands. Done in #97 after its sync with this cleanup.
