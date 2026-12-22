# Support Agent feature map

Start with the user's action or symptom. Each entry gives the route, the expected result, and the checks that exercise it. Run the lowest tier that can prove the changed behavior.

- **Before T4 or T5.** Follow the [live test rules](live-test-rules.md) and use the [designated test instance](testing.md#the-test-instance-t4-and-t5). Check the running [image revision](live-test-setup.md#4-build-the-images) against the checkout and use the scenario's required model mode. Use `/absolute/test-instance` in the commands below as a placeholder for the designated instance directory.
- **Evidence.** Attribute results to the entry point, variant, and tier actually exercised. T4 uses the Slack test app and a deterministic model stub. T5 supplies gateway acceptance for its covered scenarios. Report missing prerequisites as **BLOCKED** and keep results in the change plan. [Evidence rules](live-test-rules.md#evidence)
- **Broad checks.** Use the [existing T4 and T5 suites](testing.md#scenarios-and-suites). Update this map when a user route, check, or coverage boundary changes.

## Slack

### See live multi-step progress in Slack

- **Ask.** Track what the assistant is doing during a long investigation or coding run. The checklist did not update or did not disappear after the answer.
- **Variants.** A simple question keeping the single-line status; a multi-step run updating its checklist through `update_steps`; a confirmed sandbox coding run showing deterministic plan milestones across single-model resume, two-model handoff, and mid-coding `ask_user` resume.
- **Entry point.** Mention the assistant in a Slack channel. The single transient status message starts as a single italicized line, upgrades in place on the same Slack `ts` into a Block Kit checklist card when steps are reported or a coding plan is being carried out, and deletes when the run ends.
- **Source of truth.** [Request progress in Slack](agent-progress.md) and [Coding plan progress](sandbox.md#coding-plan-progress).
- **Prerequisites.** An authorized channel request. Coding plan milestones require `CODING_MODE=sandbox` and a confirmed `PlanContract`. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/domain/run-status.test.ts test/domain/sandbox/coding-progress.test.ts test/runtime/sandbox-tools.test.ts`, `npm test --workspace @support-agent/slack -- test/native-run-status.test.ts`, and `npm test --workspace @support-agent/model-stub -- test/directives.test.ts` cover contract validation, escaping and 3,000-char bounds, throttling, `update_steps` capping, and deterministic coding milestones. T2 `tests/integration/native-live.test.ts` tests the driver's `statusChecklist` checks. T3 `application` phase `progress` exercises direct tool availability, CI repair exclusion, `guard()`, the 6-update cap, low `maxSteps` budgets, suspend/resume reset, handoff ownership closure, and stable `execution_policy_hash`. T3 `sandbox` verifies single-model confirmation, two-model handoff, follow-up non-seeding, and mid-coding resume reconstruction. T4 runs `stub/progress-checklist.json` to prove the same-`ts` upgrade and post-answer deletion in Slack. [Checklist contract](../apps/agent/src/contracts/run-status.ts) · [Coding progress](../apps/agent/src/domain/sandbox/coding-progress.ts) · [Progress scenario](../tests/live/scenarios/stub/progress-checklist.json)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/progress-checklist.json --run --switch-mode
  ```

  **Live acceptance.** Real-model voluntary `update_steps` calls are non-deterministic; T5 gateway regression (including `coding-publish.json`) is required before release.

- **Observable success.** Simple runs keep the single italicized status line; multi-step and implementing coding runs edit that same status message in place into a checklist card with a live activity footer, then delete it when the run ends.
- **Boundaries.** CI repair runs keep the ordinary single-line status without a checklist; GitLab mention runs post no Slack status. General checklists clear across `ask_user`/`propose_plan` suspensions; coding checklists reconstruct from durable workspace state. Re-edits strictly limited to `confirmation.inherited` paths are tracked live in-segment but cannot be distinguished from earlier-plan changes across a cold suspension until edited or checked again. [Request progress](agent-progress.md) · [Coding plan progress](sandbox.md#coding-plan-progress)

### Stop a running request

- **Ask.** Stop or abort the bot. It keeps working after I cancel.
- **Variants.** Cancel a held request, suppress its pending answer, then start another request. A bare `cancel` can also stop a run waiting for input.
- **Entry point.** Send `stop` in the original Slack thread to cancel active work and end the current CI watches. Use `cancel` to cancel the run alone. Both controls also accept a bot mention. `status` in that thread reports the current state.
- **Source of truth.** [Request progress and controls](agent-progress.md).
- **Prerequisites.** An authorized participant and an active request in that thread. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts` exercises bare `cancel` routing and controls while presentation is in flight. T3 `application` sends `stop` during routing-answer delivery and checks that the coding handoff ends before admission. T4 runs a held request, sends a mentioned `cancel`, checks the cancellation receipt and suppressed answer, then starts another request. [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Cancel scenario](../tests/live/scenarios/stub/cancel.json)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/cancel.json --run --switch-mode
  ```

  **Live acceptance.** The current gateway scenarios cover other journeys. Apply the repository's [release test rules](testing.md#which-tiers-a-change-needs) to intake or delivery changes.

- **Observable success.** Slack shows `Stopped.`, the held answer stays out of the thread, and the next request can receive its own answer.
- **Boundaries.** The T4 case uses a mention while work is held. The runner adds a mention unless the scenario opts out. Bare `cancel`, cancel while waiting for input, and cancel during presentation need their own evidence. The [adapter restart tests](../apps/slack/test/native-run-status.test.ts) exercise status-line cleanup after delivery. Progress indicators are best effort, so check the cancellation receipt and the thread for delivery. [Control behavior](agent-progress.md) · [Scenario runner](../tests/live/run.mjs)

### Ask for something later in the thread

- **Ask.** Remind me, check something again in two hours, tag someone tomorrow at 9, summarize the open items every weekday at 9, or check every 10 minutes and say something only once the deploy is done.
- **Variants.** A follow-up scheduled from a root message or a reply, with or without a mention to post, one-off or recurring on a cron schedule in the requester's time zone, one that posts only when its instruction's condition holds, and one cancelled with `stop`.
- **Entry point.** Ask the assistant in a Slack thread to do something at a later time. The assistant confirms the time with a Slack date and runs the instruction in the same thread when it is due.
- **Source of truth.** [Native answers](native-answer.md#slack-and-operations).
- **Prerequisites.** `FOLLOWUPS=on` on the agent, and the requester's current authority in the thread. In a thread with a confirmed plan a follow-up runs read-only on the thread's model and waits while a plan handoff or a restart continuation is pending.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/domain/followup.test.ts` checks the time window, the event ID per run, and a recurring schedule's zone, end, run cap and minimum interval; `npm test --workspace @support-agent/slack -- test/native-message-reads.test.ts` checks the thread read up to the firing time. T3 `application` phase `followups` schedules two follow-ups through the tool, cancels one with `stop` and checks that the other fires once, mentioning the requester its instruction asks for, read-only, as the requester, without the tool, reading the thread past its request; a recurring one moves to its next run after each run, skips a missed run without running it, and `stop` cancels it; in a thread with a confirmed plan one waits while a continuation is pending, then fires read-only in the coding phase, and the next coding run offers the tool; one stopped at its output limit records no outstanding stop; one that calls `stay_silent` sends nothing, records `silent` and no notice or stop, shows no status line, presents as silent, and the requester's next mention in the thread runs as usual. T5 `scheduled-followup.json` schedules one with a real model and waits for its answer in the thread; `recurring-followup.json` has the model schedule a recurring one with a cron, a time zone and an end that allows one run, and waits for that run. [Follow-up helpers](../apps/agent/test/domain/followup.test.ts) · [Thread reads](../apps/slack/test/native-message-reads.test.ts)
- **Observable success.** At the confirmed time the assistant posts the answer in the thread, with any mention the requester asked for, or nothing when the instruction says to post nothing this time; after `stop` nothing is posted.
- **Boundaries.** Recurring runs are at least 10 minutes apart and end after 7 days (at most 30 with an end date) or 50 runs, about eight hours at 10 minutes. A run cannot cancel its own follow-up once its condition is met; it reads the thread and stays silent after it reported, and `stop` ends it. Whether a run stays silent is the model's choice from the instruction. No listing, pausing or editing of pending follow-ups; `stop` cancels all of a thread's. A follow-up not admitted within an hour of its time is skipped without a notice; a recurring one moves on to its next run, and a revoked origin or authorization ends it. Whom a follow-up mentions is the model's choice: T3 checks only that the firing prompt carries the requester's mention, and no automated check proves a real model mentions the requester only when asked (a live check on 2026-12-08 mentioned the requester with and without "tag me", never the bot).

### Attach files to a request

- **Ask.** Ask about a screenshot, a PDF, a screen recording, a CSV export, a JSON or log snippet or another file attached to the request or to an earlier message of the thread.
- **Variants.** Uploaded files and Slack snippets; text with a leading byte order mark; a file the model cannot get (audio, a video that cannot be described or is over 15 MB, an external file, an empty or non-UTF-8 file, an image whose bytes are not its type, an encrypted or unparsable PDF, a PDF on the `openai` route); files past the token budget of one request or the task's 20 files or 20 MB; a PDF whose pages do not fit the tokens the request has left; a video whose short description leaves tokens for later files; a request whose every file was skipped; a mention with files while a run is working.
- **Entry point.** A mention, an automatic reply or an automatic new thread with files in a channel where the bot answers.
- **Source of truth.** [Slack inputs and their limits](slack-files.md#limits) · [Thread context](slack-tool.md#thread-context) · [Runtime attachments](native-answer.md#attachments).
- **Prerequisites.** Native inputs configured for the agent. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `apps/agent/test/domain/thread-inputs.test.ts` covers eligibility, the strict transport check, the selection order and every limit, also for a restarted conversation, a PDF's one-page floor and a video's 15 MB cap and 4,000-token reservation; `apps/agent/test/runtime/native-inputs.test.ts` counts the pages of a text, a scanned and a longer PDF, names an encrypted, truncated or mislabelled one, a page count below 1 or above 100, a metadata bomb and an aborted parse, and maps a PDF to each route, and skips a video without a reader, on a reader error or timeout or an empty answer, ends with a cancelled run, cuts a long description and maps the description to one text part on each route; `apps/agent/test/integrations/gemini-reader.test.ts` sends a video inline without tools and bounds, retries, times out and cancels its description; `apps/agent/test/runtime/context-budget.test.ts` counts a PDF by its pages and fits a full attachment budget beside the sandbox instructions, a large tool set and full repository rules; `apps/agent/test/integrations/providers/request-budget.test.ts` admits inline PDFs only with native inputs on and refuses PDF URLs and remote files; `apps/agent/test/runtime/vertex-stream.test.ts` sends a PDF on both Vertex routes; `apps/slack/test/native-agents.test.ts` forwards every attachment on a mention, an automatic reply and a new thread and refuses malformed lists. T3 `application` reads every text format and image, a JSON snippet, a byte-order-marked CSV, a PDF (as a document part with its receipt) and a video (as a described text part with its receipt, kept for a follow-up, with a fake reader), answers an unsupported-file-only request with the skip note, skips a non-UTF-8 CSV, a broken image, an unreadable download, an over-budget file, a PDF with too many pages, a video the reader cannot describe and a file past the task's limits, returns a video's unused tokens to a thread PDF, and keeps a mention with files from steering. T4 reads a CSV and a JSON file and answers a request that also carries an unreadable PDF (the stub model does not see the skip note; T3 checks it). T5 `answer-continuity.json` reads a fact only present in an attached PDF and one only shown in an attached video.

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/files.json --run --switch-mode
  ```

- **Observable success.** The answer uses the readable files and names any skipped file with its reason; no request gets a refusal because of a file.
- **Boundaries.** Try again, answer again and a routed coding run read the request text again, so their model does not hear about skipped files. Mastra Memory keeps the bytes sent, so later turns see the files of earlier turns until the context budget drops them.

### Correct a running request

- **Ask.** Tell the assistant something while it is still working, for example a correction, without stopping it.
- **Variants.** A mention during any run. An unmentioned reply during a read-only run outside planning and coding. A correction that arrives too late for the answer, or while the run asks a question.
- **Entry point.** The requester of the active run mentions the assistant with the correction in the same Slack thread.
- **Source of truth.** [Request progress and controls](agent-progress.md).
- **Prerequisites.** The requester of a run that is working in this process, and current `task.steer` authorization. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `apps/agent/test/runtime/corrections.test.ts` shows the correction in the next model request and in later history, and `apps/agent/test/runtime/context-budget.test.ts` keeps the request and its corrections under budget pressure. T1 `apps/slack/test/native-channel-commands.test.ts` adds the 👀 reaction without a new presentation. T3 `application` steers a held run once, refuses other participants and unmentioned replies to write-capable work, keeps redeliveries duplicates during and after the run, names a late correction in the answer and carries one across a question, also past a refused resume. T3 `sandbox` records a correction a coding run read as a requirement. T4 checks the 👀 and the late-correction line in Slack; T5 steers a held run's dependent tool steps.

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/steer.json --run --switch-mode
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/steer.json --run --gateway-ready
  ```

- **Observable success.** 👀 appears on the correction, no separate answer arrives for it, and the run's answer follows the correction or ends with the line that it arrived too late.
- **Boundaries.** Corrections stay in process memory until the run reads them; a restart drops unread ones. A correction with files gets the busy reply. Another participant's unmentioned reply stays silent and their mention gets a private refusal. An edited or deleted correction is not withdrawn.

### Quiet a thread or start its conversation over

- **Ask.** Stop the bot replying in this one thread. The bot keeps answering things nobody asked it. Make the bot forget this thread's conversation and start fresh.
- **Variants.** `!mute`, `!unmute` and `!restart`, by the requester or another channel member; a repeated `!mute` or `!unmute`; a redelivered command; at a channel's top level or in a thread without a task; `!restart` while a run works or a question waits. A command sent by a Slack app for a person, ending with its "Sent using" attribution.
- **Entry point.** Mention the bot with `!mute`, `!unmute` or `!restart` alone inside the thread.
- **Source of truth.** [Thread commands](channel-commands.md#thread-commands).
- **Prerequisites.** A thread where the bot already has a task, and the sender's current `task.start` authorization in the channel. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts` routes the commands to the agent before every other control, posts each public confirmation once on redelivery, sends the private hints and the busy refusal, and keeps a muted thread silent except for the requester's controls, also when the agent refuses a muted answer. T1 `npm test --workspace @support-agent/admin -- test/channel-commands.test.ts` classifies them and keeps them out of the admin command service. T3 `application` mutes as another member, refuses a muted automatic reply without a model call, unmutes on a mentioned request and on `!unmute`, starts the next request after `!restart` in a new model conversation that rereads the thread without the model-change notice, refuses a restart while a question waits, ignores a redelivered older `!mute` or `!unmute`, keeps a CI fix run out of the restarted conversation, shows a thread file again that the restarted conversation never saw, skips due one-time and recurring follow-ups in a muted thread without a run, also while a run of the thread is active and when the thread is unmuted before a pass saw them, and refuses an unmentioned correction or question answer when a `!mute` commits after the early check. T2 runs the driver's `command` step against a fake Slack. T4 mutes a thread, checks that an unmentioned follow-up gets no run and no reply, unmutes with a mention and restarts. [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Native checks](../tests/integration/mastra/durable-answer-vertical.ts)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/thread-commands.json --run --switch-mode
  ```

- **Observable success.** A public confirmation in the thread names who muted, unmuted or restarted it; while muted, unprompted replies, CI fix runs and scheduled follow-ups stay away, and controls still work; after a restart the next answer has no model-change notice.
- **Boundaries.** No channel-wide mute (use **Automatic thread replies** in `!config`) and no mute state in `status`. A restart keeps the coding phase, a confirmed plan, the workspace, merge requests, CI watches and follow-ups. T4 cannot tell a reread thread from a remembered one; the new model conversation is proven in T3. Live acceptance (T5) of a muted thread and of a restarted conversation with a real model is not automated yet.

### Continue a thread in a new one

- **Ask.** This thread has grown long; carry on in a fresh thread in this channel without losing what was said. Start a new topic from here but keep the background.
- **Variants.** `!fork <prompt>` in a thread with a task, from a muted or busy thread, by the requester or another channel member, by a trusted bot sender; at the top level, in a thread without a task, with files, without a prompt, or with another channel's mention first (private hints); with a used-up channel or workspace budget (private budget wording, nothing posted); a definite refusal after the root was posted (root deleted, private note); an ordinary mention in the new thread before the fork's own request (root kept, private note); a transient failure and Slack's redelivery; Retry, Resume and re-answer of the fork's first request; a later `!restart` or model change in the new thread.
- **Entry point.** Mention the bot with `!fork <prompt>` inside the thread to continue.
- **Source of truth.** [Fork](channel-commands.md#fork).
- **Prerequisites.** A thread where the bot already has a task, and the sender's current `task.start` authorization in the channel. T4 uses the registered test sender, test channel, and [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-fork.test.ts` posts the root and the link-back once with their metadata, keeps a mention in the prompt inactive in the root, finds a root and a link-back posted before a crash, fails closed on a cut history read, sends every hint and refusal privately, deletes the root only after a definite refusal, withholds the ack on a transient failure, and accepts a fork root as the source of its requester's run only for that requester and bot. T1 `npm test --workspace @support-agent/admin -- test/channel-commands.test.ts` classifies `!fork` with its literal prompt. T1 `npm test --workspace @support-agent/agent -- test/application/reanswer.test.ts` re-answers a fork's first answer with its full prompt and refuses once the `!fork` message changed. T1 `npm test --workspace @support-agent/model-stub` keeps directives in the source block inert. T3 `application` records the fork once, freezes its root once, admits the sender's request in the new thread with the decoded prompt and the source thread as background once per model conversation, carries the names of the people in the source and the new thread from the adapter's read to the model's prompt, answers a redelivery with the same run, settles an ordinary request in the new thread as in use, marks a definite refusal once and refuses ordinary requests in its root silently, also after the deletion, and freezes a found root that holds a request as in use. T2 runs the driver's `fork` step against a fake Slack. T4 forks a thread and checks that the answer in the new thread uses a fact from the source thread. [Adapter tests](../apps/slack/test/native-fork.test.ts) · [Native checks](../tests/integration/mastra/durable-answer-vertical.ts)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/fork.json --run --switch-mode
  ```

- **Observable success.** One new top-level message in the channel names the sender and links the source thread, the sender's answer follows in its thread, and the source thread says "Continued in" with a link; refusals reach only the sender.
- **Boundaries.** Same channel only. Files and the source thread's follow-ups, watches and merge requests stay behind. When Slack stops redelivering before the fork finished, it stays as far as it got (the best-effort tails in [Fork](channel-commands.md#fork)). Live acceptance (T5) of the source background with a real model is not automated yet.

### Send written feedback about the bot

- **Ask.** Tell the people who run the bot what went wrong, in words, not only with a vote. Where does feedback about the bot go?
- **Variants.** `!feedback` alone or with a draft, at a channel's top level or in a thread; a long draft; empty or invalid text; a second send of the same form; an expired form, a form from before a re-pair, a sender who left the channel; reading and deleting a report as an admin, member or guest.
- **Entry point.** Mention the bot with `!feedback` and optional text, click **Send feedback** in the private reply, edit the form and send it. Reports appear in Application Settings under **Analytics → Written feedback**.
- **Source of truth.** [Feedback](channel-commands.md#feedback).
- **Prerequisites.** A paired workspace, an enabled channel, the sender's channel membership and current `task.start` authorization there. Deleting needs an admin session in the settings UI.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/channel-commands.test.ts -t "written feedback"` classifies the command, grants and opens the form, normalizes and validates the text, stores one report for a concurrent double submit, refuses another requester, an expired grant, a re-pair and a disabled channel, and keeps reports when the channel is deleted. T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "feedback"` checks channel membership on the internal routes, the Analytics listing, and that only admins delete, with an audit entry. T1 `npm test --workspace @support-agent/admin -- test/analytics-page.test.ts` renders the section with escaped literal text and thread links. T1 `npm test --workspace @support-agent/slack -- test/channel-commands.test.ts -t "written feedback"` covers the private button, the form, the private thanks and inline refusals. T3 `settings` stores one report for a double submit from two processes on PostgreSQL. [Admin tests](../apps/admin/test/channel-commands.test.ts) · [Adapter tests](../apps/slack/test/channel-commands.test.ts) · [PostgreSQL tests](../apps/admin/test/postgres.test.ts)

  **Live acceptance.** The command changes Slack intake, so the gateway suite (T5) must pass on the test instance before release; until then, live acceptance is BLOCKED. No gateway scenario covers the form itself, because the live driver cannot click buttons or send forms. Record that separately: on the test instance, send the command, open and send the form, find the row under Analytics, delete it and check the audit entry.

- **Observable success.** The sender sees a private button, a prefilled form and a private thanks; the report appears once under **Analytics → Written feedback** with channel, sender, thread link and text.
- **Boundaries.** No notification to operators in Slack or by mail, no thread content or run IDs in a report, and no rate limit beyond one report per form. The list shows the newest 50 reports and ignores the page's filters.

### Retry a run that stopped without an answer

- **Ask.** Retry work after the assistant stopped or failed without an answer.
- **Variants.** Slack app attribution is accepted on requester commands. A stopped automatic answer retries with read-only authority. A stopped coding run retries in its original phase.
- **Entry point.** The original requester presses Try again on the stop or failure notice, replies `continue` or mentions the assistant with `retry` in the same Slack thread. Other mentioned questions about the stop can use the authorized read tools. A requester `stop` or the original requester’s `cancel` ends the retry opportunity.
- **Source of truth.** [Request progress and controls](agent-progress.md).
- **Prerequisites.** An outstanding stop, the original requester, current thread authorization and the unchanged original Slack message. A failure notice records the stop only for the thread's current Slack request without files, CI fix or follow-up origin, cancellation, open stop or unconfirmed publication in the thread; otherwise it has no button. A CI fix or follow-up run that stops without an answer records no outstanding stop.
- **Checks.** T1 uses scripted Vertex and Anthropic streams for discarded tool calls, retry bounds, billing and provider ambiguity. T3 `application` exercises cold resume, concurrent admission, original request recovery after memory eviction, owner changes, read-only MCP, cancellation and a CI fix run's length stop without an outstanding stop. [Length fixtures](../apps/agent/test/runtime/length-guard.test.ts) · [Native admission checks](../tests/integration/mastra/durable-answer-vertical.ts) · [T4 Slack stop, read-only status and fresh retry](../tests/live/scenarios/stub/output-cap.json)
- **Observable success.** One fresh run starts, even if the request is redelivered. Status questions preserve the outstanding stop. A length stop names its confirmed publications and suppresses partial text; the agent log line `native length stop` records the model, output budget, retries and limit.
- **Boundaries.** Automatic intake uses read-only authority. An unmentioned reply in a thread with a confirmed plan, a planning/coding phase or an outstanding stop needs an explicit mention to start work. A pending question takes precedence over a text continuation. The Try again button can consume only the stop on its own notice.

### Keep a coding run going through an agent update

- **Ask.** The agent was updated while it was coding or planning. Does the work continue?
- **Variants.** A coding run, a planning run before or after the plan was confirmed, a run inside a publication, a requester message or `stop` that arrives first, a refused continuation.
- **Entry point.** None: the thread gets "I was updated and am continuing." and then the run's progress and answer.
- **Source of truth.** [Coding runs continue after a restart](native-answer.md#coding-runs-continue-after-a-restart).
- **Prerequisites.** Sandbox mode with Slack delivery, and a graceful shutdown (SIGTERM).
- **Checks.** T1 [`deploy-continuation.test.ts`](../apps/agent/test/application/deploy-continuation.test.ts) covers the cut before the abort, a publication finishing first, the publication refusal while fenced, a run that ends or hands its plan over while the shutdown waits, admission once with the cut run's fields, and the owner-changed, duplicate, deferred and refused cases and the limit; `server.test.ts` covers the cut before the wait for an open presentation. T3 `application` checks that a process killed after a step keeps that step in PostgreSQL memory.
- **Observable success.** One continuation line, no failure notice, one merge request per task. Agent log lines `native run preempted` and `native continuation`.
- **Boundaries.** A killed process (no graceful shutdown) and every other kind of run get the failure notice with Try again. At most three continuations per request. A correction the cut run had not read is lost.

### Answer the bot's follow-up question

- **Ask.** The bot asked me a question. Resume a paused request or find out why my reply was ignored.
- **Variants.** A plain reply from the requester, an offered answer button, and the explicit `continue <answer>` command. A plain reply to a pending plan, cross-post card or [MCP approval card](mcp.md#approve-an-expensive-call) that @-mentions someone else and not the bot, outside a quoted line, is left alone ([thread replies](thread-replies.md)).
- **Entry point.** Reply in the original thread while the question is open. The requester can reply without a mention or click an offered answer. Use `@Support Agent continue <answer>` for the explicit control.
- **Source of truth.** [Question and continuation behavior](agent-progress.md).
- **Prerequisites.** The original thread has a pending question. Plain replies and buttons use the original requester. The explicit control checks the sender's current authorization. T4 uses the [stub suite prerequisites](testing.md#t4).
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts` exercises the plain reply, button, and explicit continuation routes. T4 posts a question, sends the requester's reply without a mention, checks resumption, and probes isolation in another thread. [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Ask/resume scenario](../tests/live/scenarios/stub/ask-resume.json)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/ask-resume.json --run --switch-mode
  ```

  **Live acceptance.** The current gateway scenarios cover other journeys. Apply the repository's [release test rules](testing.md#which-tiers-a-change-needs) to intake, delivery, or orchestration changes.

- **Observable success.** The open question resumes the original run with the reply, and the response stays in its original thread. After a requester cancels or stops a confirmed coding run, the next coding request shows the plan again. Confirm plan resumes work on the kept checkout. A coding plan shows its deliverable before confirmation and, for a merge request, each planned repository's target branch (T1 `plan-contract.test.ts`); a sandbox-mode clone of a ref that is not a branch, or of another ref than the thread's checkout, is refused (T1 `checkouts.test.ts`, `sandbox-tools.test.ts`). T1 exercises the sandbox-only publication refusal after a resume, and T3 `sandbox` exercises it after the named coding model takes over. T3 `sandbox` also fails the closing model request of a route and of a confirmed plan and still sees one transition notice and one next run each. [Plan tool tests](../apps/agent/test/runtime/sandbox-tools.test.ts) · [Coding handoff tests](../tests/integration/mastra/native-sandbox-vertical.ts)
- **Boundaries.** The T4 recipe uses an unmentioned text reply. Use the T1 interaction cases for button and `continue <answer>` routing, the T3 `application` deploy-fence case for admission refusals, and check restart recovery separately when changing persistence. [Ask/resume scenario](../tests/live/scenarios/stub/ask-resume.json) · [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Continuation state](agent-progress.md)

### Start a merge request from an answer

- **Ask.** The answer names the code fix. Let the assistant make it.
- **Variants.** An answer to a mention or to an unmentioned reply (read-only). A channel with its own planning model or with one model. A long answer sent as a preview and a file.
- **Entry point.** The requester presses Create MR under the answer, then confirms the plan in the thread.
- **Source of truth.** [Create MR](sandbox.md#sandbox-mode), `offer_change` and the admission in the agent service.
- **Prerequisites.** `CODING_MODE=sandbox`, `CODING_PUBLISH=on`, a ready GitLab assignment in the channel, and a thread without a confirmed plan or publication.
- **Checks.** T1 covers the prompt's fence, the button's delivery (long answer, post without charts; none for a stopped or routed run or a preview without its file), each admission refusal and the adapter's click: a double click, a later press and every private notice. T3 `sandbox` offers from a read-only reply without coding tools, refuses another person and a revoked requester, starts one run for presses at once, plans on the planning model without a sandbox, hands the confirmed plan to the coding model with the click as its recorded request, refuses presses during an open stop or plan, resumes a stopped change, and checks which kinds of run have the tool. [Admission tests](../apps/agent/test/application/create-change.test.ts) · [Delivery tests](../apps/agent/test/application/long-answer-delivery.test.ts) · [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Sandbox checks](../tests/integration/mastra/native-sandbox-vertical.ts)
- **Observable success.** One plan question appears in the thread. Nothing runs in the sandbox before Confirm plan.
- **Boundaries.** Scripted models call the tool in T3. When a real model offers the button, and Slack's rendering of it, need T5; there is no T4 or T5 scenario yet.

### Answer again after a Not helpful vote

- **Ask.** The answer missed the point. Say why and have it answered again: the same way, thinking harder, on a stronger model or on the other model family.
- **Variants.** Pressed by the requester or by another channel member. A reason with or without details, or **No answer needed**, which offers no retry. A second voter on the same answer. An answer on a model inside or outside `REANSWER_LADDER`, at any effort.
- **Entry point.** Anyone presses Not helpful under the answer and sends the form; the voter presses a button in the private message that follows.
- **Source of truth.** [Answer feedback](native-answer.md#slack-and-operations), the offer and the re-answer admission in the agent service, `apps/agent/src/application/reanswer.ts`.
- **Prerequisites.** The thread's current, delivered answer to a plain request; `REANSWER_LADDER` for the model buttons.
- **Checks.** T1 covers the buttons per model and effort, the ladder's parsing, the prompt's quoting, the offer for each voter, each admission refusal (also of **No answer needed**), the requester's identity and a restricted run for another presser, the pinned model and effort, the thread staying on a switched model, and the adapter's form, submission, private offer and its fallback, press with and without Slack's message and thread timestamps, duplicate and private notices; the admin test stores the reasons and shows them on Analytics. [Admission tests](../apps/agent/test/application/reanswer.test.ts) · [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Admin tests](../apps/admin/test/app.test.ts)
- **Observable success.** A private thanks with the buttons and nothing public in the thread, one new answer there after the first press, its model and effort in the footer, and the model-changed notice for a model button.
- **Boundaries.** T4 and T5 can't click Slack buttons or open forms: a vote and a press need a person in the test channel. Which container fields Slack sends for a click in an ephemeral message is not established; the adapter works with and without them, and the press's log line (`reanswer pressed`) shows their names.

### Find out what was published after an interruption

- **Ask.** The agent stopped while publishing. Which changes reached GitLab?
- **Variants.** A draft transition, a ready restoration, a push, an upload, a new or existing merge request, or a completed publication awaiting an answer.
- **Entry point.** Read the recovery notice in the coding thread after the agent restarts.
- **Source of truth.** [Sandbox publication](sandbox.md#publication).
- **Prerequisites.** An admitted publication attempt and a restarted agent with access to the task's retained workspace.
- **Checks.** T1 reads the journal before a follow-up push and during ready restoration, and checks that a refused or uncertain merge request creation names the task branch and the commit last confirmed on GitLab and that a target that is not a branch refuses before any publication work (`sandbox-publish-outcomes.test.ts`). T3 `application` exercises the one-shot Slack notice after a process restart. T3 `sandbox` checks the same six interruption points against real local Git remotes and a synthetic GitLab API. [Crash fixture](../tests/integration/mastra/publication-crash.ts)
- **Observable success.** Each project has its own outcome. The notice identifies an unconfirmed push, upload, or MR write and links a known MR.
- **Boundaries.** When a remote write has no acknowledgement, a person checks GitLab before retrying.

### Check how the bot verified a coding change

- **Ask.** Which repository CI jobs did the coding change pass?
- **Variants.** A passing job, a failure reproduced on the base, a job that has yet to run, or a job that requires GitLab.
- **Entry point.** Open the task merge request from the coding thread and read **How I verified**.
- **Source of truth.** [Sandbox publication](sandbox.md#publication).
- **Prerequisites.** A confirmed coding plan, a GitLab checkout and sandbox publication enabled.
- **Checks.** T1 exercises a matching base failure and a different candidate diagnostic. T3 `sandbox` runs a repository-defined job and reports a job that needs a runner image. [Publisher tests](../apps/agent/test/runtime/sandbox-publish.test.ts) · [Native sandbox checks](../tests/integration/mastra/native-sandbox-vertical.ts)
- **Observable success.** The MR names the job and its result or the reason it is unproven. A failed local job blocks publication unless the job has matching base evidence or a recorded pre-existing reason, and another check passed.
- **Boundaries.** Sandbox job evidence covers the derived scripts at the candidate tree. The pipeline watch reports the GitLab runner's outcome.

### Keep a requested change when CI fails

- **Ask.** Keep an explicitly requested behavior when repairing a failed pipeline.
- **Variants.** Original request, a follow-up on the same commit, a request received while CI runs, and a repair that requires clarification.
- **Entry point.** Ask for a change in the coding thread and let the task MR's pipeline run.
- **Source of truth.** [Pipeline watch](sandbox.md#the-pipeline-watch).
- **Prerequisites.** A watched task MR, automatic repair enabled and a failed job the sandbox can fix.
- **Checks.** T1 compares selected failed jobs against the recorded target commit, including cut traces, pagination and zero repair budget. It also exercises per-publication job clearance, missing acceptance cases, guarded draft transitions and requester stops before repair admission and ready writes, and fix admission with new requester input, legacy watches, and recovery after a fresh or reused commit. T3 `sandbox` exercises the scripted fix, its question, and the publication after the requester answers, a stop during a fix before push, a participant closing one task MR, and a ready MR returning to draft before a follow-up push with open CI items. [Watch tests](../apps/agent/test/application/ci-watch.test.ts) · [Native sandbox suite](../tests/integration/mastra/native-sandbox-vertical.ts)
- **Observable success.** When lint conflicts with a requested change, the bot asks in the thread and the branch head holds until the requester answers.
- **Boundaries.** Automatic repair requires a workspace with only the watched checkout and no provided Git dependencies. T3 uses a scripted model. T5 `coding-babysit.json` is the release gate for the actual model.

### Follow a task merge request in one status message

- **Ask.** See a task MR's state in the thread without a new message for each pipeline step.
- **Variants.** Watch passes, merge or close, an end where a person must act, a restart with a saved message, an MR opened before the switch, and the switch off.
- **Entry point.** Publish a task MR with `CODING_MR_STATUS=on`.
- **Source of truth.** [The status message](sandbox.md#the-status-message).
- **Prerequisites.** `CODING_PUBLISH=on` and `CODING_MR_STATUS=on`.
- **Checks.** T1 exercises the record from a confirmed publication that created the merge request and its recovery (also after a lost creation answer, before the pending publication goes and before a stop removes it; an update adds no record), the text per state, a cleared hash before a changed edit, a pending publication of another project that leaves a merge request to the pass, the head pipeline of a merged merge request, a skipped identical edit, the 10-minute read throttle and per-pass bound counted in reads, a stop when fenced, one notice at merge or close and its retry when it surely did not reach the adapter, a record that ends only once its message shows it, the watch's ends with and without a record, the adapter endpoint with its saved-timestamp check and its installation check before each write, and the configuration. T3 `application` checks the table, its grants, the merge request notice claim release and the migrations. [Status tests](../apps/agent/test/application/mr-status.test.ts) · [Watch tests](../apps/agent/test/application/ci-watch.test.ts) · [Adapter tests](../apps/slack/test/native-mr-status.test.ts)
- **Observable success.** One app message per task MR, edited in place; a new message only when a person must act and once at merge or close.
- **Boundaries.** No stub scenario: the message needs a published task MR, and a stub scenario takes no tool. T5 `coding-babysit.json` checks it through a real pipeline watch. Comments are counted, never read (only [digests](#get-new-comments-on-a-task-merge-request-in-slack) read them).

### Ask for a change on a task merge request from GitLab

- **Ask.** A reviewer mentions the bot in a comment on a task MR and gets one narrow change pushed and a reply in the discussion, without going to Slack.
- **Variants.** A Developer's comment on a task MR (ready or draft), a person's push since the last publication or a lost checkout (rehydrated), a busy thread (queued, also once a push resolved its To-Do), a restart with queued and recorded To-Dos, a comment on another MR or another bot user's task MR, or on one closed or merged since the last status refresh (scope refusal), a discussion read that was cut off or a single discussion past the size bound (left pending), a discussion page past the size bound (read again smaller), unpublished Slack changes in the checkout (also after a person's push), a checkout without a confirmed publication or a retargeted MR (refused), another project's checkout or git dependency in the thread's workspace (admitted when the author is a Developer there too; otherwise the workspace access refusal, also for a role withdrawn or a project added before the run starts), workspace records that can't be read or name another GitLab host (unavailable refusal), an author below Developer or without an active membership (access refusal), a requester who lost the authority, left the channel or deleted the request (authority refusal), an unconfirmed publication in the thread (unavailable refusal), a Slack message while a mention run is active (no steering), a To-Do page past the size bound (read again smaller; queued mentions still answered), the bot's own comment, a group's mention, a longer username or a mention only in code (also a fence after a list-item or block-quote marker) without the bot's own (passed over, no reply), a queued mention whose author edited the bot out (recorded `done`), a mention at the end of a long comment (seen whole; the prompt keeps its passage), a file an earlier Slack run used and that was deleted since (not the mention run's input), a request thread Slack removed (authority refusal), a run whose presentation fails or whose answer was withheld after a revocation (one fixed refusal, with the commit link when the run already pushed to the MR), an answer a transient Slack error left retained (withheld with the refusal's reply claim), an admitted mention run interrupted more than six hours before a restart (still presented), a reply (answer, notice or refusal) that failed before its dispatch or never left the tool runtime (sent again by the next pass), a later Slack run in the thread while such a reply waits (the fixed refusal), and the switch off.
- **Entry point.** Comment `@<bot> <change>` on a task MR with `CODING_MR_MENTIONS=on`.
- **Source of truth.** [GitLab mentions](sandbox.md#gitlab-mentions) · [the operations](gitlab.md#gitlab-mentions).
- **Prerequisites.** `CODING_MODE=sandbox`, `CODING_PUBLISH=on` on the agent and the tool runtime, `CODING_MR_STATUS=on` and `CODING_MR_MENTIONS=on`; a project or group access token whose bot user people mention.
- **Checks.** T1 exercises the operations and the tool runtime's reply check, the To-Do pass (each outcome, its order, a recorded To-Do only closed, a busy thread queued and admitted from the table, a queued mention refused once its MR merged, another assignment's MR, an MR GitLab answers as closed or merged (the scope refusal also for a Reporter or another project in the workspace), a shared GitLab instance read through a channel that still holds it, never one that gave it up, a cut discussion read left pending, an oversized discussion page read again in smaller pages and a single oversized discussion left pending, another project's checkout or git dependency in the workspace (admitted for a Developer of each, read once per project and no extra read for one project; the workspace access refusal below Developer, without membership, on a 403, or for an inactive, awaiting or foreign membership there; left pending on a timeout or rate limit; the unavailable refusal for unreadable records or another host, with no other membership read), a 403 on the MR's own project (the access refusal), an inactive, foreign or awaiting membership, small To-Do pages and an oversized one read again, one action's To-Dos answered when the other's can't be read, queued mentions answered without a To-Do read, a comment without the bot user's own mention passed over without a record or reply, the admission recorded and the status line written before the presentation starts), a failed presentation's one fixed refusal (its reply claim withholding a retained answer, the commit link of the run's confirmed push to that MR, its status line once confirmed, and a restart's recovery of an admitted mention run without a reply however late), every reply (answer, notice, fixed refusal) through one send that reads and checks before it takes the reply claim immediately before the dispatch: a failed read (the tracked MR, the refusal marker, the publication receipts), the mentions switched off, or a reply the tool runtime refused before its POST or that failed before it went to the runtime, a readiness timeout for example, gives the claim back with an attempt (the answer, a stopped run's notice or the refusal with its commit link sent again by the next pass, also once a later Slack run owns the thread, then as the fixed refusal; the last attempt or a final refusal ending in the fixed refusal, the refusal's own last attempt keeping its claim; a reply that may have reached GitLab keeps its claim; a reply whose claim's write failed sent again by the next pass, without an attempt; a mention run's answer sent without the Slack footer's marker read), the mention run's input check scoped to its own inputs, the reply text (no `@` or `@` entity that names anyone, the publication line's room, the commit link after a length stop, and in the failure notice of a run that stopped without an answer and the one reply of a run stopped from Slack) and the prompt (the comment's own field), a run refused before its first step (its access, workspace access or unavailable marker turns its answer or notice into that fixed refusal once, also after a restart and a reply retry, settled `refused_access` for an access refusal), the resume of a checkout (the author's role read again on every project of the workspace first, the MR's project first: a denial there gives the access refusal, on another project the workspace access refusal, a GitLab failure or records of another host or with a non-positive project ID the unavailable one, each before any other read; an unconfirmed publication also with its checkout gone, unpublished changes also after a person's push, and a retargeted MR refused; an unchanged checkout cloned again at a person's push), the refused mention run's tools (no checkout read, no acceptance evidence read or recorded), the steering target (never a mention run), the `publish` result's draft state, the clone of a task branch at a head and the publication on a person's push, a ready MR kept ready by the watch and its fix runs, the mention run's tools, instructions (the comment approves the run, not a plan) and policy hash, its model without Slack channel memory or channel name, its reviewer without the Slack request but with the fenced GitLab request as the scope that supersedes the plan (in its review input; the reviewer's system prompt stays the shared one), the discussions read never a model tool, Slack's 403 for a mention run's verified revocation or deletion, also a thread Slack answers `thread_not_found` (503 for a failed or cut read, and for any other run's check, whose tombstoned request keeping the requester still passes), the configuration and the migration. T3 `application` phases `gitlab-mentions` and `gitlab-mentions-cold` record a refusal once and keep a busy mention queued across a restart, then admit it after its To-Do is gone and settle its run, read the To-Dos through the channel that holds the instance, not a newer one of the same instance that gave it up, check the table's grants, and give a reply claim back only through the release function, which counts the attempts; a stopped mention run's notice whose claim was given back waits for the next pass until a claim takes it or it is acknowledged, and so does a refusal whose claim was given back in a thread another run owns now, and the retained answer or recorded notice of an admitted mention's run whose claim was never taken, until a claim takes it or the mention is settled. T3 `sandbox` sends a mention on the MR of a thread whose workspace also holds another project where the author is a Reporter (the workspace access refusal, `refused_access`, no run), then, in a thread whose one checkout is of the second project and which holds the first as a git dependency, one by a Developer of both on a ready MR after a person's push: both memberships are read at admission and again at the run's start, the run rehydrates the checkout at the person's commit, in its own model conversation without Slack reads, channel memory or repository acquisition, runs the plan's candidate again, pushes on that commit (which resolves the To-Do, as GitLab does), keeps the MR ready and replies once with the commit link; then a mention whose requester left the channel gets the authority refusal and no run. [Pass tests](../apps/agent/test/application/gitlab-mentions.test.ts) · [Recovery tests](../apps/agent/test/application/mention-recovery.test.ts) · [Reply tests](../apps/agent/test/application/mention-reply.test.ts) · [Mention helpers](../apps/agent/test/domain/publication/mentions.test.ts) · [Resume tests](../apps/agent/test/domain/publication/resume-task-mr.test.ts) · [Publisher tests](../apps/agent/test/domain/publication/publisher.test.ts) · [Write tests](../apps/agent/test/integrations/gitlab-writes.test.ts)
- **Observable success.** One reply in the comment's discussion with the pushed commit's link, the To-Do done, and the Slack status message edited; no Slack message of its own.
- **Boundaries.** No stub or gateway scenario exists yet; live acceptance is BLOCKED until a gateway scenario on the test instance covers it. Only comments (not the description) and only To-Dos of the token's user are read, at most once a minute; no webhook.

### Get a review as comments on the merge request

- **Ask.** "Review this merge request: <link>", for one or several merge requests. Why did the bot not comment? Where are the points?
- **Variants.** One or several merge requests on one card; **Start review**, a typed reply, another person's click, no answer; a comment on an added, removed or unchanged line, in a renamed file, or without a line; more than 10 points; a second request, **Try again** or a new push; a closed or merged merge request, one from a fork, one that changed during the review; a failed or unconfirmed comment; no time left; GitLab taken from the channel or the setting turned off while the card waits; a run that is stopped, killed or ends at a limit after its first comment.
- **Entry point.** Mention the assistant in a channel with GitLab and ask for a review with the merge request's link. The model calls `confirm_review`, which shows a card with **Start review**.
- **Source of truth.** [Review comments](gitlab.md#review-comments).
- **Prerequisites.** `GITLAB_REVIEW_COMMENTS=on` and `CODING_PUBLISH=on` on the agent, `CODING_PUBLISH=on` on the tool runtime, a GitLab instance assigned to the channel whose token may comment.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/integrations/gitlab-review-comments.test.ts test/application/review-comments.test.ts test/application/instructions.test.ts test/application/presentation.test.ts test/application/deploy-continuation.test.ts test/application/coding-config.test.ts` covers the shared instruction to mention whoever posted the merge request, the place of a line in a diff, both operations and their refusals in the runtime, the merge request URL, the card and its size, every outcome of a click and of a comment, one review per version, no comment sent twice in a run, the time limit, the notices and the setting. T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts` covers another person's click. T3 `application` (`review-*`) runs it on PostgreSQL with a scripted model: who gets the tools, a review in a planning and in a coding thread, 25 points in three calls, a repeated point, a typed reply, a cold restart before the click, a run killed after its first comment and **Try again**, a run that continues after an update, a stop and an output limit. T3 `tools` (`gitlab-review-comment-*`) sends both kinds of comment through the built runtime image and the egress proxy, and checks every refusal.

  **Live acceptance.** No stub or gateway scenario covers it: the harness sender is a bot and never gets the tools. Live acceptance is BLOCKED until the manual check under the [live test rules](live-test-rules.md) passes: a review with comments on an added, a removed and an unchanged line and in a renamed file, and questions about a merge request, which must show no card.

- **Observable success.** Every point is a comment on the merge request, and Slack has a short summary with the link; the agent logs one `review_comment outcome=posted` line per comment.
- **Boundaries.** Whether the model asks for the card only when someone wants a review, which points it finds, and whether its Slack answer mentions the person who posted the merge request when someone else asked, needs a live check. The bot never resolves threads, approves or merges. [Rules](gitlab.md#review-comments)

### Get new comments on a task merge request in Slack

- **Ask.** The requester wants to see new GitLab comments on a task MR in its thread without opening GitLab.
- **Variants.** `@<bot> watch !<number>` for an open task MR of this thread, a repeated `watch` (the 7 days count again), `@<bot> stop watching !<number>` (that MR only), `@<bot> stop watching` (all of the requester's in the thread), an MR of another thread or a closed one (fixed refusal), another person's reply (fixed refusal), a number two projects of the thread share (fixed refusal with both links), the phrase while a plan waits (the plan keeps waiting), new comments, also while a pipeline watch runs, an edit with and without a changed text, a reopened discussion, a comment in a discussion resolved before it was first seen, an internal note (never shown), a waiting comment that is deleted, edited or made internal, a discussion too large to read (left out), the bot's own comment, a comment that mentions the bot (with `CODING_MR_MENTIONS=on`), several comments within minutes (one digest), more than 10 digests a day (the next day), a merge, a close, 7 days without a digest, the channel without the GitLab instance, the instance assigned but not ready (the digest waits), a restart with comments waiting, and the switch off (an ordinary request).
- **Entry point.** Reply `@<bot> watch !<number>` in the thread of a task MR with `CODING_MR_DIGESTS=on`.
- **Source of truth.** [Comment digests](sandbox.md#comment-digests).
- **Prerequisites.** `CODING_MODE=sandbox`, `CODING_PUBLISH=on`, `CODING_MR_STATUS=on` and `CODING_MR_DIGESTS=on`.
- **Checks.** T1 reads the phrases, checks the opt-in and the stop for one MR (thread, number, requester, an ambiguous number, the switch off) and its fixed answers without a run, the adapter's one post of the answer, also past a waiting plan, the comment count from the pipeline watch's read, more watched merge requests than one pass takes, an assigned instance that is not ready, the cursor and every skip rule, waiting comments updated or dropped by a later read, a discussion too large to read, the timing, the daily limit, the 7 days, the ends with their one note, a failed send tried again, the discussion reads only on a change and only with digests on, grouping, escaping and bounds, and the configuration and migration. T3 `application` phases `mr-digests` and `mr-digests-cold` opt in and keep a waiting comment across a restart, which sends it once and ends the digest at the merge. [Pass tests](../apps/agent/test/application/mr-digests.test.ts) · [Command tests](../apps/agent/test/application/mr-digest-command.test.ts) · [Digest tests](../apps/agent/test/domain/publication/mr-digest.test.ts) · [Phrase tests](../apps/agent/test/domain/mr-digest-command.test.ts)
- **Observable success.** A fixed confirmation in the thread, then one message per batch of new comments with a link to each discussion, and one note when the digests stop.
- **Boundaries.** No stub or gateway scenario exists yet; live acceptance is BLOCKED until a gateway scenario on the test instance covers it. New comments are seen at the status pass's read, at most once every 10 minutes per MR, or at the pipeline watch's read while one runs; not while a run of the thread is active. A digest is built without a model, but a model can read it later as an ordinary thread message.

### Accept a verification item on a published change

- **Ask.** Accept the missing case or a failure proven on the target branch for this merge request.
- **Variants.** Decide while CI runs or after the watch ends, including after an agent restart.
- **Entry point.** Reply `accept` in the coding thread and copy the command for the item.
- **Source of truth.** [Requester controls](sandbox.md#the-pipeline-watch).
- **Prerequisites.** A current task MR with a missing case or target-proven failure and a participant authorized to close it.
- **Checks.** T1 checks Slack routing and item eligibility. T3 sandbox exercises the decision during CI and after watch removal and restart. [Slack routing tests](../apps/slack/test/native-channel-commands.test.ts) · [Watch tests](../apps/agent/test/application/ci-watch.test.ts) · [Sandbox suite](../tests/integration/mastra/native-sandbox-vertical.ts)
- **Observable success.** The agent records the decision on that publication. Every open item must clear. A failed selected pipeline requires a current proof and an explicit decision for each blocking job.
- **Boundaries.** T3 uses synthetic events. The designated Slack instance remains the release gate.

### Ask who is on call or who responded to an alert

- **Ask.** "Who is on call for this service now or tonight?", "Who gets notified when it breaks?", "Is someone aware of this alert?"
- **Variants.** A service (Datadog monitor first, then its `@opsgenie-…` handle), an Opsgenie team or schedule name, a description word, an on-call time up to 90 days ahead; an alert link, tiny ID, alert ID or Datadog alias.
- **Entry point.** Mention the assistant in a channel with an assigned, ready Opsgenie instance. The model calls `opsgenie_routing` or `opsgenie_alert_status`.
- **Source of truth.** [Opsgenie](opsgenie.md).
- **Prerequisites.** An Opsgenie instance with an API key, assigned to the channel; for service questions also a Datadog instance.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/integrations/opsgenie-api.test.ts test/integrations/opsgenie-provider.test.ts test/integrations/opsgenie-runtime.test.ts test/application/opsgenie-read.test.ts` checks the read-only sender, target resolution, the routing chain, the alert answer and the runtime handler's refusals. T3 `tools` reads the routing chain through the CLI runtime and the egress proxy, with every request a `GET` on a read template. [Provider tests](../apps/agent/test/integrations/opsgenie-provider.test.ts) · [Tools suite](../tests/integration/mastra/native-tools-vertical.ts)
- **Observable success.** The answer names the routing rules, escalation steps, enabled alert policy names and on-call logins, or the alert's status and who acknowledged it, and names people without mentioning them.
- **Boundaries.** Unit and T3 tests use synthetic fixtures. Whether the model follows the Datadog handle and the deployment's conventions needs a live T5 check on the test instance.

### Have the bot read a link or search the web

- **Ask.** "What does <https://example.com/page> say about X?", "Search the web for the release notes of Y", or a question after the bot already read private tools in the thread.
- **Variants.** A link sent as `<url>`, `<url|label>` or plain text, in the request, an earlier message, a correction or a typed answer to a question; a pressed option that carries a link; a link from the run's own search results; a URL the model built or changed, or one a tool returned; a Create MR run and its retry; a conversation before and after a private tool ran (also in Code Mode), across a question, a restart of the agent and later turns; `!restart`; `!fork` of a latched thread and of its fork; Studio chats and their later turns; a latch write that fails; `WEB_LOOKUP_TAINT_MODE` `enforce`, `log` and `off`.
- **Entry point.** Mention the assistant in a channel with a ready `webFetch` or `webSearch` assignment, or chat in Studio. The model calls `web_fetch` or the provider's hosted `web_search`.
- **Source of truth.** [Web lookups after private reads](native-answer.md#web-lookups-after-private-reads) · [Code Mode](code-mode.md).
- **Prerequisites.** The page reader for `web_fetch`; a model with hosted search and a `webSearch` assignment for `web_search`.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/application/web-access.test.ts test/application/web-provenance.test.ts test/runtime/web-fetch.test.ts test/runtime/web-lookup-taint.test.ts test/integrations/providers/dispatch.test.ts test/application/studio.test.ts test/infrastructure/native-store.test.ts` covers the link parser and its one form per link, which input counts as a person's (not a pressed option, a Create MR run or its retry), the private tools, the URL check before any request, Slack text decoded once and Studio text read literally, a raw plan reply decoded once, the latch committed before a private tool and a failed write stopping the tool in every mode and retried, hosted search leaving later steps, refused on every dispatch and retry and its earlier calls left out of the request, search results taken at the provider boundary, `log` and `off` keeping the state (a Slack-like and a Studio chat across `enforce`, `off`, `enforce`), the `web_fetch` description per mode (only `enforce` names the URLs it reads, in Slack runs and Studio), a URL the model built after a private read fetched and reported in `log` mode, Code Mode without `web_fetch`, the Studio latch per chat with a policy per run, recorded on a chat's first turn, and the boot check of its grants. T3 `application` (`web-access-latch-per-conversation`, `web-access-latch-carries-into-forks`) checks the stored latch on PostgreSQL across a question answered by a pressed option, later turns, `!restart` (kept when the new conversation reads an earlier answer of a latched one, clean when every earlier conversation was), forks and their forks, a fork made after its latched source restarted, `off` mode between two `enforce` turns in a Slack thread and a Studio chat, conversations from before the policy, mention and CI repair runs, and Studio chats that the runtime role cannot turn back. T5 `web-fetch.json` and `web-search.json` read a link the prompt sends and search, then read the GitLab test project, which must latch the conversation (`webLatch`). After it, `web-search.json` asks for a search that must not happen, and `web-fetch.json` asks for a page without a link, which must not be fetched, and then fetches the posted link again (`webLatched`); each answer must complete. [Policy tests](../apps/agent/test/application/web-access.test.ts) · [Provenance tests](../apps/agent/test/application/web-provenance.test.ts) · [Fetch tests](../apps/agent/test/runtime/web-fetch.test.ts) · [Latch tests](../apps/agent/test/runtime/web-lookup-taint.test.ts) · [Native checks](../tests/integration/mastra/durable-answer-vertical.ts)

  **Live acceptance.** BLOCKED until a T5 run of `web-fetch.json` and `web-search.json` passes on the test instance with this policy.

- **Observable success.** A link a person sent is read; after a private read the answer comes without a web search, and a URL nobody sent is refused with the fixed message. `log` mode logs `web_lookup_taint_would_block` lines without URLs or queries.
- **Boundaries.** Sandbox command networking and MCP destinations are not covered. Whether real models ask for a link instead of building one needs a live check.

### Share a summary in another public channel

- **Ask.** "Post a short summary of this in #incidents", "Let the team in #platform know about this issue."
- **Variants.** A destination picked with `#` in the request or named earlier in the thread; a bare channel name (the assistant asks for a `#` reference); a channel the bot joined or, with `chat:write.public`, one it has not; **Post**, **Cancel**, a typed reply or another person's click; a second click; the workspace switch turned off after the card; a private, archived, restricted, shared or general destination, the source channel itself, a guest requester and an installation without `chat:write.public`.
- **Entry point.** An administrator turns on **Cross-posting** for the workspace on its **Defaults** page. A requester mentions the assistant in a thread of an enabled public channel of that workspace, and the model calls `slack_cross_post`, which shows a card with **Post** and **Cancel**.
- **Source of truth.** [Cross-post a summary](cross-post.md).
- **Prerequisites.** The workspace's cross-posting switch on; the bot a member of the source channel; for an unjoined destination, the `chat:write.public` scope and a reinstall.
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-cross-post.test.ts` covers the adapter's checks (a read-only destination and nested mentions too), the message format, the missing scope, uncertain sends, a slow link lookup after a confirmed send and the bot-removal refusals of delivery, status and merge request status; `test/channel-commands.test.ts` and `test/native-channel-commands.test.ts` cover receipts, thread command confirmations, welcomes, and digest, budget and busy replies in a channel the bot left (also when it is removed during intake); `test/native-channel-commands.test.ts` also covers another person's **Post** click, which the agent's thread lookup refuses, so nothing resumes. T1 `npm test --workspace @support-agent/agent -- test/application/slack-cross-post.test.ts` covers the card (shown verbatim, a fenced code block too), one send of the frozen text, duplicate and typed replies, a click on another tool call or a stale card, the switch turned off after the card and a crash after the claim. T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "cross-posting"` covers the workspace switch (off by default, on for every enabled public channel and never a private or turned-off one, off for all at once), its API, the audit, the live `config` notification and the compiled document; `apps/admin/test/compile.test.ts` and `apps/admin/test/migrations.test.ts` the compiled flag and migration `0027-workspace-cross-posts`; `apps/slack/test/installations.test.ts` the adapter's view of the switch; `tests/integration/slack-manifest.test.ts` the scope. T3 `application` applies `0017-cross-posts` and checks the runtime role's grants. [Adapter tests](../apps/slack/test/native-cross-post.test.ts) · [Tool tests](../apps/agent/test/application/slack-cross-post.test.ts) · [Click and intake tests](../apps/slack/test/native-channel-commands.test.ts)

  **Live acceptance.** No stub or gateway scenario covers it: it would post outside the registered test channel. The manual check under the [live test rules](live-test-rules.md) passed on 2026-12-17 with the per-channel switch of the time (a person's **Post** click from the test channel to `E2E_SLACK_CROSS_POST_CHANNEL_ID`). The workspace switch needs the same manual check again on the test instance; until then, live acceptance of the workspace switch is BLOCKED.

- **Observable success.** A new top-level message in the destination with the approved text and the line "Shared at the request of @requester from a thread in #source"; the assistant links it in the source thread. One `cross_post outcome=sent` log line, without the text.
- **Boundaries.** At most 2,000 characters; mentions notify no one. A send Slack did not confirm is never retried and stays `uncertain`. Whether a real model picks the referenced channel and writes a self-contained summary needs a live check.

## Application Settings

### Add the bot to a channel

- **Ask.** Start using the bot in our channel, or find out why it says it stays off here.
- **Variants.** A public or private channel, an invitation with or without a recorded inviter, a mention that adds the bot (Slack delivers the join or the mention first), a channel switched off earlier, a channel shared beyond the workspace, and Slack delivering the join event twice.
- **Entry point.** In Slack, a channel member sends `/invite @Support Agent`, or mentions the bot and adds it when Slack asks. The settings switch under **Workspaces → workspace → Channels** turns a channel off or a shared channel on.
- **Source of truth.** [Add a channel](application-settings.md#add-a-channel) · [Slack app setup](slack-app-setup.md#create-the-app).
- **Prerequisites.** A paired workspace and the `member_joined_channel` bot event on the Slack app.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "bot joins a channel"` covers enabling with the inviter's audit entry, a channel switched off earlier, a shared channel left off, unpaired workspaces, channels the bot is not in, malformed input, the default tools on a first enable (by invitation or the settings switch), a saved channel keeping its tools, with chosen tools too, a shared channel without default tools, the MCP servers given to a new channel by invitation, by the switch and after a reset, no reader seeing a new channel on without its default tools, a failed default assignment rolled back and logged with the channel on, a channel turned off during that fallback staying off, and a failed enable storing nothing. T1 `npm test --workspace @support-agent/admin -- test/store.test.ts -t "default tools"` covers which connections and MCP servers the defaults are. T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts -t "joining"` covers the bot-only filter, the single welcome on redelivery, the shared-channel note without a link, the retry after a settings failure and the acknowledgement when the welcome fails. T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts test/channel-joins.test.ts -t "adds the bot|waiting for the join"` covers a mention handled before or after its join, without a join, with a failed or shared one, with a join of another workspace, and what does not wait. [Admin tests](../apps/admin/test/app.test.ts) · [Adapter tests](../apps/slack/test/native-channel-commands.test.ts)

  **Live acceptance.** No gateway scenario invites the bot: record a manual removal and invitation in a public and a private test channel.

- **Observable success.** The channel is enabled, the audit log names `slack:<team>/<inviter>`, the channel has the workspace's default tools, among them only the MCP servers with **Give to new channels** on (when the workspace has any: `tool.assignments`, or `mcp.assign` when only MCP servers are assigned, by the same actor), it gets one welcome message with a link to its **Tools** page, and the mention that added the bot, or a following one, gets an answer that can use them.
- **Boundaries.** A mention refused in a channel that is off is sent once more when a join turns the channel on. The private notice comes only when no join does (none arrives within about 3 s, or it failed) or the second attempt is refused too. A lost welcome is not retried; the channel stays on. A channel shared beyond the workspace keeps its current state; when it is off, it gets a note without the settings link. Default tools are assigned only when the channel has no saved settings; a saved channel keeps its tools, and a failed assignment leaves the channel on without them, unless someone turned it off meanwhile. [Default tools](application-settings.md#default-tools)

### Set up a channel on its page

- **Ask.** Choose when the assistant answers in a channel, which connections and MCP servers it can use, its instructions and model, or find out why a Save came back with a notice.
- **Variants.** The **Settings**, **Tools**, **Webhooks** and **Schedules** tabs, each saving only its own fields; a kind with one connection (a checkbox) or several (a list with None), an assigned connection that is turned off or not ready ("Not working"), a Tools tab with nothing to choose (no Save), MCP servers, a deployment without a model catalog, a Save that someone else's change to the same tab overtook, an invalid value, and the separate buttons for webhooks, **Turn off**/**Turn on** (back to the same tab), **Mark as test channel** and the administrator's **Reset channel**.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Channels** and open the channel (`/channels/<id>/settings`; Tools at `/tools`, Webhooks at `/webhooks`, Schedules at `/schedules`), change a tab and press **Save changes**.
- **Source of truth.** [Add a channel](application-settings.md#add-a-channel) · [Remote MCP servers](mcp.md).
- **Prerequisites.** A paired workspace and a saved channel. Members and administrators save; only administrators reset or change the MCP servers.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/store.test.ts -t "channel form"` covers one Save writing settings, tools and MCP servers as two configuration versions, each stale fingerprint refused with nothing written, the rollback of a refused MCP selection, an unchanged Save without an audit row, unticking the last MCP server, a turned-off assigned connection kept, a tool someone assigned meanwhile kept, and a tools-only Save with a stale or missing settings fingerprint. T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "channel page"` covers each tab's own content and the marked tab, the Settings conflict page with the typed instructions and the current settings from a browser-shaped Save, someone else's instructions kept when the stale Save left them unedited, a Settings Save that keeps tools changed meanwhile and a Tools Save that keeps settings changed meanwhile, checkbox and list, a Tools tab with nothing to choose, a Save without a model catalog and Turn off and Turn on back to the Tools tab; `-t "MCP assignment fingerprint"` covers a stale MCP selection refused on the Tools tab; `-t "add or remove MCP servers"` covers a member's and a guest's Save, also hand-made, that keeps the servers and saves the rest, and an administrator's that changes them; `-t "through the UI"` covers the sections, an invalid model and prompt with the typed instructions kept, and the removed technical details; `-t "test channel"` covers the mark. T1 `test/channel-commands.test.ts` covers a `!config` editor opened before a tools-only Save that echoes the unchanged settings. [Store tests](../apps/admin/test/store.test.ts) · [App tests](../apps/admin/test/app.test.ts)

  **Live acceptance.** No gateway scenario applies. Open a channel page on the test instance, save a change and check the audit log.

- **Observable success.** The sentence under the title reads back what the channel does, a Save shows "Saved." or "No change.", and a refused Save shows the page again with the instructions you edited, the current settings and a notice.
- **Boundaries.** The tests check markup and status codes, not the layout in a browser. The compiled channel configuration is on **Configuration** and in the API, not on the page.

### Manage workspace and channel skills

- **Ask.** Add a reusable procedural playbook for the workspace or assign one to a channel without filling the 4,000-character system prompt.
- **Variants.** Create, edit, enable/disable, switch scope (`selected_channels` / `all_channels`) or delete a skill in the workspace library; create, edit, enable/disable or delete a channel skill from a channel's **Tools** tab as an administrator or a member of that channel; assign or clear selected-channel skills on a channel's **Tools** tab; handle stale revisions or fingerprints; revoke or edit a loaded skill mid-run, on resume or on a follow-up turn.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Skills** (administrators manage the library; signed-in members view read-only) or a channel's **Tools** tab (`/workspaces/<team>/channels/<channel>/tools`) to assign selected-channel skills and manage the channel's own skills. At runtime the assistant sees `<available_skills>` and calls `load_skill`.
- **Source of truth.** [Workspace skills](application-settings.md#workspace-skills) · [Agent skills authorization](authorization.md#agent-skills).
- **Prerequisites.** A paired workspace and an enabled channel. Administrators manage the workspace skill library; signed-in members and administrators assign selected-channel skills per channel; administrators and members of the channel manage its channel skills.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/skills.test.ts test/channel-skills.test.ts` covers normalized compilation, exact `skills-<24hex>` policy grants, 16-skill/6,000-char/64-role/1 MiB caps, migrations `0019-skills` and `0025-channel-owned-skills`, UI RBAC including channel-skill membership checks, 128 KiB max-Unicode form submissions, REST API routing and `deleteChannel`/`deleteInstallation` cleanup. T1 `npm test --workspace @support-agent/agent -- test/application/skills.test.ts` covers catalog ordering and escaping, `</skill` neutralization, context-budget sizing against a fixed `promptLimit` of 7,500 (not the full 8k-token production tool-schema/output-reserve budget), strict `admin-document` validation, `load_skill` guarding and webhook parity. T3 `application` covers durable `load_skill`, mid-run/resume/follow-up revocation, `:skills` conversation rotation and Studio parity. [Admin skills tests](../apps/admin/test/skills.test.ts) · [Channel skills tests](../apps/admin/test/channel-skills.test.ts) · [Agent skills tests](../apps/agent/test/application/skills.test.ts) · [Native checks](../tests/integration/mastra/durable-answer-vertical.ts)

  **Live acceptance.** **BLOCKED** until a gateway T5 scenario exercises skill loading on the designated test instance.

- **Observable success.** Enabled skills appear in `<available_skills>` sorted by slug, `load_skill` returns the skill instructions when authorized, revoking or editing a loaded skill fails closed (`skill_binding_revoked` / `authorization_revoked`), and changing a channel's active skills starts a fresh model conversation with an accurate notice.
- **Boundaries.** Custom markdown skills only in V1 (no bundled skills, multi-file assets, Slack `!config` skill editor or per-channel opt-outs for all-channels skills). Excluded from GitLab mention and automated CI repair runs.

### Change a channel's instructions

- **Ask.** Change the channel prompt, add standing instructions, or check why the bot still uses the old prompt after `!config`.
- **Variants.** Set or clear an override, save or cancel the editor, and handle a stale edit. `!config` sent by a Slack app for a person, ending with its "Sent using" attribution. The Slack and web forms write through the same settings service.
- **Entry point.** In Slack, send `@Support Agent !config` and click **Edit settings** in the private reply. In Application Settings, open **Workspaces → workspace → Channels**, open the channel, edit **Instructions** and press **Save changes**. Then start a new request to exercise the change.
- **Source of truth.** [Slack editor](channel-commands.md#configure) · [Application Settings](application-settings.md#channel-configuration).
- **Prerequisites.** A paired workspace and enabled channel. Use an authorized channel member in Slack or an authorized settings operator in the web console. The T4 scenario requires `E2E_ADMIN_TOKEN` and two `MODEL_CATALOG` keys. [T4 prerequisites](testing.md#t4) · [Scenario inventory](testing.md#scenario-tables)
- **Checks.** T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts` tests the private reply, its buttons and mocked modal open/save. T1 `npm test --workspace @support-agent/admin -- test/channel-commands.test.ts` covers the summary sentence, saved overrides, effort, the coding model, the change-only receipt with its editor and stale edits. T4 applies settings via the API, checks the model and prompt in later runs, and restores them. Use the [documented editor steps](channel-commands.md#configure) for a manual Slack UI check. [Adapter tests](../apps/slack/test/native-channel-commands.test.ts) · [Admin tests](../apps/admin/test/channel-commands.test.ts) · [Settings scenario](../tests/live/scenarios/stub/channel-settings.json)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/channel-settings.json --run --switch-mode
  ```

  **Live acceptance.** The settings scenario qualifies the configured stack in stub mode. Gateway acceptance follows the [release test rules](testing.md#which-tiers-a-change-needs) for the behavior changed.

- **Observable success.** After a changed save and configuration refresh, a new request uses the updated prompt. Clearing the override removes the channel prompt. A stale editor reports a conflict and can be reopened.
- **Boundaries.** The API recipe covers the settings effect. Slack modal rendering and web-console interaction require evidence from those surfaces. Check a fresh request after saving because work already in flight keeps its accepted settings. [Settings scenario](../tests/live/scenarios/stub/channel-settings.json) · [Save behavior](channel-commands.md#configure)

### Sign in with single sign-on

- **Ask.** Let colleagues change channel settings under their own name without a local account, or find out why a single sign-on attempt failed.
- **Variants.** A first sign-in, a returning member, sign-out, an email outside the allowed domains, an unverified email, and a cancelled or expired attempt.
- **Entry point.** Open the settings UI, choose **Sign in with single sign-on** on the sign-in page, and sign in at the identity provider.
- **Source of truth.** [Sign in](application-settings.md#sign-in) · [Settings deployment](settings-deployment.md).
- **Prerequisites.** An OpenID Connect client registered with the redirect URI `<ADMIN_PUBLIC_URL>/login/oidc/callback`, and the four `ADMIN_OIDC_*` variables on the settings service.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/oidc.test.ts test/config.test.ts` covers the code flow against a fake identity provider, every refused token and the configuration rules. T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "single sign-on"` covers sign-in, member rights, audit attribution, domain removal and sign-out, promoting and disabling accounts and `ADMIN_PASSWORD_LOGIN=false`. [OIDC tests](../apps/admin/test/oidc.test.ts) · [App tests](../apps/admin/test/app.test.ts)

  **Live acceptance.** No gateway scenario applies. Record a manual sign-in against the deployment's identity provider.

- **Observable success.** The member lands on the overview with their email in the header, can change a channel's settings, and the audit log names `sso:<email>`. **Accounts** lists them as a member until an administrator chooses **Make admin**.
- **Boundaries.** A failed attempt shows only "Single sign-on failed"; the settings log line `single sign-on refused reason=<reason>` names the cause. Members never manage accounts, API tokens, tool connections or MCP servers, and never change the workspace defaults or trusted bot senders, remove a workspace or reset a saved channel (`403`). [Member rights](application-settings.md#sign-in)

### Set the defaults every channel starts from

- **Ask.** Give every channel of a workspace the same standing instructions or model, let an alert bot open threads like a person, or find out why a member cannot change these.
- **Variants.** Set or clear the workspace instructions, choose or inherit the workspace model, effort, planning and coding models, add or remove a trusted bot sender, and open the page as an administrator, a single sign-on member or a guest.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Defaults**.
- **Source of truth.** [Workspace defaults](application-settings.md#workspace-defaults) · [Authorization](authorization.md#model-and-instructions).
- **Prerequisites.** A paired workspace and an administrator account; members and guests only read the page.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "only admins"` covers the `403` for guests and members on the six administrator-only forms with the store unchanged, a member's channel save, the read-only page and the administrator's forms and redirects. `-t "escapes Slack names"` covers trusted senders shown with their bot and channel names, the ID where Slack fails or the channel is unknown, and one `bots.info` call per sender within the cache time. [App tests](../apps/admin/test/app.test.ts) · [Slack tests](../apps/admin/test/slack.test.ts)

  **Live acceptance.** No gateway scenario applies. Open the page on the test instance as an administrator and as a member.

- **Observable success.** A saved value shows on the page at once, and a later request in a channel without its own value uses it. A member sees the values and "Only admins can change these." without forms.
- **Boundaries.** Channel values take precedence over the workspace defaults. Work already in flight keeps its accepted settings. The tests check markup and status codes, not the layout in a browser. [Workspace defaults](application-settings.md#workspace-defaults)

### See a workspace's channels and connections

- **Ask.** See which channels the assistant is in and how each differs from the workspace defaults, turn on a channel it was just invited to, find a connection that is not working, or add, change, turn off or delete a connection or an MCP server.
- **Variants.** A channel that uses the defaults, answers every new message, has its own instructions or model, has no tools, is a test channel, is off or lost the bot; a connection that works, is not checked yet, does not work or is off; an MCP server; a kind with and without a token or note; a connection still used by channels; an administrator, a member or a guest.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Channels** or **Connections**. **Add connection** opens the fields of the chosen kind; a row opens the connection's or the MCP server's page.
- **Source of truth.** [Channel list](application-settings.md#channel-list) · [Connections](application-settings.md#connections) · [Remote MCP servers](mcp.md).
- **Prerequisites.** A paired workspace. Only administrators add, change or delete connections.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "channel list and connections"` covers the channel chips, **Uses the defaults**, an off row with **Turn on** and no link for an unsaved channel, an MCP server counted as a tool, problems first on Connections without instance IDs, credential versions or runtime names, `/mcp-servers` answering `303` or `404`, the create page of each kind and its error return, **Give to new channels** when adding an MCP server and later, a connection page that never shows the token and offers the note only where the kind takes one, turning off back to the page, delete refused while used and done once unused, and only failed checks on an MCP server page. `-t "through the UI"` covers creating and editing every kind. T1 `test/overview.test.ts` covers the Overview link to a broken connection. [App tests](../apps/admin/test/app.test.ts) · [Overview tests](../apps/admin/test/overview.test.ts)

  **Live acceptance.** No gateway scenario applies. Open both pages on the test instance and check a connection that is not working.

- **Observable success.** Each channel row reads what the channel changes or **Uses the defaults**; Connections lists what does not work first with the reason, and a row opens the page where it is fixed.
- **Boundaries.** The tests check markup and status codes, not the layout in a browser. The list shows whether a channel has tools, not which; the channel page shows them.

### Connect an MCP server whose tokens expire

- **Ask.** Add a remote MCP server that gives out short-lived access tokens, and keep it working without entering a new token.
- **Variants.** A Bearer token or client credentials; a token renewed in the background, revoked or refused; a token endpoint that refuses the client, is rate limited or is down; a failed refresh during a running call; a rotated secret; a changed endpoint, token URL or client ID.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Connections → Add connection → MCP server** and pick **Client credentials (OAuth 2.0)**.
- **Source of truth.** [Client credentials](mcp.md#client-credentials).
- **Prerequisites.** Remote MCP servers switched on, a server with a token URL on its own origin, and an administrator.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/integrations/mcp-client-credentials.test.ts test/integrations/mcp-runtime.test.ts test/application/mcp-binding.test.ts` covers the token source on a moved clock, the session that survives failed refreshes, and a finished result delivered or withheld. T1 `npm test --workspace @support-agent/admin -- test/mcp-servers.test.ts test/migrations.test.ts test/app.test.ts` covers the stored secret, the refused fields, entering the secret again, the form, and an existing Bearer server after the migration. T2 `npx vitest run tests/integration/mcp-enabled.test.ts` runs admin, CLI runtime, MCP proxy and the [OAuth and MCP test server](../tests/fixtures/oauth-mcp/server.ts) in one process. T3 `tools` runs the built images with tokens of 32 seconds.

  **Live acceptance.** No gateway scenario covers client credentials.

- **Observable success.** The server page shows the server as working beyond the token's lifetime, and calls in an assigned channel keep answering.
- **Boundaries.** No token URL on another origin, no OAuth metadata discovery, no sign-in by a person, and no scope setting.

### Choose which tools an MCP server may offer

- **Ask.** Let channels use a remote MCP server's read tools, including a query tool that is blocked only by its name, without letting the assistant confirm an expensive call itself.
- **Variants.** **Custom** and **Auto**; a tool that is read-only, unannotated, blocked by name or blocked for good; a selected tool whose schema changed; a tool with an optional or a required `confirmed` argument; a direct call, a Code Mode script, Studio, and webhook and scheduled runs.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Connections**, open the MCP server, choose the tools and press **Save permissions**.
- **Source of truth.** [Remote MCP servers](mcp.md) · [Code Mode](code-mode.md).
- **Prerequisites.** Remote MCP servers switched on, a server whose discovery succeeded, and an administrator.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/integrations/mcp-core.test.ts test/integrations/mcp-runtime.test.ts test/application/mcp-binding.test.ts test/application/studio.test.ts test/application/channel-runs.test.ts` covers the hard blocks, the Custom pin of a name-blocked tool, Auto refusing it, the hidden `confirmed` argument with the original schema pinned, the refusals before the server is called, and the separate Code Mode tools of Studio and channel runs. T1 `npm test --workspace @support-agent/admin -- test/mcp-servers.test.ts test/app.test.ts` covers the rows and their labels, the audit entry, a changed schema, the switch to Auto and a change of **Give to new channels** that keeps permissions and the last check. T2 `npx vitest run tests/integration/mcp-enabled.test.ts` covers the path from the settings service through the CLI runtime to a synthetic server. T3 `application` (`mcp-code-mode-two-scoped-servers-share-a-name`) checks that only a script's calls in a Slack run carry the Code Mode mark.

  **Live acceptance.** No gateway scenario covers a query tool. The gateway suite covers the tools that existed before.

- **Observable success.** A ticked query tool answers a direct question in an assigned channel; a script that calls it gets an error, and the server never receives `confirmed`.
- **Boundaries.** The app cannot tell whether a server really refuses writes.

### Tell the assistant when to use an MCP tool

- **Ask.** Write for each tool of a remote MCP server when it helps, so that the assistant picks it without being told.
- **Variants.** A tool with or without a text; a text edited while a request runs or waits; a tool that is no longer offered; a server that is down; a changed endpoint; more texts than fit in the list.
- **Entry point.** In Application Settings, open **Workspaces → workspace → Connections**, open the MCP server, write the texts under **When to use** and press **Save when to use**.
- **Source of truth.** [Tell the assistant when to use a tool](mcp.md#tell-the-assistant-when-to-use-a-tool).
- **Prerequisites.** Remote MCP servers switched on, a server that offers tools and is assigned to the channel, and an administrator.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/mcp-servers.test.ts test/app.test.ts test/migrations.test.ts` covers the form, the refused texts, a save that keeps the revision and the last check, and the cleared texts of a new endpoint. T1 `npm test --workspace @support-agent/agent -- test/integrations/mcp-runtime.test.ts test/application/mcp-binding.test.ts test/application/studio.test.ts test/application/channel-runs.test.ts` covers new texts on an open connection, an invalid text that keeps its server, and the sorted, escaped and capped list, also in Studio, webhook and scheduled runs. T3 `application` (`mcp-failing-sibling-and-mid-run-revocation`, `mcp-approval-sends-the-stored-call-once-after-the-click`) reads the list from the model requests of real runs; a resumed run keeps its texts.

  **Live acceptance.** No gateway scenario covers the texts.

- **Observable success.** A question that fits a text, without naming the tool, makes the assistant call that tool.
- **Boundaries.** The assistant still decides itself. The server's own descriptions are never shown to it.

### Approve an expensive MCP call

- **Ask.** Ask a question whose query the MCP server calls expensive, see what it would cost, and decide whether it runs.
- **Variants.** **Run**, **Cancel**, a typed reply, another person's click, a second click, a click on an earlier request's card; two expensive calls in one answer; a query with backticks, Markdown, mentions or invisible characters; a query too long for the card; a server removed or changed, or a daily limit reached, between the card and the click; a call that is interrupted or answers too late; Auto, Code Mode, Studio, webhook, scheduled and follow-up runs, which never ask.
- **Entry point.** Mention the assistant in a channel with the MCP server. The card appears when the tool answers `confirmation_required`.
- **Source of truth.** [Approve an expensive call](mcp.md#approve-an-expensive-call).
- **Prerequisites.** Remote MCP servers switched on, and a server whose query tool has a boolean `confirmed` argument, is selected in **Custom** and is assigned to the channel.
- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/application/mcp-approval.test.ts test/integrations/mcp-runtime.test.ts` covers the card's text, every outcome of a click, the changes between card and click, the plain refusal of the other runs, and that the runtime takes the confirmation only apart from the arguments and only for such a tool. T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts test/slackclient.test.ts` covers the run ID on every question button, an earlier run's card with the same tool-call ID, and another person's click. T3 `application` (`mcp-approval-*`) suspends and resumes real runs on PostgreSQL, also in a new process, with two runs in one thread and two calls in one step. T3 `tools` runs an approved call of 25 seconds through the built runtime image and the MCP proxy.

  **Live acceptance.** No stub or gateway scenario presses the card's buttons yet.

- **Observable success.** After **Run**, the server receives the query once with `confirmed`, and the assistant answers with its result; `native_agents.mcp_approvals` has the outcome `completed`.
- **Boundaries.** The figures are the server's estimate. The app sets no cost limit of its own and cannot stop a query that the server has started. [Rules](mcp.md#approve-an-expensive-call)

### Limit how often an MCP tool is called per day

- **Ask.** Let this channel run at most 20 warehouse queries a day, and the whole workspace at most 100. Why does the assistant say the limit is reached? When does it reset?
- **Variants.** No limit, a workspace limit, a channel limit, both, `0`, a limit set or changed during the day, parallel calls on the last free call, a new UTC day; a direct call, a Code Mode script, Studio, and webhook and scheduled runs; a call that only asks for a confirmation.
- **Entry point.** In Application Settings, **Workspaces → workspace → Connections → MCP server → Daily call limits** or the channel's **Tools → Daily call limits**; with an API token, `PUT /api/installations/<team>/mcp-servers/<id>/limits` or `/channels/<channel>/mcp-servers/<id>/limits`.
- **Source of truth.** [Daily call limits](mcp.md#daily-call-limits).
- **Prerequisites.** Remote MCP servers switched on, a server whose discovery succeeded, and an administrator; for a channel limit, the server assigned to the channel.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/mcp-limits.test.ts` covers parsing, the count, both limits, parallel calls, a call given back, the audit, a reset channel, a deleted server and the 30 days; `test/app.test.ts -t "MCP"` covers the forms, the API, the refusals for members and guests and the runtime's endpoints. T1 `npm test --workspace @support-agent/agent -- test/integrations/mcp-runtime.test.ts test/application/mcp-binding.test.ts test/application/studio.test.ts test/application/channel-runs.test.ts` covers the request before every call, the refusals and their messages, an unavailable settings service, which answers give a call back, and that Studio and channel runs call through the same binding. T2 `npx vitest run tests/integration/mcp-enabled.test.ts` counts real calls to a synthetic server, also across midnight, and checks that a limit keeps the server's revision, catalog and token. T3 `settings` checks the count on PostgreSQL with two settings services; T3 `tools` runs the limits through the built runtime image.

  **Live acceptance.** No gateway scenario covers the limits yet.

- **Observable success.** The call after the last free one is not sent, and the assistant names the channel's or the workspace's limit and its reset time; the settings page shows today's calls.
- **Boundaries.** It limits calls, not cost or bytes, and only tools of remote MCP servers. The bot posts nothing to Slack when a limit is reached or changed. [Rules](mcp.md#daily-call-limits)

### See how much the bot is used and what it costs

- **Ask.** How many requests did the bot handle last week, which channels use it, and what did the models cost? Why does a trial channel show up in the numbers? What written feedback came in?
- **Variants.** All channels or one, a date range, test channels left out or included, a model or channel with unpriced steps, and an empty ledger.
- **Entry point.** In Application Settings, open **Analytics**, set the range, the channel and **Include test channels**, then **Show**. **Cost and models** has the cost per day, the models and the most expensive threads. Mark a test channel on **Workspaces → workspace → Channels**.
- **Source of truth.** [Analytics](application-settings.md#analytics).
- **Prerequisites.** A session in the settings UI: a local account, a single sign-on member, or a guest where guests are allowed. The figures need ledger rows, which the agent posts while it works.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/analytics.test.ts test/analytics-page.test.ts` checks the counting rules against a hand-counted ledger and the rendered page. T1 `npm test --workspace @support-agent/admin -- test/app.test.ts -t "analytics"` covers the route, its filters, the removed costs page and the CSV exports; `-t "test channel"` covers the mark and its audit entry. T3 `settings` checks the same ledger on PostgreSQL. [Query tests](../apps/admin/test/analytics.test.ts) · [Page tests](../apps/admin/test/analytics-page.test.ts) · [PostgreSQL tests](../apps/admin/test/postgres.test.ts)

  **Live acceptance.** No gateway scenario applies. Open the page on the test instance after a run and compare the channel's row with its Slack thread.

- **Observable success.** Every tile, chart and table follows the filters, and a channel marked as a test channel leaves the default view and returns with the switch or when it is chosen.
- **Boundaries.** Days are UTC. The cost is an estimate over priced agent model steps and names how many steps it covers. The ledger keeps rows only for its retention period. The tests check figures and markup, not the layout in a browser. [Figures](application-settings.md#analytics)

### Cap what a workspace or channel may spend per month

- **Ask.** Stop the assistant from starting new work in this channel once it has spent $50 this month. Why does the bot say the budget is used up? How do we free it again?
- **Variants.** A workspace budget, a channel budget, both, `0`, a budget raised or removed, a new month, and each trigger: mention, reply, `continue`, buttons, plan and early coding handoffs, CI fix, follow-up, webhook and GitLab mention.
- **Entry point.** In Application Settings, **Workspaces → workspace → Defaults → Monthly budget** or the channel's **Settings → Monthly budget**; with an API token, `PUT /api/installations/<team>/budget` or `/channels/<channel>/budget`. **Analytics → Overview** lists the month's budgets.
- **Source of truth.** [Monthly budgets](application-settings.md#monthly-budgets).
- **Prerequisites.** An administrator session or an API token, and ledger rows from the agent. The T4 scenario needs `E2E_ADMIN_TOKEN`. [T4 prerequisites](testing.md#t4)
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/budgets.test.ts test/analytics-page.test.ts` checks parsing, exact-cent comparison, the UTC month, the spend rules and the panel; `test/app.test.ts -t "budget"` covers the internal endpoint, the API, the forms, refusals for members and guests and the audit. T1 `npm test --workspace @support-agent/agent -- test/application/budget-check.test.ts test/application/webhooks.test.ts test/application/ci-watch.test.ts test/application/gitlab-mentions.test.ts` covers the lookup, its failures, and the webhook, CI watch and GitLab refusals. T1 `npm test --workspace @support-agent/slack -- test/native-channel-commands.test.ts -t "budget"` covers the thread message and the private button reply. T3 `settings` checks the sums and boundaries on PostgreSQL; T3 `application` refuses a mention before admission and a coding route once, and recovery never starts the refused route. T4 `budget.json` sets the test channel's budget to `0`, expects the one thread message and no run, and restores the budget. [Admin tests](../apps/admin/test/budgets.test.ts) · [Agent tests](../apps/agent/test/application/budget-check.test.ts) · [Adapter tests](../apps/slack/test/native-channel-commands.test.ts)

  ```sh
  npm run test:native:live -- --instance-dir /absolute/test-instance \
    --scenario tests/live/scenarios/stub/budget.json --run --switch-mode
  ```

  **Live acceptance.** The budget changes Slack intake and task orchestration, so the gateway suite (T5) must pass on the test instance before release; until then, live acceptance is BLOCKED.

- **Observable success.** Under a used-up budget no new run starts in its scope and the thread says why, naming the channel or the workspace; after the budget is raised the next mention is answered.
- **Boundaries.** The spend is an estimate over priced agent model steps of the UTC month and lags the ledger by a few seconds; runs already running finish and can overshoot. The reply decider, model-backed tools and undelivered ledger rows are not counted. [Rules](application-settings.md#monthly-budgets)

### Wake the assistant from another system with a webhook

- **Ask.** Post a summary here whenever our alerting system fires, or tell us about each new merge request another tool reports, without anyone mentioning the bot.
- **Variants.** Several webhooks per channel, a delivery of any content type, instructions that stay silent for some deliveries, a webhook switched off, edited or deleted, a creator who left the channel, and the same changes asked of the bot in a channel thread (each applied only on the requester's **Apply**).
- **Entry point.** In Application Settings, open **Workspaces → workspace → Channels**, open the channel, and add a webhook on its **Webhooks** tab. Paste the URL shown once into the sending system. Or ask the bot in a channel thread ("add a webhook that posts each failed deploy"), press **Apply**, and take the URL from the message only you see.
- **Source of truth.** [Channel webhooks](application-settings.md#channel-webhooks).
- **Prerequisites.** `WEBHOOKS=on` on the agent, an enabled channel, and an administrator or a single sign-on member whose Slack account is in the channel; from a thread, only membership of the channel.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/webhooks.test.ts` covers the shown-once URL and stored hash, the membership check on every member write and on an administrator's chosen creator, the uniform `404`, `413`, both `429` limits, any content type, the log redaction, and the claim's order, filter and single use. T1 `npm test --workspace @support-agent/agent -- test/application/channel-runs.test.ts` runs a scripted model: the read tool set without web, Slack message, question, follow-up or change tools, the fenced delivery, silence by tool and by empty answer, refusals that drop the delivery, the log line, and a poller that claims no delivery without `WEBHOOKS=on` and is idle while fenced. T1 `npm test --workspace @support-agent/agent -- test/application/channel-webhooks.test.ts` checks the thread tool: a list at once, every write asked first and applied only on **Apply**, refusals without a question, and the run guard; the admin test also covers `/internal/webhooks/manage` (membership, enabled channel, the Slack actor, the URL sent only to the requester in the thread, the removal when it can't be sent, a partial edit, another channel's webhook). T1 `npm test --workspace @support-agent/slack -- test/native-webhooks.test.ts` checks the threadless membership check, the refusal in an archived channel and the root message with its footer and without channel-wide mentions. [Admin tests](../apps/admin/test/webhooks.test.ts) · [Agent tests](../apps/agent/test/application/channel-runs.test.ts) · [Tool tests](../apps/agent/test/application/channel-webhooks.test.ts) · [Adapter tests](../apps/slack/test/native-webhooks.test.ts)

  **Live acceptance.** No T3 phase or gateway scenario covers webhooks yet: BLOCKED until a manual delivery on the test instance posts in its channel. The thread route is BLOCKED too: the gateway suite's sender is a bot, which is never offered the tool, so a person must ask in a test channel, press **Apply** and see the private URL.

- **Observable success.** A `POST` to the URL answers `202`, and within seconds of its run the channel gets a new message with the webhook's footer line, or nothing when its instructions say so.
- **Boundaries.** A delivery runs at most once; one taken before a restart is lost. Runs are read-only and have no web fetch, web search, Slack message reads or questions. Whether a real model follows the instructions and stays silent when asked needs a live check. [Limits](application-settings.md#channel-webhooks)

### Post in a channel at fixed times with a schedule

- **Ask.** Every weekday at 9:00, post the open alerts here; each Monday, list the merge requests waiting for review; stay silent when there is nothing.
- **Variants.** Several schedules per channel (at most 10), instructions that stay silent for some runs, **Run now**, a schedule or channel switched off and on again, a changed time or zone, a run more than an hour late, a creator who left the channel, and the same changes asked of the bot in a channel thread (each applied only on the requester's **Apply**).
- **Entry point.** In Application Settings, open **Workspaces → workspace → Channels**, open the channel and add a schedule on its **Schedules** tab. Or ask the bot in a channel thread ("every weekday at 9 post the open alerts here") and press **Apply**.
- **Source of truth.** [Channel schedules](application-settings.md#channel-schedules).
- **Prerequisites.** An enabled channel and an administrator or a single sign-on member whose Slack account is in the channel; from a thread, only membership of the channel. No switch: nothing runs until a schedule exists.
- **Checks.** T1 `npm test --workspace @support-agent/admin -- test/schedules.test.ts` covers the cron and zone checks (an hour apart over the next 50 runs, a schedule that never runs, a DST fall-back). T1 `npm test --workspace @support-agent/admin -- test/webhooks.test.ts -t schedules` covers the tab (refusals with their notice, the next run, the cap), the membership check, the claim (oldest first, the next due one left for the next claim, late, switched-off and channel-off schedules moved on without a run), **Run now** only while on, a retime only on a new time, `/internal/schedules/manage` and the removal with the channel. T1 `npm test --workspace @support-agent/agent -- test/application/channel-runs.test.ts -t schedule` covers the schedule run's framing, kind and silence and the turns between webhooks and schedules; `test/application/channel-schedules.test.ts` the thread tool's questions and refusals (the Apply rules are shared with `channel_webhooks`). T1 `npm test --workspace @support-agent/slack -- test/native-webhooks.test.ts` covers the schedule footer and the refusal in an archived channel. [Admin tests](../apps/admin/test/webhooks.test.ts) · [Check tests](../apps/admin/test/schedules.test.ts) · [Agent tests](../apps/agent/test/application/channel-runs.test.ts) · [Tool tests](../apps/agent/test/application/channel-schedules.test.ts)

  **Live acceptance.** No T3 phase or gateway scenario covers schedules: BLOCKED until **Run now** on the test instance posts in its channel. The thread route needs a person, as for webhooks.

- **Observable success.** At each due time, or within seconds of **Run now**, the channel gets a new message with the schedule's footer line, or nothing when its instructions say so.
- **Boundaries.** A run happens at most once and is never caught up; one cut off by a restart is lost. Runs are read-only and have no web fetch, web search, Slack message reads or questions. [Limits](application-settings.md#channel-schedules)

## Mastra Studio

### Try the agent and inspect a run

- **Ask.** Try a prompt without posting to Slack, or find the trace for a Studio answer.
- **Variants.** Start a fresh chat, inspect traces after a response, and revisit retained activity after restart.
- **Entry point.** Start Studio using the documented `npm run studio -- start` command, open **Support Agent**, send a prompt, then open **Observability → Traces**.
- **Source of truth.** [Studio setup](mastra-studio.md) · [Metrics, traces and logs](mastra-studio.md#metrics-traces-and-logs).
- **Prerequisites.** A running designated test stack and workspace dependencies. Studio takes its model, instructions, and tools from the test channel. A gateway-mode chat can spend model budget. Use the [Studio setup and status commands](mastra-studio.md) for the test instance.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:70055c4c6d87fb18c2f84ef2865d7f91a733fee0865f13745a06352bfd7ffebf -->

- **Checks.** T1 `npm test --workspace @support-agent/agent -- test/application/studio.test.ts` checks allowed chat and observability operations, the HTTP body limit, and delivery of the stock UI assets. The [Slack adapter tests](../apps/slack/test/native-message-reads.test.ts) check Studio sender authority, including refusal for shared channels and sender or installation changes. T3 `npm run test:native:integration -- --suite telemetry --image-tag "$support_agent_test_image_tag"` checks telemetry storage and Studio reads. Set `support_agent_test_image_tag` to the tag of the local `native-answer` image built from the checkout. The browser flow is manual. [Studio tests](../apps/agent/test/application/studio.test.ts) · [T3 image setup](testing.md#t3) · [Manual trace steps](mastra-studio.md#metrics-traces-and-logs)

  **Live acceptance.** No gateway scenario exercises the Studio browser flow. Record manual evidence for that flow and use the Slack test app for Slack transport evidence.

<!-- /coderabbit-ai-generated:v1 -->

- **Observable success.** The message gets an answer in Studio and the trace shows the run's timing and outcome.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:2b1f56f9f1c725c5d46d985d86e7f7b8d0fc31efc43bce7a5bebc920a0313a50 -->

- **Boundaries.** Studio has its own conversation state and accepts inline attachments in JSON. It refuses attachments by remote URL. The Slack adapter checks sender access and keeps the installation credential. Slack reactions, attachments, thread participation, and delivery require the Slack test app. After configuration changes, restart Studio and use a fresh chat. [Shared configuration](mastra-studio.md#what-is-shared) · [Slack boundary](mastra-studio.md#differences-from-slack)

<!-- /coderabbit-ai-generated:v1 -->
