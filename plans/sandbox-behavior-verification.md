# Sandbox end-to-end verification and frontend recordings

Status: Human review

## Summary

A sandbox coding run proves its change with `verify` (the repository's
checks) and, for a visible change, with a screenshot or video the model
chooses. Nothing ties that evidence to the reported behaviour, to the
revisions it ran on or to the repositories the behaviour spans, and a
later edit doesn't invalidate it. A reviewer can't tell from the merge
request whether the defect was reproduced on the base and fixed by this
change.

Desired result:

- **Acceptance case.** Every confirmed plan names one observable case:
  its fixture, the participating services and checkouts, and the expected
  result. The sandbox runs it on the base revisions (baseline) and on the
  candidate. Each run records the tree digest of every checkout of the
  case, and any later edit invalidates it.
- **Recordings.** A frontend case scripts its browser flow and records it
  on both sides. The merge request shows the recordings labelled Before and
  After.
- **Exceptions.** When the comparison doesn't apply, the case gives the
  reason. A case whose service or fixture is missing is blocked, not
  skipped.
- **CI watch.** Every publication is watched. The sandbox stays running
  while any of the thread's merge requests has CI pending, running or
  repairable. Blockers (a manual job, a missing pipeline, exhausted
  repairs) are reported in Slack. After that the sandbox suspends normally
  when idle and keeps its workspace. A second merge request that is still
  pending keeps the pod running.

Scope: the agent's sandbox tools, publication, the daemon's media import,
the CI watch lifecycle, the instructions and the tests from unit to the live
scenarios. No production rollout was requested.

The early coding handoff, assessed as feasible in the same request, is
recorded in [coding-model.md](coding-model.md#early-route-before-the-plan).

## Decisions and approach

**The case is part of the plan.**

- `propose_plan` requires `acceptance` with these fields: `case`,
  `fixture`, `services`, `projects`, `expected`, `interface` (browser, api,
  worker, cli or library) and `comparison` (`applies`, or the reason it
  doesn't).
- The question shows the case under the plan, and the plan hash covers
  both. The confirmation records the case in `workspaces/<id>/acceptance.json`.
- A revised plan with the same case keeps its runs; another case starts
  over. A damaged record refuses publication instead of counting as no case.

**One tool, three phases.** The `acceptance` tool takes `baseline`,
`candidate` or `blocked`. It runs under the plan gate and the run's budget,
in a checkout of the case, and every checkout the case names must be
cloned.

- **Revisions.** Each run records the slug, project, base commit and tree
  digest of every participating checkout from the same post-command
  synchronization. The source digests must match the pre-command synchronization.
- **Baseline at base.** A baseline records whether every checkout was
  still unchanged against its base commit (`git status` of the mirror).
- **Baseline refused.** A case whose comparison doesn't apply refuses a
  baseline.
- **Blocked.** `blocked` records the reason and discards the previous candidate.
  A later run clears the blocker. Publication requires a fresh passing candidate
  after a blocker or the start of a candidate rerun.

**Publication enforces the candidate, and names the baseline.**

- Under the mirror lock, after the verify check, a checkout of the case
  needs a candidate that passed on the current digests of every checkout of
  the case. A backend-only edit in another repository of the case therefore
  invalidates it, whichever of the two is published.
- A blocked case, a missing or failed candidate, and a browser case with a
  base comparison but no After recording refuse before any GitLab call.
- A missing, passing, off-base or different-command baseline doesn't
  refuse: a baseline can't be taken once the code changed. Instead the bot
  section names it under "Acceptance exceptions", with "comparison not
  applicable" and its reason, and a missing Before recording.
- A checkout outside the case publishes with a note, and a thread without a
  case says so.

**Recordings come from the model's own flow.**

- The model scripts the browser steps (Playwright with `recordVideo`; the
  sandbox image has `playwright-core` in `/app/node_modules` and Chromium
  in `/ms-playwright`) with the same fixture and viewport on both sides.
- The flow writes the recording into the checkout's `.acceptance/`
  directory. Untracked files there never transfer, so the recording stays
  out of the mirror, the tree digest, the commit and the merge request.
  A path elsewhere is refused before anything runs.
- The daemon's `POST /v1/media/import` (protocol 3) reads the
  file through the file API (no link out of the checkout, at most 16 MiB),
  checks its first bytes (EBML or `ftyp`) and converts it from its start
  (no `-sseof`) for at most 120 s to the same H.264 MP4 as `record_video`.
  It keeps the result in `.media`.
- Publication attaches the baseline's and the candidate's recordings with
  the labels **Before (base revisions)** or **Before (modified checkout)**
  and **After (this change)**, next to the model's own media.

**Open item decided by default.** A human can't yet authorize a draft
merge request with a blocked case. A blocked case refuses publication, and
the model reports the blocker and keeps the case open.

**CI watch (the human's decision is final).** Delegated to a separate
branch (`t3/ci-watch-idle-lifecycle`, `4685df6`) and merged here:

- **Always on.** Monitoring is on whenever `CODING_PUBLISH=on`.
  `CI_FIX_MAX_ATTEMPTS` (0–10, default 0) is only the repair budget. With
  budget 0, a failed pipeline ends the watch with a `repair-off` report.
  `sandbox-publish-2` and `sandbox-publish-ci-2` merged into one policy.
- **No pipeline-wait suspension.** It is removed: the run-end suspend, the
  `suspend` hook, `wait()`, `suspendForPipeline` and the providers'
  `suspendUnlessBusy`.
- **Idle sweep.** The `kubernetes-pods` idle sweep and the start-up
  reconcile skip a workspace with watch records (`watch/*.json`,
  `*.pending`). That covers a pending or running pipeline, a fix waiting
  for admission, an active fix run and an end not yet reported.
  `holdWatched()` sets `lastStepAt` on every watched hot sandbox each
  sweep, so the idle TTL counts from the watch's end. It needs no
  in-memory state or schema change. A record older than 24 hours no longer
  holds the pod.
- **Blocker reports.** They name `task merge request !<iid> (<URL>)` and
  the blocker, say "A person must act: …", and still contain "The CI watch
  ends". `CI passed:` is unchanged.
- **Cancel.** A cancel still suspends.
- **Fix prompt.** The CI fix run's prompt now also asks for the acceptance
  candidate again when the thread's case covers the checkout.

**Policy versions.** The tool set changed, so the versions moved:
`sandbox-1` became `sandbox-2` and `sandbox-publish-3` became
`sandbox-publish-4`. The instructions hashes changed accordingly.

## Work

- [x] Daemon: `POST /v1/media/import` (`Media.recordingKind`,
      `importVideo`, `convert(…, 'start')`), `SANDBOX_SCRATCH_DIR` left out
      of transfers; tests in `apps/sandbox/test/media.test.ts` and
      `checkouts.test.ts`
- [x] Agent domain: `domain/sandbox/acceptance.ts` (record, description,
      verdict); `mirrorChanges`; `CheckoutManager.acceptance`; tests in
      `test/domain/sandbox/acceptance.test.ts`
- [x] Tools: required `acceptance` on `propose_plan`, the `acceptance`
      tool, the publication check and the labelled uploads; tests in
      `test/runtime/sandbox-tools.test.ts` and `sandbox-publish.test.ts`
- [x] Prompts: plan, sandbox and publication sections; CI fix prompt
- [x] CI lifecycle (delegated, merged): watch by default, no pipeline-wait
      suspend, idle sweep honours watches, blocker reports;
      `test/infrastructure/sandbox/watch-lifecycle.test.ts`
- [x] T3 `sandbox` vertical: every plan has a case, candidates before each
      in-case publication, and a routed thread recording a real Playwright
      flow Before and After, published with both labels and no
      `.acceptance` file in the commit
- [x] Live: `coding-publish` records a browser case Before and After
      (`publication.acceptance`), `coding-babysit` runs its candidate, and
      the driver checks the labelled recordings
- [x] Docs: `docs/sandbox.md`, `apps/sandbox/README.md`

## Verification

- Deterministic, on `fe1a77a9117e` (images) and `e5fb188` (the T3 vertical's
  two test fixes), local Linux host:
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`): pass.
  - T1 (`test:packages`): pass, after the pinned policy hashes moved
    (`sandbox-2`, `sandbox-publish-4`). The first run showed the three
    expected instruction diffs.
  - T2 (`npm test`): 236 of 236 pass, including the live driver's `route`
    step, the `routed` inspection flag and `publication.acceptance`.
  - T3 `application`: 91 records pass (`artifacts/native/application/bd938fad`).
  - T3 `sandbox`, images `support-agent/{runtime,sandbox}:fe1a77a9117e`:
    37 records pass (`artifacts/native/sandbox/d9ce6447`). They include every
    case and candidate in the earlier threads,
    `coding-model-an-early-route-hands-the-request-over-before-any-plan`,
    `coding-model-the-routed-run-records-the-browser-case-before-and-after-and-publishes-both`
    (a real Playwright flow in the sandbox, two imports converted by the
    daemon, both labelled in the MR, no `.acceptance` file in the commit)
    and `coding-model-a-route-a-restart-interrupted-starts-its-coding-run-on-recovery`.
    Three earlier runs failed on the new checks' own fixture: an anchored
    answer regex, the coder script lookup, and a base flow whose `goto` to a
    missing file raced `setContent`. All three were fixed in the test.
  - T4 (stub suite, `--switch-mode`, test instance
    `/home/jakob/support-agent-mcp-test`, `NATIVE_IMAGE_TAG` moved from
    `mcp-live-d253942` to `fe1a77a9117e`): **8 of 8 pass** on the second run.
    - First run (`artifacts/native-live/suite-ee6ca3ba-c46c-4773-9acb-89093938c783`):
      four scenarios passed. `stub-file-and-message-attachments-reach-the-model`
      timed out on its third step (`native_answer_timeout_no_retry`). Its run
      `77e0818d…` finished its model segment, but its Slack post came back
      uncertain (`native delivery uncertain … reason=Error`). That blocked the
      last three scenarios (`native_test_work_not_idle`) and the switch back.
    - Settled by the operator's decision: the uncertain receipt (operation
      `c2017515…`) was marked `withheld`, not replayed. `scripts/inspect.mjs`
      then reported idle with nothing ambiguous.
    - Second run (`artifacts/native-live/suite-fe5e507b-e67c-40b5-b3f7-ca05bac9d660`):
      four scenarios skipped as passed and unchanged, four passed, including
      the attachments scenario. The instance went back to gateway mode.
- After merging main (#150, final answers without text), on `0f5c305`
  (images `0f5c305cce04`), local Linux host:
  - Merge conflicts in `agent-service.ts`, the T3 vertical and `run.mjs`:
    `answerSteps` now takes the hand-off kind. A routing run without model
    text answers `ROUTED_REPLY` instead of a no-answer notice, and its forced
    step counts as neither the deadline nor the step limit.
  - T0, T1 and T2 (237 tests): pass.
  - T3 `application`: 92 records (`artifacts/native/application/5a842ecc`).
    T3 `sandbox`: 37 records (`artifacts/native/sandbox/48d8c037`). In the
    route check, the routing step now ends without text.
  - T4 on the test instance (`NATIVE_IMAGE_TAG=0f5c305cce04`): 9 of 9 pass,
    including main's `no-answer.json`
    (`artifacts/native-live/suite-6c0484e8-cdd8-45a2-9ab9-f87f8c60d217`).
    The instance is back in gateway mode, coding off.
- CI lifecycle branch (`4685df6`, delegated): T0–T2, T3 `application`
  (91 records, `artifacts/native/application/de0b1c4c`) and T3 `sandbox`
  (34 records, `artifacts/native/sandbox/50d70889`) passed.
- Live (T5): **BLOCKED**, on the test instance's tool instances.
  - `ADMIN_CODING_SECRET_TOKEN` was empty. With the operator's approval it was
    generated (`openssl rand -hex 32`) straight into `.env.testing`, without
    being printed.
  - `coding-handoff.json` then ran with `--switch-mode --gateway-ready`. It
    stopped before Slack with `ready_gitlab_instance_required`
    (`artifacts/native-live/a32319e6-21f2-4faa-a70c-edbc060617ff`).
  - All five coding scenarios listed under [Open items](#open-items) need a ready GitLab tool instance on
    `E2E_GITLAB_HOST` (`gitlab.com`). The settings service lists no tool
    instances at all, and the test channel has no assignment.
  - Only the operator may create a tool instance and enter its credential
    ([live-test-rules.md](../docs/live-test-rules.md)). It needs a test
    token that can read and write `E2E_GITLAB_PROJECT`.
  - The driver switched back to gateway mode, coding off. The instance is
    idle with nothing ambiguous.
  - `coding-publish.json` (browser Before and After), `coding-babysit.json`
    (it also needs a CI runner for the project), `coding-handoff.json`
    (the early route), `coding-rules.json` and `coding-sandbox.json` still
    need to pass on the combined pin.
  - The production `.env` is not on this host, so the "shares no Slack token
    or tool host with production" check could not be made here. The instance
    runs its own Slack app, separate from the other local instance's.

## Rollout

No production rollout requested. Ship #160 and #155 in the same release pin,
with the agent and sandbox images on the same tag.
The agent requires protocol 3 and replaces pods running the older protocol.
The sandbox execution policy hash changes again for `sandbox-2` and
`sandbox-publish-4` because the acceptance and early-route instructions and
the tool list change. A sandbox question still suspended at deployment is
withdrawn with `execution_policy_changed_start_fresh` when resumed. Before
deploying, run `node scripts/inspect.mjs --env-file .env` and read `waits`
(preflight passes with questions waiting and records only their count in the
drain marker). Deploy only when `waits` is empty and the drain has completed. See
[deployment and recovery](../docs/production-recovery.md).

## Open items

- [ ] Defer to #158’s follow-up on uncertain GitLab writes. If a GitLab write
      takes effect before the agent confirms its receipt, restart recovery
      drops the pending watch without reading GitLab. The publication then
      goes unwatched.

- [ ] Operator: create a GitLab tool instance on `gitlab.com` with a test
      token for `E2E_GITLAB_PROJECT` in the test instance's settings service.
      Then run T5 (`--scenario … --run --switch-mode --gateway-ready`)
      for `coding-handoff.json`, `coding-publish.json`, `coding-babysit.json`,
      `coding-rules.json` and `coding-sandbox.json`. The last two also exercise
      `propose_plan` with an acceptance case.
      Live acceptance stays BLOCKED until then.
- [ ] A human's authorization of a draft merge request with a blocked case
      (default for now: refuse and report).
- [ ] `plans/k8s-coding-sandbox.md` still describes the removed
      pipeline-wait suspend as history.

## CodeRabbit review of b37a6e2

- The routed request has room for its internal wrapper. Handoff admission
  rechecks cancellation under the task lock. Inspection exposes the routed
  run’s predecessor so the live budget can count both runs even after handoff.
- Acceptance validates the selected checkout first, refreshes the baseline
  mirrors and takes the participating revisions from the command’s synchronized
  result. A refused participant mirror blocks the case. The MR redacts the
  acceptance section and discloses a changed command location.
- Each recorded flow has to write its own output. Imported video conversion
  limits decoded pixels, threads and output size. The routing test fixture
  distinguishes support and coding model calls. A handoff on the final
  allowed step reports the handoff ending.
- A watch end refreshes the hot pod’s idle timestamp. The separate claim that
  unchanged watch and pending records keep a pod for 48 hours was incorrect:
  the Kubernetes provider already uses the 24-hour age bound in
  `pipelineWatched`. The longer backstop belongs to workspace retention.
- Review verification passed T0, T1 (2,792 passed, two skipped in admin)
  and T2 (237 tests). T3 passed tools (21
  records, `artifacts/native/tools/522189f4`), application (92 records,
  `artifacts/native/application/a12a37b8`) and sandbox (37 records,
  `artifacts/native/sandbox/50f79fd4`). Live acceptance remains BLOCKED.

## CodeRabbit review of 710fa56

- A new confirmation requires an acceptance record for its plan hash. An
  interrupted write blocks publication until a matching case is confirmed.
  Legacy confirmations still allow a missing case.
- Acceptance compares each participant's synchronized tree before and after
  the command. A changed source tree blocks publication until the case runs
  again. A mirror refusal preserves failed-command diagnostics for the next
  Docker store check.
- The import pixel limit covers the full supported 4096 × 4096 viewport.
  A synthetic square WebM converted to an MP4 of the same dimensions.
- The zero-repair watch guard is intentional. A pending receipt needs
  recovery and a saved CI outcome needs delivery. Allowing a later publication
  to replace either would lose the earlier publication's result.
- T0, T1 (2,796 passed, two skipped in admin) and T2 (237 root tests)
  passed. The three T3 suites passed tools (21
  records, `artifacts/native/tools/35bd71c8`), application (92 records,
  `artifacts/native/application/7bbbbb2f`) and sandbox (37 records,
  `artifacts/native/sandbox/a2094cb5`).

## CodeRabbit review of 8ea03b2

- Watch admission runs before the publisher can write its journal. A
  regression test published once, prepared a verified update, refused its
  watch admission and compared the retained journal with the prior record.
- Sandbox protocol 3 enforces the paired rollout before checkout transfer.
  Untracked recordings stay in the sandbox. An indexed change or deletion
  under the checkout's root `.acceptance/` refuses synchronization so the
  mirror keeps its previous files.
- T0, T1 (2,798 passed, two skipped in admin) and T2 (237 tests) passed.
  T3 passed tools (21 records,
  `artifacts/native/tools/8d553694`), application (92 records,
  `artifacts/native/application/8130ce99`) and sandbox (37 records,
  `artifacts/native/sandbox/89fa54e0`).

## CodeRabbit review of bb7c890

- Before publishing a participant from a running sandbox, synchronize every
  checkout in its acceptance case. A refused sync blocks publication and a
  changed digest makes the candidate stale. The sandbox guide explains why
  recordings need a real scratch directory and a path without symlinks.
- Retention cleans up saved and temporary route handoffs older than the
  six-hour recovery window, including in workspaces kept for other reasons.
- The daemon admits one recording import at a time. A disconnected client
  stops its converter or probe, releases the slot and loses the partial
  recording.
- Kept the agreed watch lifecycle. A saved terminal outcome holds the pod
  until reporting, subject to the 24-hour record-age bound. The report
  backstop does not extend that Kubernetes bound.
- T0, T1 (2,801 passed, two skipped in admin) and T2 (237 tests) passed. T3 passed tools (21 records,
  `artifacts/native/tools/3b50e8ac`), application (92 records,
  `artifacts/native/application/c4ada7a4`) and sandbox (37 records,
  `artifacts/native/sandbox/613f4dd7`).

## CodeRabbit review of 89f5ccf

- An off-base Before recording is labelled **Before (modified checkout)**.
  Its baseline summary identifies the measured tree digests. A missing or
  off-base baseline remains an exception the merge request discloses.
- Kept the agreed recording scope. A browser case with a base comparison
  requires After evidence. A case whose confirmed comparison does not apply
  gives its reason and still needs a passing candidate on the current trees.
- T0, T1 (2,802 passed, two skipped in admin) and T2 (237 tests) passed.
  T3 passed tools (21 records, `artifacts/native/tools/6f4e0ead`),
  application (92 records, `artifacts/native/application/8110a9b9`) and
  sandbox (37 records, `artifacts/native/sandbox/8b867ea9`).

## Fable review of 605ef7a

- Publication refuses when none of the confirmed projects can be resolved.
  A browser case without a base comparison can attach its recorded After
  evidence. A lost Before recording joins the other acceptance exceptions.
- A T3 sandbox check cancels a routing run after its tool call, observes
  handoff cleanup and verifies that recovery skips the cancelled route.
  A boundary test covers the routed admission limit with a full-size
  requester message and both model fields at their maximum.
- T0 and T1 passed (2,803 package tests, two skipped in admin). T2 passed
  all 237 root tests on the CI-pinned Node 26.13.1. T3 passed tools (21 records, `artifacts/native/tools/018cbd35`),
  application (92 records, `artifacts/native/application/03566c52`) and
  sandbox (38 records, `artifacts/native/sandbox/ddb045ea`).

## Fable review of 979b1db

- Cancellation during delivery of the routing reply is checked under the
  ownership-transfer lock. The T3 sandbox test cancels from the send stub
  and checks that the handoff is removed and no coding run is admitted.
- A missing optional After file is reported as an exception when the plan
  excludes a base comparison. A required After file still gates publication.
  A lost Before file is reported on its own or alongside an off-base exception.
- Cross-project recording attachments retain the existing rule for #155.
  The requester deferred the cross-project audience policy.
  Destination-specific text filtering is deferred: each participating MR
  gets the case-wide evidence text with only secrets redacted, so it may
  disclose another project’s details to its readers.
- T0 passed lint, typechecking, Knip and formatting. T1 passed 2,804
  package tests with two skipped in admin. T2 passed all 237 root tests.
  T3 passed application (92 records, `artifacts/native/application/61dd6ca3`),
  tools (21 records, `artifacts/native/tools/4a3aef55`) and sandbox
  (39 records, `artifacts/native/sandbox/03f57313`).

## Fable review of 11fd9a9

- T3 exercises an uncertain routing reply without cancellation. Admission
  logs `answer_delivery_unknown`, the delivery stays uncertain, the handoff
  remains available and no coding request is created.
- When a browser case has no base comparison and the candidate recorded no
  video, the merge request discloses the missing After recording. Publication
  is still permitted.
- T0 passed lint, typechecking, Knip and formatting. T1 passed 2,804 package
  tests with two skipped in admin. All 237 T2 tests passed. T3 passed
  application (92 records, `artifacts/native/application/55e4435c`), tools
  (21 records, `artifacts/native/tools/818454e2`) and sandbox (40 records,
  `artifacts/native/sandbox/57f6238a`).

## Integration with main at fe4ff113

- A watch keeps its sandbox hot while waiting for a pipeline. When a
  settings retry is pending, the watch preserves the retry for the same
  failed pipeline. Disabling automatic repair still produces a takeover
  notice when the pipeline fails.
- When a fix ends without a confirmed publication, its notice names the
  merge request and asks a person to check the branch and merge request.
- T0 passed. T1 passed 2,856 package tests with two skipped in admin.
  T2 passed all 238 root tests. T3 passed application (93 records,
  `artifacts/native/application/902edbaf`), tools (21 records,
  `artifacts/native/tools/eda7acaa`) and sandbox (40 records,
  `artifacts/native/sandbox/0cd394ba`).

## Fable review of the #163 integration

- One watch per checkout at the current publication head; a superseded head's pipeline gets no report of its own.

- When a failed pipeline changes or a settings retry is exhausted, the watch
  reports that reason before checking whether repair is off. All three new
  terminal reports identify the task merge request and include its URL.
- T4 is blocked for this verification because the designated test stack
  must remain untouched.
- T0 passed lint, typechecking, Knip and formatting. T2 passed all 238 root
  tests. T3 passed application (93 records, `artifacts/native/application/3df6367f`)
  and tools (21 records, `artifacts/native/tools/c1d835a0`). The first sandbox
  run observed the success report before the watch file was removed
  (`artifacts/native/sandbox/1ef1857e`). An unchanged rerun passed all 40
  sandbox records (`artifacts/native/sandbox/052f2938`).
- T1 passed 2,856 package tests with two skipped in admin. The focused
  CI-watch suite also passed all 83 tests.
- The settings-retry test checks the merge request URL in the terminal report.
  The sandbox documentation quotes the delivery-unknown report, including
  the URL and the request to check the pipeline. T0 and all 238 T2 tests
  passed. T3 passed application (93 records, `artifacts/native/application/367ffecb`),
  tools (21 records, `artifacts/native/tools/9895c1a3`) and sandbox
  (40 records, `artifacts/native/sandbox/ab8d6b17`).
  T1 passed 2,856 package tests with two skipped in admin.

## Fable review of the CI watch regressions

- The watch tests assert the full reports for an exhausted retry and a
  changed pipeline with repair off, and for an unpublished change found at
  admission. The sandbox test waits for both watch removal and the
  task-completion check after the success report.
- All 86 focused tests, T0 and all 238 T2 tests passed. T3 passed application
  (93 records, `artifacts/native/application/27ef8a92`), tools (21 records,
  `artifacts/native/tools/595fad03`) and sandbox (40 records,
  `artifacts/native/sandbox/c8685a8b`).
  T1 passed 2,859 package tests with two skipped in admin.

## Integration with main at 4c9cc8e

- Sandbox-service and drain-fence tests use the shared service fixture.
  The fixture retains the sandbox-2 policy and the separate coding-model
  configuration used by the fence tests.
- New requests, follow-ups, resumes and CI fix admissions enter through
  `accept()`. A plan or route handoff continuing an admitted run remains
  tracked while fenced. Closing blocks that handoff before the coding run
  starts. Restart recovery rechecks the fence before resuming each route returned by storage.
- A regression test acquired a fence during the route lookup and observed
  the recovery attempt before the fix. With the guard, both focused
  suites passed all 46 tests.
- T0 passed lint, typechecking, Knip and formatting. T2 passed all 240
  tests. T3 passed application (94 records, `artifacts/native/application/a3f9a16d`)
  and tools (21 records, `artifacts/native/tools/d8f17f42`). The sandbox
  process test saw the backend running before its startup log appeared
  (`artifacts/native/sandbox/d83000ef`). An unchanged rerun passed all 40
  sandbox records (`artifacts/native/sandbox/88b3b156`).
  T1 passed 2,879 package tests with two skipped in admin.
- After release of a fence acquired during route lookup, recovery resumes that
  route once. Both focused suites passed (46 tests), as did T0, T2 (240 tests)
  and T3 application (94 records, `artifacts/native/application/ba74fd50`)
  and tools (21 records, `artifacts/native/tools/357801e7`). The sandbox
  startup-log timing check failed once (`artifacts/native/sandbox/9f52d92a`);
  an unchanged rerun passed all 40 records (`artifacts/native/sandbox/e6292d8f`).
  T1 passed 2,879 package tests with two skipped in admin.

## Integration with repository rules at 0a74190

- Kept the publication mirror comparison alongside the committed-tree and
  bounded blob readers. The sandbox tools retain the acceptance and early
  routing paths plus the repository-rule hooks for clones, reads and writes.
- Repository rules add a paragraph to the sandbox instructions, and sandbox
  deployments allow 150 steps. In the policy snapshot, the instruction and
  execution hashes changed for sandbox-2 and sandbox-publish-4. The other
  three snapshot cases passed with their existing expectations.
- All 184 focused tests passed, including repository rules, context budgets,
  workspace reads, publication, acceptance and policy snapshots. T0 and all
  240 T2 tests passed. T3 passed application (94 records,
  `artifacts/native/application/23e14281`), tools (21 records,
  `artifacts/native/tools/26258a29`) and sandbox (40 records,
  `artifacts/native/sandbox/51ec06c3`).
  T1 passed 2,928 package tests with two skipped in admin.

## CodeRabbit review of 0473591

- The requester sees the complete acceptance case before confirming. An
  oversized question returns to the model for shortening. An unrelated
  checkout's MR only says that the checkout falls outside the case.
- Baseline status streams Git's NUL-delimited paths, keeps the requested
  sample, and honors cancellation. The live driver checks for two distinct
  receipt-backed MP4s.
- The scratch-directory transfer rule applies to untracked files created in
  the sandbox. A scratch file already in the mirror can be uploaded. The
  existing checkout test uploads such a file and verifies that its deletion
  causes synchronization to refuse.
- The acceptance tool deletes the requested video path before each command.
  The existing 24-hour pod-protection limit and 48-hour report retry window
  apply independently, as recorded in the review of bb7c890.
- T0 passed, T1 passed 2,933 package tests (two skipped in admin), and T2
  passed all 241 tests. T3 passed application (94 records,
  `artifacts/native/application/26ab755f`), tools (21 records,
  `artifacts/native/tools/267142f0`) and sandbox (40 records,
  `artifacts/native/sandbox/6a4c161a`). T5 remains BLOCKED on the
  prerequisites listed under Open items.

## Fable review of a1d5750

- A fresh binding publishes the verified mirror. Acceptance compares the candidate
  digests against the participating mirrors. A sandbox already started in the
  publishing run still synchronizes its participants first.
- The question limit applies before suspension. Previously suspended plans can
  still resume with their stored tool arguments.
- No live scenario combines early routing with a CI repair, so the driver
  retains its existing model checks.
- After a blocker, running a baseline alone cannot authorize publication with
  the earlier candidate. The regression test records a new passing candidate
  and verifies that publication is then allowed.
- T0 and all 240 T2 tests passed. T3 passed application (94 records,
  `artifacts/native/application/2411c7c3`), tools (21 records,
  `artifacts/native/tools/e895d82e`) and sandbox (40 records,
  `artifacts/native/sandbox/d013246b`).
- T1 passed 2,931 package tests with two existing admin skips. The first
  run on this tree encountered an occupied loopback port in the background
  process test. The complete suite passed on an unchanged rerun.
