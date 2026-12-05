# Requester replies survive a reply decider outage

Status: In progress

## Summary

On 2026-12-05 the staging reply decider (clef-flash) answered `503 no healthy upstream` for at least an hour. The
requester of a coding task wrote four unmentioned replies in their own thread ("close the MR") between 09:09 and
09:41 UTC. Each one logged `thread reply decider unavailable; automatic reply skipped failure=http_503` and nothing
else happened: no answer, no reaction, no notice. Meanwhile the task's CI watch kept working on the merge request the
requester wanted closed.

The reply decider ([thread-reply-decider.md](thread-reply-decider.md)) fails closed for every unmentioned thread
reply. That suits other participants, whose messages are usually not for the bot, but it silently swallows the
instructions of the person the thread works for.

Goal: while the decider is unavailable, an unmentioned reply of the requester still starts the follow-up; replies of
anyone else stay silent as before.

## Decisions and approach

- `createReplyDecider` answers `{ reply: requester, reason: 'decider_unavailable', failure }` when the model call
  fails, times out or returns a malformed answer. The new-thread decider already fails open
  ([new-thread-decider.md](new-thread-decider.md)); this applies the same rule to the requester's follow-ups.
- The adapter logs `thread reply decider unavailable; requester reply accepted|automatic reply skipped`.
- Accepted cost: during an outage a "thanks" from the requester starts a follow-up, as it did before the decider
  existed.
- Not done: a notice or reaction for a skipped reply of another participant. Their messages are mostly not meant for
  the bot, and a mention still works.

## Work

- [x] `apps/slack/src/reply-decider.ts`: fail open for the requester.
- [x] `apps/slack/src/native-application.ts`: log which way the outage went.
- [x] Tests: `apps/slack/test/reply-decider.test.ts` (every failure kind, requester and other),
      `apps/slack/test/native-channel-commands.test.ts` (a 503 decider starts the requester's follow-up, not another
      participant's).
- [x] `docs/thread-replies.md`.

## Verification

- Deterministic: the two new tests fail without the source change and pass with it. T0–T2 pass at `1ab95bae`
  (Linux-only tests: none affected).
- T3 `application` (Linux container): passed, 92 records, 102 s.
- T5 `answer-continuity` (gateway, local test instance on this branch): passed. The local instance has no reply
  decider, so it checks thread intake only; the outage path itself is covered by the tests above and the live check
  below.
- Live: pending, see open items.

## Rollout

Adapter-only change. Deploy with the next image pin.

## Open items

- [ ] Live: an unmentioned requester reply while the decider is unreachable starts a follow-up on staging.
