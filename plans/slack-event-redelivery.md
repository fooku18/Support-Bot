# Slack event redelivery during a slow answer

Status: Done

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
- [x] PR [#157](https://github.com/fooku18/Support-Bot/pull/157), merged as
      `791b78d`, deployed to staging (see [Deployment](#deployment)).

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

### Deployment

Deployed to staging on 2026-12-05 by the rollout thread, with the user's
confirmation. All times UTC.

- Staging already ran `157de59` (#156; pin merge `15dfa8a7`, Helm revision
  105), so the delta was #157 and the docs-only #154.
- Pin MR
  [!104](https://gitlab.real-digital.de/code/support-agent-backend/app/-/merge_requests/104)
  (commit `ed48a46`), merged as `396c4c2b` at 15:34:35. Runtime and sandbox
  images pinned at revision `791b78d`; branch pipeline 2873499 green.
- Drain: idle at 15:34:32, right before the merge, and at 15:35:58, before
  any pod was replaced. Each time 0 admitted, 1 wait (an already retained
  suspended question).
- Main pipeline 2873501: `deploy:k8s` passed at 15:37:46, `sandbox:check`
  at 15:42:06. Helm revision 106. All five app Deployments Ready with 0
  restarts. No new native store migrations (`0001`–`0004`). No errors or
  refusals in the agent, adapter, admin or cli-runtime logs.
- **Rollback:** pin `157de59` again with `scripts/pin-support-bot.sh` (main
  `15dfa8a7`, Helm 105). Never below `901185b`, because of `/livez`.

### Staging observation

Posted as the user in `#test-1234`, on the test repo `lumi-test` only,
read only, nothing pushed or published.

1. **Smoke: pass.**
   [Thread](https://hitmeister.slack.com/archives/C01ELRHMBV4/p1796485353945649),
   run `70b0bd1f`. Answered in 8 s under "✅ Done"; the status line was
   removed.
2. **Plan question answered by thread reply: pass.**
   [Thread](https://hitmeister.slack.com/archives/C01ELRHMBV4/p1796485370036989),
   planning run `1f9055d7`, hand-off run `34105237`. Slack really
   redelivered the reply (`message_ts=1796485406.211289`, sent 15:43:26):
   - `15:43:29.991 reply redelivery joined event_id=Ev0CPS1PNB62`
   - `15:43:30.153 question answered run_id=1f9055d7-…`

   Exactly one `question answered`, no `question answer refused … (409)`,
   so no refusal notice was sent. The run resumed and handed off; both
   answers arrived under "✅ Done".

3. **`native.segment.ended`: pass.** The planning segment that suspended
   logged `noAnswer: false, finishReason: suspended` (7 steps). The finished
   segments (`70b0bd1f`, `1f9055d7` resumed, `34105237`) logged
   `noAnswer: false, finishReason: stop`. All `forced: none`, `maxSteps: 80`.

Log extracts were kept in the rollout thread's temporary scratchpad on the
dev sandbox. They are not retained.

## Open items

- [x] After the deploy, on staging:
  - a slow answer logs `reply redelivery joined`, not a 409 and a notice
    (check 2 above);
  - `native.segment.ended` shows `noAnswer: false` for a suspended segment
    (check 3 above).
