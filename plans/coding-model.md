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
  of the thread was a coding run. The run's admitted input records it
  (`accepted.phase = 'coding'`), so its definition, hash and model stay
  pinned for all its segments. Follow-ups in such a thread stay on the coding
  model and keep its conversation instead of switching back and forth.
- **Handoff.** `propose_plan` records the confirmation as before. When the
  run's coding model resolves to a different model, the tool tells the
  planner to stop, the next step allows no tool call, and the planner
  answers in one line. After the segment, the service presents that answer
  and then admits the coding run as the same requester with event ID
  `plan-handoff:<run id>` (a second admission is a duplicate) and presents
  its answer like a CI fix run's. The plan reaches the coding run as its
  prompt; the thread (including the posted plan) as context.
- **Model lookup.** `resolveChannelModel` takes the phase. Hosted search for
  sandbox runs follows the run's resolved model, not the channel's.

YAGNI review (2026-12-04), cuts taken:

| Item                                                                       | Verdict | Why                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Separate planning model setting                                            | Drop    | The channel's model already is the planning model.                                                                                                                                                                           |
| Coding effort                                                              | Defer   | The channel's effort applies to both; add when someone needs another level for coding.                                                                                                                                       |
| Persisted handoff (plan text, notes) for crash recovery                    | Drop    | A restart between the planning answer and the coding run's admission loses the handoff. The plan is confirmed and in the thread: the requester's next message runs on the coding model. Admitted work never restarts anyway. |
| Shared budget across both runs                                             | Drop    | Each segment already gets a fresh 3600 s; the coding run gets the same.                                                                                                                                                      |
| Linking the two runs for cost                                              | Drop    | Both are runs of the same thread in the admin's cost views.                                                                                                                                                                  |
| Suppressing the "selected model changed" notice on the coding run's answer | Drop    | It is true there, and the planner's answer already says who takes over.                                                                                                                                                      |
| Studio support                                                             | Defer   | Until someone replays a coding handoff in Studio.                                                                                                                                                                            |

## Work

- [ ] Admin: table, store, compile, API (`codingKey` on `PUT .../model`), form, audit
- [ ] Agent: parser, phase-aware model resolution, pinned phase, handoff in `propose_plan` and the service, hosted search
- [ ] Tests: admin API and form; agent parser; handoff (different model hands off once, same model resumes as before, follow-up stays on the coding model)
- [ ] Docs: `docs/sandbox.md`

## Verification

- Deterministic: pending
- Live: pending
- Evidence: pending

## Rollout

Ships with the next image bump in the deployment repo. The new table is
created by an admin migration. A document without `codingModelKey` parses as
null: nothing changes until an admin sets a coding model.

## Open items

- [ ] Live check on staging after deployment.
