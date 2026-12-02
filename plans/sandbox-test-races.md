# Sandbox test races

Status: Done

## Summary

Since the sandbox infrastructure (#78), two kinds of flaky T1 failures in `apps/sandbox` broke CI: 12 runs between
2026-11-30 22:06 and 2026-12-01 14:32 UTC, 4 of them on `main`. Most of them hit PRs that changed only docs.

- `processes.test.ts`, "a Docker reset after a leader exit …" and "the shutdown after a leader exit …": 10 runs, e.g.
  [46668583604](https://github.com/fooku18/Support-Bot/actions/runs/46668583604). Both fail in `leaveChild` at the
  setup check `expect(alive(child)).toBe(true)`, before the reset or shutdown runs.
- `sentinel.test.ts`, "a sentinel container that will not start …" and "a pruned sentinel …": 2 runs, e.g.
  [46631089131](https://github.com/fooku18/Support-Bot/actions/runs/46631089131), with
  `SyntaxError: Unexpected end of JSON input` in `helpers.ts` `engine()`.

Scope: the tests and their fakes. No daemon code changes.

## Decisions and approach

- **leaveChild:** the leader `(trap '' TERM; sleep 30) & …; exit 0` exits right after the fork. When the runner is
  busy, the daemon's TERM to the group reaches the subshell before it runs `trap '' TERM`, and the child dies early.
  The child now writes its own pid (`$BASHPID`) after installing its trap, and the leader exits only once that pid
  file exists (`stubbornChild`). The "stubborn" case of the leftover test had the same race; it could not fail, but
  under load it passed without reaching the KILL it covers, so it uses the same command.
- **Fake dockerd:** `save()` rewrote `fake-engine.json` in place, so `engine()` in the test could read it empty
  mid-write. It now writes a temp file and renames it, which is atomic on the same file system.
- Left as is: "a sentinel that keeps failing is retried with a growing, bounded backoff …" can time out (10 s) under
  synthetic CPU stress, but it never failed in CI. Revisit if it does.

## Work

- [x] Handshake in `leaveChild` and the stubborn leftover case (`apps/sandbox/test/processes.test.ts`)
- [x] Atomic `save()` in `apps/sandbox/test/fakes/dockerd.mjs`

## Verification

- Reproduction, `processes.test.ts` and `sentinel.test.ts` 12 times in the Linux container with every CPU busy
  (`while :; do :; done` per core):
  - on `main` `4e56247`: 8 of 12 runs failed, 7 of them in the two leader-exit tests (setup check, line 65);
  - with the first fix (`34db0fb`): 0 leader-exit failures and 0 JSON parse errors in 12 runs. The only failures (4)
    are the backoff test above, which also failed under the same stress on `main`;
  - with `3d01ea7` (pid handshake, stubborn case): again 0 leader-exit failures, 6 backoff timeouts.
- The JSON race did not show in the stressed runs, before or after. The fix rests on the CI stack trace and on the
  fake's in-place write.
- Deterministic, on `392394c`: `typecheck:all`, `eslint`, `knip` and `prettier --check` pass; T1/T2 with
  `scripts/test.ps1` (lumi) pass on `34db0fb` (admin 161, agent 982, egress 61, model-stub 19, slack 227, root 159);
  `npm run test -w apps/sandbox` in the Linux container: 11 of 11 files, 133 tests pass.
- Live: does not apply (tests only).

## Rollout

Merge only; nothing to deploy.

## Open items

- [x] Merged as [#104](https://github.com/fooku18/Support-Bot/pull/104) (`fc80d59`); `main` CI passed on it ([run 46688825574](https://github.com/fooku18/Support-Bot/actions/runs/46688825574)).
