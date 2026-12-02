# Plain follow-up after a failed run

Status: Done

## Summary

With **Automatic thread replies** on, an unmentioned reply of the requester
started a follow-up only after a confirmed answer. After a run that failed
or whose answer was not delivered, `start()` refused every unmentioned
follow-up with `thread_requires_explicit_control`, and the adapter skipped
the [reply decider](thread-reply-decider.md) for such threads. A plain
"try again" stayed silent, the adapter logged
`automatic reply refused reason=thread_requires_explicit_control`, and only
a new mention restarted the work (staging, 2026-12-02).

Goal: after a failed or undelivered run, an unmentioned follow-up goes
through the reply decider like any other follow-up and starts a run. The
other admission checks stay: thread owner and participant rules, current
authorization, and the channel's **Automatic thread replies** setting.

## Decisions and approach

- Remove the delivery condition instead of adding a retry rule. A busy
  run already refuses through the task lock (`task_busy`), so the delivery
  row protected only one case: a run waiting on a posted question, which an
  ordinary reply must not abandon.
- `start()` now refuses an automatic follow-up with
  `thread_requires_explicit_control` only while the current run has a posted
  open question (`postedQuestion`, the same check `/agents/thread` uses).
  The requester's reply answers that question in the adapter; anyone else
  uses `continue <answer>` or a mention.
- The adapter asks the reply decider unless a question is open (was: only
  after a delivered answer). `/agents/thread` no longer returns `delivered`;
  it keeps the delivery lookup only to skip the question lookup.
- A message sent while a run is still working now reaches the decider and,
  if accepted, ends in a silent `task_busy` refusal. That costs one decider
  call and needs no extra state.

## Work

- [x] Service: narrow the refusal to a posted open question.
- [x] Adapter: decider gate on the open question; `delivered` removed.
- [x] Tests: adapter unit tests (plain retry after a failed run goes
      through the decider; no decider call while a question is open); T3 checks
      `follow-up-after-an-undelivered-run-is-admitted` and the refusal at a
      posted question in `thread-offers-only-a-posted-open-question`.
- [x] Docs: [thread replies](../docs/thread-replies.md),
      [native answer](../docs/native-answer.md).

## Verification

- Deterministic: T0–T2 passed (Slack 286 tests, agent 1115). T3
  `application` passed (83 records, 71 s), including
  `follow-up-after-an-undelivered-run-is-admitted` and the new refusal at a
  posted question. The new adapter test fails against `main`'s adapter. The
  T3 retry check was not run against the old service; its old rule refused
  every follow-up without a delivery row.
- Live: passed on staging, 2026-12-02 20:20 UTC, in the test channel
  (root `1796242824.347079`). A mention asked a free-text question; an
  unmentioned `cancel` stopped the run with no delivered answer; a plain,
  unmentioned "try again" was accepted by the reply decider (p=0.866) and
  started a new run, which answered 10 s later. No
  `thread_requires_explicit_control` refusal. The model read "try again"
  after a cancel as confirming the cancel and did not ask again; that is
  model behaviour, not admission.

## Rollout

Merged as `87a4827` (#124). Deployed to staging on 2026-12-02 with
deployment MR !69 (merge `c9030354`, pipeline 2861162); pods on the new
digest without restarts.

## Open items

None.
