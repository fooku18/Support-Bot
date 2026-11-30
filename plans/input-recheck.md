# Input recheck once a minute per run

Status: In progress

## Summary

Every authority check of a run (`guard`: before each model dispatch, each
tool call and each acquisition step) ran `checkInputs`, which sends every
input receipt of the conversation to the adapter's `/check`. The adapter
walks the thread, calls `files.info` and `users.info` per file, walks the
channel members of each author, checks sharing, and downloads every file
again, before and after. A run with ten steps and four attached files did
this ten times: about forty downloads and several hundred Slack calls, most
of them Tier 3 `conversations.replies`. With the input limit at 10 files and
10 MB ([thread-attachments](thread-attachments.md)) the worst case grew by
2.5. Result: the input recheck runs at most once a minute during a run.

## Decisions and approach

- `guard` keeps checking cancellation, the owner, authorization, channel
  policy, tool pins and the policy of every earlier uploader at every
  dispatch. Only the adapter's `/check` inside `checkInputs` is throttled,
  with `atMostEvery(60_000)` per execution (an Opus review moved the throttle
  from the whole `checkInputs` to the remote call). The first guard of each
  execution (start, resume, cold resume) checks; a failed check is not
  remembered, so the next guard checks again.
- Unchanged: the explicit `inputs.check` after acquisition, and
  `checkInputs` before delivery, in `result()` and in `inspect()`, which
  always run.
- Accepted: an input whose Slack source changes during a run (file deleted,
  author left the channel) can feed tool calls, and the tool status lines
  posted to the thread, for up to a minute. Its answer is still refused at
  delivery.
- Not done: a batched `/acquire`. Acquisition runs once per file and request;
  the recheck was the repeated cost.

## Work

- [x] `atMostEvery` in `agent-support.ts`, used by `guard`
- [x] Unit test `test/application/at-most-every.test.ts`
- [x] `docs/native-answer.md` attachments paragraph

## Verification

- Deterministic (Linux container, Node 26.13.1, on `7e42474` plus this
  change):
  - T0: `typecheck:all`, `lint`, `knip`, `format:check` pass.
  - T1: unit test `at-most-every.test.ts` passes. Every package passes except
    `coding-config.test.ts` "explore with a read-only store", which also fails
    on `main` in the container.
  - T2: passes.
  - T3 `application`: 85 records pass (`12d9c3d2`).
- Effect: T3 `input-thread-count-bound-before-over-limit-download` (10
  requests in one thread, each adding one file) now reports its downloads.
  With the throttle the adapter served 140; with `INPUT_RECHECK_MS = 0` (the
  old behaviour, same suite, `00842c49`), 440.
- Live: T5 BLOCKED (the designated test instance is in use). Checked with the
  next rollout.

## Rollout

With the next digest bump of the deployment repository.
