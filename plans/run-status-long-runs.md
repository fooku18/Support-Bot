# Run status line for long runs

Status: In progress

## Summary

On staging (2026-12-04, image `86c2690`), a coding run showed "Waiting for
a server in the sandbox…" in Slack for about 30 minutes. Users thought it
was stuck and asked whether it had received _Confirm plan_. The run was
working all along. The sandbox ran about 25 processes after the plan was
confirmed at 14:48:58 UTC. Only the status line was stale.

Cause: `createRunStatus` (`apps/agent/src/domain/delivery/run-status.ts`)
sent at most 8 lines per segment (urgent ones too). A coding run used them
up within minutes, and the 8th line stayed for the rest of the run. A second
cause made the line stale as well: the throttle dropped a line reported
within 3 s of the last one for good. If that tool then ran for minutes, the
line named the previous tool.

This replaces the "3 s and 8 per segment" decision in
[run-status-line.md](run-status-line.md).

## Decisions and approach

How a line reaches Slack: the agent's `options.status` goes to the adapter's
`/native-status` route, then to `createRunStatuses().show()`. The first line
posts one message (`chat.postMessage`, after the request check). Later lines
edit it in place (`chat.update`). The adapter's `present()` deletes it after
the answer or question. The cap therefore guarded nothing. It did, however,
bound two queues and the number of post opportunities, which the design
below keeps bounded.

- **Agent: no count cap** (`run-status.ts`). There is one send in flight,
  one replaceable pending line and one `unref`'d timer. At most one ordinary
  line goes out every 3 s, and the latest line goes out when the interval
  ends. A line equal to the last sent one is skipped, so `A → B → A` sends
  nothing extra. An urgent line (the sandbox start) skips the interval and
  replaces a pending line. A failed send is dropped, and the same line may be
  sent again.
- **`close()`** replaces `settled()`. It drops the pending line and resolves,
  never rejects, once the send in flight ends. A status failure can therefore
  never affect the answer, and no line follows the answer.
- **Abort closes the status**: a cancelled or timed-out segment stops its
  line at once, also when the signal was aborted before the status existed.
- **Edit-only after 8 lines** (`RUN_STATUS_POSTING_LINES`). Only a segment's
  first 8 lines may post the message. Later lines carry `editOnly: true` and
  only edit a shown message. Without a shown message, the adapter posts
  nothing and doesn't authorize. A line arriving after a presentation's
  cleanup (for example after a failed `/agents/present`) can then create a
  new message no more often than before.
- **Adapter coalescing** (`apps/slack/src/run-status.ts`). Per run there is
  at most one Slack operation in flight and one pending line. A newer line
  replaces the pending one, whose caller resolves `undefined` and gets
  HTTP 200. The Slack client has no request timeout, so without this, edits
  queued while Slack was slow would build up behind the agent's 10 s request
  timeout. `clear()` discards the pending line and waits only for the
  operation in flight, so a first post in flight is still deleted (F116-02).
  After a refused first post, the latest pending line posts with its own
  authorization unless it is edit-only.
- **A resumed segment gets its own presentation**
  (`native-application.ts`). A question is visible in Slack before the old
  presentation's `finally` (status cleanup, hourglass removal) has run. A
  _Confirm plan_ click or a `continue` reply in that window used to join the
  old presentation, keyed by `runId:owner`. The resumed segment was then
  never presented, and its answer was missing until an explicit `status`.
  Both resume paths (`answerQuestion` and the `continue` control) now present
  with `fresh: true`. Each presentation deletes its map entry only if the map
  still holds its own promise. `status` and `cancel` still join. The agent
  side is unchanged: notices are claimed by a unique action insert and final
  answers by an atomic `retained` → `uncertain` update, so concurrent
  presentations can't send twice. Accepted glitch: the old cleanup may delete
  the resumed segment's first line, and a later line among its first 8
  re-posts it.
- **Load, best effort.** About one edit per tool call, and at most one
  ordinary edit every 3 s per segment. Concurrent runs share the workspace's
  `chat.update` allowance. A rate-limited edit is dropped and repaired by the
  next distinct line.

Review: five rounds with a GPT-6.2 Astra reviewer (high reasoning), ending
in AGREE. A run-scoped tombstone fence was tried and dropped: a refused
resume lifted it, it suppressed `status` recovery, and its expiry couldn't
bound runs with attachments.

## Work

- [x] Agent status pump, `close()`, abort and edit-only (`apps/agent/src/domain/delivery/run-status.ts`, `agent-service.ts`, `agent-options.ts`).
- [x] Adapter coalescing, the edit-only check and `editOnly` route validation (`apps/slack/src/run-status.ts`, `native-application.ts`).
- [x] Fresh presentation for resumed segments, with a guarded entry delete (`native-application.ts`).
- [x] Tests: `apps/agent/test/domain/run-status.test.ts`, `apps/slack/test/native-run-status.test.ts`, `apps/slack/test/native-channel-commands.test.ts` ("presentation of a resumed segment").
- [x] Docs: [agent-progress.md](../docs/agent-progress.md).
- [ ] T3 `application`, T4 stub, T5 gateway, deployment (see below).

## Verification

- Deterministic (2026-12-04, working tree on `3ea9a56`, uncommitted):
  - T0 passes: `typecheck:all`, `lint`, `knip`, `format:check`.
  - T1 passes: `test:packages`, agent 1870 tests, every workspace green.
  - T2 passes: `npm test`, 235 tests.
  - The regression is "keeps updating past eight lines, and lines after the
    eighth only edit". The two fresh-presentation tests fail without the fix
    and also without the guarded delete (each checked by reverting locally).
- T3 `application` passes: 90 test records, 43 s, evidence
  `artifacts/native/application/82a42726`.
- T3 `telemetry` passes (8 records, evidence
  `artifacts/native/telemetry/7a9f61ab`; see
  [final-answer-without-text.md](final-answer-without-text.md)).
- T4 stub (`--switch-mode`, test instance from `.env.testing` and
  `.env.e2e`): BLOCKED, because the designated test instance isn't named
  yet. When it runs, `ask-resume.json` and the new `no-answer.json` exercise
  the plain-reply resume that now gets a fresh presentation.
- Live: T5 gateway is the release gate for this delivery change. BLOCKED
  until it passes on the test instance. A staging observation of a long
  coding run after deployment counts as an observation only, not acceptance.

## Rollout

Committed as `bd39514`, PR [#150](https://github.com/fooku18/Support-Bot/pull/150).
Not merged or deployed. The test and rollout plan is aligned with a
Support Agent Backend thread. Its gates, in order:

- T3 `telemetry` from a short checkout path;
- T4 stub on the designated test instance;
- T5 gateway (`--tools none` and `--tools gitlab`);
- manual live checks;
- the pin MR via `scripts/pin-support-bot.sh`;
- a drain check before the deploy;
- the checks after the deploy.

Rollback is a pin MR back to `3ea9a56`.

- **Version skew: keep `editOnly` required.** Staging runs one image for
  every role from one Helm release, so the agent and the adapter always move
  together. The only overlap is an old agent finishing an admitted run during
  its 180 s shutdown. Its lines lack `editOnly`, so the new adapter refuses
  them, and that run's line stops updating while its answer still delivers.
  A tolerant default would make the new adapter post a second status message
  for that run, which is worse.
- **Refusal code:** a body without a boolean `editOnly` gets 503, like every
  other `/native-status` refusal (identity, length). The agent drops a failed
  status send without retrying, so the code only matters for logs.
- **Slack rate:** at most one ordinary edit every 3 s per segment, about one
  per tool call in practice. If Slack answers 429, the adapter drops that
  edit (the client doesn't retry), and coalescing keeps only the latest
  pending line. The next distinct line repairs it, and concurrent runs never
  queue behind each other.

## Open items

- [ ] Orphan line after a failed presentation: a line among a segment's first
      8 can still post after the cleanup, as before. It is cleared by the next
      presentation (explicit `status`). A proper fix needs segment identity in
      status cleanup.
- [ ] Cancel button on the status line: planned separately (branch
      `feat/run-status-cancel-button`).
- [x] Final answer containing the model's step narration run together (same
      staging run): fixed in this PR, see
      [final-answer-without-text.md](final-answer-without-text.md).
