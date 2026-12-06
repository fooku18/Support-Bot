# Final answer without text

Status: Done

## Summary

On staging (2026-12-04, image `86c2690`), run
`77f59f6d-aa85-464c-a669-2e10b8764e65` (the same run as
[run-status-long-runs.md](run-status-long-runs.md)) delivered 12 narration
lines from different steps, joined with no separator, under "✅ Done".
Findings from a read-only staging investigation:

- The run used exactly `maxSteps` (80 in sandbox mode,
  `bootstrap/application.ts`). The step count carries over the plan question
  and resume: 21 steps before it, 59 after.
- Step 80, the forced last step (`answer-on-last-step`, `toolChoice: 'none'`),
  returned HTTP 200 with only a reasoning part: no text, no tool call.
- `runNativeSegment` (`apps/agent/src/mastra/runtime/segment.ts`) takes the
  last step's text and otherwise falls back to `output.text`. On a resume,
  Mastra prepends the earlier segment's text to `output.text`, so this was
  every step's text of the durable run joined with `""`. The delivered bytes
  match it exactly, including two lines from before the question.
- `uncertain` was false, so the narration was retained and got the "✅ Done"
  footer, although the run stopped at its step limit.
- It was the only joined-narration delivery among 214 since 2026-11-28, and
  the only run that reached 80 steps.

## Decisions and approach

1. **Never deliver step narration** (`segment.ts`). Remove the `output.text`
   fallback. A last step without text returns `text: undefined` and
   `noAnswer: true`. Missing model text is decided **before** publication
   lines are appended.
2. **Track the terminal step** (`answerSteps` in
   `apps/agent/src/mastra/agents/shared.ts`). It wraps the existing
   `answerBefore` as the segment's `prepareStep`. It records the durable
   `stepNumber` of the last step and whether the deadline override forced
   that step. `output.steps.length` is not used: on a resume it can omit the
   earlier segment's steps. The step limit forced the last step when
   `stepNumber >= maxSteps - 1`, matching `answer-on-last-step`.
3. **A factual notice instead** (`noAnswerNotice` in
   `apps/agent/src/domain/delivery/replies.ts`). For a confirmed,
   unsuspended ending with no answer, the retained text is:
   - "This run ended without a final answer" plus, when known, "after using
     all of its 80 steps" (step limit) or "as its time was running short"
     (the deadline override forced the step);
   - "Mention me in this thread to ask for a summary or another attempt.";
   - then the run's actual publication receipts, as today.

   No claims about the sandbox, follow-up runs or CI watches. It is retained
   and delivered normally, so receipts, one-shot sending and long-answer
   handling stay the same. Suspended and uncertain endings bypass this as
   before.

4. **No "✅ Done" for such a run.** Before retaining, the service records the
   action `stopped:no-answer`. That column is free-form text, like `coding:…`
   and `web-search:…`, so there's no schema change. It stays outside the
   `notice:%` counter, and inspection shows it verbatim. `deliver` reads it
   **after** its claim wins and builds `buildAnswerFooter(label, effort,
{ stopped: true })`, which gives `⚠️ Stopped · *Model*`. Successful answers
   keep `✅ Done`, and the live model-change assertion stays.
5. **Log the ending** (`native.segment.ended`). New fields: `steps` (the
   terminal durable step + 1), `maxSteps`, `noAnswer` (boolean), `forced`
   (`none`, `step_limit` or `deadline`) and `finishReason`, normalized to a
   fixed set with `other` as the fallback. `safeLogFilter` drops the whole
   event for any unknown field, so it is extended for exactly these: bounded
   counts, one boolean and two enums.
6. **Deferred, recorded as open items:** a spare step or summary retry, a
   "N steps left" heads-up, and the step budget across resumes versus the
   per-segment deadline.
7. **A plan hand-off isn't a stop** (added when rebasing onto #151). After
   a confirmed plan is handed to the coding model, the planning run's next
   step is forced to say in one sentence that the work starts. If that step
   has no text, the run answers with a fixed `HANDED_OFF_REPLY` ("The plan
   is confirmed. The work starts in a new run.") under "✅ Done", not with
   the no-answer notice, because the work does go on in the new run.
   `answerSteps` passes the hand-off check to `answerBefore` and doesn't
   count that step as forced by the deadline.

Review: round 1 with GPT-6.2 Astra (high reasoning) asked for the durable
step number, a real deadline flag, the log filter, narrower notice copy,
claim-time reading of the marker, a T3 case and footer docs. All adopted;
round 2 AGREE (it confirmed `prepareStep` sees the durable step number on a
cold resume, including the forced step).

## Work

- [x] `segment.ts`: drop the fallback and return `noAnswer`.
- [x] `shared.ts`: `answerSteps` (prepareStep wrapper with the terminal step and the deadline flag).
- [x] `replies.ts`: `noAnswerNotice`, and `buildAnswerFooter` with `stopped`.
- [x] `agent-service.ts`: the notice, the `stopped:no-answer` action, log fields.
- [x] `agent-delivery.ts`: the stopped footer, read after the claim.
- [x] `observability.ts`: allowlist the new log fields.
- [x] Docs: the footer variant in [native-answer.md](../docs/native-answer.md).
- [x] T4 coverage: `STUB_SILENT` in the model stub, the driver's `stopped`
      step field, and the stub scenario `no-answer.json` (docs in
      [testing.md](../docs/testing.md) and the stub's README).
- [x] T4 stub run and T5 on the designated test instance.

## Verification

- Repro: `apps/agent/test/runtime/empty-final-step.test.ts` (from the
  investigation, sha256 `d4094f40…`) fails on `3ea9a56` with the incident's
  symptoms. It is tightened to the chosen behaviour, keeping the narration
  checks: no text and `noAnswer`, for the forced last step and for the
  model's own text-less last turn. A third case suspends with `ask_user`,
  resumes and reaches the cap with a reasoning-only reply. It checks that
  there's no narration from either segment and that the durable step count
  reaches the cap.
- Unit tests: `noAnswerNotice` for each reason; the footer with and without
  `stopped`; `safeLogFilter` passing a valid ending with the new fields and
  rejecting text in them.
- T3 `application`: one case where the model returns no text. It checks the
  stored notice, the `stopped:no-answer` action, the `⚠️ Stopped` footer on
  delivery, and that a second delivery doesn't send twice.
- Recorded (2026-12-04, working tree on `3ea9a56`, uncommitted):
  - The repro fails on `3ea9a56` (both original cases, as reported). All
    three cases pass with the fix; the resume case confirms `steps: 4,
forced: step_limit` across the resume.
  - T0 passes (`typecheck:all`, `lint`, `knip`, `format:check`).
  - T1 passes (agent 1878 tests, every workspace green). The mocked-pool
    delivery tests now answer the marker query, and `answer.test.ts` expects
    no text for a refused segment instead of the old `''` fallback.
  - T2 passes (235).
  - T3 `application` passes: 91 records, including
    `an-ending-without-text-delivers-a-stopped-notice-once`, evidence
    `artifacts/native/application/3aa46387`. The suite runs with
    `timeoutMs: 5000`, under the 90 s answer reserve, so the deadline wording
    is the one it asserts.
  - T3 `telemetry` passes on `96518e5`, run from the short checkout `~/sb`
    (this worktree's path exceeds the suite's 107-byte PostgreSQL socket
    limit): 8 records, 9 s, image `support-agent/native-answer:sb-96518e5`,
    evidence `artifacts/native/telemetry/7a9f61ab` (copied without the
    run's generated password file).
- T4: `no-answer.json` passes on the designated instance, see
  [run-status-long-runs.md](run-status-long-runs.md#verification) for the
  suite run and the store rebuild it needed.
- Stub scenario for T4:
  [`no-answer.json`](../tests/live/scenarios/stub/no-answer.json). The model
  stub's new `STUB_SILENT` directive answers with no content, like the
  staging step, and a `STUB_ASK` before it still asks first. The scenario
  follows the staging flow: a question, a plain thread reply that resumes the
  run, then an ending without text. Slack must show the notice under
  `⚠️ Stopped`, with no stub text and no part of the question or answer.
  The driver's new step field `stopped` requires that footer, and any other
  answer step fails with it (`answer_footer_stopped_mismatch`). Slack
  returns the emoji as `:warning:`, which the driver normalizes. Covered at
  T1 (`apps/model-stub/test`) and T2 (`tests/integration/native-live.test.ts`:
  the shipped scenario validates, invalid `stopped` values are refused, and
  a fake Slack run passes or fails on the footer). The T3 `application` case
  sends the same wire shape (an empty `content`).
  With these changes T0, T1 (model stub 31 tests, agent 1878) and T2 (236)
  pass.
- T5 passes with the status-line change (`--tools none` and `--tools gitlab`,
  see [run-status-long-runs.md](run-status-long-runs.md#verification)). A
  real model can't be made to end without text on demand, so the notice
  itself is covered by T3 and T4, not T5.

## Rollout

Committed with the status-line fix, PR
[#150](https://github.com/fooku18/Support-Bot/pull/150); see
[run-status-long-runs.md](run-status-long-runs.md) for the rollout gates
and the rebase onto #151–#153. The hand-off case (decision 7) is covered by
`empty-final-step.test.ts` ("counts a step forced by a plan hand-off…").

- **Rollback compatibility (code reads of `3ea9a56` and of the rollback
  target `901185b`).** Both read only fixed actions (`cancel`,
  `notice:failure`, `notice:cancel`, `plan-handoff`, `start`, `resume:%`,
  `model:%`, `model-conversation:%`) and the `notice:%` counter in
  `native_agents.actions`. A retained `stopped:no-answer` run is presented as
  an ordinary answer with "✅ Done" and no error. #153's start-up recovery
  skips it, because it has a delivery.
- **Log consumers of `native.segment.ended`:** the agent's console log
  (`createNativeDiagnostics`; on staging Datadog takes it as sent) and Studio
  telemetry (`studio-observability.ts`). Both go through `safeLogFilter`, so
  the allowlist covers both.
- **Slack rendering of the notice:** covered at T4 by
  [`no-answer.json`](../tests/live/scenarios/stub/no-answer.json). A real
  model can't be made to end without text on demand, so T5 doesn't cover it.
- **Deployed** to staging on 2026-12-05 with the status-line fix, see
  [Deployment](run-status-long-runs.md#deployment).

## Open items

- [x] After the deploy: `native.segment.ended` on staging carries `steps`,
      `maxSteps`, `noAnswer`, `forced` and `finishReason`. All 7 segments of
      the staging observation on 2026-12-05 had them
      ([run-status-long-runs.md](run-status-long-runs.md#staging-observation-not-acceptance)).
      Every segment had `forced: none` and `maxSteps: 80`. The final segments
      had `finishReason: stop` and 1 to 14 steps. `maxSteps` is 80 for every
      run because the limits follow the process's coding mode (staging runs
      `sandbox`), as `docs/kubernetes-runtime.md` describes.
- [x] A segment that suspends on a question logged `noAnswer: true` with
      `finishReason: suspended`, for example run `e508d7c4` at step 5. Fixed
      in [slack-event-redelivery.md](slack-event-redelivery.md): `noAnswer`
      counts only unsuspended endings. Deployed on
      2026-12-05; a suspended segment now logs `noAnswer: false`.

- [ ] A spare step or summary retry before giving up.
- [ ] A "N steps left" heads-up.
- [ ] The step budget across resumes versus the per-segment deadline.
