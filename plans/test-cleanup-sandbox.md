# Test cleanup: sandbox, tree-transfer, egress

Status: Done

## Summary

The test review of 2026-12-01 (six read-only reviewers over every test file at `4e56247`) found flaky and slow
tests, dead production code kept alive by its tests, duplicates, tautologies and change detectors. The user approved
every finding. The work is split by area, one plan and one pull request each:

- [test-cleanup-sandbox](test-cleanup-sandbox.md) (this plan): `apps/sandbox`, `apps/tree-transfer`, `apps/egress`,
  `apps/model-stub`
- [test-cleanup-agent](test-cleanup-agent.md)
- [test-cleanup-admin-slack](test-cleanup-admin-slack.md)
- [test-cleanup-root-t2](test-cleanup-root-t2.md)
- [test-cleanup-t3](test-cleanup-t3.md)

Scope here: the tests of these workspaces and the egress inbound relay, which nothing configures. `apps/model-stub` had
no finding. Open PR #97 (`feat/k8s-sandbox-b2`) changes many of the same files; every change here is a small edit to
code #97 does not touch, and the branch merges with #97 and #105 without conflicts (`git merge-tree`).

## Decisions and approach

- **leaveChild race (B140):** already fixed by #104 (`fc80d59`): the TERM-ignoring child writes its pid after its trap
  and the leader exits only then. That fix was verified under CPU stress, so it stays; the trap-in-the-leader form the
  review proposed would fix the same race. What remained: the `< 2_000` wall-clock check (`timedOut: false` already
  proves the leader's exit, not the 5 s deadline, ended the command) and the 3 s grace. The grace stays 3 s: at 1.5 s
  `leaveChild`'s own checks (leader gone, 500 ms wait, alive check, status call) left about 0.9 s before the KILL,
  too little on a loaded runner (review of #112).
- **Long walk:** the 34 s test (40,000 files, millisecond thresholds on a 1 ms ticker) is replaced by a test of 200
  cached files with `performance.now` advancing 10 ms per call, so the walk's `Pacer` uses up its slice at every step.
  An `lstatSync` spy records an event-loop turn counter at each stat: they must differ. With the Pacer disabled every
  stat sees the same turn (checked). No production seam was needed (`Pacer` already takes `sliceMs`). The request
  bound itself stays proven in `workspace.test.ts`.
- **Sentinel backoff:** the gaps were measured by polling the log every 5 ms, so a late poll shrank a gap. The test
  now passes its own logger and takes the time as each failure is logged; the daemon cannot log a retry before
  `retryAt`, so the gap check is deterministic.
- **Workspace bound:** the slow-walk test runs on fake `setTimeout`/`Date` with `statfs` stubbed, so it asserts exact
  fake durations (100 ms, 0 ms) instead of wall-clock ceilings.
- **Egress relay:** `forward.ts`, its wiring, tests, the sandbox-mode `EGRESS_FORWARDS` refusal and its docs are
  deleted. `tests/integration/helpers/child-port.ts` served only `forward.test.ts`, so it and its test in
  `apps/slack` are deleted too; knip stays clean.
- **Duplicates:** before deleting a duplicate, the surviving test takes over what only the duplicate asserted (see
  Work).

## Work

Section 1 (flaky or slow):

- [x] `processes.test.ts`: leaveChild race already fixed by #104 (obsolete); dropped the `< 2_000` check; the 3 s
      grace stays (see Decisions).
- [x] `checkouts.test.ts` "answers workspace requests within the bound while a walk stats thousands of cached files":
      replaced by "gives the event loop a turn between the cached files it stats".
- [x] `sentinel.test.ts` backoff gaps: timestamps taken by the test's logger.
- [x] `workspace.test.ts` "answer within the bound while a slow walk runs …": fake timers.
- [x] `apps/egress/test/proxy.test.ts` fixed 50 ms sleeps → `expect.poll`.

Section 2 (dead production code):

- [x] Removed the egress inbound relay (`forward.ts`, `index.ts` wiring, `forward.test.ts`, the `EGRESS_FORWARDS`
      refusal in `config.ts` and its test rows, `apps/egress/README.md`, `docs/kubernetes-runtime.md`).
- [x] Removed `tests/integration/helpers/child-port.ts` and `apps/slack/test/child-port.test.ts` (no other user).

Section 4 (tautologies, duplicates):

- [x] `transfer-links.test.ts` "pins the protocol version and media type": deleted (the golden bytes pin the version,
      the 1024/1025 cases the link limit). `MAX_LINK_TARGET_BYTES` is module-local now.
- [x] `transfer-links.test.ts` "refuses a v1 manifest": deleted; the v1 stream test now asserts the full
      `unsupported transfer manifest version: 1`.
- [x] `server.test.ts`: dropped the `KEEP_ALIVE_TIMEOUT_MS` literal line (the server's own value stays asserted);
      the constant is module-local now.
- [x] `server.test.ts` "runs commands through bash -c and reports their exit": deleted; "start, poll with offsets, and
      report the exit" writes its second line to stderr.
- [x] `integrity.test.ts` "a store whose images were all lost while running and then stopped cleanly …": deleted;
      docker-endpoints' twin now also asserts `dockerStateReset: false`.
- [x] `integrity.test.ts` "a stopped-then-pruned sentinel followed by an unclean stop …": deleted; docker-endpoints'
      damage loop (prune then crash, truncated meta.db) now runs a failing command and one printing the
      content-store error, and asserts the store stays suspect, dockerd started twice and the volume kept. Its prune then
      crash damage removes only the sentinel container, as the deleted test did.

Section 5 (change detectors):

- [x] `golden.test.ts` "golden refusals": one table (`it.each`), each row a `TransferError` with a key phrase.
- [x] `checkouts.test.ts`: dropped `expect(opens).toBe(3)` and `expect(inspections).toBe(2)`; the byte bound, the
      refusal and the restored `main` are asserted.

## Verification

- Deterministic, on `1a60960` (code as of `1a6ba30`):
  - The lumi `test.ps1 -Linux always` (T0 to T2 natively on Windows, then every Linux-only test in a Linux container
    as user `node`): all passed. T0 typecheck, lint, knip and prettier clean; T1 admin 161, agent 982, egress 57,
    model-stub 19, slack 230; T2 root 159; Linux-only: sandbox 130 (11 files), tree-transfer 36, agent 142, root 11.
  - `processes.test.ts`, `sentinel.test.ts` and `workspace.test.ts` six times in a row in the Linux container (as
    root): 6 of 6 green, 23 tests each.
  - Red check: with `Pacer.step` returning at once, the new long-walk test fails (`expected 1 to be greater than
100`).
  - T3 `tools` (egress change) with local `egress` and `cli-runtime` images (`local-sandbox`) built from `1a6ba30`:
    passed, 22 test records, 15 s.
- Review round (#112), on `d7730f0`: the two leader-exit tests 5 times in a row in the Linux container with the 3 s
  grace: 5 of 5 green; `docker-endpoints.test.ts` and `server.test.ts`: 27 passed; the lumi `test.ps1 -Linux always`
  again: all passed, same counts as above.
- Live: does not apply (tests and an unused code path only).

## Rollout

Lands with the merge; production deletions ship with the next image pin; nothing to deploy separately.
