# Request context: the channel and the current time

Status: Human review

## Summary

The agent was never told which Slack channel a request came from, nor the current time. The built-in instructions say
"when the asker is already in the owner's channel, answer there", which the agent could not know: in the operator's
offline replay it sent askers to the channel they were already in and mixed up cross-posted threads. Without a clock it
reasoned from its training date ("the thread is about nine months old") and searched the wrong dates.

## Decisions and approach

- The admin already stores each channel's name. The compiled document carries it per channel assignment as
  `channelName` (null when unknown or not a valid Slack name); the agent accepts documents without it.
- Each new request starts with `Slack channel: #<name>. Current time: <UTC, minutes>Z.` (only the time when the name is
  unknown), ahead of the request and its thread context. It is request text, not part of the instructions, so the
  execution-policy hash does not change. Resumed questions get no prefix.
- A renamed channel shows its new name after the next admin change that recompiles the document.

## Work

- [x] `CHANNEL_NAME` and `channelName` in the tool-assignment contract, parser and admin compile.
- [x] `withRequestContext` in the agent; applied to new requests after the thread context.
- [x] Tests: compile, document parsing (valid, missing, invalid name), the prefix.

## Verification

- T0–T2 pass (Windows host; the Linux-only tests run in the container).
- T3 `application` passes (82 records).
- Offline replay (operator's eval, 3 cases where the agent misread its channel, the same line added to the request): the
  channel mistakes disappeared in all three; grades barely moved (usefulness 0→1, 1→1, 2→2) because the diagnoses stayed
  wrong. Not T5 evidence.
- Live: not run.

## Open items

- [ ] Deploy with the next pin.
