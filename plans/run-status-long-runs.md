# Run status line for long runs

Status: Done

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
- [x] T3 `application` and `telemetry`, T4 stub, T5 gateway (see below).
- [ ] Merge and deployment (see Rollout).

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
- T4 stub passes on the designated instance (`/home/jakob/support-agent-test`,
  images `78f3e55421ad`, 2026-12-04), stub results only, not live acceptance:
  - The suite run (`--suite stub --run --switch-mode`, summary
    `artifacts/native-live/suite-f9c80e43-…` in the instance directory)
    passed `answer-continuity`, `ask-resume`, `cancel` and
    `channel-settings`. Then `files` timed out: Slack rate-limited the
    adapter's `/native-authority/check` (`WebAPIRateLimitedError`), the
    adapter refused the isolation answer's delivery with 503 before posting,
    and the agent recorded the delivery as uncertain. The remaining scenarios
    were blocked (`native_test_work_not_idle`), and the switch back to
    gateway mode failed on the drain. This is the failure recorded on
    2026-12-03 in [remote-mcp-servers.md](remote-mcp-servers.md), not caused
    by this change: status edits use `chat.update`, which Slack limits
    separately.
  - With the operator's authorization, the native store was rebuilt as on
    2026-12-03. The dump keeps the uncertain receipt (47 tables, row counts
    match after a restore into a throwaway container, SHA-256
    `35e39c5a…`), in `artifacts/native-rebuild-20261204T…/` of the instance
    directory with `verification.json` and `rebuild.log`. Then the database
    and login were dropped and provisioned again with the existing secret,
    and `test:stack:up` ran the migrations and restored gateway mode. The
    settings store was not touched.
  - The five open scenarios then passed one at a time with `--switch-mode`
    and 65 s between them: `files`, `long-reply`, `message-lifecycle`,
    `no-answer` and `thread-followup`. In `no-answer`, the resumed run
    delivered the 105-byte notice under `⚠️ Stopped · *sonnet*` 6 s after the
    plain reply (report `artifacts/native-live/4d3318af-…`). Gateway mode
    was restored after each.
- T5 gateway passes on the same instance and images (2026-12-04), the live
  acceptance for this change:
  - `--tools none`: `answer-continuity` passed (summary
    `artifacts/native-live/suite-842dcd18-…`).
  - `--tools gitlab --switch-mode`: `gitlab-discovery`, `coding-explore`,
    `coding-sandbox`, `coding-publish` and `coding-babysit` passed, 43 model
    requests in total (summary `artifacts/native-live/suite-5f9e9d5b-…`).
  - Not selected: `service-tools`, `web-fetch` and `web-search`, which need
    tools this change doesn't touch.
- **After the rebase onto #151–#153** (2026-12-05), everything ran again on
  the combined code, images `aef9518d4b47`:
  - Conflicts: `answerBefore` gained a hand-off check (#151), now passed
    through `answerSteps`; a hand-off ending without text answers that the
    work starts (decision 7 in
    [final-answer-without-text.md](final-answer-without-text.md)). #153's
    delivery-time `statuses.clear(runId)` works with the coalescing adapter:
    it drops the pending line, waits for the operation in flight and
    deletes.
  - T0, T1 (agent 1888 tests) and T2 (237) pass.
  - T3 `application` (92 records, `artifacts/native/application/8f3f0105`)
    and `sandbox` (34 records, `artifacts/native/sandbox/6d2ba130`, with a
    hand-off step that returns no content) pass.
  - T4: all nine stub scenarios pass, run one at a time with 65 s pauses in
    stub mode, then gateway mode was restored.
  - T5 passes: `--tools none` (`answer-continuity`) and `--tools gitlab`
    (`gitlab-discovery`, `coding-explore`, `coding-sandbox`,
    `coding-publish`, `coding-babysit` and #151's `coding-handoff`; 58 model
    requests). Summaries `suite-89c0b4af-…` and `suite-5af53783-…` in the
    instance directory.
- The instance rests in gateway mode on `aef9518d4b47`. Its old tag,
  `main-cfb0e7da6c97` (#126), predates the Compose file's `mcp-egress`
  service, whose container exits on it. The instance was stopped when this
  testing began.
- A staging observation of a long coding run after deployment counts as an
  observation only.

## Rollout

PR [#150](https://github.com/fooku18/Support-Bot/pull/150), rebased onto
`901185b` (#153). The operator approved the merge on 2026-12-05; the
deployment MR may be approved by this thread or the rollout thread. The test and rollout plan is aligned with a
Support Agent Backend thread. Its gates, in order:

- T3 `telemetry` from a short checkout path;
- T4 stub on the designated test instance;
- T5 gateway (`--tools none` and `--tools gitlab`);
- manual live checks;
- the pin MR via `scripts/pin-support-bot.sh`;
- a drain check before the deploy;
- the checks after the deploy.

Rollback: see [Deployment](#deployment).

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

## Deployment

Deployed to staging on 2026-12-05 by the Support Agent Backend rollout
thread:

- Merge: PR #150 squashed into `main` as `f8fc473` after all CI checks
  passed.
- Pin MR [support-agent-backend!102](https://gitlab.real-digital.de/code/support-agent-backend/app/-/merge_requests/102)
  (commit `6a55e22`, merged as `ee8a149b` at 00:17:19 UTC) pins the runtime
  (`sha256:c9cbc3a7…`) and sandbox (`sha256:3f8f2c95…`) images of revision
  `f8fc473`. The branch pipeline 2873248 was green (build, scans,
  `render:test`, `pins:check`, `config:check`, `backstop:test`).
- Drain substitute (the agent's `/native/status` through `kubectl exec`): idle
  at 00:17:15 and again at 00:18:24 UTC before `deploy:k8s`, with 0 admitted
  runs and 1 wait. The wait is a retained suspended question, still present
  after the deploy.
- Main pipeline 2873250 succeeded: `deploy:k8s` at 00:20:34 UTC,
  `sandbox:check` at 00:24:24 UTC. Helm revision 104 (`ee8a149b`). All five
  app Deployments run `…/staging:ee8a149b@sha256:d582c5c5…`, Ready, with 0
  restarts. `postgres-app` is unchanged.
- The agent's bootstrap applied no new migration (0001 to 0004, as
  expected). Since the deploy, the adapter, agent and admin logs show no
  errors and no `/native-status` refusals.
- Rollback: pin `901185b` again with `scripts/pin-support-bot.sh` (`main`
  `1c94c78f`, Helm revision 103). Not below `901185b`: the liveness probe
  uses `/livez`, which #153 added.

### Staging observation (not acceptance)

On 2026-12-05, 09:46 to 10:06 UTC, the rollout thread posted in `#test-1234`
as the operator, with the operator's consent. It used only the test repo
`code/frontend-catalog-backend/lumi-test`. Nothing was pushed or published,
and no run had to be cancelled.

- **Smoke: pass.**
  - Run `9f68d4e9`: "Thinking…" appeared after 4 s and the answer after
    9 s, under "✅ Done · _Claude Sonnet 5.5_".
  - The status message and the hourglass were removed afterwards.
- **Long coding run: partial.**
  - Two plan-then-code runs, each handed to the channel's coding model:
    - Run 1: planning `e508d7c4`, coding `d0615886`. 29 tool calls,
      327 s.
    - Run 2: planning `a083e09e`, coding `b00026bf`. 27 tool calls,
      236 s.
  - The status line followed the work until the answer, then was removed.
    No line was frozen.
  - Longest time on one line: 2.5 min of "Starting the sandbox (up to
    2 min)…". That was accurate: the sandbox pod waited for a gVisor node
    scale-up.
  - Not shown: a run of 10+ minutes with more than 8 distinct lines. The
    test repo is too small for that, and repeated commands show the same
    label. That case stays covered by the T1 regression ("keeps updating
    past eight lines") and needs a natural long run on staging.
- **Fast answer to a plan question: pass.**
  - Run 1: the reply came 4.6 s after the question was posted, not the 1–2 s
    planned (Slack tool latency).
  - The run resumed, answered under "✅ Done", handed off, and the coding
    run's status line appeared.
- **Logs: pass.**
  - Every segment's `native.segment.ended` carries the new fields; see
    [final-answer-without-text.md](final-answer-without-text.md#open-items).
  - No `/native-status` refusals, no 4xx or 5xx, and no errors in the agent,
    adapter, admin or cli-runtime logs.
  - 0 restarts, and no run ended "⚠️ Stopped".
- **Evidence:**
  - The Slack threads in `#test-1234`:
    - [smoke](https://hitmeister.slack.com/archives/C01ELRHMBV4/p1796464016341869)
    - [run 1](https://hitmeister.slack.com/archives/C01ELRHMBV4/p1796464042019629)
    - [run 2](https://hitmeister.slack.com/archives/C01ELRHMBV4/p1796464471254619)
  - Agent and adapter log extracts on the dev sandbox (temporary scratchpad
    of the rollout thread).

## Open items

- [ ] A natural long coding run on staging (10+ minutes, more than 8 distinct
      lines) whose status line keeps updating. Observation only; the short
      runs above showed no freeze.
- [ ] Adapter, run 2 (`a083e09e`): the same thread reply
      (`message_ts=1796464887.025139`) was handled twice, 0.4 s apart: first
      "question answered", then "question answer refused … (409)". The run
      resumed normally. The reply path in `native-application.ts` has no
      per-message dedupe. A refused answer also calls `refuse`, which may
      show a refusal notice. Not caused by this change; to investigate.

- [ ] Orphan line after a failed presentation: a line among a segment's first
      8 can still post after the cleanup, as before. It is cleared by the next
      presentation (explicit `status`). A proper fix needs segment identity in
      status cleanup.
- [ ] Cancel button on the status line: planned separately (branch
      `feat/run-status-cancel-button`).
- [x] Final answer containing the model's step narration run together (same
      staging run): fixed in this PR, see
      [final-answer-without-text.md](final-answer-without-text.md).
