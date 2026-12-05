# Slack event redelivery during a slow answer

Status: Human review

## Summary

On staging (2026-12-05, `f8fc473`, run `a083e09e`), the adapter handled one
thread reply to a plan question twice, 0.4 s apart:

- `question answered … message_ts=1796464887.025139` at 10:01:31.245, about
  4.2 s after the reply was posted;
- then `question answer refused reason=Native agent resume refused (409)` for
  the same message at 10:01:31.677.

The run resumed normally. The refused second attempt also calls `refuse`,
which posts the requester an ephemeral "Request refused or unavailable…"
notice, although the run went on.

The cause:

- Socket Mode acknowledges a `message` or `app_mention` event only after
  the adapter has handled it (`receiver.ts`).
- Answering a question awaits `adapter.resume`. When that takes longer than
  Slack's 3 s acknowledgement window, Slack redelivers the event with the
  same `event_id`.
- The reply path had no per-event dedupe, unlike question buttons (the
  `answering` set). It resumed a second time and the agent refused it.

The same applies to a mention that answers a pending plan or carries a
control (`continue`, `cancel`). A mention that starts a run is already
deduplicated by the service (`duplicate`).

Found during the staging observation in
[run-status-long-runs.md](run-status-long-runs.md#staging-observation-not-acceptance).
That observation also found a log issue, fixed here as well: a segment that
suspends on a question logged `noAnswer: true`
([final-answer-without-text.md](final-answer-without-text.md#open-items)).

## Decisions and approach

1. **One handling per Slack event** (`once` in `native-application.ts`).
   - The receiver's `intake` (mentions) and `reply` (messages) callbacks
     are keyed by kind and `event_id`.
   - A redelivery while the first handling runs joins its promise, so both
     envelopes are acknowledged together, or both stay unacknowledged if it
     fails.
   - After a success, the event is remembered for 15 minutes, at most 10,000
     events, with the oldest pruned first. That covers Slack's retries
     (immediately, after 1 min and after 5 min).
   - A failed handling is forgotten, so Slack's next delivery handles it
     again. The receiver's "not acknowledged" contract is unchanged.
2. **In memory, per process.** One Socket Mode adapter runs per Slack app.
   - A redelivery after an adapter restart is handled again, as before. It
     may then get the 409 and the notice: rare, and accepted.
   - A durable answer receipt keyed by `event_id` would need a migration and
     agent changes. It is out of scope.
3. **Acknowledging before the resume was rejected.** It would break the
   receiver's rule that an event stays unacknowledged until it is durably
   handled.
4. **`noAnswer` in `native.segment.ended`** is now `true` only for an
   unsuspended ending without text. A question isn't a missing answer.
   Dashboards no longer need to exclude `finishReason: suspended`.

## Work

- [x] `once` around the receiver's `intake` and `reply` callbacks.
- [x] `noAnswer` excludes suspended segments.
- [x] Tests in `apps/slack/test/native-channel-commands.test.ts`:
  - a reply redelivered while the resume is held resumes once, and all
    three deliveries are acknowledged;
  - a failed handling isn't acknowledged, and the next delivery resumes;
  - a mention redelivered in flight is admitted once.

  The fixture now gives each event its own `event_id`, as Slack does.

- [x] Docs: [thread-replies.md](../docs/thread-replies.md).
- [x] T0–T2, T3 `application`, T4 stub suite, T5 gateway.
- [ ] PR, merge, staging deploy.

## Verification

- Deterministic (commit `870b536`):
  - Both new adapter tests fail without `once` (checked by turning it into
    a pass-through) and pass with it.
  - T0 passes. T1 passes in every workspace (agent 1888, slack 310). T2
    passes (237).
  - T3 `application` passes (92 records, evidence
    `artifacts/native/application/4f9ac3f7`).
- The `noAnswer` change is a one-line log field with no unit harness for the
  service's log. It is checked on staging after the deploy.
- T4 (2026-12-05, images `870b536909ef`): all nine stub scenarios pass, run
  one at a time with 65 s pauses in stub mode, then gateway mode was
  restored. Reports are in the instance's `artifacts/native-live/`.
  - During `files`, Slack really redelivered two mentions, at 11:05:36 and
    11:05:54 UTC. Each was logged as `mention redelivery joined`, with no
    second admission and no refusal.
  - No `question answer refused` lines appeared during the run.
- T5 gateway passes on the same images, the live acceptance:
  - `--tools none`: `answer-continuity` passed (summary
    `suite-73693563-…`).
  - `--tools gitlab --switch-mode`: `gitlab-discovery`, `coding-explore`,
    `coding-sandbox`, `coding-handoff`, `coding-publish` and
    `coding-babysit` passed, 53 model requests in total (summary
    `suite-208ed587-…`). The sandbox and hand-off scenarios answer a plan
    question by thread reply.
- The test instance rests in gateway mode on `870b536909ef`.

## Rollout

Adapter and agent images, through a pin MR in Support Agent Backend with a
drain, as for #150. No migration, and no stored data changes.

## Open items

- [ ] After the deploy, on staging:
  - a slow answer logs `reply redelivery joined`, not a 409 and a notice;
  - `native.segment.ended` shows `noAnswer: false` for a suspended segment.
