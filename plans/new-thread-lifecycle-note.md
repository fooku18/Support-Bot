# New thread decider: skip Opsgenie notes

Status: In progress

## Summary

With **Answer every new thread** on, the [new thread decider](new-thread-decider.md)
asks clef-flash whether a new top-level message deserves a run. Opsgenie
posts "System added note "<note>" to alert …" as its own top-level message,
and the note often repeats the alert's whole description. Those notes score
p≈0.52 and start a second full triage of an alert the bot already answered:
5 of 9 note roots in one alert channel between 2026-12-02 and 2026-12-03,
each a paid run. Acknowledgements (p ≤ 0.025) and closes (p ≤ 0.104) already
stay silent.

Removing links before the 120-character cut (same plan, 2026-12-03) lowers
some notes but not others (p 0.519–0.527 remain), so the model alone does
not separate them.

## Decisions and approach

- **Rule (operator, 2026-12-03):** a message from an app whose decider text
  starts with `System added note "` is skipped without a model call. This
  narrows the 2026-12-01 "no per-bot skip patterns" scope for this one
  phrasing; production shows the model cannot tell these notes from new
  alerts.
- **Where:** `createNewThreadDecider`, after the start is built (readable
  text, links removed, whitespace collapsed) and before the model call. The
  match is anchored at the start, case-sensitive, and includes the opening
  quote, so a trigger whose description mentions "added note" still reaches
  the model.
- **People:** a person's message that starts with the same words still goes
  to the model. Only apps (`bot_id`) post lifecycle notes. A note a
  responder adds by hand (`<Name> added note "…"`) also still goes to the
  model; all 139 notes in the evaluated channels came from `System`.
- **Logging:** `new thread skipped reason=lifecycle_note channel= message_ts=`,
  no probability.
- **Applies to:** any trusted app that posts with this prefix, and only
  where the decider is configured (without it every new thread starts, as
  before).
- **Out of scope:** rules for acknowledgements or closes (already silent),
  criteria wording, cutoffs, a per-bot rule framework. Fail-open stays as it
  is for every other message.

## Work

- [x] Unit tests: an app note root returns `{ reply: false, reason: 'lifecycle_note' }`
      without a model call, also with leading or inner whitespace; a person
      quoting a note, an app trigger with the full phrase later in its text,
      an app message without the quote and one in lower case still ask the
      model.
- [x] Rule in `apps/slack/src/reply-decider.ts`; documented in
      `docs/thread-replies.md`.
- [x] Offline eval with the rule on the production-text cases: every note
      silent, every other case unchanged against the links-removed baseline.

## Verification

- Deterministic: T0 to T2 pass at `3051ad95` (on `main` `cfb0e7da`;
  `apps/slack` 291 tests); T3 `application` passes (83 records). Rerun on
  the rebased head pending.
- Offline eval (2026-12-03, clef-flash staging, links-removed input, 120
  characters; harness in the operator's notes): with the rule 20/20 on that
  morning's roots of one alert channel (18/20 without), 365/365 on all
  historical roots of another (364/365), 127/127 on the labelled sample,
  12/12 on the holdout. The rule matched all 139 labelled notes and no other
  case; acknowledgements, closes, escalations, triggers and person posts
  kept the same choice as without it.
- Live, test instance (2026-12-03, gateway mode, decider clef-flash, "Answer
  every new thread" on, the test sender bot posting without a mention):
  - `3051ad95`: a note `System added note "## Description …" to alert …`
    got no answer within 60 s (`new thread skipped reason=lifecycle_note`);
    a trigger whose text quotes `System added note "…"` later was answered
    (`new thread accepted reason=decider p=0.935`).
  - `b2d48611` (this change on the links fix): a note was skipped
    (`reason=lifecycle_note`); a `[Triggered] Homepage works - DE` trigger
    with its Opsgenie link was answered (`reason=decider p=0.766`).
- T4 stub suite and T5 gateway suite: pending.

## Rollout

Ships with the next deployment of the adapter. Live acceptance: the next
Opsgenie note in an alert channel logs `new thread skipped reason=lifecycle_note`.

## Review

Sol (2026-12-03) on the plan: add T5, pin the match boundary with more
cases (no quote, lower case, full phrase later in a trigger, collapsed
whitespace), prove the live check with an app sender, compare every
non-note case against the baseline, and document the exception to
fail-open. All taken.

## Open items

- [ ] Live acceptance after deployment.
