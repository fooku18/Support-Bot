# Coding model

Status: In progress

## Summary

A sandbox coding run plans (explores, then `propose_plan`) and, once the
requester confirms, develops in the thread's sandbox, all on the channel's
one model. The operator wants to choose the model that does the coding
separately from the one that plans, in the admin UI.

Scope: a **Coding model** select on the workspace and channel model cards.
The channel's existing model stays the planning (and answering) model. When
a confirmed plan's coding model differs from the model that planned, the
planning run ends and a new run on the coding model carries the plan out.
Without a coding model, or with the same one, nothing changes.

## Decisions and approach

Three designs were compared (council of GPT-6.2 Sol, Fable 5.2 and Kimi
K3.1, 2026-12-04, unanimous for the first):

- **A, a handoff run (chosen).** Confirmation ends the planning run; a new
  run on the coding model starts in the thread with the plan as its prompt.
  Each run keeps one model, one execution policy hash and one budget, and
  no transcript crosses providers, so a Gemini planner with a Claude coder
  works.
- B, a coding sub-agent inside a tool call: nested suspension (`ask_user`),
  status, receipts, budget and cancellation would all need duplicating, and a
  crash loses the whole phase. Rejected.
- C, switching the model inside the run at the confirming resume: the
  resume replays the planner's last turn (signed thinking, the tool call) to
  another model, and the run's policy hash pins the model. Rejected.

How A works:

- **Setting.** `coding_model_assignments` (team, channel, model key; `''`
  is the workspace default), shaped like `effort_assignments`. The admin
  compiles the effective key (channel, else workspace) into the channel's
  entry as `codingModelKey`; null means the channel's model. The channel's
  effort applies to both models.
- **Phase.** A run is a coding run when the thread already had a handoff:
  its own event ID is `plan-handoff:<planning run>`, or an earlier request
  of the thread was a coding run or recorded a `plan-handoff` action (only
  checked when the channel has a coding model). The run's admitted input records it
  (`accepted.phase = 'coding'`), so its definition, hash and model stay
  pinned for all its segments. Follow-ups in such a thread stay on the coding
  model and keep its conversation instead of switching back and forth.
- **Handoff.** `propose_plan` records the confirmation as before. When the
  run's coding model resolves to a different model, the run records a
  `plan-handoff` action, the tool tells the planner to stop, the next step allows no tool call, and the planner
  answers in one line. After the segment, the service presents that answer
  and then admits the coding run as the same requester, through the CI fix
  run's guard (the planning run still owns the thread, has no open question
  and its answer went out), with event ID `plan-handoff:<run id>` (a second
  admission is a duplicate), and presents its answer like a CI fix run's.
  The plan reaches the coding run as its prompt, which `propose_plan` asks to
  be self-contained: the coding run sees the thread only before the original
  request.
- **Model lookup.** `resolveChannelModel` takes the phase. Hosted search for
  sandbox runs follows the run's resolved model, not the channel's.

YAGNI review (2026-12-04), cuts taken:

| Item                                                                       | Verdict  | Why                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Separate planning model setting                                            | Drop     | The channel's model already is the planning model.                                                                                                                                                                                  |
| Coding effort                                                              | Defer    | The channel's effort applies to both; add when someone needs another level for coding.                                                                                                                                              |
| Persisted handoff (plan text, notes) for crash recovery                    | Simplify | Only the `plan-handoff` action is stored. A lost handoff (a restart, a reply that took the thread first) leaves the plan confirmed, and the requester's next message runs on the coding model. Admitted work never restarts anyway. |
| Shared budget across both runs                                             | Drop     | Each segment already gets a fresh 3600 s; the coding run gets the same.                                                                                                                                                             |
| Linking the two runs for cost                                              | Drop     | Both are runs of the same thread in the admin's cost views.                                                                                                                                                                         |
| Suppressing the "selected model changed" notice on the coding run's answer | Drop     | It is true there, and the planner's answer already says who takes over.                                                                                                                                                             |
| Studio support                                                             | Defer    | Until someone replays a coding handoff in Studio.                                                                                                                                                                                   |

### Early route before the plan

The feasibility check (assessed against `901185b`) found the plan handoff
too late. The support model explored and planned on its own model, so the
coding model only carried out another model's plan. Implemented now:

- **Route before `propose_plan`.** A planning run in a channel whose
  coding model is another model gets `route_to_coding`. The instructions
  send a request to change code there before exploring or planning;
  questions, investigations and diagnoses stay with the support model. With
  the same model or none the tool is absent and nothing changes.
- **The receiving run plans and confirms itself.** The coding run explores,
  calls `propose_plan` with its acceptance case and waits. Routing grants
  nothing: the confirmation stays the only grant of sandbox execution, and
  the tool refuses once the thread has a confirmed plan.
- **The request travels with the route.** The request row doesn't store the
  admitted text. The routing segment's text (when it had it), the support
  model's restatement with later corrections and its account of decisions
  and sources go to `workspaces/<id>/route/<run>.json`, fsynced, before the
  `coding-route` action. The coding run's prompt carries them fenced, as
  untrusted data, at most 4000 characters each.
- **Attachments.** The coding run gets the routing request's own files and
  starts with no input receipts, so it acquires them and the thread's
  attachments again. Each source is authorized again within the run's
  bounds, instead of being refused as already exposed to another model's
  conversation.
- **Admission.** As the plan handoff: present the routing answer, then
  admit under the fix run's guard with event ID `coding-route:<run>` (a
  redelivery is a duplicate). The phase pins `coding` for the event and for
  every later message of the thread (`plan-handoff` or `coding-route`
  action). A cancelled routing run hands nothing over.
- **Interrupted handoff.** A stop between the route and the admission
  leaves the file. The next start's recovery (a route within the last 6
  hours, not cancelled, without its coding run) admits the coding run from
  it, so the original request reaches the coding model in full. A file that
  can't be read admits nothing; the thread stays on the coding model and the
  next message runs there with the thread as context. Recovery needs the
  coding store on the binding (`CodingBinding.storageDir`).
- **No new model setting.** A planning model came later: the route goes to
  it when one is set ([planning-model.md](planning-model.md)).

The plan handoff stays for a support model that plans anyway (the tool
isn't required). The live `coding-handoff` scenario now covers the route.
The plan handoff path is covered at T3 only. The live handoff scenario exercises the early route.

After the merge with #150 a run without model text ends with a notice of
facts. A routing run that ends that way answers "The channel's coding model
takes the request over in a new run." (`ROUTED_REPLY`), and its forced step
counts as neither the deadline nor the step limit, like a plan hand-off.

## Work

- [x] Admin: table (migration `0013`), store, compile, API (`codingKey` on `PUT .../model`), form, audit
- [x] Agent: parser, phase-aware model resolution, pinned phase, handoff in `propose_plan` and the service, hosted search
- [x] Tests: admin API, compile and migration upgrade; agent parser and model resolution; the T3 `sandbox` suite's
      handoff thread (the plan goes once to a run on the coding model; a follow-up stays on it and keeps its
      conversation)
- [x] Live harness: `codingModel: "alternate"` on a sandbox scenario, `handoff: true` on its resume step;
      `tests/live/scenarios/coding-handoff.json`
- [x] Docs: `docs/sandbox.md`
- [x] Early route: `route_to_coding`, `domain/sandbox/route.ts`, the service's
      `handOffRoute` and recovery, the phase from `coding-route`, the
      reacquired inputs; tests in `test/domain/sandbox/route.test.ts`,
      `test/runtime/sandbox-tools.test.ts` and the T3 `sandbox` vertical: the
      route, a duplicate delivery and a restart between the runs. A root
      request with an image, an in-thread correction, a change after an
      investigation and unavailable history are covered by the routed
      prompt's parts and the unchanged input path, not by a T3 check of
      their own.
- [x] Live harness: `route: true` on a request step (the routing run is
      told apart by its `coding-route` action and counted on the channel
      model); `coding-handoff.json` routes

## Verification

- Deterministic, 2026-12-04, on `3ea9a56` plus this branch (Windows host, Linux-only tests in a container):
  - T0 (`typecheck:all`, `lint`, `knip`, `format:check`) and T1: pass (agent 1376, admin 189, all workspaces).
  - T2: pass.
  - T3 `sandbox` (images `coding-model`): 34 records pass, including
    `coding-model-a-confirmed-plan-goes-to-a-new-run-on-the-coding-model` and
    `coding-model-a-follow-up-in-the-thread-stays-on-the-coding-model`. T3 `application`: 90 records pass.
  - T4 stub suite on the local test instance (images from `021572c`): 8 of 8 pass.
- Gateway, local test instance, sandbox coding mode, 2026-12-04:
  - `coding-sandbox.json` (no coding model, the unchanged path): passed.
  - `coding-handoff.json` (channel model `sonnet`, coding model `opus`): passed. The planning run made 5
    requests on `claude-5.5-sonnet`, the handoff run 3 on `claude-5.5-opus`; the answer carried the hash
    and the checkout status; the coding model was restored afterwards. A first attempt passed both steps but
    failed the harness's model check, which expected the channel model for every run; fixed in the harness.
  - Again on the final code (`a14f080`, after the review fixes): `coding-handoff.json` passed (5 requests on
    `claude-5.5-sonnet`, 4 on `claude-5.5-opus`), `coding-sandbox.json` passed. T0 to T3 passed again.
- Early route, on `fe1a77a9117e`/`e5fb188`: T0–T2 pass; T3 `application` 91 records
  (`artifacts/native/application/bd938fad`) and T3 `sandbox` 37 records
  (`artifacts/native/sandbox/d9ce6447`) pass, including the route, the routed
  browser case and the restart recovery. T4 (stub suite): 8 of 8 pass after
  the operator settled one uncertain Slack delivery. T5 `coding-handoff.json`:
  **BLOCKED** (`ready_gitlab_instance_required`). After the merge with
  main, T0 to T4 passed again on `0f5c305`. The test instance has no
  GitLab tool instance. Details in
  [sandbox-behavior-verification.md](sandbox-behavior-verification.md#verification).
- Live (staging): pending deployment.
- Evidence: local instance `artifacts/native-live/57f2f934-…` (coding-handoff) and `7eecd56e-…`
  (coding-sandbox), earlier `4aa5583c-…` and `f4917594-…`; T3 evidence `artifacts/native/sandbox/4eff19e4`.

## Rollout

Ships with the next image bump in the deployment repo. The new table is
created by an admin migration. A document without `codingModelKey` parses as
null: nothing changes until an admin sets a coding model.

## Open items

- [ ] Live check on staging after deployment.
- [ ] Early route, service-level tests of their own for a routed root
      request with an image (reacquired once by the coding run), an in-thread
      correction, a change requested after an investigation and unavailable
      thread history. Today the route store and prompt tests, the T3 route,
      duplicate and restart checks and the unchanged input path cover them.
- [ ] Early route, live: `coding-handoff.json` (now the route) on the test
      instance, once the operator has created its GitLab tool instance.
